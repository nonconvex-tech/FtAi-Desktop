//! 宿主协议的传输：本机回环上的 WebSocket。渲染进程以 `ws://127.0.0.1:<端口>/ws?token=<令牌>` 连接，
//! 令牌每次启动随机生成，写进只给当前用户的登记（daemon.rs）、经 ready 消息交给客户端，再经 `hostIpc.rustEndpoint` 交给页面；
//! 没有令牌的连接（如其他网页借浏览器连本机端口）一律拒绝。
//!
//! 带 `Authorization: Bearer` 的 `GET /health` 答宿主的 pid，给认领数据目录时的健康检查；`POST /stop` 明确要宿主退出（`--stop`、`--takeover`），一定照办；`POST /shutdown` 是告诉宿主它过期了，宿主核对过自己确实过期
//! 才退出，否则答 409（daemon.rs 的模块说明）；给 `--stop` 与认领数据目录的一方
//! （daemon.rs）。
//!
//! 同一端口上另有界面插件的启动图与产物（`ftai_plugin_host::client`），由主进程从页面来源 `ftai-app://app` 转发过来
//! （apps/electron/main/host/web-app.ts），令牌放在 `Authorization: Bearer` 里，不进页面：
//! - `GET /client/events`：SSE，连上即推当前的整图（`graph` 事件），之后每次变化都推整图；
//! - `GET /client/<包名>/<文件>?rev=<revision>`：图里一行的产物与它的 source map，revision 对不上时 404。
//!
//! 其余路径是 TS 插件注册的 HTTP 路由（0.12 的 `ctx.webServer`），转给插件进程（[`plugin_web`]）。同 0.12，插件的路由
//! 不要求令牌；外来的请求与页面经主进程转发来的请求都走这里。
//!
//! 所有路径都先过 Host 与 Origin 的关（[`admitted`]，信任边界第 5 条）：端口只听本机回环，但网页能经 DNS 重绑定把自己的
//! 域名指到 127.0.0.1，也能向本机端口发跨站请求。插件的路由不要令牌，靠这道关挡住；宿主自己的路径本来就要令牌，这道关是
//! 多一层。

use std::collections::HashMap;
use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::serve::ListenerExt;
use ftai_plugin_host::runtime::{Link, split_frame};
use ftai_plugin_host::{
    ClientPlugins, PluginWeb, RuntimeProcesses, is_loopback_host, split_authority,
};
use ftai_remote::{Caller, Remote};
use futures::stream::BoxStream;
use futures::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use parking_lot::Mutex;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::lifecycle::Lifecycle;

/// 宿主当前活跃工作摘要：供桌面端空闲自动更新（stealth-relaunch）判断能否安全重启，避免打断在跑的轮次、终端或远程控制。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleSnapshot {
    pub idle: bool,
    pub active_sessions: usize,
    pub active_terminals: usize,
    pub pending_interactions: usize,
    pub remote_control_connected: bool,
}

impl IdleSnapshot {
    /// 按四类活跃工作项计算整机是否空闲。
    pub fn from_counts(
        active_sessions: usize,
        active_terminals: usize,
        pending_interactions: usize,
        remote_control_connected: bool,
    ) -> Self {
        Self {
            idle: active_sessions == 0
                && active_terminals == 0
                && pending_interactions == 0
                && !remote_control_connected,
            active_sessions,
            active_terminals,
            pending_interactions,
            remote_control_connected,
        }
    }
}

/// 读取宿主空闲状态的只读探针（注入自运行时根上下文，测试可替换）。
pub type IdleProbe = Arc<dyn Fn() -> IdleSnapshot + Send + Sync>;

#[derive(Clone)]
struct Shared {
    remote: Arc<Remote>,
    client: Arc<ClientPlugins>,
    token: Arc<str>,
    /// 应用页面的票据，只经父子通道交给主进程（broker.rs），不写进登记；后台服务没有。
    desktop: Option<Arc<str>>,
    /// 插件 HTTP 的去处；不带 TS 插件进程时为 None，插件路由一律 404。
    web: Option<Arc<PluginWeb>>,
    /// 插件运行时进程；没有桌面端时没有，`/runtime` 答 404。
    processes: Option<Arc<RuntimeProcesses>>,
    lifecycle: Arc<Lifecycle>,
    idle_probe: IdleProbe,
    /// 服务开始停止：不会自己结束的响应（`/client/events`、转发中的插件响应）据此收尾。
    closing: CancellationToken,
    /// 插件的路由拦下过的 Host：每个只记一次日志（最多记 [`REFUSED_LOGGED`] 个，伪造的 Host 撑不大它）。
    refused: Arc<Mutex<HashSet<String>>>,
}

/// 插件的路由拦下的 Host 最多记几个进日志。
const REFUSED_LOGGED: usize = 64;

/// 生成 32 字节随机令牌的十六进制。
pub fn random_token() -> anyhow::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| anyhow::anyhow!("random token: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// 逐字节比较且耗时与内容无关，令牌不会被逐位猜出。
fn same_token(given: &str, expected: &str) -> bool {
    given.len() == expected.len()
        && given
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// 在 `listener` 上提供宿主协议、界面插件的启动图与插件的 HTTP 路由，直到 `shutdown` 完成。
#[allow(clippy::too_many_arguments)]
pub async fn serve(
    listener: TcpListener,
    remote: Arc<Remote>,
    client: Arc<ClientPlugins>,
    web: Option<Arc<PluginWeb>>,
    processes: Option<Arc<RuntimeProcesses>>,
    lifecycle: Arc<Lifecycle>,
    idle_probe: IdleProbe,
    token: String,
    desktop_ticket: Option<String>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<()> {
    let closing = CancellationToken::new();
    let shared = Shared {
        remote,
        client,
        token: token.into(),
        desktop: desktop_ticket.map(Into::into),
        web,
        processes,
        lifecycle,
        idle_probe,
        closing: closing.clone(),
        refused: Arc::default(),
    };
    let app = Router::new()
        .route("/ws", get(upgrade))
        .route("/runtime", get(upgrade_runtime))
        .route("/health", get(health))
        .route("/health/idle", get(health_idle))
        .route("/stop", post(request_stop))
        .route("/shutdown", post(request_shutdown))
        .route("/client/events", get(client_events))
        .route("/client/{*path}", get(client_file))
        // 宿主自己的路径：只收本机回环的 Host；插件的路由在 [`plugin_web`] 里另收可信 Host
        .route_layer(axum::middleware::from_fn(host_paths_admitted))
        .fallback(plugin_web)
        .with_state(shared);
    // 优雅停止要等在途的响应结束：长连接的响应不随信号收尾的话，这里永远不返回，宿主退不出去，
    // 只能等主进程超时后被 SIGTERM 结束。升级后的 WebSocket 已脱离 HTTP 连接，不在等待之列
    axum::serve(
        listener.tap_io(|stream| {
            let _ = stream.set_nodelay(true);
        }),
        app,
    )
    .with_graceful_shutdown(async move {
        shutdown.await;
        closing.cancel();
    })
    .await?;
    Ok(())
}

/// 是不是应用自己的页面：本机普通连接只用登记里的令牌；页面还须既来自应用的来源，又带着主进程经父子通道拿到的票据。
/// 单有 Origin（非浏览器可以伪造）或 JSON 里的来源声明都不能提升权限。票据对不上时拒绝握手，让页面重新取地址。
fn from_desktop(
    expected: Option<&str>,
    headers: &HeaderMap,
    given: Option<&str>,
) -> Result<bool, StatusCode> {
    let Some(given) = given else {
        return Ok(false);
    };
    let from_app = headers
        .get(header::ORIGIN)
        .is_some_and(|origin| origin == APP_ORIGIN);
    if from_app && expected.is_some_and(|expected| same_token(given, expected)) {
        return Ok(true);
    }
    Err(StatusCode::FORBIDDEN)
}

async fn upgrade(
    State(shared): State<Shared>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    if !query
        .get("token")
        .is_some_and(|token| same_token(token, &shared.token))
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let caller = match from_desktop(
        shared.desktop.as_deref(),
        &headers,
        query.get("desktopTicket").map(String::as_str),
    )? {
        true => Caller::Desktop,
        false => Caller::Local,
    };
    Ok(upgrade.on_upgrade(move |socket| connection(socket, shared.remote, caller)))
}

/// 插件运行时进程连上来（`ftai_plugin_host::runtime`）：身份由第一帧的票据定，不看登记里的令牌。票据之外再挡一层：带 Origin 的
/// 是网页，一律不收。帧的大小不设上限，插件协议的消息可以带整个会话的事件。
async fn upgrade_runtime(
    State(shared): State<Shared>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    let processes = shared.processes.ok_or(StatusCode::NOT_FOUND)?;
    if headers.contains_key(header::ORIGIN) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(upgrade
        .max_message_size(usize::MAX)
        .max_frame_size(usize::MAX)
        .on_upgrade(move |socket| async move {
            let (incoming, outgoing) = frames(socket, split_frame);
            processes.connect(Link { incoming, outgoing }).await;
        }))
}

/// 应用页面的来源（apps/electron/main/host/web-app.ts 的 `APP_ORIGIN`）：渲染进程从这里直连宿主协议的 WebSocket。
const APP_ORIGIN: &str = "ftai-app://app";

/// Host 与 Origin 的关（防 DNS 重绑定与跨站请求）：
/// - Host 要是本机回环；插件的路由另收用户配置的可信 Host（`trusted`，设置「功能与插件」页）。重绑定的请求带的是网页自己的
///   域名，没有 Host 的请求不收。
/// - 带 Origin 时要与 Host 是同一个主机与端口：任意网页发来的请求带着它自己的来源，`null` 也不收。宿主自己的路径另收应用
///   页面的来源（`app_origin`）。不带 Origin 的照收：服务器发来的 webhook、命令行与浏览器的普通跳转（如 OAuth 回调）都不带，
///   它们过不了 Host 那一关就到不了这里。
fn admitted(
    headers: &HeaderMap,
    trusted: impl Fn(&str, Option<u16>) -> bool,
    check_origin: bool,
    app_origin: bool,
) -> Result<(), Refusal> {
    let Some((host, port)) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .and_then(split_authority)
    else {
        return Err(Refusal::Host(None));
    };
    if !is_loopback_host(&host) && !trusted(&host, port) {
        return Err(Refusal::Host(Some(host)));
    }
    let Some(origin) = headers.get(header::ORIGIN).filter(|_| check_origin) else {
        return Ok(());
    };
    let origin = origin.to_str().map_err(|_| Refusal::Origin)?;
    if app_origin && origin == APP_ORIGIN {
        return Ok(());
    }
    let (scheme, authority) = origin.split_once("://").ok_or(Refusal::Origin)?;
    let (origin_host, origin_port) = split_authority(authority).ok_or(Refusal::Origin)?;
    // Origin 不写默认端口，Host 一般也不写：两边缺的都按 Origin 的协议补上再比
    let default = match scheme.to_ascii_lowercase().as_str() {
        "http" | "ws" => Some(80),
        "https" | "wss" => Some(443),
        _ => None,
    };
    if origin_host == host && origin_port.or(default) == port.or(default) {
        Ok(())
    } else {
        Err(Refusal::Origin)
    }
}

/// [`admitted`] 拦下的原因。
#[derive(Debug, PartialEq, Eq)]
enum Refusal {
    /// Host 不是本机回环也不可信（没有或读不懂时为 None）。
    Host(Option<String>),
    /// Origin 与 Host 不是同一个。
    Origin,
}

/// 宿主自己的路径：只收本机回环的 Host，Origin 另收应用页面的来源。
async fn host_paths_admitted(request: Request, next: Next) -> Response {
    match admitted(request.headers(), |_, _| false, true, true) {
        Ok(()) => next.run(request).await,
        Err(_) => StatusCode::FORBIDDEN.into_response(),
    }
}

/// 主进程转发时带的 `Authorization: Bearer <令牌>`。
/// 健康检查：带令牌时答本进程的 pid。
async fn health(State(shared): State<Shared>, headers: HeaderMap) -> Response {
    if !bearer_matches(&headers, &shared.token) {
        return StatusCode::FORBIDDEN.into_response();
    }
    axum::Json(serde_json::json!({ "pid": std::process::id() })).into_response()
}

/// 宿主空闲态检查：带令牌时答当前活跃会话、运行中终端、待答交互与远程控制连接数，供桌面端空闲自动更新决策。
async fn health_idle(State(shared): State<Shared>, headers: HeaderMap) -> Response {
    if !bearer_matches(&headers, &shared.token) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let snapshot = (shared.idle_probe)();
    axum::Json(snapshot).into_response()
}

/// 明确要宿主停：`--stop`，或客户端确认改用另一份安装（`--takeover`）。
async fn request_stop(State(shared): State<Shared>, headers: HeaderMap) -> Response {
    if !bearer_matches(&headers, &shared.token) {
        return StatusCode::FORBIDDEN.into_response();
    }
    shared.lifecycle.request_stop();
    StatusCode::OK.into_response()
}

/// 来拉起的一方认为本宿主过期了（起它的可执行文件被换掉或删掉）。自己核对：确实过期才退出；有效时拒绝，有效的宿主不会被
/// 隐式替换（daemon.rs）。这一版之前的拉起者只要「构建」不同就来请退出，也落在这里，同样被拒绝。
async fn request_shutdown(State(shared): State<Shared>, headers: HeaderMap) -> Response {
    if !bearer_matches(&headers, &shared.token) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !tokio::task::spawn_blocking(crate::daemon::stale)
        .await
        .unwrap_or(false)
    {
        return StatusCode::CONFLICT.into_response();
    }
    shared
        .lifecycle
        .exit("the host executable was replaced", crate::daemon::TURN_WAIT);
    StatusCode::OK.into_response()
}

fn bearer_matches(headers: &HeaderMap, token: &str) -> bool {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|given| same_token(given, token))
}

/// 启动图的事件流。宿主还没给出图时先等着：页面要等到第一份图才对账。
async fn client_events(State(shared): State<Shared>, headers: HeaderMap) -> Response {
    if !bearer_matches(&headers, &shared.token) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let graphs = shared.client.watch();
    let events = futures::stream::unfold((graphs, true), |(mut graphs, first)| async move {
        if !first {
            graphs.changed().await.ok()?;
        }
        loop {
            let graph = graphs.borrow_and_update().clone();
            if let Some(graph) = graph {
                let event = Event::default().event("graph").json_data(&*graph).ok()?;
                return Some((Ok::<_, Infallible>(event), (graphs, false)));
            }
            graphs.changed().await.ok()?;
        }
    })
    // 图的发送端活得比服务久，流自己不会结束：服务一停就在这里收尾，否则优雅停止会一直等这条响应
    .take_until(shared.closing.cancelled_owned());
    Sse::new(events)
        .keep_alive(KeepAlive::default())
        .into_response()
}

/// 图里一行的产物或 source map：`path` 是 `<包名>/<文件>`（包名可以带 scope）。不缓存，同主进程对插件产物的处理。
async fn client_file(
    State(shared): State<Shared>,
    headers: HeaderMap,
    Path(path): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if !bearer_matches(&headers, &shared.token) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some((id, file)) = path
        .rsplit_once('/')
        .map(|(id, file)| (id.to_owned(), file.to_owned()))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let client = shared.client.clone();
    let rev = query.get("rev").cloned();
    let found = tokio::task::spawn_blocking(move || client.file(&id, &file, rev.as_deref()))
        .await
        .ok()
        .flatten();
    match found {
        Some(file) => (
            [
                (header::CONTENT_TYPE, file.content_type),
                (header::CACHE_CONTROL, "no-store"),
            ],
            file.body,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// 页面经主进程转发插件路由时带的宿主令牌。不用 `Authorization`：页面自己的 `Authorization` 要原样交给插件。
const APP_TOKEN: HeaderName = HeaderName::from_static("x-ftai-app-token");
/// 交给插件进程的标记：令牌对上了，这个请求来自应用自己的页面（插件进程的 `ctx.connection` 据此认作已登录）。
const WEB_CLIENT: HeaderName = HeaderName::from_static("x-ftai-web-client");
/// 插件进程认的暗号（`ftai_plugin_host::web`）。
const WEB_SECRET: HeaderName = HeaderName::from_static("x-ftai-web-secret");

/// 逐跳的头：只描述这一跳的连接，不转发。升级请求与 101 的答复要留着 `connection` 与 `upgrade`。
const HOP_BY_HOP: [HeaderName; 8] = [
    header::CONNECTION,
    HeaderName::from_static("keep-alive"),
    header::PROXY_AUTHENTICATE,
    header::PROXY_AUTHORIZATION,
    header::TE,
    header::TRAILER,
    header::TRANSFER_ENCODING,
    header::UPGRADE,
];

/// 请求要不要升级协议（如 WebSocket）：`Connection` 里有 `upgrade`，并且给了 `Upgrade`。
fn is_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(header::UPGRADE)
        && headers
            .get_all(header::CONNECTION)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
            .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
}

fn strip_hop_by_hop(headers: &mut HeaderMap, upgrade: bool) {
    for name in &HOP_BY_HOP {
        if upgrade && (name == header::CONNECTION || name == header::UPGRADE) {
            continue;
        }
        headers.remove(name);
    }
}

/// 插件的 HTTP 路由：原样转给插件进程，由它按路由表分派、答复（不匹配的由它答 404）。外来的 `x-ftai-web-*` 一律去掉，
/// 插件进程只认宿主加的；页面转发来的请求令牌对上了才标为应用自己的，对不上答 403。插件进程不在（重启中）时答 503。
async fn plugin_web(State(shared): State<Shared>, mut request: Request) -> Response {
    let Some(web) = &shared.web else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let headers = request.headers_mut();
    // 页面经主进程转发来的请求（令牌对上了）不看 Origin：主进程已经核对过页面的来源，换掉了 Origin（web-app.ts）
    let from_app = match headers.remove(APP_TOKEN) {
        Some(given)
            if given
                .to_str()
                .is_ok_and(|given| same_token(given, &shared.token)) =>
        {
            true
        }
        Some(_) => return StatusCode::FORBIDDEN.into_response(),
        None => false,
    };
    if let Err(refusal) = admitted(
        headers,
        |host, port| web.admits_host(host, port),
        !from_app,
        false,
    ) {
        note_refusal(&shared, &refusal);
        let reason = match refusal {
            Refusal::Host(_) => {
                "this host is not trusted; add it under Settings > Features & Plugins > Trusted hosts"
            }
            Refusal::Origin => "cross-origin requests are not accepted",
        };
        return (StatusCode::FORBIDDEN, reason).into_response();
    }
    let Some(upstream) = web.upstream() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    headers.remove(WEB_CLIENT);
    headers.remove(WEB_SECRET);
    if from_app {
        headers.insert(WEB_CLIENT, HeaderValue::from_static("app"));
    }
    let upgrade = is_upgrade(headers);
    strip_hop_by_hop(headers, upgrade);
    let Ok(secret) = HeaderValue::from_str(&upstream.secret) else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    headers.insert(WEB_SECRET, secret);
    // 客户端这一侧的升级在答复 101 之后才完成；取出来留给转发接上
    let client_upgrade = if upgrade {
        request
            .extensions_mut()
            .remove::<hyper::upgrade::OnUpgrade>()
    } else {
        None
    };
    match forward(
        upstream.addr,
        request,
        client_upgrade,
        shared.closing.clone(),
    )
    .await
    {
        Ok(response) => response,
        Err(error) => {
            tracing::warn!("plugin web request failed: {error:#}");
            StatusCode::BAD_GATEWAY.into_response()
        }
    }
}

/// 插件的路由拦下的 Host 记一次 info，插件作者与用户据此查到原因；Origin 对不上的是网页发来的，不记。
fn note_refusal(shared: &Shared, refusal: &Refusal) {
    let Refusal::Host(host) = refusal else {
        return;
    };
    let host = host.clone().unwrap_or_default();
    let mut refused = shared.refused.lock();
    if refused.len() < REFUSED_LOGGED && refused.insert(host.clone()) {
        tracing::info!(
            host,
            "a plugin route refused a request: the host is not trusted"
        );
    }
}

/// 一个请求一条连接（本机回环，建连的开销可以忽略）：答复按流转回，服务停止时收尾；双方都同意升级时把两条连接对接起来，
/// 直到任一方关闭。
async fn forward(
    upstream: std::net::SocketAddr,
    request: Request,
    client_upgrade: Option<hyper::upgrade::OnUpgrade>,
    closing: CancellationToken,
) -> anyhow::Result<Response> {
    let stream = TcpStream::connect(upstream).await?;
    let (mut sender, connection) =
        hyper::client::conn::http1::handshake::<_, Body>(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = connection.with_upgrades().await;
    });
    let mut response = sender.send_request(request).await?;
    if response.status() == StatusCode::SWITCHING_PROTOCOLS
        && let Some(client) = client_upgrade
    {
        let plugin = hyper::upgrade::on(&mut response);
        tokio::spawn(async move {
            let (Ok(client), Ok(plugin)) = (client.await, plugin.await) else {
                return;
            };
            let _ =
                tokio::io::copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(plugin))
                    .await;
        });
        let (parts, _) = response.into_parts();
        return Ok(Response::from_parts(parts, Body::empty()));
    }
    let (mut parts, body) = response.into_parts();
    strip_hop_by_hop(&mut parts.headers, false);
    // 插件的长连接（SSE 等）不随信号收尾的话，优雅停止会一直等它
    let body = http_body_util::BodyDataStream::new(body).take_until(closing.cancelled_owned());
    Ok(Response::from_parts(parts, Body::from_stream(body)))
}

async fn connection(socket: WebSocket, remote: Arc<Remote>, caller: Caller) {
    let (incoming, outgoing) = frames(socket, |message| vec![message]);
    ftai_remote::serve(remote, caller, incoming, outgoing).await;
}

/// 一条连接上收到的文本帧（对端关闭或出错时结束）与发出去的去处；去处全部丢掉时，发完已交出的再关闭连接。`split` 把一条消息拆成
/// 对端收得下的几帧。
fn frames(
    socket: WebSocket,
    split: fn(String) -> Vec<String>,
) -> (BoxStream<'static, String>, mpsc::UnboundedSender<String>) {
    let (mut sink, stream) = socket.split();
    let (outgoing, mut to_send) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        while let Some(message) = to_send.recv().await {
            for frame in split(message) {
                if sink.send(Message::Text(frame.into())).await.is_err() {
                    return;
                }
            }
        }
        let _ = sink.close().await;
    });
    let incoming = stream
        .take_while(|message| {
            std::future::ready(
                matches!(message, Ok(message) if !matches!(message, Message::Close(_))),
            )
        })
        .filter_map(|message| {
            std::future::ready(match message {
                Ok(Message::Text(text)) => Some(text.to_string()),
                _ => None,
            })
        });
    (incoming.boxed(), outgoing)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_plugin_host::{PluginUi, TsPlugin};

    const TOKEN: &str = "test-token";

    #[test]
    fn desktop_requires_both_the_app_origin_and_the_ticket() {
        let mut headers = HeaderMap::new();
        assert!(from_desktop(Some("live"), &headers, Some("live")).is_err());
        headers.insert(header::ORIGIN, HeaderValue::from_static(APP_ORIGIN));
        assert_eq!(from_desktop(Some("live"), &headers, Some("live")), Ok(true));
        // 不带票据是本机的普通连接
        assert_eq!(from_desktop(Some("live"), &headers, None), Ok(false));
        assert!(from_desktop(Some("live"), &headers, Some("forged")).is_err());
        // 后台服务没有票据
        assert!(from_desktop(None, &headers, Some("live")).is_err());
    }

    /// 起一个只有界面插件 `p` 的服务，返回地址、启动图与产物所在的目录。
    async fn start() -> (String, Arc<ClientPlugins>, tempfile::TempDir, Vec<TsPlugin>) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("lib")).unwrap();
        std::fs::write(dir.path().join("lib/client.js"), "v1").unwrap();
        std::fs::write(dir.path().join("lib/client.js.map"), "{}").unwrap();
        let manifest = serde_json::json!({ "name": "@x/p", "ftai": { "client": { "entry": "./lib/client.js" } } });
        let plugins = vec![TsPlugin {
            name: "@x/p".into(),
            entry: None,
            config: serde_json::Value::Null,
            rows: Vec::new(),
            first_party: false,
            capabilities: None,
            disabled: false,
            version: None,
            ui: PluginUi::read(dir.path(), &manifest).unwrap(),
            core: Vec::new(),
            always_on: false,
            gated: false,
            requires_account: false,
            resident: false,
            withdrawn: false,
        }];
        let client = Arc::new(ClientPlugins::default());
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(serve(
            listener,
            Arc::new(Remote::default()),
            client.clone(),
            None,
            None,
            Arc::new(Lifecycle::new(true)),
            Arc::new(|| IdleSnapshot::from_counts(0, 0, 0, false)),
            TOKEN.into(),
            None,
            std::future::pending(),
        ));
        (base, client, dir, plugins)
    }

    /// 测本地回环服务时绕过系统与环境代理，避免带自定义 `Host` 头的请求被本地代理当成外网地址转走。
    fn http_client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    fn get(url: &str, token: Option<&str>) -> reqwest::RequestBuilder {
        let request = http_client().get(url);
        match token {
            Some(token) => request.header("authorization", format!("Bearer {token}")),
            None => request,
        }
    }

    #[tokio::test]
    async fn client_routes_need_the_token() {
        let (base, client, _dir, plugins) = start().await;
        client.publish_plugins(&plugins);
        for path in [
            "/client/events",
            "/client/@x/p/client.js",
            "/health",
            "/health/idle",
        ] {
            for token in [None, Some("wrong")] {
                let response = get(&format!("{base}{path}"), token).send().await.unwrap();
                assert_eq!(response.status(), 403, "{path} {token:?}");
            }
        }
    }

    #[tokio::test]
    async fn health_idle_reports_snapshot_with_valid_token() {
        let client = Arc::new(ClientPlugins::default());
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(serve(
            listener,
            Arc::new(Remote::default()),
            client,
            None,
            None,
            Arc::new(Lifecycle::new(true)),
            Arc::new(|| IdleSnapshot::from_counts(1, 2, 0, true)),
            TOKEN.into(),
            None,
            std::future::pending(),
        ));
        let body: serde_json::Value = get(&format!("{base}/health/idle"), Some(TOKEN))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "idle": false,
                "activeSessions": 1,
                "activeTerminals": 2,
                "pendingInteractions": 0,
                "remoteControlConnected": true,
            })
        );
    }

    #[tokio::test]
    async fn health_answers_the_pid() {
        let (base, _client, _dir, _plugins) = start().await;
        let response = get(&format!("{base}/health"), Some(TOKEN))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["pid"], std::process::id());
    }

    #[tokio::test]
    async fn events_push_the_whole_graph_on_connect_and_on_change() {
        let (base, client, dir, plugins) = start().await;
        let mut events = get(&format!("{base}/client/events"), Some(TOKEN))
            .send()
            .await
            .unwrap();
        assert_eq!(events.status(), 200);
        // 宿主还没给出图时等着；给出后推来
        client.publish_plugins(&plugins);
        let first = String::from_utf8(events.chunk().await.unwrap().unwrap().to_vec()).unwrap();
        let rev = client.graph().unwrap().rows[0].rev().unwrap().to_owned();
        assert!(first.starts_with("event: graph\n"), "{first}");
        assert!(first.contains(&format!("\"rev\":\"{rev}\"")), "{first}");

        std::fs::write(dir.path().join("lib/client.js"), "v2 longer").unwrap();
        client.publish_plugins(&plugins);
        let next = String::from_utf8(events.chunk().await.unwrap().unwrap().to_vec()).unwrap();
        let changed = client.graph().unwrap().rows[0].rev().unwrap().to_owned();
        assert_ne!(changed, rev);
        assert!(next.contains(&format!("\"rev\":\"{changed}\"")), "{next}");
    }

    /// 退出时启动壳的 EventSource 还连着：`serve` 要能返回，宿主才退得出去。
    #[tokio::test]
    async fn serve_returns_on_shutdown_while_events_are_connected() {
        let client = Arc::new(ClientPlugins::default());
        client.publish(Default::default());
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(serve(
            listener,
            Arc::new(Remote::default()),
            client,
            None,
            None,
            Arc::new(Lifecycle::new(true)),
            Arc::new(|| IdleSnapshot::from_counts(0, 0, 0, false)),
            TOKEN.into(),
            None,
            async {
                let _ = stopped.await;
            },
        ));

        let mut events = get(&format!("{base}/client/events"), Some(TOKEN))
            .send()
            .await
            .unwrap();
        // 收到第一帧才算连上：确保 shutdown 时这条响应已在途
        assert!(events.chunk().await.unwrap().is_some());

        stop.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), server)
            .await
            .expect("serve should return while /client/events is connected")
            .unwrap()
            .unwrap();
        // 客户端看到的是流正常结束，不是连接被掐断
        assert!(events.chunk().await.unwrap().is_none());
    }

    /// 起一个带插件 HTTP 的服务：插件进程换成一台回显收到的请求的 axum（`/echo`），另有 WebSocket 回显（`/ws-echo`）。
    async fn start_with_plugin_web(listening: bool) -> (String, Arc<PluginWeb>) {
        use axum::extract::ws::WebSocketUpgrade;
        async fn echo(request: Request) -> axum::Json<serde_json::Value> {
            let headers: serde_json::Map<String, serde_json::Value> = request
                .headers()
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_str().unwrap().into()))
                .collect();
            axum::Json(serde_json::json!({ "uri": request.uri().to_string(), "headers": headers }))
        }
        async fn ws_echo(upgrade: WebSocketUpgrade) -> Response {
            upgrade.on_upgrade(|mut socket| async move {
                while let Some(Ok(message)) = socket.recv().await {
                    if let Message::Text(text) = message {
                        let _ = socket
                            .send(Message::Text(format!("echo {text}").into()))
                            .await;
                    }
                }
            })
        }
        let plugin = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let plugin_addr = plugin.local_addr().unwrap();
        tokio::spawn(async move {
            let app = Router::new()
                .route("/ws-echo", axum::routing::get(ws_echo))
                .fallback(echo);
            axum::serve(plugin, app).await.unwrap();
        });
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let web = Arc::new(PluginWeb::new(listener.local_addr().unwrap().port()));
        if listening {
            web.set(Some(ftai_plugin_host::Upstream {
                addr: plugin_addr,
                secret: "plugin-secret".into(),
            }));
        }
        let client = Arc::new(ClientPlugins::default());
        tokio::spawn(serve(
            listener,
            Arc::new(Remote::default()),
            client,
            Some(web.clone()),
            None,
            Arc::new(Lifecycle::new(true)),
            Arc::new(|| IdleSnapshot::from_counts(0, 0, 0, false)),
            TOKEN.into(),
            None,
            std::future::pending(),
        ));
        (base, web)
    }

    async fn echoed(request: reqwest::RequestBuilder) -> serde_json::Value {
        let response = request.send().await.unwrap();
        assert_eq!(response.status(), 200);
        response.json().await.unwrap()
    }

    #[tokio::test]
    async fn plugin_routes_reach_the_plugin_process_with_only_the_host_markers() {
        let (base, _web) = start_with_plugin_web(true).await;
        let http = http_client();
        // 外来的请求：带着伪造的标记与暗号也只留宿主加的；页面自己的 Authorization 原样交给插件
        let seen = echoed(
            http.get(format!("{base}/dsh-x/api?q=1"))
                .header("x-ftai-web-client", "app")
                .header("x-ftai-web-secret", "forged")
                .header("authorization", "Bearer plugin-own"),
        )
        .await;
        assert_eq!(seen["uri"], "/dsh-x/api?q=1");
        assert_eq!(seen["headers"]["x-ftai-web-secret"], "plugin-secret");
        assert_eq!(seen["headers"]["authorization"], "Bearer plugin-own");
        assert!(seen["headers"].get("x-ftai-web-client").is_none());
        // 页面经主进程转发：令牌换成标记，令牌本身不交给插件
        let seen = echoed(
            http.get(format!("{base}/dsh-x/api"))
                .header("x-ftai-app-token", TOKEN),
        )
        .await;
        assert_eq!(seen["headers"]["x-ftai-web-client"], "app");
        assert!(seen["headers"].get("x-ftai-app-token").is_none());
        let forged = http
            .get(format!("{base}/dsh-x/api"))
            .header("x-ftai-app-token", "wrong")
            .send()
            .await
            .unwrap();
        assert_eq!(forged.status(), 403);
    }

    /// 发给插件路由的一次请求，带上给定的 Host 与 Origin，答复的状态码。
    async fn status_with(
        base: &str,
        host: Option<&str>,
        origin: Option<&str>,
        token: Option<&str>,
    ) -> u16 {
        let mut request = http_client().post(format!("{base}/hook"));
        if let Some(host) = host {
            request = request.header("host", host);
        }
        if let Some(origin) = origin {
            request = request.header("origin", origin);
        }
        if let Some(token) = token {
            request = request.header("x-ftai-app-token", token);
        }
        request.send().await.unwrap().status().as_u16()
    }

    /// DNS 重绑定：网页把自己的域名指到 127.0.0.1，请求带的是它的域名。只收本机回环与用户配置的可信 Host。
    #[tokio::test]
    async fn plugin_routes_only_take_loopback_and_trusted_hosts() {
        let (base, web) = start_with_plugin_web(true).await;
        let port = base.rsplit(':').next().unwrap().to_owned();
        for host in [
            format!("127.0.0.1:{port}"),
            format!("localhost:{port}"),
            format!("[::1]:{port}"),
        ] {
            assert_eq!(
                status_with(&base, Some(&host), None, None).await,
                200,
                "{host}"
            );
        }
        assert_eq!(
            status_with(&base, Some(&format!("rebind.example:{port}")), None, None).await,
            403
        );
        assert_eq!(
            status_with(&base, Some("hooks.example.com"), None, None).await,
            403
        );

        web.set_trusted(
            [
                "hooks.example.com",
                "*.trycloudflare.com",
                "api.example.com:8443",
            ]
            .iter()
            .map(|text| ftai_plugin_host::HostPattern::parse(text).unwrap())
            .collect(),
        );
        // 隧道带来的 Host：配上了才收；通配只配子域名；带端口的只配那个端口
        assert_eq!(
            status_with(&base, Some("hooks.example.com"), None, None).await,
            200
        );
        assert_eq!(
            status_with(&base, Some("Hooks.Example.COM:443"), None, None).await,
            200
        );
        assert_eq!(
            status_with(&base, Some("abc.trycloudflare.com"), None, None).await,
            200
        );
        assert_eq!(
            status_with(&base, Some("trycloudflare.com"), None, None).await,
            403
        );
        assert_eq!(
            status_with(&base, Some("api.example.com:8443"), None, None).await,
            200
        );
        assert_eq!(
            status_with(&base, Some("api.example.com"), None, None).await,
            403
        );
        // 可信 Host 管不到宿主自己的路径
        let health = http_client()
            .get(format!("{base}/health"))
            .header("host", "hooks.example.com")
            .header("authorization", format!("Bearer {TOKEN}"))
            .send()
            .await
            .unwrap();
        assert_eq!(health.status(), 403);
    }

    /// 任意网页发来的请求带着它自己的来源：带 Origin 时要与 Host 同一个主机与端口；不带的照收（webhook、跳转）。
    #[tokio::test]
    async fn plugin_routes_refuse_cross_origin_requests() {
        let (base, web) = start_with_plugin_web(true).await;
        let host = base.trim_start_matches("http://").to_owned();
        assert_eq!(status_with(&base, None, None, None).await, 200);
        assert_eq!(status_with(&base, None, Some(&base), None).await, 200);
        assert_eq!(
            status_with(&base, None, Some("https://evil.example"), None).await,
            403
        );
        assert_eq!(status_with(&base, None, Some("null"), None).await, 403);
        assert_eq!(
            status_with(&base, None, Some(&format!("http://{host}0")), None).await,
            403
        );
        assert_eq!(
            status_with(&base, None, Some("ftai-app://app"), None).await,
            403
        );
        // 页面经主进程转发来的（令牌对上了）不看 Origin；令牌不对照旧 403
        assert_eq!(
            status_with(&base, None, Some("https://evil.example"), Some(TOKEN)).await,
            200
        );
        assert_eq!(status_with(&base, None, None, Some("wrong")).await, 403);
        // 经隧道打开的插件页面：Origin 就是隧道的 Host，可信 Host 不当作可信 Origin
        web.set_trusted(vec![
            ftai_plugin_host::HostPattern::parse("*.trycloudflare.com").unwrap(),
        ]);
        assert_eq!(
            status_with(
                &base,
                Some("me.trycloudflare.com"),
                Some("https://me.trycloudflare.com"),
                None
            )
            .await,
            200
        );
        assert_eq!(
            status_with(&base, None, Some("https://other.trycloudflare.com"), None).await,
            403
        );
    }

    /// 宿主自己的路径也过这道关：Host 只收本机回环，Origin 另收应用页面的来源。
    #[tokio::test]
    async fn host_paths_take_the_app_origin_and_loopback_hosts_only() {
        let (base, _web) = start_with_plugin_web(true).await;
        let health = |origin: Option<&'static str>, host: Option<&'static str>| {
            let mut request = get(&format!("{base}/health"), Some(TOKEN));
            if let Some(origin) = origin {
                request = request.header("origin", origin);
            }
            if let Some(host) = host {
                request = request.header("host", host);
            }
            async move { request.send().await.unwrap().status().as_u16() }
        };
        assert_eq!(health(None, None).await, 200);
        assert_eq!(health(Some("ftai-app://app"), None).await, 200);
        assert_eq!(health(Some("https://evil.example"), None).await, 403);
        assert_eq!(health(None, Some("rebind.example")).await, 403);
    }

    #[test]
    fn origins_compare_with_default_ports() {
        let headers = |host: &str, origin: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::HOST, HeaderValue::from_str(host).unwrap());
            headers.insert(header::ORIGIN, HeaderValue::from_str(origin).unwrap());
            headers
        };
        let trusted = |_: &str, _: Option<u16>| true;
        assert_eq!(
            admitted(
                &headers("a.example", "https://a.example"),
                trusted,
                true,
                false
            ),
            Ok(())
        );
        assert_eq!(
            admitted(
                &headers("a.example:443", "https://a.example"),
                trusted,
                true,
                false
            ),
            Ok(())
        );
        assert_eq!(
            admitted(
                &headers("a.example", "http://a.example:8080"),
                trusted,
                true,
                false
            ),
            Err(Refusal::Origin)
        );
        assert_eq!(
            admitted(
                &headers("a.example", "chrome-extension://abc"),
                trusted,
                true,
                false
            ),
            Err(Refusal::Origin)
        );
    }

    #[tokio::test]
    async fn plugin_routes_answer_503_while_the_plugin_process_is_down() {
        let (base, _web) = start_with_plugin_web(false).await;
        let response = http_client()
            .get(format!("{base}/dsh-x/api"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 503);
        // 宿主协议自己的路径不受影响
        let response = http_client()
            .get(format!("{base}/client/events"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
    }

    #[tokio::test]
    async fn websocket_upgrades_are_connected_through_to_the_plugin_process() {
        let (base, _web) = start_with_plugin_web(true).await;
        let url = format!("{}/ws-echo", base.replacen("http", "ws", 1));
        let reply = tokio::task::spawn_blocking(move || {
            let (mut socket, _) = tungstenite::connect(url).unwrap();
            socket.send(tungstenite::Message::text("hi")).unwrap();
            loop {
                if let tungstenite::Message::Text(text) = socket.read().unwrap() {
                    return text.to_string();
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(reply, "echo hi");
    }

    #[tokio::test]
    async fn files_are_served_at_the_current_revision_only() {
        let (base, client, _dir, plugins) = start().await;
        client.publish_plugins(&plugins);
        let rev = client.graph().unwrap().rows[0].rev().unwrap().to_owned();
        let response = get(
            &format!("{base}/client/@x/p/client.js?rev={rev}"),
            Some(TOKEN),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert_eq!(
            response.headers()["content-type"],
            "text/javascript; charset=utf-8"
        );
        assert_eq!(response.text().await.unwrap(), "v1");
        let map = get(&format!("{base}/client/@x/p/client.js.map"), Some(TOKEN))
            .send()
            .await
            .unwrap();
        assert_eq!(map.text().await.unwrap(), "{}");
        for path in [
            "/client/@x/p/client.js?rev=0000000000000000",
            "/client/@x/p/../lib/client.js",
            "/client/@x/q/client.js",
            "/client/client.js",
        ] {
            let response = get(&format!("{base}{path}"), Some(TOKEN))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 404, "{path}");
        }
    }
}

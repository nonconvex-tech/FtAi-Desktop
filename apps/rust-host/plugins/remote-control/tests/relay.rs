//! 到服务端的长连接，照 0.12 的 relay.test.ts：对一个本机的假 ft-ai-server（登记接口 + 信封协议的 WebSocket），登记与握手头、
//! 手机消息的往返、服务端断开后重连并重发没确认的帧、握手 404 后重新登记、停止；连上后很快被断开时退避增长，
//! 收到 4000 后只查不连、等连接让出来再重连，两个实例不互顶。

use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ftai_plugin_ftai_account::types::FtaiConnection;
use ftai_plugin_remote_control::api::DesktopIdentity;
use ftai_plugin_remote_control::clients::{ClientEvent, RemoteClients};
use ftai_plugin_remote_control::envelope::{ClientEnvelope, JsonRpcMessage};
use ftai_plugin_remote_control::relay::{Io, LinkStatus, Relay, RelayHost, RelayTiming};
use futures::future::BoxFuture;
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::time::Instant;
use url::Url;

/// 假服务端往一条连接下发的东西。
enum Down {
    Frame(String),
    Close,
    /// 服务端的 4000（顶号、服务端退出、注销登记）。
    Replaced,
}

/// 假服务端记下的与它手里的连接。
#[derive(Default)]
struct Server {
    enrolls: Vec<(Value, HeaderMap)>,
    upgrades: Vec<HeaderMap>,
    /// 每条连接升级的时刻，看重连间隔。
    opened: Vec<Instant>,
    /// 每条连接：往下发的东西。
    sockets: Vec<mpsc::UnboundedSender<Down>>,
    frames: Vec<Value>,
    /// 下一次握手回这个状态码（拒绝升级）。
    reject_next: Option<StatusCode>,
    /// 接下来这么多条连接，升级后立刻关掉。
    close_on_open: usize,
    /// 新连接顶掉上一条（发 4000），同真实服务端。
    takeover: bool,
    /// `GET /servers` 的响应；None 时回 503。
    listing: Option<Value>,
    listing_requests: usize,
}

type Shared = Arc<Mutex<Server>>;

async fn enroll(State(server): State<Shared>, headers: HeaderMap, body: String) -> Response {
    let mut server = server.lock().unwrap();
    server
        .enrolls
        .push((serde_json::from_str(&body).unwrap(), headers));
    let id = format!("srv-{}", server.enrolls.len());
    axum::Json(json!({ "server_id": id, "environment_id": id })).into_response()
}

async fn socket(
    State(server): State<Shared>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if let Some(status) = server.lock().unwrap().reject_next.take() {
        return (
            status,
            axum::Json(json!({ "detail": "Remote app server not found" })),
        )
            .into_response();
    }
    server.lock().unwrap().upgrades.push(headers);
    upgrade.on_upgrade(move |socket| async move {
        let (mut write, mut read) = socket.split();
        let (sender, mut outgoing) = mpsc::unbounded_channel::<Down>();
        {
            let mut server = server.lock().unwrap();
            if server.takeover
                && let Some(previous) = server.sockets.last()
            {
                let _ = previous.send(Down::Replaced);
            }
            if server.close_on_open > 0 {
                server.close_on_open -= 1;
                let _ = sender.send(Down::Close);
            }
            server.opened.push(Instant::now());
            server.sockets.push(sender);
        }
        loop {
            tokio::select! {
                frame = outgoing.recv() => match frame {
                    Some(Down::Frame(text)) => { let _ = write.send(Message::Text(text.into())).await; }
                    Some(Down::Replaced) => {
                        let close = CloseFrame { code: 4000, reason: "replaced".into() };
                        let _ = write.send(Message::Close(Some(close))).await;
                        return;
                    }
                    Some(Down::Close) | None => { let _ = write.send(Message::Close(None)).await; return; }
                },
                message = read.next() => match message {
                    Some(Ok(Message::Text(text))) => server.lock().unwrap().frames.push(serde_json::from_str(&text).unwrap()),
                    Some(Ok(_)) => {}
                    _ => return,
                },
            }
        }
    })
}

async fn list_servers(State(server): State<Shared>) -> Response {
    let mut server = server.lock().unwrap();
    server.listing_requests += 1;
    match &server.listing {
        Some(listing) => axum::Json(listing.clone()).into_response(),
        None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

fn listing(server_id: &str, online: bool) -> Option<Value> {
    Some(json!([{ "server_id": server_id, "online": online }]))
}

async fn fake_server() -> (Shared, String) {
    let server = Shared::default();
    let router = Router::new()
        .route("/api/v1/desktop/remote/servers", get(list_servers))
        .route("/api/v1/desktop/remote/servers/enroll", post(enroll))
        .route("/api/v1/desktop/remote/servers/ws", get(socket))
        .with_state(server.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (server, origin)
}

async fn until(condition: impl Fn() -> bool, label: &str) {
    for _ in 0..600 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out waiting for {label}");
}

/// 桌面一侧：真的虚拟客户端层，上面是一个假的 JSON-RPC（每条请求回一个带方法名的结果）。
struct Desktop {
    identity: DesktopIdentity,
    origin: String,
    clients: Mutex<RemoteClients>,
    received: Mutex<Vec<Value>>,
    statuses: Mutex<Vec<LinkStatus>>,
}

impl Desktop {
    fn statuses(&self) -> Vec<LinkStatus> {
        self.statuses.lock().unwrap().clone()
    }
}

impl RelayHost for Desktop {
    fn identity(&self) -> &DesktopIdentity {
        &self.identity
    }

    fn connection(&self) -> Option<FtaiConnection> {
        Some(FtaiConnection {
            base_url: self.origin.clone(),
            user_id: "u-1".into(),
            headers: vec![("x-token-user-auth".into(), "token-1".into())],
        })
    }

    fn http(&self) -> reqwest::Client {
        // 不读系统代理：本机的假服务端直连
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    fn tunnel<'a>(&'a self, _url: &'a Url) -> BoxFuture<'a, anyhow::Result<Option<Box<dyn Io>>>> {
        Box::pin(async { Ok(None) })
    }

    fn cursor(&self) -> Option<String> {
        self.clients.lock().unwrap().cursor().map(str::to_owned)
    }

    fn opened(&self) {
        self.clients.lock().unwrap().resend();
    }

    fn envelope(&self, envelope: ClientEnvelope) {
        let mut clients = self.clients.lock().unwrap();
        for event in clients.handle(envelope, 0) {
            if let ClientEvent::Received(conn, message) = event {
                self.received
                    .lock()
                    .unwrap()
                    .push(Value::Object(message.clone()));
                if let Some(id) = message.get("id") {
                    let reply = json!({ "id": id, "result": { "echo": message["method"] } });
                    let reply: JsonRpcMessage = reply.as_object().unwrap().clone();
                    clients.send(conn, reply);
                }
            }
        }
    }

    fn status(&self, status: LinkStatus) {
        self.statuses.lock().unwrap().push(status);
    }
}

fn desktop(origin: &str) -> (Arc<Desktop>, Arc<Relay>) {
    desktop_with(
        origin,
        RelayTiming {
            initial_backoff: Duration::from_millis(10),
            max_backoff: Duration::from_millis(50),
            replaced_poll: Duration::from_millis(20),
            ..RelayTiming::default()
        },
    )
}

fn desktop_with(origin: &str, timing: RelayTiming) -> (Arc<Desktop>, Arc<Relay>) {
    let relay = Relay::new(timing);
    let sink = relay.clone();
    let desktop = Arc::new(Desktop {
        identity: DesktopIdentity {
            installation_id: "11111111-2222-4333-8444-555555555555".into(),
            name: "张三的 Mac".into(),
            os: "macos".into(),
            arch: "aarch64".into(),
            app_version: "0.11.14".into(),
        },
        origin: origin.into(),
        clients: Mutex::new(RemoteClients::new(None, move |envelope| {
            sink.send(envelope)
        })),
        received: Mutex::default(),
        statuses: Mutex::default(),
    });
    let host: Weak<dyn RelayHost> = Arc::downgrade(&desktop) as Weak<dyn RelayHost>;
    relay.start(host);
    (desktop, relay)
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
}

fn frame(value: Value) -> Down {
    Down::Frame(value.to_string())
}

fn gaps(opened: &[Instant]) -> Vec<Duration> {
    opened
        .windows(2)
        .map(|pair| pair[1].duration_since(pair[0]))
        .collect()
}

#[tokio::test]
async fn it_enrolls_then_connects_with_the_desktop_headers_and_relays_phone_messages() {
    let (server, origin) = fake_server().await;
    let (desktop, relay) = desktop(&origin);
    until(
        || {
            server.lock().unwrap().sockets.len() == 1
                && desktop.statuses().contains(&LinkStatus::Connected)
        },
        "connection",
    )
    .await;

    {
        let server = server.lock().unwrap();
        let (body, headers) = &server.enrolls[0];
        assert_eq!(
            body,
            &json!({ "name": "张三的 Mac", "os": "macos", "arch": "aarch64", "app_server_version": "0.11.14", "installation_id": "11111111-2222-4333-8444-555555555555" })
        );
        assert_eq!(header(headers, "x-token-user-auth"), "token-1");
        assert_eq!(
            header(headers, "x-ftai-installation-id"),
            "11111111-2222-4333-8444-555555555555"
        );
        assert_eq!(header(headers, "x-ftai-account-id"), "u-1");
        let upgrade = &server.upgrades[0];
        assert_eq!(header(upgrade, "x-token-user-auth"), "token-1");
        assert_eq!(header(upgrade, "x-ftai-server-id"), "srv-1");
        assert_eq!(header(upgrade, "x-ftai-protocol-version"), "3");
        assert_eq!(
            header(upgrade, "x-ftai-name"),
            STANDARD.encode("张三的 Mac")
        );
    }
    assert_eq!(
        desktop.statuses(),
        [LinkStatus::Connecting, LinkStatus::Connected]
    );
    assert_eq!(relay.server_id().as_deref(), Some("srv-1"));

    let socket = server.lock().unwrap().sockets[0].clone();
    socket
        .send(frame(json!({ "type": "client_message", "client_id": "phone", "stream_id": "s", "seq_id": 1, "message": { "id": 1, "method": "initialize" } })))
        .unwrap();
    until(|| server.lock().unwrap().frames.len() == 1, "reply").await;
    assert_eq!(
        *desktop.received.lock().unwrap(),
        [json!({ "id": 1, "method": "initialize" })]
    );
    assert_eq!(
        server.lock().unwrap().frames[0],
        json!({ "type": "server_message", "client_id": "phone", "stream_id": "s", "seq_id": 1, "message": { "id": 1, "result": { "echo": "initialize" } } })
    );
    relay.stop();
}

#[tokio::test]
async fn after_the_server_drops_it_reconnects_without_enrolling_resends_unacknowledged_frames_and_brings_the_cursor()
 {
    let (server, origin) = fake_server().await;
    let (desktop, relay) = desktop(&origin);
    until(
        || server.lock().unwrap().sockets.len() == 1,
        "first connection",
    )
    .await;
    let first = server.lock().unwrap().sockets[0].clone();
    first
        .send(frame(json!({ "type": "client_message", "client_id": "phone", "stream_id": "s", "seq_id": 1, "cursor": "cur-9", "message": { "id": 1, "method": "initialize" } })))
        .unwrap();
    first
        .send(frame(json!({ "type": "client_message", "client_id": "phone", "stream_id": "s", "seq_id": 2, "message": { "id": 2, "method": "thread/start" } })))
        .unwrap();
    until(|| server.lock().unwrap().frames.len() == 2, "replies").await;
    first
        .send(frame(
            json!({ "type": "ack", "client_id": "phone", "stream_id": "s", "seq_id": 1 }),
        ))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    first.send(Down::Close).unwrap();

    until(|| server.lock().unwrap().sockets.len() == 2, "reconnection").await;
    until(|| server.lock().unwrap().frames.len() == 3, "resend").await;
    let server = server.lock().unwrap();
    assert_eq!(server.frames[2]["seq_id"], 2);
    assert_eq!(server.frames[2]["message"]["id"], 2);
    assert_eq!(
        header(&server.upgrades[1], "x-ftai-subscribe-cursor"),
        "cur-9"
    );
    assert_eq!(header(&server.upgrades[1], "x-ftai-server-id"), "srv-1");
    assert_eq!(server.enrolls.len(), 1);
    let statuses = desktop.statuses();
    assert!(statuses.contains(&LinkStatus::Errored));
    assert_eq!(statuses.last(), Some(&LinkStatus::Connected));
    relay.stop();
}

#[tokio::test]
async fn a_404_handshake_means_the_enrollment_is_gone_so_it_enrolls_again_and_stopping_ends_reconnects()
 {
    let (server, origin) = fake_server().await;
    server.lock().unwrap().reject_next = Some(StatusCode::NOT_FOUND);
    let (_desktop, relay) = desktop(&origin);
    until(
        || server.lock().unwrap().sockets.len() == 1,
        "connection after enrolling again",
    )
    .await;
    {
        let server = server.lock().unwrap();
        assert_eq!(server.enrolls.len(), 2);
        assert_eq!(header(&server.upgrades[0], "x-ftai-server-id"), "srv-2");
    }

    assert!(relay.stop());
    assert!(!relay.stop());
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(server.lock().unwrap().sockets.len(), 1);
}

#[tokio::test]
async fn connections_closed_soon_after_opening_back_off_longer_and_longer() {
    let (server, origin) = fake_server().await;
    server.lock().unwrap().close_on_open = usize::MAX;
    let (_desktop, relay) = desktop_with(
        &origin,
        RelayTiming {
            initial_backoff: Duration::from_millis(10),
            max_backoff: Duration::from_millis(160),
            ..RelayTiming::default()
        },
    );
    until(|| server.lock().unwrap().opened.len() >= 6, "reconnections").await;
    relay.stop();

    let gaps = gaps(&server.lock().unwrap().opened);
    // 只断言下限：退避 10、20、40、80、160 毫秒，各减 10% 抖动；runner 再忙也只会更长
    for (gap, backoff) in gaps.iter().zip([10, 20, 40, 80, 160]) {
        assert!(
            *gap >= Duration::from_millis(backoff * 9 / 10),
            "{gap:?} is shorter than the {backoff}ms backoff"
        );
    }
}

#[tokio::test]
async fn a_connection_that_stayed_up_long_enough_reconnects_with_the_shortest_backoff_again() {
    let (server, origin) = fake_server().await;
    server.lock().unwrap().close_on_open = 4;
    let (_desktop, relay) = desktop_with(
        &origin,
        RelayTiming {
            initial_backoff: Duration::from_millis(40),
            max_backoff: Duration::from_secs(5),
            stable_after: Duration::from_millis(50),
            ..RelayTiming::default()
        },
    );
    // 前 4 条连上就断，退避累积到下一次 640 毫秒；第 5 条活够了再断
    until(
        || server.lock().unwrap().opened.len() == 5,
        "fifth connection",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let fifth = server.lock().unwrap().sockets[4].clone();
    fifth.send(Down::Close).unwrap();
    until(
        || server.lock().unwrap().opened.len() == 6,
        "sixth connection",
    )
    .await;
    relay.stop();

    let gaps = gaps(&server.lock().unwrap().opened);
    // 第 5 条活了 80 毫秒起，没清零时间隔至少 80 + 576 毫秒
    assert!(gaps[4] < Duration::from_millis(500), "{:?}", gaps[4]);
}

#[tokio::test]
async fn when_another_instance_holds_the_connection_it_only_checks_until_the_connection_is_free() {
    let (server, origin) = fake_server().await;
    server.lock().unwrap().listing = listing("srv-1", true);
    let (desktop, relay) = desktop(&origin);
    until(|| server.lock().unwrap().sockets.len() == 1, "connection").await;
    let socket = server.lock().unwrap().sockets[0].clone();
    socket.send(Down::Replaced).unwrap();

    until(
        || desktop.statuses().last() == Some(&LinkStatus::Replaced),
        "replaced status",
    )
    .await;
    until(
        || server.lock().unwrap().listing_requests >= 3,
        "more checks",
    )
    .await;
    assert_eq!(server.lock().unwrap().sockets.len(), 1);

    server.lock().unwrap().listing = listing("srv-1", false);
    until(|| server.lock().unwrap().sockets.len() == 2, "reconnection").await;
    until(
        || desktop.statuses().last() == Some(&LinkStatus::Connected),
        "connected status",
    )
    .await;
    assert_eq!(
        desktop.statuses(),
        [
            LinkStatus::Connecting,
            LinkStatus::Connected,
            LinkStatus::Replaced,
            LinkStatus::Connecting,
            LinkStatus::Connected,
        ]
    );
    assert_eq!(server.lock().unwrap().enrolls.len(), 1);
    relay.stop();
}

#[tokio::test]
async fn a_4000_from_a_server_restart_reconnects_without_claiming_another_instance_took_over() {
    let (server, origin) = fake_server().await;
    server.lock().unwrap().listing = listing("srv-1", false);
    let (desktop, relay) = desktop(&origin);
    until(|| server.lock().unwrap().sockets.len() == 1, "connection").await;
    let socket = server.lock().unwrap().sockets[0].clone();
    socket.send(Down::Replaced).unwrap();

    until(|| server.lock().unwrap().sockets.len() == 2, "reconnection").await;
    assert!(!desktop.statuses().contains(&LinkStatus::Replaced));
    relay.stop();
}

#[tokio::test]
async fn a_4000_after_the_enrollment_was_removed_enrolls_again() {
    let (server, origin) = fake_server().await;
    server.lock().unwrap().listing = Some(json!([]));
    let (_desktop, relay) = desktop(&origin);
    until(|| server.lock().unwrap().sockets.len() == 1, "connection").await;
    let socket = server.lock().unwrap().sockets[0].clone();
    socket.send(Down::Replaced).unwrap();

    until(|| server.lock().unwrap().sockets.len() == 2, "reconnection").await;
    let server = server.lock().unwrap();
    assert_eq!(server.enrolls.len(), 2);
    assert_eq!(header(&server.upgrades[1], "x-ftai-server-id"), "srv-2");
    relay.stop();
}

#[tokio::test]
async fn while_the_check_fails_it_shows_an_error_and_does_not_connect() {
    let (server, origin) = fake_server().await;
    let (desktop, relay) = desktop(&origin);
    until(|| server.lock().unwrap().sockets.len() == 1, "connection").await;
    let socket = server.lock().unwrap().sockets[0].clone();
    socket.send(Down::Replaced).unwrap();

    until(
        || server.lock().unwrap().listing_requests >= 3,
        "failed checks",
    )
    .await;
    assert_eq!(server.lock().unwrap().sockets.len(), 1);
    assert_eq!(desktop.statuses().last(), Some(&LinkStatus::Errored));

    server.lock().unwrap().listing = listing("srv-1", false);
    until(|| server.lock().unwrap().sockets.len() == 2, "reconnection").await;
    relay.stop();
}

#[tokio::test]
async fn two_instances_of_one_desktop_do_not_keep_taking_the_connection_from_each_other() {
    let (server, origin) = fake_server().await;
    {
        let mut server = server.lock().unwrap();
        server.takeover = true;
        // 假服务端每次登记给新 id，真实服务端上两个实例是同一个 id
        server.listing = Some(
            json!([{ "server_id": "srv-1", "online": true }, { "server_id": "srv-2", "online": true }]),
        );
    }
    let (first, first_relay) = desktop(&origin);
    until(
        || server.lock().unwrap().sockets.len() == 1,
        "first instance",
    )
    .await;
    let (second, second_relay) = desktop(&origin);
    until(
        || first.statuses().last() == Some(&LinkStatus::Replaced),
        "first instance replaced",
    )
    .await;

    // 退避只有 10 毫秒、每 20 毫秒查一次：互顶的话这段时间足够连上几十次
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(server.lock().unwrap().sockets.len(), 2);
    assert_eq!(second.statuses().last(), Some(&LinkStatus::Connected));

    // 第二个实例退出，连接让出来，第一个实例接回
    second_relay.stop();
    server.lock().unwrap().listing = listing("srv-1", false);
    until(
        || first.statuses().last() == Some(&LinkStatus::Connected),
        "first instance back",
    )
    .await;
    assert_eq!(server.lock().unwrap().sockets.len(), 3);
    first_relay.stop();
}

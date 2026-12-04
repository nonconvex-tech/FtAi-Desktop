//! 交互登录（同 0.12 的 `startOAuthLogin`）：在本机起临时 HTTP 服务接收授权回调，地址同旧版
//! `http://127.0.0.1:<端口>/callback/<服务器地址摘要>`，配置了固定端口或回调地址时用配置的。发现、动态注册、PKCE、换取令牌
//! 交给 rmcp。每次登录都重新动态注册（临时端口每次不同，旧注册登记的回调地址已经对不上），配置了 `oauth.client_id` 的用预先
//! 注册的客户端。5 分钟内没有回调就放弃。
//!
//! 换到令牌后连同注册得到的客户端与这次的回调地址写成一条记录（格式同 0.12）；没换到令牌的注册不留下。换取与写回在单独的
//! 任务里做完，取消或超时也不打断已经开始的写回（同 0.12：Promise 不会被取消）。

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ftai_ext::browser_page::{
    CallbackLocale, CallbackPage, CallbackTone, HoverDetail, HoverIcon, SECURE_HEADERS,
    invalid_callback_page, render_callback_page,
};
use rmcp::transport::auth::{AuthorizationManager, AuthorizationRequest, AuthorizationSession};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

use crate::oauth::{OAuthServer, OAuthStore, callback_address};
use crate::oauth_http::NetworkOAuthHttp;

/// 同旧版：5 分钟内没有回调就放弃这次登录。
pub const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
/// 向授权服务器动态注册时报的客户端名。
const CLIENT_NAME: &str = "FtAi";
/// 回调请求头的长度上限。
const MAX_REQUEST_HEAD: usize = 16 * 1024;

/// 登录回调的设置（`mcp.json` 顶层的 `mcp_oauth_callback_port` / `mcp_oauth_callback_url`）与超时。
pub struct CallbackSettings {
    pub port: Option<u16>,
    pub url: Option<String>,
    pub timeout: Duration,
}

type Outcome = Option<Result<(), String>>;

/// 只结束一次；结束后回调服务随即关闭。
fn finish(outcome: &watch::Sender<Outcome>, result: Result<(), String>) {
    outcome.send_if_modified(move |current| {
        if current.is_some() {
            return false;
        }
        *current = Some(result);
        true
    });
}

/// 一次进行中的登录。丢掉它不取消，[`OAuthLogin::cancel`] 才取消。
pub struct OAuthLogin {
    /// 在浏览器里打开的授权地址。
    pub authorization_url: String,
    outcome: watch::Sender<Outcome>,
}

impl OAuthLogin {
    /// 换到令牌并写下后完成；用户拒绝、超时、取消或换取失败时为失败的原因。
    pub async fn completion(&self) -> Result<(), String> {
        let mut outcome = self.outcome.subscribe();
        match outcome.wait_for(Option::is_some).await {
            Ok(outcome) => outcome.clone().unwrap_or(Ok(())),
            Err(_) => Err("OAuth login cancelled".to_owned()),
        }
    }

    /// 放弃这次登录（再次点登录、删除服务器、插件停用时）。
    pub fn cancel(&self) {
        finish(&self.outcome, Err("OAuth login cancelled".to_owned()));
    }
}

/// 同旧版：配置的回调地址指向本机以外时监听所有网卡，否则只监听回环地址。
fn bind_host(callback_url: Option<&str>) -> &'static str {
    let Some(host) = callback_url
        .and_then(|url| url::Url::parse(url).ok())
        .and_then(|url| url.host_str().map(str::to_owned))
    else {
        return "127.0.0.1";
    };
    match host.as_str() {
        "localhost" | "127.0.0.1" | "[::1]" => "127.0.0.1",
        _ => "0.0.0.0",
    }
}

/// 开始一次交互登录：起回调服务、拿到授权地址。之后在后台等回调，结果经 [`OAuthLogin::completion`] 取。
pub async fn start_login(
    store: OAuthStore,
    server: OAuthServer,
    settings: CallbackSettings,
    http: Arc<NetworkOAuthHttp>,
) -> Result<Arc<OAuthLogin>, String> {
    let listener = TcpListener::bind((
        bind_host(settings.url.as_deref()),
        settings.port.unwrap_or(0),
    ))
    .await
    .map_err(|error| format!("cannot listen for the OAuth callback: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("cannot listen for the OAuth callback: {error}"))?
        .port();
    let redirect = callback_address(&server.url, Some(port), settings.url.as_deref())
        .map_err(|error| error.to_string())?;
    let path = url::Url::parse(&redirect)
        .map_err(|error| error.to_string())?
        .path()
        .to_owned();

    let mut manager = AuthorizationManager::new_with_oauth_http_client(server.url.as_str(), http)
        .await
        .map_err(|error| error.to_string())?;
    let resolution = manager
        .resolve_metadata()
        .await
        .map_err(|error| error.to_string())?;
    manager.set_metadata(resolution.metadata);
    let mut request = AuthorizationRequest::new(redirect.clone()).with_client_name(CLIENT_NAME);
    if let Some(scopes) = server.scopes.as_ref().filter(|scopes| !scopes.is_empty()) {
        request = request.with_scopes(scopes.clone());
    }
    if let Some(client_id) = &server.client_id {
        request = request.with_preregistered_client(client_id.clone());
    }
    let session = AuthorizationSession::new(manager, request)
        .await
        .map_err(|(_, error)| error.to_string())?;
    let mut authorization_url =
        url::Url::parse(session.get_authorization_url()).map_err(|error| error.to_string())?;
    let state = authorization_url
        .query_pairs()
        .find(|(key, _)| key == "state")
        .map(|(_, value)| value.into_owned())
        .ok_or("the server did not start an OAuth authorization")?;
    if let Some(resource) = &server.resource {
        let pairs: Vec<(String, String)> = authorization_url
            .query_pairs()
            .map(|(key, value)| {
                let value = if key == "resource" {
                    resource.clone()
                } else {
                    value.into_owned()
                };
                (key.into_owned(), value)
            })
            .collect();
        authorization_url
            .query_pairs_mut()
            .clear()
            .extend_pairs(pairs);
    }

    let login = Arc::new(OAuthLogin {
        authorization_url: authorization_url.to_string(),
        outcome: watch::channel(None).0,
    });
    let callback = Arc::new(Callback {
        path,
        state,
        redirect,
        answered: AtomicBool::new(false),
        session,
        store,
        server,
        outcome: login.outcome.clone(),
    });
    tokio::spawn(serve(listener, callback, settings.timeout));
    Ok(login)
}

/// 回调服务要的：期望的路径与 state、换取令牌的会话与写到哪里。
struct Callback {
    path: String,
    state: String,
    redirect: String,
    /// 已经收到合格的回调、在换取令牌：之后的请求不再处理。
    answered: AtomicBool,
    session: AuthorizationSession,
    store: OAuthStore,
    server: OAuthServer,
    outcome: watch::Sender<Outcome>,
}

async fn serve(listener: TcpListener, callback: Arc<Callback>, timeout: Duration) {
    let mut finished = callback.outcome.subscribe();
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    let mut connections = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            () = &mut deadline => {
                finish(&callback.outcome, Err("OAuth login timed out".to_owned()));
                break;
            }
            _ = finished.wait_for(Option::is_some) => break,
            accepted = listener.accept() => {
                if let Ok((stream, _)) = accepted {
                    connections.spawn(handle(stream, callback.clone()));
                }
            }
        }
    }
    // 关掉监听与进行中的连接（浏览器的 keep-alive 连接不会自己断）；已经开始的换取不在这里，照常做完
    drop(listener);
    connections.abort_all();
}

async fn respond(stream: &mut TcpStream, status: &str, content_type: Option<&str>, body: &str) {
    let type_header = content_type
        .map(|value| format!("Content-Type: {value}\r\n"))
        .unwrap_or_default();
    let response = format!(
        "HTTP/1.1 {status}\r\n{SECURE_HEADERS}{type_header}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

struct HttpRequest {
    target: String,
    accept_language: Option<String>,
}

/// 读请求头，提取请求目标与 `Accept-Language`；连接断开、头太长或不成样子时为 None。
async fn read_request(stream: &mut TcpStream) -> Option<HttpRequest> {
    let mut head = Vec::new();
    let mut buffer = [0u8; 4096];
    while !head.windows(4).any(|window| window == b"\r\n\r\n") {
        let read = stream.read(&mut buffer).await.ok()?;
        if read == 0 || head.len() + read > MAX_REQUEST_HEAD {
            return None;
        }
        head.extend_from_slice(&buffer[..read]);
    }
    let head = String::from_utf8_lossy(&head);
    let mut lines = head.lines();
    let mut parts = lines.next()?.split_whitespace();
    let (_method, target) = (parts.next()?, parts.next()?);
    let accept_language = lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("accept-language")
            .then(|| value.trim().to_owned())
    });
    Some(HttpRequest {
        target: target.to_owned(),
        accept_language,
    })
}

/// 从 MCP 服务配置里提取展示名、HoverCard 标题与主机名（不暴露完整路径与查询串）。
fn server_display(server: &OAuthServer) -> (String, String, Option<String>) {
    let name = server.name.trim();
    let trigger = if name.is_empty() {
        "MCP".to_owned()
    } else {
        name.to_owned()
    };
    let heading = if name.is_empty() {
        "MCP".to_owned()
    } else {
        format!("MCP · {name}")
    };
    let host = url::Url::parse(&server.url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_owned));
    (trigger, heading, host)
}

/// MCP OAuth 授权成功页：首屏极简，目标服务名与主机端点收纳进 HoverCard。
fn success_page(locale: CallbackLocale, server: &OAuthServer) -> String {
    let (trigger, heading, host) = server_display(server);
    let (tab_title, title, message, body) = match locale {
        CallbackLocale::ZhCn => (
            "授权完成 · FtAi",
            "授权完成",
            "现在可以关闭此页面。",
            "已收到授权回调，FtAi Desktop 正在完成令牌交换与连接。",
        ),
        CallbackLocale::EnUs => (
            "Authorization complete · FtAi",
            "Authorization complete",
            "You can close this page.",
            "Callback received. FtAi Desktop is finishing token exchange and connecting.",
        ),
    };
    render_callback_page(&CallbackPage {
        locale,
        tone: CallbackTone::Success,
        tab_title,
        title,
        message,
        hover: Some(HoverDetail {
            icon: HoverIcon::Plug,
            trigger: &trigger,
            heading: &heading,
            meta: host.as_deref(),
            body: Some(body),
            code: None,
        }),
    })
}

/// MCP OAuth 授权失败页：首屏极简，服务名与 OAuth 原始错误详情收纳进 HoverCard。
fn error_page(locale: CallbackLocale, server: &OAuthServer, detail: &str) -> String {
    let (_trigger, heading, host) = server_display(server);
    let (tab_title, title, message, trigger) = match locale {
        CallbackLocale::ZhCn => (
            "授权未完成 · FtAi",
            "授权未完成",
            "请返回 FtAi Desktop 重试。",
            "查看详情",
        ),
        CallbackLocale::EnUs => (
            "Authorization failed · FtAi",
            "Authorization failed",
            "Return to FtAi Desktop and try again.",
            "Details",
        ),
    };
    render_callback_page(&CallbackPage {
        locale,
        tone: CallbackTone::Error,
        tab_title,
        title,
        message,
        hover: Some(HoverDetail {
            icon: HoverIcon::Info,
            trigger,
            heading: &heading,
            meta: host.as_deref(),
            body: None,
            code: Some(detail),
        }),
    })
}

async fn handle(mut stream: TcpStream, callback: Arc<Callback>) {
    let Some(request) = read_request(&mut stream).await else {
        return;
    };
    let locale = CallbackLocale::from_accept_language(request.accept_language.as_deref())
        .unwrap_or_else(CallbackLocale::from_system);
    let Ok(url) = url::Url::parse("http://127.0.0.1/").and_then(|base| base.join(&request.target))
    else {
        let page = invalid_callback_page(locale);
        respond(
            &mut stream,
            "400 Bad Request",
            Some("text/html; charset=utf-8"),
            &page,
        )
        .await;
        return;
    };
    if url.path() == "/favicon.ico" {
        respond(&mut stream, "404 Not Found", None, "").await;
        return;
    }
    // 路径不对的请求（浏览器预取等）不算回调，继续等
    if url.path() != callback.path || callback.answered.load(Ordering::SeqCst) {
        let page = invalid_callback_page(locale);
        respond(
            &mut stream,
            "400 Bad Request",
            Some("text/html; charset=utf-8"),
            &page,
        )
        .await;
        return;
    }
    let param = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    if let Some(error) = param("error") {
        let message = match param("error_description") {
            Some(description) => format!("{error}: {description}"),
            None => error,
        };
        let page = error_page(locale, &callback.server, &message);
        respond(
            &mut stream,
            "400 Bad Request",
            Some("text/html; charset=utf-8"),
            &page,
        )
        .await;
        finish(
            &callback.outcome,
            Err(format!("OAuth authorization failed: {message}")),
        );
        return;
    }
    let code = param("code");
    let Some(code) = code.filter(|_| param("state").as_deref() == Some(callback.state.as_str()))
    else {
        let page = invalid_callback_page(locale);
        respond(
            &mut stream,
            "400 Bad Request",
            Some("text/html; charset=utf-8"),
            &page,
        )
        .await;
        finish(
            &callback.outcome,
            Err("OAuth callback is missing the code or has a mismatched state".to_owned()),
        );
        return;
    };
    if callback.answered.swap(true, Ordering::SeqCst) {
        let page = invalid_callback_page(locale);
        respond(
            &mut stream,
            "400 Bad Request",
            Some("text/html; charset=utf-8"),
            &page,
        )
        .await;
        return;
    }
    let page = success_page(locale, &callback.server);
    respond(
        &mut stream,
        "200 OK",
        Some("text/html; charset=utf-8"),
        &page,
    )
    .await;
    let issuer = param("iss");
    // 单独的任务：回调服务关闭时不打断换取与写回
    tokio::spawn(async move {
        let result = exchange(&callback, &code, issuer.as_deref()).await;
        finish(&callback.outcome, result);
    });
}

/// 换取令牌，连同注册结果与回调地址写成一条记录（同 0.12 的 `saveTokens`：预先注册的客户端不写注册结果）。
async fn exchange(callback: &Callback, code: &str, issuer: Option<&str>) -> Result<(), String> {
    let tokens = callback
        .session
        .handle_callback_with_issuer(code, &callback.state, issuer)
        .await
        .map_err(|error| error.to_string())?;
    let mut grant = json!({ "url": callback.server.url, "redirectUrl": callback.redirect });
    if callback.server.client_id.is_none() {
        let (client_id, _) = callback
            .session
            .get_credentials()
            .await
            .map_err(|error| error.to_string())?;
        grant["clientInformation"] = json!({ "client_id": client_id });
    }
    grant["tokens"] = serde_json::to_value(tokens).map_err(|error| error.to_string())?;
    callback
        .store
        .write(&callback.server.name, &callback.server.url, grant)
        .await
        .map_err(|error| format!("{error:#}"))
}

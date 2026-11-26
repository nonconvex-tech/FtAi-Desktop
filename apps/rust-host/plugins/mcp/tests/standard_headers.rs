//! SEP-2243 的标准请求头（`Mcp-Method`、`Mcp-Name`）。服务端是 rmcp 自带的 streamable HTTP 服务端，它按请求的
//! `MCP-Protocol-Version` 校验这些头，不低于 2026-07-28 时缺了就以 -32020 拒绝。插件经自己的 HTTP 一层（出网插件的客户端，
//! src/http.rs）连上去：
//! - 新版协议的服务端：走一遍探测、列工具、调工具，再关掉重开重新连一次。
//! - 旧版服务端（不认识探测，有会话）：另外走 initialize 回退、initialized 通知，以及会话过期后的重建。
//!
//! 每个 POST 在进服务端之前记下请求头：协议版本不低于 2026-07-28 的，都要带与正文方法一致的 `Mcp-Method`。
//! 另有一个中间代理只转发协议版本、丢掉其余 `Mcp-*` 头，用来复现升级验收里的一个问题：探测被服务端以 -32020 拒绝，
//! rmcp 不回退到 initialize，连接失败。

mod support;

use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use rmcp::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, DiscoverResult,
    ErrorCode, ErrorData, ListToolsResult, PaginatedRequestParams, ProtocolVersion,
    ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::SessionManager;
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde_json::{Value, json};
use support::{Harness, Options, harness};

/// 一个 `echo` 工具。`modern` 为假时是旧版服务端：不认识探测、回「方法不存在」，客户端回退到 initialize。
/// （同 rmcp 自己的 test_discover_http_client_startup.rs。只声明旧版本号不行：服务端在探测阶段就回「版本不兼容」，
/// 客户端不回退。）
#[derive(Clone)]
struct Echo {
    modern: bool,
}

impl ServerHandler for Echo {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }

    async fn discover(
        &self,
        _context: RequestContext<RoleServer>,
    ) -> Result<DiscoverResult, ErrorData> {
        if !self.modern {
            return Err(ErrorData::new(
                ErrorCode::METHOD_NOT_FOUND,
                "Method not found",
                None,
            ));
        }
        Ok(DiscoverResult::from_server_info(
            self.supported_protocol_versions().into_owned(),
            self.get_info(),
        ))
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let Value::Object(schema) =
            json!({ "type": "object", "properties": { "text": { "type": "string" } } })
        else {
            unreachable!()
        };
        Ok(ListToolsResult::with_all_items(vec![Tool::new(
            "echo",
            "Echo the text.",
            Arc::new(schema),
        )]))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let text = request
            .arguments
            .as_ref()
            .and_then(|arguments| arguments.get("text"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(text),
        ])))
    }
}

/// 服务端收到的一个 POST（中间代理改动之前）：正文的方法（应答没有）与相关的请求头。
#[derive(Debug, Clone)]
struct Post {
    method: Option<String>,
    version: Option<String>,
    mcp_method: Option<String>,
    mcp_name: Option<String>,
}

#[derive(Clone, Default)]
struct Wire {
    posts: Arc<Mutex<Vec<Post>>>,
    /// 中间代理只转发 `MCP-Protocol-Version` 与 `Mcp-Session-Id`，丢掉其余 `Mcp-*`。
    strip: bool,
}

fn header(parts: &http::request::Parts, name: &str) -> Option<String> {
    parts
        .headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

async fn record(State(wire): State<Wire>, request: Request, next: Next) -> Response {
    let (mut parts, body) = request.into_parts();
    if parts.method != http::Method::POST {
        return next.run(Request::from_parts(parts, body)).await;
    }
    let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap();
    let message: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    wire.posts.lock().unwrap().push(Post {
        method: message["method"].as_str().map(str::to_owned),
        version: header(&parts, "mcp-protocol-version"),
        mcp_method: header(&parts, "mcp-method"),
        mcp_name: header(&parts, "mcp-name"),
    });
    if wire.strip {
        let dropped: Vec<_> = parts
            .headers
            .keys()
            .filter(|name| {
                let name = name.as_str();
                name.starts_with("mcp-")
                    && name != "mcp-protocol-version"
                    && name != "mcp-session-id"
            })
            .cloned()
            .collect();
        for name in dropped {
            parts.headers.remove(name);
        }
    }
    next.run(Request::from_parts(parts, Body::from(bytes)))
        .await
}

struct Server {
    url: String,
    wire: Wire,
    sessions: Arc<LocalSessionManager>,
}

/// 起 rmcp 的服务端：新版协议时无会话（2026-07-28 去掉了会话），旧版协议时有会话。
async fn serve(modern: bool, strip: bool) -> Server {
    let sessions = Arc::new(LocalSessionManager::default());
    let service = StreamableHttpService::new(
        move || Ok(Echo { modern }),
        sessions.clone(),
        StreamableHttpServerConfig::default().with_legacy_session_mode(!modern),
    );
    let wire = Wire {
        strip,
        ..Wire::default()
    };
    let router = axum::Router::new()
        .nest_service("/mcp", service)
        .layer(axum::middleware::from_fn_with_state(wire.clone(), record));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    Server {
        url,
        wire,
        sessions,
    }
}

impl Server {
    fn posts(&self) -> Vec<Post> {
        self.wire.posts.lock().unwrap().clone()
    }

    /// 服务端结束全部会话（空闲回收、重启）：带旧会话 id 的请求随后收到 404。
    async fn expire(&self) {
        let ids: Vec<_> = self
            .sessions
            .sessions
            .read()
            .await
            .keys()
            .cloned()
            .collect();
        assert!(!ids.is_empty(), "no session to expire");
        for id in ids {
            self.sessions.close_session(&id).await.unwrap();
        }
    }
}

/// 协议版本不低于 2026-07-28 的 POST 都带着与正文一致的 `Mcp-Method`，调工具的还带着工具名（`Mcp-Name`）。
/// 应答没有方法，不在此列。返回各请求的方法与协议版本。
fn checked(posts: &[Post]) -> Vec<(String, String)> {
    posts
        .iter()
        .filter_map(|post| {
            let method = post.method.clone()?;
            let version = post.version.clone().unwrap_or_default();
            if version.as_str() >= ProtocolVersion::STANDARD_HEADERS.as_str() {
                assert_eq!(
                    post.mcp_method.as_deref(),
                    Some(method.as_str()),
                    "{post:?}"
                );
                if method == "tools/call" {
                    assert_eq!(post.mcp_name.as_deref(), Some("echo"), "{post:?}");
                }
            }
            Some((method, version))
        })
        .collect()
}

fn count(seen: &[(String, String)], method: &str) -> usize {
    seen.iter().filter(|(seen, _)| seen == method).count()
}

async fn connect(url: &str) -> Harness {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "demo": { "url": url } } })),
        ..Options::default()
    })
    .await;
    h.ready("demo").await;
    h
}

async fn echo(h: &Harness, text: &str) -> (bool, String) {
    let result = h.execute("mcp__demo__echo", json!({ "text": text })).await;
    (result.is_error, result.text())
}

/// 关掉再打开：传输从头建起，同断线后的重连。
async fn reconnect(h: &mut Harness) {
    h.call("setEnabled", json!({ "name": "demo", "enabled": false }))
        .await
        .unwrap();
    h.wait_state("demo", "disabled").await;
    h.call("setEnabled", json!({ "name": "demo", "enabled": true }))
        .await
        .unwrap();
    h.ready("demo").await;
}

#[tokio::test]
async fn every_request_on_the_2026_07_28_protocol_carries_mcp_method() {
    let server = serve(true, false).await;
    let mut h = connect(&server.url).await;
    assert_eq!(echo(&h, "one").await, (false, "one".to_owned()));
    reconnect(&mut h).await;
    assert_eq!(echo(&h, "two").await, (false, "two".to_owned()));

    let seen = checked(&server.posts());
    assert_eq!(count(&seen, "server/discover"), 2, "{seen:?}");
    assert!(count(&seen, "tools/list") >= 2, "{seen:?}");
    assert_eq!(count(&seen, "tools/call"), 2, "{seen:?}");
    // 探测成功后就没有 initialize 了，每个请求都按新版协议发
    assert_eq!(count(&seen, "initialize"), 0, "{seen:?}");
    assert!(
        seen.iter()
            .all(|(_, version)| version == ProtocolVersion::LATEST.as_str()),
        "{seen:?}"
    );
}

#[tokio::test]
async fn a_legacy_server_falls_back_to_initialize_and_recovers_an_expired_session() {
    let server = serve(false, false).await;
    let mut h = connect(&server.url).await;
    assert_eq!(echo(&h, "one").await, (false, "one".to_owned()));
    server.expire().await;
    assert_eq!(echo(&h, "two").await, (false, "two".to_owned()));
    reconnect(&mut h).await;
    assert_eq!(echo(&h, "three").await, (false, "three".to_owned()));

    let seen = checked(&server.posts());
    // 首次连接、会话过期后的重建、重开各一次
    assert_eq!(count(&seen, "server/discover"), 2, "{seen:?}");
    assert_eq!(count(&seen, "initialize"), 3, "{seen:?}");
    assert_eq!(count(&seen, "notifications/initialized"), 3, "{seen:?}");
    // 回退之后都按旧版协议发，过期的那次调用重试了一次
    let legacy = ProtocolVersion::V_2025_11_25.as_str();
    let calls: Vec<_> = seen
        .iter()
        .filter(|(method, _)| method == "tools/call")
        .collect();
    assert_eq!(calls.len(), 4, "{seen:?}");
    assert!(
        calls.iter().all(|(_, version)| version == legacy),
        "{seen:?}"
    );
}

#[tokio::test]
async fn a_proxy_that_drops_the_mcp_headers_makes_discover_fail_with_header_mismatch() {
    let server = serve(true, true).await;
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "demo": { "url": server.url } } })),
        ..Options::default()
    })
    .await;
    let entry = h.wait_state("demo", "failed").await;
    assert!(
        entry["error"]
            .as_str()
            .unwrap()
            .contains("-32020: missing required Mcp-Method header"),
        "{entry}"
    );
    let posts = server.posts();
    // 插件发出的探测带着 Mcp-Method，是中间丢掉的；-32020 不算旧版服务端，不回退到 initialize
    let discover = &posts[0];
    assert_eq!(discover.method.as_deref(), Some("server/discover"));
    assert_eq!(discover.mcp_method.as_deref(), Some("server/discover"));
    assert_eq!(
        discover.version.as_deref(),
        Some(ProtocolVersion::LATEST.as_str())
    );
    assert!(
        posts
            .iter()
            .all(|post| post.method.as_deref() != Some("initialize")),
        "{posts:?}"
    );
}

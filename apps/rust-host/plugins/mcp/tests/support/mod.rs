//! 服务层用例的共用部分，照 0.12 的 tests/harness.ts：Agent 核心、凭据文件、出网插件与本插件组成的宿主，测试用的 stdio 服务器
//! （tests/fixture/stdio.rs，真实起进程）与进程内的 HTTP 服务器（同一份处理逻辑）。

#![allow(dead_code)]

pub mod gateway;
pub mod oauth;
#[path = "../fixture/server.rs"]
mod server;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use ftai_agent::engine::Engine;
use ftai_agent::registry::{Assemble, ToolRegistry, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentRef, PreToolDecision, ToolExecution, ToolsPreExecute};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider};
use ftai_plugin_mcp::{FTAI_MCP, FtaiMcp};
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use server::{Action, Fixture};

/// 测试用的 stdio 服务器。
pub fn fixture_bin() -> &'static str {
    env!("CARGO_BIN_EXE_ftai-mcp-fixture")
}

/// 0.12 的 fixture-server.ts 的几个工具。
pub fn fixture_tools() -> Value {
    json!([
        {
            "name": "add",
            "title": "Add Tool",
            "description": "Add two numbers.",
            "inputSchema": { "type": "object", "properties": { "a": { "type": "number" }, "b": { "type": "number" } }, "required": ["a", "b"] }
        },
        {
            "name": "greet",
            "description": "Greet someone.",
            "inputSchema": { "type": "object", "properties": { "name": { "type": "string" } } }
        },
        { "name": "echo", "inputSchema": { "type": "object" } },
        { "name": "fail", "inputSchema": { "type": "object" } },
        { "name": "crash", "inputSchema": { "type": "object" } },
        { "name": "change", "inputSchema": { "type": "object" } },
        { "name": "slow", "inputSchema": { "type": "object" } },
        { "name": "dotted.name", "inputSchema": { "type": "object" } }
    ])
}

/// stdio 服务器的配置：规格作为第一个参数。
pub fn stdio(spec: Value) -> Value {
    json!({ "command": fixture_bin(), "args": [spec.to_string()] })
}

/// 默认的 stdio 服务器（0.12 harness 的 FIXTURE）。
pub fn fixture() -> Value {
    stdio(json!({ "tools": fixture_tools(), "instructions": "Use add to add numbers." }))
}

/// 0.12 的 app-fixture-server.ts：带界面的工具、只给 App 的、只给模型的、界面元数据写错的、界面 MIME 不对的。
pub const UI: &str = "ui://fixture/weather.html";

pub fn app_fixture() -> Value {
    let html = "<!doctype html><html><body><script>parent.postMessage({ method: 'ui/initialize' }, '*')</script></body></html>";
    stdio(json!({
        "tools": [
            { "name": "show-weather", "inputSchema": { "type": "object" }, "_meta": { "ui": { "resourceUri": UI } } },
            { "name": "refresh-weather", "inputSchema": { "type": "object" }, "_meta": { "ui": { "resourceUri": UI, "visibility": ["app"] } } },
            { "name": "model-only", "inputSchema": { "type": "object" }, "_meta": { "ui": { "visibility": ["model"] } } },
            { "name": "broken-ui", "inputSchema": { "type": "object" }, "_meta": { "ui": { "visibility": ["admin"] } } },
            { "name": "bad-ui", "inputSchema": { "type": "object" }, "_meta": { "ui": { "resourceUri": "ui://fixture/bad.html" } } },
            { "name": "client-capabilities", "inputSchema": { "type": "object" } }
        ],
        "contents": {
            UI: [{
                "uri": UI,
                "mimeType": "text/html;profile=mcp-app",
                "text": html,
                "_meta": { "ui": { "csp": { "connectDomains": ["https://api.example.com"] }, "prefersBorder": true } }
            }],
            "ui://fixture/bad.html": [{ "uri": "ui://fixture/bad.html", "mimeType": "text/html", "text": "<html></html>" }]
        }
    }))
}

// ── 进程内的 HTTP 服务器 ──────────────────────────────────────────────────────

struct HttpState {
    fixture: Mutex<Fixture>,
    headers: Mutex<Vec<HeaderMap>>,
    /// 给了时没带这个令牌的请求一律 401。
    token: Option<String>,
    /// 给了时是有状态的服务器：`initialize` 开会话，带未知会话 id 的请求回 404。
    sessions: Option<Mutex<Sessions>>,
}

/// 有状态的服务器的会话表与计数（同 0.12 的 session.test.ts 的 `sessionServer`）。
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionCounts {
    pub opened: u32,
    pub not_found: u32,
    pub executed: u32,
}

#[derive(Default)]
struct Sessions {
    open: Vec<String>,
    counts: SessionCounts,
    /// 打开时带会话 id 的 `tools/call` 一律回 404（会话一开就被回收）。
    reject_calls: bool,
}

pub struct HttpFixture {
    pub url: String,
    state: Arc<HttpState>,
}

impl HttpFixture {
    /// 收到的每个 POST 的请求头。
    pub fn headers(&self) -> Vec<HeaderMap> {
        self.state.headers.lock().unwrap().clone()
    }

    fn sessions(&self) -> std::sync::MutexGuard<'_, Sessions> {
        self.state
            .sessions
            .as_ref()
            .expect("not a session fixture")
            .lock()
            .unwrap()
    }

    pub fn counts(&self) -> SessionCounts {
        self.sessions().counts
    }

    /// 结束现有的全部会话，同服务端的空闲回收。
    pub fn expire(&self) {
        self.sessions().open.clear();
    }

    pub fn reject_calls(&self) {
        self.sessions().reject_calls = true;
    }
}

const SESSION_HEADER: &str = "mcp-session-id";

async fn post(State(state): State<Arc<HttpState>>, headers: HeaderMap, body: Bytes) -> Response {
    state.headers.lock().unwrap().push(headers.clone());
    if let Some(token) = &state.token {
        let expected = format!("Bearer {token}");
        if headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            != Some(&expected)
        {
            return (
                StatusCode::UNAUTHORIZED,
                [(header::WWW_AUTHENTICATE, "Bearer")],
            )
                .into_response();
        }
    }
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let mut opened = None;
    if let Some(sessions) = &state.sessions {
        let mut sessions = sessions.lock().unwrap();
        let method = message["method"].as_str();
        match headers
            .get(SESSION_HEADER)
            .and_then(|value| value.to_str().ok())
        {
            Some(id) => {
                let known = sessions.open.iter().any(|open| open == id);
                if !known || (sessions.reject_calls && method == Some("tools/call")) {
                    sessions.counts.not_found += 1;
                    return (StatusCode::NOT_FOUND, "Session not found").into_response();
                }
            }
            None if method == Some("initialize") => {
                sessions.counts.opened += 1;
                let id = format!("session-{}", sessions.counts.opened);
                sessions.open.push(id.clone());
                opened = Some(id);
            }
            None => return StatusCode::BAD_REQUEST.into_response(),
        }
        if method == Some("tools/call") {
            sessions.counts.executed += 1;
        }
    }
    let action = state.fixture.lock().unwrap().handle(&message);
    let messages = match action {
        Action::Send(messages) => messages,
        Action::Delay(ms, messages) => {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            messages
        }
        Action::Exit(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    // 只回应答（无状态的 JSON 响应）；通知要 SSE，这里不发
    let mut response = match messages
        .into_iter()
        .find(|message| message.get("id").is_some())
    {
        Some(reply) => (
            [(header::CONTENT_TYPE, "application/json")],
            reply.to_string(),
        )
            .into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    };
    if let Some(id) = opened {
        response
            .headers_mut()
            .insert(SESSION_HEADER, id.parse().unwrap());
    }
    response
}

/// 起一个 streamable HTTP 服务器（只回 JSON，不开 SSE）。
pub async fn http_fixture(spec: Value, token: Option<&str>) -> HttpFixture {
    serve_http(HttpState {
        fixture: Mutex::new(Fixture::new(spec)),
        headers: Mutex::default(),
        token: token.map(str::to_owned),
        sessions: None,
    })
    .await
}

/// 同 [`http_fixture`]，但有会话：`initialize` 开会话，带未知会话 id 的请求回 404。
pub async fn http_session_fixture(spec: Value) -> HttpFixture {
    serve_http(HttpState {
        fixture: Mutex::new(Fixture::new(spec)),
        headers: Mutex::default(),
        token: None,
        sessions: Some(Mutex::default()),
    })
    .await
}

async fn serve_http(state: HttpState) -> HttpFixture {
    let state = Arc::new(state);
    let app = axum::Router::new()
        .route(
            "/mcp",
            axum::routing::post(post)
                .get(|| async { StatusCode::METHOD_NOT_ALLOWED })
                .delete(|| async { StatusCode::METHOD_NOT_ALLOWED }),
        )
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    HttpFixture { url, state }
}

// ── 宿主协议的客户端 ──────────────────────────────────────────────────────────

struct Lines(mpsc::UnboundedReceiver<String>);

impl futures::Stream for Lines {
    type Item = String;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<String>> {
        self.0.poll_recv(cx)
    }
}

pub struct Client {
    next_id: u64,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
        Client {
            next_id: 1,
            to_host,
            from_host,
        }
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(20), self.from_host.recv())
            .await
            .expect("remote call timed out")
            .unwrap();
        let frame: Value = serde_json::from_str(&frame).unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

// ── 宿主 ─────────────────────────────────────────────────────────────────────

pub struct Options {
    pub file: Option<Value>,
    pub start_servers: bool,
    /// 宿主的分级（`ftai_ext::presence`）；不给时一直是 Attended。
    pub presence: Option<Arc<ftai_ext::presence::Presence>>,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            file: None,
            start_servers: true,
            presence: None,
        }
    }
}

pub struct Harness {
    pub dir: tempfile::TempDir,
    pub app: App,
    pub engine: Arc<Engine>,
    pub registry: Arc<ToolRegistry>,
    pub mcp: Arc<FtaiMcp>,
    pub credentials: Arc<dyn CredentialProvider>,
    pub client: Client,
    remote: Arc<Remote>,
    pub path: PathBuf,
}

pub async fn harness(options: Options) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mcp.json");
    if let Some(file) = &options.file {
        std::fs::write(&path, file.to_string()).unwrap();
    }
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    if let Some(presence) = &options.presence {
        app.context()
            .provide(ftai_ext::presence::PRESENCE, presence.clone())
            .unwrap();
    }
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: dir.path().into(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    app.context()
        .provide(CREDENTIALS, credentials.clone())
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: dir.path().to_path_buf(),
        agents_home: dir.path().join("agents"),
        default_cwd: dir.path().to_path_buf(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_mcp::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": dir.path().join("fetch-proxy.json") }),
        ),
        (
            "mcp",
            json!({ "configPath": path, "startServers": options.start_servers }),
        ),
    ])
    .unwrap();
    for plugin in ["agent", "network", "mcp"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    let registry = engine.registry().clone();
    let mcp = app.context().get(FTAI_MCP).unwrap();
    Harness {
        dir,
        app,
        engine,
        registry,
        mcp,
        credentials,
        client: Client::connect(remote.clone()),
        remote,
        path,
    }
}

/// `ftaiMcp.watch` 的推送（单独一条连接，不与 `call` 的应答交错）。
pub struct Watch(Client);

impl Watch {
    /// 等下一个 `type` 为 `kind` 的事件。
    pub async fn next(&mut self, kind: &str) -> Value {
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(20), self.0.from_host.recv())
                .await
                .expect("watch timed out")
                .unwrap();
            let frame: Value = serde_json::from_str(&frame).unwrap();
            if frame["item"]["type"] == kind {
                return frame["item"].clone();
            }
        }
    }
}

impl Harness {
    pub fn watch(&self) -> Watch {
        let client = Client::connect(self.remote.clone());
        client
            .to_host
            .send(json!({ "id": 1, "method": "ftaiMcp.watch", "params": null }).to_string())
            .unwrap();
        Watch(client)
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.client.call(&format!("ftaiMcp.{method}"), params).await
    }

    pub async fn list(&mut self) -> Vec<Value> {
        self.call("list", Value::Null)
            .await
            .unwrap()
            .as_array()
            .cloned()
            .unwrap()
    }

    pub async fn server(&mut self, name: &str) -> Option<Value> {
        self.list()
            .await
            .into_iter()
            .find(|entry| entry["name"] == name)
    }

    /// 等服务器到某个状态，返回那时的列表项。
    pub async fn wait_state(&mut self, name: &str, state: &str) -> Value {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            let entry = self.server(name).await;
            if let Some(entry) = &entry
                && entry["state"] == state
            {
                return entry.clone();
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{name} never became {state}: {entry:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub async fn ready(&mut self, name: &str) -> Value {
        self.wait_state(name, "ready").await
    }

    /// 模型这一步看得到的工具名。
    pub fn tool_names(&self) -> Vec<String> {
        self.registry
            .view("s1")
            .into_iter()
            .map(|tool| tool.schema.name)
            .collect()
    }

    pub fn has_tool(&self, name: &str) -> bool {
        self.tool_names().iter().any(|tool| tool == name)
    }

    pub fn system_prompt(&self) -> String {
        self.system_prompt_after(&[])
    }

    /// 这些会话事件之后一步的系统提示（已加载的工具按事件推出，同 Agent 核心）。
    pub fn system_prompt_after(&self, events: &[Event]) -> String {
        let toolset = self.registry.toolset("s1");
        let tools = ftai_agent::deferred::step_tools(&toolset, events);
        self.registry.system_prompt(&Assemble {
            session_id: "s1",
            cwd: self.dir.path(),
            events,
            tools: &tools,
            deferred: &toolset.deferred,
        })
    }

    fn exec(&self, session: &str, name: &str, args: &Value) -> ToolExecution {
        ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: "call".into(),
            name: name.into(),
            arguments: args.to_string(),
            agent: AgentRef {
                id: session.into(),
                cwd: None,
            },
            model: None,
        }
    }

    /// `tools/pre-execute` 的结论（内层默认放行）。
    pub async fn decide(&self, session: &str, name: &str) -> PreToolDecision {
        self.app
            .context()
            .waterfall::<ToolsPreExecute, _, _>(self.exec(session, name, &json!({})), |_| async {
                PreToolDecision::Allow
            })
            .await
    }

    /// 直接执行一个工具（不经审批）。
    pub async fn execute(&self, name: &str, args: Value) -> ToolResult {
        self.execute_raw(name, &args.to_string()).await
    }

    /// 用原始参数文本直接执行一个工具（测 JSON 语法错误与 schema 校验）。
    pub async fn execute_raw(&self, name: &str, raw_args: &str) -> ToolResult {
        let tool = self
            .registry
            .view("s1")
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap_or_else(|| panic!("{name} is not registered"));
        let mut exec = self.exec("s1", name, &Value::Null);
        exec.arguments = raw_args.into();
        tool.executor
            .execute(exec, self.dir.path().to_path_buf())
            .await
    }

    /// 建一个会话，记下它的权限档位（read-only、guardian、danger-full-access）与两个开关，同新会话写下的三条。
    pub fn session(&self, id: &str, preset: &str) {
        let store = SessionStore::new(self.dir.path());
        let cwd = self.dir.path().to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        writer.append(permission_events(preset)).unwrap();
    }

    pub fn file(&self) -> Value {
        serde_json::from_str(&std::fs::read_to_string(&self.path).unwrap()).unwrap()
    }

    pub fn write_file(&self, value: &Value) {
        std::fs::write(&self.path, value.to_string()).unwrap();
    }
}

/// 等一个条件成立（20 秒）。
pub async fn wait_until(what: &str, mut condition: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !condition() {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// 照 0.12 的 oauth.ts 存一份 OAuth 令牌（0.12 的设置页登录后写下的同一条凭据记录：作用域 `ftai-mcp`，名字是
/// `server-` 加 sha256(名字\0地址) 的前 32 位）。
pub async fn store_oauth_tokens(harness: &Harness, server: &str, url: &str, token: &str) {
    use futures::FutureExt;
    use sha2::{Digest, Sha256};
    let digest: String = Sha256::digest(format!("{server}\0{url}").as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let key = ftai_plugin_credentials_keyring::CredentialKey::new(
        "ftai-mcp",
        &format!("server-{}", &digest[..32]),
    )
    .unwrap();
    let payload =
        json!({ "url": url, "tokens": { "access_token": token, "token_type": "Bearer" } });
    harness
        .credentials
        .modify_record(
            &key,
            Box::new(move |_| {
                async move {
                    Ok(Some(
                        ftai_plugin_credentials_keyring::CredentialRecord::Grant { payload },
                    ))
                }
                .boxed()
            }),
        )
        .await
        .unwrap();
}

/// 一个预设写下的三条权限事件（预设表同组合包的 permission 行）。
pub fn permission_events(preset: &str) -> Vec<Event> {
    let (mode, policy) = match preset {
        "read-only" => ("read-only", "ask"),
        "workspace-write" | "guardian" => ("workspace-write", "ask"),
        "danger-full-access" => ("danger-full-access", "never"),
        other => panic!("unknown preset {other}"),
    };
    vec![
        Event::new("permission/preset", json!({ "preset": preset })),
        Event::new("sandbox/mode", json!({ "mode": mode })),
        Event::new("approval/policy", json!({ "policy": policy })),
    ]
}

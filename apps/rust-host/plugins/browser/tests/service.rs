//! 服务层（由 0.12 的 `service.test.ts` 翻译）：真的 Agent 核心，经宿主协议开 serve 流、交回结果。走一遍：调用经 serve 流交给
//! 界面、界面交回结果后整理给模型；没有界面、取消、流断开、轮末；权限按模式判定；子 agent 收起工具；截图存成附件交给模型，模型
//! 不收图时换成说明。
//!
//! 「替我审批」接真的 guardian 插件，审查模型由模拟网关答。与 0.12 不同的用例（等别的线）：侧聊 Rust 还没有。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use ftai_agent::attachments::ATTACHMENTS;
use ftai_agent::engine::FollowItem;
use ftai_agent::interactions::{InteractionItem, Outcome};
use ftai_agent::registry::{Tool, ToolContent, ToolRegistry, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::availability::{AvailabilityService, CAPABILITY_AVAILABILITY};
use ftai_ext::{
    AgentRef, CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, PreAssemble,
    PreAssemblePoint, RouteCredentials, SessionEventNotice, SessionEventPoint, ToolErrorInfo,
    ToolExecution,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_llm::{ErrorCode, LlmError};
use ftai_plugin_browser::GRANT_RECORD;
use ftai_plugin_browser::result::definitions;
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, now_millis};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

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

/// 宿主协议的客户端：按请求 id 分发帧，可同时开流与发调用。
#[derive(Clone)]
struct Client {
    to_host: mpsc::UnboundedSender<String>,
    routes: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Value>>>>,
    next_id: Arc<Mutex<u64>>,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, mut from_host) = mpsc::unbounded_channel::<String>();
        tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
        let routes: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Value>>>> = Arc::default();
        let routing = routes.clone();
        tokio::spawn(async move {
            while let Some(line) = from_host.recv().await {
                let frame: Value = serde_json::from_str(&line).unwrap();
                let id = frame["id"].as_u64().unwrap();
                if let Some(route) = routing.lock().unwrap().get(&id) {
                    let _ = route.send(frame);
                }
            }
        });
        Client {
            to_host,
            routes,
            next_id: Arc::new(Mutex::new(1)),
        }
    }

    fn send(&self, method: &str, params: Value) -> (u64, mpsc::UnboundedReceiver<Value>) {
        let id = {
            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            *next
        };
        let (sender, receiver) = mpsc::unbounded_channel();
        self.routes.lock().unwrap().insert(id, sender);
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        (id, receiver)
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, Value> {
        let (_, mut frames) = self.send(method, params);
        let frame = tokio::time::timeout(Duration::from_secs(10), frames.recv())
            .await
            .expect("remote call timed out")
            .unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

/// 一条 serve 流（界面）：收到的帧逐个记下。
struct Ui {
    id: u64,
    frames: Arc<Mutex<Vec<Value>>>,
    client: Client,
}

impl Ui {
    fn open(client: &Client) -> Ui {
        let (id, mut receiver) = client.send("ftaiBrowser.serve", Value::Null);
        let frames: Arc<Mutex<Vec<Value>>> = Arc::default();
        let seen = frames.clone();
        tokio::spawn(async move {
            while let Some(frame) = receiver.recv().await {
                if let Some(item) = frame.get("item") {
                    seen.lock().unwrap().push(item.clone());
                }
            }
        });
        Ui {
            id,
            frames,
            client: client.clone(),
        }
    }

    /// 开流并等到 `ready`：之后的调用一定交给它。
    async fn ready(client: &Client) -> Ui {
        let ui = Ui::open(client);
        wait_until(|| !ui.frames().is_empty()).await;
        ui
    }

    fn frames(&self) -> Vec<Value> {
        self.frames.lock().unwrap().clone()
    }

    fn calls(&self) -> Vec<Value> {
        self.frames()
            .into_iter()
            .filter(|frame| frame["type"] == "call")
            .collect()
    }

    async fn wait_for_calls(&self, count: usize) -> Vec<Value> {
        wait_until(|| self.calls().len() >= count).await;
        self.calls()
    }

    fn close(&self) {
        self.client
            .to_host
            .send(json!({ "cancel": self.id }).to_string())
            .unwrap();
    }
}

async fn wait_until(mut ready: impl FnMut() -> bool) {
    for _ in 0..400 {
        if ready() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out waiting");
}

struct Harness {
    _dir: tempfile::TempDir,
    home: PathBuf,
    app: App,
    routes: Arc<ModelRoutes>,
    registry: Arc<ToolRegistry>,
    client: Client,
    sites: PathBuf,
    /// 模拟网关收到的审查请求。
    reviews: Arc<Mutex<Vec<Value>>>,
    /// Chrome 扩展开不开放（能力键的可用性），用例里可以翻转。
    availability: Arc<Availability>,
}

struct Options {
    chrome: bool,
    /// 组合 guardian 插件（「替我审批」的审查）。
    guardian: bool,
    /// 组合 sessions 插件，事先记下这些侧聊（0.12 写下的记录）。
    side_chats: Option<&'static [&'static str]>,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            chrome: true,
            guardian: false,
            side_chats: None,
        }
    }
}

/// 内存里的可用性：只有 `@ftai/browser-extension` 一个开关，其他键不可用。
struct Availability(tokio::sync::watch::Sender<bool>);

impl AvailabilityService for Availability {
    fn subscribe(&self, key: &str) -> tokio::sync::watch::Receiver<bool> {
        if key == "@ftai/browser-extension" {
            self.0.subscribe()
        } else {
            tokio::sync::watch::channel(false).1
        }
    }
}

async fn harness(options: Options) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let sites = home.join("sites.json");
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_agent::attachments::plugin()).unwrap();
    app.register(ftai_plugin_browser::plugin()).unwrap();
    app.register(ftai_plugin_guardian::plugin()).unwrap();
    app.register(ftai_plugin_sessions::plugin()).unwrap();
    // Chrome 套还是内置套由能力键 `@ftai/browser-extension` 的可用性决定
    let availability = Arc::new(Availability(tokio::sync::watch::Sender::new(
        options.chrome,
    )));
    app.context()
        .provide(
            CAPABILITY_AVAILABILITY,
            availability.clone() as Arc<dyn AvailabilityService>,
        )
        .unwrap();
    let mut composition = vec![
        ("agent", Value::Null),
        ("attachments", json!({ "home": home })),
        ("browser", json!({ "sitePermissionsPath": sites })),
    ];
    if options.guardian {
        composition.push(("guardian", json!({ "auditFile": home.join("audit.jsonl") })));
    }
    if let Some(side_chats) = options.side_chats {
        let table: serde_json::Map<String, Value> = side_chats
            .iter()
            .map(|id| ((*id).to_owned(), json!({ "startSeq": 1 })))
            .collect();
        std::fs::create_dir_all(home.join("storages")).unwrap();
        std::fs::write(
            home.join("storages").join("ftai_sessions.json"),
            json!({ "unit": { "name": "ftai_sessions", "version": 1 }, "global": null, "tables": { "side_chats": table } })
                .to_string(),
        )
        .unwrap();
        composition.push(("sessions", json!({ "home": home })));
    }
    app.compose(&composition).unwrap();
    for (plugin, _) in composition {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let registry = app.context().get(ENGINE).unwrap().registry().clone();
    Harness {
        _dir: dir,
        home,
        app,
        routes,
        registry,
        client: Client::connect(remote),
        sites,
        reviews: Arc::default(),
        availability,
    }
}

/// 模型路由的凭据（测试不发请求）。
struct NoCredentials;

impl CredentialSource for NoCredentials {
    fn credentials(
        &self,
        _provider: &str,
        _api: ftai_ext::ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        async {
            Err(LlmError::new(
                ErrorCode::MissingCredential,
                "no requests in this test",
            ))
        }
        .boxed()
    }
}

impl Harness {
    /// 登记模型 `ftai/m1`，收不收图由 `images` 定。
    fn route(&self, images: bool) {
        let model = ModelSpec {
            id: "m1".into(),
            name: "M1".into(),
            api: ModelApi::OpenaiCompletions,
            context_window: 100_000,
            max_output_tokens: 8_192,
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
            images,
            hidden: false,
            reserve_output: false,
            compat: None,
        };
        let route = ModelRoute {
            provider: "ftai".into(),
            display_name: "FTAI".into(),
            models: vec![model],
        };
        self.routes
            .register(
                &self.app.context().child("route"),
                route,
                Arc::new(NoCredentials),
            )
            .unwrap();
    }

    /// 写一个会话：从第 `turn` 轮开始，另加一些事件。
    fn session(&self, id: &str, turn: u64, extra: Vec<Event>) {
        let store = SessionStore::new(&self.home);
        let cwd = self.home.to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        let mut events = extra;
        events.push(Event::new("turn/start", json!({ "turn": turn })));
        writer.append(events).unwrap();
    }

    fn tool(&self, name: &str) -> Tool {
        self.registry
            .view("any")
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap_or_else(|| panic!("{name} is not registered"))
    }

    /// 模型调一次工具（在后台跑，好在中途交回结果）。
    fn execute(
        &self,
        session: &str,
        name: &str,
        args: Value,
        call_id: &str,
    ) -> tokio::task::JoinHandle<ToolResult> {
        let tool = self.tool(name);
        let mut args = args;
        args["display_title"] = "动作".into();
        let exec = ToolExecution {
            root_call_id: None,
            token: "t".into(),
            call_id: call_id.into(),
            name: name.into(),
            arguments: args.to_string(),
            agent: AgentRef {
                id: session.into(),
                cwd: None,
            },
            model: None,
        };
        let home = self.home.clone();
        tokio::spawn(async move { tool.executor.execute(exec, home).await })
    }

    async fn complete(&self, call_id: &str, outcome: Value) {
        self.client
            .call(
                "ftaiBrowser.complete",
                json!({ "callId": call_id, "outcome": outcome }),
            )
            .await
            .unwrap();
    }

    async fn request_permission(&self, call_id: &str, ask: Value) -> Value {
        self.client
            .call(
                "ftaiBrowser.requestPermission",
                json!({ "callId": call_id, "ask": ask }),
            )
            .await
            .unwrap()
    }

    async fn end_turn(&self, session: &str, turn: u64) {
        self.end_turn_because(session, turn, json!({ "kind": "completed" }))
            .await;
    }

    /// 这一轮以给定的原因结束（`turn/end` 的 `reason`）。
    async fn end_turn_because(&self, session: &str, turn: u64, reason: Value) {
        self.app
            .context()
            .emit::<SessionEventPoint>(SessionEventNotice {
                session_id: session.into(),
                event: json!({ "type": "turn/end", "data": { "turn": turn, "reason": reason } }),
            })
            .await;
    }
}

fn ok() -> Value {
    json!({ "kind": "ok", "fields": { "url": "https://shop.example/" } })
}

fn parse(result: &ToolResult) -> Value {
    serde_json::from_str(&result.text()).unwrap()
}

// ── 调用经 serve 流交给界面 ───────────────────────────────────────────────────

#[tokio::test]
async fn the_newest_stream_runs_calls_and_the_outcome_is_rendered_for_the_model() {
    let h = harness(Options::default()).await;
    assert_eq!(h.registry.view("any").len(), 21);
    assert_eq!(
        harness(Options {
            chrome: false,
            ..Options::default()
        })
        .await
        .registry
        .view("any")
        .len(),
        20
    );
    h.session("s1", 3, Vec::new());
    let older = Ui::ready(&h.client).await;
    let newer = Ui::ready(&h.client).await;
    wait_until(|| newer.frames() == [json!({ "type": "ready" })] && older.frames().len() == 1)
        .await;
    let result = h.execute(
        "s1",
        "browser_click",
        json!({ "tabId": "browser:a1", "ref": "@e1" }),
        "call-1",
    );
    let calls = newer.wait_for_calls(1).await;
    assert!(older.calls().is_empty());
    assert_eq!(
        calls[0],
        json!({ "type": "call", "callId": "call-1", "sessionId": "s1", "turn": 3, "tool": "browser_click", "arguments": { "tabId": "browser:a1", "ref": "@e1", "display_title": "动作" } })
    );
    h.complete("call-1", ok()).await;
    let result = result.await.unwrap();
    assert!(!result.is_error);
    assert_eq!(
        result.text(),
        json!({ "status": "ok", "url": "https://shop.example/" }).to_string()
    );
}

/// Chrome 扩展开不开放在运行中翻转（如登录、换公司时可用性先置为不可用、拉到后再恢复）：两套里一样的工具注册在插件作用域上，
/// 模型正在执行的调用不被打断，界面交回结果后照常交给模型；翻回来以后同一份注册还在。
#[tokio::test]
async fn a_call_in_flight_survives_the_availability_flipping() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    let ui = Ui::ready(&h.client).await;
    let result = h.execute(
        "s1",
        "browser_click",
        json!({ "tabId": "external:i1:7", "ref": "@e1" }),
        "call-1",
    );
    ui.wait_for_calls(1).await;
    h.availability.0.send_replace(false);
    tokio::time::sleep(Duration::from_millis(50)).await;
    h.availability.0.send_replace(true);
    tokio::time::sleep(Duration::from_millis(50)).await;
    h.complete("call-1", ok()).await;
    let result = result.await.unwrap();
    assert!(!result.is_error, "{}", result.text());
    assert_eq!(
        result.text(),
        json!({ "status": "ok", "url": "https://shop.example/" }).to_string()
    );
}

#[tokio::test]
async fn failures_carry_the_rendered_json_without_an_error_prefix() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    let ui = Ui::ready(&h.client).await;
    let result = h.execute(
        "s1",
        "browser_read",
        json!({ "tabId": "browser:a1" }),
        "call-1",
    );
    ui.wait_for_calls(1).await;
    h.complete(
        "call-1",
        json!({ "kind": "error", "source": "builtin", "code": "guest_unavailable" }),
    )
    .await;
    let result = result.await.unwrap();
    assert!(result.is_error);
    assert_eq!(
        result.error,
        Some(ToolErrorInfo::new(
            "BrowserToolFailure",
            "FTAI_BROWSER_FAILED"
        ))
    );
    assert_eq!(parse(&result)["code"], "browser_page_crashed");
}

#[tokio::test]
async fn without_a_ui_the_browser_is_unavailable_and_the_model_must_stop() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    let result = h
        .execute("s1", "browser_tabs", json!({}), "call-1")
        .await
        .unwrap();
    let value = parse(&result);
    assert_eq!(value["code"], "browser_unavailable");
    assert!(value["nextStep"].as_str().unwrap().starts_with("Stop"));
}

#[tokio::test]
async fn a_cancelled_call_sends_a_cancel_frame_and_late_outcomes_are_ignored() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    let ui = Ui::ready(&h.client).await;
    let result = h.execute(
        "s1",
        "browser_snapshot",
        json!({ "tabId": "browser:a1" }),
        "call-1",
    );
    ui.wait_for_calls(1).await;
    // 这一轮被取消时 Agent 核心丢掉执行
    result.abort();
    let _ = result.await;
    wait_until(|| {
        ui.frames()
            .contains(&json!({ "type": "cancel", "callId": "call-1" }))
    })
    .await;
    h.complete("call-1", ok()).await;
}

#[tokio::test]
async fn closing_the_stream_ends_its_pending_calls_as_unavailable() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    let ui = Ui::ready(&h.client).await;
    let result = h.execute(
        "s1",
        "browser_snapshot",
        json!({ "tabId": "browser:a1" }),
        "call-1",
    );
    ui.wait_for_calls(1).await;
    ui.close();
    assert_eq!(parse(&result.await.unwrap())["code"], "browser_unavailable");
}

#[tokio::test]
async fn a_turn_that_used_the_browser_ends_with_a_turn_end_frame() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    h.session("s2", 1, Vec::new());
    let ui = Ui::ready(&h.client).await;
    let result = h.execute("s1", "browser_tabs", json!({}), "call-1");
    ui.wait_for_calls(1).await;
    h.complete("call-1", json!({ "kind": "tabs", "tabs": [] }))
        .await;
    result.await.unwrap();
    h.end_turn("s1", 1).await;
    h.end_turn("s2", 1).await;
    wait_until(|| ui.frames().iter().any(|frame| frame["type"] == "turnEnd")).await;
    assert_eq!(
        ui.frames()
            .into_iter()
            .filter(|frame| frame["type"] == "turnEnd")
            .collect::<Vec<_>>(),
        [json!({ "type": "turnEnd", "sessionId": "s1", "turn": 1, "completed": true })]
    );
}

#[tokio::test]
async fn the_turn_end_frame_says_whether_the_turn_completed() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    let ui = Ui::ready(&h.client).await;
    // 用户停止、出错、宿主退出：界面据此只释放、不关标签（用户可能正要接手）
    let reasons = [
        json!({ "kind": "aborted", "reason": { "kind": "user" } }),
        json!({ "kind": "error", "error": { "message": "x" } }),
        json!({ "kind": "interrupted" }),
        json!({ "kind": "max-tokens" }),
        json!({ "kind": "completed" }),
    ];
    for (index, reason) in reasons.iter().enumerate() {
        let call = format!("call-{index}");
        let result = h.execute("s1", "browser_tabs", json!({}), &call);
        ui.wait_for_calls(index + 1).await;
        h.complete(&call, json!({ "kind": "tabs", "tabs": [] }))
            .await;
        result.await.unwrap();
        h.end_turn_because("s1", 1, reason.clone()).await;
        wait_until(|| {
            ui.frames()
                .iter()
                .filter(|frame| frame["type"] == "turnEnd")
                .count()
                > index
        })
        .await;
    }
    let completed: Vec<Value> = ui
        .frames()
        .into_iter()
        .filter(|frame| frame["type"] == "turnEnd")
        .map(|frame| frame["completed"].clone())
        .collect();
    assert_eq!(completed, [false, false, false, false, true]);
}

#[tokio::test]
async fn the_tab_list_mentions_chrome_only_in_conversations_that_used_it() {
    let h = harness(Options::default()).await;
    let call = |name: &str, arguments: Value| {
        Event::new(
            "tool/call",
            json!({ "callId": "earlier", "step": 1, "name": name, "arguments": arguments.to_string() }),
        )
    };
    h.session(
        "plain",
        1,
        vec![call(
            "browser_open",
            json!({ "url": "https://shop.example/" }),
        )],
    );
    h.session(
        "asked",
        1,
        vec![call(
            "browser_open",
            json!({ "url": "https://shop.example/", "browser": "chrome" }),
        )],
    );
    h.session(
        "dragged",
        1,
        vec![call(
            "browser_read",
            json!({ "tabId": "external:inst-1:12" }),
        )],
    );
    let ui = Ui::ready(&h.client).await;
    let mut texts = Vec::new();
    for (index, session) in ["plain", "asked", "dragged"].into_iter().enumerate() {
        let call_id = format!("call-{index}");
        let result = h.execute(session, "browser_tabs", json!({}), &call_id);
        ui.wait_for_calls(index + 1).await;
        h.complete(
            &call_id,
            json!({ "kind": "tabs", "tabs": [], "chromeUnavailable": { "code": "browser_disconnected" } }),
        )
        .await;
        texts.push(result.await.unwrap().text());
    }
    assert!(!texts[0].contains("chromeUnavailable"), "{}", texts[0]);
    assert!(texts[0].contains(r#"{"tabs":[]}"#));
    for text in &texts[1..] {
        assert!(text.contains("chromeUnavailable"), "{text}");
    }
}

/// 1×1 的 PNG。
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/// 截图之后给模型的那段文字。
const VIEWPORT: &str = r#"{"status":"ok","kind":"viewport","width":10,"height":5,"scale":1}"#;

/// 会话 `s1` 用 `ftai/m1` 截一张图，返回给模型的结果。
async fn screenshot(h: &Harness, data_url: &str) -> ToolResult {
    let selection = Event::new(
        "model/selection",
        json!({ "provider": "ftai", "model": "m1" }),
    );
    h.session("s1", 1, vec![selection]);
    // 当前模型只看活着的会话
    h.app.context().get(ENGINE).unwrap().session("s1").unwrap();
    let ui = Ui::ready(&h.client).await;
    let result = h.execute(
        "s1",
        "browser_screenshot",
        json!({ "tabId": "browser:a1" }),
        "call-1",
    );
    ui.wait_for_calls(1).await;
    h.complete(
        "call-1",
        json!({ "kind": "image", "dataUrl": data_url, "width": 10, "height": 5, "scale": 1, "shot": "viewport" }),
    )
    .await;
    result.await.unwrap()
}

/// 结果的各块：图片记成 `image <媒体类型>`，文字原样。
fn blocks(result: &ToolResult) -> Vec<String> {
    result
        .content
        .iter()
        .map(|block| match block {
            ToolContent::Text { text } => text.clone(),
            ToolContent::Image { attachment: image } => {
                format!("image {}", image.media_type.as_str())
            }
        })
        .collect()
}

#[tokio::test]
async fn screenshots_go_to_a_model_that_accepts_images_as_stored_images() {
    // 同 0.12 的 render：先截图，再每段文字各一块；截图存进图片附件，并另存带扩展名的本机文件写进摘要 `path`
    let h = harness(Options::default()).await;
    h.route(true);
    let result = screenshot(&h, &format!("data:image/png;base64,{PNG}")).await;
    let items = blocks(&result);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0], "image image/png");
    let summary: Value = serde_json::from_str(&items[1]).unwrap();
    let path = summary["path"].as_str().expect("saved screenshot path");
    assert!(path.ends_with("/screenshot.png"), "{path}");
    let expected = base64::engine::general_purpose::STANDARD
        .decode(PNG)
        .unwrap();
    assert_eq!(std::fs::read(path).unwrap(), expected);
    assert_eq!(
        summary,
        json!({
            "status": "ok",
            "kind": "viewport",
            "width": 10,
            "height": 5,
            "scale": 1,
            "path": path,
        })
    );
    let ToolContent::Image { attachment: image } = &result.content[0] else {
        unreachable!()
    };
    let store = h.app.context().get(ATTACHMENTS).unwrap();
    store.read_image(image).await.unwrap();
}

#[tokio::test]
async fn screenshots_become_a_note_when_they_cannot_reach_the_model() {
    let unavailable = |reason: &str| format!("[screenshot unavailable: {reason}]");
    let png = format!("data:image/png;base64,{PNG}");
    // 模型不收图但图片合规：模型拿不到图，仍落盘给出 `path` 供按需转发给用户
    let h = harness(Options::default()).await;
    h.route(false);
    let text_only = blocks(&screenshot(&h, &png).await);
    assert_eq!(text_only.len(), 2);
    assert_eq!(
        text_only[0],
        unavailable("model \"m1\" does not accept images")
    );
    let text_only_summary: Value = serde_json::from_str(&text_only[1]).unwrap();
    let text_only_path = text_only_summary["path"]
        .as_str()
        .expect("saved screenshot path for text-only model");
    assert!(
        text_only_path.ends_with("/screenshot.png"),
        "{text_only_path}"
    );
    assert!(std::path::Path::new(text_only_path).is_file());
    // 路由目录里没有这个模型（0.12 查模型信息出错）
    let h = harness(Options::default()).await;
    assert_eq!(
        blocks(&screenshot(&h, &png).await),
        [
            unavailable("the image could not be stored"),
            VIEWPORT.to_owned()
        ]
    );
    // 不是 data URL
    let h = harness(Options::default()).await;
    h.route(true);
    assert_eq!(
        blocks(&screenshot(&h, "https://example.com/a.png").await),
        [
            unavailable("the image data is invalid"),
            VIEWPORT.to_owned()
        ]
    );
    // 内容坏了：按准入规则拒收，说明是附件服务的原文，且不落盘、不带 `path`
    let h = harness(Options::default()).await;
    h.route(true);
    let corrupt = blocks(&screenshot(&h, "data:image/png;base64,iVBORw0KGgo=").await);
    assert!(
        corrupt[0].starts_with("[screenshot unavailable: "),
        "{}",
        corrupt[0]
    );
    assert_ne!(corrupt[0], unavailable("the image could not be stored"));
    assert_eq!(corrupt[1], VIEWPORT);
}

// ── 权限 ─────────────────────────────────────────────────────────────────────

fn shop() -> Value {
    json!({ "kind": "access", "origin": "https://shop.example", "url": "https://shop.example/cart", "browser": "builtin" })
}

/// 一次在等界面的 browser_open。
async fn pending(h: &Harness, extra: Vec<Event>) -> (Ui, tokio::task::JoinHandle<ToolResult>) {
    h.session("s1", 1, extra);
    let ui = Ui::ready(&h.client).await;
    let result = h.execute(
        "s1",
        "browser_open",
        json!({ "url": "https://shop.example/cart" }),
        "call-1",
    );
    ui.wait_for_calls(1).await;
    (ui, result)
}

/// 一个预设写下的三条权限事件（同新会话写下的）。
fn preset(name: &str) -> Vec<Event> {
    let (mode, policy) = match name {
        "read-only" => ("read-only", "ask"),
        "guardian" => ("workspace-write", "ask"),
        "danger-full-access" => ("danger-full-access", "never"),
        other => panic!("unknown preset {other}"),
    };
    vec![
        Event::new("permission/preset", json!({ "preset": name })),
        Event::new("sandbox/mode", json!({ "mode": mode })),
        Event::new("approval/policy", json!({ "policy": policy })),
    ]
}

/// 界面：订阅审批卡，按给定结论应答，记下出过的卡。
fn approver(h: &Harness, outcome: Outcome) -> Arc<Mutex<Vec<Value>>> {
    let engine = h.app.context().get(ENGINE).unwrap();
    let mut interactions = engine.interactions().watch();
    let cards = Arc::new(Mutex::new(Vec::new()));
    let seen = cards.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = &item {
                seen.lock()
                    .unwrap()
                    .push(serde_json::to_value(&item).unwrap());
                engine.interactions().respond(id, outcome);
            }
        }
    });
    cards
}

/// 会话里记下的审批（`approval/asked` 与 `approval/decided` 的数据）。
fn approvals(h: &Harness) -> Vec<(String, Value)> {
    let engine = h.app.context().get(ENGINE).unwrap();
    engine
        .session("s1")
        .unwrap()
        .unwrap()
        .events_json()
        .into_iter()
        .filter(|event| event["type"] == "approval/asked" || event["type"] == "approval/decided")
        .map(|event| {
            (
                event["type"].as_str().unwrap().to_owned(),
                event["data"].clone(),
            )
        })
        .collect()
}

/// 审查请求里待审操作的 JSON。
fn planned_action(request: &Value) -> Value {
    let content = &request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "user")
        .unwrap()["content"];
    let text = content
        .as_str()
        .or_else(|| content[0]["text"].as_str())
        .unwrap();
    let start = text.find("Planned action JSON:\n").unwrap() + "Planned action JSON:\n".len();
    let end = text.find("\n>>> APPROVAL REQUEST END").unwrap();
    serde_json::from_str(&text[start..end]).unwrap()
}

/// 模拟的模型网关（Chat Completions）：先调一次 browser_open，拿到工具结果后收尾。审查请求记下来，站点访问放行、上传拒绝。
async fn start_gateway(reviews: Arc<Mutex<Vec<Value>>>) -> String {
    async fn completions(
        axum::extract::State(reviews): axum::extract::State<Arc<Mutex<Vec<Value>>>>,
        body: String,
    ) -> String {
        let request: Value = serde_json::from_str(&body).unwrap();
        if body.contains(">>> APPROVAL REQUEST START") {
            let (outcome, rationale) = match planned_action(&request)["tool"].as_str() {
                Some("upload_browser_files") => ("deny", "uploads local files to a third party"),
                _ => ("allow", "the user asked to open the cart"),
            };
            reviews.lock().unwrap().push(request);
            let verdict = json!({ "risk_level": "medium", "user_authorization": "high", "outcome": outcome, "rationale": rationale });
            let chunks = [
                json!({ "choices": [{ "delta": { "content": verdict.to_string() } }] }),
                json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
            ];
            let mut body: String = chunks
                .iter()
                .map(|chunk| format!("data: {chunk}\n\n"))
                .collect();
            body.push_str("data: [DONE]\n\n");
            return body;
        }
        let after_tool = request["messages"]
            .as_array()
            .and_then(|messages| messages.last())
            .is_some_and(|message| message["role"] == "tool");
        let arguments =
            json!({ "url": "https://shop.example/cart", "display_title": "动作" }).to_string();
        let chunks = if after_tool {
            vec![
                json!({ "choices": [{ "delta": { "content": "Done." } }] }),
                json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
            ]
        } else {
            vec![
                json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "function": { "name": "browser_open", "arguments": arguments } }] } }] }),
                json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
            ]
        };
        let mut body: String = chunks
            .iter()
            .map(|chunk| format!("data: {chunk}\n\n"))
            .collect();
        body.push_str("data: [DONE]\n\n");
        body
    }
    let app = axum::Router::new()
        .route(
            "/api/v1/llm/chat/completions",
            axum::routing::post(completions),
        )
        .with_state(reviews);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// 模拟网关的路由：固定的地址与令牌。
struct GatewayRoute(String);

impl CredentialSource for GatewayRoute {
    fn credentials(
        &self,
        _provider: &str,
        _api: ftai_ext::ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let credentials = RouteCredentials {
            base_url: format!("{}/api/v1/llm", self.0),
            api_key: Some("test-token".into()),
            headers: Default::default(),
        };
        async move { Ok(credentials) }.boxed()
    }
}

impl Harness {
    /// 在会话 `s1` 里以「请求批准」发一条消息：模型调 browser_open，等界面交回。
    async fn turn_with_browser_call(&self) -> (Ui, String, mpsc::UnboundedReceiver<FollowItem>) {
        self.browser_turn("read-only").await
    }

    /// 登记经模拟网关的模型 `gateway/m1`（第三方路由：审查用会话当前的模型），在会话 `s1` 里按 `preset` 发一条消息：模型调
    /// browser_open，等界面交回。
    async fn browser_turn(
        &self,
        preset: &str,
    ) -> (Ui, String, mpsc::UnboundedReceiver<FollowItem>) {
        let url = start_gateway(self.reviews.clone()).await;
        let model = ModelSpec {
            id: "m1".into(),
            name: "M1".into(),
            api: ModelApi::OpenaiCompletions,
            context_window: 100_000,
            max_output_tokens: 8_192,
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
            images: false,
            hidden: false,
            reserve_output: false,
            compat: Some(CompletionsCompat {
                supports_developer_role: false,
                supports_store: false,
                max_tokens_field: MaxTokensField::MaxTokens,
                supports_reasoning_effort: false,
            }),
        };
        self.routes
            .register(
                &self.app.context().child("gateway-route"),
                ModelRoute {
                    provider: "gateway".into(),
                    display_name: "Gateway".into(),
                    models: vec![model],
                },
                Arc::new(GatewayRoute(url)),
            )
            .unwrap();
        let engine = self.app.context().get(ENGINE).unwrap();
        let ui = Ui::ready(&self.client).await;
        let follow = engine.create("s1", None).await.unwrap().follow(-1);
        turn::prompt(
            &engine,
            Prompt {
                session_id: "s1".into(),
                request_id: "req-1".into(),
                texts: vec!["Open the cart".into()],
                attachments: Vec::new(),
                setup: Some(Setup {
                    cwd: None,
                    permission_preset: preset.into(),
                    provider: "gateway".into(),
                    model: "m1".into(),
                    reasoning_effort: None,
                }),
                mode: Mode::Queue,
                client_time_zone: None,
            },
        )
        .await
        .unwrap();
        let call_id = ui.wait_for_calls(1).await[0]["callId"]
            .as_str()
            .unwrap()
            .to_owned();
        (ui, call_id, follow)
    }
}

/// 跟随到这一轮结束（运行状态回到 false）。
async fn until_idle(follow: &mut mpsc::UnboundedReceiver<FollowItem>) {
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), follow.recv())
            .await
            .expect("follow timed out")
            .expect("follow closed");
        if matches!(item, FollowItem::Status { running: false }) && started {
            return;
        }
        started |= matches!(item, FollowItem::Status { running: true });
    }
}

#[tokio::test]
async fn asking_shows_a_card_inside_the_turn_with_the_chosen_scope() {
    let h = harness(Options::default()).await;
    let cards = approver(&h, Outcome::AllowedOnce);
    let (_ui, call_id, mut follow) = h.turn_with_browser_call().await;
    // 界面先交来卡上选的范围，再应答审批
    h.client
        .call(
            "ftaiBrowser.chooseGrant",
            json!({ "callId": call_id, "grant": "session" }),
        )
        .await
        .unwrap();
    assert_eq!(
        h.request_permission(&call_id, shop()).await,
        json!({ "result": "allowed" })
    );
    h.complete(&call_id, ok()).await;
    until_idle(&mut follow).await;

    let cards = cards.lock().unwrap().clone();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0]["toolName"], "browser_open");
    assert_eq!(cards[0]["callId"], call_id.as_str());
    assert_eq!(cards[0]["reason"], "Allow access to https://shop.example");
    let recorded = approvals(&h);
    assert_eq!(recorded.len(), 2, "{recorded:?}");
    assert_eq!(recorded[0].0, "approval/asked");
    assert_eq!(recorded[0].1["toolName"], "browser_open");
    assert_eq!(recorded[0].1["callId"], call_id.as_str());
    assert_eq!(
        recorded[0].1["reason"],
        "Allow access to https://shop.example"
    );
    assert_eq!(
        recorded[1],
        (
            "approval/decided".into(),
            json!({ "id": recorded[0].1["id"], "outcome": "allowed-once" })
        )
    );
    let engine = h.app.context().get(ENGINE).unwrap();
    let grants: Vec<Value> = engine
        .session("s1")
        .unwrap()
        .unwrap()
        .events_json()
        .into_iter()
        .filter(|event| event["type"] == GRANT_RECORD)
        .map(|event| event["data"].clone())
        .collect();
    assert_eq!(
        grants,
        [json!({ "kind": "access", "origin": "https://shop.example" })]
    );
}

#[tokio::test]
async fn rejected_and_cancelled_cards_do_not_allow() {
    // 拒绝
    let h = harness(Options::default()).await;
    let _cards = approver(&h, Outcome::Rejected);
    let (_ui, call_id, mut follow) = h.turn_with_browser_call().await;
    assert_eq!(
        h.request_permission(&call_id, shop()).await,
        json!({ "result": "declined", "decision": "decline" })
    );
    h.complete(&call_id, ok()).await;
    until_idle(&mut follow).await;

    // 卡片还在等时这一轮被取消：按取消结束（不算用户对站点的回答），卡片撤掉
    let h = harness(Options::default()).await;
    let engine = h.app.context().get(ENGINE).unwrap();
    let mut interactions = engine.interactions().watch();
    let (_ui, call_id, mut follow) = h.turn_with_browser_call().await;
    let asking = {
        let client = h.client.clone();
        let call_id = call_id.clone();
        tokio::spawn(async move {
            client
                .call(
                    "ftaiBrowser.requestPermission",
                    json!({ "callId": call_id, "ask": shop() }),
                )
                .await
                .unwrap()
        })
    };
    let card = tokio::time::timeout(Duration::from_secs(10), interactions.recv())
        .await
        .unwrap()
        .unwrap();
    let InteractionItem::Approval { id, .. } = card else {
        panic!("expected an approval card, got {card:?}");
    };
    turn::cancel(&engine, "s1").unwrap();
    assert_eq!(
        asking.await.unwrap(),
        json!({ "result": "declined", "decision": "cancel" })
    );
    let withdrawn = tokio::time::timeout(Duration::from_secs(10), interactions.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(withdrawn, InteractionItem::Resolved { id: resolved } if resolved == id));
    until_idle(&mut follow).await;
    assert_eq!(approvals(&h)[1].1["outcome"], "cancelled");
}

#[tokio::test]
async fn asking_outside_a_turn_declines() {
    // 会话由测试写下、没有进行中的一轮：申请不出去，按拒绝（权限是安全边界，出错不放行）
    let h = harness(Options::default()).await;
    let cards = approver(&h, Outcome::AllowedOnce);
    let (_ui, _result) = pending(&h, preset("read-only")).await;
    assert_eq!(
        h.request_permission("call-1", shop()).await,
        json!({ "result": "declined", "decision": "decline" })
    );
    assert!(cards.lock().unwrap().is_empty());
}

#[tokio::test]
async fn full_access_allows_and_guardian_never_asks_the_user() {
    let full = harness(Options::default()).await;
    let cards = approver(&full, Outcome::AllowedOnce);
    let (_ui, _result) = pending(&full, preset("danger-full-access")).await;
    assert_eq!(
        full.request_permission("call-1", shop()).await,
        json!({ "result": "allowed" })
    );
    // 「替我审批」：没有组合 guardian 时按审查失败拒绝，不出卡
    let guardian = harness(Options::default()).await;
    let guardian_cards = approver(&guardian, Outcome::AllowedOnce);
    let (_ui, _result) = pending(&guardian, preset("guardian")).await;
    let result = guardian.request_permission("call-1", shop()).await;
    assert_eq!(result["result"], "reviewDenied");
    assert!(
        result["reason"]
            .as_str()
            .unwrap()
            .contains("automatic review is not available")
    );
    assert!(cards.lock().unwrap().is_empty());
    assert!(guardian_cards.lock().unwrap().is_empty());
}

#[tokio::test]
async fn guardian_reviews_site_access_and_uploads_without_a_card() {
    let h = harness(Options {
        guardian: true,
        ..Options::default()
    })
    .await;
    let cards = approver(&h, Outcome::AllowedOnce);
    let (_ui, call_id, mut follow) = h.browser_turn("guardian").await;
    // 站点访问：审查放行
    assert_eq!(
        h.request_permission(&call_id, shop()).await,
        json!({ "result": "allowed" })
    );
    // 上传：审查拒绝，理由回给模型
    let upload = json!({ "kind": "upload", "origin": "https://shop.example", "url": "https://shop.example/cart", "browser": "builtin", "paths": ["/tmp/report.pdf"] });
    let result = h.request_permission(&call_id, upload).await;
    assert_eq!(result["result"], "reviewDenied");
    assert!(
        result["reason"]
            .as_str()
            .unwrap()
            .contains("uploads local files to a third party")
    );
    h.complete(&call_id, ok()).await;
    until_idle(&mut follow).await;

    // 照旧版包成伪工具调用送审，模式是会话此刻的沙箱模式
    let actions: Vec<Value> = h
        .reviews
        .lock()
        .unwrap()
        .iter()
        .map(planned_action)
        .collect();
    assert_eq!(actions.len(), 2);
    assert_eq!(actions[0]["tool"], "access_browser_origin");
    assert_eq!(
        actions[0]["arguments"],
        json!({ "browser": "builtin", "origin": "https://shop.example", "url": "https://shop.example/cart" })
    );
    assert_eq!(actions[0]["current_sandbox_mode"], "workspace-write");
    assert_eq!(actions[1]["tool"], "upload_browser_files");
    assert_eq!(actions[1]["arguments"]["paths"], json!(["/tmp/report.pdf"]));
    // 不出卡、不记 asked/decided；审计各记一行
    assert!(cards.lock().unwrap().is_empty());
    assert!(approvals(&h).is_empty());
    let audit = std::fs::read_to_string(h.home.join("audit.jsonl")).unwrap();
    let decisions: Vec<Value> = audit
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap()["effective_decision"].clone())
        .collect();
    assert_eq!(decisions, [json!("auto_approved"), json!("denied")]);
}

#[tokio::test]
async fn session_grants_from_the_log_and_always_allowed_sites_pass_without_a_card() {
    let h = harness(Options::default()).await;
    let mut grant = Event::new(
        GRANT_RECORD,
        json!({ "kind": "access", "origin": "https://shop.example" }),
    );
    grant.ignorable = true;
    let (_ui, _result) = pending(&h, vec![grant]).await;
    assert_eq!(
        h.request_permission("call-1", shop()).await,
        json!({ "result": "allowed" })
    );
    // 上传没有授权
    let mut upload = shop();
    upload["kind"] = "upload".into();
    upload["paths"] = json!(["/tmp/a"]);
    assert_eq!(
        h.request_permission("call-1", upload).await,
        json!({ "result": "declined", "decision": "decline" })
    );

    let other = harness(Options::default()).await;
    std::fs::write(
        &other.sites,
        json!({ "access": ["https://shop.example"], "upload": [] }).to_string(),
    )
    .unwrap();
    let (_ui, _result) = pending(&other, Vec::new()).await;
    assert_eq!(
        other.request_permission("call-1", shop()).await,
        json!({ "result": "allowed" })
    );
    assert_eq!(
        other
            .client
            .call("ftaiBrowser.listSitePermissions", Value::Null)
            .await
            .unwrap(),
        json!([{ "origin": "https://shop.example", "access": true, "upload": false }])
    );
    other
        .client
        .call(
            "ftaiBrowser.revokeSitePermission",
            json!({ "origin": "https://shop.example" }),
        )
        .await
        .unwrap();
    assert_eq!(
        other
            .client
            .call("ftaiBrowser.listSitePermissions", Value::Null)
            .await
            .unwrap(),
        json!([])
    );
}

#[tokio::test]
async fn ended_calls_are_cancelled() {
    let h = harness(Options::default()).await;
    assert_eq!(
        h.request_permission("missing", json!({ "kind": "access", "origin": "https://a.example", "url": "https://a.example/", "browser": "builtin" })).await,
        json!({ "result": "declined", "decision": "cancel" })
    );
}

// ── 谁能用 ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn subagents_lose_the_browser_tools_and_main_conversations_keep_them() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    h.session(
        "s1-sub",
        1,
        vec![Event::new(
            "subagent/descriptor",
            json!({ "version": 1, "mode": "continuable", "provider": "spawn", "label": "x" }),
        )],
    );
    for id in ["s1", "s1-sub"] {
        h.app
            .context()
            .emit::<PreAssemblePoint>(PreAssemble {
                agent: AgentRef {
                    id: id.into(),
                    cwd: None,
                },
                turn: 1,
                step: 1,
            })
            .await;
    }
    let browser_tools = |id: &str| {
        h.registry
            .view(id)
            .iter()
            .filter(|tool| tool.schema.name.starts_with("browser_"))
            .count()
    };
    assert_eq!(browser_tools("s1"), 21);
    assert_eq!(browser_tools("s1-sub"), 0);
}

#[tokio::test]
async fn side_chats_lose_the_browser_tools() {
    let h = harness(Options {
        side_chats: Some(&["s1-side"]),
        ..Options::default()
    })
    .await;
    for id in ["s1", "s1-side"] {
        h.session(id, 1, Vec::new());
        h.app
            .context()
            .emit::<PreAssemblePoint>(PreAssemble {
                agent: AgentRef {
                    id: id.into(),
                    cwd: None,
                },
                turn: 1,
                step: 1,
            })
            .await;
    }
    let browser_tools = |id: &str| {
        h.registry
            .view(id)
            .iter()
            .filter(|tool| tool.schema.name.starts_with("browser_"))
            .count()
    };
    assert_eq!(browser_tools("s1"), 21);
    assert_eq!(browser_tools("s1-side"), 0);
}

#[tokio::test]
async fn open_tabs_and_keep_stay_resident_while_page_tools_defer_and_subagents_hide_them() {
    for chrome in [true, false] {
        let h = harness(Options {
            chrome,
            ..Options::default()
        })
        .await;
        h.session("main", 1, Vec::new());
        h.session(
            "sub",
            1,
            vec![Event::new(
                "subagent/descriptor",
                json!({ "version": 1, "mode": "continuable", "provider": "spawn", "label": "x" }),
            )],
        );
        for id in ["main", "sub"] {
            h.app
                .context()
                .emit::<PreAssemblePoint>(PreAssemble {
                    agent: AgentRef {
                        id: id.into(),
                        cwd: None,
                    },
                    turn: 1,
                    step: 1,
                })
                .await;
        }
        let main = h.registry.toolset("main");
        let resident_browser: Vec<&str> = main
            .resident
            .iter()
            .map(|t| t.schema.name.as_str())
            .filter(|name| name.starts_with("browser_"))
            .collect();
        // browser_keep 常驻：每一轮用过浏览器都要决定留不留标签，不能指望模型先去加载它
        assert_eq!(
            resident_browser,
            ["browser_keep", "browser_open", "browser_tabs"]
        );
        let deferred_browser: Vec<&str> = main
            .deferred
            .iter()
            .map(|t| t.schema.name.as_str())
            .filter(|name| name.starts_with("browser_"))
            .collect();
        assert_eq!(deferred_browser.len(), if chrome { 18 } else { 17 });
        assert!(
            !deferred_browser
                .iter()
                .any(|name| matches!(*name, "browser_open" | "browser_tabs" | "browser_keep"))
        );

        // 第 1 步不含延迟的页面交互工具，带 tool_search；系统提示词保留两段浏览器说明
        let step1 = ftai_agent::deferred::step_tools(&main, &[]);
        assert!(step1.iter().any(|t| t.schema.name == "tool_search"));
        assert!(!step1.iter().any(|t| t.schema.name == "browser_click"));
        let prompt = h.registry.system_prompt(&ftai_agent::registry::Assemble {
            session_id: "main",
            cwd: &h.home,
            events: &[],
            tools: &step1,
            deferred: &main.deferred,
        });
        assert!(prompt.contains("tool_search"));
        assert!(prompt.contains("## Browser confirmation policy"));

        // 通过 tool_search 加载后，第 2 步拿到完整定义
        let search = step1
            .iter()
            .find(|t| t.schema.name == ftai_agent::deferred::TOOL_SEARCH)
            .unwrap();
        let search_res = search
            .executor
            .execute(
                ToolExecution {
                    root_call_id: None,
                    token: "t".into(),
                    call_id: "c1".into(),
                    name: ftai_agent::deferred::TOOL_SEARCH.into(),
                    arguments: json!({ "query": "select:browser_snapshot,browser_click" })
                        .to_string(),
                    agent: AgentRef {
                        id: "main".into(),
                        cwd: None,
                    },
                    model: None,
                },
                h.home.clone(),
            )
            .await;
        assert!(!search_res.is_error, "{}", search_res.text());
        let events = [Event::new(
            "tool/result",
            json!({ "meta": search_res.meta.unwrap() }),
        )];
        let step2 = ftai_agent::deferred::step_tools(&main, &events);
        assert!(step2.iter().any(|t| t.schema.name == "browser_snapshot"));
        assert!(step2.iter().any(|t| t.schema.name == "browser_click"));

        // 子 agent 收起常驻与延迟两边的全部 browser_* 工具，且不出现两段提示词
        let sub = h.registry.toolset("sub");
        assert!(
            !sub.resident
                .iter()
                .any(|t| t.schema.name.starts_with("browser_"))
        );
        assert!(
            !sub.deferred
                .iter()
                .any(|t| t.schema.name.starts_with("browser_"))
        );
        let sub_prompt = h.registry.system_prompt(&ftai_agent::registry::Assemble {
            session_id: "sub",
            cwd: &h.home,
            events: &[],
            tools: &sub.resident,
            deferred: &sub.deferred,
        });
        assert!(!sub_prompt.contains("Browser confirmation policy"));
        assert!(!sub_prompt.contains("browser_open"));
    }
}

// ── 显示浏览器：只给有人看着的主对话 ──────────────────────────────────────────
//
// 照 Codex：要不要把浏览器显示给用户由模型决定（`browser_open` 的 `visible`、`browser_show`），但子 agent、侧聊与
// 定时任务发起的一轮没有人在看，显示的调用在宿主这一侧就以 `browser_show_unavailable` 拒绝，不交给界面；带「显示」
// 开标签时标签照常打开，只是「显示」不交给界面，结果里写明没显示（说明同 `browser_show_unavailable`）。

impl Harness {
    /// 写一个会话，事件原样按顺序写进去（不另加 `turn/start`）。
    fn session_log(&self, id: &str, events: Vec<Event>) {
        let store = SessionStore::new(&self.home);
        let cwd = self.home.to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        writer.append(events).unwrap();
    }
}

fn turn_started(turn: u64) -> Event {
    Event::new("turn/start", json!({ "turn": turn }))
}

/// 定时任务投递的那条用户消息：有它的这一轮就是无人值守的。
fn scheduled_message() -> Event {
    Event::new(
        "user/message",
        json!({
            "role": "user",
            "content": [{ "type": "text", "text": "每天早上看一眼订单" }],
            "source": { "kind": "schedule" },
        }),
    )
}

fn subagent_descriptor() -> Event {
    Event::new(
        "subagent/descriptor",
        json!({ "version": 1, "mode": "continuable", "provider": "spawn", "label": "x" }),
    )
}

/// 这次调用在宿主这一侧就结束：等它结束或界面收到新调用，界面不能收到它。返回给模型的结果。
async fn refused_before_the_ui(
    ui: &Ui,
    result: tokio::task::JoinHandle<ToolResult>,
    what: &str,
) -> ToolResult {
    let before = ui.calls().len();
    wait_until(|| result.is_finished() || ui.calls().len() > before).await;
    assert_eq!(
        ui.calls().len(),
        before,
        "{what}: the call must not reach the UI, got {:?}",
        ui.calls().last()
    );
    result.await.unwrap()
}

#[tokio::test]
async fn showing_the_browser_is_refused_for_subagents_and_side_chats() {
    let h = harness(Options {
        side_chats: Some(&["s1-side"]),
        ..Options::default()
    })
    .await;
    h.session("s1", 1, Vec::new());
    h.session("s1-sub", 1, vec![subagent_descriptor()]);
    h.session("s1-side", 1, Vec::new());
    let ui = Ui::ready(&h.client).await;

    // 子 agent 与侧聊本来就收起了浏览器工具；调用仍到了执行这一步时同样不交给界面
    for (index, session) in ["s1-sub", "s1-side"].into_iter().enumerate() {
        let result = h.execute(
            session,
            "browser_show",
            json!({ "tabId": "browser:a1", "visible": true }),
            &format!("refused-{index}"),
        );
        let result = refused_before_the_ui(&ui, result, session).await;
        assert!(result.is_error, "{session}: {}", result.text());
        assert_eq!(
            parse(&result)["code"],
            "browser_show_unavailable",
            "{session}"
        );
    }

    // 主对话照常交给界面执行，参数原样带过去
    let result = h.execute(
        "s1",
        "browser_show",
        json!({ "tabId": "browser:a1", "visible": true }),
        "shown",
    );
    let calls = ui.wait_for_calls(1).await;
    assert_eq!(calls[0]["tool"], "browser_show");
    assert_eq!(calls[0]["arguments"]["visible"], true);
    h.complete(
        "shown",
        json!({ "kind": "ok", "fields": { "visible": true, "pending": false } }),
    )
    .await;
    let result = result.await.unwrap();
    assert!(!result.is_error, "{}", result.text());
    assert_eq!(
        parse(&result),
        json!({ "status": "ok", "visible": true, "pending": false })
    );
}

#[tokio::test]
async fn showing_the_browser_is_refused_in_a_turn_a_schedule_started() {
    let h = harness(Options::default()).await;
    // 这一轮由定时任务发起
    h.session_log("scheduled", vec![turn_started(1), scheduled_message()]);
    // 上一轮由定时任务发起，这一轮是用户自己发的：有人看着
    h.session_log(
        "attended",
        vec![turn_started(1), scheduled_message(), turn_started(2)],
    );
    let ui = Ui::ready(&h.client).await;

    let result = h.execute(
        "scheduled",
        "browser_show",
        json!({ "tabId": "browser:a1", "visible": true }),
        "refused",
    );
    let result = refused_before_the_ui(&ui, result, "scheduled").await;
    assert!(result.is_error, "{}", result.text());
    assert_eq!(parse(&result)["code"], "browser_show_unavailable");

    let result = h.execute(
        "attended",
        "browser_show",
        json!({ "tabId": "browser:a1", "visible": true }),
        "attended",
    );
    let calls = ui.wait_for_calls(1).await;
    assert_eq!(calls[0]["sessionId"], "attended");
    assert_eq!(calls[0]["tool"], "browser_show");
    h.complete(
        "attended",
        json!({ "kind": "ok", "fields": { "visible": true, "pending": false } }),
    )
    .await;
    assert!(!result.await.unwrap().is_error);
}

#[tokio::test]
async fn opening_with_visible_in_a_scheduled_turn_opens_the_tab_without_showing_it() {
    let h = harness(Options::default()).await;
    h.session_log("scheduled", vec![turn_started(1), scheduled_message()]);
    h.session_log("attended", vec![turn_started(1)]);
    let ui = Ui::ready(&h.client).await;

    // 无人值守：标签照常打开（调用交给界面），但「显示」不交过去
    let result = h.execute(
        "scheduled",
        "browser_open",
        json!({ "url": "https://shop.example/", "visible": true }),
        "scheduled-open",
    );
    let calls = ui.wait_for_calls(1).await;
    assert_eq!(calls[0]["tool"], "browser_open");
    assert_eq!(calls[0]["arguments"]["url"], "https://shop.example/");
    assert_ne!(
        calls[0]["arguments"]["visible"], true,
        "an unattended turn must not ask the UI to show the tab"
    );
    h.complete(
        "scheduled-open",
        json!({ "kind": "page", "source": "open", "body": "{\"tabId\":\"browser:a1\"}" }),
    )
    .await;
    let result = result.await.unwrap();
    assert!(!result.is_error, "{}", result.text());
    // 结果写明没有显示，说明与 browser_show 被拒时相同：模型不会以为用户已经看到
    assert_eq!(
        fields_after_the_page(&result),
        json!({
            "visible": false,
            "hint": definitions().prompts.error_hints["show_unavailable"],
        })
    );

    // 有人看着的一轮：「显示」原样交给界面
    let result = h.execute(
        "attended",
        "browser_open",
        json!({ "url": "https://shop.example/", "visible": true }),
        "attended-open",
    );
    let calls = ui.wait_for_calls(2).await;
    assert_eq!(calls[1]["arguments"]["visible"], true);
    h.complete(
        "attended-open",
        json!({ "kind": "page", "source": "open", "body": "{\"tabId\":\"browser:a2\"}", "fields": { "visible": true, "pending": false } }),
    )
    .await;
    // 有人看着时宿主不加说明，界面交回的字段原样给模型
    let result = result.await.unwrap();
    assert!(!result.is_error, "{}", result.text());
    assert_eq!(
        fields_after_the_page(&result),
        json!({ "visible": true, "pending": false })
    );

    // 无人值守而开标签失败：没有页面结果，照常报错，不加说明
    let result = h.execute(
        "scheduled",
        "browser_open",
        json!({ "url": "https://shop.example/", "visible": true }),
        "scheduled-failed",
    );
    ui.wait_for_calls(3).await;
    h.complete(
        "scheduled-failed",
        json!({ "kind": "error", "source": "builtin", "code": "tab_unavailable" }),
    )
    .await;
    let result = result.await.unwrap();
    assert!(result.is_error);
    let failed = parse(&result);
    assert_eq!(failed["code"], "browser_tab_unavailable");
    assert!(failed.get("visible").is_none(), "{failed}");
}

/// 页面结果在边界外另起的那段字段（`browser_open` 的 visible、pending 与说明）。
fn fields_after_the_page(result: &ToolResult) -> Value {
    let texts: Vec<&str> = result
        .content
        .iter()
        .filter_map(|content| match content {
            ToolContent::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(texts.len(), 2, "the page and the fields: {texts:?}");
    assert!(
        texts[0].starts_with("<external_browser-open:"),
        "{}",
        texts[0]
    );
    serde_json::from_str(texts[1]).unwrap()
}

#[tokio::test]
async fn hiding_the_browser_is_refused_wherever_showing_is() {
    let h = harness(Options {
        side_chats: Some(&["s1-side"]),
        ..Options::default()
    })
    .await;
    h.session("s1-sub", 1, vec![subagent_descriptor()]);
    h.session("s1-side", 1, Vec::new());
    h.session_log("scheduled", vec![turn_started(1), scheduled_message()]);
    let ui = Ui::ready(&h.client).await;

    // 不论显示还是收起，这几种轮次的 browser_show 都不交给界面
    for (index, session) in ["s1-sub", "s1-side", "scheduled"].into_iter().enumerate() {
        let result = h.execute(
            session,
            "browser_show",
            json!({ "tabId": "browser:a1", "visible": false }),
            &format!("hide-{index}"),
        );
        let result = refused_before_the_ui(&ui, result, session).await;
        assert!(result.is_error, "{session}: {}", result.text());
        assert_eq!(
            parse(&result)["code"],
            "browser_show_unavailable",
            "{session}"
        );
    }
}

#[tokio::test]
async fn showing_or_hiding_a_chrome_tab_is_refused() {
    let h = harness(Options::default()).await;
    h.session("s1", 1, Vec::new());
    let ui = Ui::ready(&h.client).await;

    // Chrome 的标签在用户自己的 Chrome 里，宿主按编号前缀认出，显示与收起都不交给界面
    for (index, visible) in [true, false].into_iter().enumerate() {
        let result = h.execute(
            "s1",
            "browser_show",
            json!({ "tabId": "external:inst-1:12", "visible": visible }),
            &format!("chrome-{index}"),
        );
        let result = refused_before_the_ui(&ui, result, "chrome tab").await;
        assert!(result.is_error, "visible={visible}: {}", result.text());
        assert_eq!(
            parse(&result)["code"],
            "browser_show_unavailable",
            "visible={visible}"
        );
    }

    // 内置标签照常交给界面
    let result = h.execute(
        "s1",
        "browser_show",
        json!({ "tabId": "browser:a1", "visible": false }),
        "builtin",
    );
    let calls = ui.wait_for_calls(1).await;
    assert_eq!(calls[0]["arguments"]["tabId"], "browser:a1");
    h.complete(
        "builtin",
        json!({ "kind": "ok", "fields": { "visible": false, "pending": false } }),
    )
    .await;
    assert!(!result.await.unwrap().is_error);
}

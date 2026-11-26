//! 接上真的 Agent 核心（模拟的模型网关）：手机端建会话、按桌面的权限模式跑一轮并收到这一轮的通知；审批同时到手机与桌面，
//! 手机先答时按手机的结论执行，桌面先答时撤回手机的卡片；服务跟随「功能与插件」里这一行的开关（测试里是内存里的一份），
//! 配对方式是关着也能改的设置、落盘并反映在状态里，无人值守的宿主开着、已登录时让宿主按有人在用运行。
//! 手机端在这里收发明文（集线器不带加密），加密与配对见 secure_clients.rs。

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::post;
use ftai_agent::engine::Engine;
use ftai_agent::interactions::{InteractionItem, Outcome};
use ftai_agent::permissions::Knobs;
use ftai_agent::registry::{TOOLS, Tool, ToolExecutor, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::presence::{PRESENCE, Presence};
use ftai_ext::switch::{FEATURE_SWITCHES, FeatureSwitches, MemorySwitches};
use ftai_ext::{
    AGENTS_API, AgentOptions, Caller, CompletionsCompat, CreateAgent, InboxTarget, MaxTokensField,
    ModelApi, ModelRoute, ModelSpec, RouteCredentials, TURN_API, ToolExecution, ToolSchema,
    UserContent, UserMessage, UserRole,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_ftai_account::types::{
    DeviceEnrollment, DeviceEnrollmentStatus, DeviceSignInStart, FtaiConnection,
};
use ftai_plugin_remote_control::api::DesktopIdentity;
use ftai_plugin_remote_control::desktop::EngineDesktop;
use ftai_plugin_remote_control::envelope::{ServerBody, ServerEnvelope, parse_client_envelope};
use ftai_plugin_remote_control::hub::Hub;
use ftai_plugin_remote_control::join::{Invitation, JoinCode, JoinKey, JoinStatus};
use ftai_plugin_remote_control::relay::{LinkStatus, Relay, RelayTiming};
use ftai_plugin_remote_control::rpc::PermissionMode;
use ftai_plugin_remote_control::service::{
    Account, DOMAIN, Global, RemoteControl, Shared, pairing_registry,
};
use ftai_plugin_remote_control::switch::{PairingMode, PairingStore};
use ftai_plugin_remote_control::{NAME, connect_core};
use ftai_plugin_sessions::FTAI_SESSIONS;
use ftai_plugin_workspace::WORKSPACE_REGISTRY;
use ftai_remote::{REMOTE, Remote};
use ftai_storage::Domain;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

const PROVIDER: &str = "ftai";
const MODEL: &str = "deepseek/deepseek-v4-flash";

struct GatewayRoute(String);

impl CredentialSource for GatewayRoute {
    fn credentials(
        &self,
        _provider: &str,
        _api: ftai_ext::ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let credentials = RouteCredentials {
            base_url: self.0.clone(),
            api_key: Some("test-token".into()),
            headers: Default::default(),
        };
        async move { Ok(credentials) }.boxed()
    }
}

/// 模拟的网关：按顺序回复，用完了只回「ok」。
#[derive(Clone, Default)]
struct Gateway {
    replies: Arc<Mutex<VecDeque<String>>>,
}

fn sse(chunks: &[Value]) -> String {
    let mut body: String = chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect();
    body.push_str("data: [DONE]\n\n");
    body
}

fn text_reply(text: &str) -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "content": text } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ])
}

fn tool_call(id: &str, name: &str, arguments: Value) -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": id, "function": { "name": name, "arguments": arguments.to_string() } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ])
}

async fn completions(State(gateway): State<Gateway>, _body: String) -> impl IntoResponse {
    let reply = gateway.replies.lock().unwrap().pop_front();
    reply.unwrap_or_else(|| text_reply("ok"))
}

/// 要审批的写文件工具（核心的组合里没有文件插件，这里注册一个只回「written」的）。
struct Write;

impl ToolExecutor for Write {
    fn execute(&self, _exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        async { ToolResult::ok("written") }.boxed()
    }
}

struct Harness {
    _home: tempfile::TempDir,
    root: PathBuf,
    app: App,
    engine: Arc<Engine>,
    routes: Arc<ModelRoutes>,
    account: Arc<NoAccount>,
    gateway: Gateway,
    shared: Arc<Shared>,
    hub: Arc<Hub<EngineDesktop>>,
    frames: Arc<Mutex<Vec<ServerEnvelope>>>,
    /// 宿主记着的开关（「功能与插件」里的那一行），一开始关着。
    switches: Arc<MemorySwitches>,
    seq: u64,
}

fn model() -> ModelSpec {
    ModelSpec {
        id: MODEL.into(),
        name: "Flash".into(),
        api: ModelApi::OpenaiCompletions,
        context_window: 200_000,
        max_output_tokens: 32_768,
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
    }
}

async fn harness() -> Harness {
    let home = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(home.path()).unwrap();
    let gateway = Gateway::default();
    let router = Router::new()
        .route("/chat/completions", post(completions))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    let switches = MemorySwitches::new(false);
    app.context()
        .provide(
            FEATURE_SWITCHES,
            switches.clone() as Arc<dyn FeatureSwitches>,
        )
        .unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: PROVIDER.into(),
                display_name: "FtAi".into(),
                models: vec![model()],
            },
            Arc::new(GatewayRoute(url)),
        )
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: root.clone(),
        agents_home: root.join("agents"),
        default_cwd: root.clone(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.register(ftai_agent::attachments::plugin()).unwrap();
    app.register(ftai_plugin_workspace::plugin()).unwrap();
    app.register(ftai_plugin_sessions::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        ("attachments", json!({ "home": root })),
        ("workspace", json!({ "home": root })),
        ("sessions", json!({ "home": root })),
    ])
    .unwrap();
    for name in ["agent", "attachments", "workspace", "sessions"] {
        assert_eq!(
            app.settled(name).await.unwrap(),
            PluginStatus::Active,
            "{name}"
        );
    }
    let ctx = app.context().child("remote-control");
    let engine = ctx.get(ENGINE).unwrap();
    ctx.get(TOOLS)
        .unwrap()
        .register(
            &ctx,
            None,
            Tool {
                schema: ToolSchema {
                    name: "write".into(),
                    description: "Write a file.".into(),
                    parameters: json!({ "type": "object" }),
                },
                executor: Arc::new(Write),
                needs_approval: true,
            },
        )
        .unwrap();
    let storages = ftai_storage::storages_dir(&root);
    let shared = Shared::new(
        Domain::open(&storages, DOMAIN, Global::default()).unwrap(),
        PairingStore::open(&storages).unwrap(),
    );
    let account = Arc::new(NoAccount::default());
    let desktop = EngineDesktop::new(
        ctx.clone(),
        &engine,
        &ctx.get(WORKSPACE_REGISTRY).unwrap(),
        &ctx.get(FTAI_SESSIONS).unwrap(),
        Arc::downgrade(&account) as Weak<dyn Account>,
        shared.clone(),
        "1.2.3".into(),
    );
    let frames = Arc::new(Mutex::new(Vec::new()));
    let sink = frames.clone();
    let hub = Hub::new(Arc::new(desktop), None, move |envelope| {
        sink.lock().unwrap().push(envelope.clone())
    });
    connect_core(&ctx, &hub, &engine, shared.subscribe());
    Harness {
        _home: home,
        root,
        app,
        engine,
        routes,
        account,
        gateway,
        shared,
        hub,
        frames,
        switches,
        seq: 0,
    }
}

impl Harness {
    fn reply(&self, reply: String) {
        self.gateway.replies.lock().unwrap().push_back(reply);
    }

    fn send(&mut self, message: Value) {
        self.send_as("phone", "s", message);
    }

    fn send_as(&mut self, client_id: &str, stream_id: &str, message: Value) {
        self.seq += 1;
        let frame = json!({
            "type": "client_message",
            "client_id": client_id,
            "stream_id": stream_id,
            "seq_id": self.seq,
            "message": message,
        });
        self.hub
            .envelope(parse_client_envelope(&frame.to_string()).unwrap());
    }

    fn messages(&self) -> Vec<Value> {
        self.messages_for("phone")
    }

    fn messages_for(&self, client_id: &str) -> Vec<Value> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter(|envelope| envelope.client_id == client_id)
            .filter_map(|envelope| match &envelope.body {
                ServerBody::ServerMessage { message } => Some(Value::Object(message.clone())),
                _ => None,
            })
            .collect()
    }

    /// 等到手机收到满足条件的消息。
    async fn until(&self, label: &str, found: impl Fn(&Value) -> bool) -> Value {
        self.until_for("phone", label, found).await
    }

    /// 等到指定远程端收到满足条件的消息。
    async fn until_for(
        &self,
        client_id: &str,
        label: &str,
        found: impl Fn(&Value) -> bool,
    ) -> Value {
        for _ in 0..1000 {
            if let Some(message) = self.messages_for(client_id).into_iter().find(&found) {
                return message;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!(
            "{client_id} never got {label}: {:#?}",
            self.messages_for(client_id)
        );
    }

    async fn request(&mut self, id: u64, method: &str, params: Value) -> Value {
        self.request_as("phone", "s", id, method, params).await
    }

    async fn request_as(
        &mut self,
        client_id: &str,
        stream_id: &str,
        id: u64,
        method: &str,
        params: Value,
    ) -> Value {
        self.send_as(
            client_id,
            stream_id,
            json!({ "id": id, "method": method, "params": params }),
        );
        self.until_for(client_id, method, |message| {
            message["id"] == id && message.get("method").is_none()
        })
        .await
    }

    /// 手机连上、建一个会话，返回会话 id。
    async fn start_thread(&mut self) -> String {
        self.request(0, "initialize", json!({})).await;
        let started = self
            .request(
                1,
                "thread/start",
                json!({ "modelProvider": "FTAI", "model": MODEL }),
            )
            .await;
        started["result"]["thread"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    async fn turn(&mut self, id: u64, thread_id: &str, text: &str) {
        let started = self
            .request(
                id,
                "turn/start",
                json!({ "threadId": thread_id, "input": [{ "type": "text", "text": text }] }),
            )
            .await;
        assert_eq!(started["result"], json!({}), "{started}");
    }

    /// 经虚拟的宿主协议连接发一帧（要先 `host/open`）。
    fn host(&mut self, frame: Value) {
        self.send(json!({ "method": "host/frame", "params": { "frame": frame } }));
    }

    /// 等到虚拟连接回来满足条件的一帧。
    async fn host_frame(&self, label: &str, found: impl Fn(&Value) -> bool) -> Value {
        self.until(label, |message| {
            message["method"] == "host/frame" && found(&message["params"]["frame"])
        })
        .await["params"]["frame"]
            .clone()
    }

    fn events(&self, session_id: &str) -> Vec<Value> {
        self.engine
            .session(session_id)
            .unwrap()
            .unwrap()
            .events_json()
    }
}

fn completed(message: &Value) -> bool {
    message["method"] == "turn/completed"
}

#[tokio::test]
async fn a_phone_starts_a_chat_that_runs_under_the_desktop_permission_mode_and_sees_its_turn() {
    let mut h = harness().await;
    h.shared.set_permission_mode(PermissionMode::Request);
    let thread_id = h.start_thread().await;
    assert!(h.shared.is_remote(&thread_id));
    let selection = h
        .events(&thread_id)
        .into_iter()
        .rfind(|event| event["type"] == "model/selection")
        .unwrap();
    assert_eq!(
        selection["data"],
        json!({ "provider": PROVIDER, "model": MODEL })
    );
    assert_eq!(h.hub.watched_session_ids(), [thread_id.clone()]);

    h.reply(text_reply("你好，世界"));
    h.turn(2, &thread_id, "你好").await;
    let done = h.until("turn/completed", completed).await;
    assert_eq!(done["params"]["turn"]["status"], "completed");
    let notifications: Vec<Value> = h
        .messages()
        .into_iter()
        .filter(|message| message.get("id").is_none())
        .collect();
    assert_eq!(notifications[0]["method"], "turn/started");
    let text: String = notifications
        .iter()
        .filter(|message| message["method"] == "item/agentMessage/delta")
        .map(|message| message["params"]["delta"].as_str().unwrap())
        .collect();
    assert_eq!(text, "你好，世界");
    let session = h.engine.session(&thread_id).unwrap().unwrap();
    assert_eq!(Knobs::fold(&session.viewed_events()).derive(), "read-only");

    let read = h
        .request(
            3,
            "thread/read",
            json!({ "threadId": thread_id, "includeTurns": true }),
        )
        .await;
    let items: Vec<&str> = read["result"]["thread"]["turns"][0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["type"].as_str().unwrap())
        .collect();
    assert_eq!(items, ["userMessage", "agentMessage"]);
    let index = h
        .request(4, "remoteControl/desktopIndex/read", Value::Null)
        .await;
    let listed = &index["result"]["sessions"][0];
    assert_eq!(
        (listed["id"].as_str(), listed["remote"].as_bool()),
        (Some(thread_id.as_str()), Some(true))
    );
    assert_eq!(index["result"]["permissionMode"], "request");
}

/// 外部应用声明不列出的会话（`listed: false`）：跑过一轮也不进手机的会话列表，手机读不了它的内容；同一应用默认建的照常列出。
#[tokio::test]
async fn sessions_an_app_does_not_list_stay_off_the_phone() {
    let mut h = harness().await;
    let agents = h.app.context().get(AGENTS_API).unwrap();
    let turn = h.app.context().get(TURN_API).unwrap();
    let from_app = Caller {
        plugin: Some("@acme/app".to_owned()),
        first_party: false,
        app: Some("demo".to_owned()),
        capabilities: ftai_ext::Capabilities::ALL,
    };
    for (id, listed) in [("session-hidden", Some(false)), ("session-shown", None)] {
        agents
            .create(
                &from_app,
                CreateAgent {
                    session_id: Some(id.to_owned()),
                    agent_options: Some(AgentOptions {
                        provider: Some(PROVIDER.to_owned()),
                        model: Some(MODEL.to_owned()),
                        ..AgentOptions::default()
                    }),
                    listed,
                    ..CreateAgent::default()
                },
            )
            .await
            .unwrap();
        h.reply(text_reply("好"));
        let message = UserMessage {
            content: vec![UserContent::Text {
                text: "你好".to_owned(),
            }],
            source: json!({ "kind": "user" }),
            role: UserRole::User,
            id: format!("{id}-message"),
        };
        turn.send(
            &from_app,
            id.to_owned(),
            message,
            InboxTarget::NextStep,
            true,
        )
        .await
        .unwrap();
    }
    // 两轮都开始了：会话不再是空白的
    for _ in 0..500 {
        if h.engine.catalog().iter().filter(|row| !row.blank).count() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    h.request(0, "initialize", json!({})).await;
    let index = h
        .request(1, "remoteControl/desktopIndex/read", Value::Null)
        .await;
    let ids: Vec<&str> = index["result"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|session| session["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["session-shown"]);
    let read = h
        .request(
            2,
            "thread/read",
            json!({ "threadId": "session-hidden", "includeTurns": true }),
        )
        .await;
    assert!(read.get("error").is_some(), "{read}");
    let shown = h
        .request(
            3,
            "thread/read",
            json!({ "threadId": "session-shown", "includeTurns": true }),
        )
        .await;
    assert!(shown.get("result").is_some(), "{shown}");
}

/// 让模型调一次要审批的写文件，返回手机收到的审批请求与界面收到的审批。
async fn approval_on_both_sides(h: &mut Harness) -> (String, Value, String) {
    h.shared.set_permission_mode(PermissionMode::Request);
    let mut desktop = h.engine.interactions().watch();
    let thread_id = h.start_thread().await;
    let path = h.root.join("a.md");
    h.reply(tool_call(
        "c1",
        "write",
        json!({ "file_path": path, "content": "x" }),
    ));
    h.reply(text_reply("done"));
    h.turn(2, &thread_id, "写个文件").await;
    let asked = h
        .until("the approval", |message| {
            message["method"] == "item/fileChange/requestApproval"
        })
        .await;
    let item = tokio::time::timeout(Duration::from_secs(5), desktop.recv())
        .await
        .unwrap()
        .unwrap();
    let InteractionItem::Approval { id, session_id, .. } = item else {
        panic!("not an approval: {item:?}");
    };
    assert_eq!(session_id, thread_id);
    (thread_id, asked, id)
}

fn outcome(events: &[Value]) -> Value {
    events
        .iter()
        .find(|event| event["type"] == "approval/decided")
        .map(|event| event["data"]["outcome"].clone())
        .unwrap_or(Value::Null)
}

#[tokio::test]
async fn an_approval_reaches_the_phone_and_the_desktop_and_the_phones_answer_is_carried_out() {
    let mut h = harness().await;
    let (thread_id, asked, _) = approval_on_both_sides(&mut h).await;
    assert_eq!(asked["params"]["threadId"], thread_id);
    assert_eq!(asked["params"]["itemId"], "c1");
    assert_eq!(asked["params"]["changes"][0]["diff"], "+x");
    h.send(json!({ "id": asked["id"], "result": { "decision": "accept" } }));
    let done = h.until("turn/completed", completed).await;
    assert_eq!(done["params"]["turn"]["status"], "completed");
    let events = h.events(&thread_id);
    assert_eq!(outcome(&events), "allowed-once");
    let written = h
        .until("the finished write", |message| {
            message["method"] == "item/completed" && message["params"]["item"]["id"] == "c1"
        })
        .await;
    assert_eq!(written["params"]["item"]["status"], "completed");
}

#[tokio::test]
async fn when_the_desktop_answers_first_the_phones_card_is_withdrawn() {
    let mut h = harness().await;
    let (thread_id, asked, id) = approval_on_both_sides(&mut h).await;
    assert!(h.engine.interactions().respond(&id, Outcome::Rejected));
    let withdrawn = h
        .until("the withdrawal", |message| {
            message["method"] == "serverRequest/resolved"
        })
        .await;
    assert_eq!(
        withdrawn["params"],
        json!({ "threadId": thread_id, "requestId": asked["id"] })
    );
    h.until("turn/completed", completed).await;
    assert_eq!(outcome(&h.events(&thread_id)), "rejected");
    // 晚到的手机答复不改结论
    h.send(json!({ "id": asked["id"], "result": { "decision": "accept" } }));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(outcome(&h.events(&thread_id)), "rejected");
}

#[tokio::test]
async fn polling_models_refreshes_managed_models_and_reads_custom_provider_changes() {
    let mut h = harness().await;
    h.request(0, "initialize", json!({})).await;
    let initial = h.request(1, "remoteControl/models/list", Value::Null).await;
    assert_eq!(initial["result"]["providers"][0]["name"], PROVIDER);
    assert_eq!(*h.account.refreshes.lock().unwrap(), 1);

    // 模拟桌面设置里新增 custom provider：没有另做远程缓存，下一次轮询直接读当前路由。
    let mut custom_model = model();
    custom_model.id = "custom/glm".into();
    custom_model.name = "Custom GLM".into();
    h.routes
        .register(
            &h.app.context().child("custom-provider"),
            ModelRoute {
                provider: "custom-test".into(),
                display_name: "Custom".into(),
                models: vec![custom_model],
            },
            Arc::new(GatewayRoute("http://127.0.0.1:9".into())),
        )
        .unwrap();
    let refreshed = h.request(2, "remoteControl/models/list", Value::Null).await;
    assert_eq!(*h.account.refreshes.lock().unwrap(), 2);
    let custom = refreshed["result"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|provider| provider["name"] == "custom-test")
        .unwrap();
    assert_eq!(
        custom["models"],
        json!([{ "id": "custom/glm", "name": "Custom GLM" }])
    );
    h.app.shutdown();
}

/// 用不到添加码的账号替身：这几项都不该被调到。
macro_rules! no_join {
    () => {
        fn start_device_sign_in(
            &self,
            _: DeviceEnrollment,
        ) -> BoxFuture<'_, Result<DeviceSignInStart, ftai_remote::RemoteError>> {
            async { Err(ftai_remote::RemoteError::internal("unused")) }.boxed()
        }

        fn enroll_device(&self, _: String) -> BoxFuture<'_, Result<u64, ftai_remote::RemoteError>> {
            async { Err(ftai_remote::RemoteError::internal("unused")) }.boxed()
        }

        fn device_enrollment(
            &self,
            _: String,
        ) -> BoxFuture<'_, Result<DeviceEnrollmentStatus, ftai_remote::RemoteError>> {
            async { Err(ftai_remote::RemoteError::internal("unused")) }.boxed()
        }
    };
}

/// 没登录的账号：连不上服务端；记录远程操作触发的模型刷新次数。
#[derive(Default)]
struct NoAccount {
    refreshes: Mutex<u64>,
}

impl Account for NoAccount {
    fn connection(&self) -> Option<FtaiConnection> {
        None
    }

    fn restored(&self) -> BoxFuture<'_, ()> {
        async {}.boxed()
    }

    fn refresh_models(&self) -> BoxFuture<'_, ()> {
        *self.refreshes.lock().unwrap() += 1;
        async {}.boxed()
    }

    no_join!();
}

/// 登录着的账号；服务端地址连不上（登记失败后照常重试）。新机器一侧发起挂在添加登记上的设备登录时记下带的登记：
/// `rejects` 时当作账号服务不认它。
#[derive(Default)]
struct SignedIn {
    rejects: bool,
    started: Mutex<Vec<DeviceEnrollment>>,
}

impl Account for SignedIn {
    fn connection(&self) -> Option<FtaiConnection> {
        Some(FtaiConnection {
            base_url: "http://127.0.0.1:9".into(),
            user_id: "u1".into(),
            headers: Vec::new(),
        })
    }

    fn restored(&self) -> BoxFuture<'_, ()> {
        async {}.boxed()
    }

    fn refresh_models(&self) -> BoxFuture<'_, ()> {
        async {}.boxed()
    }

    fn start_device_sign_in(
        &self,
        enrollment: DeviceEnrollment,
    ) -> BoxFuture<'_, Result<DeviceSignInStart, ftai_remote::RemoteError>> {
        async move {
            if self.rejects {
                return Err(ftai_remote::RemoteError::new(
                    "ftai-account/device-enrollment-invalid",
                    "unknown enrollment",
                ));
            }
            self.started.lock().unwrap().push(enrollment);
            Ok(DeviceSignInStart {
                id: "sign-in-1".into(),
                user_code: "BCDF-GHJK".into(),
                verification_uri: "https://account.example/device".into(),
                verification_uri_complete: "https://account.example/device?user_code=BCDF-GHJK"
                    .into(),
                expires_in: 600,
            })
        }
        .boxed()
    }

    fn enroll_device(&self, _: String) -> BoxFuture<'_, Result<u64, ftai_remote::RemoteError>> {
        async { Err(ftai_remote::RemoteError::internal("unused")) }.boxed()
    }

    fn device_enrollment(
        &self,
        _: String,
    ) -> BoxFuture<'_, Result<DeviceEnrollmentStatus, ftai_remote::RemoteError>> {
        async { Err(ftai_remote::RemoteError::internal("unused")) }.boxed()
    }
}

/// 服务直接起在测试宿主里；`account` 为空时没有账号（连不上服务端）。
fn service(h: &Harness, account: Weak<dyn Account>, unattended: bool) -> Arc<RemoteControl> {
    let identity = DesktopIdentity {
        installation_id: "11111111-2222-4333-8444-555555555555".into(),
        name: "mac".into(),
        os: "macos".into(),
        arch: "aarch64".into(),
        app_version: "1.2.3".into(),
    };
    let pairing = pairing_registry(
        &ftai_storage::storages_dir(&h.root),
        account.clone(),
        h.shared.clone(),
    )
    .unwrap();
    RemoteControl::new(
        h.app.context().child("service"),
        h.shared.clone(),
        identity,
        account,
        h.hub.clone(),
        Relay::new(RelayTiming::default()),
        pairing,
        Arc::new(Invitation::default()),
        unattended,
    )
    .unwrap()
}

/// 新机器拿着添加码接入：登记标识与本机的安装标识带给账号服务，配对随即备好，状态里看得到。
#[tokio::test]
async fn joining_starts_an_enrolled_sign_in_and_arms_the_invitation() {
    let h = harness().await;
    let account = Arc::new(SignedIn::default());
    let weak: Weak<SignedIn> = Arc::downgrade(&account);
    let service = service(&h, weak, true);
    assert_eq!(service.state().join, None);

    let code = JoinCode::generate().unwrap();
    let start = service.join(&code.encode()).await.unwrap();
    assert_eq!(start.user_code, "BCDF-GHJK");
    assert_eq!(
        *account.started.lock().unwrap(),
        [DeviceEnrollment {
            id: code.enrollment(),
            device_id: "11111111-2222-4333-8444-555555555555".into(),
        }]
    );
    let join = service.state().join.unwrap();
    assert_eq!(
        (join.status, join.credential),
        (JoinStatus::Waiting, JoinKey::None)
    );

    // 关掉远程控制，备着的添加码作废
    service.turn_off().unwrap();
    assert_eq!(service.state().join, None);
    h.app.shutdown();
}

#[tokio::test]
async fn a_join_code_that_is_malformed_or_refused_arms_nothing() {
    let h = harness().await;
    let account = Arc::new(SignedIn {
        rejects: true,
        ..SignedIn::default()
    });
    let weak: Weak<SignedIn> = Arc::downgrade(&account);
    let service = service(&h, weak, true);
    for code in [
        "not a code".to_owned(),
        JoinCode::generate().unwrap().encode(),
    ] {
        assert_eq!(
            service.join(&code).await.unwrap_err().code,
            "ftai-remote-control/join-code-invalid"
        );
    }
    assert_eq!(service.state().join, None);
    h.app.shutdown();
}

fn no_account() -> Weak<dyn Account> {
    Weak::<NoAccount>::new()
}

#[tokio::test]
async fn a_controller_chats_over_the_host_protocol_and_reaches_only_opened_methods() {
    let mut h = harness().await;
    h.request(0, "initialize", json!({})).await;
    // 还没开连接时的帧丢掉，不执行
    h.host(json!({ "id": 9, "method": "session.create", "params": { "sessionId": "early" } }));
    let opened = h.request(1, "host/open", json!({})).await;
    let methods = opened["result"]["methods"].as_array().unwrap().clone();
    let stream_of = |name: &str| {
        methods
            .iter()
            .find(|method| method["name"] == name)
            .map(|method| method["stream"].as_bool().unwrap())
    };
    assert_eq!(stream_of("session.prompt"), Some(false));
    assert_eq!(stream_of("session.follow"), Some(true));
    assert_eq!(stream_of("session.setPermissionPreset"), None);

    h.host(json!({ "id": 1, "method": "session.create", "params": { "sessionId": "c1" } }));
    h.host_frame("created", |frame| {
        frame["id"] == 1 && frame.get("result").is_some()
    })
    .await;
    h.host(json!({ "id": 2, "method": "session.follow", "params": { "sessionId": "c1" } }));
    h.reply(text_reply("hello from the model"));
    h.host(json!({ "id": 3, "method": "session.prompt", "params": {
        "sessionId": "c1",
        "requestId": "r1",
        "texts": ["hi"],
        "setup": { "permissionPreset": "read-only", "provider": PROVIDER, "model": MODEL },
    } }));
    h.host_frame("sent", |frame| {
        frame["id"] == 3 && frame.get("result").is_some()
    })
    .await;
    h.host_frame("the reply in the followed events", |frame| {
        frame["id"] == 2 && frame["item"].to_string().contains("hello from the model")
    })
    .await;

    // 没放开的方法与不存在一样
    h.host(json!({ "id": 4, "method": "session.setPermissionPreset", "params": { "sessionId": "c1", "preset": "full-access" } }));
    let refused = h.host_frame("refused", |frame| frame["id"] == 4).await;
    assert_eq!(refused["error"]["code"], "unknown_method");
    assert!(h.engine.session("early").unwrap().is_none());

    // 再开一条：旧连接上的跟随随之结束，之后的回复不再经它推回来
    h.request(5, "host/open", json!({})).await;
    let before = h.messages().len();
    h.reply(text_reply("second reply"));
    h.host(json!({ "id": 1, "method": "session.prompt", "params": { "sessionId": "c1", "requestId": "r2", "texts": ["again"] } }));
    h.host_frame("sent again", |frame| {
        frame["id"] == 1 && frame.get("result").is_some()
    })
    .await;
    h.until("the second turn ends", |_| {
        h.events("c1")
            .iter()
            .filter(|event| event["type"] == "turn/end")
            .count()
            == 2
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let late = h.messages()[before..]
        .iter()
        .any(|message| message["method"] == "host/frame" && message["params"]["frame"]["id"] == 2);
    assert!(
        !late,
        "the old follow stream must not outlive its connection"
    );
}

/// 第二台手机在一轮执行中途加入同一会话：
/// - `thread/resume` + `thread/read` 立即拿到进行中的 `inProgress` 工具与 `throughSeq`、`clientRequestId`；
/// - 正在等待的审批立刻重放到新接入端；另一台切走视图的端回 `-32601` 不会误杀任务；
/// - 任一端放行审批后，两端同时收到 `serverRequest/resolved`、工具结果、流式文本与 `turn/completed`；
/// - 第二台手机紧接着发下一轮，第一台手机也实时收到 `turn/started`、`userMessage`、`delta` 与 `turn/completed`。
#[tokio::test]
async fn a_second_phone_joining_mid_turn_sees_in_progress_state_pending_approval_and_live_updates()
{
    let mut h = harness().await;
    h.shared.set_permission_mode(PermissionMode::Request);
    let thread_id = h.start_thread().await;

    let path = h.root.join("multi.md");
    h.reply(tool_call(
        "call-1",
        "write",
        json!({ "path": path, "content": "hello" }),
    ));
    let started1 = h
        .request_as(
            "phone",
            "s",
            10,
            "turn/start",
            json!({
                "threadId": thread_id,
                "input": [{ "type": "text", "text": "帮我写文件" }],
                "clientRequestId": "req-p1",
            }),
        )
        .await;
    assert_eq!(started1["result"], json!({}), "{started1}");

    h.until_for("phone", "p1 user message", |m| {
        m["method"] == "item/completed"
            && m["params"]["item"]["type"] == "userMessage"
            && m["params"]["item"]["clientRequestId"] == "req-p1"
    })
    .await;
    h.until_for("phone", "p1 tool started", |m| {
        m["method"] == "item/started" && m["params"]["item"]["id"] == "call-1"
    })
    .await;
    let p1_approval = h
        .until_for("phone", "p1 approval request", |m| {
            m["method"] == "item/fileChange/requestApproval"
        })
        .await;

    // 第二台手机在审批等待期间接入
    h.request_as("phone-2", "s2", 1, "initialize", json!({}))
        .await;
    h.request_as(
        "phone-2",
        "s2",
        2,
        "thread/resume",
        json!({ "threadId": thread_id }),
    )
    .await;
    let p2_approval = h
        .until_for("phone-2", "p2 replayed approval", |m| {
            m["method"] == "item/fileChange/requestApproval"
        })
        .await;
    assert_eq!(p2_approval["id"], p1_approval["id"]);
    assert_eq!(p2_approval["params"]["itemId"], "call-1");

    let snap = h
        .request_as(
            "phone-2",
            "s2",
            3,
            "thread/read",
            json!({ "threadId": thread_id, "includeTurns": true }),
        )
        .await;
    assert!(
        snap["result"]["throughSeq"].as_u64().is_some_and(|n| n > 0),
        "{snap}"
    );
    let turns = snap["result"]["thread"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1, "{snap}");
    assert_eq!(turns[0]["status"], "inProgress", "{snap}");
    let items = turns[0]["items"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|item| item["type"] == "userMessage" && item["clientRequestId"] == "req-p1"),
        "{snap}"
    );
    assert!(
        items
            .iter()
            .any(|item| item["id"] == "call-1" && item["status"] == "inProgress"),
        "{snap}"
    );

    // 第三台已切走视图的端返回 -32601，不会替桌面拒绝审批或打断当前执行
    h.request_as("phone-3", "s3", 1, "initialize", json!({}))
        .await;
    h.request_as(
        "phone-3",
        "s3",
        2,
        "thread/resume",
        json!({ "threadId": thread_id }),
    )
    .await;
    let p3_approval = h
        .until_for("phone-3", "p3 replayed approval", |m| {
            m["method"] == "item/fileChange/requestApproval"
        })
        .await;
    h.send_as(
        "phone-3",
        "s3",
        json!({
            "id": p3_approval["id"],
            "error": { "code": -32601, "message": "not active thread" },
        }),
    );
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        !h.engine
            .interactions()
            .pending_for_session(&thread_id)
            .is_empty(),
        "background client -32601 must leave approval pending"
    );
    assert!(
        !h.messages_for("phone")
            .iter()
            .any(|m| m["method"] == "serverRequest/resolved"),
        "background client -32601 must not resolve approval"
    );

    // 第二台手机放行审批：第一台手机收到 serverRequest/resolved 撤回卡片，两端均实时收齐后续事件
    h.reply(text_reply("第一轮写好了"));
    h.send_as(
        "phone-2",
        "s2",
        json!({ "id": p2_approval["id"], "result": { "decision": "accept" } }),
    );
    let resolved = h
        .until_for("phone", "serverRequest/resolved", |m| {
            m["method"] == "serverRequest/resolved"
        })
        .await;
    assert_eq!(resolved["params"]["requestId"], p1_approval["id"]);
    for client_id in ["phone", "phone-2"] {
        h.until_for(client_id, "tool completed", |m| {
            m["method"] == "item/completed"
                && m["params"]["item"]["id"] == "call-1"
                && m["params"]["item"]["status"] == "completed"
        })
        .await;
        h.until_for(client_id, "agent reply delta", |m| {
            m["method"] == "item/agentMessage/delta" && m["params"]["delta"] == "第一轮写好了"
        })
        .await;
        h.until_for(client_id, "turn 1 completed", |m| {
            completed(m) && m["params"]["turn"]["status"] == "completed"
        })
        .await;
    }

    // 第二台手机发第二轮：第一台手机实时同步新 turn、用户消息与回复
    h.reply(text_reply("第二轮同步完成"));
    let started2 = h
        .request_as(
            "phone-2",
            "s2",
            4,
            "turn/start",
            json!({
                "threadId": thread_id,
                "input": [{ "type": "text", "text": "继续" }],
                "clientRequestId": "req-p2",
            }),
        )
        .await;
    assert_eq!(started2["result"], json!({}), "{started2}");

    h.until_for("phone", "p1 sees turn 2 user message", |m| {
        m["method"] == "item/completed"
            && m["params"]["item"]["type"] == "userMessage"
            && m["params"]["item"]["clientRequestId"] == "req-p2"
    })
    .await;
    h.until_for("phone", "p1 sees turn 2 delta", |m| {
        m["method"] == "item/agentMessage/delta" && m["params"]["delta"] == "第二轮同步完成"
    })
    .await;
    h.until_for("phone", "p1 sees 2 completed turns", |_| {
        h.messages_for("phone")
            .iter()
            .filter(|m| completed(m))
            .count()
            == 2
    })
    .await;
    h.until_for("phone-2", "p2 sees turn 2 started", |m| {
        m["method"] == "turn/started"
            && m["params"]["threadId"] == thread_id
            && m["params"]["turn"]["id"] != turns[0]["id"]
    })
    .await;
}

/// 等到条件成立（跟随开关是异步的：别处拨了开关，服务随后才跟上）。
async fn eventually(label: &str, done: impl Fn() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never became true: {label}");
}

#[tokio::test]
async fn the_pairing_choice_is_a_setting_and_turning_on_stores_it_and_switches_the_row_on() {
    let h = harness().await;
    let service = service(&h, no_account(), false);
    let state = service.state();
    assert_eq!(
        (state.enabled, state.pairing),
        (false, PairingMode::Required)
    );
    let stored = || {
        PairingStore::open(&ftai_storage::storages_dir(&h.root))
            .unwrap()
            .get()
    };

    // 关着时改配对方式只是记下：开关不动，不连
    service.set_pairing(PairingMode::NotRequired).unwrap();
    let state = service.state();
    assert_eq!(
        (state.enabled, state.pairing, state.connection),
        (false, PairingMode::NotRequired, LinkStatus::Disabled)
    );
    assert!(!h.switches.get(NAME));
    assert_eq!(stored(), PairingMode::NotRequired);

    // 开启：存下这次的配对方式，打开这一行的开关；返回时状态已经跟上
    service.turn_on(PairingMode::Required).unwrap();
    assert!(h.switches.get(NAME));
    let state = service.state();
    assert_eq!(
        (state.enabled, state.pairing),
        (true, PairingMode::Required)
    );
    assert_eq!(stored(), PairingMode::Required);
    // 没登录：开着也不连
    assert_eq!(state.connection, LinkStatus::Disabled);

    // 关上的是同一个开关；配对方式留着
    service.turn_off().unwrap();
    assert!(!h.switches.get(NAME));
    let state = service.state();
    assert_eq!(
        (state.enabled, state.pairing),
        (false, PairingMode::Required)
    );
}

/// 以前的版本在同一个文件里存着本机开关：照常读出配对方式，开关不再看它（开不开只看这一行）；改配对方式时写成 false，
/// 装回以前的版本时文件还读得出，远程控制关着。
#[tokio::test]
async fn an_old_switch_file_still_gives_the_pairing_but_not_the_switch() {
    let h = harness().await;
    let storages = ftai_storage::storages_dir(&h.root);
    std::fs::create_dir_all(&storages).unwrap();
    std::fs::write(
        storages.join("ftai_remote_control_switch.json"),
        json!({
            "unit": { "name": "ftai_remote_control_switch", "version": 1 },
            "global": { "enabled": true, "pairing": "none" },
            "tables": {},
        })
        .to_string(),
    )
    .unwrap();
    let store = PairingStore::open(&storages).unwrap();
    assert_eq!(store.get(), PairingMode::NotRequired);
    store.set(PairingMode::Required).unwrap();
    let file: Value = serde_json::from_str(
        &std::fs::read_to_string(storages.join("ftai_remote_control_switch.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        file["global"],
        json!({ "pairing": "required", "enabled": false })
    );
}

/// 别处（「功能与插件」页、命令行）拨了这一行的开关：开着、已登录就连，关上时断开。
#[tokio::test]
async fn switching_the_row_elsewhere_connects_and_disconnects() {
    let h = harness().await;
    let account: Arc<dyn Account> = Arc::new(SignedIn::default());
    let service = service(&h, Arc::downgrade(&account), false);
    assert_eq!(service.state().connection, LinkStatus::Disabled);

    h.switches.set(NAME, true).unwrap();
    eventually("connecting after the switch went on", || {
        let state = service.state();
        state.enabled && state.connection != LinkStatus::Disabled
    })
    .await;

    h.switches.set(NAME, false).unwrap();
    eventually("disconnected after the switch went off", || {
        let state = service.state();
        !state.enabled && state.connection == LinkStatus::Disabled
    })
    .await;
    service.dispose();
}

#[tokio::test]
async fn an_unattended_host_is_held_attended_while_switched_on_and_signed_in() {
    let h = harness().await;
    let presence = Arc::new(Presence::new());
    h.app.context().provide(PRESENCE, presence.clone()).unwrap();
    let account: Arc<dyn Account> = Arc::new(SignedIn::default());
    let service = service(&h, Arc::downgrade(&account), true);
    service.turn_on(PairingMode::Required).unwrap();
    assert!(presence.held());
    service.turn_off().unwrap();
    assert!(!presence.held());
    // 别处拨开关同样跟随
    h.switches.set(NAME, true).unwrap();
    eventually("held after the switch went on", || presence.held()).await;
    service.dispose();
    assert!(!presence.held());

    // 桌面端不拿：退出应用后就不能被控制
    let desktop = self::service(&h, Arc::downgrade(&account), false);
    desktop.turn_on(PairingMode::Required).unwrap();
    assert!(!presence.held());
    desktop.dispose();
}

#[tokio::test]
async fn a_session_followed_over_the_host_protocol_counts_as_open_until_the_follow_ends() {
    let mut h = harness().await;
    h.request(0, "initialize", json!({})).await;
    h.request(1, "host/open", json!({})).await;
    h.host(json!({ "id": 1, "method": "session.create", "params": { "sessionId": "c1" } }));
    h.host_frame("created", |frame| {
        frame["id"] == 1 && frame.get("result").is_some()
    })
    .await;
    let open = |h: &Harness| h.hub.watched_session_ids();
    // 订阅着事件流就算打开着
    h.host(json!({ "id": 2, "method": "session.follow", "params": { "sessionId": "c1" } }));
    h.until("the follow is registered", |_| open(&h) == ["c1"])
        .await;
    // 控制端取消订阅：不再算
    h.host(json!({ "cancel": 2 }));
    h.until("the cancel is registered", |_| open(&h).is_empty())
        .await;
    // 再开一条虚拟连接：旧连接上的订阅一起作废
    h.host(json!({ "id": 3, "method": "session.follow", "params": { "sessionId": "c1" } }));
    h.until("the second follow is registered", |_| open(&h) == ["c1"])
        .await;
    h.request(2, "host/open", json!({})).await;
    assert!(open(&h).is_empty());
}

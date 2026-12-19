//! 一轮对话的端到端：本地起一个模拟的模型网关（Chat Completions 与 Responses 流式），跑「模型调用 bash → 审批 → 执行 →
//! 模型收尾」，核对推给界面的事件、落盘的 v4 会话、第二次请求里重建的上下文；在等审批与流式输出时取消；失败重试、
//! 输出上限与换模型；插件在回路上的扩展点（`agent/assistant-stream`、`agent/request`、`agent/request-error`、`agent/error`）。

#[path = "turn/compaction.rs"]
mod compaction_replay;
#[path = "turn/history.rs"]
mod history;
#[path = "support/session_shapes.rs"]
mod session_shapes;
#[path = "turn/subagent_control.rs"]
mod subagent_control;

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ftai_agent::approval::{ApprovalRequest, ApprovalReviewer, Review, ReviewDecision};
use ftai_agent::compaction;
use ftai_agent::engine::{Engine, FollowItem, event_json};
use ftai_agent::interactions::{InteractionItem, Outcome};
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    AgentErrorInfo, AgentErrorPoint, AgentFailure, AssistantStream, AssistantStreamPoint,
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, PreStep, PreStepPoint,
    PreToolDecision, RouteCredentials, SESSION_WORKSPACES, SessionActivity, SessionActivityRequest,
    SessionWorkspaces, StreamFrame, StreamOutcome, ToolErrorInfo, ToolExecution, ToolSchema,
    ToolsPreExecute, TurnStopping, TurnStoppingPoint, WorkspaceSessionActivity,
    WorkspaceSessionStop,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{
    CredentialSource, LLM, ModelDescription, ModelProfile, ModelRoutes, ModelTag,
};
use ftai_remote::{REMOTE, Remote, RemoteError};
use ftai_session::SessionStore;
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};

const MODEL: &str = "deepseek/deepseek-v4-flash";
/// 同一个路由上的第二个模型，测换模型。
const OTHER_MODEL: &str = "deepseek/deepseek-v4-pro";
/// 上下文窗口小的模型（10 万），测按压力压缩：阈值 34464，保留 16000。
const SMALL_MODEL: &str = "deepseek/deepseek-v4-small";

/// 模拟网关的路由（代替 FTAI 账号注册的路由）：固定的地址与令牌，一个声明为 `api` 协议的模型。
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

fn provide_routes(app: &App, url: &str, api: ModelApi) {
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    let model = |id: &str| ModelSpec {
        id: id.into(),
        name: "DeepSeek V4 Flash".into(),
        api,
        context_window: if id == SMALL_MODEL { 100_000 } else { 200_000 },
        max_output_tokens: 32_768,
        reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
        default_reasoning_effort: Some("medium".into()),
        images: true,
        hidden: false,
        reserve_output: false,
        compat: (api == ModelApi::OpenaiCompletions).then_some(ftai_ext::ModelCompat::Completions(
            CompletionsCompat {
                supports_developer_role: false,
                supports_store: false,
                max_tokens_field: MaxTokensField::MaxTokens,
                supports_reasoning_effort: true,
            },
        )),
    };
    routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: "ftai".into(),
                display_name: "FTAI".into(),
                models: vec![model(MODEL), model(OTHER_MODEL), model(SMALL_MODEL)],
            },
            Arc::new(GatewayRoute(url.to_owned())),
        )
        .unwrap();
}

/// 编排好的一次回复（Chat Completions）：排着的先用，用完了按默认剧本。
enum Scripted {
    Status(u16),
    GatewayTimeout,
    Sse(String),
    /// 先送出这段，之后不再有数据也不结束（等着被取消）。
    Stall(String),
    /// 先送出第一段，放行之后再送出第二段并结束。
    Held(String, Arc<tokio::sync::Notify>, String),
}

#[derive(Clone, Default)]
struct Gateway {
    requests: Arc<Mutex<Vec<Value>>>,
    script: Arc<Mutex<VecDeque<Scripted>>>,
}

impl Gateway {
    fn then(&self, reply: Scripted) {
        self.script.lock().unwrap().push_back(reply);
    }
}

fn sse(chunks: &[Value]) -> String {
    let mut body: String = chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect();
    body.push_str("data: [DONE]\n\n");
    body
}

async fn completions(State(gateway): State<Gateway>, body: String) -> Response {
    let request: Value = serde_json::from_str(&body).unwrap();
    // 上一条是工具结果就收尾，否则调用 bash
    let after_tool = request["messages"]
        .as_array()
        .and_then(|messages| messages.last())
        .is_some_and(|message| message["role"] == "tool");
    gateway.requests.lock().unwrap().push(request);
    let scripted = gateway.script.lock().unwrap().pop_front();
    match scripted {
        Some(Scripted::Status(status)) => {
            return (StatusCode::from_u16(status).unwrap(), "upstream failed").into_response();
        }
        Some(Scripted::GatewayTimeout) => {
            // 模拟代理返回的 HTML 错误页；由响应头允许立即重试，不依赖真实退避时间。
            return (
                StatusCode::GATEWAY_TIMEOUT,
                [("retry-after", "0")],
                axum::response::Html(
                    "<!doctype html><html><body>gateway-page-marker</body></html>",
                ),
            )
                .into_response();
        }
        Some(Scripted::Sse(body)) => return body.into_response(),
        Some(Scripted::Stall(prefix)) => {
            let chunks = futures::stream::once(async move { Ok::<_, std::io::Error>(prefix) })
                .chain(futures::stream::pending());
            return Body::from_stream(chunks).into_response();
        }
        Some(Scripted::Held(first, gate, rest)) => {
            let chunks = futures::stream::once(async move { Ok::<_, std::io::Error>(first) })
                .chain(futures::stream::once(async move {
                    gate.notified().await;
                    Ok(rest)
                }));
            return Body::from_stream(chunks).into_response();
        }
        None => {}
    }
    if !after_tool {
        sse(&[
            json!({ "choices": [{ "delta": { "reasoning_content": "Need to run it." } }] }),
            json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "function": { "name": "bash", "arguments": "{\"description\":\"Say hi\",\"command\":\"echo hi\"}" } }] } }] }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
            json!({ "choices": [], "usage": { "prompt_tokens": 50, "completion_tokens": 10 } }),
        ])
    } else {
        sse(&[
            json!({ "choices": [{ "delta": { "content": "It printed hi." } }] }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
        ])
    }
    .into_response()
}

/// 只有正文的一段回复。
fn text_reply(text: &str, finish: &str) -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "content": text } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": finish }] }),
    ])
}

/// Responses 版本的同一段剧本：推理项带加密内容、正文带 phase、工具调用带 item id。
async fn responses(State(gateway): State<Gateway>, body: String) -> String {
    let request: Value = serde_json::from_str(&body).unwrap();
    let after_tool = request["input"]
        .as_array()
        .and_then(|items| items.last())
        .is_some_and(|item| item["type"] == "function_call_output");
    gateway.requests.lock().unwrap().push(request);
    let events = if !after_tool {
        vec![
            json!({ "type": "response.created", "response": { "id": "resp_1" } }),
            json!({ "type": "response.output_item.added", "output_index": 0, "item": { "type": "reasoning", "id": "rs_1" } }),
            json!({ "type": "response.reasoning_text.delta", "output_index": 0, "delta": "Need to run it." }),
            json!({ "type": "response.output_item.done", "output_index": 0, "item": { "type": "reasoning", "id": "rs_1", "content": [{ "type": "reasoning_text", "text": "Need to run it." }], "summary": [], "encrypted_content": "enc-1" } }),
            json!({ "type": "response.output_item.added", "output_index": 1, "item": { "type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "bash", "arguments": "" } }),
            json!({ "type": "response.output_item.done", "output_index": 1, "item": { "type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "bash", "arguments": "{\"description\":\"Say hi\",\"command\":\"echo hi\"}" } }),
            json!({ "type": "response.completed", "response": { "id": "resp_1", "status": "completed", "usage": { "input_tokens": 50, "output_tokens": 10, "total_tokens": 60 } } }),
        ]
    } else {
        vec![
            json!({ "type": "response.output_item.added", "output_index": 0, "item": { "type": "message", "id": "msg_2" } }),
            json!({ "type": "response.output_text.delta", "output_index": 0, "delta": "It printed hi." }),
            json!({ "type": "response.output_item.done", "output_index": 0, "item": { "type": "message", "id": "msg_2", "phase": "final_answer", "content": [{ "type": "output_text", "text": "It printed hi." }] } }),
            json!({ "type": "response.completed", "response": { "id": "resp_2", "status": "completed" } }),
        ]
    };
    events
        .iter()
        .map(|event| {
            format!(
                "event: {}\ndata: {event}\n\n",
                event["type"].as_str().unwrap()
            )
        })
        .collect()
}

async fn start_gateway() -> (String, Gateway) {
    let gateway = Gateway::default();
    let app = Router::new()
        .route("/api/v1/llm/chat/completions", post(completions))
        .route("/api/v1/llm/responses", post(responses))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, gateway)
}

/// 起一个只有 Agent 核心、内置工具、文件工具、提问工具与附件存储几个核心插件的宿主，返回应用（持有插件树）与引擎。
async fn engine(home: &Path, workspace: &Path, url: &str, api: ModelApi) -> (App, Arc<Engine>) {
    let config = EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: workspace.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    };
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    provide_routes(&app, url, api);
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::jobs::plugin()).unwrap();
    app.register(ftai_agent::jobs::tools::plugin()).unwrap();
    app.register(ftai_agent::shell::plugin()).unwrap();
    app.register(ftai_agent::fs::plugin()).unwrap();
    app.register(ftai_agent::fs::observation::plugin()).unwrap();
    app.register(ftai_agent::fs::tools::plugin()).unwrap();
    app.register(ftai_agent::search::plugin()).unwrap();
    app.register(ftai_agent::ask_user::plugin()).unwrap();
    app.register(ftai_agent::todo::plugin()).unwrap();
    app.register(ftai_agent::attachments::plugin()).unwrap();
    app.register(ftai_agent::present::plugin()).unwrap();
    let names = [
        "agent",
        "jobs",
        "tool-jobs",
        "tool-bash",
        "fs",
        "fs-observation-policy",
        "tool-fs",
        "tool-fs-search",
        "tool-ask-user",
        "tool-todo",
        "attachments",
        "present",
    ];
    app.compose(&names.map(|name| match name {
        "attachments" => (name, json!({ "home": home })),
        _ => (name, Value::Null),
    }))
    .unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    let engine = app.context().get(ENGINE).unwrap();
    (app, engine)
}

fn prompt(session_id: &str) -> Prompt {
    Prompt {
        session_id: session_id.to_owned(),
        request_id: "req-1".into(),
        texts: vec!["Say hi with bash".into()],
        attachments: Vec::new(),
        setup: Some(Setup {
            cwd: None,
            permission_preset: "read-only".into(),
            provider: "ftai".into(),
            model: MODEL.into(),
            reasoning_effort: Some("medium".into()),
        }),
        mode: Mode::Queue,
        client_time_zone: Some("Asia/Singapore".into()),
    }
}

/// 跟随到这一轮结束（运行状态回到 false），返回收到的推送。
async fn follow_until_idle(
    receiver: &mut tokio::sync::mpsc::UnboundedReceiver<FollowItem>,
) -> Vec<FollowItem> {
    let mut items = Vec::new();
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), receiver.recv())
            .await
            .expect("follow timed out")
            .expect("follow closed");
        let done = matches!(item, FollowItem::Status { running: false }) && started;
        started |= matches!(item, FollowItem::Status { running: true });
        items.push(item);
        if done {
            return items;
        }
    }
}

fn kinds(items: &[FollowItem]) -> Vec<String> {
    items
        .iter()
        .filter_map(|item| match item {
            FollowItem::Event { event } => Some(event["type"].as_str().unwrap().to_owned()),
            _ => None,
        })
        .collect()
}

/// 让 bash 每条命令都先审批（同 sandbox 插件命令规则里的 prompt）：bash 默认在沙箱里直接跑，要停在审批卡上的用例借它。
fn ask_before_bash(app: &App) {
    app.context()
        .child("rules")
        .on_waterfall::<ToolsPreExecute, _, _>(|exec: ToolExecution, next| async move {
            if exec.name == "bash" {
                PreToolDecision::ask(None, None)
            } else {
                next.run(exec).await
            }
        });
}

/// 插件绕过核心写下会话（导入器）后通知会话目录变了；没有项目目录的会话用宿主的默认目录。
#[tokio::test]
async fn plugins_can_announce_catalog_changes() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    assert_eq!(engine.default_cwd(), workspace.path());
    let mut watch = engine.watch_catalog();
    engine.catalog_changed();
    assert!(watch.try_recv().is_ok());
}

/// 工作区登记的替身：工作区（id、路径、会话）与归档集；挂接时照登记按会话头的目录核对。
#[derive(Default)]
struct FakeWorkspaces {
    workspaces: Mutex<Vec<(String, String, Vec<String>)>>,
    archived: Mutex<std::collections::HashSet<String>>,
}

impl SessionWorkspaces for FakeWorkspaces {
    fn workspace_path(&self, workspace_id: &str) -> Option<String> {
        let workspaces = self.workspaces.lock().unwrap();
        workspaces
            .iter()
            .find(|(id, _, _)| id == workspace_id)
            .map(|(_, path, _)| path.clone())
    }

    fn workspace_of(&self, session_id: &str) -> Option<String> {
        let workspaces = self.workspaces.lock().unwrap();
        workspaces
            .iter()
            .find(|(_, _, sessions)| sessions.iter().any(|id| id == session_id))
            .map(|(id, _, _)| id.clone())
    }

    fn is_archived(&self, session_id: &str) -> bool {
        self.archived.lock().unwrap().contains(session_id)
    }

    fn archived_session_ids(&self) -> Vec<String> {
        self.archived.lock().unwrap().iter().cloned().collect()
    }

    fn attach_session<'a>(
        &'a self,
        workspace_id: &'a str,
        header: &'a ftai_session::Header,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        let mut workspaces = self.workspaces.lock().unwrap();
        let result = match workspaces.iter_mut().find(|(id, _, _)| id == workspace_id) {
            Some((_, path, sessions)) if header.cwd.as_deref() == Some(path.as_str()) => {
                if !sessions.contains(&header.id) {
                    sessions.insert(0, header.id.clone());
                }
                Ok(())
            }
            Some(_) => Err(RemoteError::new("workspace/attach-invalid", "cwd differs")),
            None => Err(RemoteError::new("workspace/not-found", "no workspace")),
        };
        async move { result }.boxed()
    }
}

/// 进程里到宿主协议的一条连接（同界面的一条 WebSocket）。
struct Connection {
    to_host: tokio::sync::mpsc::UnboundedSender<String>,
    from_host: tokio::sync::mpsc::UnboundedReceiver<String>,
}

impl Connection {
    fn open(app: &App) -> Connection {
        Self::from_caller(app, ftai_remote::Caller::Local)
    }

    fn from_caller(app: &App, caller: ftai_remote::Caller) -> Connection {
        let remote = app.context().get(REMOTE).unwrap();
        let (to_host, incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (outgoing, from_host) = tokio::sync::mpsc::unbounded_channel();
        let incoming = Box::pin(futures::stream::unfold(
            incoming,
            |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
        ));
        tokio::spawn(ftai_remote::serve(remote, caller, incoming, outgoing));
        Connection { to_host, from_host }
    }

    fn send(&self, id: u64, method: &str, params: Value) {
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
    }

    async fn next(&mut self) -> Value {
        let frame = tokio::time::timeout(Duration::from_secs(10), self.from_host.recv())
            .await
            .expect("remote frame timed out")
            .expect("remote connection closed");
        serde_json::from_str(&frame).unwrap()
    }
}

/// 在进程里调一个宿主协议方法（同界面经连接调用）。
async fn remote_call(app: &App, method: &str, params: Value) -> Result<Value, Value> {
    let mut connection = Connection::open(app);
    connection.send(1, method, params);
    let frame = connection.next().await;
    match frame.get("error") {
        Some(error) => Err(error.clone()),
        None => Ok(frame["result"].clone()),
    }
}

/// 建在项目里的会话：目录取工作区的路径，建好后挂到它下面；分叉出的会话挂到来源所在的工作区（同 0.12 会话控制器）。
#[tokio::test]
async fn sessions_join_their_project_on_create_and_fork() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let path = project.path().to_str().unwrap().to_owned();
    let workspaces = Arc::new(FakeWorkspaces::default());
    workspaces
        .workspaces
        .lock()
        .unwrap()
        .push(("w1".into(), path.clone(), Vec::new()));
    app.context()
        .provide(
            SESSION_WORKSPACES,
            workspaces.clone() as Arc<dyn SessionWorkspaces>,
        )
        .unwrap();

    let created = remote_call(
        &app,
        "session.create",
        json!({ "sessionId": "session-p", "projectId": "w1" }),
    )
    .await;
    assert_eq!(created, Ok(Value::Null));
    assert_eq!(
        engine.session("session-p").unwrap().unwrap().header().cwd,
        Some(path.clone())
    );
    assert_eq!(workspaces.workspace_of("session-p").as_deref(), Some("w1"));
    let missing = remote_call(
        &app,
        "session.create",
        json!({ "sessionId": "session-q", "projectId": "nope" }),
    )
    .await
    .unwrap_err();
    assert_eq!(missing["code"], "workspace/not-found");
    assert!(engine.session("session-q").unwrap().is_none());

    text_turn(&engine, "session-p", MODEL).await;
    let child = ftai_agent::fork::fork(&engine, "session-p", None)
        .await
        .unwrap();
    assert_eq!(workspaces.workspace_of(&child.id).as_deref(), Some("w1"));
    session_shapes::check(home.path());
}

/// 归档会话：问工作时回在跑的一轮；停下时取消它并丢掉排队的输入；归档期间的发送不请求模型，这一轮以
/// blocked 结束；取消归档后照常。
#[tokio::test]
async fn archiving_stops_the_session_and_blocks_its_next_steps() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    ask_before_bash(&app);
    let workspaces = Arc::new(FakeWorkspaces::default());
    app.context()
        .provide(
            SESSION_WORKSPACES,
            workspaces.clone() as Arc<dyn SessionWorkspaces>,
        )
        .unwrap();
    let mut interactions = engine.interactions().watch();
    let session = engine.create("session-a", None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt("session-a")).await.unwrap();
    // 停在等审批：这一轮在跑，再排一条输入
    let InteractionItem::Approval { .. } =
        tokio::time::timeout(Duration::from_secs(10), interactions.recv())
            .await
            .unwrap()
            .unwrap()
    else {
        panic!("expected approval");
    };
    turn::prompt(
        &engine,
        follow_up("session-a", "req-queued", "later", Mode::Queue),
    )
    .await
    .unwrap();
    let activity = app
        .context()
        .waterfall::<WorkspaceSessionActivity, _, _>(
            SessionActivityRequest {
                session_id: "session-a".into(),
            },
            |_| async { Vec::new() },
        )
        .await;
    assert_eq!(
        activity,
        [SessionActivity {
            kind: "turn".into(),
            items: None
        }]
    );

    workspaces
        .archived
        .lock()
        .unwrap()
        .insert("session-a".into());
    app.context()
        .parallel::<WorkspaceSessionStop, ftai_remote::RemoteError>(SessionActivityRequest {
            session_id: "session-a".into(),
        })
        .await;
    let events = events_of(&follow_until_idle(&mut follow).await);
    let canceled: Vec<&Value> = events
        .iter()
        .filter(|event| {
            event["type"] == "agent/inbox/spliced" && event["data"]["outcome"] == "canceled"
        })
        .collect();
    assert_eq!(canceled.len(), 1, "the queued input is dropped");
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "user" } })
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| event["type"] == "turn/start")
            .count(),
        1,
        "the dropped input does not start a turn"
    );
    let requests = gateway.requests.lock().unwrap().len();

    // 归档期间发送：这一步被挡住，不请求模型
    let mut follow = session.follow(session.last_seq());
    turn::prompt(
        &engine,
        follow_up("session-a", "req-archived", "still there?", Mode::Queue),
    )
    .await
    .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "blocked" })
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), requests);

    // 取消归档：照常请求模型
    workspaces.archived.lock().unwrap().clear();
    gateway.then(Scripted::Sse(text_reply("back", "stop")));
    let mut follow = session.follow(session.last_seq());
    turn::prompt(
        &engine,
        follow_up("session-a", "req-back", "hello again", Mode::Queue),
    )
    .await
    .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "completed" })
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), requests + 1);
    session_shapes::check(home.path());
}

/// 查看宿主崩溃留下的、最后一轮没有结束的会话：推给界面的事件后面按恢复的规则补上闭合事件，不写盘；从补上的事件分叉
/// 也行；发送时真正写下，seq 与内容同查看时的（`session/end-seed` 的时间除外）。
#[tokio::test]
async fn viewing_closes_an_unfinished_turn_without_writing() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 最后一轮停在执行工具：调用记下了，结果没有
    let header = ftai_session::Header::new(
        "session-crashed",
        ftai_session::now_millis(),
        Some(workspace.path().to_str().unwrap()),
    );
    let mut writer = SessionStore::new(home.path())
        .create_writer(header)
        .unwrap();
    let log = writer.path().to_path_buf();
    let call = json!({ "type": "tool-call", "id": "c1", "name": "bash", "arguments": "{}" });
    writer
        .append(vec![
            ftai_session::Event::new("turn/start", json!({ "turn": 1 })),
            ftai_session::Event::new("step/start", json!({ "turn": 1, "step": 1 })),
            ftai_session::Event::surface(
                "user/message",
                json!({ "role": "user", "content": [{ "type": "text", "text": "跑一下" }], "source": { "kind": "user" }, "id": "message-0" }),
            ),
            ftai_session::Event::surface(
                "assistant/message",
                json!({
                    "turn": 1,
                    "step": 1,
                    "message": {
                        "role": "assistant",
                        "content": [call],
                        "source": { "kind": "model", "provider": "ftai", "model": MODEL },
                        "id": "message-1",
                    },
                    "stream": [],
                }),
            ),
            ftai_session::Event::new(
                "tool/call",
                json!({ "turn": 1, "step": 1, "callId": "c1", "name": "bash", "arguments": "{}" }),
            ),
        ])
        .unwrap();
    drop(writer);
    let bytes = std::fs::read(&log).unwrap();

    let session = engine.session("session-crashed").unwrap().unwrap();
    let viewed: Vec<Value> = session.viewed_events().iter().map(event_json).collect();
    let tail: Vec<(u64, &str)> = viewed[5..]
        .iter()
        .map(|event| {
            (
                event["seq"].as_u64().unwrap(),
                event["type"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        tail,
        [
            (5, "tool/result"),
            (6, "step/end"),
            (7, "turn/end"),
            (8, "session/end-seed")
        ]
    );
    assert_eq!(viewed[5]["data"]["error"]["code"], "TOOL_OUTCOME_UNKNOWN");
    assert_eq!(
        viewed[7]["data"]["reason"],
        json!({ "kind": "interrupted" })
    );
    // 插件看的仍是日志本身；界面的跟随补放同样的事件；会话文件没动
    assert_eq!(session.events_json().len(), 5);
    let replayed = events_of(
        &follow_until(&mut session.follow_view(-1), |item| {
            matches!(item, FollowItem::Status { .. })
        })
        .await,
    );
    assert_eq!(replayed[..8], viewed[..8]);
    assert_eq!(std::fs::read(&log).unwrap(), bytes);

    // 从补上的这一轮结束分叉：分叉出的会话继承这些闭合事件
    let forked = ftai_agent::fork::fork(&engine, "session-crashed", Some(7))
        .await
        .unwrap();
    assert_eq!(forked.events_json()[..8], viewed[..8]);
    assert_eq!(std::fs::read(&log).unwrap(), bytes);

    // 发送：取写句柄时真正写下同样的事件，之后才是新的一轮
    let events = text_turn(&engine, "session-crashed", MODEL).await;
    assert_eq!(events[..3], viewed[5..8]);
    assert_eq!(events[3]["seq"], 8);
    assert_eq!(events[3]["data"], viewed[8]["data"]);
    session_shapes::check(home.path());
}

/// 0.12 的团队（ACN）会话：0.13 不带 ACN，这样的会话照常列在会话目录里、打得开、能续发一轮。
///
/// 夹具 `fixtures/acn-team-session.jsonl` 照 v0.12.5 的 ACN 插件写下的样子造：第一行是会话头，之后每行一个事件，工作目录
/// 在用例里换成临时目录。团队会话特有的是：
/// - 建会话时追加的归属记录 `plugin:ftai/acn-binding`（0.12 的 `appendPluginRecord` 一律带 `ignorable`）；
/// - 系统提示词里的团队策略段，运行时上下文里的知识快照（`ftai:acn-knowledge` 一节），请求头工具表里的 `consult_router`；
/// - 一次 `consult_router` 的调用与结果。
///
/// 10-30 用 0.12 的代码（JSONL 存储与 `Session.fromRestore`）打开过夹具，以及这里续发之后的会话，都通过。
#[tokio::test]
async fn team_sessions_from_0_12_open_and_continue_without_acn() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    // 0.12 写下的数据先在，0.13 再启动
    let cwd = serde_json::to_string(workspace.path().to_str().unwrap()).unwrap();
    let fixture = include_str!("fixtures/acn-team-session.jsonl")
        .replace("/Users/demo/team-project", &cwd[1..cwd.len() - 1]);
    let mut lines = fixture.lines();
    let header: ftai_session::Header = serde_json::from_str(lines.next().unwrap()).unwrap();
    let seeded: Vec<ftai_session::Event> = lines
        .map(|line| ftai_session::Event::from_line(line).unwrap())
        .collect();
    let count = seeded.len();
    let mut writer = SessionStore::new(home.path())
        .create_writer(header)
        .unwrap();
    writer.append(seeded).unwrap();
    drop(writer);
    // 夹具本身在 0.12 核对过的写法之内
    session_shapes::check(home.path());

    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("还是每月第二个周二。", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 侧栏：列在普通的会话目录里，标题是 0.12 起的
    let row = engine
        .catalog()
        .into_iter()
        .find(|row| row.id == "acn-team-session")
        .expect("the team session is listed");
    assert_eq!(row.title.as_deref(), Some("团队的发布节奏"));
    assert!(!row.blank);

    // 打开：最后一轮已经结束，看到的是日志本身加续上会话的恢复标记；归属记录原样留着
    let session = engine.session("acn-team-session").unwrap().unwrap();
    let viewed: Vec<Value> = session.viewed_events().iter().map(event_json).collect();
    assert_eq!(viewed[..count], session.events_json()[..]);
    assert_eq!(viewed.len(), count + 1);
    assert_eq!(viewed[count]["type"], "session/end-seed");
    assert_eq!(viewed[4]["type"], "plugin:ftai/acn-binding");
    assert_eq!(viewed[4]["ignorable"], true);

    let events = text_turn(&engine, "acn-team-session", MODEL).await;
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"],
        json!({ "kind": "completed" })
    );
    // 发给模型的历史里有之前的 consult_router 调用与结果；这一轮的工具表里没有它（没有 ACN 就没有这个工具）
    let request = gateway.requests.lock().unwrap().last().unwrap().clone();
    let messages = request["messages"].as_array().unwrap();
    assert!(messages.iter().any(|message| {
        message["role"] == "assistant"
            && message["tool_calls"][0]["function"]["name"] == "consult_router"
    }));
    assert!(
        messages
            .iter()
            .any(|message| message["role"] == "tool" && message["tool_call_id"] == "call_router")
    );
    let tools: Vec<&str> = request["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert!(!tools.contains(&"consult_router"));
    assert_eq!(session.events_json()[4]["type"], "plugin:ftai/acn-binding");
    session_shapes::check(home.path());
}

/// 模型目录带上注册方给的展示资料，形状是界面读的那样；没给的模型不带这一项。
#[tokio::test]
async fn the_model_catalog_carries_the_profiles_a_route_registered() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let routes = app.context().get(LLM).unwrap();
    let mut profiled = routes.routes().remove(0);
    profiled.provider = "profiled".into();
    routes
        .register(
            &app.context().child("profiled-route"),
            profiled,
            Arc::new(GatewayRoute(url.clone())),
        )
        .unwrap()
        .set_profiles(std::collections::HashMap::from([(
            MODEL.to_owned(),
            ModelProfile {
                tags: vec![ModelTag::NotRecommended],
                description: Some(ModelDescription {
                    zh_cn: "说明".into(),
                    en_us: "Note".into(),
                }),
                multimodal: Some(false),
                context_window: Some(1_000),
            },
        )]));

    let catalog = serde_json::to_value(engine.model_catalog()).unwrap();
    let model_of = |provider: &str, model: &str| {
        let provider = catalog["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["name"] == provider)
            .unwrap();
        provider["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == model)
            .unwrap()
            .clone()
    };
    assert_eq!(
        model_of("profiled", MODEL)["profile"],
        json!({
            "tags": ["not_recommended"],
            "description": { "zh-CN": "说明", "en-US": "Note" },
            "multimodal": false,
            "contextWindow": 1000,
        })
    );
    assert!(model_of("profiled", OTHER_MODEL).get("profile").is_none());
    assert!(model_of("ftai", MODEL).get("profile").is_none());
}

fn events_of(items: &[FollowItem]) -> Vec<Value> {
    items
        .iter()
        .filter_map(|item| match item {
            FollowItem::Event { event } => Some(event.clone()),
            _ => None,
        })
        .collect()
}

fn find<'a>(events: &'a [Value], kind: &str) -> &'a Value {
    events
        .iter()
        .find(|event| event["type"] == kind)
        .unwrap_or_else(|| panic!("no {kind}"))
}

/// 跟随到 `done` 为真的那一条（含）。
async fn follow_until(
    receiver: &mut tokio::sync::mpsc::UnboundedReceiver<FollowItem>,
    done: impl Fn(&FollowItem) -> bool,
) -> Vec<FollowItem> {
    let mut items = Vec::new();
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), receiver.recv())
            .await
            .expect("follow timed out")
            .expect("follow closed");
        let last = done(&item);
        items.push(item);
        if last {
            return items;
        }
    }
}

/// 只回正文的一轮：跑完返回推给界面的事件。
async fn text_turn(engine: &Arc<Engine>, session_id: &str, model: &str) -> Vec<Value> {
    let session = engine.create(session_id, None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    let mut prompt = prompt(session_id);
    prompt.texts = vec!["Answer briefly".into()];
    prompt.request_id = format!("req-{}", session.events_json().len());
    prompt.setup.as_mut().unwrap().model = model.into();
    turn::prompt(engine, prompt).await.unwrap();
    events_of(&follow_until_idle(&mut follow).await)
}

#[tokio::test]
async fn max_tokens_ends_the_turn_without_running_tools() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "content": "Partial" } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "function": { "name": "bash", "arguments": "{\"command\":\"echo hi\"}" } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "length" }] }),
    ])));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let events = text_turn(&engine, "session-length", MODEL).await;
    assert!(!events.iter().any(|event| event["type"] == "tool/call"));
    // 截断的工具调用从回复里去掉，重放状态的块随之去掉
    let reply = &find(&events, "assistant/message")["data"]["message"];
    assert_eq!(
        reply["content"],
        json!([{ "type": "text", "text": "Partial" }])
    );
    let state = &reply["source"]["replayState"];
    assert_eq!(state["response"]["stopReason"], "length");
    assert_eq!(state["blocks"], json!([{ "type": "text" }]));
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "max-tokens" })
    );
    session_shapes::check(home.path());
}

/// 跟随者收到的某一次模型调用的增量（序列化后比较，含推出的时间）。
fn chunks_of(items: &[FollowItem], attempt: &str) -> Vec<Value> {
    items
        .iter()
        .filter(
            |item| matches!(item, FollowItem::Chunk { attempt_id, .. } if attempt_id == attempt),
        )
        .map(|item| serde_json::to_value(item).unwrap())
        .collect()
}

/// 增量里某一类的文本拼起来。
fn streamed(chunks: &[Value], kind: &str) -> String {
    chunks
        .iter()
        .filter(|chunk| chunk["chunk"]["type"] == kind)
        .map(|chunk| chunk["chunk"]["text"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn following_mid_stream_replays_the_current_attempt() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    // 第一次请求流出一段就断开（没有 finish_reason，按传输失败重试）；重试的那次流到一半停住，放行后再流完
    let draft = json!({ "choices": [{ "delta": { "content": "Draft" } }] });
    gateway.then(Scripted::Sse(format!("data: {draft}\n\n")));
    let gate = Arc::new(tokio::sync::Notify::new());
    let first = [
        json!({ "choices": [{ "delta": { "reasoning_content": "Think " } }] }),
        json!({ "choices": [{ "delta": { "reasoning_content": "twice." } }] }),
        json!({ "choices": [{ "delta": { "content": "Hello, " } }] }),
    ];
    let rest = sse(&[
        json!({ "choices": [{ "delta": { "content": "world." } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ]);
    gateway.then(Scripted::Held(
        first
            .iter()
            .map(|chunk| format!("data: {chunk}\n\n"))
            .collect(),
        gate.clone(),
        rest,
    ));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let session = engine.create("session-mid", None).await.unwrap();
    let mut live = session.follow(-1);
    let mut first = prompt("session-mid");
    first.texts = vec!["Answer briefly".into()];
    turn::prompt(&engine, first).await.unwrap();
    let mut seen = follow_until(
        &mut live,
        |item| matches!(item, FollowItem::Chunk { chunk, .. } if chunk["text"] == "Hello, "),
    )
    .await;
    let Some(FollowItem::Chunk {
        attempt_id: retried,
        ..
    }) = seen.last().cloned()
    else {
        unreachable!()
    };

    // 重试的那次流到一半时开始跟随（界面的跟随）：先补放事件，再补放这次调用已经推出的增量，不带撤掉的那次
    let mut joined = session.follow_view(-1);
    let mut replayed = follow_until(&mut joined, |item| {
        matches!(item, FollowItem::Status { .. })
    })
    .await;
    assert!(kinds(&replayed).contains(&"llm/retry".to_owned()));
    let chunks: Vec<&FollowItem> = replayed
        .iter()
        .filter(|item| matches!(item, FollowItem::Chunk { .. }))
        .collect();
    assert!(!chunks.is_empty());
    assert!(chunks.iter().all(
        |item| matches!(item, FollowItem::Chunk { attempt_id, .. } if *attempt_id == retried)
    ));
    assert_eq!(chunks_of(&replayed, &retried), chunks_of(&seen, &retried));

    gate.notify_one();
    let idle = |item: &FollowItem| matches!(item, FollowItem::Status { running: false });
    seen.extend(follow_until(&mut live, idle).await);
    replayed.extend(follow_until(&mut joined, idle).await);

    // 中途开始的跟随拼出的正文与思考同落盘的回复逐字一致，增量与从头跟随的一条不差、不重，轮次与调用不变
    let events = events_of(&replayed);
    let reply = &find(&events, "assistant/message")["data"];
    let attempt = chunks_of(&replayed, &retried);
    assert_eq!(attempt, chunks_of(&seen, &retried));
    assert_eq!(streamed(&attempt, "text-delta"), "Hello, world.");
    assert_eq!(streamed(&attempt, "reasoning-delta"), "Think twice.");
    assert_eq!(
        reply["message"]["content"],
        json!([{ "type": "reasoning", "text": "Think twice." }, { "type": "text", "text": "Hello, world." }])
    );
    assert!(
        attempt
            .iter()
            .all(|chunk| chunk["turn"] == reply["turn"] && chunk["step"] == reply["step"])
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "completed" })
    );

    // 运行结束之后开始的跟随只补放事件
    let mut after = session.follow_view(-1);
    let settled = follow_until(&mut after, |item| matches!(item, FollowItem::Status { .. })).await;
    assert!(
        !settled
            .iter()
            .any(|item| matches!(item, FollowItem::Chunk { .. }))
    );
    session_shapes::check(home.path());
}

/// 一次回复里依次调用这些工具：`(调用 id, 工具名, 参数)`。
fn tool_calls(calls: &[(&str, &str, &str)]) -> String {
    let tool_calls: Vec<Value> = calls
        .iter()
        .enumerate()
        .map(|(index, (id, name, arguments))| json!({ "index": index, "id": id, "function": { "name": name, "arguments": arguments } }))
        .collect();
    sse(&[
        json!({ "choices": [{ "delta": { "tool_calls": tool_calls } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ])
}

#[tokio::test]
async fn denials_carry_the_listeners_error_name_and_code() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(tool_calls(&[
        (
            "call_1",
            "bash",
            r#"{"description":"One","command":"echo one"}"#,
        ),
        (
            "call_2",
            "bash",
            r#"{"description":"Two","command":"echo two"}"#,
        ),
    ])));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 一个插件：第一个调用拒绝时给出错误名与错误码，第二个不给
    let listener = app.context().child("listener");
    listener.on_waterfall::<ToolsPreExecute, _, _>(|exec: ToolExecution, _next| async move {
        if exec.call_id == "call_1" {
            PreToolDecision::Deny {
                reason: "approvals are unavailable here".into(),
                info: Some(ToolErrorInfo::new(
                    "McpApprovalError",
                    "MCP_APPROVAL_UNAVAILABLE",
                )),
            }
        } else {
            PreToolDecision::Deny {
                reason: "not allowed".into(),
                info: None,
            }
        }
    });
    let events = text_turn(&engine, "session-deny", MODEL).await;
    // 同 0.12 的 `tools`：模型看到 `Error: <原因>`，错误名与错误码只在给了时记下；没有审批
    assert_eq!(
        tool_results(&events),
        [
            (
                "Error: approvals are unavailable here".to_owned(),
                json!({ "name": "McpApprovalError", "code": "MCP_APPROVAL_UNAVAILABLE" })
            ),
            ("Error: not allowed".to_owned(), Value::Null),
        ]
    );
    assert!(!events.iter().any(|event| event["type"] == "approval/asked"));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn turn_stopping_listeners_record_before_the_turn_ends() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("One.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Two.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 一个插件：停止点记一条插件记录；第一次再插一句话，这一轮就再走一步
    let stops = Arc::new(Mutex::new(Vec::new()));
    let listener = app.context().child("listener");
    let (seen, shared) = (stops.clone(), engine.clone());
    listener.on::<TurnStoppingPoint, _, _>(move |input: TurnStopping| {
        let (seen, engine) = (seen.clone(), shared.clone());
        async move {
            let count = {
                let mut seen = seen.lock().unwrap();
                seen.push(input.turn);
                seen.len()
            };
            engine
                .append_plugin_record(
                    &input.agent.id,
                    "plugin:test/stopping",
                    json!({ "turn": input.turn, "count": count }),
                )
                .unwrap();
            if count == 1 {
                turn::prompt(
                    &engine,
                    follow_up(&input.agent.id, "req-more", "One more thing", Mode::Steer),
                )
                .await
                .unwrap();
            }
            Ok(())
        }
    });
    let events = text_turn(&engine, "session-stopping", MODEL).await;
    assert_eq!(*stops.lock().unwrap(), [1, 1]);
    let kinds: Vec<&str> = events
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .filter(|kind| matches!(*kind, "step/start" | "plugin:test/stopping" | "turn/end"))
        .collect();
    assert_eq!(
        kinds,
        [
            "step/start",
            "plugin:test/stopping",
            "step/start",
            "plugin:test/stopping",
            "turn/end"
        ]
    );
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert!(requests[1].to_string().contains("One more thing"));
    session_shapes::check(home.path());
}

/// 调用 bash 的一段回复（要审批，测试在等审批时追加输入）。
fn bash_call() -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "function": { "name": "bash", "arguments": "{\"description\":\"Say hi\",\"command\":\"echo hi\"}" } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ])
}

/// 运行中追加的一条输入（不带设置）。
fn follow_up(session_id: &str, request_id: &str, text: &str, mode: Mode) -> Prompt {
    Prompt {
        session_id: session_id.to_owned(),
        request_id: request_id.to_owned(),
        texts: vec![text.to_owned()],
        attachments: Vec::new(),
        setup: None,
        mode,
        client_time_zone: None,
    }
}

async fn next_approval(
    interactions: &mut tokio::sync::mpsc::UnboundedReceiver<InteractionItem>,
) -> String {
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), interactions.recv())
            .await
            .unwrap()
            .unwrap();
        if let InteractionItem::Approval { id, .. } = item {
            return id;
        }
    }
}

/// 用户消息的请求 id 与所在轮次，按出现顺序。
fn user_messages(events: &[Value]) -> Vec<(String, u64)> {
    let mut turn = 0;
    let mut users = Vec::new();
    for event in events {
        match event["type"].as_str().unwrap() {
            "turn/start" => turn = event["data"]["turn"].as_u64().unwrap(),
            "user/message" if event["data"]["source"]["kind"] == "user" => users.push((
                event["data"]["source"]["rpcId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                turn,
            )),
            _ => {}
        }
    }
    users
}

#[tokio::test]
async fn cancel_keeps_the_queue_behind_the_next_send() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(bash_call()));
    gateway.then(Scripted::Sse(text_reply("Latest.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Queued.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    ask_before_bash(&app);
    let mut interactions = engine.interactions().watch();
    let id = "session-requeue";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt(id)).await.unwrap();
    let approval = next_approval(&mut interactions).await;
    turn::prompt(
        &engine,
        follow_up(id, "req-queue", "Queued one", Mode::Queue),
    )
    .await
    .unwrap();
    // 不能转插话的：本来就是插话的、找不到的
    assert_eq!(
        turn::update_queue(&engine, id, "missing", turn::QueueAction::Steer).unwrap(),
        Err(turn::QueueRejection::NotFound)
    );
    turn::cancel(&engine, id).unwrap();
    let _ = approval;
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(events.last().unwrap()["data"]["reason"]["kind"], "aborted");
    // 取消后队列留着，驱动停下（同 0.12 的停止）
    assert_eq!(session.inbox().next_turn.len(), 1);
    assert!(!session.running());

    // 下一次发送：新发的先跑，排着的等它正常跑完再跑
    let mut follow = session.follow(session.last_seq());
    let mut latest = prompt(id);
    latest.request_id = "req-latest".into();
    turn::prompt(&engine, latest).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        user_messages(&events),
        [("req-latest".to_owned(), 2), ("req-queue".to_owned(), 3)]
    );
    session_shapes::check(home.path());
}

/// 停止时还没读到的插话随即作为新一轮发出；排队的等这一轮正常跑完再发。
#[tokio::test]
async fn stopping_sends_the_pending_steer_right_away() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(bash_call()));
    gateway.then(Scripted::Sse(text_reply("Bye.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Queued.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    ask_before_bash(&app);
    let mut interactions = engine.interactions().watch();
    let id = "session-stop-flush";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt(id)).await.unwrap();
    let approval = next_approval(&mut interactions).await;
    turn::prompt(
        &engine,
        follow_up(id, "req-queue", "Then this", Mode::Queue),
    )
    .await
    .unwrap();
    turn::prompt(
        &engine,
        follow_up(id, "req-steer", "Also say bye", Mode::Steer),
    )
    .await
    .unwrap();
    turn::cancel(&engine, id).unwrap();
    let _ = approval;
    let items = follow_until(&mut follow, |item| {
        matches!(item, FollowItem::Event { event } if event["type"] == "turn/end" && event["data"]["turn"] == 3)
    })
    .await;
    let events = events_of(&items);
    assert_eq!(
        user_messages(&events),
        [
            ("req-1".to_owned(), 1),
            ("req-steer".to_owned(), 2),
            ("req-queue".to_owned(), 3)
        ]
    );
    session_shapes::check(home.path());
}

/// 插话打断正在流式输出的回复：流出来的部分记成中断的回复，同一轮的下一步带上插话。
#[tokio::test]
async fn a_steer_interrupts_the_streaming_reply() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let half = json!({ "choices": [{ "delta": { "content": "Half" } }] });
    gateway.then(Scripted::Stall(format!("data: {half}\n\n")));
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let id = "session-steer-interrupts";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt(id)).await.unwrap();
    let mut items = follow_until(
        &mut follow,
        |item| matches!(item, FollowItem::Chunk { chunk, .. } if chunk["type"] == "text-delta"),
    )
    .await;
    turn::prompt(
        &engine,
        follow_up(id, "req-steer", "Stop, do this instead", Mode::Steer),
    )
    .await
    .unwrap();
    items.extend(
        follow_until(
            &mut follow,
            |item| matches!(item, FollowItem::Event { event } if event["type"] == "turn/end"),
        )
        .await,
    );
    let events = events_of(&items);
    let interrupted = find(&events, "assistant/message");
    assert_eq!(interrupted["data"]["interrupted"], true);
    assert_eq!(
        user_messages(&events),
        [("req-1".to_owned(), 1), ("req-steer".to_owned(), 1)]
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"]["kind"],
        "completed"
    );
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert!(requests[1].to_string().contains("Stop, do this instead"));
    session_shapes::check(home.path());
}

/// 第一步准备期间挂住（`agent/pre-step` 的监听者不返回），等到输入已取走。
fn hold_pre_step(
    app: &App,
    step: u64,
) -> (Arc<tokio::sync::Notify>, Arc<std::sync::atomic::AtomicBool>) {
    let reached = Arc::new(tokio::sync::Notify::new());
    let holding = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let listener = app.context().child("listener");
    let (notify, hold) = (reached.clone(), holding.clone());
    listener.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
        let (notify, hold) = (notify.clone(), hold.clone());
        async move {
            if input.step == step && hold.load(std::sync::atomic::Ordering::SeqCst) {
                notify.notify_one();
                return futures::future::pending().await;
            }
            next.run(input).await
        }
    });
    (reached, holding)
}

/// 插话在这一轮里取走之后、写进对话之前停止：仍随即作为新一轮发出，不留在排队里。
#[tokio::test]
async fn stopping_after_a_steer_is_claimed_still_sends_it() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(bash_call()));
    gateway.then(Scripted::Sse(text_reply("Bye.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    ask_before_bash(&app);
    let (reached, _holding) = hold_pre_step(&app, 2);
    let mut interactions = engine.interactions().watch();
    let id = "session-stop-steer";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt(id)).await.unwrap();
    let approval = next_approval(&mut interactions).await;
    turn::prompt(
        &engine,
        follow_up(id, "req-steer", "Also say bye", Mode::Steer),
    )
    .await
    .unwrap();
    engine
        .interactions()
        .respond(&approval, Outcome::AllowedOnce);
    reached.notified().await;
    assert!(!session.inbox().has_pending(), "the steer has been claimed");
    turn::cancel(&engine, id).unwrap();
    let items = follow_until(&mut follow, |item| {
        matches!(item, FollowItem::Event { event } if event["type"] == "turn/end" && event["data"]["turn"] == 2)
    })
    .await;
    assert_eq!(
        user_messages(&events_of(&items)),
        [("req-1".to_owned(), 1), ("req-steer".to_owned(), 2)]
    );
    assert!(!session.inbox().has_pending());
    session_shapes::check(home.path());
}

/// 这一轮里各个工具结果的文本与错误码。
fn tool_results(events: &[Value]) -> Vec<(String, Value)> {
    events
        .iter()
        .filter(|event| event["type"] == "tool/result")
        .map(|event| {
            let data = &event["data"];
            (
                data["message"]["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
                data["error"].clone(),
            )
        })
        .collect()
}

/// 发一句话、只回正文的一轮：跑完返回这一轮推给界面的事件。
async fn say(engine: &Arc<Engine>, session_id: &str, model: &str, text: &str) -> Vec<Value> {
    let session = engine.create(session_id, None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    let mut prompt = prompt(session_id);
    prompt.texts = vec![text.into()];
    prompt.request_id = format!("req-{}", session.events_json().len());
    prompt.setup.as_mut().unwrap().model = model.into();
    turn::prompt(engine, prompt).await.unwrap();
    events_of(&follow_until_idle(&mut follow).await)
}

/// 成功摘要的 `rawOutput` 是完整的回复，推理只留在这里，不进摘要和
/// 检查点；用量原样记下，摘要请求复用前缀缓存时带 `cacheReadTokens`。
#[tokio::test]
async fn compaction_records_the_raw_summary_reply_and_its_usage() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    compaction_replay::queue_history(&gateway, workspace.path());
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "reasoning_content": "Weigh what to keep." } }] }),
        json!({ "choices": [{ "delta": { "content": "Summary." } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": 400, "completion_tokens": 30, "prompt_tokens_details": { "cached_tokens": 300 } } }),
    ])));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    say(
        &engine,
        "session-summary-usage",
        MODEL,
        &"long question ".repeat(300),
    )
    .await;
    let session = engine.session("session-summary-usage").unwrap().unwrap();
    let outcome = compaction::compact_now(&engine, "session-summary-usage")
        .await
        .unwrap();
    assert_eq!(outcome.kind, "success", "{}", outcome.text);
    let events = session.events_json();
    let summary = &find(&events, "compaction/summary")["data"];
    assert_eq!(
        summary["rawOutput"],
        json!([
            { "type": "reasoning", "text": "Weigh what to keep." },
            { "type": "text", "text": "Summary." },
        ])
    );
    assert_eq!(
        summary["summary"],
        json!([{ "type": "text", "text": "Summary." }])
    );
    assert_eq!(
        summary["usage"],
        json!({ "inputTokens": 100, "outputTokens": 30, "totalTokens": 430, "cacheReadTokens": 300 })
    );
    let checkpoint = events
        .iter()
        .find(|event| event["type"] == "user/message" && event["surfaceOp"]["op"] == "replace")
        .unwrap();
    let checkpoint = checkpoint.to_string();
    assert!(checkpoint.contains("Summary."));
    assert!(!checkpoint.contains("Weigh what to keep."));
    let visible = json!(session.derived_messages()).to_string();
    assert!(visible.contains("long question"));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn compaction_rejects_a_tool_preamble_without_replacing_history() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let id = "session-summary-tool";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 1).await;
    let session = engine.session(id).unwrap().unwrap();
    let before = session.derived_messages();
    gateway.then(Scripted::Sse(sse(&[
        json!({"choices":[{"delta":{"content":"I'll check."}}]}),
        json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"summary_call","function":{"name":"read","arguments":"{}"}}]}}]}),
        json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
    ])));
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "error");
    let events = session.events_json();
    assert_compaction_failure(&events, "COMPACTION_SUMMARY", None);
    assert_eq!(session.derived_messages(), before);
    assert!(
        !events
            .iter()
            .any(|e| e["type"] == "tool/call" && e["data"]["callId"] == "summary_call")
    );
    session_shapes::check(home.path());
}

/// 先跑出一段足够长的历史。单独声明路由，避免压缩忽略路由策略、误用默认重试次数也能通过。
async fn compaction_history(
    home: &Path,
    workspace: &Path,
    id: &str,
    max_retries: u32,
) -> (App, Arc<Engine>, Gateway) {
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(home, workspace, &url, ModelApi::OpenaiCompletions).await;
    let routes = app.context().get(LLM).unwrap();
    let mut route = routes.routes().remove(0);
    route.provider = "limited".into();
    let mut input = prompt(id);
    input.setup.as_mut().unwrap().provider = route.provider.clone();
    input.texts = vec![compaction_replay::first_input()];
    routes
        .register_declared(
            &app.context().child("limited-route"),
            ftai_ext::RouteDeclaration {
                route,
                retry_policy: Some(ftai_ext::RetryPolicyConfig {
                    mode: ftai_ext::RetryMode::Normal,
                    max_retries: Some(max_retries),
                    retryable_codes: None,
                    backoff: None,
                }),
                model_options: None,
            },
            Arc::new(GatewayRoute(url)),
        )
        .unwrap();
    compaction_replay::queue_history(&gateway, workspace);
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, input).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"]["kind"],
        "completed"
    );
    (app, engine, gateway)
}

fn compaction_end(events: &[Value]) -> &Value {
    let start = find(events, "compaction/start");
    let end = find(events, "compaction/end");
    assert_eq!(start["data"]["compactionId"], end["data"]["compactionId"]);
    for event in events {
        match event["type"].as_str() {
            Some("llm/retry" | "llm/retry-started") => panic!("{event}"),
            // 溢出时原请求有一次失败，恢复后还要正常回复；摘要本身不属于这些对话事件。
            Some("assistant/attempt" | "assistant/message") => {
                let seq = event["seq"].as_u64().unwrap();
                assert!(seq < start["seq"].as_u64().unwrap() || seq > end["seq"].as_u64().unwrap());
            }
            _ => {}
        }
    }
    &end["data"]
}

fn assert_retried_checkpoint(events: &[Value]) {
    let end = compaction_end(events);
    assert!(end.get("error").is_none());
    assert!(end.get("errorCode").is_none());
    assert!(end.get("status").is_none());
    let summary = &find(events, "compaction/summary")["data"];
    assert_eq!(summary["compactionId"], end["compactionId"]);
    assert_eq!(
        summary["summary"],
        json!([{ "type": "text", "text": "summary-marker" }])
    );
    let checkpoint = events
        .iter()
        .find(|event| {
            event["type"] == "user/message"
                && event["data"]["source"]["kind"] == "compact-checkpoint"
        })
        .unwrap();
    assert_eq!(checkpoint["surfaceOp"]["op"], "replace");
    // 保留引文后仍须真正缩小上下文，不能只比较模型给出的裸摘要。
    assert!(
        ftai_agent::meter::estimate_message(&checkpoint["data"])
            < summary["shadowedTokenCount"].as_u64().unwrap()
    );
    assert_eq!(
        checkpoint["data"]["source"]["compactionId"],
        end["compactionId"]
    );
    assert!(
        checkpoint["data"]["content"]
            .as_array()
            .unwrap()
            .contains(&summary["summary"][0])
    );
}

#[tokio::test]
async fn manual_compaction_retries_a_gateway_timeout() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let id = "session-manual-retry";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 1).await;
    gateway.then(Scripted::GatewayTimeout);
    gateway.then(Scripted::Sse(text_reply("summary-marker", "stop")));
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "success");
    let events = engine.session(id).unwrap().unwrap().events_json();
    assert_retried_checkpoint(&events);
    let done = &find(&events, "command/done")["data"];
    assert_eq!(done["kind"], "success");
    assert_eq!(
        done["sourceEventSeq"],
        find(&events, "compaction/summary")["seq"]
    );
    assert!(done.get("errorCode").is_none() && done.get("status").is_none());
    session_shapes::check(home.path());
}

#[tokio::test]
async fn overflow_compaction_retries_a_gateway_timeout_and_resumes_the_turn() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let id = "session-overflow-retry";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 1).await;
    gateway.then(Scripted::Sse(sse(&[
        json!({ "error": { "code": "context_length_exceeded" } }),
    ])));
    gateway.then(Scripted::GatewayTimeout);
    gateway.then(Scripted::Sse(text_reply("summary-marker", "stop")));
    gateway.then(Scripted::Sse(text_reply("resumed", "stop")));
    let session = engine.session(id).unwrap().unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(
        &engine,
        follow_up(id, "req-2", "continue-marker", Mode::Queue),
    )
    .await
    .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_retried_checkpoint(&events);
    let reply = &find(&events, "assistant/message")["data"];
    assert_eq!(
        reply["turn"],
        find(&events, "compaction/end")["data"]["turn"]
    );
    assert_eq!(reply["message"]["content"][0]["text"], "resumed");
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"]["kind"],
        "completed"
    );
    let requests = gateway.requests.lock().unwrap();
    compaction_replay::assert_resumed(requests.last().unwrap(), "continue-marker");
    session_shapes::check(home.path());
}

fn assert_compaction_failure(events: &[Value], code: &str, status: Option<u16>) {
    let end = compaction_end(events);
    let done = &find(events, "command/done")["data"];
    assert_eq!(done["kind"], "error");
    assert_eq!(done["commandId"], end["sourceCommandId"]);
    for data in [end, done] {
        assert_eq!(data["errorCode"], code);
        assert_eq!(data.get("status"), status.map(Value::from).as_ref());
    }
    let error = end["error"].as_str().unwrap();
    assert!(
        !error.is_empty() && !error.contains("<html>") && !error.contains("gateway-page-marker")
    );
    assert!(!events.iter().any(
        |event| event["type"] == "compaction/summary" || event["surfaceOp"]["op"] == "replace"
    ));
}

#[tokio::test]
async fn compaction_stops_at_the_route_retry_limit_and_reports_the_timeout() {
    for max_retries in [0, 1] {
        let home = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let id = "session-compact-timeout";
        let (_app, engine, gateway) =
            compaction_history(home.path(), workspace.path(), id, max_retries).await;
        for _ in 0..=max_retries {
            gateway.then(Scripted::GatewayTimeout);
        }
        // 多重试一次就会成功，不能把禁用重试或已用尽重试次数的失败变成检查点。
        gateway.then(Scripted::Sse(text_reply("unexpected-summary", "stop")));
        let outcome = compaction::compact_now(&engine, id).await.unwrap();
        assert_eq!(outcome.kind, "error");
        let events = engine.session(id).unwrap().unwrap().events_json();
        assert_compaction_failure(&events, "TIMEOUT", Some(504));
        session_shapes::check(home.path());
    }
}

#[tokio::test]
async fn compaction_stops_on_auth_error_and_reports_the_last_failure() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let id = "session-compact-auth";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 2).await;
    gateway.then(Scripted::GatewayTimeout);
    gateway.then(Scripted::Status(401));
    gateway.then(Scripted::Sse(text_reply("unexpected-summary", "stop")));
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.error_code.as_deref(), Some("AUTH"));
    assert_eq!(outcome.status, Some(401));
    let events = engine.session(id).unwrap().unwrap().events_json();
    assert_compaction_failure(&events, "AUTH", Some(401));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn compaction_does_not_retry_a_truncated_summary() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let id = "session-compact-truncated";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 1).await;
    gateway.then(Scripted::Sse(text_reply("partial", "length")));
    gateway.then(Scripted::Sse(text_reply("unexpected-summary", "stop")));
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "error");
    let events = engine.session(id).unwrap().unwrap().events_json();
    assert_compaction_failure(&events, "COMPACTION_SUMMARY", None);
    session_shapes::check(home.path());
}

/// 回复命中前缀缓存时，用量带 `cacheReadTokens`，`inputTokens` 只算没命中的部分。
#[tokio::test]
async fn reply_usage_records_cache_read_tokens() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "content": "Hi." } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": 400, "completion_tokens": 30, "prompt_tokens_details": { "cached_tokens": 300 } } }),
    ])));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    say(&engine, "session-reply-usage", MODEL, "Hello").await;
    let session = engine.session("session-reply-usage").unwrap().unwrap();
    let events = session.events_json();
    assert_eq!(
        find(&events, "assistant/message")["data"]["usage"],
        json!({ "inputTokens": 100, "outputTokens": 30, "totalTokens": 430, "cacheReadTokens": 300 })
    );
    session_shapes::check(home.path());
}

/// 发送文件：先上传换收据，发送时收据换成附件引用写进 `user/message`，模型看到文件的句柄文本。收据只能用一次，不是这个
/// 会话的被拒、什么都不记。
#[tokio::test]
async fn files_are_sent_with_their_receipts() {
    use ftai_agent::attachments::ATTACHMENTS;
    use ftai_agent::turn::PromptAttachment;
    use ftai_agent::uploads::AttachmentInvalid;

    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let id = "session-files";
    let chunks = || {
        futures::stream::iter([
            Ok::<_, std::io::Error>(b"line one\n".to_vec()),
            Ok(b"line two\n".to_vec()),
        ])
    };
    // 会话要先建好；子 agent 的会话不收上传
    let missing = engine
        .upload_file(id, chunks(), Some("notes.txt"))
        .await
        .unwrap_err();
    assert_eq!(missing.code, "session_not_found");
    let session = engine.create(id, None).await.unwrap();
    let staged = engine
        .upload_file(id, chunks(), Some("notes.txt"))
        .await
        .unwrap();
    assert_eq!(staged.file.name, "notes.txt");
    assert_eq!(staged.file.bytes, 18);

    let with = |request_id: &str, receipt: &str| Prompt {
        request_id: request_id.into(),
        attachments: vec![PromptAttachment::File {
            receipt_id: receipt.into(),
        }],
        ..prompt(id)
    };
    // 不是这个会话的收据：整个被拒，设置也没记
    let error = turn::prompt(&engine, with("req-bad", "receipt-unknown"))
        .await
        .unwrap_err();
    let invalid = error.downcast::<AttachmentInvalid>().unwrap();
    assert_eq!(invalid.reason, "FILE_NOT_STAGED");
    let remote = ftai_remote::RemoteError::from(invalid);
    assert_eq!(remote.code, "session/attachment-invalid");
    assert_eq!(remote.details, Some(json!({ "reason": "FILE_NOT_STAGED" })));
    assert!(session.events_json().is_empty());

    gateway.then(Scripted::Sse(text_reply("看过了", "stop")));
    let mut follow = session.follow(-1);
    turn::prompt(&engine, with("req-1", &staged.receipt_id))
        .await
        .unwrap();
    follow_until_idle(&mut follow).await;
    let events = session.events_json();
    let message = events
        .iter()
        .find(|event| {
            event["type"] == "user/message" && event["data"]["source"]["rpcId"] == "req-1"
        })
        .unwrap();
    // 文件块的写法与键序同 0.12
    let attachment = format!(
        r#"{{"type":"file","attachment":{{"attachmentId":"{}","name":"notes.txt","bytes":18}}}}"#,
        staged.file.attachment_id
    );
    assert_eq!(
        message["data"]["content"].to_string(),
        format!(r#"[{{"type":"text","text":"Say hi with bash"}},{attachment}]"#)
    );
    let store = app.context().get(ATTACHMENTS).unwrap();
    let path = store.file_host_path(&staged.file).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"line one\nline two\n");
    let request = gateway.requests.lock().unwrap().last().unwrap().to_string();
    assert!(request.contains(&*path.to_string_lossy()), "{request}");

    // 收据随这次发送作废
    let error = turn::prompt(&engine, with("req-2", &staged.receipt_id))
        .await
        .unwrap_err();
    assert_eq!(
        error.downcast::<AttachmentInvalid>().unwrap().reason,
        "FILE_NOT_STAGED"
    );
    session_shapes::check(home.path());
}

/// 发送图片：准入后 `user/message` 里是存下的引用，请求里是图片本身；不规范的 base64 整个被拒，什么都不记。
#[tokio::test]
async fn images_are_admitted_when_sent() {
    use base64::Engine as _;
    use ftai_agent::turn::PromptAttachment;
    use ftai_agent::uploads::AttachmentInvalid;

    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let id = "session-images";
    let session = engine.create(id, None).await.unwrap();
    let mut png = Vec::new();
    image::RgbImage::from_fn(6, 4, |x, y| image::Rgb([x as u8 * 40, y as u8 * 60, 9]))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
    let with = |request_id: &str, data: &str| Prompt {
        request_id: request_id.into(),
        attachments: vec![PromptAttachment::Image {
            media_type: "image/png".into(),
            data: data.into(),
            name: Some("shot.png".into()),
        }],
        ..prompt(id)
    };
    let reason = |error: anyhow::Error| error.downcast::<AttachmentInvalid>().unwrap().reason;

    let error = turn::prompt(&engine, with("req-bad", "not base64"))
        .await
        .unwrap_err();
    assert_eq!(reason(error), "INVALID_IMAGE_BASE64");
    assert!(session.events_json().is_empty());

    gateway.then(Scripted::Sse(text_reply("看到了", "stop")));
    let mut follow = session.follow(-1);
    turn::prompt(&engine, with("req-1", &encoded))
        .await
        .unwrap();
    follow_until_idle(&mut follow).await;
    let events = session.events_json();
    let message = events
        .iter()
        .find(|event| {
            event["type"] == "user/message" && event["data"]["source"]["rpcId"] == "req-1"
        })
        .unwrap();
    // 干净的小图原样存，引用的键序同 0.12
    let digest: String = <sha2::Sha256 as sha2::Digest>::digest(&png)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(
        message["data"]["content"][1].to_string(),
        format!(
            r#"{{"type":"image","attachment":{{"attachmentId":"sha256:{digest}","mediaType":"image/png","width":6,"height":4,"bytes":{},"name":"shot.png"}}}}"#,
            png.len()
        )
    );
    let request = gateway.requests.lock().unwrap().last().unwrap().to_string();
    assert!(
        request.contains(&format!("data:image/png;base64,{encoded}")),
        "{request}"
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn sessions_with_only_a_preset_are_pinned_from_it_not_widened() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // Rust 早先写的「请求批准」会话：日志里只有预设，没有两个开关（0.12 打开时会按部署默认补成可写工作区）
    let header = ftai_session::Header::new(
        "session-old-preset",
        ftai_session::now_millis(),
        Some(workspace.path().to_str().unwrap()),
    );
    let mut writer = SessionStore::new(home.path())
        .create_writer(header)
        .unwrap();
    writer
        .append(vec![ftai_session::Event::new(
            "permission/preset",
            json!({ "preset": "read-only" }),
        )])
        .unwrap();
    drop(writer);
    let permission_events = |events: &[Value]| -> Vec<(String, Value)> {
        events
            .iter()
            .filter(|event| {
                ["permission/preset", "sandbox/mode", "approval/policy"]
                    .contains(&event["type"].as_str().unwrap())
            })
            .map(|event| {
                (
                    event["type"].as_str().unwrap().to_owned(),
                    event["data"].clone(),
                )
            })
            .collect()
    };
    // 发送时按记下的预设补上两个开关，预设没变不再记
    let events = text_turn(&engine, "session-old-preset", MODEL).await;
    assert_eq!(
        permission_events(&events),
        [
            ("sandbox/mode".to_owned(), json!({ "mode": "read-only" })),
            ("approval/policy".to_owned(), json!({ "policy": "ask" })),
        ]
    );
    // 再发一次什么都不补
    let events = text_turn(&engine, "session-old-preset", MODEL).await;
    assert!(permission_events(&events).is_empty());
    session_shapes::check(home.path());
}

/// 工具体内向用户要一次批准的工具（同 browser 要进还没允许的站点）：结论原样写进结果。参数可以给 `reason`（不给时用默认的
/// 原因，给 null 时不带原因）与 `bare`（不带调用 id）。
struct AskingTool {
    engine: std::sync::Weak<Engine>,
}

impl ToolExecutor for AskingTool {
    fn execute(
        &self,
        exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let engine = self.engine.clone();
        async move {
            let engine = engine.upgrade().unwrap();
            let args: Value = serde_json::from_str(&exec.arguments).unwrap_or_default();
            let reason = match args.get("reason") {
                None => Some("open example.com".to_owned()),
                Some(reason) => reason.as_str().map(str::to_owned),
            };
            let call_id = (args["bare"] != true).then(|| exec.call_id.clone());
            let explicit_user_consent = args["explicit"] == true;
            let asked = engine
                .request_approval(ApprovalRequest {
                    session_id: exec.agent.id.clone(),
                    tool_name: exec.name.clone(),
                    call_id,
                    reason,
                    explicit_user_consent,
                    ..Default::default()
                })
                .await;
            match asked {
                Ok(decision) => ToolResult::ok(serde_json::to_string(&decision.outcome).unwrap()),
                Err(error) => ToolResult::error(&error.to_string()),
            }
        }
        .boxed()
    }
}

/// 要审批才执行的工具（执行时只回 done）。
struct RiskyTool;

impl ToolExecutor for RiskyTool {
    fn execute(
        &self,
        _exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        async { ToolResult::ok("done") }.boxed()
    }
}

fn register_tool(
    app: &App,
    engine: &Arc<Engine>,
    name: &str,
    executor: Arc<dyn ToolExecutor>,
    needs_approval: bool,
) {
    let tool = Tool {
        schema: ToolSchema {
            name: name.into(),
            description: format!("The {name} tool."),
            parameters: json!({ "type": "object", "properties": {} }),
        },
        executor,
        needs_approval,
    };
    engine
        .registry()
        .register(&app.context().child(name), None, tool)
        .unwrap();
}

/// 按某个预设跑一轮只回正文的对话（模型的回复由调用方先排好）。
async fn preset_turn(engine: &Arc<Engine>, session_id: &str, preset: &str) -> Vec<Value> {
    let session = engine.create(session_id, None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    let mut prompt = prompt(session_id);
    prompt.request_id = format!("req-{}", session.events_json().len());
    prompt.setup.as_mut().unwrap().permission_preset = preset.into();
    turn::prompt(engine, prompt).await.unwrap();
    events_of(&follow_until_idle(&mut follow).await)
}

/// 测试用的审查者：按工具名给结论，记下送审的内容。
struct Reviewer(Mutex<Vec<Review>>);

impl ApprovalReviewer for Reviewer {
    fn review(&self, exec: ToolExecution, review: Review) -> BoxFuture<'static, ReviewDecision> {
        self.0.lock().unwrap().push(review);
        let decision = match exec.name.as_str() {
            "risky" | "write" | "save_doc" => ReviewDecision::Allow,
            _ => ReviewDecision::Deny {
                reason: "too risky".into(),
                info: Some(ToolErrorInfo::new("guardian", "GUARDIAN_DENIED")),
            },
        };
        async move { decision }.boxed()
    }
}

#[tokio::test]
async fn guardian_sessions_are_reviewed_never_prompted() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    register_tool(&app, &engine, "risky", Arc::new(RiskyTool), true);
    register_tool(&app, &engine, "danger", Arc::new(RiskyTool), true);
    let mut interactions = engine.interactions().watch();
    // 没有审查者：拒绝、回给模型，不弹卡、不记 asked/decided
    gateway.then(Scripted::Sse(tool_calls(&[("c1", "risky", "{}")])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-guardian-none", "guardian").await;
    let results = tool_results(&events);
    assert_eq!(
        results[0].0,
        format!("Error: {}", ftai_agent::approval::REVIEWER_UNAVAILABLE)
    );
    assert_eq!(
        results[0].1,
        json!({ "name": "guardian", "code": "GUARDIAN_UNAVAILABLE" })
    );
    assert!(events.iter().all(|event| event["type"] != "approval/asked"));
    // 有审查者：它的结论就是最终结果
    let reviewer = Arc::new(Reviewer(Mutex::default()));
    engine
        .set_reviewer(&app.context().child("guardian"), reviewer.clone())
        .unwrap();
    assert!(
        engine
            .set_reviewer(&app.context().child("second"), reviewer.clone())
            .is_err()
    );
    gateway.then(Scripted::Sse(tool_calls(&[
        ("c1", "risky", "{}"),
        ("c2", "danger", "{}"),
    ])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-guardian-review", "guardian").await;
    let results = tool_results(&events);
    assert_eq!(results[0], ("done".to_owned(), Value::Null));
    assert_eq!(
        results[1],
        (
            "Error: too risky".to_owned(),
            json!({ "name": "guardian", "code": "GUARDIAN_DENIED" })
        )
    );
    assert_eq!(reviewer.0.lock().unwrap().len(), 2);
    assert!(events.iter().all(|event| event["type"] != "approval/asked"));
    assert!(interactions.try_recv().is_err(), "no card was shown");
    session_shapes::check(home.path());
}

#[tokio::test]
async fn explicit_user_consent_prompts_in_guardian_but_still_rejects_under_never_policy() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    register_tool(
        &app,
        &engine,
        "visit",
        Arc::new(AskingTool {
            engine: Arc::downgrade(&engine),
        }),
        false,
    );
    let mut interactions = engine.interactions().watch();
    let answerer = engine.clone();

    // 替我审批预设下，explicit_user_consent 依然向用户弹卡并带出 explicit_user_consent 标记。
    gateway.then(Scripted::Sse(tool_calls(&[(
        "c1",
        "visit",
        r#"{"explicit":true}"#,
    )])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let responder = tokio::spawn(async move {
        let Some(InteractionItem::Approval {
            id,
            explicit_user_consent,
            ..
        }) = interactions.recv().await
        else {
            panic!("expected explicit user consent approval card");
        };
        assert!(explicit_user_consent);
        assert!(answerer.interactions().respond(&id, Outcome::AllowedOnce));
        interactions
    });
    let events = preset_turn(&engine, "session-explicit-guardian", "guardian").await;
    let mut interactions = responder.await.unwrap();
    assert_eq!(tool_results(&events)[0].0, "\"allowed-once\"");

    // 「完全访问（danger-full-access）」预设虽然默认策略为 never，但普通用户会话中的 explicit_user_consent 仍须弹卡确认。
    gateway.then(Scripted::Sse(tool_calls(&[(
        "c1b",
        "visit",
        r#"{"explicit":true}"#,
    )])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let answerer_full = engine.clone();
    let responder_full = tokio::spawn(async move {
        loop {
            match interactions.recv().await {
                Some(InteractionItem::Resolved { .. }) => continue,
                Some(InteractionItem::Approval {
                    id,
                    explicit_user_consent,
                    ..
                }) => {
                    assert!(explicit_user_consent);
                    assert!(
                        answerer_full
                            .interactions()
                            .respond(&id, Outcome::AllowedOnce)
                    );
                    return interactions;
                }
                other => panic!("expected explicit approval in danger-full-access, got {other:?}"),
            }
        }
    });
    let events = preset_turn(&engine, "session-explicit-full", "danger-full-access").await;
    let mut interactions = responder_full.await.unwrap();
    assert_eq!(tool_results(&events)[0].0, "\"allowed-once\"");

    // ApprovalPolicy::Never（如委派子 agent）仍直接拒绝，不弹用户卡。
    let header = ftai_session::Header::new(
        "session-explicit-never",
        ftai_session::now_millis(),
        Some(workspace.path().to_str().unwrap()),
    );
    let mut writer = SessionStore::new(home.path())
        .create_writer(header)
        .unwrap();
    writer
        .append(vec![
            ftai_session::Event::new("permission/preset", json!({ "preset": "guardian" })),
            ftai_session::Event::new("approval/policy", json!({ "policy": "never" })),
        ])
        .unwrap();
    drop(writer);
    gateway.then(Scripted::Sse(tool_calls(&[(
        "c2",
        "visit",
        r#"{"explicit":true}"#,
    )])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let session = engine.create("session-explicit-never", None).await.unwrap();
    engine.select_model(&session, "ftai", MODEL, None).unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    let mut never_prompt = prompt("session-explicit-never");
    never_prompt.setup = None;
    turn::prompt(&engine, never_prompt).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(tool_results(&events)[0].0, "\"rejected\"");
    // 消费上一轮的 Resolved 后不应再有新卡片。
    while let Ok(item) = interactions.try_recv() {
        assert!(matches!(item, InteractionItem::Resolved { .. }));
    }
    session_shapes::check(home.path());
}

#[tokio::test]
async fn a_hook_stop_cancels_a_pending_approval_and_closes_the_pair() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    register_tool(
        &app,
        &engine,
        "visit",
        Arc::new(AskingTool {
            engine: Arc::downgrade(&engine),
        }),
        false,
    );
    gateway.then(Scripted::Sse(tool_calls(&[("c1", "visit", "{}")])));
    let mut interactions = engine.interactions().watch();
    let session = engine.create("session-hook", None).await.unwrap();
    let mut follow = session.follow(-1);
    let mut first = prompt("session-hook");
    first.texts = vec!["Visit".into()];
    turn::prompt(&engine, first).await.unwrap();
    // 卡片出来后插件停下这一轮（同 Guardian 的熔断）
    let Some(InteractionItem::Approval { id, .. }) = interactions.recv().await else {
        panic!("expected an approval card")
    };
    turn::cancel_for_hook(&engine, "session-hook", "test/limit").unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    let Some(InteractionItem::Resolved { id: withdrawn }) = interactions.recv().await else {
        panic!("expected the card to be withdrawn")
    };
    assert_eq!(withdrawn, id);
    assert_eq!(
        find(&events, "approval/decided")["data"]["outcome"],
        "cancelled"
    );
    // 审计的一对在这次调用的结果之前、这一轮之内
    let position = |kind: &str| {
        events
            .iter()
            .position(|event| event["type"] == kind)
            .unwrap()
    };
    assert!(position("approval/decided") < position("tool/result"));
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "hook", "reason": "test/limit" } })
    );
    session_shapes::check(home.path());
}

/// 插件后端的工具：执行中拿这次调用的 token 经 `fs.writeBytes` 依次写四次（替换、只许新建、按过期版本替换、新建），
/// 结果是每次的操作或错误码；记下它看到的调用。
struct SaveTool {
    fs: Arc<dyn ftai_ext::FsApi>,
    seen: Arc<Mutex<Vec<ToolExecution>>>,
}

fn plugin_caller() -> ftai_ext::Caller {
    ftai_ext::Caller {
        plugin: Some("documents".into()),
        first_party: true,
        app: None,
        capabilities: ftai_ext::Capabilities::ALL,
    }
}

fn base64(data: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(data)
}

fn api_code(error: anyhow::Error) -> String {
    error
        .downcast_ref::<ftai_ext::ApiError>()
        .unwrap()
        .code
        .to_string()
}

impl ToolExecutor for SaveTool {
    fn execute(
        &self,
        exec: ToolExecution,
        cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let (fs, seen) = (self.fs.clone(), self.seen.clone());
        async move {
            seen.lock().unwrap().push(exec.clone());
            let caller = plugin_caller();
            let cwd = Some(cwd.to_string_lossy().into_owned());
            let mut outcomes = Vec::new();
            for (path, expected) in [
                ("doc.bin", None),
                ("doc.bin", Some(ftai_ext::FsWriteIntent::CreateIfAbsent)),
                (
                    "doc.bin",
                    Some(ftai_ext::FsWriteIntent::ReplaceIfVersion {
                        version: "nope".into(),
                    }),
                ),
                ("fresh/out.bin", None),
            ] {
                let target = fs
                    .resolve(&caller, path.into(), cwd.clone())
                    .await
                    .unwrap()
                    .target;
                let written = fs
                    .write_bytes(
                        &caller,
                        target,
                        base64(b"\x00new"),
                        Some(exec.token.clone()),
                        expected,
                    )
                    .await;
                outcomes.push(match written {
                    Ok(written) => format!("{:?}", written.operation),
                    Err(error) => api_code(error),
                });
            }
            ToolResult::ok(outcomes.join(" "))
        }
        .boxed()
    }
}

#[tokio::test]
async fn plugins_write_bytes_through_the_running_call() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let doc = workspace.path().join("doc.bin");
    std::fs::write(&doc, b"\x00old").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&doc, std::os::unix::fs::PermissionsExt::from_mode(0o640)).unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let fs = app.context().get(ftai_ext::FS_API).unwrap();
    // 同本轮改动记录：prepend，记下这次调用与写之前的内容，再交给后面的决定者
    let intents: Arc<Mutex<Vec<(Option<String>, Vec<u8>)>>> = Arc::default();
    let seen_intents = intents.clone();
    let doc_path = doc.clone();
    app.context()
        .child("recorder")
        .on_waterfall_prepend::<ftai_ext::FsWriteIntentPoint, _, _>(move |intent, next| {
            let (seen, path) = (seen_intents.clone(), doc_path.clone());
            async move {
                let before = std::fs::read(&path).unwrap_or_default();
                let call = intent.execution.as_ref().map(|exec| exec.call_id.clone());
                seen.lock().unwrap().push((call, before));
                next.run(intent).await
            }
        });
    let calls = Arc::new(Mutex::new(Vec::new()));
    let tool = Tool {
        schema: ToolSchema {
            name: "save_doc".into(),
            description: "Save the document.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
        },
        executor: Arc::new(SaveTool {
            fs: fs.clone(),
            seen: calls.clone(),
        }),
        needs_approval: false,
    };
    engine
        .registry()
        .register(&app.context().child("save"), None, tool)
        .unwrap();

    gateway.then(Scripted::Sse(tool_calls(&[(
        "call_save",
        "save_doc",
        "{}",
    )])));
    gateway.then(Scripted::Sse(text_reply("Saved.", "stop")));
    let events = preset_turn(&engine, "session-save", "workspace-write").await;
    // 没被 read 读过的已有文件也能替换：瀑布的结论（只许新建）不用；条件照调用方给的
    let result = &find(&events, "tool/result")["data"]["message"];
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(
        result["content"][0]["text"],
        "Update FS_NOT_OBSERVED FS_STALE_VERSION Create"
    );
    assert_eq!(std::fs::read(&doc).unwrap(), b"\x00new");
    assert_eq!(
        std::fs::read(workspace.path().join("fresh/out.bin")).unwrap(),
        b"\x00new"
    );
    #[cfg(unix)]
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&doc).unwrap().permissions())
            & 0o777,
        0o640
    );
    // 监听者在写之前看到这次调用与原文件
    assert_eq!(
        intents.lock().unwrap()[0],
        (Some("call_save".to_owned()), b"\x00old".to_vec())
    );
    // 调用带着这一步用的模型
    let exec = calls.lock().unwrap()[0].clone();
    assert_eq!(
        exec.model,
        Some(ftai_ext::ModelRef {
            provider: "ftai".into(),
            model: MODEL.into(),
        })
    );

    // 只读的会话里一次也写不成
    std::fs::write(&doc, b"\x00old").unwrap();
    gateway.then(Scripted::Sse(tool_calls(&[(
        "call_save",
        "save_doc",
        "{}",
    )])));
    gateway.then(Scripted::Sse(text_reply("Denied.", "stop")));
    let events = preset_turn(&engine, "session-save-read-only", "read-only").await;
    assert_eq!(
        find(&events, "tool/result")["data"]["message"]["content"][0]["text"],
        "FS_SANDBOX_DENIED FS_SANDBOX_DENIED FS_SANDBOX_DENIED FS_SANDBOX_DENIED"
    );
    assert_eq!(std::fs::read(&doc).unwrap(), b"\x00old");

    // 调用结束后同一个 token 写不了；不带 token 的写入是插件自己的，按部署默认的模式（工作区可写，可写根是默认目录）
    let caller = plugin_caller();
    let target = fs
        .resolve(&caller, doc.to_string_lossy().into_owned(), None)
        .await
        .unwrap()
        .target;
    let stale = fs
        .write_bytes(
            &caller,
            target.clone(),
            base64(b"late"),
            Some(exec.token),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(api_code(stale), "invalid_params");
    assert_eq!(std::fs::read(&doc).unwrap(), b"\x00old");
    fs.write_bytes(&caller, target.clone(), base64(b"own!"), None, None)
        .await
        .unwrap();
    assert_eq!(std::fs::read(&doc).unwrap(), b"own!");
    let info = fs.stat(&caller, target.clone()).await.unwrap().unwrap();
    assert_eq!(info.size, 4);
    assert_eq!(
        fs.read_bytes(&caller, target.clone(), 4).await.unwrap(),
        base64(b"own!")
    );
    let too_large = fs.read_bytes(&caller, target, 3).await.unwrap_err();
    assert_eq!(api_code(too_large), "FS_TOO_LARGE");
}

/// 声明了可以申请提权的插件工具的替身，同插件宿主的执行者：先由宿主为这次调用定下模式（`sandbox::escalate`，失败时不执行），
/// 再拿 token 经 `fs.writeBytes` 写参数里的 `path`；结果是写入的操作，或错误码加说明。
struct EscalatingSave {
    engine: std::sync::Weak<Engine>,
    fs: Arc<dyn ftai_ext::FsApi>,
}

impl ToolExecutor for EscalatingSave {
    fn execute(
        &self,
        exec: ToolExecution,
        cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let (engine, fs) = (self.engine.clone(), self.fs.clone());
        async move {
            let engine = engine.upgrade().unwrap();
            if let Err(message) = ftai_agent::sandbox::escalate(&engine, &exec).await {
                return ToolResult::error(&message);
            }
            let args: Value = serde_json::from_str(&exec.arguments).unwrap();
            let caller = plugin_caller();
            let cwd = Some(cwd.to_string_lossy().into_owned());
            let path = args["path"].as_str().unwrap().to_owned();
            let target = fs.resolve(&caller, path, cwd).await.unwrap().target;
            let token = Some(exec.token.clone());
            match fs
                .write_bytes(&caller, target, base64(b"\x00doc"), token, None)
                .await
            {
                Ok(written) => ToolResult::ok(format!("{:?}", written.operation)),
                Err(error) => {
                    let error = error.downcast_ref::<ftai_ext::ApiError>().unwrap();
                    ToolResult::ok(format!("{}: {}", error.code, error.message))
                }
            }
        }
        .boxed()
    }
}

fn register_escalating_save(app: &App, engine: &Arc<Engine>) {
    let fs = app.context().get(ftai_ext::FS_API).unwrap();
    register_tool(
        app,
        engine,
        "save_doc",
        Arc::new(EscalatingSave {
            engine: Arc::downgrade(engine),
            fs,
        }),
        false,
    );
}

#[tokio::test]
async fn plugin_tools_escalate_through_the_reviewer() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    register_escalating_save(&app, &engine);
    let reviewer = Arc::new(Reviewer(Mutex::default()));
    engine
        .set_reviewer(&app.context().child("guardian"), reviewer.clone())
        .unwrap();
    let mut interactions = engine.interactions().watch();
    // 「替我审批」：申请完全访问的送审一次，放行后宿主为它定模式时直接批准；没申请的按常设模式写、不送审
    gateway.then(Scripted::Sse(tool_calls(&[
        (
            "c1",
            "save_doc",
            r#"{"path":"a.bin","sandbox_permissions":"danger-full-access","justification":"save outside"}"#,
        ),
        ("c2", "save_doc", r#"{"path":"b.bin"}"#),
    ])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-plugin-guardian", "guardian").await;
    let results: Vec<String> = tool_results(&events)
        .into_iter()
        .map(|(text, _)| text)
        .collect();
    assert_eq!(results, ["Create", "Create"]);
    assert_eq!(
        *reviewer.0.lock().unwrap(),
        [Review {
            mode: ftai_agent::permissions::SandboxMode::WorkspaceWrite,
            escalation: Some(ftai_agent::sandbox::Escalation {
                mode: ftai_agent::permissions::SandboxMode::DangerFullAccess,
                justification: "save outside".into(),
            }),
            reason: None,
        }]
    );
    // 宿主为这次调用的申请照记审计的一对，结论是放行
    let decided: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "approval/decided")
        .map(|event| &event["data"]["outcome"])
        .collect();
    assert_eq!(decided, [&json!("allowed-once")]);
    assert!(interactions.try_recv().is_err(), "no card was shown");
    session_shapes::check(home.path());
}

/// 收下 `agent/assistant-stream` 的帧。
fn collect_frames(app: &App) -> Arc<Mutex<Vec<StreamFrame>>> {
    let frames = Arc::new(Mutex::new(Vec::new()));
    let sink = frames.clone();
    app.context()
        .child("frames")
        .on::<AssistantStreamPoint, _, _>(move |stream: AssistantStream| {
            sink.lock().unwrap().push(stream.frame);
            async {}
        });
    frames
}

/// 收下 `agent/error`。
fn collect_errors(app: &App) -> Arc<Mutex<Vec<AgentFailure>>> {
    let errors = Arc::new(Mutex::new(Vec::new()));
    let sink = errors.clone();
    app.context()
        .child("errors")
        .on::<AgentErrorPoint, _, _>(move |failure: AgentFailure| {
            sink.lock().unwrap().push(failure);
            async {}
        });
    errors
}

/// 帧按调用分开：核对每次调用的 attempt id 与 revision 一致、chunk 的序号从 0 连续、end 的序号是 chunk 数，
/// 返回每次调用的 (revision, chunk 帧里的 chunk, 结局)。
fn attempts_of(frames: &[StreamFrame]) -> Vec<(u64, Vec<Value>, StreamOutcome)> {
    let mut attempts = Vec::new();
    let mut current: Option<(String, u64, Vec<Value>)> = None;
    for frame in frames {
        match frame {
            StreamFrame::Start {
                attempt_id,
                revision,
                ..
            } => {
                assert!(current.is_none(), "start before the previous end");
                current = Some((attempt_id.clone(), *revision, Vec::new()));
            }
            StreamFrame::Chunk {
                attempt_id,
                revision,
                index,
                time,
                chunk,
                ..
            } => {
                let (id, expected, chunks) = current.as_mut().expect("chunk before start");
                assert_eq!(attempt_id, id);
                assert_eq!(revision, expected);
                assert_eq!(*index, chunks.len() as u64);
                assert!(*time > 0);
                chunks.push(chunk.clone());
            }
            StreamFrame::End {
                attempt_id,
                revision,
                index,
                outcome,
            } => {
                let (id, expected, chunks) = current.take().expect("end before start");
                assert_eq!(*attempt_id, id);
                assert_eq!(*revision, expected);
                assert_eq!(*index, chunks.len() as u64);
                attempts.push((expected, chunks, outcome.clone()));
            }
        }
    }
    assert!(current.is_none(), "an attempt without its end");
    attempts
}

fn chunk_types(chunks: &[Value]) -> Vec<&str> {
    chunks
        .iter()
        .map(|chunk| chunk["type"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn cancelling_an_attempt_ends_its_frames_after_the_event() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let half = json!({ "choices": [{ "delta": { "content": "Half" } }] });
    gateway.then(Scripted::Stall(format!("data: {half}\n\n")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let frames = collect_frames(&app);
    let session = engine.create("session-frames-stop", None).await.unwrap();
    let mut follow = session.follow(-1);
    let mut first = prompt("session-frames-stop");
    first.texts = vec!["Answer briefly".into()];
    turn::prompt(&engine, first).await.unwrap();
    let mut items = follow_until(
        &mut follow,
        |item| matches!(item, FollowItem::Chunk { chunk, .. } if chunk["type"] == "text-delta"),
    )
    .await;
    turn::cancel(&engine, "session-frames-stop").unwrap();
    items.extend(
        follow_until(&mut follow, |item| {
            matches!(item, FollowItem::Status { running: false })
        })
        .await,
    );
    let events = events_of(&items);
    let attempts = attempts_of(&frames.lock().unwrap());
    assert_eq!(attempts.len(), 1);
    // 取消时不再有 chunk（块的结束、usage、finish 都没有），end 指向中断的回复
    let (_, chunks, outcome) = &attempts[0];
    assert_eq!(chunk_types(chunks), ["block-start", "text-delta"]);
    assert_eq!(
        *outcome,
        StreamOutcome::Committed {
            event_type: "assistant/message".into(),
            seq: find(&events, "assistant/message")["seq"].as_u64().unwrap(),
        }
    );
    session_shapes::check(home.path());
}

/// 取消请求的查询：驱动在跑、没取消时为假；点停止之后、驱动退出之前为真；驱动退出后为假。
#[tokio::test(flavor = "current_thread")]
async fn cancel_requested_lasts_from_stop_until_the_driver_exits() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let (reached, _holding) = hold_pre_step(&app, 1);
    let id = "session-cancel-requested";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(session.last_seq());
    turn::prompt(&engine, prompt(id)).await.unwrap();
    // 超时只防挂死：等不到第一步的准备即失败
    tokio::time::timeout(Duration::from_secs(10), reached.notified())
        .await
        .expect("the first pre-step was not reached");
    assert!(session.running());
    assert!(!session.cancel_requested());
    turn::cancel(&engine, id).unwrap();
    // 单线程的测试运行时里，到下一个 await 之前驱动不会被调度：它还没退出
    assert!(session.running());
    assert!(session.cancel_requested());
    follow_until_idle(&mut follow).await;
    assert!(!session.running());
    assert!(!session.cancel_requested());
    session_shapes::check(home.path());
}

/// 测试替它登记消息投影的第三方插件记录类型。
const HELD_RECORD: &str = "plugin:test/held";

/// 一步发请求前，插件的消息投影迟迟给不出结论时停止：这次请求不发，这一步记一条 `assistant/attempt`，这一轮以用户停止
/// 收尾、写下 `turn/end`，会话回到空闲。
#[tokio::test]
async fn stop_while_the_message_projection_is_pending_ends_the_turn_unsent() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 插件的消息投影：一被要结论就通知测试，之后一直不答复
    let reached = Arc::new(tokio::sync::Notify::new());
    let notify = reached.clone();
    let project: ftai_ext::Callback = Arc::new(move |_: Value| {
        let notify = notify.clone();
        async move {
            notify.notify_one();
            futures::future::pending::<anyhow::Result<Value>>().await
        }
        .boxed()
    });
    engine
        .message_projections()
        .register(&app.context().child("projection"), HELD_RECORD, project)
        .unwrap();
    // 这种记录到第一步的 `agent/pre-step` 里才记下：每步前的压缩先投影过、那时还没有它，所以投影第一次被要结论
    // 落在发请求前的那一段里
    let listener = app.context().child("listener");
    let shared = engine.clone();
    listener.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
        let engine = shared.clone();
        async move {
            if input.step == 1 {
                engine
                    .append_plugin_record(&input.agent.id, HELD_RECORD, json!({}))
                    .unwrap();
            }
            next.run(input).await
        }
    });
    let id = "session-stop-projection";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt(id)).await.unwrap();
    // 超时只防挂死：等不到投影被要结论即失败
    tokio::time::timeout(Duration::from_secs(10), reached.notified())
        .await
        .expect("the message projection was not asked");
    turn::cancel(&engine, id).unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "user" } })
    );
    // 这一步记的是 assistant/attempt、没有回复，模型网关没收到请求
    assert_eq!(
        find(&events, "assistant/attempt")["data"]["step"],
        find(&events, "step/start")["data"]["step"]
    );
    assert!(
        !events
            .iter()
            .any(|event| event["type"] == "assistant/message")
    );
    assert!(gateway.requests.lock().unwrap().is_empty());
    assert!(!session.running());
    session_shapes::check(home.path());
}

#[tokio::test]
async fn a_failed_turn_reports_agent_error_before_turn_end() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("Fine.", "stop")));
    gateway.then(Scripted::Status(400));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let errors = collect_errors(&app);
    let ordered = Arc::new(Mutex::new(Vec::new()));
    let (sink, watching) = (ordered.clone(), engine.clone());
    app.context()
        .child("order")
        .on::<AgentErrorPoint, _, _>(move |failure: AgentFailure| {
            let events = watching
                .session(&failure.agent.id)
                .unwrap()
                .unwrap()
                .events_json();
            sink.lock()
                .unwrap()
                .push(events.last().unwrap()["type"].clone());
            async {}
        });
    let id = "session-agent-error";
    // 正常结束的一轮不发
    text_turn(&engine, id, MODEL).await;
    assert!(errors.lock().unwrap().is_empty());
    let events = text_turn(&engine, id, MODEL).await;
    assert_eq!(events.last().unwrap()["data"]["reason"]["kind"], "error");
    let errors = errors.lock().unwrap();
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0].agent.id, id);
    assert_eq!((errors[0].turn, errors[0].step), (2, 1));
    assert_eq!(
        errors[0].error,
        AgentErrorInfo {
            message: "upstream failed".into(),
            code: "INVALID_REQUEST".into(),
        }
    );
    assert_eq!(*ordered.lock().unwrap(), ["step/end"]);
    session_shapes::check(home.path());
}

/// 直接调用模型走 Responses 协议：`temperature` 发给服务端；没有 `stop` 字段，在流里截断。工具调用与结果的消息照样进请求。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn responses_streams_truncate_at_stop_sequences() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiResponses,
    )
    .await;
    let request = serde_json::from_value(json!({
        "provider": "ftai",
        "model": MODEL,
        "temperature": 0.5,
        "stop": ["printed"],
        "messages": [
            { "role": "user", "content": [{ "type": "text", "text": "Run it." }] },
            { "role": "assistant", "content": [{ "type": "tool-call", "id": "call_1", "name": "bash", "arguments": "{}" }] },
            { "role": "tool", "toolCallId": "call_1", "content": [{ "type": "text", "text": "hi" }] },
        ],
    }))
    .unwrap();
    let chunks: Vec<Value> = engine.generator().stream(request).collect().await;
    let deltas: String = chunks
        .iter()
        .filter(|chunk| chunk["type"] == "text-delta")
        .map(|chunk| chunk["text"].as_str().unwrap())
        .collect();
    assert_eq!(deltas, "It ");
    let ended = chunks
        .iter()
        .find(|chunk| chunk["type"] == "block-end")
        .unwrap();
    assert_eq!(ended["block"], json!({ "type": "text", "text": "It " }));
    assert_eq!(chunks.last().unwrap()["reason"]["kind"], "stop");

    let sent = gateway.requests.lock().unwrap().last().cloned().unwrap();
    assert_eq!(sent["temperature"], 0.5);
    assert!(sent.get("stop").is_none(), "{sent}");
    let input = sent["input"].as_array().unwrap();
    assert_eq!(
        input.last().unwrap(),
        &json!({ "type": "function_call_output", "call_id": "call_1", "output": "hi" })
    );
}

#[tokio::test]
async fn malformed_tool_arguments_fail_before_dispatch_and_replay_explicitly() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let truncated = r#"{"todos":[{"content":"check""#;
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_bad", "function": { "name": "todo_write", "arguments": truncated } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ])));
    gateway.then(Scripted::Sse(text_reply("Recovered.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;

    let events = text_turn(&engine, "session-malformed-tool-args", MODEL).await;
    let tool_result = find(&events, "tool/result");
    assert_eq!(tool_result["data"]["message"]["isError"], true);
    assert_eq!(
        tool_result["data"]["error"],
        json!({ "name": "ToolArgsError", "code": "INVALID_ARGS" })
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"]["kind"],
        "completed"
    );

    // 第二步重放历史时，损坏的参数被包装成合法 JSON 对象而非静默改写为 `{}`
    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let assistant_msg = requests[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "assistant")
        .unwrap();
    let replayed_args: Value = serde_json::from_str(
        assistant_msg["tool_calls"][0]["function"]["arguments"]
            .as_str()
            .unwrap(),
    )
    .expect("replayed arguments must be valid JSON");
    assert_eq!(replayed_args, json!({ "_malformed_json": truncated }));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn reasoning_only_stop_is_retried_as_empty_response() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "reasoning_content": "Thinking...<|close|>" } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ])));
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;

    let events = text_turn(&engine, "session-reasoning-only-retry", MODEL).await;
    let retry = find(&events, "llm/retry");
    assert_eq!(retry["data"]["failure"]["code"], "EMPTY_RESPONSE");
    let assistant_messages: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "assistant/message")
        .collect();
    assert_eq!(assistant_messages.len(), 1);
    assert_eq!(
        assistant_messages[0]["data"]["message"]["content"][0]["text"],
        "Done."
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"]["kind"],
        "completed"
    );
    session_shapes::check(home.path());
}

/// HTTP 和流内失败须经同一条受限派发路径到达原注册者及历史错误卡，不允许流式拦截器代答。
#[tokio::test]
async fn subscription_notifies_original_source_of_http_and_stream_errors() {
    struct Source(GatewayRoute, std::sync::Mutex<Vec<LlmError>>);
    impl CredentialSource for Source {
        fn credentials(
            &self,
            provider: &str,
            api: ModelApi,
        ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
            self.0.credentials(provider, api)
        }
        fn client(&self) -> Option<reqwest::Client> {
            Some(
                reqwest::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .unwrap(),
            )
        }
        fn on_failure(&self, error: &LlmError) {
            self.1.lock().unwrap().push(error.clone());
        }
    }
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Status(403));
    gateway.then(Scripted::Sse(sse(&[
        json!({"choices":[{"delta":{"content":"partial"}}]}),
        json!({"error":{"code":"insufficient_quota","message":"limit"}}),
    ])));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let routes = app.context().get(LLM).unwrap();
    let source = Arc::new(Source(GatewayRoute(url), Mutex::default()));
    let mut route = routes.routes().remove(0);
    route.provider = "restricted".into();
    routes
        .register_subscription(app.context(), route, source.clone())
        .unwrap();
    app.context()
        .on_waterfall::<ftai_ext::LlmStreamPoint, _, _>(|_, _| async {
            futures::stream::empty().boxed()
        });
    let mut desktop = Connection::from_caller(&app, ftai_remote::Caller::Desktop);
    for id in ["http", "stream"] {
        desktop.send(
            1,
            "session.prompt",
            json!({
                "sessionId": id, "requestId":"req", "texts":["test"],
                "setup":{"provider":"restricted","model":MODEL,"permissionPreset":"read-only"}
            }),
        );
        assert_eq!(desktop.next().await, json!({"id":1,"result":null}));
        let session = engine.session(id).unwrap().unwrap();
        session.when_idle().await;
        let history = session.events_json();
        let failed = history
            .iter()
            .find(|event| event["type"] == "turn/end")
            .unwrap();
        let error = &failed["data"]["reason"]["error"];
        assert_eq!(error["provider"], "restricted");
        let notified = source.1.lock().unwrap().pop().unwrap();
        if id == "http" {
            assert_eq!(notified.status, Some(403));
            assert_eq!(error["status"], 403);
        } else {
            assert_eq!(
                notified.provider.unwrap().code.as_deref(),
                Some("insufficient_quota")
            );
            assert_eq!(error["providerCode"], "insufficient_quota");
        }
    }
    session_shapes::check(home.path());
}

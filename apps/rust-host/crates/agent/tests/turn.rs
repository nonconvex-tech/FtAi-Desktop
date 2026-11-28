//! 一轮对话的端到端：本地起一个模拟的模型网关（Chat Completions 与 Responses 流式），跑「模型调用 bash → 审批 → 执行 →
//! 模型收尾」，核对推给界面的事件、落盘的 v4 会话、第二次请求里重建的上下文；在等审批与流式输出时取消；失败重试、
//! 输出上限与换模型；插件在回路上的扩展点（`agent/assistant-stream`、`agent/request`、`agent/request-error`、`agent/error`）。

#[path = "support/session_shapes.rs"]
mod session_shapes;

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
use ftai_agent::interactions::{Answer, InteractionItem, Outcome, Question};
use ftai_agent::registry::{Tool, ToolContent, ToolExecutor, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::spill::{SPILL, SpillStore};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    AgentErrorInfo, AgentErrorPoint, AgentFailure, AgentRequest, AgentRequestDecision,
    AgentRequestError, AgentRequestErrorPoint, AgentRequestPoint, AssistantStream,
    AssistantStreamPoint, CompletionsCompat, LlmCallConfig, MaxTokensField, ModelApi, ModelRoute,
    ModelSpec, PreAssemble, PreAssemblePoint, PreStep, PreStepDecision, PreStepPoint,
    PreToolDecision, RequestErrorAction, RouteCredentials, SESSION_WORKSPACES, SessionActivity,
    SessionActivityRequest, SessionWorkspaces, StreamFrame, StreamOutcome, ToolErrorInfo,
    ToolExecution, ToolSchema, ToolsPreExecute, TurnStopping, TurnStoppingPoint,
    WorkspaceSessionActivity, WorkspaceSessionStop,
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
        compat: (api == ModelApi::OpenaiCompletions).then_some(CompletionsCompat {
            supports_developer_role: false,
            supports_store: false,
            max_tokens_field: MaxTokensField::MaxTokens,
            supports_reasoning_effort: true,
        }),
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
    /// 失败的状态码与响应体。
    Error(u16, String),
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
        Some(Scripted::Error(status, body)) => {
            return (StatusCode::from_u16(status).unwrap(), body).into_response();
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

/// Anthropic Messages 版本的同一段剧本：推理带签名、另有一块加密推理，用量带缓存的读与写。
async fn messages(State(gateway): State<Gateway>, body: String) -> String {
    let request: Value = serde_json::from_str(&body).unwrap();
    let after_tool = request["messages"]
        .as_array()
        .and_then(|messages| messages.last())
        .is_some_and(|message| message["content"][0]["type"] == "tool_result");
    gateway.requests.lock().unwrap().push(request);
    let delta = |index: u64, delta: Value| json!({ "type": "content_block_delta", "index": index, "delta": delta });
    let events = if !after_tool {
        vec![
            json!({ "type": "message_start", "message": { "id": "msg_1", "model": MODEL, "usage": {
                "input_tokens": 50, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 400 } } }),
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "thinking", "thinking": "", "signature": "" } }),
            delta(
                0,
                json!({ "type": "thinking_delta", "thinking": "Need to run it." }),
            ),
            delta(
                0,
                json!({ "type": "signature_delta", "signature": "sig-1" }),
            ),
            json!({ "type": "content_block_stop", "index": 0 }),
            json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "redacted_thinking", "data": "secret-1" } }),
            json!({ "type": "content_block_stop", "index": 1 }),
            json!({ "type": "content_block_start", "index": 2, "content_block": { "type": "tool_use", "id": "toolu_1", "name": "bash", "input": {} } }),
            delta(
                2,
                json!({ "type": "input_json_delta", "partial_json": "{\"description\":\"Say hi\",\"command\":\"echo hi\"}" }),
            ),
            json!({ "type": "content_block_stop", "index": 2 }),
            json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 10 } }),
            json!({ "type": "message_stop" }),
        ]
    } else {
        vec![
            json!({ "type": "message_start", "message": { "id": "msg_2", "model": MODEL, "usage": {
                "input_tokens": 20, "output_tokens": 1, "cache_read_input_tokens": 400, "cache_creation_input_tokens": 0 } } }),
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
            delta(0, json!({ "type": "text_delta", "text": "It printed hi." })),
            json!({ "type": "content_block_stop", "index": 0 }),
            json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 5 } }),
            json!({ "type": "message_stop" }),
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

/// Google Gemini API 版本的同一段剧本：思考、空正文与工具调用各带合法 base64 `thoughtSignature`，用量含缓存读取与思考 token。
async fn gemini(State(gateway): State<Gateway>, body: String) -> String {
    let request: Value = serde_json::from_str(&body).unwrap();
    let after_tool = request["contents"]
        .as_array()
        .and_then(|contents| contents.last())
        .is_some_and(|content| {
            content["parts"].as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .any(|part| part.get("functionResponse").is_some())
            })
        });
    gateway.requests.lock().unwrap().push(request);
    let chunks = if !after_tool {
        vec![json!({
            "responseId": "gem_1",
            "candidates": [{
                "content": { "role": "model", "parts": [
                    { "thought": true, "text": "Need to run it.", "thoughtSignature": "dGhpbms=" },
                    { "text": "", "thoughtSignature": "dGV4dA==" },
                    {
                        "functionCall": { "id": "fc_1", "name": "bash", "args": { "description": "Say hi", "command": "echo hi" } },
                        "thoughtSignature": "Y2FsbA=="
                    }
                ] },
                "finishReason": "STOP"
            }],
            "usageMetadata": {
                "promptTokenCount": 500,
                "cachedContentTokenCount": 400,
                "candidatesTokenCount": 10,
                "thoughtsTokenCount": 25,
                "totalTokenCount": 535
            }
        })]
    } else {
        vec![json!({
            "responseId": "gem_2",
            "candidates": [{
                "content": { "role": "model", "parts": [
                    { "text": "It printed hi." }
                ] },
                "finishReason": "STOP"
            }],
            "usageMetadata": {
                "promptTokenCount": 420,
                "cachedContentTokenCount": 400,
                "candidatesTokenCount": 5,
                "totalTokenCount": 425
            }
        })]
    };
    chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect()
}

async fn start_gateway() -> (String, Gateway) {
    let gateway = Gateway::default();
    let app = Router::new()
        .route("/api/v1/llm/chat/completions", post(completions))
        .route("/api/v1/llm/responses", post(responses))
        .route("/api/v1/llm/v1/messages", post(messages))
        .route("/api/v1/llm/models/{*action}", post(gemini))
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

/// 找不到 bash 的环境（没装 Git Bash 的 Windows）跳过要执行命令的用例。
fn has_bash() -> bool {
    std::process::Command::new("bash")
        .args(["-c", "true"])
        .status()
        .is_ok_and(|status| status.success())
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
        let remote = app.context().get(REMOTE).unwrap();
        let (to_host, incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (outgoing, from_host) = tokio::sync::mpsc::unbounded_channel();
        let incoming = Box::pin(futures::stream::unfold(
            incoming,
            |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
        ));
        tokio::spawn(ftai_remote::serve_connection(remote, incoming, outgoing));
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

/// 空闲卸下：会话空闲满 5 分钟才卸下，被拿着、被跟随、上传了文件没发时不卸下，核对时还占着就从那一刻
/// 重算。卸下放掉写锁、发 `session/disposed`；再用到时读回来，先发 `session/created`，续聊照 0.12 续上会话的规则补上
/// 恢复事件、请求头记 `resume`，目录里仍有它。
#[tokio::test]
async fn idle_sessions_unload_and_come_back() {
    use ftai_agent::engine::IDLE_UNLOAD;
    use ftai_ext::{SessionCreated, SessionDisposed};
    use std::time::Instant;

    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("Hi.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Again.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let lifecycle: Arc<Mutex<Vec<String>>> = Arc::default();
    let seen = lifecycle.clone();
    app.context()
        .on::<SessionCreated, _, _>(move |header: ftai_session::Header| {
            seen.lock().unwrap().push(format!("created {}", header.id));
            async {}
        });
    let seen = lifecycle.clone();
    app.context()
        .on::<SessionDisposed, _, _>(move |id: String| {
            seen.lock().unwrap().push(format!("disposed {id}"));
            async {}
        });
    let id = "session-idle";
    text_turn(&engine, id, MODEL).await;
    let other_writer = || SessionStore::new(home.path()).open_writer(id);
    assert!(other_writer().is_err(), "the engine holds the write lock");

    let t = Instant::now();
    let second = Duration::from_secs(1);
    assert!(engine.unload_idle(t + IDLE_UNLOAD - second).is_empty());
    // 拿着、跟随着：过多久都不卸下，空闲时长从核对的那一刻重算
    let held = engine.session(id).unwrap().unwrap();
    assert!(engine.unload_idle(t + IDLE_UNLOAD * 2).is_empty());
    let follow = held.follow(-1);
    drop(held);
    assert!(engine.unload_idle(t + IDLE_UNLOAD * 3).is_empty());
    drop(follow);
    assert!(engine.unload_idle(t + IDLE_UNLOAD * 4 - second).is_empty());
    assert_eq!(engine.unload_idle(t + IDLE_UNLOAD * 4), [id]);
    wait_until("the disposal", || {
        lifecycle.lock().unwrap().last() == Some(&format!("disposed {id}"))
    })
    .await;
    assert_eq!(
        *lifecycle.lock().unwrap(),
        [format!("created {id}"), format!("disposed {id}")]
    );
    // 写锁放掉了：0.12 能打开它
    drop(other_writer().unwrap());
    assert!(
        engine.catalog().iter().any(|row| row.id == id),
        "the catalog keeps the unloaded session"
    );

    // 再用到：读回来、续上
    let events = text_turn(&engine, id, MODEL).await;
    assert_eq!(events[0]["type"], "session/end-seed");
    let header = events
        .iter()
        .find(|event| event["type"] == "request/header")
        .unwrap();
    assert_eq!(header["data"]["reason"], "resume");
    assert_eq!(lifecycle.lock().unwrap()[2..], [format!("created {id}")]);

    // 上传了文件还没发：不卸下
    engine
        .upload_file(
            id,
            futures::stream::iter([Ok::<_, std::io::Error>(b"notes".to_vec())]),
            Some("notes.txt"),
        )
        .await
        .unwrap();
    assert!(
        engine
            .unload_idle(Instant::now() + IDLE_UNLOAD * 2)
            .is_empty()
    );
    session_shapes::check(home.path());
}

/// 新会话的 `agent/created` 在第一条输入排进队列之前发（startup），之后的轮次不再发；卸下后续上时在第一步之前以 resume
/// 发，这时监听者失败只记日志，这一轮照常跑完。
#[tokio::test]
async fn agent_created_comes_before_the_first_input_and_again_on_resume() {
    use ftai_agent::engine::IDLE_UNLOAD;
    use ftai_ext::{AgentCreated, AgentCreatedPoint, AgentSource};
    use std::time::Instant;

    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    for _ in 0..3 {
        gateway.then(Scripted::Sse(text_reply("Hi.", "stop")));
    }
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 记下来源与那时排着的输入；续上时拒绝
    let seen: Arc<Mutex<Vec<(AgentSource, bool)>>> = Arc::default();
    let (record, reading) = (seen.clone(), Arc::downgrade(&engine));
    app.context()
        .on::<AgentCreatedPoint, _, _>(move |input: AgentCreated| {
            let queued = reading
                .upgrade()
                .and_then(|engine| engine.live(&input.agent.id))
                .is_some_and(|session| session.inbox().has_pending());
            record.lock().unwrap().push((input.source, queued));
            let refused = (input.source == AgentSource::Resume)
                .then(|| RemoteError::new("refused", "resume is refused"));
            async move { refused.map_or(Ok(()), Err) }
        });
    let id = "session-created";
    text_turn(&engine, id, MODEL).await;
    text_turn(&engine, id, MODEL).await;
    assert_eq!(*seen.lock().unwrap(), [(AgentSource::Startup, false)]);

    wait_until("the unload", || {
        !engine
            .unload_idle(Instant::now() + IDLE_UNLOAD * 2)
            .is_empty()
    })
    .await;
    let events = text_turn(&engine, id, MODEL).await;
    assert_eq!(
        *seen.lock().unwrap(),
        [(AgentSource::Startup, false), (AgentSource::Resume, true)]
    );
    let end = events
        .iter()
        .rev()
        .find(|event| event["type"] == "turn/end")
        .unwrap();
    assert_eq!(end["data"]["reason"]["kind"], "completed");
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

/// 给插件的会话接口（照 0.12 的 schedule 与 remote-control 的用法）：不发送就选模型、设权限预设，读模型
/// 目录；已安排任务那样没有发起者的投递：消息带着投递方的来源跑一轮，不改目录的排序时间；归档后被门禁挡住、不请求
/// 模型；子 agent 的会话与不存在的会话拒绝。
#[tokio::test]
async fn plugins_set_up_sessions_and_deliver_without_an_initiator() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("Hi.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Noted.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let workspaces = Arc::new(FakeWorkspaces::default());
    app.context()
        .provide(
            SESSION_WORKSPACES,
            workspaces.clone() as Arc<dyn SessionWorkspaces>,
        )
        .unwrap();
    let id = ftai_agent::engine::new_session_id();
    assert!(id.starts_with("session-"));
    let session = engine.create(&id, None).await.unwrap();
    let row = || {
        engine
            .catalog()
            .into_iter()
            .find(|row| row.id == id)
            .unwrap()
    };

    // 没有存过默认模型时用路由给的默认模型；没有路由给时为 None
    let catalog = engine.model_catalog();
    assert_eq!(catalog.default_selection, None);
    assert_eq!(catalog.route_default_selection, None);
    app.context()
        .get(LLM)
        .unwrap()
        .register(
            &app.context().child("default-route"),
            ModelRoute {
                provider: "proposed".into(),
                display_name: "Proposed".into(),
                models: Vec::new(),
            },
            Arc::new(GatewayRoute(url.clone())),
        )
        .unwrap()
        .set_default_model(Some("proposed-model".into()));
    assert_eq!(
        engine
            .model_catalog()
            .default_selection
            .map(|default| (default.provider_name, default.model)),
        Some(("proposed".to_owned(), "proposed-model".to_owned()))
    );

    // 选模型、设预设只记设置；不可用的模型、不认得的预设什么都不记
    assert_eq!(catalog.providers[0].name, "ftai");
    assert!(
        catalog.providers[0]
            .models
            .iter()
            .any(|model| model.id == OTHER_MODEL)
    );
    assert!(
        engine
            .select_model(&session, "ftai", "deepseek/missing", None)
            .is_err()
    );
    assert!(engine.set_permission_preset(&session, "no-such").is_err());
    assert!(session.events_json().is_empty());
    engine
        .select_model(&session, "ftai", OTHER_MODEL, Some("high"))
        .unwrap();
    engine
        .set_permission_preset(&session, "danger-full-access")
        .unwrap();
    let set_up = row();
    assert_eq!(
        set_up.model,
        Some(json!({ "providerName": "ftai", "model": OTHER_MODEL, "reasoningEffort": "high" }))
    );
    assert_eq!(set_up.permission_mode, Some("full"));
    assert!(set_up.blank);
    // 存过之后以存着的为准；路由给的默认模型另外照给，不被存着的覆盖
    wait_until("the saved default model", || {
        engine
            .model_catalog()
            .default_selection
            .is_some_and(|default| default.model == OTHER_MODEL)
    })
    .await;
    assert_eq!(
        engine
            .model_catalog()
            .route_default_selection
            .map(|default| (default.provider_name, default.model)),
        Some(("proposed".to_owned(), "proposed-model".to_owned()))
    );

    // 投递：跑一轮，消息带着投递方的来源，排序时间仍是用户上次提问的
    text_turn(&engine, &id, MODEL).await;
    let asked_at = row().updated_at;
    let reminder = |text: &str| vec![json!({ "type": "text", "text": text })];
    let mut follow = session.follow(session.last_seq());
    let message_id = turn::deliver(
        &engine,
        &id,
        reminder("Reminder: stretch."),
        json!({ "kind": "schedule" }),
    )
    .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    let delivered = find(&events, "user/message");
    assert_eq!(delivered["data"]["id"], message_id.as_str());
    assert_eq!(delivered["data"]["source"], json!({ "kind": "schedule" }));
    let request = gateway.requests.lock().unwrap().last().unwrap().to_string();
    assert!(request.contains("Reminder: stretch."), "{request}");
    assert_eq!(row().updated_at, asked_at);

    // 归档后投递：这一步被挡住，不请求模型
    workspaces.archived.lock().unwrap().insert(id.clone());
    let requests = gateway.requests.lock().unwrap().len();
    let mut follow = session.follow(session.last_seq());
    turn::deliver(
        &engine,
        &id,
        reminder("Reminder: again."),
        json!({ "kind": "schedule" }),
    )
    .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "blocked" })
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), requests);

    // 子 agent 的会话只经父会话；不存在的会话没有投递的去处
    let mut header =
        ftai_session::Header::new("session-child", 1, Some(workspace.path().to_str().unwrap()));
    header.origin = Some("subagent".into());
    header.parent_session = Some(id.clone());
    header.delegation_depth = 1;
    let mut writer = SessionStore::new(home.path())
        .create_writer(header)
        .unwrap();
    writer
        .append(vec![
            // 建立时的描述符（同子 agent 建立时写的），0.12 冷恢复子 agent 时要它
            ftai_session::Event::new(
                "subagent/descriptor",
                json!({
                    "version": 3,
                    "mode": "continuable",
                    "provider": "spawn",
                    "label": "child",
                    "agentProvider": "ftai",
                    "agentModel": MODEL,
                }),
            ),
            ftai_session::Event::new(
                "session/title",
                json!({ "title": "child", "messageSeqs": [], "source": { "kind": "user" } }),
            ),
        ])
        .unwrap();
    drop(writer);
    let child = engine.session("session-child").unwrap().unwrap();
    for refused in [
        turn::deliver(
            &engine,
            "session-child",
            reminder("x"),
            json!({ "kind": "schedule" }),
        )
        .map(drop),
        engine.select_model(&child, "ftai", MODEL, None),
        engine.set_permission_preset(&child, "read-only"),
    ] {
        assert!(refused.unwrap_err().to_string().contains("subagent"));
    }
    assert!(
        turn::deliver(
            &engine,
            "session-missing",
            reminder("x"),
            json!({ "kind": "schedule" })
        )
        .is_err()
    );
    session_shapes::check(home.path());
}

async fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

/// 落盘的会话日志：(事件类型, 数据)；会话还没落盘时为 None。
fn logged(home: &Path, id: &str) -> Option<Vec<(String, Value)>> {
    let loaded = SessionStore::new(home).read(id).unwrap()?;
    Some(
        loaded
            .events
            .into_iter()
            .map(|event| (event.kind, event.data))
            .collect(),
    )
}

/// 已安排任务那样投递一条提醒并跑到这一轮结束，返回推给界面的事件。
async fn deliver_and_run(engine: &Arc<Engine>, id: &str, text: &str) -> Vec<Value> {
    let session = engine.session(id).unwrap().unwrap();
    let mut follow = session.follow(session.last_seq());
    turn::deliver(
        engine,
        id,
        vec![json!({ "type": "text", "text": text })],
        json!({ "kind": "schedule" }),
    )
    .unwrap();
    events_of(&follow_until_idle(&mut follow).await)
}

/// 请求里含有这段文字的消息。
fn messages_with<'a>(request: &'a Value, text: &str) -> Vec<&'a Value> {
    request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message.to_string().contains(text))
        .collect()
}

/// 只配置不发送（已安排任务的「新对话」）：`session.selectModel`、`session.setPermissionPreset` 只记设置，不请求模型、
/// 不写用户消息，相同的再设一次不重复记；宿主重启之后的第一次投递就用这些设置。
#[tokio::test]
async fn a_session_set_up_without_sending_runs_its_first_delivery_with_those_settings() {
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
    let id = ftai_agent::engine::new_session_id();
    remote_call(&app, "session.create", json!({ "sessionId": id }))
        .await
        .unwrap();
    let selection = json!({ "provider": "ftai", "model": OTHER_MODEL, "reasoningEffort": "high" });
    for _ in 0..2 {
        assert_eq!(
            remote_call(
                &app,
                "session.selectModel",
                json!({ "sessionId": id, "provider": "ftai", "model": OTHER_MODEL, "reasoningEffort": "high" }),
            )
            .await,
            Ok(Value::Null)
        );
        assert_eq!(
            remote_call(
                &app,
                "session.setPermissionPreset",
                json!({ "sessionId": id, "preset": "guardian" }),
            )
            .await,
            Ok(Value::Null)
        );
    }
    let row = engine
        .catalog()
        .into_iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(
        row.model,
        Some(json!({ "providerName": "ftai", "model": OTHER_MODEL, "reasoningEffort": "high" }))
    );
    assert_eq!(row.permission_mode, Some("autoReview"));
    // 全新会话先按默认预设补齐再切到 guardian：审批策略没变，不排说明
    let set_up = vec![
        ("model/selection".to_owned(), selection.clone()),
        (
            "permission/preset".to_owned(),
            json!({ "preset": "workspace-write" }),
        ),
        (
            "sandbox/mode".to_owned(),
            json!({ "mode": "workspace-write" }),
        ),
        ("approval/policy".to_owned(), json!({ "policy": "ask" })),
        (
            "permission/preset".to_owned(),
            json!({ "preset": "guardian" }),
        ),
    ];
    assert_eq!(logged(home.path(), &id), Some(set_up.clone()));
    assert!(
        engine
            .session(&id)
            .unwrap()
            .unwrap()
            .inbox()
            .next_step
            .is_empty()
    );
    assert!(gateway.requests.lock().unwrap().is_empty());

    // 宿主重启：设置只能从日志里读回来
    for _ in 0..100 {
        if Arc::strong_count(&engine) == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    app.shutdown();
    drop(engine);
    let (_app, engine) = self::engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    gateway.then(Scripted::Sse(text_reply("Report ready.", "stop")));
    let events = deliver_and_run(&engine, &id, "Run the daily report.").await;
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"],
        json!({ "kind": "completed" })
    );
    assert_eq!(
        find(&events, "request/header")["data"]["header"]["config"],
        selection
    );
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["model"], OTHER_MODEL);
    assert_eq!(requests[0]["reasoning_effort"], "high");
    assert_eq!(
        messages_with(&requests[0], "Run the daily report.").len(),
        1
    );
    assert!(messages_with(&requests[0], "approval policy changed").is_empty());
    // 日志：设置原样在前，之后是打开写句柄补的标记与这一轮；输入只有投递的这一条（另外两条用户消息是运行环境与时间）
    let log = logged(home.path(), &id).unwrap();
    assert_eq!(log[..set_up.len()], set_up[..]);
    assert_eq!(log[set_up.len()].0, "session/end-seed");
    let sources: Vec<&Value> = log
        .iter()
        .filter(|(kind, _)| kind == "user/message")
        .map(|(_, data)| &data["source"]["kind"])
        .collect();
    assert_eq!(
        sources,
        [
            &json!("schedule"),
            &json!("runtime-context"),
            &json!("time-context")
        ]
    );
    let row = engine
        .catalog()
        .into_iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(row.permission_mode, Some("autoReview"));
    session_shapes::check(home.path());
}

/// 运行之前改模型与权限：投递用最后一次选的。切到、离开完全访问排进的说明与普通发送带着同样设置时的一致。
#[tokio::test]
async fn settings_changed_before_a_run_apply_and_tell_the_model_like_a_send() {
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
    // 尚未发送过的现有会话：建好、改过名，已经落盘
    let id = ftai_agent::engine::new_session_id();
    remote_call(&app, "session.create", json!({ "sessionId": id }))
        .await
        .unwrap();
    remote_call(
        &app,
        "session.rename",
        json!({ "sessionId": id, "title": "Nightly" }),
    )
    .await
    .unwrap();
    for (method, params) in [
        (
            "session.selectModel",
            json!({ "sessionId": id, "provider": "ftai", "model": MODEL }),
        ),
        (
            "session.setPermissionPreset",
            json!({ "sessionId": id, "preset": "guardian" }),
        ),
        (
            "session.selectModel",
            json!({ "sessionId": id, "provider": "ftai", "model": OTHER_MODEL, "reasoningEffort": "low" }),
        ),
        (
            "session.setPermissionPreset",
            json!({ "sessionId": id, "preset": "danger-full-access" }),
        ),
    ] {
        assert_eq!(remote_call(&app, method, params).await, Ok(Value::Null));
    }
    let row = engine
        .catalog()
        .into_iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(
        row.model,
        Some(json!({ "providerName": "ftai", "model": OTHER_MODEL, "reasoningEffort": "low" }))
    );
    assert_eq!(row.permission_mode, Some("full"));
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    deliver_and_run(&engine, &id, "Run the nightly job.").await;

    // 普通发送带同样的设置（全新会话，同一个起点）
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    let sent = ftai_agent::engine::new_session_id();
    let session = engine.create(&sent, None).await.unwrap();
    let mut follow = session.follow(-1);
    let mut send = prompt(&sent);
    send.texts = vec!["Run the nightly job.".into()];
    let setup = send.setup.as_mut().unwrap();
    setup.model = OTHER_MODEL.into();
    setup.reasoning_effort = Some("low".into());
    setup.permission_preset = "danger-full-access".into();
    turn::prompt(&engine, send).await.unwrap();
    follow_until_idle(&mut follow).await;

    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    for request in &requests {
        assert_eq!(request["model"], OTHER_MODEL);
        assert_eq!(request["reasoning_effort"], "low");
        assert_eq!(messages_with(request, "Run the nightly job.").len(), 1);
    }
    let told = messages_with(&requests[0], "approval policy changed");
    assert_eq!(told.len(), 1);
    assert!(
        told[0].to_string().contains("approval is now turned off"),
        "{}",
        told[0]
    );
    assert_eq!(told, messages_with(&requests[1], "approval policy changed"));

    // 离开完全访问：说明同样排进下一步，不唤醒
    remote_call(
        &app,
        "session.setPermissionPreset",
        json!({ "sessionId": id, "preset": "guardian" }),
    )
    .await
    .unwrap();
    let session = engine.session(&id).unwrap().unwrap();
    let inbox = session.inbox();
    assert_eq!(inbox.next_step.len(), 1);
    assert!(
        inbox.next_step[0]
            .to_string()
            .contains("approval is now automatic")
    );
    assert!(!session.running());
    assert_eq!(gateway.requests.lock().unwrap().len(), 2);
    session_shapes::check(home.path());
}

/// 冷启动时路由还在加载（账号先恢复登录、再从服务端拉清单）：发送等它注册上再跑；加载完了仍然没有的报
/// `llm/provider-unavailable`，带上注册方说明的原因。
#[tokio::test]
async fn a_send_waits_for_routes_that_are_still_loading() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (app, _engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let routes = app.context().get(LLM).unwrap();
    let send = |id: &str, provider: &str| {
        json!({
            "sessionId": id,
            "requestId": format!("req-{provider}"),
            "texts": ["hi"],
            "setup": { "permissionPreset": "read-only", "provider": provider, "model": MODEL },
        })
    };
    let id = ftai_agent::engine::new_session_id();
    remote_call(&app, "session.create", json!({ "sessionId": id }))
        .await
        .unwrap();

    let loading = routes.loading();
    let late = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let handle = routes
            .register(
                &app.context().child("late-route"),
                ModelRoute {
                    provider: "late".into(),
                    display_name: "Late".into(),
                    models: routes.models("ftai").unwrap(),
                },
                Arc::new(GatewayRoute(url.clone())),
            )
            .unwrap();
        drop(loading);
        handle
    };
    let (sent, _handle) =
        tokio::join!(remote_call(&app, "session.prompt", send(&id, "late")), late);
    assert!(sent.is_ok(), "{sent:?}");

    let other = ftai_agent::engine::new_session_id();
    remote_call(&app, "session.create", json!({ "sessionId": other }))
        .await
        .unwrap();
    routes.set_missing("absent", Some("signed-out"));
    let refused = remote_call(&app, "session.prompt", send(&other, "absent"))
        .await
        .unwrap_err();
    assert_eq!(refused["code"], "llm/provider-unavailable");
    assert_eq!(
        refused["details"],
        json!({ "provider": "absent", "reason": "signed-out" })
    );
    assert_eq!(
        refused["message"],
        "provider absent is not available (signed-out)"
    );
}

/// 建会话时带上模型：可用才建；不可用时报与发送被拒相同的错误（路由没有时是 `llm/provider-unavailable`），会话不建。
#[tokio::test]
async fn creating_with_a_model_checks_it_first() {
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
    let create = |id: &str, provider: &str, model: &str| json!({ "sessionId": id, "model": { "provider": provider, "model": model } });
    let ok = ftai_agent::engine::new_session_id();
    assert_eq!(
        remote_call(&app, "session.create", create(&ok, "ftai", MODEL)).await,
        Ok(Value::Null)
    );
    assert!(engine.session(&ok).unwrap().is_some());

    let missing = ftai_agent::engine::new_session_id();
    let refused = remote_call(
        &app,
        "session.create",
        create(&missing, "ftai", "deepseek/missing"),
    )
    .await
    .unwrap_err();
    assert_eq!(refused["code"], "prompt_rejected");
    assert_eq!(
        refused["message"],
        "model deepseek/missing is not available"
    );
    assert!(engine.session(&missing).unwrap().is_none());

    let routes = app.context().get(LLM).unwrap();
    routes.set_missing("absent", Some("signed-out"));
    let absent = ftai_agent::engine::new_session_id();
    let refused = remote_call(&app, "session.create", create(&absent, "absent", MODEL))
        .await
        .unwrap_err();
    assert_eq!(refused["code"], "llm/provider-unavailable");
    assert!(engine.session(&absent).unwrap().is_none());
}

/// 模型或路由不可用、预设不认得、子 agent 的会话都显式报错，什么都不记（新会话也不落盘）；不存在的会话报找不到。
/// 两个会话各记各的。
#[tokio::test]
async fn settings_alone_refuse_what_they_cannot_record_and_stay_per_session() {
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
    let id = ftai_agent::engine::new_session_id();
    remote_call(&app, "session.create", json!({ "sessionId": id }))
        .await
        .unwrap();
    let rejected =
        |message: &str| json!({ "code": "session/setting-rejected", "message": message });
    assert_eq!(
        remote_call(
            &app,
            "session.selectModel",
            json!({ "sessionId": id, "provider": "ftai", "model": "deepseek/missing" }),
        )
        .await,
        Err(rejected("model deepseek/missing is not available"))
    );
    assert_eq!(
        remote_call(
            &app,
            "session.selectModel",
            json!({ "sessionId": id, "provider": "nope", "model": MODEL }),
        )
        .await,
        Err(rejected("provider nope is not available"))
    );
    let unknown = remote_call(
        &app,
        "session.setPermissionPreset",
        json!({ "sessionId": id, "preset": "no-such" }),
    )
    .await
    .unwrap_err();
    assert_eq!(unknown["code"], "session/setting-rejected");
    assert!(
        unknown["message"]
            .as_str()
            .unwrap()
            .starts_with("unknown preset \"no-such\"")
    );
    assert!(
        engine
            .session(&id)
            .unwrap()
            .unwrap()
            .events_json()
            .is_empty()
    );
    assert_eq!(logged(home.path(), &id), None);
    // 已经落盘、还没读进来的会话：被拒时也不补打开写句柄时的恢复标记
    let mut writer = SessionStore::new(home.path())
        .create_writer(ftai_session::Header::new(
            "session-saved",
            1,
            Some(workspace.path().to_str().unwrap()),
        ))
        .unwrap();
    writer
        .append(vec![ftai_session::Event::new(
            "session/title",
            json!({ "title": "saved", "messageSeqs": [], "source": { "kind": "user" } }),
        )])
        .unwrap();
    drop(writer);
    let saved = logged(home.path(), "session-saved");
    for (method, params) in [
        (
            "session.selectModel",
            json!({ "sessionId": "session-saved", "provider": "ftai", "model": "deepseek/missing" }),
        ),
        (
            "session.setPermissionPreset",
            json!({ "sessionId": "session-saved", "preset": "no-such" }),
        ),
    ] {
        assert_eq!(
            remote_call(&app, method, params).await.unwrap_err()["code"],
            "session/setting-rejected"
        );
    }
    assert_eq!(logged(home.path(), "session-saved"), saved);
    for (method, params) in [
        (
            "session.selectModel",
            json!({ "sessionId": "session-missing", "provider": "ftai", "model": MODEL }),
        ),
        (
            "session.setPermissionPreset",
            json!({ "sessionId": "session-missing", "preset": "guardian" }),
        ),
    ] {
        assert_eq!(
            remote_call(&app, method, params).await.unwrap_err()["code"],
            "session_not_found"
        );
    }

    // 子 agent 的会话只经父会话改设置
    let mut header =
        ftai_session::Header::new("session-child", 1, Some(workspace.path().to_str().unwrap()));
    header.origin = Some("subagent".into());
    header.parent_session = Some(id.clone());
    header.delegation_depth = 1;
    let descriptor = ftai_session::Event::new(
        "subagent/descriptor",
        json!({ "version": 3, "mode": "continuable", "provider": "spawn", "label": "child", "agentProvider": "ftai", "agentModel": MODEL }),
    );
    let mut writer = SessionStore::new(home.path())
        .create_writer(header)
        .unwrap();
    writer.append(vec![descriptor]).unwrap();
    drop(writer);
    for (method, params) in [
        (
            "session.selectModel",
            json!({ "sessionId": "session-child", "provider": "ftai", "model": OTHER_MODEL }),
        ),
        (
            "session.setPermissionPreset",
            json!({ "sessionId": "session-child", "preset": "danger-full-access" }),
        ),
    ] {
        let refused = remote_call(&app, method, params).await.unwrap_err();
        assert_eq!(refused["code"], "session/setting-rejected");
        assert!(refused["message"].as_str().unwrap().contains("subagent"));
    }
    assert_eq!(logged(home.path(), "session-child").unwrap().len(), 1);

    // 两个会话各记各的，投递各用各的
    let other = ftai_agent::engine::new_session_id();
    remote_call(&app, "session.create", json!({ "sessionId": other }))
        .await
        .unwrap();
    for (method, params) in [
        (
            "session.selectModel",
            json!({ "sessionId": id, "provider": "ftai", "model": MODEL, "reasoningEffort": "low" }),
        ),
        (
            "session.setPermissionPreset",
            json!({ "sessionId": id, "preset": "read-only" }),
        ),
        (
            "session.selectModel",
            json!({ "sessionId": other, "provider": "ftai", "model": OTHER_MODEL, "reasoningEffort": "high" }),
        ),
        (
            "session.setPermissionPreset",
            json!({ "sessionId": other, "preset": "guardian" }),
        ),
    ] {
        assert_eq!(remote_call(&app, method, params).await, Ok(Value::Null));
    }
    let row = |id: &str| {
        engine
            .catalog()
            .into_iter()
            .find(|row| row.id == id)
            .unwrap()
    };
    assert_eq!(
        (row(&id).model, row(&id).permission_mode),
        (
            Some(json!({ "providerName": "ftai", "model": MODEL, "reasoningEffort": "low" })),
            Some("request")
        )
    );
    assert_eq!(
        (row(&other).model, row(&other).permission_mode),
        (
            Some(
                json!({ "providerName": "ftai", "model": OTHER_MODEL, "reasoningEffort": "high" })
            ),
            Some("autoReview")
        )
    );
    gateway.then(Scripted::Sse(text_reply("One.", "stop")));
    deliver_and_run(&engine, &id, "First job.").await;
    gateway.then(Scripted::Sse(text_reply("Two.", "stop")));
    deliver_and_run(&engine, &other, "Second job.").await;
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(
        (
            requests[0]["model"].clone(),
            requests[0]["reasoning_effort"].clone()
        ),
        (json!(MODEL), json!("low"))
    );
    assert_eq!(
        (
            requests[1]["model"].clone(),
            requests[1]["reasoning_effort"].clone()
        ),
        (json!(OTHER_MODEL), json!("high"))
    );
    session_shapes::check(home.path());
}

/// 会话目录随这一轮折叠：排序取用户发送的时间，上下文用量是回复报的用量加上它之后表层的估算，窗口取这次请求的。
#[tokio::test]
async fn the_catalog_follows_a_turn() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "content": "Done." } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": 300, "completion_tokens": 5 } }),
    ])));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let mut watch = engine.watch_catalog();
    let events = text_turn(&engine, "session-catalog", MODEL).await;
    assert!(watch.try_recv().is_ok());
    let prompted = events
        .iter()
        .find(|event| event["type"] == "user/message" && event["data"]["source"]["kind"] == "user")
        .unwrap();
    let window = &find(&events, "request/context")["data"]["contextWindow"];
    let row = engine
        .catalog()
        .into_iter()
        .find(|row| row.id == "session-catalog")
        .unwrap();
    assert_eq!(json!(row.updated_at), prompted["time"]);
    assert!(!row.blank);
    // 回复「Done.」本身计入表层：2 个 token 的正文，加上块与角色的开销各 4
    assert_eq!(
        row.context_usage,
        Some(json!({ "activeContextTokens": 310, "modelContextWindow": window }))
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn tool_call_with_approval_runs_to_completion() {
    if !has_bash() {
        eprintln!("skipped: put bash on PATH");
        return;
    }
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

    // 界面：订阅审批并允许
    let mut interactions = engine.interactions().watch();
    let approver = engine.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = item {
                approver.interactions().respond(&id, Outcome::AllowedOnce);
            }
        }
    });

    let session = engine.create("session-t1", None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt("session-t1")).await.unwrap();
    let items = follow_until_idle(&mut follow).await;

    // 新会话先补齐默认预设的三条，再按界面选的「请求批准」切过去（同 0.12 打开会话时补齐、发送前执行 /permission）
    assert_eq!(
        kinds(&items),
        [
            "permission/preset",
            "sandbox/mode",
            "approval/policy",
            "permission/preset",
            "sandbox/mode",
            "model/selection",
            "agent/inbox/spliced",
            "turn/start",
            "agent/inbox/spliced",
            "step/start",
            "system/message",
            "user/message",
            "user/message",
            "user/message",
            "request/header",
            "request/context",
            "assistant/message",
            "tool/call",
            "approval/asked",
            "approval/decided",
            "tool/result",
            "step/end",
            "step/start",
            "assistant/message",
            "step/end",
            "turn/end",
        ]
        .map(String::from)
    );
    // 流式增量带着轮次与步骤
    assert!(items.iter().any(|item| matches!(item, FollowItem::Chunk { turn: 1, step: 1, chunk, .. } if chunk["type"] == "reasoning-delta")));
    let events: Vec<&Value> = items
        .iter()
        .filter_map(|item| {
            if let FollowItem::Event { event } = item {
                Some(event)
            } else {
                None
            }
        })
        .collect();
    // 第一步的输入：用户消息（来源带界面的时区）、运行环境快照、时间
    let users: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "user/message")
        .map(|event| &event["data"])
        .collect();
    assert_eq!(
        users[0]["source"],
        json!({ "kind": "user", "rpcId": "req-1", "clientTimeZone": "Asia/Singapore" })
    );
    let cwd = format!(
        "Current working directory: {}.",
        serde_json::to_string(workspace.path().to_str().unwrap()).unwrap()
    );
    // 「请求批准」：文件策略是 read-only，审批由用户给
    let policy = "Current file policy: read-only. File tools and sandboxed commands cannot modify files. Do not refuse a required change because of this policy alone: try the tool normally and follow the denial and escalation guidance it returns.";
    let approval = "Approval in this session comes from the user: an action that needs approval, such as a sandbox escalation, waits until the user allows or rejects it in the app. If the user rejects it, do not retry it or work around it; continue without it or explain to the user what is blocked. If the user cannot be asked at the moment, the action is not run and the tool result says so.";
    // 0.12 sandbox 插件的说明（工作区不在主目录里，只读时主目录不可读）；本最小宿主未挂载网页工具故不含 web tools 句，Windows 上命令不进沙箱
    let sandbox = if cfg!(windows) {
        "Inside the workspace, `.git`, `.agents` and `.ftai` stay read-only to file tools even under `workspace-write`: changing them with a file tool needs `sandbox_permissions: \"danger-full-access\"` with `justification`.\nUnder read-only, file tools cannot read the user's home directory outside the workspace; this app's own data directories and the git configuration stay readable. When a task needs such a file, read it with a shell command instead.".to_owned()
    } else if cfg!(target_os = "linux") && ftai_agent::sandbox::commands_sandboxed() {
        "Commands confined by the sandbox in this mode have no network access: connections and DNS lookups fail. The only mode with network access is `danger-full-access`, which also lifts every file restriction for that command. Run a command with `sandbox_permissions: \"danger-full-access\"` and a short `justification` only when the command itself must reach the network, such as installing dependencies, fetching with git, or running a CLI that calls an online service.\nInside the workspace, `.git`, `.agents` and `.ftai` stay read-only even under `workspace-write`: file tools and `bash` commands (such as `git commit` or `git checkout`) that change them need `sandbox_permissions: \"danger-full-access\"` with `justification`.\nOn Linux, `/tmp` inside sandboxed commands is private and ephemeral per invocation; store files needed across tool calls inside the workspace.\nUnder read-only, commands and file tools cannot read the user's home directory outside the workspace; this app's own data directories and the git configuration stay readable. When a task needs such a file, read it with a shell command using `sandbox_permissions: \"workspace-write\"` and a short `justification`.".to_owned()
    } else if ftai_agent::sandbox::commands_sandboxed() {
        "Commands confined by the sandbox in this mode have no network access: connections and DNS lookups fail. The only mode with network access is `danger-full-access`, which also lifts every file restriction for that command. Run a command with `sandbox_permissions: \"danger-full-access\"` and a short `justification` only when the command itself must reach the network, such as installing dependencies, fetching with git, or running a CLI that calls an online service.\nInside the workspace, `.git`, `.agents` and `.ftai` stay read-only even under `workspace-write`: file tools and `bash` commands (such as `git commit` or `git checkout`) that change them need `sandbox_permissions: \"danger-full-access\"` with `justification`.\nUnder read-only, commands and file tools cannot read the user's home directory outside the workspace; this app's own data directories and the git configuration stay readable. When a task needs such a file, read it with a shell command using `sandbox_permissions: \"workspace-write\"` and a short `justification`.".to_owned()
    } else {
        "Inside the workspace, `.git`, `.agents` and `.ftai` stay read-only to file tools even under `workspace-write`: changing them with a file tool needs `sandbox_permissions: \"danger-full-access\"` with `justification`.\nUnder read-only, file tools cannot read the user's home directory outside the workspace; this app's own data directories and the git configuration stay readable. When a task needs such a file, read it with a shell command instead.".to_owned()
    };
    assert_eq!(
        users[1]["content"],
        json!([{ "type": "text", "text": format!("Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n{cwd}\n\n{policy}\n\n{sandbox}\n\n{approval}") }])
    );
    assert_eq!(
        users[1]["source"],
        json!({ "kind": "runtime-context", "form": "snapshot", "sections": [
            { "name": "working-directory:current", "text": cwd },
            { "name": "sandbox:policy", "text": policy },
            { "name": "ftai:sandbox", "text": sandbox },
            { "name": "approval:policy", "text": approval },
        ] })
    );
    let time = users[2]["content"][0]["text"].as_str().unwrap();
    assert!(time.starts_with("Current time: "));
    assert!(time.contains("+08:00[Asia/Singapore]\nThe user's time zone for this request: Asia/Singapore. Interpret otherwise-unqualified dates and times in this zone.\nElapsed since the previous message: unavailable."));
    assert_eq!(users[2]["source"]["kind"], "time-context");
    // 第二步：运行环境没变、10 分钟内注入过时间，都不再给
    assert_eq!(users.len(), 3);
    let result = events
        .iter()
        .find(|event| event["type"] == "tool/result")
        .unwrap();
    assert_eq!(result["data"]["message"]["content"][0]["text"], "hi\n");
    assert_eq!(
        result["sourceEventSeqs"],
        json!([events
            .iter()
            .find(|event| event["type"] == "tool/call")
            .unwrap()["seq"]])
    );
    // 请求头只在第一次请求时写（initial）；第二步模型与工具都没变，不写 change（同 0.12）
    let headers: Vec<_> = events
        .iter()
        .filter(|event| event["type"] == "request/header")
        .collect();
    assert_eq!(headers.len(), 1);
    assert_eq!(headers[0]["data"]["reason"], "initial");

    // 第二次请求的上下文：系统提示、用户消息、带推理与工具调用的助手消息、工具结果
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    let messages = requests[1]["messages"].as_array().unwrap();
    let roles: Vec<_> = messages
        .iter()
        .map(|message| message["role"].as_str().unwrap())
        .collect();
    assert_eq!(
        roles,
        ["system", "user", "user", "user", "assistant", "tool"]
    );
    // 系统提示：身份、回复语言与 @ 引用的说明（有 read 工具）。身份与回复语言拆成两段之后，拼出来的与拆开之前逐字相同
    // （请求前缀与提示词缓存不变）
    let system = messages[0]["content"].as_str().unwrap();
    assert!(system.starts_with("You are FtAi Desktop.\n\nCollaborate with the user to complete tasks in their desktop workspace.\n\n- Respond in the user's language unless they request another language. This covers every message the user sees, including short progress notes before or between tool calls; reading files or tool output in another language does not change it.\n- Keep commands, paths, code identifiers, and project-specific names unchanged.\n\n"), "{system}");
    // 文件引用的说明在前，各工具的用法段（0.12 的 TOOL_* 位置）在后
    assert!(system.contains("do not claim to have inspected it before reading.\n\nCheck the [exit code: N] marker on every bash result; investigate failures before moving on.\n\nUse the read tool"));
    assert!(system.contains("For PNG, JPEG, WebP, or GIF images, use read_image instead."));
    assert!(system.contains(
        "Prefer edit over write for targeted changes to existing files.\n\nUse the glob tool"
    ));
    assert!(system.ends_with(
        "Use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context.\n\nTrack every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job's work. Before giving a final answer, collect every still-relevant job with job_output (set wait: true only when you are genuinely blocked on it), and job_kill jobs that stopped mattering."
    ));
    assert_eq!(messages[4]["reasoning_content"], "Need to run it.");
    assert_eq!(
        messages[4]["tool_calls"][0]["function"]["arguments"],
        "{\"description\":\"Say hi\",\"command\":\"echo hi\"}"
    );
    assert_eq!(
        messages[5],
        json!({ "role": "tool", "content": "hi\n", "tool_call_id": "call_1" })
    );
    assert_eq!(requests[0]["reasoning_effort"], "medium");
    let tools: Vec<&str> = requests[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        tools,
        [
            "ask_user_question",
            "bash",
            "edit",
            "glob",
            "grep",
            "job_kill",
            "job_list",
            "job_output",
            "present",
            "read",
            "read_image",
            "todo_write",
            "write"
        ]
    );

    // 落盘的会话能读回来，事件与推给界面的一致
    let loaded = SessionStore::new(home.path())
        .read("session-t1")
        .unwrap()
        .unwrap();
    assert_eq!(loaded.events.len(), events.len());
    assert_eq!(
        loaded.header.cwd.as_deref(),
        Some(workspace.path().to_str().unwrap())
    );
    session_shapes::check(home.path());
}

/// 一条连接关掉（界面换代时释放旧的一代）：宿主只结束这条连接上的调用与流，另一条连接的跟随照常；从关掉的连接发起、
/// 正在跑的轮次不停，在另一条连接上跟随到正常结束。
#[tokio::test]
async fn closing_a_connection_leaves_other_connections_and_the_running_turn() {
    if !has_bash() {
        eprintln!("skipped: put bash on PATH");
        return;
    }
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
    // 停在审批上：关连接时这一轮正在跑
    ask_before_bash(&app);
    let mut interactions = engine.interactions().watch();
    engine.create("session-two", None).await.unwrap();

    let follow = json!({ "sessionId": "session-two" });
    let old = Connection::open(&app);
    let mut current = Connection::open(&app);
    old.send(1, "session.follow", follow.clone());
    current.send(1, "session.follow", follow);
    old.send(
        2,
        "session.prompt",
        json!({
            "sessionId": "session-two",
            "requestId": "req-1",
            "texts": ["Say hi with bash"],
            "setup": { "permissionPreset": "read-only", "provider": "ftai", "model": MODEL },
        }),
    );
    let approval = next_approval(&mut interactions).await;

    // 旧连接关掉：宿主中止它上面的跟随，这条连接的帧随之结束
    let Connection {
        to_host,
        from_host: mut old_frames,
    } = old;
    drop(to_host);
    tokio::time::timeout(Duration::from_secs(10), async {
        while old_frames.recv().await.is_some() {}
    })
    .await
    .expect("the closed connection kept streaming");

    engine
        .interactions()
        .respond(&approval, Outcome::AllowedOnce);
    let mut events = Vec::new();
    let mut started = false;
    loop {
        let frame = current.next().await;
        assert_eq!(frame["id"], 1);
        let item = &frame["item"];
        match item["type"].as_str() {
            Some("event") => events.push(item["event"].clone()),
            Some("status") if item["running"] == true => started = true,
            Some("status") if started => break,
            _ => {}
        }
    }
    assert!(
        events
            .iter()
            .any(|event| event["type"] == "approval/decided")
    );
    let end = events.last().unwrap();
    assert_eq!(end["type"], "turn/end");
    assert_eq!(end["data"]["reason"]["kind"], "completed");
}

#[tokio::test]
async fn cancel_while_waiting_for_approval_closes_the_turn() {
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
    ask_before_bash(&app);
    let mut interactions = engine.interactions().watch();

    let session = engine.create("session-t2", None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt("session-t2")).await.unwrap();
    // 审批卡片出来后取消
    let InteractionItem::Approval { id, .. } =
        tokio::time::timeout(Duration::from_secs(10), interactions.recv())
            .await
            .unwrap()
            .unwrap()
    else {
        panic!("expected approval");
    };
    turn::cancel(&engine, "session-t2").unwrap();
    let items = follow_until_idle(&mut follow).await;
    let InteractionItem::Resolved { id: withdrawn } = interactions.recv().await.unwrap() else {
        panic!("expected withdrawal")
    };
    assert_eq!(withdrawn, id);

    let tail: Vec<String> = kinds(&items)
        .into_iter()
        .rev()
        .take(5)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    assert_eq!(
        tail,
        [
            "approval/asked",
            "approval/decided",
            "tool/result",
            "step/end",
            "turn/end"
        ]
        .map(String::from)
    );
    let events: Vec<&Value> = items
        .iter()
        .filter_map(|item| {
            if let FollowItem::Event { event } = item {
                Some(event)
            } else {
                None
            }
        })
        .collect();
    assert_eq!(
        events
            .iter()
            .find(|event| event["type"] == "approval/decided")
            .unwrap()["data"]["outcome"],
        "cancelled"
    );
    assert_eq!(
        events
            .iter()
            .find(|event| event["type"] == "tool/result")
            .unwrap()["data"]["error"]["code"],
        "ABORTED_BEFORE_DISPATCH"
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "user" } })
    );

    // 旧引擎还持有会话写锁时，另一个引擎拿不到写句柄（同 0.12 与 Rust 宿主之间）
    let (other_app, other) = self::engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    assert!(turn::prompt(&other, prompt("session-t2")).await.is_err());
    other_app.shutdown();
    drop(other);
    // 旧引擎退出（这一轮的任务结束后释放），再开一个引擎（模拟宿主重启）继续：日志已闭合，只补 session/end-seed，请求头写 resume
    drop(session);
    for _ in 0..100 {
        if Arc::strong_count(&engine) == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    app.shutdown();
    drop(engine);
    let (app, engine) = self::engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    ask_before_bash(&app);
    let mut interactions = engine.interactions().watch();
    let approver = engine.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = item {
                approver.interactions().respond(&id, Outcome::Rejected);
            }
        }
    });
    let session = engine.session("session-t2").unwrap().unwrap();
    let before = session.events_json().len();
    let mut follow = session.follow(before as i64 - 1);
    // 同一个请求 id 重发只算一次（界面重连后重发）；新的一次发送换一个 id
    turn::prompt(&engine, prompt("session-t2")).await.unwrap();
    // 只多了打开写句柄时补的 session/end-seed
    assert_eq!(session.events_json().len(), before + 1);
    let mut again = prompt("session-t2");
    again.request_id = "req-2".into();
    turn::prompt(&engine, again).await.unwrap();
    let items = follow_until_idle(&mut follow).await;
    let resumed = kinds(&items);
    assert_eq!(resumed[0], "session/end-seed");
    let events: Vec<&Value> = items
        .iter()
        .filter_map(|item| {
            if let FollowItem::Event { event } = item {
                Some(event)
            } else {
                None
            }
        })
        .collect();
    assert_eq!(
        events
            .iter()
            .find(|event| event["type"] == "request/header")
            .unwrap()["data"]["reason"],
        "resume"
    );
    assert_eq!(
        events
            .iter()
            .find(|event| event["type"] == "turn/start")
            .unwrap()["data"]["turn"],
        2
    );
    // 用户拒绝不带错误名与错误码，并明确指示不要重试或绕过
    let result = &events
        .iter()
        .find(|event| event["type"] == "tool/result")
        .unwrap()["data"];
    assert_eq!(
        result["message"]["content"][0]["text"],
        "Error: the user rejected tool \"bash\". Do not retry it or work around it."
    );
    assert_eq!(result["error"], Value::Null);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn responses_turn_replays_reasoning_and_item_ids() {
    if !has_bash() {
        eprintln!("skipped: put bash on PATH");
        return;
    }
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
    let mut interactions = engine.interactions().watch();
    let approver = engine.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = item {
                approver.interactions().respond(&id, Outcome::AllowedOnce);
            }
        }
    });
    let session = engine.create("session-r1", None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt("session-r1")).await.unwrap();
    let items = follow_until_idle(&mut follow).await;
    let events: Vec<&Value> = items
        .iter()
        .filter_map(|item| match item {
            FollowItem::Event { event } => Some(event),
            _ => None,
        })
        .collect();
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "completed" })
    );

    // 第二次请求：推理项原样写回、工具调用带 item id、结果只用 call_id
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    let input = requests[1]["input"].as_array().unwrap();
    let types: Vec<&str> = input
        .iter()
        .map(|item| item["type"].as_str().or(item["role"].as_str()).unwrap())
        .collect();
    assert_eq!(
        types,
        [
            "developer",
            "user",
            "user",
            "user",
            "reasoning",
            "function_call",
            "function_call_output"
        ]
    );
    assert_eq!(input[4]["encrypted_content"], "enc-1");
    assert_eq!(input[5]["id"], "fc_1");
    assert_eq!(input[5]["call_id"], "call_1");
    assert_eq!(
        input[6],
        json!({ "type": "function_call_output", "call_id": "call_1", "output": "hi\n" })
    );
    assert_eq!(
        requests[0]["reasoning"],
        json!({ "effort": "medium", "summary": "auto" })
    );
    assert_eq!(requests[0]["store"], false);

    // 会话里的重放状态：协议、回复 id 与各块的签名（0.12 续聊时据此写回）
    let replies: Vec<&&Value> = events
        .iter()
        .filter(|event| event["type"] == "assistant/message")
        .collect();
    let first = &replies[0]["data"]["message"];
    assert_eq!(first["content"][1]["id"], "call_1|fc_1");
    let state = &first["source"]["replayState"];
    assert_eq!(state["response"]["api"], "openai-responses");
    assert_eq!(state["response"]["responseId"], "resp_1");
    assert_eq!(state["response"]["stopReason"], "toolUse");
    let reasoning: Value =
        serde_json::from_str(state["blocks"][0]["thinkingSignature"].as_str().unwrap()).unwrap();
    assert_eq!(reasoning["encrypted_content"], "enc-1");
    let last = &replies[1]["data"]["message"]["source"]["replayState"];
    assert_eq!(
        last["blocks"][0]["textSignature"],
        r#"{"v":1,"id":"msg_2","phase":"final_answer"}"#
    );
    session_shapes::check(home.path());
}

/// Anthropic Messages 的一轮：思考签名与加密推理记进重放状态、续聊时原样写回，用量带缓存写入。
#[tokio::test]
async fn anthropic_turn_replays_signatures_and_records_cache_writes() {
    if !has_bash() {
        eprintln!("skipped: put bash on PATH");
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::AnthropicMessages,
    )
    .await;
    let mut interactions = engine.interactions().watch();
    let approver = engine.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = item {
                approver.interactions().respond(&id, Outcome::AllowedOnce);
            }
        }
    });
    let session = engine.create("session-a1", None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt("session-a1")).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "completed" })
    );

    // 第二次请求：推理连同签名、加密推理原样写回，工具结果跟在后面
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    // 不是 Claude 的模型按预算思考
    assert_eq!(
        requests[0]["thinking"],
        json!({ "type": "enabled", "budget_tokens": 8192 })
    );
    let messages = requests[1]["messages"].as_array().unwrap();
    let reply = &messages[messages.len() - 2];
    assert_eq!(
        reply["content"],
        json!([
            { "type": "thinking", "thinking": "Need to run it.", "signature": "sig-1" },
            { "type": "redacted_thinking", "data": "secret-1" },
            { "type": "tool_use", "id": "toolu_1", "name": "bash", "input": { "description": "Say hi", "command": "echo hi" } },
        ])
    );
    assert_eq!(
        messages.last().unwrap()["content"][0]["tool_use_id"],
        "toolu_1"
    );

    // 会话里：加密推理是空文本的推理块，签名与 redacted 记在重放状态里（同 0.12 的 pi-ai）
    let replies: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "assistant/message")
        .collect();
    let first = &replies[0]["data"];
    assert_eq!(
        first["message"]["content"][1],
        json!({ "type": "reasoning", "text": "" })
    );
    let state = &first["message"]["source"]["replayState"];
    assert_eq!(state["response"]["api"], "anthropic-messages");
    assert_eq!(state["response"]["responseId"], "msg_1");
    assert_eq!(
        state["blocks"],
        json!([
            { "type": "reasoning", "thinkingSignature": "sig-1" },
            { "type": "reasoning", "thinkingSignature": "secret-1", "redacted": true },
            { "type": "tool-call" },
        ])
    );
    assert_eq!(
        first["usage"],
        json!({ "inputTokens": 50, "outputTokens": 10, "totalTokens": 460, "cacheWriteTokens": 400 })
    );
    assert_eq!(
        replies[1]["data"]["usage"],
        json!({ "inputTokens": 20, "outputTokens": 5, "totalTokens": 425, "cacheReadTokens": 400 })
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn gemini_turn_replays_thought_signatures() {
    if !has_bash() {
        eprintln!("skipped: put bash on PATH");
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::GoogleGenerativeAi,
    )
    .await;
    let mut interactions = engine.interactions().watch();
    let approver = engine.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = item {
                approver.interactions().respond(&id, Outcome::AllowedOnce);
            }
        }
    });
    let session = engine.create("session-g1", None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt("session-g1")).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "completed" })
    );

    // 第二次请求：思考、带签名的空正文、工具调用各自的 thoughtSignature 原样写回，functionResponse 带对应的工具名
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0]["generationConfig"]["thinkingConfig"],
        json!({ "includeThoughts": true, "thinkingBudget": -1 })
    );
    let contents = requests[1]["contents"].as_array().unwrap();
    let reply = &contents[contents.len() - 2];
    assert_eq!(
        reply,
        &json!({
            "role": "model",
            "parts": [
                { "thought": true, "text": "Need to run it.", "thoughtSignature": "dGhpbms=" },
                { "text": "", "thoughtSignature": "dGV4dA==" },
                {
                    "functionCall": { "name": "bash", "args": { "description": "Say hi", "command": "echo hi" } },
                    "thoughtSignature": "Y2FsbA=="
                },
            ]
        })
    );
    assert_eq!(
        contents.last().unwrap()["parts"][0]["functionResponse"]["name"],
        "bash"
    );

    // 会话里：重放状态记录三类块的签名与 api 名，用量含缓存读取与思考 token
    let replies: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "assistant/message")
        .collect();
    let first = &replies[0]["data"];
    let state = &first["message"]["source"]["replayState"];
    assert_eq!(state["response"]["api"], "google-generative-ai");
    assert_eq!(state["response"]["responseId"], "gem_1");
    assert_eq!(
        state["blocks"],
        json!([
            { "type": "reasoning", "thinkingSignature": "dGhpbms=" },
            { "type": "text", "textSignature": "dGV4dA==" },
            { "type": "tool-call", "thoughtSignature": "Y2FsbA==" },
        ])
    );
    assert_eq!(
        first["usage"],
        json!({ "inputTokens": 100, "outputTokens": 35, "totalTokens": 535, "cacheReadTokens": 400 })
    );
    assert_eq!(
        replies[1]["data"]["usage"],
        json!({ "inputTokens": 20, "outputTokens": 5, "totalTokens": 425, "cacheReadTokens": 400 })
    );
    session_shapes::check(home.path());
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
async fn server_error_is_retried_within_the_step() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Status(503));
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let events = text_turn(&engine, "session-retry", MODEL).await;
    let kinds: Vec<&str> = events
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect();
    // 前 6 条是权限的补齐与切换、模型选择
    assert_eq!(
        kinds[6..],
        [
            "agent/inbox/spliced",
            "turn/start",
            "agent/inbox/spliced",
            "step/start",
            "system/message",
            "user/message",
            "user/message",
            "user/message",
            "request/header",
            "request/context",
            "assistant/attempt",
            "llm/retry",
            "llm/retry-started",
            "assistant/message",
            "step/end",
            "turn/end",
        ]
    );
    // llm/retry 与 0.12 的 `llm-retry` 同形：默认策略、第 1 次、等 450–550 毫秒
    let retry = &find(&events, "llm/retry")["data"];
    assert_eq!(retry["turn"], 1);
    assert_eq!(retry["step"], 1);
    assert_eq!(retry["provider"], "ftai");
    assert_eq!(retry["mode"], "normal");
    assert_eq!(retry["retry"], 1);
    assert_eq!(retry["maxRetries"], 5);
    assert_eq!(retry["policyKey"], ftai_llm::RETRY_POLICY_KEY);
    assert_eq!(retry["failure"]["code"], "SERVER");
    let delay = retry["delayMs"].as_f64().unwrap();
    assert!((450.0..=550.0).contains(&delay), "{delay}");
    let started = &find(&events, "llm/retry-started")["data"];
    assert_eq!(started["retryId"], retry["retryId"]);
    assert_eq!(started["retry"], 1);
    assert_eq!(
        find(&events, "assistant/attempt")["data"],
        json!({ "turn": 1, "step": 1, "stream": [] })
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "completed" })
    );
    // 重试的请求与第一次相同
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0], requests[1]);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn failure_that_is_not_retryable_ends_the_turn() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Status(400));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let events = text_turn(&engine, "session-fail", MODEL).await;
    let tail: Vec<&str> = events[events.len() - 3..]
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect();
    assert_eq!(tail, ["assistant/attempt", "step/end", "turn/end"]);
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "error", "error": { "message": "upstream failed", "code": "INVALID_REQUEST", "status": 400 } })
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), 1);
    session_shapes::check(home.path());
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

#[tokio::test]
async fn cancel_mid_stream_keeps_the_streamed_text() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let partial = json!({ "choices": [{ "delta": { "reasoning_content": "Thinking", "content": "Half an answer" } }] });
    gateway.then(Scripted::Stall(format!("data: {partial}\n\n")));
    gateway.then(Scripted::Sse(text_reply("Full answer.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let session = engine.create("session-stop", None).await.unwrap();
    let mut follow = session.follow(-1);
    let mut first = prompt("session-stop");
    first.texts = vec!["Answer briefly".into()];
    turn::prompt(&engine, first).await.unwrap();
    // 正文流出来之后取消
    let mut items = follow_until(
        &mut follow,
        |item| matches!(item, FollowItem::Chunk { chunk, .. } if chunk["type"] == "text-delta"),
    )
    .await;
    turn::cancel(&engine, "session-stop").unwrap();
    items.extend(
        follow_until(&mut follow, |item| {
            matches!(item, FollowItem::Status { running: false })
        })
        .await,
    );
    let events = events_of(&items);
    let tail: Vec<&str> = events[events.len() - 3..]
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect();
    assert_eq!(tail, ["assistant/message", "step/end", "turn/end"]);
    let interrupted = &find(&events, "assistant/message")["data"];
    assert_eq!(interrupted["interrupted"], true);
    assert_eq!(
        interrupted["message"]["content"],
        json!([{ "type": "reasoning", "text": "Thinking" }, { "type": "text", "text": "Half an answer" }])
    );
    assert!(
        interrupted["message"]["source"]
            .get("replayState")
            .is_none()
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "user" } })
    );

    // 下一轮的历史里带着这段中断的回复（没有重放状态，按外来回复处理：推理也变成正文，同 pi-ai 的 transformMessages）
    text_turn(&engine, "session-stop", MODEL).await;
    let requests = gateway.requests.lock().unwrap().clone();
    let messages = requests[1]["messages"].as_array().unwrap();
    let roles: Vec<&str> = messages
        .iter()
        .map(|message| message["role"].as_str().unwrap())
        .collect();
    assert_eq!(
        roles,
        ["system", "user", "user", "user", "assistant", "user"]
    );
    assert_eq!(messages[4]["content"], "ThinkingHalf an answer");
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

/// 前一步的回复已经落盘、这一轮停在工具审批上时开始跟随：那一步从落盘的回复补放，不再补放它的增量（否则正文重复）。
#[tokio::test]
async fn following_after_a_step_settles_replays_its_reply_only() {
    if !has_bash() {
        eprintln!("skipped: put bash on PATH");
        return;
    }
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
    ask_before_bash(&app);
    let mut interactions = engine.interactions().watch();
    let session = engine.create("session-settled", None).await.unwrap();
    let mut live = session.follow(-1);
    turn::prompt(&engine, prompt("session-settled"))
        .await
        .unwrap();
    let approval = next_approval(&mut interactions).await;

    let mut joined = session.follow_view(-1);
    let replayed = follow_until(&mut joined, |item| {
        matches!(item, FollowItem::Status { .. })
    })
    .await;
    assert!(kinds(&replayed).contains(&"assistant/message".to_owned()));
    assert!(
        !replayed
            .iter()
            .any(|item| matches!(item, FollowItem::Chunk { .. }))
    );

    engine
        .interactions()
        .respond(&approval, Outcome::AllowedOnce);
    follow_until_idle(&mut live).await;
}

#[tokio::test]
async fn switching_models_tells_the_model() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("One.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Two.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Three.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 第一轮还没请求过，不提示（第一步的输入是用户消息、运行环境与时间）
    let first = text_turn(&engine, "session-switch", MODEL).await;
    assert_eq!(
        first
            .iter()
            .filter(|event| event["type"] == "user/message")
            .count(),
        3
    );
    // 第二轮：运行环境没变、时间 10 分钟内注入过，只有用户消息与提示
    let second = text_turn(&engine, "session-switch", OTHER_MODEL).await;
    let users: Vec<&Value> = second
        .iter()
        .filter(|event| event["type"] == "user/message")
        .collect();
    assert_eq!(users.len(), 2);
    let notice = &users[1]["data"];
    let text = "[model changed: assistant turns above this point were generated by deepseek/deepseek-v4-flash; the session continues with deepseek/deepseek-v4-pro]";
    assert_eq!(notice["content"], json!([{ "type": "text", "text": text }]));
    assert_eq!(
        notice["source"],
        json!({ "kind": "model-selection", "form": "notice", "summary": "deepseek/deepseek-v4-flash → deepseek/deepseek-v4-pro" })
    );
    assert_eq!(find(&second, "request/header")["data"]["reason"], "change");
    // 同一个模型接着聊不再提示
    let third = text_turn(&engine, "session-switch", OTHER_MODEL).await;
    assert_eq!(
        third
            .iter()
            .filter(|event| event["type"] == "user/message")
            .count(),
        1
    );
    let requests = gateway.requests.lock().unwrap().clone();
    let last = requests[1]["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(last, json!({ "role": "user", "content": text }));
    assert_eq!(requests[1]["model"], OTHER_MODEL);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn pre_step_listeners_add_messages_or_block_the_step() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("One.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 一个插件：第一步在内层的输入之后追加一条提示；置位后否决
    let block = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let listener = app.context().child("listener");
    let blocked = block.clone();
    listener.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
        let blocked = blocked.clone();
        async move {
            if blocked.load(std::sync::atomic::Ordering::SeqCst) {
                return PreStepDecision::Reject;
            }
            let step = input.step;
            match next.run(input).await {
                PreStepDecision::Enter { mut messages } if step == 1 => {
                    messages.push(json!({ "content": [{ "type": "text", "text": "hint" }], "source": { "kind": "test-hint" }, "role": "user", "id": "hint-1" }));
                    PreStepDecision::Enter { messages }
                }
                other => other,
            }
        }
    });
    // 工作目录里有说明文件：第一步带上工作区说明
    std::fs::write(workspace.path().join("AGENTS.md"), "Reply briefly.").unwrap();
    let first = text_turn(&engine, "session-pre-step", MODEL).await;
    let sources: Vec<&Value> = first
        .iter()
        .filter(|event| event["type"] == "user/message")
        .map(|event| &event["data"]["source"]["kind"])
        .collect();
    // 工作区说明紧跟认领的输入；插件的消息在运行环境之后；时间在最外层
    assert_eq!(
        sources,
        [
            "user",
            "agent-instructions",
            "runtime-context",
            "test-hint",
            "time-context"
        ]
    );
    let request = gateway.requests.lock().unwrap()[0].clone();
    assert!(
        request["messages"][2]["content"]
            .as_str()
            .is_some_and(|text| text.starts_with("<system-reminder>\n")
                && text.contains(
                    "Instructions from: AGENTS.md\n\nReply briefly.\n</system-reminder>"
                ))
    );

    // 否决：这一步不开始，认领的输入不交给模型，这一轮以 blocked 结束
    block.store(true, std::sync::atomic::Ordering::SeqCst);
    let second = text_turn(&engine, "session-pre-step", MODEL).await;
    let kinds: Vec<&str> = second
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        [
            "agent/inbox/spliced",
            "turn/start",
            "agent/inbox/spliced",
            "turn/end"
        ]
    );
    assert_eq!(
        second.last().unwrap()["data"]["reason"],
        json!({ "kind": "blocked" })
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), 1);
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

/// 测试注册的工具：结果带给界面的 meta。
struct CardTool;

impl ToolExecutor for CardTool {
    fn execute(
        &self,
        _exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        async { ToolResult::ok("card ready").with_meta(json!({ "card": { "rows": 2 } })) }.boxed()
    }
}

#[tokio::test]
async fn pre_assemble_listeners_finish_before_the_step_takes_its_tools() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(tool_calls(&[("call_1", "show_card", "{}")])));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 一个插件：第一步先等一会儿再注册工具（像刚启动的 MCP 服务器），置位后一直等
    let steps = Arc::new(Mutex::new(Vec::new()));
    let stall = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let entered = Arc::new(tokio::sync::Notify::new());
    let listener = app.context().child("listener");
    let (seen, stalling, notify) = (steps.clone(), stall.clone(), entered.clone());
    let registry = engine.registry().clone();
    let scope = listener.clone();
    listener.on::<PreAssemblePoint, _, _>(move |input: PreAssemble| {
        seen.lock().unwrap().push((input.turn, input.step));
        let (stalling, notify, registry, scope) = (
            stalling.clone(),
            notify.clone(),
            registry.clone(),
            scope.clone(),
        );
        async move {
            if stalling.load(std::sync::atomic::Ordering::SeqCst) {
                notify.notify_one();
                return futures::future::pending().await;
            }
            if (input.turn, input.step) == (1, 1) {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let schema = ToolSchema {
                    name: "show_card".into(),
                    description: "Show a card.".into(),
                    parameters: json!({ "type": "object", "properties": {} }),
                };
                let tool = Tool {
                    schema,
                    executor: Arc::new(CardTool),
                    needs_approval: false,
                };
                registry.register(&scope, None, tool).unwrap();
            }
        }
    });
    let events = text_turn(&engine, "session-pre-assemble", MODEL).await;
    assert_eq!(*steps.lock().unwrap(), [(1, 1), (1, 2)]);
    // 等待期间注册的工具这一步就有
    let header = &find(&events, "request/header")["data"]["header"];
    assert!(
        header["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == "show_card")
    );
    let requests = gateway.requests.lock().unwrap().clone();
    assert!(
        requests[0]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["function"]["name"] == "show_card")
    );
    // 结果的 meta 原样记在 tool/result 上，模型只看到文本
    let result = &find(&events, "tool/result")["data"];
    assert_eq!(result["meta"], json!({ "card": { "rows": 2 } }));
    assert_eq!(result["message"]["content"][0]["text"], "card ready");
    assert!(result.get("error").is_none());
    assert_eq!(
        requests[1]["messages"].as_array().unwrap().last().unwrap()["content"],
        "card ready"
    );

    // 等待期间取消：这一步不开始，认领的输入不交给模型，放回队列
    stall.store(true, std::sync::atomic::Ordering::SeqCst);
    let session = engine.session("session-pre-assemble").unwrap().unwrap();
    let mut follow = session.follow(session.last_seq());
    let mut next = prompt("session-pre-assemble");
    next.request_id = "req-2".into();
    turn::prompt(&engine, next).await.unwrap();
    entered.notified().await;
    turn::cancel(&engine, "session-pre-assemble").unwrap();
    let cancelled = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        kinds_of(&cancelled),
        [
            "agent/inbox/spliced",
            "turn/start",
            "agent/inbox/spliced",
            "agent/inbox/spliced",
            "turn/end"
        ]
        .map(String::from)
    );
    assert_eq!(session.inbox().next_turn[0]["source"]["rpcId"], "req-2");
    assert_eq!(
        cancelled.last().unwrap()["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "user" } })
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), 2);
    session_shapes::check(home.path());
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

/// 测试注册的并发安全工具：每次执行先等两次调用都开始（一个一个跑就等不到），`call_a` 再多等一会儿，让后一个先跑完；
/// `hold` 时开始之后一直不返回（等着被取消），两个都开始了通知 `entered`。
struct GateTool {
    gate: Arc<tokio::sync::Barrier>,
    entered: Arc<tokio::sync::Notify>,
    hold: bool,
}

impl ToolExecutor for GateTool {
    fn execute(
        &self,
        exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let (gate, entered, hold) = (self.gate.clone(), self.entered.clone(), self.hold);
        async move {
            let met = tokio::time::timeout(Duration::from_secs(5), gate.wait()).await;
            if met.as_ref().is_ok_and(|wait| wait.is_leader()) {
                entered.notify_one();
            }
            if hold {
                return futures::future::pending().await;
            }
            if exec.call_id == "call_a" {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            ToolResult::ok(format!("{} met={}", exec.call_id, met.is_ok()))
        }
        .boxed()
    }

    fn concurrency_safe(&self, _arguments: &str) -> bool {
        true
    }
}

/// 加上 `working_directory` 工具与测试用的并发安全工具 `gate`。
async fn with_gate(app: &App, engine: &Arc<Engine>, hold: bool) -> Arc<tokio::sync::Notify> {
    app.register(ftai_agent::working_directory::plugin())
        .unwrap();
    app.compose(&[("tool-working-directory", Value::Null)])
        .unwrap();
    assert_eq!(
        app.settled("tool-working-directory").await.unwrap(),
        PluginStatus::Active
    );
    let entered = Arc::new(tokio::sync::Notify::new());
    let tool = Tool {
        schema: ToolSchema {
            name: "gate".into(),
            description: "Wait at the gate.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
        },
        executor: Arc::new(GateTool {
            gate: Arc::new(tokio::sync::Barrier::new(2)),
            entered: entered.clone(),
            hold,
        }),
        needs_approval: false,
    };
    engine
        .registry()
        .register(&app.context().child("gate"), None, tool)
        .unwrap();
    entered
}

/// 工具调用与结果按落盘顺序：`(类型, callId)`。
fn tool_events(events: &[Value]) -> Vec<(String, String)> {
    events
        .iter()
        .filter(|event| event["type"] == "tool/call" || event["type"] == "tool/result")
        .map(|event| {
            let call_id = if event["type"] == "tool/call" {
                &event["data"]["callId"]
            } else {
                &event["data"]["message"]["toolCallId"]
            };
            (
                event["type"].as_str().unwrap().to_owned(),
                call_id.as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

#[tokio::test]
async fn concurrency_safe_calls_run_together_and_commit_in_order() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(tool_calls(&[
        ("call_a", "gate", "{}"),
        ("call_b", "gate", "{}"),
        ("call_c", "working_directory", "{}"),
    ])));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    with_gate(&app, &engine, false).await;
    let events = text_turn(&engine, "session-parallel", MODEL).await;
    // 两个 gate 一起跑（彼此等得到）；后一个先跑完，结果仍按模型给的顺序记；独占的 working_directory 等这一组记完才开始
    let results = tool_results(&events);
    assert_eq!(results[0].0, "call_a met=true");
    assert_eq!(results[1].0, "call_b met=true");
    assert_eq!(
        results[2].0,
        workspace.path().to_string_lossy().into_owned()
    );
    let order: Vec<(String, String)> = [
        ("tool/call", "call_a"),
        ("tool/call", "call_b"),
        ("tool/result", "call_a"),
        ("tool/result", "call_b"),
        ("tool/call", "call_c"),
        ("tool/result", "call_c"),
    ]
    .iter()
    .map(|(kind, id)| ((*kind).to_owned(), (*id).to_owned()))
    .collect();
    assert_eq!(tool_events(&events), order);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn cancel_while_parallel_calls_run_closes_every_call() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(tool_calls(&[
        ("call_a", "gate", "{}"),
        ("call_b", "gate", "{}"),
        ("call_c", "working_directory", "{}"),
    ])));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let entered = with_gate(&app, &engine, true).await;
    let session = engine.create("session-parallel-stop", None).await.unwrap();
    let mut follow = session.follow(-1);
    let mut first = prompt("session-parallel-stop");
    first.texts = vec!["Wait at the gate twice".into()];
    turn::prompt(&engine, first).await.unwrap();
    entered.notified().await;
    turn::cancel(&engine, "session-parallel-stop").unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    // 在跑的两个记执行中取消的结果，没开始的补上调用与派发前取消的结果
    let results = tool_results(&events);
    assert_eq!(
        results,
        [
            (
                "Error: tool call aborted".to_owned(),
                json!({ "name": "AbortError", "code": "ABORTED" })
            ),
            (
                "Error: tool call aborted".to_owned(),
                json!({ "name": "AbortError", "code": "ABORTED" })
            ),
            (
                "Error: tool call aborted before dispatch".to_owned(),
                json!({ "name": "AbortError", "code": "ABORTED_BEFORE_DISPATCH" })
            ),
        ]
    );
    assert_eq!(
        tool_events(&events)[4..],
        [
            ("tool/call".to_owned(), "call_c".to_owned()),
            ("tool/result".to_owned(), "call_c".to_owned())
        ]
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "user" } })
    );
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

#[tokio::test]
async fn working_directory_changes_recover_and_fail_closed() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let sub = workspace.path().join("sub");
    std::fs::create_dir(&sub).unwrap();
    std::fs::write(sub.join("note.txt"), "inside sub").unwrap();
    let real = |path: &Path| {
        std::fs::canonicalize(path)
            .unwrap()
            .to_string_lossy()
            .into_owned()
    };
    let quoted = |text: &str| serde_json::to_string(text).unwrap();
    // 请求体里的这段文本（JSON 转义后、不带两端的引号）
    let escaped = |text: &str| {
        let json = serde_json::to_string(text).unwrap();
        json[1..json.len() - 1].to_owned()
    };
    let (real_sub, real_workspace) = (real(&sub), real(workspace.path()));
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(tool_calls(&[(
        "call_cd",
        "working_directory",
        r#"{"cd":"sub"}"#,
    )])));
    gateway.then(Scripted::Sse(tool_calls(&[(
        "call_read",
        "read",
        r#"{"file_path":"note.txt"}"#,
    )])));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    with_gate(&app, &engine, false).await;

    // cd：记下 realpath 并告诉模型，之后的调用在新目录里执行
    let first = text_turn(&engine, "session-cd", MODEL).await;
    let results = tool_results(&first);
    assert_eq!(results[0].0, real_sub);
    assert!(results[1].0.contains("inside sub"), "{}", results[1].0);
    assert_eq!(
        find(&first, "working-directory/change")["data"]["cwd"],
        real_sub
    );
    let notice = format!(
        "The working directory changed from {} to {}.",
        quoted(&workspace.path().to_string_lossy()),
        quoted(&real_sub)
    );
    let requests = gateway.requests.lock().unwrap().clone();
    assert!(requests[1].to_string().contains(&escaped(&notice)));

    // 目录不在了：退回会话的项目目录，提示放进插话，这一轮多走一步交给模型
    std::fs::remove_dir_all(&sub).unwrap();
    gateway.then(Scripted::Sse(text_reply("One.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Two.", "stop")));
    let second = text_turn(&engine, "session-cd", MODEL).await;
    let changes: Vec<&Value> = second
        .iter()
        .filter(|event| event["type"] == "working-directory/change")
        .map(|event| &event["data"]["cwd"])
        .collect();
    assert_eq!(changes, [&json!(real_workspace)]);
    let recovered = format!(
        "The working directory {} is unavailable. The working directory is now {}.",
        quoted(&real_sub),
        quoted(&real_workspace)
    );
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 5);
    assert!(requests[4].to_string().contains(&escaped(&recovered)));

    // 托管的 worktree 目录不在了：不退回，这一轮报错，不请求模型
    let worktree = home.path().join("worktrees").join("repo");
    std::fs::create_dir_all(&worktree).unwrap();
    engine
        .create("session-worktree", Some(&worktree.to_string_lossy()))
        .await
        .unwrap();
    std::fs::remove_dir_all(&worktree).unwrap();
    let third = text_turn(&engine, "session-worktree", MODEL).await;
    assert_eq!(
        third.last().unwrap()["data"]["reason"],
        json!({ "kind": "error", "error": { "message": format!("working-directory: directory does not exist: {}", quoted(&worktree.to_string_lossy())), "code": "UNKNOWN" } })
    );
    assert!(
        !third
            .iter()
            .any(|event| event["type"] == "working-directory/change")
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), 5);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn working_directory_calls_outside_a_turn_open_the_session_and_queue() {
    use ftai_agent::working_directory::DirectoryError;

    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let real = |path: &Path| std::fs::canonicalize(path).unwrap();
    for name in ["a", "b"] {
        std::fs::create_dir(workspace.path().join(name)).unwrap();
    }
    let (a, b) = (
        real(&workspace.path().join("a")),
        real(&workspace.path().join("b")),
    );
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let changes = |events: &[Value]| -> Vec<Value> {
        events
            .iter()
            .filter(|event| event["type"] == "working-directory/change")
            .map(|event| event["data"]["cwd"].clone())
            .collect()
    };

    // 还没发送过的会话（worktree 会话在发送前换目录）：自己取写句柄落盘。同时到达的两次按顺序执行，后一次从前一次的
    // 结果换起；两条提示都排进插话
    let session = engine
        .create("session-out", Some(&workspace.path().to_string_lossy()))
        .await
        .unwrap();
    let (first, second) = tokio::join!(
        engine.change_working_directory(&session, "a"),
        engine.change_working_directory(&session, "../b"),
    );
    assert_eq!((first.unwrap(), second.unwrap()), (a.clone(), b.clone()));
    let events = session.events_json();
    assert_eq!(changes(&events), [json!(a), json!(b)]);
    let quoted = |path: &Path| serde_json::to_string(&path.to_string_lossy()).unwrap();
    let notices: Vec<String> = session
        .inbox()
        .next_step
        .iter()
        .map(|message| message["content"][0]["text"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        notices,
        [
            format!(
                "The working directory changed from {} to {}.",
                quoted(workspace.path()),
                quoted(&a)
            ),
            format!(
                "The working directory changed from {} to {}.",
                quoted(&a),
                quoted(&b)
            ),
        ]
    );
    // 下一次发送在新目录里，提示随第一步交给模型
    gateway.then(Scripted::Sse(text_reply("Ok.", "stop")));
    text_turn(&engine, "session-out", MODEL).await;
    let request = gateway.requests.lock().unwrap()[0].to_string();
    let escaped = serde_json::to_string(&notices[1]).unwrap();
    assert!(
        request.contains(&escaped[1..escaped.len() - 1]),
        "{request}"
    );
    assert!(
        request
            .contains(&format!("Current working directory: {}.", quoted(&b)).replace('"', "\\\"")),
        "{request}"
    );

    // 路径不对：分得出的种类，什么都不记
    let before = session.events_json().len();
    let missing = engine
        .change_working_directory(&session, "nope")
        .await
        .unwrap_err();
    assert!(matches!(missing, DirectoryError::InvalidDirectory(_)));
    assert_eq!(
        missing.to_string(),
        r#"working-directory: directory does not exist: "nope""#
    );
    assert!(matches!(
        engine.change_working_directory(&session, "").await,
        Err(DirectoryError::InvalidDirectory(_))
    ));
    assert_eq!(session.events_json().len(), before);

    // 轮次外确认（终端起进程前）：目录还在时原样返回；不在了时退回项目目录并记下
    assert_eq!(engine.ensure_working_directory(&session).await.unwrap(), b);
    std::fs::remove_dir(&b).unwrap();
    assert_eq!(
        engine.ensure_working_directory(&session).await.unwrap(),
        real(workspace.path())
    );
    assert_eq!(
        changes(&session.events_json()).last().unwrap(),
        &json!(real(workspace.path()))
    );

    // 别的进程（0.12）正开着会话：打不开写，与目录不对分得开
    let other = tempfile::tempdir().unwrap();
    let (_other_app, other_engine) =
        self::engine(home.path(), other.path(), &url, ModelApi::OpenaiCompletions).await;
    let held = other_engine.session("session-out").unwrap().unwrap();
    let busy = other_engine
        .change_working_directory(&held, "a")
        .await
        .unwrap_err();
    let DirectoryError::NotWritable(error) = &busy else {
        panic!("{busy:?}");
    };
    assert!(error.is::<ftai_session::lock::AlreadyOwned>(), "{error:#}");
    assert!(matches!(
        other_engine.ensure_working_directory(&held).await,
        Err(DirectoryError::NotWritable(_))
    ));

    // 托管的 worktree 目录不在了：轮次外同样报错，不退回
    let worktree = home.path().join("worktrees").join("repo");
    std::fs::create_dir_all(&worktree).unwrap();
    let pinned = engine
        .create("session-pinned", Some(&worktree.to_string_lossy()))
        .await
        .unwrap();
    std::fs::remove_dir_all(&worktree).unwrap();
    assert!(matches!(
        engine.ensure_working_directory(&pinned).await,
        Err(DirectoryError::InvalidDirectory(_))
    ));
    assert!(changes(&pinned.events_json()).is_empty());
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
async fn steer_joins_the_next_step_and_queue_runs_its_own_turn() {
    if !has_bash() {
        eprintln!("skipped: put bash on PATH");
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(bash_call()));
    gateway.then(Scripted::Sse(text_reply("Steered.", "stop")));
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
    let session = engine.create("session-queue", None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt("session-queue"))
        .await
        .unwrap();

    // 等审批时插话、排队：都进队列，界面的队列看得到
    let approval = next_approval(&mut interactions).await;
    let id = "session-queue";
    turn::prompt(
        &engine,
        follow_up(id, "req-steer", "Also say bye", Mode::Steer),
    )
    .await
    .unwrap();
    turn::prompt(
        &engine,
        follow_up(id, "req-queue", "Then summarize", Mode::Queue),
    )
    .await
    .unwrap();
    let inbox = session.inbox();
    assert_eq!(inbox.next_step.len(), 1);
    assert_eq!(inbox.next_turn.len(), 1);
    assert_eq!(inbox.next_turn[0]["source"]["rpcId"], "req-queue");
    engine
        .interactions()
        .respond(&approval, Outcome::AllowedOnce);

    // 驱动一直跑到队列空了才回到空闲
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        user_messages(&events),
        [
            ("req-1".to_owned(), 1),
            ("req-steer".to_owned(), 1),
            ("req-queue".to_owned(), 2)
        ]
    );
    // 插话在第 1 轮第 2 步交给模型，跟在工具结果后面
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    let roles: Vec<&str> = requests[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["role"].as_str().unwrap())
        .collect();
    // 插话在第 2 步：运行环境没变、时间 10 分钟内注入过，只有它自己
    assert_eq!(
        roles,
        [
            "system",
            "user",
            "user",
            "user",
            "assistant",
            "tool",
            "user"
        ]
    );
    assert!(!session.inbox().has_pending());
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "turn/end")
        .map(|event| &event["data"]["reason"]["kind"])
        .collect();
    assert_eq!(ends, ["completed", "completed"]);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn cancel_keeps_the_queue_for_the_next_send() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(bash_call()));
    gateway.then(Scripted::Sse(text_reply("Queued.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Latest.", "stop")));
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
    let queued = session.inbox().next_turn[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        turn::update_queue(&engine, id, &queued, turn::QueueAction::Steer).unwrap(),
        Err(turn::QueueRejection::SteerUnavailable)
    );

    // 下一次发送：先跑排着的那条，再跑这一条
    let mut follow = session.follow(session.last_seq());
    let mut latest = prompt(id);
    latest.request_id = "req-latest".into();
    turn::prompt(&engine, latest).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        user_messages(&events),
        [("req-queue".to_owned(), 2), ("req-latest".to_owned(), 3)]
    );
    session_shapes::check(home.path());
}

/// 只留 `agent/inbox/spliced`、轮次与用户消息，看输入落在哪一边。
fn input_trail(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .filter_map(|event| {
            let data = &event["data"];
            match event["type"].as_str().unwrap() {
                "agent/inbox/spliced" => Some(format!(
                    "{} start={} removed={} inserted={}",
                    data["target"].as_str().unwrap(),
                    data["start"],
                    data["removedCount"].as_u64().unwrap_or(0),
                    data["inserted"].as_array().unwrap().len(),
                )),
                "turn/start" => Some(format!("turn/start {}", data["turn"])),
                "turn/end" => Some(format!(
                    "turn/end {} {}",
                    data["turn"],
                    data["reason"]["kind"].as_str().unwrap()
                )),
                "user/message" if data["source"]["kind"] == "user" => Some(format!(
                    "user {}",
                    data["source"]["rpcId"].as_str().unwrap()
                )),
                _ => None,
            }
        })
        .collect()
}

/// 下一次发送先发停下时留下的输入，两条都写进对话、各一次、id 不变。
async fn next_send_runs_the_parked_input_first(
    engine: &Arc<Engine>,
    session: &Arc<ftai_agent::engine::LiveSession>,
    parked: &str,
    gateway: &Gateway,
) {
    let parked_id = session.inbox().next_turn[0]["id"].clone();
    gateway.then(Scripted::Sse(text_reply("First.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Second.", "stop")));
    let mut follow = session.follow(session.last_seq());
    // 带上模型选择：停下的那次发送可能还没选过
    let mut next = prompt(&session.id);
    next.request_id = "req-next".into();
    turn::prompt(engine, next).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    let users: Vec<String> = user_messages(&events)
        .into_iter()
        .map(|(request, _)| request)
        .collect();
    assert_eq!(users, [parked, "req-next"]);
    assert!(events.iter().any(|event| event["type"] == "user/message"
        && event["data"]["source"]["kind"] == "user"
        && event["data"]["id"] == parked_id));
    assert!(!session.inbox().has_pending());
}

/// 停止落在取走之前（发送后驱动还没跑）：同 0.12 的 turn() 开头，这一轮不开，不记 turn/start 与 turn/end，输入留在队列。
#[tokio::test(flavor = "current_thread")]
async fn stop_before_the_input_is_claimed_leaves_it_queued() {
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
    let id = "session-stop-before";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(session.last_seq());
    // 单线程的运行时：deliver 与 cancel 之间不让出，驱动还没跑
    let content = vec![json!({ "type": "text", "text": "Stopped right away" })];
    let source = json!({ "kind": "user", "rpcId": "req-stopped" });
    turn::deliver(&engine, id, content, source).unwrap();
    turn::cancel(&engine, id).unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        input_trail(&events),
        ["next-turn start=0 removed=0 inserted=1"]
    );
    assert_eq!(session.inbox().next_turn.len(), 1);
    assert_eq!(gateway.requests.lock().unwrap().len(), 0);

    next_send_runs_the_parked_input_first(&engine, &session, "req-stopped", &gateway).await;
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

/// 停止落在取走之后、写进对话之前（0.12 在这里丢掉输入）：放回队列最前面，后来排的还在它后面；id 不变，没有写 user/message。
#[tokio::test]
async fn stop_after_the_claim_before_the_message_is_written_returns_it_to_the_queue() {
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
    let (reached, holding) = hold_pre_step(&app, 1);
    let id = "session-stop-claimed";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(session.last_seq());
    turn::prompt(&engine, prompt(id)).await.unwrap();
    reached.notified().await;
    assert!(!session.inbox().has_pending(), "the input has been claimed");
    turn::prompt(
        &engine,
        follow_up(id, "req-later", "Queued while preparing", Mode::Queue),
    )
    .await
    .unwrap();
    turn::cancel(&engine, id).unwrap();
    holding.store(false, std::sync::atomic::Ordering::SeqCst);
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        input_trail(&events),
        [
            "next-turn start=0 removed=0 inserted=1",
            "turn/start 1",
            "next-turn start=0 removed=1 inserted=0",
            // 准备期间排进来的
            "next-turn start=0 removed=0 inserted=1",
            // 放回最前面
            "next-turn start=0 removed=0 inserted=1",
            "turn/end 1 aborted",
        ]
    );
    let inbox = session.inbox();
    let queued: Vec<&str> = inbox
        .next_turn
        .iter()
        .map(|message| message["source"]["rpcId"].as_str().unwrap())
        .collect();
    assert_eq!(queued, ["req-1", "req-later"]);
    assert_eq!(gateway.requests.lock().unwrap().len(), 0);

    // 下一次发送：先发放回的，再发原来排着的，最后是这一条
    gateway.then(Scripted::Sse(text_reply("One.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Two.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Three.", "stop")));
    let claimed_id = inbox.next_turn[0]["id"].clone();
    let mut follow = session.follow(session.last_seq());
    turn::prompt(&engine, follow_up(id, "req-next", "Next one", Mode::Queue))
        .await
        .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        user_messages(&events),
        [
            ("req-1".to_owned(), 2),
            ("req-later".to_owned(), 3),
            ("req-next".to_owned(), 4)
        ]
    );
    assert!(
        events
            .iter()
            .any(|event| event["type"] == "user/message" && event["data"]["id"] == claimed_id)
    );
    session_shapes::check(home.path());
}

/// 插话取走之后、写进对话之前停止：这一轮已经结束，放回排队，同取消之后发来的插话。
#[tokio::test]
async fn stop_after_a_steer_is_claimed_returns_it_to_the_queue() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(bash_call()));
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
    let mut follow = session.follow(session.last_seq());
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
    follow_until_idle(&mut follow).await;
    let inbox = session.inbox();
    assert!(inbox.next_step.is_empty());
    assert_eq!(inbox.next_turn.len(), 1);
    assert_eq!(inbox.next_turn[0]["source"]["rpcId"], "req-steer");
    session_shapes::check(home.path());
}

/// 停止落在写进对话之后（等模型时）：输入留在对话里，队列是空的。
#[tokio::test]
async fn stop_after_the_message_is_written_keeps_it_in_the_conversation() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Stall(String::new()));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let id = "session-stop-written";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(session.last_seq());
    turn::prompt(&engine, prompt(id)).await.unwrap();
    while gateway.requests.lock().unwrap().is_empty() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    turn::cancel(&engine, id).unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        input_trail(&events),
        [
            "next-turn start=0 removed=0 inserted=1",
            "turn/start 1",
            "next-turn start=0 removed=1 inserted=0",
            "user req-1",
            "turn/end 1 aborted",
        ]
    );
    assert!(!session.inbox().has_pending());
    session_shapes::check(home.path());
}

#[tokio::test]
async fn removing_a_queued_prompt_records_a_cancellation() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(bash_call()));
    gateway.then(Scripted::Sse(text_reply("Steered.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    ask_before_bash(&app);
    let mut interactions = engine.interactions().watch();
    let id = "session-remove";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt(id)).await.unwrap();
    let approval = next_approval(&mut interactions).await;
    turn::prompt(&engine, follow_up(id, "req-a", "First queued", Mode::Queue))
        .await
        .unwrap();
    turn::prompt(
        &engine,
        follow_up(id, "req-b", "Second queued", Mode::Queue),
    )
    .await
    .unwrap();
    // 排队的转成插话（运行中可用），另一条删掉
    let inbox = session.inbox();
    let (a, b) = (
        inbox.next_turn[0]["id"].as_str().unwrap().to_owned(),
        inbox.next_turn[1]["id"].as_str().unwrap().to_owned(),
    );
    turn::update_queue(&engine, id, &a, turn::QueueAction::Steer)
        .unwrap()
        .unwrap();
    turn::update_queue(&engine, id, &b, turn::QueueAction::Remove)
        .unwrap()
        .unwrap();
    let inbox = session.inbox();
    assert_eq!(inbox.next_step.len(), 1);
    assert!(inbox.next_turn.is_empty());
    engine.interactions().respond(&approval, Outcome::Rejected);
    let events = events_of(&follow_until_idle(&mut follow).await);
    let splices: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "agent/inbox/spliced")
        .map(|event| &event["data"])
        .collect();
    // 删除记 canceled；认领不记
    let removed: Vec<&&Value> = splices
        .iter()
        .filter(|splice| splice["outcome"] == "canceled")
        .collect();
    assert_eq!(removed.len(), 2, "steer moves the item, remove drops it");
    assert_eq!(
        user_messages(&events),
        [("req-1".to_owned(), 1), ("req-a".to_owned(), 1)]
    );
    session_shapes::check(home.path());
}

/// 一段回复：依次调用 `ask_user_question`，参数各给原文。
fn ask_calls(calls: &[(&str, &str)]) -> String {
    let tool_calls: Vec<Value> = calls
        .iter()
        .enumerate()
        .map(|(index, (id, arguments))| json!({ "index": index, "id": id, "function": { "name": "ask_user_question", "arguments": arguments } }))
        .collect();
    sse(&[
        json!({ "choices": [{ "delta": { "tool_calls": tool_calls } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ])
}

async fn next_question(
    interactions: &mut tokio::sync::mpsc::UnboundedReceiver<InteractionItem>,
) -> (String, String, Vec<Question>) {
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), interactions.recv())
            .await
            .unwrap()
            .unwrap();
        if let InteractionItem::Question {
            id,
            call_id,
            questions,
            ..
        } = item
        {
            return (id, call_id, questions);
        }
    }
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

/// 宿主正常退出之前：等着回答的提问撤回并记 `ASK_ABORTED`，这一轮记 interrupted，排着的消息留在队列、不再开新的轮次。
#[tokio::test]
async fn stopping_for_exit_closes_the_waiting_turn() {
    const ARGS: &str = r#"{"questions":[{"id":"color","question":"Which color?"}]}"#;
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
    let mut interactions = engine.interactions().watch();
    let session = engine.create("session-exit", None).await.unwrap();
    gateway.then(Scripted::Sse(ask_calls(&[("call_q", ARGS)])));
    let mut asking = prompt("session-exit");
    asking.request_id = "req-1".into();
    asking.texts = vec!["Ask me".into()];
    turn::prompt(&engine, asking).await.unwrap();
    let (id, ..) = next_question(&mut interactions).await;
    let mut queued = prompt("session-exit");
    queued.request_id = "req-2".into();
    queued.setup = None;
    queued.texts = vec!["Next".into()];
    turn::prompt(&engine, queued).await.unwrap();

    turn::stop_for_exit(&engine).await;

    let InteractionItem::Resolved { id: withdrawn } = interactions.recv().await.unwrap() else {
        panic!("expected withdrawal")
    };
    assert_eq!(withdrawn, id);
    let events = session.events_json();
    assert_eq!(
        tool_results(&events),
        [(
            "Error: ask_user_question was aborted before the user answered".to_owned(),
            json!({ "name": "UserQuestionError", "code": "ASK_ABORTED" })
        )]
    );
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "turn/end")
        .collect();
    assert_eq!(ends.len(), 1, "no new turn starts: {events:?}");
    assert_eq!(ends[0]["data"]["reason"], json!({ "kind": "interrupted" }));
    assert_eq!(gateway.requests.lock().unwrap().len(), 1);
    assert!(!session.running());
    session_shapes::check(home.path());
}

#[tokio::test]
async fn ask_user_question_waits_for_the_answer() {
    const ARGS: &str = r#"{"questions":[{"id":"color","header":"Color","question":"Which color?","options":[{"label":"Red","description":"Warm","extra":1},{"label":"Blue"}],"multi_select":true}]}"#;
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
    let mut interactions = engine.interactions().watch();
    let session = engine.create("session-ask", None).await.unwrap();
    let ask = |request: &str| {
        let mut prompt = prompt("session-ask");
        prompt.request_id = request.into();
        prompt.texts = vec!["Ask me".into()];
        let engine = engine.clone();
        async move { turn::prompt(&engine, prompt).await.unwrap() }
    };
    let from = || session.follow(session.events_json().len() as i64 - 1);

    // 回答：问题按界面的形状推出去（multiSelect、选项去掉多余字段），回答以紧凑 JSON 交给模型
    gateway.then(Scripted::Sse(ask_calls(&[("call_q1", ARGS)])));
    let mut follow = from();
    ask("req-1").await;
    let (id, call_id, questions) = next_question(&mut interactions).await;
    assert_eq!(call_id, "call_q1");
    assert_eq!(
        serde_json::to_value(&questions).unwrap(),
        json!([{ "id": "color", "question": "Which color?", "header": "Color", "options": [{ "label": "Red", "description": "Warm" }, { "label": "Blue" }], "multiSelect": true }])
    );
    let answers = vec![Answer {
        id: "color".into(),
        selected: vec!["Red".into(), "Blue".into()],
        custom: Some("both, \"really\"".into()),
    }];
    assert!(engine.interactions().answer(&id, Some(answers)));
    let events = events_of(&follow_until_idle(&mut follow).await);
    let answered =
        r#"{"answers":[{"id":"color","selected":["Red","Blue"],"custom":"both, \"really\""}]}"#;
    assert_eq!(tool_results(&events), [(answered.to_owned(), Value::Null)]);
    assert!(!kinds_of(&events).contains(&"approval/asked".to_owned()));
    let last = gateway.requests.lock().unwrap().last().unwrap().clone();
    assert_eq!(
        last["messages"].as_array().unwrap().last().unwrap(),
        &json!({ "role": "tool", "content": answered, "tool_call_id": "call_q1" })
    );

    // 关掉：记成 ASK_CANCELLED，这一轮照常继续
    gateway.then(Scripted::Sse(ask_calls(&[("call_q2", ARGS)])));
    let mut follow = from();
    ask("req-2").await;
    let (id, ..) = next_question(&mut interactions).await;
    assert!(engine.interactions().answer(&id, None));
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        tool_results(&events),
        [(
            "Error: The user dismissed the question.".to_owned(),
            json!({ "name": "UserQuestionError", "code": "ASK_CANCELLED" })
        )]
    );
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"],
        json!({ "kind": "completed" })
    );

    // 参数不合法与空的问题表：不打扰用户，直接失败（文本同 0.12）
    gateway.then(Scripted::Sse(ask_calls(&[
        ("call_q3", "{}"),
        ("call_q4", r#"{"questions":[]}"#),
    ])));
    let mut follow = from();
    ask("req-3").await;
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        tool_results(&events),
        [
            (
                "Error: invalid arguments: missing required property \"questions\"".to_owned(),
                json!({ "name": "ToolArgsError", "code": "INVALID_ARGS" })
            ),
            (
                "Error: ask_user_question requires at least one question".to_owned(),
                json!({ "name": "UserQuestionError", "code": "EMPTY_QUESTIONS" })
            ),
        ]
    );

    // 等回答时停止：记成 ASK_ABORTED（同 0.12），卡片撤回，这一轮以用户中止结束
    gateway.then(Scripted::Sse(ask_calls(&[("call_q5", ARGS)])));
    let mut follow = from();
    ask("req-4").await;
    let (id, ..) = next_question(&mut interactions).await;
    turn::cancel(&engine, "session-ask").unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    let InteractionItem::Resolved { id: withdrawn } = interactions.recv().await.unwrap() else {
        panic!("expected withdrawal")
    };
    assert_eq!(withdrawn, id);
    assert_eq!(
        tool_results(&events),
        [(
            "Error: ask_user_question was aborted before the user answered".to_owned(),
            json!({ "name": "UserQuestionError", "code": "ASK_ABORTED" })
        )]
    );
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "user" } })
    );
    assert!(
        !engine.interactions().answer(&id, None),
        "already withdrawn"
    );

    // 没有界面在应答
    drop(interactions);
    gateway.then(Scripted::Sse(ask_calls(&[("call_q6", ARGS)])));
    let mut follow = from();
    ask("req-5").await;
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        tool_results(&events),
        [(
            "Error: no user-questions answerer accepted the request".to_owned(),
            json!({ "name": "UserQuestionError", "code": "NO_PROVIDER" })
        )]
    );
    session_shapes::check(home.path());
}

fn kinds_of(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .map(|event| event["type"].as_str().unwrap().to_owned())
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

/// 请求里的消息（角色与正文前 40 个字符）。
fn outline(request: &Value) -> Vec<(String, String)> {
    request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| {
            let text = message["content"].as_str().unwrap_or_default();
            (
                message["role"].as_str().unwrap().to_owned(),
                text.chars().take(40).collect(),
            )
        })
        .collect()
}

const PREAMBLE_START: &str = "This is an automatically generated";

#[tokio::test]
async fn pressure_compacts_the_oldest_turn_before_the_step() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    for reply in ["First.", "Second.", "Summary of the first turn.", "Third."] {
        gateway.then(Scripted::Sse(text_reply(reply, "stop")));
    }
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 每句约 2 万 token：第二轮开始前还在阈值以下，第三轮开始前超过
    let big = |label: &str| format!("{label} {}", "x".repeat(80_000));
    say(&engine, "session-pressure", SMALL_MODEL, &big("one")).await;
    let second = say(&engine, "session-pressure", SMALL_MODEL, &big("two")).await;
    assert!(!kinds_of(&second).contains(&"compaction/start".to_owned()));
    let third = say(&engine, "session-pressure", SMALL_MODEL, "three").await;
    assert_eq!(
        kinds_of(&third)[..9],
        [
            "agent/inbox/spliced",
            "turn/start",
            "agent/inbox/spliced",
            "compaction/start",
            "compaction/summary",
            "user/message",
            "compaction/end",
            "step/start",
            "user/message",
        ]
        .map(String::from)
    );
    let start = &find(&third, "compaction/start")["data"];
    assert_eq!(start["turn"], 3);
    let summary = &find(&third, "compaction/summary")["data"];
    assert_eq!(summary["compactionId"], start["compactionId"]);
    assert_eq!(
        summary["summary"],
        json!([{ "type": "text", "text": "Summary of the first turn." }])
    );
    assert_eq!(summary["provider"], "ftai");
    assert_eq!(summary["model"], SMALL_MODEL);
    assert_eq!(summary["maxTokens"], 65_536);
    assert_eq!(summary["llmStreamCall"], true);
    // 压掉第一轮：开头的系统提示之后，到第二轮的用户消息之前（保留的尾部至少 16000 token）
    let shadowed: Vec<u64> = summary["shadowedSeqs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|seq| seq.as_u64().unwrap())
        .collect();
    assert_eq!(summary["shadowedRange"]["start"], shadowed[0]);
    assert_eq!(summary["shadowedRange"]["end"], *shadowed.last().unwrap());
    let checkpoint = third
        .iter()
        .find(|event| event["type"] == "user/message" && event["surfaceOp"]["op"] == "replace")
        .unwrap();
    assert_eq!(checkpoint["surfaceOp"]["startSeq"], shadowed[0]);
    assert_eq!(
        checkpoint["data"]["source"],
        json!({ "kind": "compact-checkpoint", "compactionId": start["compactionId"] })
    );
    let end = &find(&third, "compaction/end")["data"];
    assert_eq!(
        end,
        &json!({ "compactionId": start["compactionId"], "turn": 3 })
    );
    // 表层换过：这一轮的请求头标明新的请求系列
    assert_eq!(find(&third, "request/header")["data"]["reason"], "series");

    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 4);
    // 摘要请求：系统提示、第一轮的全部消息、压缩指令；工具取请求头的，输出上限按 65536 裁
    let summarize = &requests[2];
    let messages = outline(summarize);
    assert_eq!(messages[0].0, "system");
    assert_eq!(
        messages[1],
        ("user".into(), format!("one {}", "x".repeat(36)))
    );
    assert_eq!(
        messages[messages.len() - 2],
        ("assistant".into(), "First.".into())
    );
    assert!(
        messages
            .last()
            .unwrap()
            .1
            .starts_with("You are now acting as a compaction")
    );
    assert!(!messages.iter().any(|message| message.1.starts_with("two ")));
    assert_eq!(summarize["tools"], requests[1]["tools"]);
    assert_eq!(summarize["reasoning_effort"], "medium");
    assert_eq!(summarize["max_tokens"], 65_536);
    // 这一轮的请求：检查点在系统提示之后，第二轮原样保留
    let messages = outline(&requests[3]);
    assert_eq!(messages[1].0, "user");
    assert!(messages[1].1.starts_with(PREAMBLE_START));
    assert_eq!(
        messages[2],
        ("user".into(), format!("two {}", "x".repeat(36)))
    );
    let checkpoint_text = requests[3]["messages"][1]["content"].as_str().unwrap();
    assert!(checkpoint_text.ends_with(
        "without acknowledging this checkpoint.\n\n<compacted-summary>Summary of the first turn.</compacted-summary>"
    ));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn context_overflow_compacts_and_resends_the_request() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("First.", "stop")));
    gateway.then(Scripted::Error(
        400,
        r#"{"error":{"message":"This model's maximum context length is 131072 tokens. However, you requested 140000 tokens."}}"#.into(),
    ));
    gateway.then(Scripted::Sse(text_reply("Summary.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Second.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    say(
        &engine,
        "session-overflow",
        MODEL,
        &"long question ".repeat(300),
    )
    .await;
    let second = say(&engine, "session-overflow", MODEL, "again").await;
    // 失败的那次只记 assistant/attempt，不记重试事件；压缩后重发（之前的运行环境快照被压掉了，补一份新的），最后正常结束
    let kinds = kinds_of(&second);
    let attempt = kinds
        .iter()
        .position(|kind| kind == "assistant/attempt")
        .unwrap();
    assert_eq!(
        kinds[attempt..],
        [
            "assistant/attempt",
            "compaction/start",
            "compaction/summary",
            "user/message",
            "compaction/end",
            "user/message",
            "request/header",
            "assistant/message",
            "step/end",
            "turn/end",
        ]
        .map(String::from)
    );
    assert!(!kinds.contains(&"llm/retry".to_owned()));
    assert_eq!(find(&second, "compaction/start")["data"]["turn"], 2);
    assert_eq!(
        second.last().unwrap()["data"]["reason"],
        json!({ "kind": "completed" })
    );
    // 溢出时不看保留：只留最后一个节点（这一轮的用户消息），之后是新的运行环境快照
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 4);
    let resent = outline(&requests[3]);
    assert_eq!(resent[0].0, "system");
    assert!(resent[1].1.starts_with(PREAMBLE_START));
    assert_eq!(resent[2], ("user".into(), "again".into()));
    assert!(
        resent[3].1.starts_with("Current runtime context."),
        "{resent:?}"
    );
    assert_eq!(resent.len(), 4);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn manual_compaction_records_the_command() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("First.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Summary.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Summary again.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 空会话：没有可压的
    engine.create("session-empty", None).await.unwrap();
    let empty = compaction::compact_now(&engine, "session-empty")
        .await
        .unwrap();
    assert_eq!(
        (empty.kind, empty.text.as_str()),
        ("success", "No compactable history yet.")
    );

    say(
        &engine,
        "session-manual",
        MODEL,
        &"long question ".repeat(300),
    )
    .await;
    let session = engine.session("session-manual").unwrap().unwrap();
    let before = session.events_json().len();
    let outcome = compaction::compact_now(&engine, "session-manual")
        .await
        .unwrap();
    assert_eq!(outcome.kind, "success");
    assert!(
        outcome.text.starts_with("Compacted 3 history items (~"),
        "{}",
        outcome.text
    );
    let events = session.events_json()[before..].to_vec();
    assert_eq!(
        kinds_of(&events),
        [
            "command/run",
            "compaction/start",
            "compaction/summary",
            "user/message",
            "compaction/end",
            "command/done",
        ]
        .map(String::from)
    );
    let run = &events[0]["data"];
    assert_eq!(run["name"], "compact");
    assert_eq!(run["args"], "");
    assert_eq!(run["source"], json!({ "kind": "user" }));
    assert_eq!(events[1]["data"]["turn"], Value::Null);
    assert_eq!(events[1]["data"]["sourceCommandId"], run["commandId"]);
    assert_eq!(
        events[3]["data"]["source"]["sourceCommandId"],
        run["commandId"]
    );
    let done = &events[5]["data"];
    assert_eq!(done["commandId"], run["commandId"]);
    assert_eq!(done["sourceEventSeq"], events[2]["seq"]);
    assert_eq!(outcome.source_event_seq, events[2]["seq"].as_u64());

    // 再压一次：只剩检查点可压，摘要不比它短，失败记在日志里
    let again = compaction::compact_now(&engine, "session-manual")
        .await
        .unwrap();
    assert_eq!(again.kind, "error");
    assert_eq!(
        again.text,
        "Compaction could not produce a useful summary. The attempt is recorded in the session log."
    );
    let end = session
        .events_json()
        .into_iter()
        .rev()
        .find(|event| event["type"] == "compaction/end")
        .unwrap();
    assert!(
        end["data"]["error"]
            .as_str()
            .unwrap()
            .starts_with("summary is not smaller")
    );
    // 摘要请求的消息：系统提示、被压的三个节点、压缩指令
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(outline(&requests[1]).len(), 5);
    session_shapes::check(home.path());
}

/// 摘要回复的全部写法（`session_shapes::check` 据此核对）：`rawOutput` 是完整的回复，推理与工具调用只留在这里，不进摘要和
/// 检查点；用量原样记下，摘要请求复用前缀缓存时带 `cacheReadTokens`。
#[tokio::test]
async fn compaction_records_the_raw_summary_reply_and_its_usage() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("First.", "stop")));
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "reasoning_content": "Weigh what to keep." } }] }),
        json!({ "choices": [{ "delta": { "content": "Summary." } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "function": { "name": "bash", "arguments": "{\"description\":\"Say hi\",\"command\":\"echo hi\"}" } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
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
            {
                "type": "tool-call",
                "id": "call_1",
                "name": "bash",
                "arguments": "{\"description\":\"Say hi\",\"command\":\"echo hi\"}",
            },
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
    assert!(!checkpoint.contains("call_1"));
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

#[tokio::test]
async fn file_tools_change_files_without_asking_after_a_read() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join("old.txt"), "keep\n").unwrap();
    let (url, gateway) = start_gateway().await;
    // 没读过就覆盖已有文件被拒绝；新建、改刚写的文件不用先读
    gateway.then(Scripted::Sse(tool_calls(&[(
        "call_clobber",
        "write",
        r#"{"file_path":"old.txt","content":"x"}"#,
    )])));
    gateway.then(Scripted::Sse(tool_calls(&[(
        "call_create",
        "write",
        r#"{"file_path":"new.txt","content":"one\ntwo\n"}"#,
    )])));
    gateway.then(Scripted::Sse(tool_calls(&[(
        "call_edit",
        "edit",
        r#"{"file_path":"new.txt","old_string":"two","new_string":"three"}"#,
    )])));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let mut interactions = engine.interactions().watch();

    let events = preset_turn(&engine, "session-fs", "workspace-write").await;
    // 工作区里改文件不用审批（沙箱围住写入）
    assert!(events.iter().all(|event| event["type"] != "approval/asked"));
    assert!(interactions.try_recv().is_err(), "no card was shown");
    let results = tool_results(&events);
    let shown = |name: &str| {
        dunce::canonicalize(workspace.path())
            .unwrap()
            .join(name)
            .to_string_lossy()
            .into_owned()
    };
    let old = workspace
        .path()
        .join("old.txt")
        .to_string_lossy()
        .into_owned();
    assert_eq!(
        results[0],
        (
            format!(
                "Error: cannot modify \"{old}\": file has not been read — read the file, then retry"
            ),
            json!({ "name": "FsError", "code": "FS_NOT_OBSERVED" })
        )
    );
    assert_eq!(
        results[1].0,
        format!(
            "<path>{}</path>\n<type>file</type>\n<content>\nCreated file\n</content>",
            shown("new.txt")
        )
    );
    assert_eq!(
        results[2].0,
        format!(
            "The file {} has been updated successfully.",
            shown("new.txt")
        )
    );
    assert_eq!(
        std::fs::read_to_string(workspace.path().join("old.txt")).unwrap(),
        "keep\n"
    );
    assert_eq!(
        std::fs::read_to_string(workspace.path().join("new.txt")).unwrap(),
        "one\nthree\n"
    );
    let metas: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool/result")
        .map(|event| &event["data"]["meta"])
        .collect();
    assert_eq!(
        *metas[1],
        json!({ "operation": "create", "path": shown("new.txt"), "diffs": [] })
    );
    assert_eq!(
        *metas[2],
        json!({ "path": shown("new.txt"), "diffs": [{ "path": shown("new.txt"), "oldText": "one\ntwo", "newText": "one\nthree" }] })
    );
    // 三个工具的用法段在系统提示里（tool:write 已合并先读后改与 edit 优先指引，不再重复 tool:edit）
    let requests = gateway.requests.lock().unwrap().clone();
    let system = requests[0]["messages"][0]["content"].as_str().unwrap();
    assert!(
        system.contains("Use the read tool — not shell commands like cat — to inspect text files.")
    );
    assert!(system.contains("Read an existing file before modifying it with write or edit (modifying an unread file is rejected), unless you created or modified it earlier in this session. Prefer edit over write for targeted changes to existing files."));
    assert!(!system.contains("editing a file you have not read is rejected"));
    session_shapes::check(home.path());
}

/// 测试注册的工具：时限 50 毫秒、一直不结束的 `slow`，与输出远超 12500 个 token 的 `flood`。
struct SlowTool;

impl ToolExecutor for SlowTool {
    fn execute(
        &self,
        _exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        futures::future::pending().boxed()
    }

    fn timeout(&self) -> Option<Duration> {
        Some(Duration::from_millis(50))
    }
}

struct FloodTool;

impl ToolExecutor for FloodTool {
    fn execute(
        &self,
        _exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        async { ToolResult::ok(format!("{}{}", "a".repeat(30_000), "z".repeat(30_000))) }.boxed()
    }
}

#[tokio::test]
async fn slow_calls_time_out_and_long_results_spill() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let spill_base = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join("notes.md"), "hi\n").unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(tool_calls(&[
        ("call_slow", "slow", "{}"),
        ("call_flood", "flood", "{}"),
        ("call_glob", "glob", "{\"pattern\":\"*.md\"}"),
    ])));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(SPILL, SpillStore::new(spill_base.path().to_path_buf()))
        .unwrap();
    let scope = app.context().child("limits");
    for (name, executor) in [
        ("slow", Arc::new(SlowTool) as Arc<dyn ToolExecutor>),
        ("flood", Arc::new(FloodTool)),
    ] {
        let schema = ToolSchema {
            name: name.into(),
            description: "Test.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
        };
        let tool = Tool {
            schema,
            executor,
            needs_approval: false,
        };
        engine.registry().register(&scope, None, tool).unwrap();
    }
    let events = text_turn(&engine, "session-limits", MODEL).await;
    let results: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool/result")
        .map(|event| &event["data"])
        .collect();
    // 到时丢掉执行，记作超时（0.12 的 `tool-call-timeout-policy`）
    assert_eq!(
        results[0]["message"]["content"][0]["text"],
        "Error: tool call timed out after 50ms"
    );
    assert_eq!(
        results[0]["error"],
        json!({ "name": "ToolTimeoutError", "code": "TOOL_TIMEOUT" })
    );
    // 超长的结果：模型看到头尾与存放位置，完整文本在溢出存储里
    let bounded = results[1]["message"]["content"][0]["text"]
        .as_str()
        .unwrap();
    assert!(bounded.starts_with("aaaa"));
    assert!(bounded.contains("aaaa\n\n[...]\n\nzzzz"));
    let locator = bounded
        .split_once("Full formatted result stored at: ")
        .unwrap()
        .1
        .split_once(". Use read with offset/limit, or grep this path to search within it.)")
        .unwrap()
        .0;
    assert!(locator.starts_with(&*spill_base.path().to_string_lossy()));
    assert!(locator.ends_with("-flood.txt"));
    assert_eq!(
        std::fs::read_to_string(locator).unwrap(),
        format!("{}{}", "a".repeat(30_000), "z".repeat(30_000))
    );
    let requests = gateway.requests.lock().unwrap().clone();
    let messages = requests[1]["messages"].as_array().unwrap();
    assert_eq!(messages[messages.len() - 2]["content"], bounded);
    // glob 经轮次执行：按会话的工作目录，结果带搜索卡片的 meta
    assert_eq!(results[2]["message"]["content"][0]["text"], "notes.md");
    assert_eq!(
        results[2]["meta"],
        json!({ "shape": "paths", "paths": ["notes.md"], "truncated": false, "total": 1 })
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn reading_the_working_directory_takes_no_lock_and_follows_the_writer() {
    use ftai_agent::working_directory::DirectoryError;

    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let real = |path: &Path| std::fs::canonicalize(path).unwrap();
    for name in ["a", "b"] {
        std::fs::create_dir(workspace.path().join(name)).unwrap();
    }
    let (a, b) = (
        real(&workspace.path().join("a")),
        real(&workspace.path().join("b")),
    );
    let (url, _gateway) = start_gateway().await;
    // 持有会话的一方（扮演并存期的 0.12）与终端所在的宿主，同一个数据目录
    let (_app, writer) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let other = tempfile::tempdir().unwrap();
    let (_other_app, reader) =
        self::engine(home.path(), other.path(), &url, ModelApi::OpenaiCompletions).await;
    let held = writer
        .create("session-read", Some(&workspace.path().to_string_lossy()))
        .await
        .unwrap();
    writer.change_working_directory(&held, "a").await.unwrap();
    let seen = reader.session("session-read").unwrap().unwrap();
    assert_eq!(reader.resolve_working_directory(&seen).await.unwrap(), a);

    // 写方又换了目录：读的一方每次从磁盘现读，拿到新目录（它内存里缓存的还是旧的）
    writer
        .change_working_directory(&held, "../b")
        .await
        .unwrap();
    assert_eq!(reader.resolve_working_directory(&seen).await.unwrap(), b);
    assert_eq!(reader.working_directory(&seen), a);
    // 写锁在写方手里：要写的确认拿不到，只读地取照样拿得到
    assert!(matches!(
        reader.ensure_working_directory(&seen).await,
        Err(DirectoryError::NotWritable(_))
    ));

    // 目录不在了：两边都给退回后的项目目录，不记任何变化；写方下一次确认时记下并告诉模型
    std::fs::remove_dir(&b).unwrap();
    let before = held.events_json().len();
    let project = real(workspace.path());
    assert_eq!(
        reader.resolve_working_directory(&seen).await.unwrap(),
        project
    );
    assert_eq!(
        writer.resolve_working_directory(&held).await.unwrap(),
        project
    );
    assert_eq!(held.events_json().len(), before);
    assert_eq!(
        writer.ensure_working_directory(&held).await.unwrap(),
        project
    );
    let last = held
        .events_json()
        .into_iter()
        .rev()
        .find(|event| event["type"] == "working-directory/change")
        .unwrap();
    assert_eq!(last["data"]["cwd"], json!(project));
    assert_eq!(held.inbox().next_step.len(), 3);

    // 托管的 worktree 目录不在了：同样报错，不退回
    let worktree = home.path().join("worktrees").join("repo");
    std::fs::create_dir_all(&worktree).unwrap();
    let pinned = writer
        .create("session-pinned", Some(&worktree.to_string_lossy()))
        .await
        .unwrap();
    std::fs::remove_dir_all(&worktree).unwrap();
    assert!(matches!(
        reader.resolve_working_directory(&pinned).await,
        Err(DirectoryError::InvalidDirectory(_))
    ));

    // 会话日志读不出来：分得出的种类
    let log = ftai_session::paths::session_dir(
        &home.path().join("sessions"),
        Some(&workspace.path().to_string_lossy()),
        "session-read",
    )
    .join(ftai_session::paths::LOG_FILE);
    std::fs::write(&log, b"not a session log").unwrap();
    let unreadable = reader.resolve_working_directory(&seen).await;
    assert!(
        matches!(unreadable, Err(DirectoryError::Unreadable(_))),
        "{unreadable:?}"
    );
}

#[tokio::test]
async fn background_jobs_wake_an_idle_session_when_they_finish() {
    if !has_bash() {
        eprintln!("skipped: put bash on PATH");
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(tool_calls(&[(
        "call_bg",
        "bash",
        r#"{"description":"Wait a bit","command":"sleep 1; echo late","run_in_background":true}"#,
    )])));
    gateway.then(Scripted::Sse(text_reply("Started.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let mut interactions = engine.interactions().watch();
    let approver = engine.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = item {
                approver.interactions().respond(&id, Outcome::AllowedOnce);
            }
        }
    });

    let first = text_turn(&engine, "session-jobs", MODEL).await;
    let started = tool_results(&first);
    assert!(
        started[0].0.starts_with("started background job bash-"),
        "{}",
        started[0].0
    );
    let id = started[0]
        .0
        .trim_start_matches("started background job ")
        .to_owned();

    // 任务还在跑：会话空闲着也不卸下
    assert!(
        engine
            .unload_idle(std::time::Instant::now() + ftai_agent::engine::IDLE_UNLOAD * 2)
            .is_empty()
    );
    // 会话空闲时任务结束：结束通知作为一条消息开始新的一轮
    let session = engine.session("session-jobs").unwrap().unwrap();
    let mut follow = session.follow(session.last_seq());
    let second = events_of(&follow_until_idle(&mut follow).await);
    let notice = format!(
        "background job {id} (bash: sleep 1; echo late) finished [status: completed, exit code: 0]. Read its output with job_output."
    );
    let message = second
        .iter()
        .find(|event| event["type"] == "user/message")
        .unwrap();
    assert_eq!(message["data"]["content"][0]["text"], notice);
    assert_eq!(
        message["data"]["source"],
        json!({ "kind": "tool-jobs", "form": "notice", "summary": "bash sleep 1; echo late [status: completed, exit code: 0]" })
    );
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert!(requests[2].to_string().contains(&notice));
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

/// 不收图的模型：发送不被拒，`user/message` 里照存引用，请求里只有文字占位；换到收图的模型后图片照常发出。
#[tokio::test]
async fn images_sent_to_a_text_only_model_become_placeholders() {
    use base64::Engine as _;
    use ftai_agent::turn::PromptAttachment;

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
    app.context()
        .get(LLM)
        .unwrap()
        .register(
            &app.context().child("plain-route"),
            ModelRoute {
                provider: "plain".into(),
                display_name: "Plain".into(),
                models: vec![ModelSpec {
                    id: "text-only".into(),
                    name: "text-only".into(),
                    api: ModelApi::OpenaiCompletions,
                    context_window: 100_000,
                    max_output_tokens: 8_192,
                    reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                    images: false,
                    hidden: false,
                    reserve_output: false,
                    compat: None,
                }],
            },
            Arc::new(GatewayRoute(url.clone())),
        )
        .unwrap();
    let id = "session-text-only";
    let session = engine.create(id, None).await.unwrap();
    let mut png = Vec::new();
    image::RgbImage::from_fn(6, 4, |x, y| image::Rgb([x as u8 * 40, y as u8 * 60, 9]))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&png);

    gateway.then(Scripted::Sse(text_reply("看不到图", "stop")));
    let mut sent = Prompt {
        request_id: "req-1".into(),
        attachments: vec![PromptAttachment::Image {
            media_type: "image/png".into(),
            data: encoded.clone(),
            name: Some("shot.png".into()),
        }],
        ..prompt(id)
    };
    sent.setup.as_mut().unwrap().provider = "plain".into();
    sent.setup.as_mut().unwrap().model = "text-only".into();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, sent).await.unwrap();
    follow_until_idle(&mut follow).await;
    let events = session.events_json();
    let message = events
        .iter()
        .find(|event| {
            event["type"] == "user/message" && event["data"]["source"]["rpcId"] == "req-1"
        })
        .unwrap();
    assert_eq!(message["data"]["content"][1]["type"], "image");
    let request = gateway.requests.lock().unwrap().last().unwrap().to_string();
    assert!(
        request.contains("image omitted because this model accepts text only"),
        "{request}"
    );
    assert!(!request.contains(&encoded), "{request}");

    gateway.then(Scripted::Sse(text_reply("看到了", "stop")));
    let mut follow = session.follow(-1);
    turn::prompt(
        &engine,
        Prompt {
            request_id: "req-2".into(),
            ..prompt(id)
        },
    )
    .await
    .unwrap();
    follow_until_idle(&mut follow).await;
    let request = gateway.requests.lock().unwrap().last().unwrap().to_string();
    assert!(
        request.contains(&format!("data:image/png;base64,{encoded}")),
        "{request}"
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

/// 测试注册的截图工具（同 0.12 的 browser 截图）：当前模型收图时把图片存进附件服务、放进结果，不收时换成一句说明。
struct ShotTool {
    engine: Arc<Engine>,
    store: Arc<ftai_agent::attachments::AttachmentStore>,
    png: Vec<u8>,
}

impl ToolExecutor for ShotTool {
    fn execute(
        &self,
        exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let (engine, store, png) = (self.engine.clone(), self.store.clone(), self.png.clone());
        async move {
            let current = engine.current_model(&exec.agent.id).unwrap();
            if current.images != Some(true) {
                return ToolResult::ok(format!(
                    "[screenshot unavailable: model \"{}\" does not accept images]",
                    current.model
                ));
            }
            let image = store
                .save_image(ftai_agent::attachments::ImageInput {
                    data: png,
                    media_type: "image/png".into(),
                    name: None,
                })
                .await
                .unwrap();
            ToolResult::with_content(vec![
                ToolContent::text("captured"),
                ToolContent::Image { attachment: image },
                ToolContent::text("x".repeat(60_000)),
            ])
        }
        .boxed()
    }
}

#[tokio::test]
async fn tool_results_carry_images_when_the_model_accepts_them() {
    use base64::Engine as _;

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
    // 不收图的第三方路由
    app.context()
        .get(LLM)
        .unwrap()
        .register(
            &app.context().child("plain-route"),
            ModelRoute {
                provider: "plain".into(),
                display_name: "Plain".into(),
                models: vec![ModelSpec {
                    id: "text-only".into(),
                    name: "text-only".into(),
                    api: ModelApi::OpenaiCompletions,
                    context_window: 100_000,
                    max_output_tokens: 8_192,
                    reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                    images: false,
                    hidden: false,
                    reserve_output: false,
                    compat: None,
                }],
            },
            Arc::new(GatewayRoute(url.clone())),
        )
        .unwrap();
    let mut png = Vec::new();
    image::RgbImage::from_fn(6, 4, |x, y| image::Rgb([x as u8 * 40, y as u8 * 60, 9]))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let tool = Tool {
        schema: ToolSchema {
            name: "shot".into(),
            description: "Take a screenshot.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
        },
        executor: Arc::new(ShotTool {
            engine: engine.clone(),
            store: app
                .context()
                .get(ftai_agent::attachments::ATTACHMENTS)
                .unwrap(),
            png: png.clone(),
        }),
        needs_approval: false,
    };
    engine
        .registry()
        .register(&app.context().child("shot"), None, tool)
        .unwrap();
    assert_eq!(engine.current_model("no-such-agent"), None);

    gateway.then(Scripted::Sse(tool_calls(&[("call_1", "shot", "{}")])));
    gateway.then(Scripted::Sse(text_reply("看到了", "stop")));
    let events = text_turn(&engine, "session-shot", MODEL).await;
    assert_eq!(
        engine.current_model("session-shot").unwrap(),
        ftai_agent::engine::CurrentModel {
            provider: "ftai".into(),
            model: MODEL.into(),
            images: Some(true),
        }
    );
    // 内容块按顺序写进 tool/result，图片是附件引用；带图的结果超过上限也不截短（同 0.12）
    let digest: String = <sha2::Sha256 as sha2::Digest>::digest(&png)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let content = &find(&events, "tool/result")["data"]["message"]["content"];
    assert_eq!(content.as_array().unwrap().len(), 3);
    assert_eq!(content[0], json!({ "type": "text", "text": "captured" }));
    assert_eq!(
        content[1].to_string(),
        format!(
            r#"{{"type":"image","attachment":{{"attachmentId":"sha256:{digest}","mediaType":"image/png","width":6,"height":4,"bytes":{}}}}}"#,
            png.len()
        )
    );
    assert_eq!(content[2]["text"].as_str().unwrap().len(), 60_000);
    // 下一次请求里图片跟在工具结果之后（Chat Completions 放进随后的一条用户消息）
    let request = gateway.requests.lock().unwrap().last().unwrap().to_string();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
    assert!(
        request.contains("Attached image(s) from tool result:"),
        "{request}"
    );
    assert!(request.contains(&format!("data:image/png;base64,{encoded}")));

    // 不收图的模型：工具自己换成说明
    gateway.then(Scripted::Sse(tool_calls(&[("call_2", "shot", "{}")])));
    gateway.then(Scripted::Sse(text_reply("好的", "stop")));
    let session = engine.create("session-plain", None).await.unwrap();
    let mut follow = session.follow(-1);
    let mut plain = prompt("session-plain");
    plain.setup.as_mut().unwrap().provider = "plain".into();
    plain.setup.as_mut().unwrap().model = "text-only".into();
    turn::prompt(&engine, plain).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        tool_results(&events),
        [(
            "[screenshot unavailable: model \"text-only\" does not accept images]".to_owned(),
            Value::Null
        )]
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn read_image_hands_the_image_to_the_model() {
    use base64::Engine as _;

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
    let mut png = Vec::new();
    image::RgbImage::from_fn(6, 4, |x, y| image::Rgb([x as u8 * 40, y as u8 * 60, 9]))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    std::fs::write(workspace.path().join("shot.png"), &png).unwrap();
    std::fs::write(workspace.path().join("notes.txt"), "text").unwrap();
    gateway.then(Scripted::Sse(tool_calls(&[
        ("call_1", "read_image", r#"{"file_path":"shot.png"}"#),
        ("call_2", "read_image", r#"{"file_path":"notes.txt"}"#),
    ])));
    gateway.then(Scripted::Sse(text_reply("看到了", "stop")));
    let events = text_turn(&engine, "session-read-image", MODEL).await;
    let results: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool/result")
        .collect();
    // 同 0.12 的 `tool-fs`：说明文字在前、图片块在后，meta 带路径；不认识的扩展名直接拒绝
    let path = dunce::canonicalize(workspace.path().join("shot.png"))
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let content = &results[0]["data"]["message"]["content"];
    assert_eq!(
        content[0]["text"],
        format!(
            "<path>{path}</path>\n<type>image</type>\n<content>\nimage/png image, 6x4 px, {} bytes\n</content>",
            png.len()
        )
    );
    assert_eq!(content[1]["attachment"]["name"], "shot.png");
    assert_eq!(results[0]["data"]["meta"], json!({ "path": path }));
    assert_eq!(
        results[1]["data"]["message"]["content"][0]["text"],
        "Error: cannot read \"notes.txt\": the .txt extension does not declare a supported image format; read_image accepts PNG/JPEG/WebP/GIF files, including extension-less files in those formats"
    );
    let request = gateway.requests.lock().unwrap().last().unwrap().to_string();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
    assert!(request.contains(&format!("data:image/png;base64,{encoded}")));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn read_image_guides_downscale_when_bytes_exceed_limit_and_routes_svg_to_read() {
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
    // 创建一个超过 20 MiB 准入上限的文件，确认在 pre-read 阶段就给出降分辨率提示。
    let big = std::fs::File::create(workspace.path().join("huge.png")).unwrap();
    big.set_len(20 * 1024 * 1024 + 1).unwrap();
    std::fs::write(workspace.path().join("diagram.svg"), "<svg/>").unwrap();
    gateway.then(Scripted::Sse(tool_calls(&[
        ("call_1", "read_image", r#"{"file_path":"huge.png"}"#),
        ("call_2", "read_image", r#"{"file_path":"diagram.svg"}"#),
    ])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = text_turn(&engine, "session-read-image-limits", MODEL).await;
    let results = tool_results(&events);
    let huge_path = workspace.path().join("huge.png");
    let huge_path = huge_path.to_string_lossy();
    assert_eq!(
        results[0],
        (
            format!(
                "Error: cannot read \"{huge_path}\": the image cannot be stored within the deployment's byte limits; downscale the image and read the smaller copy"
            ),
            Value::Null
        )
    );
    assert_eq!(
        results[1].0,
        "Error: cannot read \"diagram.svg\": the .svg extension does not declare a supported image format; read_image accepts PNG/JPEG/WebP/GIF files, including extension-less files in those formats; use read for SVG text files"
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn present_records_deliverables_only_for_successful_calls() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    std::fs::write(workspace.path().join("report.xlsx"), "xlsx").unwrap();
    std::fs::create_dir(workspace.path().join("out")).unwrap();
    std::fs::write(outside.path().join("notes.md"), "notes").unwrap();
    let notes = dunce::canonicalize(outside.path().join("notes.md")).unwrap();
    let notes = notes.to_str().unwrap();
    let delivered = json!({ "files": [
        { "description": "季度报表", "path": "report.xlsx" },
        { "path": notes },
    ] })
    .to_string();
    let mut calls = vec![
        ("call_ok", "present", delivered.as_str()),
        (
            "call_missing",
            "present",
            r#"{"files":[{"path":"missing.txt"}]}"#,
        ),
        ("call_dir", "present", r#"{"files":[{"path":"out"}]}"#),
        ("call_none", "present", r#"{"files":[]}"#),
        (
            "call_extra",
            "present",
            r#"{"files":[{"path":"report.xlsx","kind":"x"}]}"#,
        ),
    ];
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("report.xlsx", workspace.path().join("link.xlsx")).unwrap();
        calls.push((
            "call_link",
            "present",
            r#"{"files":[{"path":"link.xlsx"}]}"#,
        ));
    }
    gateway.then(Scripted::Sse(tool_calls(&calls)));
    gateway.then(Scripted::Sse(text_reply("交付了", "stop")));
    let events = text_turn(&engine, "session-present", MODEL).await;
    // 只有成功的那次留下交付：说明原样、路径换成 realpath，键的顺序不变；事件紧挨在它的 tool/result 之前
    let report = dunce::canonicalize(workspace.path().join("report.xlsx")).unwrap();
    let report = report.to_str().unwrap();
    let presented: Vec<usize> = (0..events.len())
        .filter(|&index| events[index]["type"] == "deliverables/presented")
        .collect();
    assert_eq!(presented.len(), 1);
    let event = &events[presented[0]];
    assert_eq!(
        event["data"],
        json!({ "turn": 1, "callId": "call_ok", "files": [
            { "description": "季度报表", "path": report },
            { "path": notes },
        ] })
    );
    let keys: Vec<&String> = event["data"]["files"][0]
        .as_object()
        .unwrap()
        .keys()
        .collect();
    assert_eq!(keys, ["description", "path"]);
    assert_eq!(events[presented[0] - 1]["type"], "tool/call");
    assert_eq!(events[presented[0] + 1]["type"], "tool/result");
    assert_eq!(
        events[presented[0] + 1]["data"]["message"]["toolCallId"],
        "call_ok"
    );
    let results = tool_results(&events);
    assert_eq!(
        results[0],
        (
            format!("Presented {report}\nPresented {notes}"),
            Value::Null
        )
    );
    assert_eq!(
        results[1],
        (
            "Error: Cannot present missing.txt: file not found. Check the path, create the file if needed, and retry.".to_owned(),
            json!({ "name": "FsError", "code": "FS_NOT_FOUND" })
        )
    );
    assert_eq!(
        results[2],
        (
            "Error: Cannot present out: not a regular file".to_owned(),
            Value::Null
        )
    );
    assert_eq!(
        results[3],
        (
            "Error: present accepts 1 to 8 files".to_owned(),
            Value::Null
        )
    );
    assert_eq!(results[4].1["code"], "INVALID_ARGS");
    #[cfg(unix)]
    assert_eq!(
        results[5],
        (
            "Error: Cannot present link.xlsx: not a regular file".to_owned(),
            Value::Null
        )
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
            let asked = engine
                .request_approval(ApprovalRequest {
                    session_id: exec.agent.id.clone(),
                    tool_name: exec.name.clone(),
                    call_id,
                    reason,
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

#[tokio::test]
async fn tools_ask_for_approval_mid_execution() {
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
    let outcome_of = |events: &[Value]| tool_results(events)[0].0.clone();
    // 没有界面应答：unavailable；asked 带上原因，decided 成对
    gateway.then(Scripted::Sse(tool_calls(&[("c1", "visit", "{}")])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-visit-none", "read-only").await;
    assert_eq!(outcome_of(&events), "\"unavailable\"");
    let asked = &find(&events, "approval/asked")["data"];
    assert_eq!(asked["toolName"], "visit");
    assert_eq!(asked["callId"], "c1");
    assert_eq!(asked["reason"], "open example.com");
    let decided = &find(&events, "approval/decided")["data"];
    assert_eq!(
        (&decided["id"], &decided["outcome"]),
        (&asked["id"], &json!("unavailable"))
    );
    // 完全访问（审批策略 never）与「替我审批」：直接拒绝，不弹卡
    let mut interactions = engine.interactions().watch();
    for (session, preset) in [
        ("session-visit-full", "danger-full-access"),
        ("session-visit-guardian", "guardian"),
    ] {
        gateway.then(Scripted::Sse(tool_calls(&[("c1", "visit", "{}")])));
        gateway.then(Scripted::Sse(text_reply("ok", "stop")));
        let events = preset_turn(&engine, session, preset).await;
        assert_eq!(outcome_of(&events), "\"rejected\"", "{preset}");
        assert_eq!(
            find(&events, "approval/decided")["data"]["outcome"],
            "rejected"
        );
    }
    assert!(interactions.try_recv().is_err(), "no card was shown");
    // 界面允许一次：卡片带着原因
    let approver = engine.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, reason, .. } = item {
                assert_eq!(reason.as_deref(), Some("open example.com"));
                approver.interactions().respond(&id, Outcome::AllowedOnce);
            }
        }
    });
    gateway.then(Scripted::Sse(tool_calls(&[("c1", "visit", "{}")])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-visit-ok", "read-only").await;
    assert_eq!(outcome_of(&events), "\"allowed-once\"");
    // 轮次外申请：报错，什么都不写
    let before = engine
        .session("session-visit-ok")
        .unwrap()
        .unwrap()
        .events_json()
        .len();
    let outside = engine
        .request_approval(ApprovalRequest {
            session_id: "session-visit-ok".into(),
            tool_name: "visit".into(),
            ..Default::default()
        })
        .await;
    assert!(
        outside
            .unwrap_err()
            .to_string()
            .starts_with("approval.request() outside an open turn")
    );
    assert_eq!(
        engine
            .session("session-visit-ok")
            .unwrap()
            .unwrap()
            .events_json()
            .len(),
        before
    );
    session_shapes::check(home.path());
}

/// 同 0.12 的 `user-approval` 的逐例对照（scratch 里的对照脚本）：每个会话一种情形，界面按会话给结论；留下的会话与 0.12 的
/// 输出逐条比。轮次外的那一例在上面的用例里。
#[tokio::test]
async fn approval_outcomes_follow_0_12() {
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
    // 会话 → 界面给的结论（没有的不应答）
    let answers: std::collections::HashMap<&str, Outcome> = [
        ("approval-allow-with-call-and-reason", Outcome::AllowedOnce),
        ("approval-reject-bare", Outcome::Rejected),
        ("approval-user-closes", Outcome::Cancelled),
        ("approval-never-policy", Outcome::AllowedOnce),
        ("approval-ask-after-never", Outcome::AllowedOnce),
    ]
    .into_iter()
    .collect();
    let mut interactions = engine.interactions().watch();
    let approver = engine.clone();
    let watcher = tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, session_id, .. } = item {
                approver
                    .interactions()
                    .respond(&id, answers[session_id.as_str()]);
            }
        }
    });
    let cases = [
        (
            "approval-allow-with-call-and-reason",
            "read-only",
            vec![],
            json!({ "reason": "escalate sandbox to workspace-write: needs to write" }),
        ),
        (
            "approval-reject-bare",
            "read-only",
            vec![],
            json!({ "reason": null, "bare": true }),
        ),
        (
            "approval-user-closes",
            "read-only",
            vec![],
            json!({ "reason": null }),
        ),
        (
            "approval-never-policy",
            "danger-full-access",
            vec![],
            json!({ "reason": null }),
        ),
        // 完全访问（never）切回请求批准（ask）：最后一条策略说了算
        (
            "approval-ask-after-never",
            "read-only",
            vec!["danger-full-access"],
            json!({ "reason": null }),
        ),
    ];
    for (session, preset, before, args) in cases {
        for earlier in before {
            gateway.then(Scripted::Sse(text_reply("ok", "stop")));
            preset_turn(&engine, session, earlier).await;
        }
        gateway.then(Scripted::Sse(tool_calls(&[(
            "c1",
            "visit",
            &args.to_string(),
        )])));
        gateway.then(Scripted::Sse(text_reply("ok", "stop")));
        preset_turn(&engine, session, preset).await;
    }
    watcher.abort();
    // 没有界面应答
    gateway.then(Scripted::Sse(tool_calls(&[(
        "c1",
        "visit",
        &json!({ "reason": null }).to_string(),
    )])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "approval-no-answerer", "read-only").await;
    assert_eq!(
        find(&events, "approval/decided")["data"]["outcome"],
        "unavailable"
    );
    session_shapes::check(home.path());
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

/// 按顺序答审批卡片，记下卡片上的原因与说明。
fn answer_approvals(
    engine: &Arc<Engine>,
    answers: Vec<Outcome>,
) -> Arc<Mutex<Vec<(Option<String>, Option<Value>)>>> {
    let shown: Arc<Mutex<Vec<(Option<String>, Option<Value>)>>> = Arc::default();
    let (mut interactions, approver, seen) =
        (engine.interactions().watch(), engine.clone(), shown.clone());
    tokio::spawn(async move {
        let mut answers = answers.into_iter();
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval {
                id,
                reason,
                display_reason,
                ..
            } = item
            {
                seen.lock().unwrap().push((reason, display_reason));
                approver
                    .interactions()
                    .respond(&id, answers.next().unwrap_or(Outcome::Rejected));
            }
        }
    });
    shown
}

const SANDBOX_DENIED: &str = "Error: [sandbox: operation denied under read-only mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the retry runs only after approval under this session's approval mode]";

#[tokio::test]
async fn file_writes_are_fenced_and_escalate_through_approval() {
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
    let shown = answer_approvals(&engine, vec![Outcome::AllowedOnce, Outcome::Rejected]);
    let file = |name: &str| workspace.path().join(name);
    let escalate = |path: &str, mode: &str| {
        json!({ "file_path": path, "content": "x", "sandbox_permissions": mode, "justification": "the user asked for it" }).to_string()
    };
    // 只读：拒绝并提示可以申请；申请可写工作区，批准后写入，拒绝时让模型停下；两个参数要成对
    gateway.then(Scripted::Sse(tool_calls(&[
        ("c1", "write", r#"{"file_path":"a.txt","content":"x"}"#),
        ("c2", "write", &escalate("a.txt", "workspace-write")),
        ("c3", "write", &escalate("b.txt", "workspace-write")),
        (
            "c4",
            "write",
            r#"{"file_path":"c.txt","content":"x","sandbox_permissions":"workspace-write"}"#,
        ),
    ])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-fence-read-only", "read-only").await;
    let results = tool_results(&events);
    assert_eq!(
        results[0],
        (
            SANDBOX_DENIED.to_owned(),
            json!({ "name": "FsError", "code": "FS_SANDBOX_DENIED" })
        )
    );
    assert!(
        results[1].0.ends_with("Created file\n</content>"),
        "{:?}",
        results[1]
    );
    assert_eq!(
        results[2],
        (
            "Error: the user rejected escalating this operation to \"workspace-write\"; it stays denied, so stop and explain instead of working around it".to_owned(),
            Value::Null
        )
    );
    assert_eq!(
        results[3],
        (
            "Error: invalid escalation: sandbox_permissions requires a justification".to_owned(),
            Value::Null
        )
    );
    assert_eq!(std::fs::read_to_string(file("a.txt")).unwrap(), "x");
    assert!(!file("b.txt").exists() && !file("c.txt").exists());
    let asked: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "approval/asked")
        .map(|event| &event["data"])
        .collect();
    assert_eq!(asked.len(), 2);
    assert_eq!(
        asked[0]["reason"],
        "escalate sandbox to workspace-write: the user asked for it"
    );
    assert_eq!(asked[0]["callId"], "c2");
    assert_eq!(
        shown.lock().unwrap()[0].1,
        Some(json!({
            "en": "Allow this operation with workspace-write permissions: the user asked for it",
            "zh": "允许本次操作使用 workspace-write 权限：the user asked for it",
        }))
    );
    // 只读时主目录里工作区以外的读取被围栏拒绝（只判路径，不读）
    if let Some(user_home) = std::env::var_os("HOME") {
        let probe = std::path::Path::new(&user_home).join(".ftai-fence-probe");
        let args = json!({ "file_path": probe }).to_string();
        gateway.then(Scripted::Sse(tool_calls(&[("c1", "read", &args)])));
        gateway.then(Scripted::Sse(text_reply("ok", "stop")));
        let events = preset_turn(&engine, "session-fence-read-only", "read-only").await;
        let results = tool_results(&events);
        assert!(
            results[0].0.starts_with(
                "Error: [sandbox: operation denied under read-only mode]\nCannot read "
            ),
            "{:?}",
            results[0]
        );
        assert_eq!(
            results[0].1,
            json!({ "name": "ftai-sandbox", "code": "FS_SANDBOX_DENIED" })
        );
    }

    // 可写工作区：保护目录拒绝；申请当前的模式不用审批
    gateway.then(Scripted::Sse(tool_calls(&[
        (
            "c1",
            "write",
            r#"{"file_path":".git/config","content":"x"}"#,
        ),
        ("c2", "write", &escalate("d.txt", "workspace-write")),
    ])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-fence-workspace", "workspace-write").await;
    let results = tool_results(&events);
    assert_eq!(
        results[0],
        (
            "Error: [sandbox: operation denied under workspace-write mode]\nCannot write \".git/config\": the workspace's .git, .agents and .ftai stay read-only under workspace-write. If the change is required, retry once with sandbox_permissions \"danger-full-access\" and a justification.".to_owned(),
            json!({ "name": "ftai-sandbox", "code": "FS_SANDBOX_DENIED" })
        )
    );
    assert!(results[1].0.ends_with("Created file\n</content>"));
    assert!(!file(".git").exists());
    assert!(events.iter().all(|event| event["type"] != "approval/asked"));

    // 完全访问：申请更窄的模式报错
    gateway.then(Scripted::Sse(tool_calls(&[(
        "c1",
        "write",
        &escalate("e.txt", "workspace-write"),
    )])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-fence-full", "danger-full-access").await;
    assert_eq!(
        tool_results(&events)[0].0,
        "Error: sandbox escalation to \"workspace-write\" is not strictly wider than this call's current \"danger-full-access\" mode"
    );
    assert_eq!(shown.lock().unwrap().len(), 2);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn never_approval_suppresses_sandbox_and_fence_escalation_hints() {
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

    // 只读 + approval/policy=never（例如只读子 agent 继承的策略）：围栏与沙箱拒绝都不得引导重试 `sandbox_permissions`
    let model_event = || {
        ftai_session::Event::new(
            "model/selection",
            json!({ "provider": "ftai", "model": MODEL, "reasoningEffort": "medium" }),
        )
    };
    let mut writer = SessionStore::new(home.path())
        .create_writer(ftai_session::Header::new(
            "session-never-ro",
            ftai_session::now_millis(),
            Some(&workspace.path().to_string_lossy()),
        ))
        .unwrap();
    writer
        .append(vec![
            model_event(),
            ftai_session::Event::new("sandbox/mode", json!({ "mode": "read-only" })),
            ftai_session::Event::new("approval/policy", json!({ "policy": "never" })),
        ])
        .unwrap();
    drop(writer);

    let mut calls = vec![(
        "c1",
        "write",
        r#"{"file_path":"a.txt","content":"x"}"#.to_owned(),
    )];
    let has_home_probe = std::env::var_os("HOME").is_some();
    if let Some(user_home) = std::env::var_os("HOME") {
        let probe = std::path::Path::new(&user_home).join(".ftai-fence-probe");
        calls.push(("c2", "read", json!({ "file_path": probe }).to_string()));
    }
    let call_refs: Vec<(&str, &str, &str)> = calls
        .iter()
        .map(|(id, name, args)| (*id, *name, args.as_str()))
        .collect();
    gateway.then(Scripted::Sse(tool_calls(&call_refs)));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    // 不传 setup（否则 Setup 中的 permission_preset 会把 approval/policy 覆写回预设值）
    let session = engine.session("session-never-ro").unwrap().unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    let mut req = prompt("session-never-ro");
    req.texts = vec!["Answer briefly".into()];
    req.setup = None;
    turn::prompt(&engine, req).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    let snapshot = events
        .iter()
        .find(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "runtime-context"
        })
        .unwrap()["data"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(!snapshot.contains("try the tool normally"), "{snapshot}");
    assert!(
        snapshot.contains("sandbox escalation is unavailable"),
        "{snapshot}"
    );
    let results = tool_results(&events);
    assert_eq!(
        results[0],
        (
            "Error: [sandbox: operation denied under read-only mode]\n[sandbox: sandbox escalation is unavailable in this session]".to_owned(),
            json!({ "name": "FsError", "code": "FS_SANDBOX_DENIED" })
        )
    );
    if has_home_probe {
        assert!(
            results[1].0.starts_with(
                "Error: [sandbox: operation denied under read-only mode]\nCannot read "
            ),
            "{:?}",
            results[1]
        );
        assert!(
            !results[1].0.contains("sandbox_permissions"),
            "{:?}",
            results[1]
        );
        assert!(
            results[1].0.contains("unavailable") || results[1].0.contains("approval is turned off"),
            "{:?}",
            results[1]
        );
    }

    // 工作区可写 + approval/policy=never：写 `.git/config` 被围栏拒绝，同样不引导 `sandbox_permissions`
    let mut writer = SessionStore::new(home.path())
        .create_writer(ftai_session::Header::new(
            "session-never-ww",
            ftai_session::now_millis(),
            Some(&workspace.path().to_string_lossy()),
        ))
        .unwrap();
    writer
        .append(vec![
            model_event(),
            ftai_session::Event::new("sandbox/mode", json!({ "mode": "workspace-write" })),
            ftai_session::Event::new("approval/policy", json!({ "policy": "never" })),
        ])
        .unwrap();
    drop(writer);
    gateway.then(Scripted::Sse(tool_calls(&[(
        "c1",
        "write",
        r#"{"file_path":".git/config","content":"x"}"#,
    )])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let session = engine.session("session-never-ww").unwrap().unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    let mut req = prompt("session-never-ww");
    req.texts = vec!["Answer briefly".into()];
    req.setup = None;
    turn::prompt(&engine, req).await.unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    let results = tool_results(&events);
    assert_eq!(
        results[0],
        (
            "Error: [sandbox: operation denied under workspace-write mode]\nCannot write \".git/config\": the workspace's .git, .agents and .ftai stay read-only under workspace-write. Sandbox escalation is unavailable in this session.".to_owned(),
            json!({ "name": "ftai-sandbox", "code": "FS_SANDBOX_DENIED" })
        )
    );
}

#[tokio::test]
async fn guardian_reviews_an_escalation_once_before_the_call() {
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
    let reviewer = Arc::new(Reviewer(Mutex::default()));
    engine
        .set_reviewer(&app.context().child("guardian"), reviewer.clone())
        .unwrap();
    let mut interactions = engine.interactions().watch();
    // 申请完全访问写保护目录：送审一次，放行后工具体内的申请直接批准；没申请的照常被围栏拒绝、不送审；
    // 没经过审查的申请一律拒绝
    gateway.then(Scripted::Sse(tool_calls(&[
        (
            "c1",
            "write",
            r#"{"file_path":".git/hooks.txt","content":"x","sandbox_permissions":"danger-full-access","justification":"fix the hook"}"#,
        ),
        ("c2", "write", r#"{"file_path":".git/other.txt","content":"x"}"#),
        ("c3", "visit", "{}"),
    ])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-guardian-escalation", "guardian").await;
    let results = tool_results(&events);
    assert!(
        results[0].0.ends_with("Created file\n</content>"),
        "{:?}",
        results[0]
    );
    assert_eq!(
        results[1].1,
        json!({ "name": "ftai-sandbox", "code": "FS_SANDBOX_DENIED" })
    );
    assert_eq!(results[2].0, "\"rejected\"");
    assert_eq!(
        std::fs::read_to_string(workspace.path().join(".git/hooks.txt")).unwrap(),
        "x"
    );
    assert_eq!(
        *reviewer.0.lock().unwrap(),
        [Review {
            mode: ftai_agent::permissions::SandboxMode::WorkspaceWrite,
            escalation: Some(ftai_agent::sandbox::Escalation {
                mode: ftai_agent::permissions::SandboxMode::DangerFullAccess,
                justification: "fix the hook".into(),
            }),
            reason: None,
        }]
    );
    let decided: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "approval/decided")
        .map(|event| &event["data"]["outcome"])
        .collect();
    assert_eq!(decided, [&json!("allowed-once"), &json!("rejected")]);
    assert!(interactions.try_recv().is_err(), "no card was shown");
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
async fn plugin_tools_escalate_their_writes_through_approval() {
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
    let shown = answer_approvals(&engine, vec![Outcome::AllowedOnce, Outcome::Rejected]);
    // 只读会话：没申请的被拒、说明带被拒标记与提权提示；申请后批准的写成，批准不留给后来的调用；拒绝的不执行；
    // 两个参数不成对时报错、不审批
    gateway.then(Scripted::Sse(tool_calls(&[
        ("c1", "save_doc", r#"{"path":"a.bin"}"#),
        (
            "c2",
            "save_doc",
            r#"{"path":"a.bin","sandbox_permissions":"workspace-write","justification":"save the report"}"#,
        ),
        ("c3", "save_doc", r#"{"path":"b.bin"}"#),
        (
            "c4",
            "save_doc",
            r#"{"path":"c.bin","sandbox_permissions":"workspace-write","justification":"save a copy"}"#,
        ),
        (
            "c5",
            "save_doc",
            r#"{"path":"d.bin","sandbox_permissions":"workspace-write"}"#,
        ),
        (
            "c6",
            "save_doc",
            r#"{"path":"d.bin","sandbox_permissions":"workspace-write","justification":" "}"#,
        ),
        ("c7", "save_doc", r#"{"path":"d.bin","justification":"x"}"#),
    ])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = preset_turn(&engine, "session-plugin-escalation", "read-only").await;
    let results: Vec<String> = tool_results(&events)
        .into_iter()
        .map(|(text, _)| text)
        .collect();
    let denied = format!(
        "FS_SANDBOX_DENIED: {}",
        SANDBOX_DENIED.strip_prefix("Error: ").unwrap()
    );
    assert_eq!(
        results,
        [
            denied.clone(),
            "Create".to_owned(),
            denied,
            "Error: the user rejected escalating this operation to \"workspace-write\"; it stays denied, so stop and explain instead of working around it".to_owned(),
            "Error: invalid escalation: sandbox_permissions requires a justification".to_owned(),
            "Error: invalid justification: expected a non-empty sentence".to_owned(),
            "Error: invalid escalation: justification is only valid together with sandbox_permissions".to_owned(),
        ]
    );
    let file = |name: &str| workspace.path().join(name);
    assert_eq!(std::fs::read(file("a.bin")).unwrap(), b"\x00doc");
    assert!(!file("b.bin").exists() && !file("c.bin").exists() && !file("d.bin").exists());
    // 卡片只为两次申请出现，原因与说明同核心文件工具
    assert_eq!(
        *shown.lock().unwrap(),
        [
            (
                Some("escalate sandbox to workspace-write: save the report".to_owned()),
                Some(json!({
                    "en": "Allow this operation with workspace-write permissions: save the report",
                    "zh": "允许本次操作使用 workspace-write 权限：save the report",
                })),
            ),
            (
                Some("escalate sandbox to workspace-write: save a copy".to_owned()),
                Some(json!({
                    "en": "Allow this operation with workspace-write permissions: save a copy",
                    "zh": "允许本次操作使用 workspace-write 权限：save a copy",
                })),
            ),
        ]
    );
    let decided: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "approval/decided")
        .map(|event| &event["data"]["outcome"])
        .collect();
    assert_eq!(decided, [&json!("allowed-once"), &json!("rejected")]);
    session_shapes::check(home.path());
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

#[tokio::test]
async fn plugins_call_the_model_directly() {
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
    // 不收图、显式配了输出上限的路由
    app.context()
        .get(LLM)
        .unwrap()
        .register(
            &app.context().child("plain-route"),
            ModelRoute {
                provider: "plain".into(),
                display_name: "Plain".into(),
                models: vec![ModelSpec {
                    id: "text-only".into(),
                    name: "Text only".into(),
                    api: ModelApi::OpenaiCompletions,
                    context_window: 100_000,
                    max_output_tokens: 8_192,
                    reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                    images: false,
                    hidden: false,
                    reserve_output: true,
                    compat: None,
                }],
            },
            Arc::new(GatewayRoute(url.clone())),
        )
        .unwrap();
    let generator = engine.generator();
    let code = |error: ftai_ext::ApiError| error.code;
    assert_eq!(
        code(generator.model_info("nope", "m").unwrap_err()),
        "NO_ADAPTER"
    );
    assert_eq!(
        code(generator.model_info("ftai", "nope").unwrap_err()),
        "UNKNOWN_MODEL"
    );
    let info = serde_json::to_value(generator.model_info("ftai", MODEL).unwrap()).unwrap();
    assert_eq!(
        info,
        json!({
            "provider": "ftai",
            "id": MODEL,
            "name": "DeepSeek V4 Flash",
            "inputModalities": ["text", "image"],
            "context": { "contextWindow": 200_000 },
            // 档位的名字就是 id：宿主不写自然语言名字
            "reasoning": {
                "efforts": [{ "id": "low", "name": "low" }, { "id": "medium", "name": "medium" }, { "id": "high", "name": "high" }],
                "defaultEffort": "medium",
            },
        })
    );
    let info = generator.model_info("plain", "text-only").unwrap();
    assert_eq!(info.default_max_tokens, Some(8_192));

    // 图片经 `attachments.saveImages` 存下；不合要求的带附件的错误码
    let attachments = app.context().get(ftai_ext::ATTACHMENTS_API).unwrap();
    let mut png = Vec::new();
    image::RgbImage::from_fn(6, 4, |x, y| image::Rgb([x as u8 * 40, y as u8 * 60, 9]))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let upload = |data: &[u8], media_type: &str| ftai_ext::ImageUpload {
        data: base64(data),
        media_type: media_type.into(),
        name: Some("page-1.png".into()),
    };
    let images = attachments
        .save_images(&plugin_caller(), vec![upload(&png, "image/png")])
        .await
        .unwrap();
    assert_eq!((images[0].width, images[0].height), (6, 4));
    let invalid = attachments
        .save_images(&plugin_caller(), vec![upload(b"not an image", "image/png")])
        .await
        .unwrap_err();
    assert_eq!(code(invalid.downcast().unwrap()), "INVALID_IMAGE");
    let unsupported = attachments
        .save_images(&plugin_caller(), vec![upload(&png, "image/bmp")])
        .await
        .unwrap_err();
    assert_eq!(
        code(unsupported.downcast().unwrap()),
        "UNSUPPORTED_IMAGE_TYPE"
    );

    let request = |provider: &str, model: &str| -> ftai_ext::GenerateRequest {
        serde_json::from_value(json!({
            "provider": provider,
            "model": model,
            "system": "Transcribe the page.",
            "messages": [{ "role": "user", "content": [
                { "type": "text", "text": "Page 1" },
                { "type": "image", "attachment": images[0] },
            ] }],
            "maxTokens": 8192,
        }))
        .unwrap()
    };
    let collect = |request| generator.stream(request).collect::<Vec<Value>>();

    // 逐块给出；Chat Completions 的块在回复结束时按序号一起结束，最后是 usage 与 finish
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "reasoning_content": "Look." } }] }),
        json!({ "choices": [{ "delta": { "content": "Hello " } }] }),
        json!({ "choices": [{ "delta": { "content": "page" } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": 50, "completion_tokens": 10 } }),
    ])));
    let chunks = collect(request("ftai", MODEL)).await;
    assert_eq!(
        chunks,
        [
            json!({ "type": "block-start", "index": 0, "blockType": "reasoning" }),
            json!({ "type": "reasoning-delta", "index": 0, "text": "Look." }),
            json!({ "type": "block-start", "index": 1, "blockType": "text" }),
            json!({ "type": "text-delta", "index": 1, "text": "Hello " }),
            json!({ "type": "text-delta", "index": 1, "text": "page" }),
            json!({ "type": "block-end", "index": 0, "block": { "type": "reasoning", "text": "Look." } }),
            json!({ "type": "block-end", "index": 1, "block": { "type": "text", "text": "Hello page" } }),
            json!({ "type": "usage", "usage": { "inputTokens": 50, "outputTokens": 10, "totalTokens": 60 } }),
            json!({ "type": "finish", "reason": { "kind": "stop" } }),
        ]
    );
    // 请求：系统提示、图片的请求版本、给的输出上限、模型默认的推理档位，不带工具
    let sent = gateway.requests.lock().unwrap().last().cloned().unwrap();
    assert_eq!(
        sent["messages"][0],
        json!({ "role": "system", "content": "Transcribe the page." })
    );
    let user = &sent["messages"][1]["content"];
    assert_eq!(user[0], json!({ "type": "text", "text": "Page 1" }));
    assert_eq!(user[2]["type"], "image_url");
    assert_eq!(sent["max_tokens"], 8192);
    assert_eq!(sent["reasoning_effort"], "medium");
    assert!(sent.get("tools").is_none(), "{sent}");

    // 不收图的模型收到的图片换成占位文本（同 Agent 投影历史）
    gateway.then(Scripted::Sse(text_reply("No image here.", "stop")));
    let chunks = collect(request("plain", "text-only")).await;
    assert_eq!(chunks.last().unwrap()["reason"]["kind"], "stop");
    let sent = gateway.requests.lock().unwrap().last().cloned().unwrap();
    assert_eq!(
        sent["messages"][1]["content"],
        format!(
            "Page 1[image omitted because this model accepts text only; attachment {}]",
            &images[0].attachment_id[..15]
        )
    );

    // 发请求之前的失败只有 finish
    let requests = gateway.requests.lock().unwrap().len();
    let finish_only = |code: &str, message: &str| {
        vec![
            json!({ "type": "finish", "reason": { "kind": "error", "failure": { "message": message, "code": code } } }),
        ]
    };
    assert_eq!(
        collect(request("nope", "m")).await,
        finish_only("NO_ADAPTER", "no adapter registered for provider \"nope\"")
    );
    let mut effort = request("ftai", MODEL);
    effort.reasoning_effort = Some("max".into());
    assert_eq!(
        collect(effort).await,
        finish_only(
            "UNSUPPORTED_REASONING_EFFORT",
            &format!(
                "provider \"ftai\" model \"{MODEL}\" does not support reasoning effort \"max\""
            )
        )
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), requests);

    // 请求失败：先 usage（没有用量时为零）再 finish，不重试
    gateway.then(Scripted::Error(500, "upstream failed".into()));
    let chunks = collect(request("ftai", MODEL)).await;
    assert_eq!(
        chunks,
        [
            json!({ "type": "usage", "usage": { "inputTokens": 0, "outputTokens": 0, "totalTokens": 0 } }),
            json!({ "type": "finish", "reason": { "kind": "error", "failure": { "message": "upstream failed", "code": "SERVER", "status": 500 } } }),
        ]
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), requests + 1);
}

#[tokio::test]
async fn todo_write_records_the_whole_list() {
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
    // 一次合法的整份清单（内容去掉首尾空白，可以多个同时进行），一次重复的内容，一次带未声明字段的
    gateway.then(Scripted::Sse(tool_calls(&[
        (
            "c1",
            "todo_write",
            r#"{"todos":[{"content":" Read the code ","status":"completed"},{"content":"Write it","status":"in_progress"},{"content":"Test it","status":"in_progress"},{"content":"Ship it","status":"pending"}]}"#,
        ),
        (
            "c2",
            "todo_write",
            r#"{"todos":[{"content":"a","status":"pending"},{"content":"a ","status":"pending"}]}"#,
        ),
        (
            "c3",
            "todo_write",
            r#"{"todos":[{"content":"a","status":"pending","note":"x"}]}"#,
        ),
    ])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = text_turn(&engine, "session-todo", MODEL).await;
    let results = tool_results(&events);
    assert_eq!(
        results[0],
        (
            "Updated todo list: 1 pending, 2 in progress, 1 completed. As soon as a step is done, call todo_write again before you start the next one, and once more before your final reply.".to_owned(),
            Value::Null
        )
    );
    assert_eq!(
        results[1],
        (
            "Error: invalid todos: duplicate content \"a\"".to_owned(),
            Value::Null
        )
    );
    assert_eq!(
        results[2].1,
        json!({ "name": "ToolArgsError", "code": "INVALID_ARGS" })
    );
    // 只有成功的那次记下清单
    let written: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "todo/write")
        .collect();
    assert_eq!(written.len(), 1);
    assert_eq!(
        written[0]["data"]["todos"],
        json!([
            { "content": "Read the code", "status": "completed" },
            { "content": "Write it", "status": "in_progress" },
            { "content": "Test it", "status": "in_progress" },
            { "content": "Ship it", "status": "pending" },
        ])
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn exit_plan_mode_is_not_exposed_in_non_orchestrator_sessions() {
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
    gateway.then(Scripted::Sse(tool_calls(&[(
        "c1",
        "exit_plan_mode",
        r##"{"plan":"# Plan\n\nDo it."}"##,
    )])));
    gateway.then(Scripted::Sse(text_reply("ok", "stop")));
    let events = text_turn(&engine, "session-plan", MODEL).await;
    let requests = gateway.requests.lock().unwrap();
    let tools: Vec<&str> = requests[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert!(!tools.contains(&"exit_plan_mode"));
    drop(requests);
    let results = tool_results(&events);
    assert_eq!(
        results[0],
        (
            "Unknown tool: exit_plan_mode".to_owned(),
            json!({ "name": "UnknownToolError", "code": "UNKNOWN_TOOL" })
        )
    );
    session_shapes::check(home.path());
}

/// 分叉：在第二轮开始之前分叉（编辑重发），新会话的日志是来源到分叉点的事件、继承的标记与撤掉继承来的排队消息，续聊时
/// 请求里只有第一轮；
/// 不给分叉点时取最近一轮完成之后，分叉点不存在、来源不存在时拒绝。
#[tokio::test]
async fn forks_start_from_an_exact_prefix_of_the_source() {
    use ftai_agent::fork::{ForkError, fork};
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    for reply in ["First.", "Second.", "Edited."] {
        gateway.then(Scripted::Sse(text_reply(reply, "stop")));
    }
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    say(&engine, "s1", MODEL, "one").await;
    say(&engine, "s1", MODEL, "two").await;
    let source = engine.session("s1").unwrap().unwrap().events_json();
    let second = source
        .iter()
        .filter(|event| event["type"] == "turn/start")
        .nth(1)
        .unwrap()["seq"]
        .as_u64()
        .unwrap() as usize;

    let child = fork(&engine, "s1", Some(second as u64 - 1)).await.unwrap();
    let header = child.header();
    assert_eq!(header.parent_session.as_deref(), Some("s1"));
    assert!(header.is_seeded);
    assert!(child.id.starts_with("session-"));
    let events = child.events_json();
    assert_eq!(events[..second], source[..second]);
    assert_eq!(events.len(), second + 2);
    assert_eq!(events[second]["type"], "session/end-seed");
    assert_eq!(events[second]["data"], json!({ "inherited": true }));
    assert_eq!(events[second]["time"], source[second - 1]["time"]);
    // 分叉点之前排进来的「two」属于来源的下一轮：种子末尾记下撤掉它（0.12 由界面在分叉后删掉），0.12 读这份日志也是空的
    assert_eq!(
        events[second + 1]["data"],
        json!({ "target": "next-turn", "start": 0, "removedCount": 1, "inserted": [], "outcome": "canceled" })
    );
    assert!(child.inbox().next_turn.is_empty());
    assert!(engine.catalog().iter().any(|row| row.id == child.id));

    say(&engine, &child.id, MODEL, "two, edited").await;
    let request = gateway.requests.lock().unwrap().last().cloned().unwrap();
    let texts: Vec<String> = outline(&request)
        .into_iter()
        .filter(|(role, _)| role == "user" || role == "assistant")
        .map(|(_, text)| text)
        .collect();
    assert!(texts.iter().any(|text| text == "one"));
    assert!(texts.iter().any(|text| text == "First."));
    assert!(texts.iter().any(|text| text == "two, edited"));
    assert!(!texts.iter().any(|text| text == "two" || text == "Second."));
    // 来源不受影响
    assert_eq!(
        engine.session("s1").unwrap().unwrap().events_json().len(),
        source.len()
    );

    let latest = fork(&engine, "s1", None).await.unwrap();
    assert_eq!(latest.events_json()[..source.len()], source[..]);
    match fork(&engine, "s1", Some(10_000)).await {
        Err(ForkError::Unavailable(message)) => assert_eq!(
            message,
            format!(
                "event 10000 does not exist in session \"s1\" (last seq: {})",
                source.len() - 1
            )
        ),
        Err(other) => panic!("unexpected {other:?}"),
        Ok(_) => panic!("forked at a missing event"),
    }
    assert!(matches!(
        fork(&engine, "missing", None).await,
        Err(ForkError::NotFound(_))
    ));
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
async fn assistant_stream_frames_cover_each_attempt() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    // 第一次请求失败（按内置策略重试）；第二次流出推理、正文与分两段的工具调用，到输出上限结束（工具不执行）
    gateway.then(Scripted::Status(503));
    gateway.then(Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "reasoning_content": "Think." } }] }),
        json!({ "choices": [{ "delta": { "content": "Hi" } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "function": { "name": "bash", "arguments": "{\"comm" } }] } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "function": { "arguments": "and\":\"ls\"}" } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "length" }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": 50, "completion_tokens": 10 } }),
    ])));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let frames = collect_frames(&app);
    // end 帧发出时事件已经落盘
    let durable = Arc::new(Mutex::new(Vec::new()));
    let (sink, watching) = (durable.clone(), engine.clone());
    app.context()
        .child("durable")
        .on::<AssistantStreamPoint, _, _>(move |stream: AssistantStream| {
            if let StreamFrame::End {
                outcome: StreamOutcome::Committed { event_type, seq },
                ..
            } = &stream.frame
            {
                let events = watching
                    .session(&stream.agent.id)
                    .unwrap()
                    .unwrap()
                    .events_json();
                let event = events.iter().find(|event| event["seq"] == *seq).unwrap();
                sink.lock()
                    .unwrap()
                    .push(event["type"] == event_type.as_str());
            }
            async {}
        });

    let session = engine.create("session-frames", None).await.unwrap();
    let mut follow = session.follow(-1);
    let mut first = prompt("session-frames");
    first.texts = vec!["Answer briefly".into()];
    turn::prompt(&engine, first).await.unwrap();
    let items = follow_until_idle(&mut follow).await;

    let frames = frames.lock().unwrap().clone();
    for frame in &frames {
        match frame {
            StreamFrame::Start { turn, step, .. } | StreamFrame::Chunk { turn, step, .. } => {
                assert_eq!((*turn, *step), (1, 1));
            }
            StreamFrame::End { .. } => {}
        }
    }
    let attempts = attempts_of(&frames);
    assert_eq!(attempts.len(), 2);
    assert!(attempts[1].0 > attempts[0].0);
    assert_eq!(*durable.lock().unwrap(), [true, true]);

    // 失败的调用：没有输出，usage 为零，finish 带着失败，落盘 assistant/attempt
    let (_, failed, outcome) = &attempts[0];
    assert_eq!(
        *failed,
        [
            json!({ "type": "usage", "usage": { "inputTokens": 0, "outputTokens": 0, "totalTokens": 0 } }),
            json!({ "type": "finish", "reason": { "kind": "error", "failure": { "message": "upstream failed", "code": "SERVER", "status": 503 } } }),
        ]
    );
    let events = events_of(&items);
    let seq_of = |kind: &str| find(&events, kind)["seq"].as_u64().unwrap();
    assert_eq!(
        *outcome,
        StreamOutcome::Committed {
            event_type: "assistant/attempt".into(),
            seq: seq_of("assistant/attempt"),
        }
    );

    // 成功的调用：v4 的 StreamChunk 全部齐了，Chat Completions 的块在结束时按序号结束，工具调用的参数规范成紧凑的 JSON
    let (_, replied, outcome) = &attempts[1];
    assert_eq!(
        chunk_types(replied),
        [
            "block-start",
            "reasoning-delta",
            "block-start",
            "text-delta",
            "block-start",
            "tool-call-delta",
            "tool-call-delta",
            "block-end",
            "block-end",
            "block-end",
            "usage",
            "finish",
        ]
    );
    assert_eq!(
        replied[5],
        json!({ "type": "tool-call-delta", "index": 2, "id": "call_1", "name": "bash", "argumentsDelta": "{\"comm" })
    );
    assert_eq!(replied[6]["argumentsDelta"], "and\":\"ls\"}");
    assert_eq!(
        replied[7],
        json!({ "type": "block-end", "index": 0, "block": { "type": "reasoning", "text": "Think." } })
    );
    assert_eq!(
        replied[9],
        json!({ "type": "block-end", "index": 2, "block": { "type": "tool-call", "id": "call_1", "name": "bash", "arguments": "{\"command\":\"ls\"}" } })
    );
    assert_eq!(
        replied[10],
        json!({ "type": "usage", "usage": { "inputTokens": 50, "outputTokens": 10, "totalTokens": 60 } })
    );
    assert_eq!(
        replied[11],
        json!({ "type": "finish", "reason": { "kind": "max-tokens" } })
    );
    assert_eq!(
        *outcome,
        StreamOutcome::Committed {
            event_type: "assistant/message".into(),
            seq: seq_of("assistant/message"),
        }
    );

    // 桌面会话跟随收原来的三种加上 tool-call-delta；手机端的 is_interface_chunk 仍只放行原来的三种
    assert!(!turn::is_interface_chunk(&replied[5]));
    assert!(turn::is_follow_chunk(&replied[5]));
    let interface: Vec<&str> = items
        .iter()
        .filter_map(|item| match item {
            FollowItem::Chunk { chunk, .. } => chunk["type"].as_str(),
            _ => None,
        })
        .collect();
    assert_eq!(
        interface,
        [
            "block-start",
            "reasoning-delta",
            "block-start",
            "text-delta",
            "block-start",
            "tool-call-delta",
            "tool-call-delta",
        ]
    );
    session_shapes::check(home.path());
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

/// 回复写不下：这次调用以 abandoned 结束，这一轮没法记下结束，`agent/error` 从日志取轮次与步数。
#[tokio::test]
async fn a_reply_that_cannot_be_written_abandons_the_attempt() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let gate = Arc::new(tokio::sync::Notify::new());
    let half = json!({ "choices": [{ "delta": { "content": "Half" } }] });
    gateway.then(Scripted::Held(
        format!("data: {half}\n\n"),
        gate.clone(),
        sse(&[json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] })]),
    ));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let frames = collect_frames(&app);
    let errors = collect_errors(&app);
    let id = "session-frames-abandon";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    let mut first = prompt(id);
    first.texts = vec!["Answer briefly".into()];
    turn::prompt(&engine, first).await.unwrap();
    follow_until(
        &mut follow,
        |item| matches!(item, FollowItem::Chunk { chunk, .. } if chunk["type"] == "text-delta"),
    )
    .await;
    // 流到一半时会话日志没了：之后的事件写不下
    let log = ftai_session::paths::session_dir(
        &home.path().join("sessions"),
        Some(&workspace.path().to_string_lossy()),
        id,
    )
    .join(ftai_session::paths::LOG_FILE);
    std::fs::remove_file(&log).unwrap();
    gate.notify_one();
    follow_until(&mut follow, |item| {
        matches!(item, FollowItem::Status { running: false })
    })
    .await;
    let attempts = attempts_of(&frames.lock().unwrap());
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].2, StreamOutcome::Abandoned);
    let errors = errors.lock().unwrap().clone();
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0].agent.id, id);
    assert_eq!((errors[0].turn, errors[0].step), (1, 1));
    assert_eq!(errors[0].error.code, "PATH_NOT_FOUND");
    assert!(!errors[0].error.message.is_empty());
}

#[tokio::test]
async fn agent_request_replaces_the_call_config() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply("One.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Two.", "stop")));
    gateway.then(Scripted::Sse(text_reply("Three.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    // 一个插件：置位后把这次调用换到另一个模型，推理强度与输出上限也换掉；记下默认结论与它当时看到的最后一个事件
    let switch = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (switching, sink, watching) = (switch.clone(), seen.clone(), engine.clone());
    app.context()
        .child("listener")
        .on_waterfall::<AgentRequestPoint, _, _>(move |input: AgentRequest, next| {
            let (switching, sink, watching) = (switching.clone(), sink.clone(), watching.clone());
            async move {
                let events = watching
                    .session(&input.agent.id)
                    .unwrap()
                    .unwrap()
                    .events_json();
                let last = events.last().unwrap()["type"].as_str().unwrap().to_owned();
                let position = (input.turn, input.step);
                let decision = next.run(input).await;
                sink.lock()
                    .unwrap()
                    .push((position, decision.clone(), last));
                if switching.load(std::sync::atomic::Ordering::SeqCst) {
                    AgentRequestDecision::Use(LlmCallConfig {
                        provider: "ftai".into(),
                        model: OTHER_MODEL.into(),
                        reasoning_effort: Some("high".into()),
                        max_tokens: Some(1_000),
                        ..LlmCallConfig::default()
                    })
                } else {
                    decision
                }
            }
        });
    let id = "session-request";
    text_turn(&engine, id, MODEL).await;
    {
        // 默认结论是选中的路由与推理强度；瀑布在 step/start 之后、这一步的输入落盘之前
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, (1, 1));
        assert_eq!(
            seen[0].1,
            AgentRequestDecision::Use(LlmCallConfig {
                provider: "ftai".into(),
                model: MODEL.into(),
                reasoning_effort: Some("medium".into()),
                max_tokens: None,
                ..LlmCallConfig::default()
            })
        );
        assert_eq!(seen[0].2, "step/start");
    }

    // 只换这次调用，不动会话的选择：请求、请求头、回复来源都是最终配置，提示按最终配置写
    switch.store(true, std::sync::atomic::Ordering::SeqCst);
    let second = text_turn(&engine, id, MODEL).await;
    let notice = |from: &str, to: &str| json!([{ "type": "text", "text": format!("[model changed: assistant turns above this point were generated by {from}; the session continues with {to}]") }]);
    let last_user = |events: &[Value]| {
        events
            .iter()
            .rev()
            .find(|event| event["type"] == "user/message")
            .unwrap()["data"]["content"]
            .clone()
    };
    assert!(!kinds_of(&second).contains(&"model/selection".to_owned()));
    assert_eq!(last_user(&second), notice(MODEL, OTHER_MODEL));
    // 输出上限只在这次调用里生效，不写进请求头（v4 的请求头配置只有路由与推理强度）
    assert_eq!(
        find(&second, "request/header")["data"]["header"]["config"],
        json!({ "provider": "ftai", "model": OTHER_MODEL, "reasoningEffort": "high" })
    );
    assert_eq!(find(&second, "request/header")["data"]["reason"], "change");
    assert_eq!(
        find(&second, "request/context")["data"]["model"],
        OTHER_MODEL
    );
    assert_eq!(
        find(&second, "assistant/message")["data"]["message"]["source"]["model"],
        OTHER_MODEL
    );
    // 监听者不再换：回到选中的模型，再提示一次
    switch.store(false, std::sync::atomic::Ordering::SeqCst);
    let third = text_turn(&engine, id, MODEL).await;
    assert_eq!(last_user(&third), notice(OTHER_MODEL, MODEL));

    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests[0]["model"], MODEL);
    assert_eq!(requests[0]["reasoning_effort"], "medium");
    assert_ne!(requests[0]["max_tokens"], 1_000);
    assert_eq!(requests[1]["model"], OTHER_MODEL);
    assert_eq!(requests[1]["reasoning_effort"], "high");
    assert_eq!(requests[1]["max_tokens"], 1_000);
    assert_eq!(requests[2]["model"], MODEL);
    assert_ne!(requests[2]["max_tokens"], 1_000);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn agent_request_failures_end_the_turn_with_the_input_recorded() {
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
    let errors = collect_errors(&app);
    let config = |provider: &str, model: &str| {
        AgentRequestDecision::Use(LlmCallConfig {
            provider: provider.into(),
            model: model.into(),
            reasoning_effort: None,
            max_tokens: None,
            ..LlmCallConfig::default()
        })
    };
    let answers = Arc::new(Mutex::new(VecDeque::from([
        config("ftai", "missing-model"),
        config("missing-provider", MODEL),
        AgentRequestDecision::Failed("plugin crashed".into()),
    ])));
    let pending = answers.clone();
    app.context()
        .child("listener")
        .on_waterfall::<AgentRequestPoint, _, _>(move |_input: AgentRequest, _next| {
            let answer = pending.lock().unwrap().pop_front().unwrap();
            async move { answer }
        });
    let id = "session-request-fail";
    let expected = [
        ("model missing-model is not available", "INVALID_REQUEST"),
        (
            "provider missing-provider is not available",
            "INVALID_REQUEST",
        ),
        ("plugin crashed", "UNKNOWN"),
    ];
    for (turn, (message, code)) in expected.iter().enumerate() {
        let events = text_turn(&engine, id, MODEL).await;
        let kinds = kinds_of(&events);
        assert_eq!(
            kinds[kinds.len() - 3..],
            ["user/message", "step/end", "turn/end"].map(String::from)
        );
        assert!(!kinds.contains(&"request/header".to_owned()));
        assert_eq!(
            events.last().unwrap()["data"]["reason"],
            json!({ "kind": "error", "error": { "message": message, "code": code } })
        );
        let errors = errors.lock().unwrap();
        assert_eq!(errors.len(), turn + 1);
        assert_eq!(errors[turn].turn, turn as u64 + 1);
        assert_eq!(errors[turn].step, 1);
        assert_eq!(errors[turn].error.message, *message);
        assert_eq!(errors[turn].error.code, *code);
    }
    assert!(gateway.requests.lock().unwrap().is_empty());
    session_shapes::check(home.path());
}

#[tokio::test]
async fn cancelling_while_agent_request_waits_returns_the_input() {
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
    let errors = collect_errors(&app);
    let entered = Arc::new(tokio::sync::Notify::new());
    let entering = entered.clone();
    app.context()
        .child("listener")
        .on_waterfall::<AgentRequestPoint, _, _>(move |_input: AgentRequest, _next| {
            let entering = entering.clone();
            async move {
                entering.notify_one();
                std::future::pending::<AgentRequestDecision>().await
            }
        });
    let id = "session-request-stop";
    let session = engine.create(id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(&engine, prompt(id)).await.unwrap();
    entered.notified().await;
    turn::cancel(&engine, id).unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    let kinds = kinds_of(&events);
    // 输入没有写进对话，放回队列；这一轮以取消结束，不算失败
    assert!(!kinds.contains(&"user/message".to_owned()));
    assert_eq!(
        kinds[kinds.len() - 4..],
        ["step/start", "agent/inbox/spliced", "step/end", "turn/end"].map(String::from)
    );
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "user" } })
    );
    assert_eq!(session.inbox().next_turn[0]["source"]["rpcId"], "req-1");
    assert!(errors.lock().unwrap().is_empty());
    assert!(gateway.requests.lock().unwrap().is_empty());
    session_shapes::check(home.path());
}

#[tokio::test]
async fn request_error_listeners_retry_outside_the_builtin_count() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    // 400 不可重试，只有监听者能救；503 监听者不接手，走内置重试，次数从 1 起
    gateway.then(Scripted::Status(400));
    gateway.then(Scripted::Status(503));
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let errors = collect_errors(&app);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    app.context()
        .child("listener")
        .on_waterfall::<AgentRequestErrorPoint, _, _>(move |input: AgentRequestError, next| {
            let sink = sink.clone();
            async move {
                sink.lock().unwrap().push(input.clone());
                if input.failure.code == "INVALID_REQUEST" {
                    Some(RequestErrorAction::Retry)
                } else {
                    next.run(input).await
                }
            }
        });
    let id = "session-request-error";
    let events = text_turn(&engine, id, MODEL).await;
    let tail: Vec<String> = kinds_of(&events)
        .into_iter()
        .skip_while(|kind| kind != "assistant/attempt")
        .collect();
    assert_eq!(
        tail,
        [
            "assistant/attempt",
            "assistant/attempt",
            "llm/retry",
            "llm/retry-started",
            "assistant/message",
            "step/end",
            "turn/end",
        ]
        .map(String::from)
    );
    assert_eq!(find(&events, "llm/retry")["data"]["retry"], 1);
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "completed" })
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), 3);
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert_eq!((seen[0].turn, seen[0].step), (1, 1));
    assert_eq!(seen[0].agent.id, id);
    assert_eq!(seen[0].provider, "ftai");
    assert_eq!(seen[0].failure.message, "upstream failed");
    assert_eq!(seen[0].failure.status, Some(400));
    assert_eq!(seen[1].failure.code, "SERVER");
    assert_eq!(seen[1].failure.status, Some(503));
    assert!(errors.lock().unwrap().is_empty());
    session_shapes::check(home.path());
}

/// `agent/request` 在每次请求之前跑：接手失败的插件可以在重试时换路由，模型收到换模型的提示。
#[tokio::test]
async fn a_retry_can_switch_the_route_through_agent_request() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Status(400));
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let listener = app.context().child("listener");
    let marking = failed.clone();
    listener.on_waterfall::<AgentRequestErrorPoint, _, _>(
        move |_input: AgentRequestError, _next| {
            marking.store(true, std::sync::atomic::Ordering::SeqCst);
            async { Some(RequestErrorAction::Retry) }
        },
    );
    let reading = failed.clone();
    listener.on_waterfall::<AgentRequestPoint, _, _>(move |input: AgentRequest, next| {
        let failed = reading.load(std::sync::atomic::Ordering::SeqCst);
        async move {
            match next.run(input).await {
                AgentRequestDecision::Use(config) if failed => {
                    AgentRequestDecision::Use(LlmCallConfig {
                        model: OTHER_MODEL.into(),
                        ..config
                    })
                }
                other => other,
            }
        }
    });
    let events = text_turn(&engine, "session-request-failover", MODEL).await;
    let tail: Vec<String> = kinds_of(&events)
        .into_iter()
        .skip_while(|kind| kind != "assistant/attempt")
        .collect();
    assert_eq!(
        tail,
        [
            "assistant/attempt",
            "user/message",
            "request/header",
            "request/context",
            "assistant/message",
            "step/end",
            "turn/end",
        ]
        .map(String::from)
    );
    assert_eq!(
        find(&events, "assistant/message")["data"]["message"]["source"]["model"],
        OTHER_MODEL
    );
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(requests[0]["model"], MODEL);
    assert_eq!(requests[1]["model"], OTHER_MODEL);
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

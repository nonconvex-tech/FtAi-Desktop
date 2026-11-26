//! Goal 的端到端：本地起一个按请求编排回复的模型网关（Chat Completions），经界面的方法创建、暂停、继续 Goal，核对宿主
//! 自己一轮一轮地运行、模型在自动的一轮里标记完成后写收尾、用户停下这一轮时暂停、轮数用完时受阻，以及工具的权限。

#[path = "support/session_shapes.rs"]
mod session_shapes;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ftai_agent::engine::{Engine, LiveSession};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, serve_connection};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const MODEL: &str = "deepseek/deepseek-v4-flash";
const SESSION: &str = "goal-session";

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

/// 一次回复：正文、一个工具调用，或送出一段后不再结束（等着被取消）。
enum Reply {
    Text(&'static str),
    Call(&'static str, Value),
    Stall,
}

/// 按第几次请求与请求体决定回复的剧本（只给回复；请求的内容在用例里事后核对，剧本里断言失败不会让用例失败）。
type Script = Box<dyn FnMut(usize, &Value) -> Reply + Send>;

#[derive(Clone)]
struct Gateway {
    requests: Arc<Mutex<Vec<Value>>>,
    script: Arc<Mutex<Script>>,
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
    let index = gateway.requests.lock().unwrap().len();
    let reply = (gateway.script.lock().unwrap())(index, &request);
    gateway.requests.lock().unwrap().push(request);
    match reply {
        Reply::Text(text) => sse(&[
            json!({ "choices": [{ "delta": { "content": text } }] }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
        ])
        .into_response(),
        Reply::Call(name, arguments) => sse(&[
            json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": format!("call_{index}"), "function": { "name": name, "arguments": arguments.to_string() } }] } }] }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
        ])
        .into_response(),
        Reply::Stall => {
            let prefix =
                "data: {\"choices\":[{\"delta\":{\"content\":\"Working\"}}]}\n\n".to_owned();
            let chunks = futures::stream::once(async move { Ok::<_, std::io::Error>(prefix) })
                .chain(futures::stream::pending());
            Body::from_stream(chunks).into_response()
        }
    }
}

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

/// 只有 Agent 核心与 Goal 两个插件的宿主，经一条界面连接调用方法。
struct Host {
    _dir: tempfile::TempDir,
    _app: App,
    engine: Arc<Engine>,
    gateway: Gateway,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
    next_id: u64,
}

async fn host(script: Script) -> Host {
    let gateway = Gateway {
        requests: Arc::default(),
        script: Arc::new(Mutex::new(script)),
    };
    let router = Router::new()
        .route("/api/v1/llm/chat/completions", post(completions))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let config = EngineConfig {
        data_home: dir.path().join("home"),
        agents_home: dir.path().join("agents"),
        default_cwd: workspace,
        http: ftai_llm::http_client().unwrap(),
    };
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: "ftai".into(),
                display_name: "FTAI".into(),
                models: vec![ModelSpec {
                    id: MODEL.into(),
                    name: "DeepSeek V4 Flash".into(),
                    api: ModelApi::OpenaiCompletions,
                    context_window: 200_000,
                    max_output_tokens: 32_768,
                    reasoning_efforts: vec!["medium".into()],
                    default_reasoning_effort: Some("medium".into()),
                    images: true,
                    hidden: false,
                    reserve_output: false,
                    compat: Some(CompletionsCompat {
                        supports_developer_role: false,
                        supports_store: false,
                        max_tokens_field: MaxTokensField::MaxTokens,
                        supports_reasoning_effort: true,
                    }),
                }],
            },
            Arc::new(GatewayRoute(url)),
        )
        .unwrap();
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::goal::plugin()).unwrap();
    app.register(ftai_agent::goal::tools::plugin()).unwrap();
    let names = ["agent", "goal", "tool-goal"];
    app.compose(&names.map(|name| (name, Value::Null))).unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    let engine = app.context().get(ENGINE).unwrap();
    let (to_host, incoming) = mpsc::unbounded_channel();
    let (outgoing, from_host) = mpsc::unbounded_channel();
    tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
    Host {
        _dir: dir,
        _app: app,
        engine,
        gateway,
        to_host,
        from_host,
        next_id: 1,
    }
}

fn setup() -> Value {
    json!({ "permissionPreset": "read-only", "provider": "ftai", "model": MODEL, "reasoningEffort": "medium" })
}

impl Host {
    /// 调用一个界面方法，返回结果或错误。
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(10), self.from_host.recv())
                .await
                .expect("remote call timed out")
                .unwrap();
            let frame: Value = serde_json::from_str(&frame).unwrap();
            if frame["id"] != id {
                continue;
            }
            return match frame.get("error") {
                Some(error) => Err(error.clone()),
                None => Ok(frame["result"].clone()),
            };
        }
    }

    async fn goal(&mut self) -> Value {
        self.call("goals.get", json!({ "sessionId": SESSION }))
            .await
            .unwrap()
    }

    fn session(&self) -> Arc<LiveSession> {
        self.engine.session(SESSION).unwrap().unwrap()
    }

    fn events(&self) -> Vec<Value> {
        self.session().events_json()
    }

    fn requests(&self) -> usize {
        self.gateway.requests.lock().unwrap().len()
    }

    fn request(&self, index: usize) -> Value {
        self.gateway.requests.lock().unwrap()[index].clone()
    }

    /// 等到会话空闲且 Goal 读出来满足 `done`。
    async fn settle(&mut self, what: &str, done: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..200 {
            let goal = self.goal().await;
            if !self.session().running() && done(&goal) {
                return goal;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("timed out waiting for {what}");
    }
}

async fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

fn text_of(message: &Value) -> String {
    match &message["content"] {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part["text"].as_str())
            .collect(),
        _ => String::new(),
    }
}

fn messages(request: &Value) -> &[Value] {
    request["messages"].as_array().map_or(&[], Vec::as_slice)
}

/// 请求里最后一个工具结果解出的 Goal（`{"goal": {...}}`）。
fn goal_in(request: &Value) -> Value {
    messages(request)
        .iter()
        .rev()
        .filter(|message| message["role"] == "tool")
        .find_map(|message| serde_json::from_str::<Value>(&text_of(message)).ok())
        .map(|value| value["goal"].clone())
        .expect("a goal tool result")
}

/// 最后一条工具结果的文本。
fn last_tool_result(request: &Value) -> String {
    messages(request)
        .iter()
        .rev()
        .find(|message| message["role"] == "tool")
        .map(text_of)
        .unwrap_or_default()
}

fn has_text(request: &Value, needle: &str) -> bool {
    messages(request)
        .iter()
        .any(|message| text_of(message).contains(needle))
}

fn of_kind<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["type"] == kind)
        .collect()
}

/// Goal 每一轮的轮次（`user/message` 的来源）。
fn rounds(events: &[Value]) -> Vec<u64> {
    of_kind(events, "user/message")
        .into_iter()
        .filter(|event| event["data"]["source"]["kind"] == "goal")
        .map(|event| event["data"]["source"]["round"].as_u64().unwrap())
        .collect()
}

fn operations(events: &[Value]) -> Vec<String> {
    of_kind(events, "goal/change")
        .into_iter()
        .map(|event| event["data"]["operation"].as_str().unwrap().to_owned())
        .collect()
}

fn reference(goal: &Value) -> Value {
    json!({ "id": goal["id"], "revision": goal["revision"] })
}

#[tokio::test]
async fn rounds_run_until_the_model_completes_the_goal() {
    let mut host = host(Box::new(|index, request| match index {
        0 => Reply::Text("Round one progress."),
        1 => Reply::Call("get_goal", json!({})),
        2 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({ "goal_id": goal["id"], "revision": goal["revision"], "action": "complete" }),
            )
        }
        _ => Reply::Text("Shipped and verified."),
    }))
    .await;

    let created = host
        .call(
            "goals.create",
            json!({ "sessionId": SESSION, "objective": "  Ship the feature  ", "setup": setup() }),
        )
        .await
        .unwrap();
    assert_eq!(created["objective"], "Ship the feature");
    assert_eq!(created["activation"], "armed");
    assert_eq!(created["maxGoalRounds"], 256);

    let goal = host
        .settle("completion", |goal| goal["phase"] == "complete")
        .await;
    assert_eq!(goal["roundsStarted"], 2);
    assert_eq!(goal["activation"], "disarmed");
    // 完成之后不再排下一轮
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(host.requests(), 4);

    assert!(has_text(
        &host.request(0),
        "<goal_round>\nObjective: \"Ship the feature\"\nRound: 1/256\n\nContinue working toward the objective"
    ));
    assert!(has_text(&host.request(1), "Round: 2/256"));
    assert_eq!(goal_in(&host.request(2))["roundsStarted"], 2);
    assert!(last_tool_result(&host.request(3)).contains(r#""phase":"complete""#));
    assert!(has_text(
        &host.request(3),
        "<goal_complete>\nObjective: \"Ship the feature\"\nThe goal is marked complete"
    ));

    let events = host.events();
    assert_eq!(rounds(&events), [1, 2]);
    assert_eq!(operations(&events), ["create", "complete"]);
    // Goal 的每一轮开新的请求系列：进程里第一次请求写 initial 并标明，之后头没变写 series
    let headers: Vec<(Value, Value)> = of_kind(&events, "request/header")
        .into_iter()
        .map(|event| {
            (
                event["data"]["reason"].clone(),
                event["data"]["startsSeries"].clone(),
            )
        })
        .collect();
    assert_eq!(
        headers,
        [
            (json!("initial"), json!(true)),
            (json!("series"), Value::Null)
        ]
    );
    // 自动的一轮里完成：收尾说明随结果排进插话，下一步交给模型
    let notice = of_kind(&events, "user/message")
        .into_iter()
        .find(|event| event["data"]["source"]["kind"] == "tool-goal")
        .expect("the wrap-up notice");
    assert_eq!(
        notice["data"]["source"],
        json!({ "kind": "tool-goal", "form": "notice", "summary": "complete: Ship the feature" })
    );
    // 每一轮之间回到空闲（同 0.12：驱动在空闲时排下一轮）
    assert_eq!(of_kind(&events, "turn/start").len(), 2);
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn stopping_a_round_pauses_the_goal_and_the_app_resumes_it() {
    let mut host = host(Box::new(|_, _| Reply::Stall)).await;
    let goal = host
        .call(
            "goals.create",
            json!({ "sessionId": SESSION, "objective": "Refactor", "setup": setup() }),
        )
        .await
        .unwrap();
    wait_for("round 1", || host.requests() == 1).await;
    // 用户停下 Goal 的这一轮：Goal 暂停
    turn::cancel(&host.engine, SESSION).unwrap();
    let paused = host.settle("pause", |goal| goal["phase"] == "paused").await;
    assert_eq!(paused["activation"], "disarmed");
    assert_eq!(paused["roundsStarted"], 1);

    // 过期的修订被拒绝
    let stale = host
        .call(
            "goals.resume",
            json!({ "sessionId": SESSION, "ref": reference(&goal) }),
        )
        .await
        .unwrap_err();
    assert_eq!(stale["code"], "GOAL_STALE_REVISION");

    // 继续：接着下一轮；界面暂停时停下正在跑的这一轮
    let resumed = host
        .call(
            "goals.resume",
            json!({ "sessionId": SESSION, "ref": reference(&paused) }),
        )
        .await
        .unwrap();
    assert_eq!(resumed["activation"], "armed");
    wait_for("round 2", || host.requests() == 2).await;
    host.call(
        "goals.pause",
        json!({ "sessionId": SESSION, "ref": reference(&resumed) }),
    )
    .await
    .unwrap();
    host.settle("second pause", |goal| goal["phase"] == "paused")
        .await;

    let events = host.events();
    assert_eq!(rounds(&events), [1, 2]);
    assert_eq!(operations(&events), ["create", "pause", "resume", "pause"]);
    let ends: Vec<Value> = of_kind(&events, "turn/end")
        .into_iter()
        .map(|event| event["data"]["reason"].clone())
        .collect();
    assert_eq!(
        ends,
        [
            json!({ "kind": "aborted", "reason": { "kind": "user" } }),
            json!({ "kind": "aborted", "reason": { "kind": "user" } }),
        ]
    );
    // 清除之后没有 Goal
    let latest = host.goal().await;
    host.call(
        "goals.clear",
        json!({ "sessionId": SESSION, "ref": reference(&latest) }),
    )
    .await
    .unwrap();
    assert_eq!(host.goal().await, Value::Null);
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn the_model_creates_a_goal_and_the_round_limit_blocks_it() {
    let mut host = host(Box::new(|index, request| match index {
        // 用户直接的请求里模型创建 Goal
        0 => Reply::Call(
            "create_goal",
            json!({ "objective": "Polish the docs", "max_goal_rounds": 1 }),
        ),
        1 => Reply::Text("Goal created."),
        // 自动的一轮里：不到轮数不能标记受阻，暂停要用户直接要求
        2 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({ "goal_id": goal["id"], "revision": goal["revision"], "action": "blocked", "blocked_reason": "stuck" }),
            )
        }
        3 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({ "goal_id": goal["id"], "revision": goal["revision"], "action": "pause" }),
            )
        }
        _ => Reply::Text("Round one done."),
    }))
    .await;
    turn::prompt(
        &host.engine,
        Prompt {
            session_id: SESSION.into(),
            request_id: "req-1".into(),
            texts: vec!["Keep polishing the docs until they are done".into()],
            attachments: Vec::new(),
            setup: Some(Setup {
                cwd: None,
                permission_preset: "read-only".into(),
                provider: "ftai".into(),
                model: MODEL.into(),
                reasoning_effort: Some("medium".into()),
            }),
            mode: Mode::Queue,
            client_time_zone: None,
        },
    )
    .await
    .unwrap();
    let goal = host
        .settle("round limit", |goal| goal["phase"] == "blocked")
        .await;
    assert_eq!(
        goal["blockedReason"],
        json!({ "code": "round-limit", "message": "Goal reached its configured limit of 1 rounds." })
    );
    assert_eq!(goal["activation"], "disarmed");
    assert_eq!(host.requests(), 5);
    assert!(last_tool_result(&host.request(1)).contains(r#""maxGoalRounds":1"#));
    assert_eq!(
        last_tool_result(&host.request(3)),
        "Error: blocked requires at least 3 consecutive goal rounds; current round is 1"
    );
    assert_eq!(
        last_tool_result(&host.request(4)),
        "Error: this goal operation requires a direct human turn on a top-level agent"
    );

    let events = host.events();
    assert_eq!(rounds(&events), [1]);
    assert_eq!(operations(&events), ["create", "block"]);
    let codes: Vec<Value> = of_kind(&events, "tool/result")
        .into_iter()
        .map(|event| event["data"]["error"]["code"].clone())
        .collect();
    assert_eq!(
        codes,
        [
            Value::Null,
            json!("GOAL_TOOL_BLOCK_THRESHOLD"),
            json!("GOAL_TOOL_AUTHORITY_REQUIRED"),
        ]
    );
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn update_goal_rejects_non_positive_round_caps_and_resuming_paused_goals() {
    let mut host = host(Box::new(|index, request| match index {
        0 => Reply::Call("create_goal", json!({ "objective": "Finish cleanup" })),
        1 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({ "goal_id": goal["id"], "revision": goal["revision"], "action": "edit", "max_goal_rounds": 0 }),
            )
        }
        2 => {
            let goal = host_goal_from(request);
            Reply::Call(
                "update_goal",
                json!({ "goal_id": goal["id"], "revision": goal["revision"], "action": "edit", "max_goal_rounds": -2 }),
            )
        }
        3 => {
            let goal = host_goal_from(request);
            Reply::Call(
                "update_goal",
                json!({ "goal_id": goal["id"], "revision": goal["revision"], "action": "edit", "max_goal_rounds": 2 }),
            )
        }
        4 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({ "goal_id": goal["id"], "revision": goal["revision"], "action": "pause" }),
            )
        }
        5 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({ "goal_id": goal["id"], "revision": goal["revision"], "action": "resume" }),
            )
        }
        _ => Reply::Text("Paused."),
    }))
    .await;

    // 在单个直接用户轮次内依次验证 edit 拒绝 0/-2、正常修改上限、暂停后模型 resume 被拒
    turn::prompt(
        &host.engine,
        Prompt {
            session_id: SESSION.into(),
            request_id: "req-edit".into(),
            texts: vec!["Create a goal and test edit bounds".into()],
            attachments: Vec::new(),
            setup: Some(Setup {
                cwd: None,
                permission_preset: "read-only".into(),
                provider: "ftai".into(),
                model: MODEL.into(),
                reasoning_effort: Some("medium".into()),
            }),
            mode: Mode::Queue,
            client_time_zone: None,
        },
    )
    .await
    .unwrap();
    let goal = host
        .settle("paused", |goal| goal["phase"] == "paused")
        .await;
    assert_eq!(goal["maxGoalRounds"], 2);
    assert!(
        last_tool_result(&host.request(2))
            .contains("maxGoalRounds must be a positive safe integer")
    );
    assert!(
        last_tool_result(&host.request(3))
            .contains("maxGoalRounds must be a positive safe integer")
    );
    assert_eq!(
        last_tool_result(&host.request(6)),
        "Error: the model cannot resume a paused goal; the user must resume it"
    );
    let codes: Vec<Value> = of_kind(&host.events(), "tool/result")
        .into_iter()
        .map(|event| event["data"]["error"]["code"].clone())
        .collect();
    assert_eq!(
        codes,
        [
            Value::Null,
            json!("GOAL_INVALID_MAX_ROUNDS"),
            json!("GOAL_INVALID_MAX_ROUNDS"),
            Value::Null,
            Value::Null,
            json!("GOAL_TOOL_RESUME_PAUSED"),
        ]
    );
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn update_goal_accepts_strict_schema_placeholders_for_non_edit_actions() {
    let mut host = host(Box::new(|index, request| match index {
        0 => Reply::Call(
            "create_goal",
            json!({ "objective": "Sync plugins", "max_goal_rounds": 5 }),
        ),
        1 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({
                    "goal_id": goal["id"],
                    "revision": goal["revision"],
                    "action": "pause",
                    "objective": "",
                    "max_goal_rounds": 0,
                    "blocked_reason": "",
                }),
            )
        }
        2 => {
            let goal = goal_in(request);
            // 仍携带 0 占位值调用 resume：应通过参数检查，并命中 GOAL_TOOL_RESUME_PAUSED（而非 GOAL_TOOL_INVALID_UPDATE）
            Reply::Call(
                "update_goal",
                json!({
                    "goal_id": goal["id"],
                    "revision": goal["revision"],
                    "action": "resume",
                    "objective": "",
                    "max_goal_rounds": 0,
                    "blocked_reason": "",
                }),
            )
        }
        3 => Reply::Text("Paused with placeholders."),
        // 用户恢复后进入自动第 1 轮：先传非零 max_goal_rounds（仍应被拒），再传 0 占位值完成 Goal
        4 => Reply::Call("get_goal", json!({})),
        5 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({
                    "goal_id": goal["id"],
                    "revision": goal["revision"],
                    "action": "complete",
                    "objective": "",
                    "max_goal_rounds": 24,
                    "blocked_reason": "",
                }),
            )
        }
        6 => {
            let goal = host_goal_from(request);
            Reply::Call(
                "update_goal",
                json!({
                    "goal_id": goal["id"],
                    "revision": goal["revision"],
                    "action": "complete",
                    "objective": "",
                    "max_goal_rounds": 0,
                    "blocked_reason": "",
                }),
            )
        }
        7 => Reply::Text("All synced and complete."),
        // 再在直接用户轮次验证 blocked 带 0 占位值
        8 => Reply::Call(
            "create_goal",
            json!({ "objective": "Deploy release", "max_goal_rounds": 5 }),
        ),
        9 => {
            let goal = goal_in(request);
            Reply::Call(
                "update_goal",
                json!({
                    "goal_id": goal["id"],
                    "revision": goal["revision"],
                    "action": "blocked",
                    "objective": "",
                    "max_goal_rounds": 0,
                    "blocked_reason": "CI credentials expired",
                }),
            )
        }
        _ => Reply::Text("Reported blocker."),
    }))
    .await;

    turn::prompt(
        &host.engine,
        Prompt {
            session_id: SESSION.into(),
            request_id: "req-placeholder-1".into(),
            texts: vec!["Create and pause a goal".into()],
            attachments: Vec::new(),
            setup: Some(Setup {
                cwd: None,
                permission_preset: "read-only".into(),
                provider: "ftai".into(),
                model: MODEL.into(),
                reasoning_effort: Some("medium".into()),
            }),
            mode: Mode::Queue,
            client_time_zone: None,
        },
    )
    .await
    .unwrap();
    let paused = host
        .settle("paused", |goal| goal["phase"] == "paused")
        .await;
    assert_eq!(paused["revision"], 2);

    // 用户恢复后触发自动轮次，在自动轮次中完成 Goal
    host.call(
        "goals.resume",
        json!({ "sessionId": SESSION, "ref": reference(&paused) }),
    )
    .await
    .unwrap();
    let completed = host
        .settle("complete", |goal| goal["phase"] == "complete")
        .await;
    assert_eq!(completed["revision"], 4);
    assert!(has_text(&host.request(7), "<goal_complete>"));

    // 下一轮直接用户消息验证 blocked 带 0 占位值同样放行
    turn::prompt(
        &host.engine,
        Prompt {
            session_id: SESSION.into(),
            request_id: "req-placeholder-2".into(),
            texts: vec!["Create another goal and block it".into()],
            attachments: Vec::new(),
            setup: None,
            mode: Mode::Queue,
            client_time_zone: None,
        },
    )
    .await
    .unwrap();
    let blocked = host
        .settle("blocked", |goal| goal["phase"] == "blocked")
        .await;
    assert_eq!(
        blocked["blockedReason"],
        json!({ "code": "model-reported", "message": "CI credentials expired" })
    );

    let codes: Vec<Value> = of_kind(&host.events(), "tool/result")
        .into_iter()
        .map(|event| event["data"]["error"]["code"].clone())
        .collect();
    assert_eq!(
        codes,
        [
            Value::Null,                       // create_goal
            Value::Null,                       // pause (max_goal_rounds: 0)
            json!("GOAL_TOOL_RESUME_PAUSED"), // resume (max_goal_rounds: 0 -> passed placeholder check)
            Value::Null,                      // get_goal
            json!("GOAL_TOOL_INVALID_UPDATE"), // complete (max_goal_rounds: 24 -> still rejected)
            Value::Null,                      // complete (max_goal_rounds: 0)
            Value::Null,                      // create_goal #2
            Value::Null,                      // blocked (max_goal_rounds: 0)
        ]
    );
    session_shapes::check(&host._dir.path().join("home"));
}

/// 从请求里取最近一次成功的 Goal 工具结果（出错的调用返回文本，跳过后沿用上一条成功的快照）。
fn host_goal_from(request: &Value) -> Value {
    messages(request)
        .iter()
        .rev()
        .filter(|message| message["role"] == "tool")
        .find_map(|message| serde_json::from_str::<Value>(&text_of(message)).ok())
        .map(|value| value["goal"].clone())
        .expect("a prior successful goal tool result")
}

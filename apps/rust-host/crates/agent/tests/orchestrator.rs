//! Orchestrator 模式的端到端：本地起一个按请求编排回复的模型网关（Chat Completions），核对规划模型交出计划后下一轮
//! 换成执行模型、执行模型交回后回到规划模型，协议段、工具与门禁随阶段变，以及这一轮被停下时不接着自动跑。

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
use ftai_agent::orchestrator::{PHASE_EVENT, Pair, RoleModel, SELECTION_EVENT, model_id};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{
    CredentialSource, LLM, ModelRoutes, OrchestratorModels, OrchestratorRole, RouteHandle,
};
use ftai_remote::{REMOTE, Remote};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};

const PLANNER: &str = "strong";
const EXECUTOR: &str = "fast";
const SESSION: &str = "orchestrator-session";
/// 路由上那一对模型的 id。
const ENTRY: &str = "default";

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

/// Agent 核心加文件工具、计划模式、Goal 与 Orchestrator 的宿主。
struct Host {
    _dir: tempfile::TempDir,
    _app: App,
    engine: Arc<Engine>,
    gateway: Gateway,
    /// 网关那条路由的句柄：用例里换它配的模型对。
    route: RouteHandle,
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
    app.context().provide(REMOTE, remote).unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    let route = routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: "ftai".into(),
                display_name: "FTAI".into(),
                models: [PLANNER, EXECUTOR].map(model_spec).to_vec(),
            },
            Arc::new(GatewayRoute(url)),
        )
        .unwrap();
    // 这条路由给 Orchestrator 配了一对模型：模型目录里多出它的一项
    let role = |model: &str| OrchestratorRole {
        model: model.into(),
        reasoning_effort: Some("medium".into()),
    };
    route.set_orchestrators(vec![OrchestratorModels {
        id: ENTRY.into(),
        name: "Orchestrator".into(),
        planner: role(PLANNER),
        executor: role(EXECUTOR),
    }]);
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::fs::plugin()).unwrap();
    app.register(ftai_agent::fs::tools::plugin()).unwrap();
    app.register(ftai_agent::subagent::plugin()).unwrap();
    app.register(ftai_agent::goal::plugin()).unwrap();
    app.register(ftai_agent::goal::tools::plugin()).unwrap();
    app.register(ftai_agent::orchestrator::plugin()).unwrap();
    let names = [
        "agent",
        "fs",
        "tool-fs",
        "subagent",
        "goal",
        "tool-goal",
        "orchestrator",
    ];
    app.compose(&names.map(|name| (name, Value::Null))).unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    let engine = app.context().get(ENGINE).unwrap();
    Host {
        _dir: dir,
        _app: app,
        engine,
        gateway,
        route,
    }
}

fn model_spec(id: &str) -> ModelSpec {
    ModelSpec {
        id: id.into(),
        name: id.into(),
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
    }
}

fn role(model: &str) -> RoleModel {
    RoleModel {
        provider: "ftai".into(),
        model: model.into(),
        reasoning_effort: Some("medium".into()),
    }
}

fn pair() -> Pair {
    Pair {
        id: ENTRY.into(),
        planner: role(PLANNER),
        executor: role(EXECUTOR),
    }
}

impl Host {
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

    /// 建会话并开 Orchestrator 模式。
    async fn orchestrate(&self) {
        let session = self.engine.create(SESSION, None).await.unwrap();
        self.engine
            .select_orchestrator(&session, Some(&pair()))
            .unwrap();
    }

    /// 用户发一条消息，界面选着 Orchestrator 项。
    async fn send(&self, request_id: &str, text: &str, mode: Mode) {
        self.send_with(request_id, text, mode, &model_id(ENTRY))
            .await;
    }

    /// 用户发一条消息，界面选着 `model`。
    async fn send_with(&self, request_id: &str, text: &str, mode: Mode, model: &str) {
        turn::prompt(
            &self.engine,
            Prompt {
                session_id: SESSION.into(),
                request_id: request_id.into(),
                texts: vec![text.into()],
                attachments: Vec::new(),
                setup: Some(Setup {
                    cwd: None,
                    permission_preset: "danger-full-access".into(),
                    provider: "ftai".into(),
                    model: model.into(),
                    reasoning_effort: Some("medium".into()),
                }),
                mode,
                client_time_zone: None,
            },
        )
        .await
        .unwrap();
    }

    /// 等到发出了 `requests` 次请求且会话空闲。
    async fn idle_after(&self, requests: usize) {
        for _ in 0..200 {
            if self.requests() >= requests && !self.session().running() {
                // 空闲之后不再自己接着跑
                tokio::time::sleep(Duration::from_millis(200)).await;
                assert_eq!(self.requests(), requests);
                assert!(!self.session().running());
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!(
            "timed out waiting for {requests} requests, saw {}",
            self.requests()
        );
    }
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

fn has_text(request: &Value, needle: &str) -> bool {
    messages(request)
        .iter()
        .any(|message| text_of(message).contains(needle))
}

fn system(request: &Value) -> String {
    messages(request)
        .iter()
        .filter(|message| message["role"] == "system")
        .map(text_of)
        .collect()
}

fn last_tool_result(request: &Value) -> String {
    messages(request)
        .iter()
        .rev()
        .find(|message| message["role"] == "tool")
        .map(text_of)
        .unwrap_or_default()
}

fn tool_names(request: &Value) -> Vec<String> {
    request["tools"]
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str().map(str::to_owned))
        .collect()
}

/// 会话里这个模式的消息，按顺序给出各自的种类。
fn forms(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .filter(|event| event["type"] == "user/message")
        .filter(|event| event["data"]["source"]["kind"] == "orchestrator")
        .filter_map(|event| event["data"]["source"]["form"].as_str().map(str::to_owned))
        .collect()
}

/// 会话最后一次记下的这一对模型；没记过或关掉了为 null。
fn selected(session: &LiveSession) -> Value {
    session
        .events_json()
        .iter()
        .rev()
        .find(|event| event["type"] == SELECTION_EVENT)
        .map_or(Value::Null, |event| event["data"]["pair"].clone())
}

fn count(events: &[Value], kind: &str) -> usize {
    events.iter().filter(|event| event["type"] == kind).count()
}

const PLAN: &str = "# Rename\n\n1. Rename `old` to `new` in src/lib.rs.\n\nRe-plan if:\n- `old` has other callers.";

#[tokio::test]
async fn the_plan_is_handed_to_the_execution_model_and_handed_back_for_review() {
    let host = host(Box::new(|index, _| match index {
        0 => Reply::Call("exit_plan_mode", json!({ "plan": PLAN })),
        1 => Reply::Call(
            "enter_plan_mode",
            json!({ "reason": "`old` has two other callers in src/main.rs." }),
        ),
        _ => Reply::Text("The rename needs a decision from you."),
    }))
    .await;
    host.orchestrate().await;
    host.send("req-1", "Rename old to new", Mode::Queue).await;
    host.idle_after(3).await;

    // 规划轮：规划模型，规划的协议段，交接工具在、子 agent 与 Goal 的工具收起
    let planning = host.request(0);
    assert_eq!(planning["model"], PLANNER);
    assert!(system(&planning).contains("## Plan mode"));
    assert!(!system(&planning).contains("## Execution mode"));
    let tools = tool_names(&planning);
    assert!(tools.contains(&"exit_plan_mode".to_owned()));
    assert!(tools.contains(&"enter_plan_mode".to_owned()));
    assert!(tools.contains(&"edit".to_owned()));
    assert!(!tools.contains(&"list_agents".to_owned()));
    assert!(!tools.contains(&"subagent".to_owned()));
    assert!(!tools.iter().any(|name| name.ends_with("_goal")));
    assert!(!system(&planning).contains("edit-and-verify"));

    // 执行轮：执行模型，执行的协议段，计划随交接消息给出
    let executing = host.request(1);
    assert_eq!(executing["model"], EXECUTOR);
    assert!(system(&executing).contains("## Execution mode"));
    assert!(!system(&executing).contains("## Plan mode"));
    assert!(!system(&executing).contains("investigate-first"));
    assert!(has_text(&executing, "[plan handoff] Plan mode is off"));
    assert!(has_text(&executing, "<plan>\n# Rename"));
    assert_eq!(
        last_tool_result(&executing),
        "Handed to the execution model."
    );

    // 交回：又是规划模型，执行模型的报告随交回消息给出
    let review = host.request(2);
    assert_eq!(review["model"], PLANNER);
    assert!(system(&review).contains("## Plan mode"));
    assert!(has_text(&review, "[plan review] Plan mode is on"));
    assert!(has_text(
        &review,
        "<report>\n`old` has two other callers in src/main.rs.\n</report>"
    ));

    let events = host.events();
    assert_eq!(forms(&events), ["handoff", "handback"]);
    // 从头到尾是同一轮，中间换了两次模型
    assert_eq!(count(&events, "turn/start"), 1);
    assert_eq!(count(&events, PHASE_EVENT), 2);
    assert!(!host.session().inbox().has_pending());
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn an_execution_model_that_stops_without_handing_back_is_handed_back() {
    // 执行模型说完下一步要做什么就停下了：宿主替它交回，规划模型核对之后收尾
    let host = host(Box::new(|index, _| match index {
        0 => Reply::Call("exit_plan_mode", json!({ "plan": PLAN })),
        1 => Reply::Text("Step 2: run the tests next."),
        _ => Reply::Text("The rename is done and the tests pass."),
    }))
    .await;
    host.orchestrate().await;
    host.send("req-1", "Rename old to new", Mode::Queue).await;
    host.idle_after(3).await;

    let review = host.request(2);
    assert_eq!(review["model"], PLANNER);
    assert!(system(&review).contains("## Plan mode"));
    assert!(has_text(
        &review,
        "The execution model finished its run without calling `enter_plan_mode`"
    ));
    assert!(has_text(
        &review,
        "<report>\nStep 2: run the tests next.\n</report>"
    ));

    let events = host.events();
    assert_eq!(forms(&events), ["handoff", "handback"]);
    // 规划模型自己停下时这一轮才结束：还是同一轮，队列里没有剩下的消息
    assert_eq!(count(&events, "turn/start"), 1);
    assert_eq!(count(&events, PHASE_EVENT), 2);
    assert!(!host.session().inbox().has_pending());
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn editing_tools_are_refused_while_planning() {
    let host = host(Box::new(|index, _| match index {
        0 => Reply::Call(
            "write",
            json!({ "path": "notes.txt", "content": "changed while planning" }),
        ),
        _ => Reply::Text("I can only plan here."),
    }))
    .await;
    host.orchestrate().await;
    host.send("req-1", "Write a note", Mode::Queue).await;
    host.idle_after(2).await;

    assert!(
        last_tool_result(&host.request(1)).contains("Plan mode is on and `write` changes files")
    );
    assert!(!host._dir.path().join("workspace/notes.txt").exists());
    // 没有交接：没有换过模型
    let events = host.events();
    assert_eq!(count(&events, "turn/start"), 1);
    assert_eq!(count(&events, PHASE_EVENT), 0);
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_user_message_during_execution_forces_a_handback() {
    // 执行模型的第一次请求等到用户的插话排进去之后才答复，插话就在它的下一步到达
    let steered = Arc::new(AtomicBool::new(false));
    let waiting = steered.clone();
    let host = host(Box::new(move |index, _| match index {
        0 => Reply::Call("exit_plan_mode", json!({ "plan": PLAN })),
        1 => {
            for _ in 0..500 {
                if waiting.load(Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Reply::Call("read", json!({ "path": "missing.txt" }))
        }
        // 要求交回之后还去调别的工具：被拒绝
        2 => Reply::Call("read", json!({ "path": "missing.txt" })),
        3 => Reply::Call(
            "enter_plan_mode",
            json!({ "reason": "Step 1 not started." }),
        ),
        _ => Reply::Text("Stopped as you asked."),
    }))
    .await;
    host.orchestrate().await;
    host.send("req-1", "Rename old to new", Mode::Queue).await;
    for _ in 0..500 {
        if host.session().running() && forms(&host.events()) == ["handoff"] {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    host.send("req-2", "Actually, stop.", Mode::Steer).await;
    steered.store(true, Ordering::SeqCst);
    host.idle_after(5).await;

    // 用户的消息到了执行模型那里时要求交回一次；之后别的工具被拒绝，直到交回
    assert_eq!(
        forms(&host.events()),
        ["handoff", "review-request", "handback"]
    );
    let requested = host.request(2);
    assert_eq!(requested["model"], EXECUTOR);
    assert!(has_text(&requested, "Actually, stop."));
    assert!(has_text(
        &requested,
        "[plan review due] The user sent the message above while you were working."
    ));
    assert!(last_tool_result(&host.request(3)).contains("A plan review is due: `read` is refused"));
    // 交回之后由规划模型对照用户的消息复查
    let review = host.request(4);
    assert_eq!(review["model"], PLANNER);
    assert!(has_text(
        &review,
        "<report>\nStep 1 not started.\n</report>"
    ));
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn a_stopped_execution_starts_over_from_planning() {
    let host = host(Box::new(|index, _| match index {
        0 => Reply::Call("exit_plan_mode", json!({ "plan": PLAN })),
        1 => Reply::Stall,
        _ => Reply::Text("Planning again."),
    }))
    .await;
    host.orchestrate().await;
    host.send("req-1", "Rename old to new", Mode::Queue).await;
    for _ in 0..200 {
        if host.requests() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // 执行当中停下：不再自动接着跑，下一条用户消息从规划开始
    turn::cancel(&host.engine, SESSION).unwrap();
    host.idle_after(2).await;
    host.send("req-2", "Try again", Mode::Queue).await;
    host.idle_after(3).await;
    assert_eq!(host.request(1)["model"], EXECUTOR);
    assert_eq!(host.request(2)["model"], PLANNER);
    assert!(system(&host.request(2)).contains("## Plan mode"));
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn sessions_without_the_mode_are_untouched() {
    let host = host(Box::new(|index, _| match index {
        0 => Reply::Call("exit_plan_mode", json!({ "plan": PLAN })),
        _ => Reply::Text("Done."),
    }))
    .await;
    host.send_with("req-1", "Hello", Mode::Queue, PLANNER).await;
    host.idle_after(2).await;

    let first = host.request(0);
    assert!(!system(&first).contains("## Plan mode"));
    let tools = tool_names(&first);
    assert!(!tools.contains(&"exit_plan_mode".to_owned()));
    assert!(!tools.contains(&"enter_plan_mode".to_owned()));
    assert!(tools.contains(&"list_agents".to_owned()));
    assert!(tools.iter().any(|name| name.ends_with("_goal")));
    assert_eq!(
        last_tool_result(&host.request(1)),
        "Unknown tool: exit_plan_mode"
    );
    assert_eq!(count(&host.events(), "turn/start"), 1);
}

#[tokio::test]
async fn the_mode_needs_an_execution_model_with_a_window_no_smaller_and_no_goal() {
    let host = host(Box::new(|_, _| Reply::Text("ok"))).await;
    let session = host.engine.create(SESSION, None).await.unwrap();
    let unknown = Pair {
        id: ENTRY.into(),
        planner: role(PLANNER),
        executor: role("missing"),
    };
    assert!(
        host.engine
            .select_orchestrator(&session, Some(&unknown))
            .is_err()
    );
    assert_eq!(selected(&session), Value::Null);

    host.engine
        .select_orchestrator(&session, Some(&pair()))
        .unwrap();
    assert_eq!(selected(&session), serde_json::to_value(pair()).unwrap());
    // 关掉之后撤下这个模式的组合
    host.engine.select_orchestrator(&session, None).unwrap();
    assert_eq!(selected(&session), Value::Null);
}

#[tokio::test]
async fn picking_the_orchestrator_entry_turns_the_mode_on_and_another_model_turns_it_off() {
    let host = host(Box::new(|index, _| match index {
        0 => Reply::Text("Nothing to do yet."),
        _ => Reply::Text("Plain answer."),
    }))
    .await;
    // 模型目录：路由的模型清单末尾是 Orchestrator 项，没有可选的推理强度
    let catalog = serde_json::to_value(host.engine.model_catalog()).unwrap();
    let models = catalog["providers"][0]["models"].as_array().unwrap();
    assert_eq!(models.len(), 3);
    assert_eq!(models[2]["id"], model_id(ENTRY));
    assert_eq!(models[2]["name"], "Orchestrator");
    assert_eq!(models[2]["reasoningEfforts"], json!([]));
    assert_eq!(
        models[2]["orchestrator"],
        json!({ "planner": PLANNER, "executor": EXECUTOR })
    );
    assert!(models[0].get("orchestrator").is_none());
    assert!(catalog.get("defaultOrchestrator").is_none());

    // 界面选着 Orchestrator 项发送：开这个模式，请求用规划模型
    host.send_with("req-1", "Hello", Mode::Queue, &model_id(ENTRY))
        .await;
    host.idle_after(1).await;
    let session = host.session();
    assert_eq!(selected(&session), serde_json::to_value(pair()).unwrap());
    assert_eq!(host.request(0)["model"], PLANNER);
    assert!(system(&host.request(0)).contains("## Plan mode"));
    // 会话目录里它选着的是 Orchestrator 项；新会话默认也用它，默认模型给的是规划模型
    let row = serde_json::to_value(&host.engine.catalog()[0]).unwrap();
    assert_eq!(
        row["model"],
        json!({ "providerName": "ftai", "model": model_id(ENTRY) })
    );
    let mut catalog = Value::Null;
    for _ in 0..100 {
        catalog = serde_json::to_value(host.engine.model_catalog()).unwrap();
        if catalog.get("defaultOrchestrator").is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(catalog["defaultOrchestrator"], model_id(ENTRY));
    assert_eq!(catalog["defaultSelection"]["model"], PLANNER);

    // 换成普通模型发送：这个模式关掉，请求用选的模型，没有协议段
    host.send_with("req-2", "Hello again", Mode::Queue, EXECUTOR)
        .await;
    host.idle_after(2).await;
    assert_eq!(selected(&session), Value::Null);
    assert_eq!(host.request(1)["model"], EXECUTOR);
    assert!(!system(&host.request(1)).contains("## Plan mode"));
    let row = serde_json::to_value(&host.engine.catalog()[0]).unwrap();
    assert_eq!(row["model"]["model"], EXECUTOR);
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn a_route_offers_every_usable_pair_as_its_own_entry() {
    let host = host(Box::new(|_, _| Reply::Text("ok"))).await;
    let entry = |id: &str, name: &str, planner: &str, executor: &str| OrchestratorModels {
        id: id.into(),
        name: name.into(),
        planner: OrchestratorRole {
            model: planner.into(),
            reasoning_effort: None,
        },
        executor: OrchestratorRole {
            model: executor.into(),
            reasoning_effort: None,
        },
    };
    host.route.set_orchestrators(vec![
        entry("deep", "Orchestrator (Deep)", PLANNER, EXECUTOR),
        // 执行模型不在清单里的不提供；id 重复的只算第一个
        entry("broken", "Broken", PLANNER, "missing"),
        entry("deep", "Duplicate", EXECUTOR, EXECUTOR),
        entry("quick", "Orchestrator (Quick)", EXECUTOR, EXECUTOR),
    ]);
    let catalog = serde_json::to_value(host.engine.model_catalog()).unwrap();
    let offered: Vec<(String, String)> = catalog["providers"][0]["models"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|model| model.get("orchestrator").is_some())
        .map(|model| {
            (
                model["id"].as_str().unwrap().to_owned(),
                model["name"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    assert_eq!(
        offered,
        [
            (model_id("deep"), "Orchestrator (Deep)".to_owned()),
            (model_id("quick"), "Orchestrator (Quick)".to_owned()),
        ]
    );

    // 选第二项：会话记下的是那一对，会话目录里选着的也是那一项；不提供的那一项选不了
    let session = host.engine.create(SESSION, None).await.unwrap();
    host.engine
        .select_model(&session, "ftai", &model_id("quick"), None)
        .unwrap();
    assert_eq!(selected(&session)["id"], "quick");
    assert_eq!(selected(&session)["planner"]["model"], EXECUTOR);
    let row = serde_json::to_value(&host.engine.catalog()[0]).unwrap();
    assert_eq!(row["model"]["model"], model_id("quick"));
    assert!(
        host.engine
            .select_model(&session, "ftai", &model_id("broken"), None)
            .is_err()
    );
    assert_eq!(selected(&session)["id"], "quick");
}

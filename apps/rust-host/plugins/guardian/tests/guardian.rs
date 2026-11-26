//! 「替我审批」接在核心上：本地起一个模拟的模型网关（会话的模型与审查模型共用，按请求正文区分），跑真的一轮，核对审查结论
//! 就是最终结果（不记 asked/decided、不弹卡）、审计、失败与超时、取消补记、连续拒绝熔断与运行环境段（照 0.12
//! guardian.test.ts 的行为）。

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ftai_agent::engine::{Engine, FollowItem};
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
    ToolExecution, ToolSchema,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_guardian::DENIAL_LIMIT_REASON;
use ftai_plugin_guardian::messages::{
    GUARDIAN_CONTEXT, GUARDIAN_SUBAGENT_CONTEXT, TIMEOUT_MESSAGE, rejection_message,
    rejection_message_for, timeout_message,
};
use ftai_remote::{REMOTE, Remote};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

/// 第三方路由：审查用会话当前的模型，不读服务端配置（账号插件不在也能审查）。
const PROVIDER: &str = "gateway";
const MODEL: &str = "m1";
const REVIEW_MARKER: &str = ">>> APPROVAL REQUEST START";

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

/// 审查模型的一次回复。
enum Review {
    Text(String),
    /// 不回复也不结束（等超时或取消）。
    Stall,
}

#[derive(Clone, Default)]
struct Gateway {
    /// 会话模型的回复，用完了只回「ok」。
    steps: Arc<Mutex<VecDeque<String>>>,
    /// 委派子 agent 模型的回复，避免与父会话竞争同一个回复队列。
    subagent_steps: Arc<Mutex<VecDeque<String>>>,
    reviews: Arc<Mutex<VecDeque<Review>>>,
    step_requests: Arc<Mutex<Vec<Value>>>,
    review_requests: Arc<Mutex<Vec<Value>>>,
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

fn verdict(outcome: &str, rationale: &str) -> Review {
    Review::Text(
        json!({ "risk_level": "high", "user_authorization": "low", "outcome": outcome, "rationale": rationale })
            .to_string(),
    )
}

async fn completions(State(gateway): State<Gateway>, body: String) -> Response {
    let request: Value = serde_json::from_str(&body).unwrap();
    if !body.contains(REVIEW_MARKER) {
        gateway.step_requests.lock().unwrap().push(request);
        let reply = if body.contains("You are a delegated subagent:") {
            gateway.subagent_steps.lock().unwrap().pop_front()
        } else {
            gateway.steps.lock().unwrap().pop_front()
        };
        return reply.unwrap_or_else(|| text_reply("ok")).into_response();
    }
    gateway.review_requests.lock().unwrap().push(request);
    let reply = gateway.reviews.lock().unwrap().pop_front();
    match reply.expect("an unexpected review") {
        Review::Text(text) => text_reply(&text).into_response(),
        Review::Stall => {
            Body::from_stream(futures::stream::pending::<Result<String, std::io::Error>>())
                .into_response()
        }
    }
}

struct Harness {
    _home: tempfile::TempDir,
    _app: App,
    engine: Arc<Engine>,
    gateway: Gateway,
    audit: PathBuf,
}

struct Done;

impl ToolExecutor for Done {
    fn execute(&self, _exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        async { ToolResult::ok("done") }.boxed()
    }
}

async fn harness(timeout_ms: Option<u64>) -> Harness {
    harness_with(timeout_ms, false).await
}

async fn harness_with(timeout_ms: Option<u64>, with_subagent: bool) -> Harness {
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
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: PROVIDER.into(),
                display_name: "Gateway".into(),
                models: vec![ModelSpec {
                    id: MODEL.into(),
                    name: "M1".into(),
                    api: ModelApi::OpenaiCompletions,
                    context_window: 200_000,
                    max_output_tokens: 32_768,
                    reasoning_efforts: vec!["low".into(), "high".into()],
                    default_reasoning_effort: Some("high".into()),
                    images: false,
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
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: root.clone(),
        agents_home: root.join("agents"),
        default_cwd: root.clone(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    if with_subagent {
        app.register(ftai_agent::subagent::plugin()).unwrap();
    }
    app.register(ftai_plugin_guardian::plugin()).unwrap();
    let audit = root
        .join("ftai")
        .join("audit")
        .join("guardian-approvals.jsonl");
    let mut config = json!({ "auditFile": audit });
    if let Some(timeout_ms) = timeout_ms {
        config["timeoutMs"] = timeout_ms.into();
    }
    let mut entries = vec![("agent", Value::Null), ("guardian", config)];
    if with_subagent {
        entries.insert(1, ("subagent", Value::Null));
    }
    app.compose(&entries).unwrap();
    for (name, _) in &entries {
        assert_eq!(
            app.settled(name).await.unwrap(),
            PluginStatus::Active,
            "{name}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    // 要批准的工具：核心的默认判定是 ask
    engine
        .registry()
        .register(
            &app.context().child("risky"),
            None,
            Tool {
                schema: ToolSchema {
                    name: "risky".into(),
                    description: "The risky tool.".into(),
                    parameters: json!({ "type": "object", "properties": {} }),
                },
                executor: Arc::new(Done),
                needs_approval: true,
            },
        )
        .unwrap();
    Harness {
        _home: home,
        _app: app,
        engine,
        gateway,
        audit,
    }
}

impl Harness {
    fn step(&self, reply: String) {
        self.gateway.steps.lock().unwrap().push_back(reply);
    }

    fn review(&self, reply: Review) {
        self.gateway.reviews.lock().unwrap().push_back(reply);
    }

    /// 开始一轮，返回跟随这一轮的接收端。
    async fn start(
        &self,
        session_id: &str,
        preset: &str,
    ) -> tokio::sync::mpsc::UnboundedReceiver<FollowItem> {
        let session = match self.engine.session(session_id).unwrap() {
            Some(session) => session,
            None => self.engine.create(session_id, None).await.unwrap(),
        };
        let follow = session.follow(session.events_json().len() as i64 - 1);
        turn::prompt(
            &self.engine,
            Prompt {
                session_id: session_id.into(),
                request_id: format!("req-{}", session.events_json().len()),
                texts: vec!["Do it".into()],
                attachments: Vec::new(),
                setup: Some(Setup {
                    cwd: None,
                    permission_preset: preset.into(),
                    provider: PROVIDER.into(),
                    model: MODEL.into(),
                    reasoning_effort: None,
                }),
                mode: Mode::Queue,
                client_time_zone: None,
            },
        )
        .await
        .unwrap();
        follow
    }

    /// 跑一轮到结束，返回这一轮的事件。
    async fn turn(&self, session_id: &str, preset: &str) -> Vec<Value> {
        let mut follow = self.start(session_id, preset).await;
        until_idle(&mut follow).await
    }

    fn audit(&self) -> Vec<Value> {
        std::fs::read_to_string(&self.audit)
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
}

async fn until_idle(follow: &mut tokio::sync::mpsc::UnboundedReceiver<FollowItem>) -> Vec<Value> {
    let mut events = Vec::new();
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), follow.recv())
            .await
            .expect("follow timed out")
            .expect("follow closed");
        match item {
            FollowItem::Status { running: true } => started = true,
            FollowItem::Status { running: false } if started => return events,
            FollowItem::Event { event } => events.push(event),
            _ => {}
        }
    }
}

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

fn no_approvals(events: &[Value]) -> bool {
    events.iter().all(|event| {
        !matches!(
            event["type"].as_str(),
            Some("approval/asked" | "approval/decided")
        )
    })
}

fn decisions(audit: &[Value]) -> Vec<&str> {
    audit
        .iter()
        .map(|record| record["effective_decision"].as_str().unwrap())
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
    let text = match content.as_str() {
        Some(text) => text.to_owned(),
        None => content[0]["text"].as_str().unwrap().to_owned(),
    };
    let start = text.find("Planned action JSON:\n").unwrap() + "Planned action JSON:\n".len();
    let end = text.find("\n>>> APPROVAL REQUEST END").unwrap();
    serde_json::from_str(&text[start..end]).unwrap()
}

#[tokio::test]
async fn the_reviewers_verdict_is_final() {
    let harness = harness(None).await;
    // 下游要批准的调用：放行就执行
    harness.step(tool_call("c1", "risky", json!({})));
    harness.review(verdict("allow", "the user asked for it"));
    let events = harness.turn("s1", "guardian").await;
    assert_eq!(
        tool_results(&events),
        vec![("done".to_owned(), Value::Null)]
    );
    // 申请了严格更宽的模式：提权字段单独列出、理由标为不可信；拒绝的原因回给模型
    harness.step(tool_call(
        "c2",
        "risky",
        json!({ "path": "prod", "sandbox_permissions": "danger-full-access", "justification": "needs the network" }),
    ));
    harness.review(verdict("deny", "touches production"));
    let events = harness.turn("s1", "guardian").await;
    assert_eq!(
        tool_results(&events),
        vec![(
            format!("Error: {}", rejection_message("touches production")),
            json!({ "name": "guardian", "code": "GUARDIAN_DENIED" })
        )]
    );
    assert!(no_approvals(&events));

    let requests = harness.gateway.review_requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    // 审查模型支持低思考档位时用它；系统提示词是审查策略
    assert_eq!(requests[0]["reasoning_effort"], "low");
    assert_eq!(
        requests[0]["messages"][0]["content"],
        ftai_plugin_guardian::prompt::reviewer_system_prompt()
    );
    let action = planned_action(&requests[1]);
    assert_eq!(action["tool"], "risky");
    assert_eq!(action["arguments"], json!({ "path": "prod" }));
    assert_eq!(action["current_sandbox_mode"], "workspace-write");
    assert_eq!(action["sandbox_permissions"], "danger-full-access");
    assert_eq!(action["agent_justification_untrusted"], "needs the network");

    let audit = harness.audit();
    assert_eq!(decisions(&audit), ["auto_approved", "denied"]);
    assert_eq!(audit[0]["thread_id"], "s1");
    assert_eq!(audit[0]["turn_id"], "1");
    assert_eq!(audit[1]["turn_id"], "2");
    assert_eq!(audit[1]["target_item_id"], "c2");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&harness.audit)
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[tokio::test]
async fn failures_timeouts_and_cancellations_never_ask_the_user() {
    let harness = harness(Some(1_500)).await;
    // 三次都不合契约：按审查失败回模型
    harness.step(tool_call("c1", "risky", json!({})));
    for _ in 0..3 {
        harness.review(Review::Text("not a verdict".into()));
    }
    let events = harness.turn("s1", "guardian").await;
    let results = tool_results(&events);
    assert!(
        results[0]
            .0
            .starts_with("Error: Automatic approval review failed: ")
    );
    assert_eq!(
        results[0].1,
        json!({ "name": "guardian", "code": "GUARDIAN_FAILED" })
    );
    // 到时限没有结论：按超时回模型
    harness.step(tool_call("c2", "risky", json!({})));
    harness.review(Review::Stall);
    let events = harness.turn("s1", "guardian").await;
    assert_eq!(
        tool_results(&events),
        vec![(
            format!("Error: {TIMEOUT_MESSAGE}"),
            json!({ "name": "guardian", "code": "GUARDIAN_TIMEOUT" })
        )]
    );
    assert!(no_approvals(&events));
    // 审查中这一轮被取消：审计补记一行取消
    harness.step(tool_call("c3", "risky", json!({})));
    harness.review(Review::Stall);
    let mut follow = harness.start("s1", "guardian").await;
    while harness.gateway.review_requests.lock().unwrap().len() < 5 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    turn::cancel(&harness.engine, "s1").unwrap();
    until_idle(&mut follow).await;
    let mut audit = harness.audit();
    for _ in 0..50 {
        if audit.len() == 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        audit = harness.audit();
    }
    assert_eq!(decisions(&audit), ["denied", "timed_out", "aborted"]);
    assert_eq!(audit[1]["policy_reasons"], json!(["review_timed_out"]));
    assert_eq!(audit[2]["policy_reasons"], json!(["review_cancelled"]));
}

#[tokio::test]
async fn repeated_denials_interrupt_the_turn() {
    let harness = harness(None).await;
    for call in ["c1", "c2", "c3"] {
        harness.step(tool_call(call, "risky", json!({})));
        harness.review(verdict("deny", "no"));
    }
    let events = harness.turn("s1", "guardian").await;
    // 第三次拒绝照常落成工具结果，模型下一轮还看得到原因；之后这一轮停下，不再请求模型
    let results = tool_results(&events);
    assert_eq!(results.len(), 3);
    assert!(
        results
            .iter()
            .all(|(_, error)| error["code"] == "GUARDIAN_DENIED")
    );
    assert_eq!(harness.gateway.step_requests.lock().unwrap().len(), 3);
    assert_eq!(
        events.last().unwrap()["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "hook", "reason": DENIAL_LIMIT_REASON } })
    );
}

/// 每种预设的运行环境快照里只有一段审批说明：「替我审批」是 guardian 的段（核心的审批段留空），其余是核心的审批段；
/// 快照里不出现 DSH。快照取这一轮写下的那条消息，就是交给模型的原文。
#[tokio::test]
async fn each_preset_gets_one_approval_paragraph_and_no_dsh() {
    let harness = harness(None).await;
    for preset in [
        "read-only",
        "workspace-write",
        "guardian",
        "danger-full-access",
    ] {
        let events = harness.turn(&format!("s-{preset}"), preset).await;
        let snapshot = &events
            .iter()
            .find(|event| {
                event["type"] == "user/message"
                    && event["data"]["source"]["kind"] == "runtime-context"
            })
            .expect("a runtime context snapshot")["data"];
        let text = snapshot["content"][0]["text"].as_str().unwrap();
        assert!(!text.contains("DSH"), "{preset}: {text}");
        let approvals: Vec<(&str, &str)> = snapshot["source"]["sections"]
            .as_array()
            .unwrap()
            .iter()
            .map(|section| {
                (
                    section["name"].as_str().unwrap(),
                    section["text"].as_str().unwrap(),
                )
            })
            .filter(|(name, _)| ["approval:policy", "ftai:guardian"].contains(name))
            .collect();
        assert_eq!(approvals.len(), 1, "{preset}: {approvals:?}");
        if preset == "guardian" {
            assert_eq!(approvals[0], ("ftai:guardian", GUARDIAN_CONTEXT));
            assert!(!text.contains("comes from the user"), "{text}");
        } else {
            assert_eq!(approvals[0].0, "approval:policy");
            assert!(!text.contains("is automatic"), "{preset}: {text}");
        }
    }
}

#[tokio::test]
async fn delegated_guardian_subagent_never_tells_subagent_to_ask_the_user() {
    let harness = harness_with(Some(1_500), true).await;
    // 通过真实 subagent 工具委派子 agent：继承 guardian 预设并标记委派来源，核对运行环境与拒绝/超时/失败文案
    harness.step(tool_call(
        "spawn_1",
        "subagent",
        json!({ "description": "Check", "prompt": "Run risky checks" }),
    ));
    {
        let mut subagent_steps = harness.gateway.subagent_steps.lock().unwrap();
        // 1. 审查拒绝
        subagent_steps.push_back(tool_call("c1", "risky", json!({})));
        // 2. 审查超时
        subagent_steps.push_back(tool_call("c2", "risky", json!({})));
        // 3. 审查失败
        subagent_steps.push_back(tool_call("c3", "risky", json!({})));
        subagent_steps.push_back(text_reply("child done"));
    }
    harness.review(verdict("deny", "touches production"));
    harness.review(Review::Stall);
    for _ in 0..3 {
        harness.review(Review::Text("invalid".into()));
    }

    let parent = harness.engine.create("parent-1", None).await.unwrap();
    let parent_first = harness.turn("parent-1", "guardian").await;
    let child_id = parent_first
        .iter()
        .find(|event| event["type"] == "subagent/catalog")
        .and_then(|event| event["data"]["childId"].as_str())
        .expect("spawned childId")
        .to_owned();
    let child = harness
        .engine
        .session(&child_id)
        .unwrap()
        .expect("live child session");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let settled = parent.events_json().iter().any(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "subagent-settled"
        });
        if settled && !parent.running() && !child.running() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "delegated guardian subagent did not settle in time"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let events = child.events_json();
    let snapshot = events
        .iter()
        .find(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "runtime-context"
        })
        .expect("runtime context snapshot")["data"]
        .clone();
    let approvals: Vec<(&str, &str)> = snapshot["source"]["sections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|section| {
            (
                section["name"].as_str().unwrap(),
                section["text"].as_str().unwrap(),
            )
        })
        .filter(|(name, _)| ["approval:policy", "ftai:guardian"].contains(name))
        .collect();
    assert_eq!(
        approvals,
        vec![("ftai:guardian", GUARDIAN_SUBAGENT_CONTEXT)]
    );
    assert!(!GUARDIAN_SUBAGENT_CONTEXT.to_lowercase().contains("user"));

    let results = tool_results(&events);
    assert_eq!(
        results[0],
        (
            format!(
                "Error: {}",
                rejection_message_for("touches production", true)
            ),
            json!({ "name": "guardian", "code": "GUARDIAN_DENIED" })
        )
    );
    assert_eq!(
        results[1],
        (
            format!("Error: {}", timeout_message(true)),
            json!({ "name": "guardian", "code": "GUARDIAN_TIMEOUT" })
        )
    );
    assert_eq!(
        results[2].1,
        json!({ "name": "guardian", "code": "GUARDIAN_FAILED" })
    );
    for (text, _) in &results {
        assert!(!text.to_lowercase().contains("user"), "{text}");
        assert!(text.contains("parent agent"), "{text}");
    }
}

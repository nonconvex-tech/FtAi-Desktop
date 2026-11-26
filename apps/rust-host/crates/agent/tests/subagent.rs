//! 子 agent 的端到端：本地起一个按请求内容编排回复的模型网关（Chat Completions），跑「父 agent 委派 → 子 agent 回报、
//! 收尾 → 父 agent 收到结束通知」，以及子 agent 里提问、审批、再委派被拒，父 agent 打断子 agent、列出子 agent。
//! 曾与 0.12 逐个请求对照过，对照脚本已随 0.12 宿主删掉。

#[path = "support/session_shapes.rs"]
mod session_shapes;

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ftai_agent::approval::{ApprovalReviewer, Review, ReviewDecision};
use ftai_agent::engine::{Engine, LiveSession};
use ftai_agent::permissions::SandboxMode;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
    SessionActivity, SessionActivityItem, SessionActivityRequest, ToolExecution,
    WorkspaceSessionActivity, WorkspaceSessionStop,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote};
use ftai_session::SessionStore;
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};

const MODEL: &str = "deepseek/deepseek-v4-flash";
const TASK: &str = "Check the workspace and report.";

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
    Text(String),
    Call(&'static str, Value),
    Stall,
}

/// 按请求（已解析的请求体）决定回复的剧本。
type Script = Box<dyn FnMut(&Value) -> Reply + Send>;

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
    let reply = (gateway.script.lock().unwrap())(&request);
    gateway.requests.lock().unwrap().push(request);
    match reply {
        Reply::Text(text) => sse(&[
            json!({ "choices": [{ "delta": { "content": text } }] }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
        ])
        .into_response(),
        Reply::Call(name, arguments) => {
            let id = format!("call_{name}_{}", uuid_suffix());
            sse(&[
                json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": id, "function": { "name": name, "arguments": arguments.to_string() } }] } }] }),
                json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
            ])
            .into_response()
        }
        Reply::Stall => {
            let prefix =
                "data: {\"choices\":[{\"delta\":{\"content\":\"Working\"}}]}\n\n".to_owned();
            let chunks = futures::stream::once(async move { Ok::<_, std::io::Error>(prefix) })
                .chain(futures::stream::pending());
            Body::from_stream(chunks).into_response()
        }
    }
}

fn uuid_suffix() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        .to_string()
}

async fn start_gateway(script: Script) -> (String, Gateway) {
    let gateway = Gateway {
        requests: Arc::default(),
        script: Arc::new(Mutex::new(script)),
    };
    let app = Router::new()
        .route("/api/v1/llm/chat/completions", post(completions))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, gateway)
}

async fn engine(home: &Path, workspace: &Path, url: &str) -> (App, Arc<Engine>) {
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
            Arc::new(GatewayRoute(url.to_owned())),
        )
        .unwrap();
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::jobs::plugin()).unwrap();
    app.register(ftai_agent::jobs::tools::plugin()).unwrap();
    app.register(ftai_agent::shell::plugin()).unwrap();
    app.register(ftai_agent::ask_user::plugin()).unwrap();
    app.register(ftai_agent::subagent::plugin()).unwrap();
    let names = [
        "agent",
        "jobs",
        "tool-jobs",
        "tool-bash",
        "tool-ask-user",
        "subagent",
    ];
    app.compose(&names.map(|name| (name, Value::Null))).unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    let engine = app.context().get(ENGINE).unwrap();
    (app, engine)
}

fn prompt(session_id: &str, text: &str) -> Prompt {
    prompt_as(session_id, text, "read-only")
}

fn prompt_as(session_id: &str, text: &str, preset: &str) -> Prompt {
    Prompt {
        session_id: session_id.to_owned(),
        request_id: format!("req-{text}"),
        texts: vec![text.into()],
        attachments: Vec::new(),
        setup: Some(Setup {
            cwd: None,
            permission_preset: preset.into(),
            provider: "ftai".into(),
            model: MODEL.into(),
            reasoning_effort: Some("medium".into()),
        }),
        mode: Mode::Queue,
        client_time_zone: None,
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

/// 是子 agent 的请求：历史里有交给它的任务（网关的请求不带会话 id）。
fn is_child(request: &Value) -> bool {
    messages(request)
        .iter()
        .any(|message| message["role"] == "user" && text_of(message).starts_with(TASK))
}

/// 最后一条消息的文本。
fn last_text(request: &Value) -> String {
    messages(request).last().map(text_of).unwrap_or_default()
}

/// 这一轮刚收到要委派的那句话、还没有回复过（之后是运行环境等注入的消息）。
fn delegating(request: &Value) -> bool {
    let all = messages(request);
    all.iter()
        .rposition(|message| message["role"] == "user" && text_of(message) == "Delegate it")
        .is_some_and(|at| {
            all[at..]
                .iter()
                .all(|message| message["role"] != "assistant")
        })
}

/// 父会话工具结果里的子会话 id（`started subagent <id>`）。
fn child_id(request: &Value) -> Option<String> {
    messages(request).iter().find_map(|message| {
        text_of(message)
            .strip_prefix("started subagent ")
            .map(str::to_owned)
    })
}

fn events(session: &LiveSession) -> Vec<Value> {
    session.events_json()
}

/// 等到 `done` 成立（轮询会话的事件）。
async fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

fn of_kind<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["type"] == kind)
        .collect()
}

/// 委派的那一次调用：任务 + 描述。
fn delegate() -> Reply {
    Reply::Call(
        "subagent",
        json!({ "description": "Check workspace", "prompt": TASK }),
    )
}

#[tokio::test]
async fn delegation_reports_settles_and_notifies_the_parent() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let parent_id = "session-p1";
    let script: Script = Box::new(move |request| {
        if is_child(request) {
            // 子 agent：先回报，之后收尾
            let reported = messages(request)
                .iter()
                .any(|message| message["role"] == "tool");
            return if reported {
                Reply::Text("All good.".into())
            } else {
                Reply::Call(
                    "send_message",
                    json!({ "agent_id": parent_id, "message": "Workspace is fine." }),
                )
            };
        }
        if delegating(request) {
            delegate()
        } else {
            Reply::Text("ok".into())
        }
    });
    let (url, gateway) = start_gateway(script).await;
    let (_app, engine) = engine(home.path(), workspace.path(), &url).await;
    let parent = engine.create(parent_id, None).await.unwrap();
    turn::prompt(&engine, prompt(parent_id, "Delegate it"))
        .await
        .unwrap();
    wait_for("the settlement notice", || {
        events(&parent).iter().any(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "subagent-settled"
        }) && !parent.running()
    })
    .await;

    let parent_events = events(&parent);
    let catalog = of_kind(&parent_events, "subagent/catalog");
    assert_eq!(catalog.len(), 1);
    let child_id = catalog[0]["data"]["childId"].as_str().unwrap().to_owned();
    assert_eq!(catalog[0]["data"]["label"], "Check workspace");
    assert_eq!(catalog[0]["data"]["mode"], "continuable");
    let results = of_kind(&parent_events, "tool/result");
    assert_eq!(
        results[0]["data"]["message"]["content"][0]["text"],
        format!("started subagent {child_id}")
    );
    // 界面按 meta 里的子会话 id 把这次委派与子 agent 对上，模型看不到它
    assert_eq!(results[0]["data"]["meta"], json!({ "sessionId": child_id }));
    // 回报以插话交给父会话，结束通知带着子 agent 最后的正文
    let users: Vec<&Value> = of_kind(&parent_events, "user/message");
    let relayed = users
        .iter()
        .find(|event| event["data"]["source"]["kind"] == "agent-message")
        .unwrap();
    assert_eq!(
        relayed["data"]["content"],
        json!([{ "type": "text", "text": format!("Agent {child_id} sent a message: ") }, { "type": "text", "text": "Workspace is fine." }])
    );
    let notice = users
        .iter()
        .find(|event| event["data"]["source"]["kind"] == "subagent-settled")
        .unwrap();
    assert_eq!(
        notice["data"]["content"],
        json!([
            { "type": "text", "text": format!("Background subagent {child_id} finished and will do no further work unless you send it more.") },
            { "type": "text", "text": "Its closing message:" },
            { "type": "text", "text": "All good." },
        ])
    );
    assert_eq!(notice["data"]["source"]["senderSessionId"], child_id);

    // 子会话：会话头、建立时的记录、任务后面的回报说明
    let store = SessionStore::new(home.path());
    let loaded = store.read(&child_id).unwrap().unwrap();
    assert_eq!(loaded.header.parent_session.as_deref(), Some(parent_id));
    assert_eq!(loaded.header.origin.as_deref(), Some("subagent"));
    assert_eq!(loaded.header.delegation_depth, 1);
    assert!(!loaded.header.is_seeded);
    let kinds: Vec<&str> = loaded
        .events
        .iter()
        .take(4)
        .map(|event| event.kind.as_str())
        .collect();
    assert_eq!(
        kinds,
        [
            "subagent/descriptor",
            "sandbox/mode",
            "approval/policy",
            "agent/inbox/spliced"
        ]
    );
    let descriptor = &loaded.events[0].data;
    assert_eq!(descriptor["provider"], "spawn");
    assert_eq!(descriptor["agentModel"], MODEL);
    assert_eq!(descriptor["toolFilter"]["deny"][0], "schedule_create");
    // 父会话的沙箱模式（发送时按「请求批准」记下的 read-only）带过来，审批固定为 never
    assert_eq!(
        loaded.events[1].data,
        json!({ "mode": "read-only", "source": "delegation" })
    );
    assert_eq!(
        loaded.events[2].data,
        json!({ "policy": "never", "source": "delegation" })
    );
    let task = &loaded.events[3].data["inserted"][0];
    assert_eq!(task["content"][0]["text"], TASK);
    assert!(
        task["content"][1]["text"]
            .as_str()
            .unwrap()
            .starts_with(&format!("Your parent agent id is \"{parent_id}\"."))
    );
    // 子 agent 的请求：运行环境里有委派说明，看不到 schedule_*（这里本来就没有）、ask_user_question 与再委派工具；父会话看得到委派工具。
    let requests = gateway.requests.lock().unwrap().clone();
    let child_request = requests.iter().find(|request| is_child(request)).unwrap();
    let snapshot = messages(child_request)
        .iter()
        .map(text_of)
        .find(|text| text.starts_with("Current runtime context."))
        .unwrap();
    assert!(snapshot.ends_with("operations that require approval are rejected automatically. When the task needs access beyond that scope, do not retry the denied operation; state the limitation in your reply so the delegating agent can handle it. Report unresolved questions or deliverable file paths to the parent agent via send_message."));
    let tools: Vec<&str> = child_request["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert!(tools.contains(&"send_message"));
    assert!(!tools.contains(&"subagent"));
    assert!(!tools.contains(&"subagent_fork"));
    assert!(!tools.contains(&"ask_user_question"));
    let child_system = text_of(&messages(child_request)[0]);
    assert!(!child_system.contains("Start independent delegations"));
    // 父会话的系统提示带着委派的说明，工具表里看得到委派与提问工具
    let parent_tools: Vec<&str> = requests[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert!(
        parent_tools.contains(&"subagent")
            && parent_tools.contains(&"subagent_fork")
            && parent_tools.contains(&"ask_user_question")
    );
    let system = text_of(&messages(&requests[0])[0]);
    assert!(system.contains("Start independent delegations with `subagent` or `subagent_fork` together in one assistant message and continue useful work while they run."));

    // 结算后的子 agent 会话不等空闲时长，下一次核对就卸下；父会话刚用过，留着
    wait_for("the settled child to unload", || {
        engine.unload_idle(std::time::Instant::now()) == [child_id.clone()]
    })
    .await;
    session_shapes::check(home.path());
}

#[tokio::test]
async fn child_cannot_ask_be_approved_or_delegate_again() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let parent_id = "session-p2";
    let script: Script = Box::new(move |request| {
        if is_child(request) {
            // 子 agent 依次试三件做不到的事，然后收尾
            let results = messages(request)
                .iter()
                .filter(|message| message["role"] == "tool")
                .count();
            return match results {
                0 => Reply::Call(
                    "ask_user_question",
                    json!({ "questions": [{ "id": "q", "question": "Which?" }] }),
                ),
                1 => Reply::Call(
                    "bash",
                    json!({ "description": "Fetch", "command": "curl example.com", "sandbox_permissions": "danger-full-access", "justification": "needs the network" }),
                ),
                2 => delegate(),
                _ => Reply::Text("Could not do it.".into()),
            };
        }
        if delegating(request) {
            delegate()
        } else {
            Reply::Text("ok".into())
        }
    });
    let (url, gateway) = start_gateway(script).await;
    let (_app, engine) = engine(home.path(), workspace.path(), &url).await;
    let parent = engine.create(parent_id, None).await.unwrap();
    turn::prompt(&engine, prompt(parent_id, "Delegate it"))
        .await
        .unwrap();
    wait_for("the settlement notice", || {
        events(&parent).iter().any(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "subagent-settled"
        }) && !parent.running()
    })
    .await;
    // 子 agent 的请求看不到 ask_user_question、subagent、subagent_fork；若强行调用也按未知工具拒绝
    let child_request = gateway
        .requests
        .lock()
        .unwrap()
        .iter()
        .find(|request| is_child(request))
        .unwrap()
        .clone();
    let child_tools: Vec<&str> = child_request["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert!(!child_tools.contains(&"ask_user_question"));
    assert!(!child_tools.contains(&"subagent"));
    assert!(!child_tools.contains(&"subagent_fork"));
    let child_id = of_kind(&events(&parent), "subagent/catalog")[0]["data"]["childId"]
        .as_str()
        .unwrap()
        .to_owned();
    let child = engine.session(&child_id).unwrap().unwrap();
    let child_events = events(&child);
    let results: Vec<&Value> = of_kind(&child_events, "tool/result");
    assert_eq!(results.len(), 3);
    assert_eq!(
        results[0]["data"]["message"]["content"][0]["text"],
        "Unknown tool: ask_user_question"
    );
    assert_eq!(
        results[0]["data"]["error"],
        json!({ "name": "UnknownToolError", "code": "UNKNOWN_TOOL" })
    );
    // 审批策略 never：提权申请记下询问与拒绝，不问用户，说明也不说是用户拒绝的；拒绝不带错误码
    assert_eq!(
        results[1]["data"]["message"]["content"][0]["text"],
        "Error: escalating this command to \"danger-full-access\" was rejected during approval; it stays denied, so stop and explain instead of working around it"
    );
    assert!(results[1]["data"].get("error").is_none());
    assert_eq!(results[1]["data"]["message"]["isError"], true);
    let decided = of_kind(&child_events, "approval/decided");
    assert_eq!(decided[0]["data"]["outcome"], "rejected");
    // 再委派已被收起：按未知工具拒绝（核心服务层仍保有深度检查，见 conformance_delegation）
    assert_eq!(
        results[2]["data"]["message"]["content"][0]["text"],
        "Unknown tool: subagent"
    );
    assert_eq!(
        results[2]["data"]["error"],
        json!({ "name": "UnknownToolError", "code": "UNKNOWN_TOOL" })
    );
    // 用户不能直接给子 agent 会话发送，也不能上传文件
    assert!(
        turn::prompt(&engine, prompt(&child_id, "Hello"))
            .await
            .is_err()
    );
    let chunks = futures::stream::iter([Ok::<_, std::io::Error>(b"x".to_vec())]);
    let upload = engine
        .upload_file(&child_id, chunks, None)
        .await
        .unwrap_err();
    assert_eq!(upload.code, "subagent/attachment-invalid");
    assert_eq!(
        upload.details,
        Some(json!({ "reason": "SUBAGENT_FILE_UNSUPPORTED" }))
    );
    session_shapes::check(home.path());
}

/// 测试用的审查者：一律放行，记下送审的内容。
struct Reviewer(Mutex<Vec<Review>>);

impl ApprovalReviewer for Reviewer {
    fn review(&self, _exec: ToolExecution, review: Review) -> BoxFuture<'static, ReviewDecision> {
        self.0.lock().unwrap().push(review);
        async { ReviewDecision::Allow }.boxed()
    }
}

/// 「替我审批」会话委派的子 agent：继承 guardian 预设，审批策略仍固定为 never；提权交给审查者，批准后照常执行，不问用户；
/// 运行环境里的审批说法与之一致（没有「审批关闭」，委派说明讲审查者）。
#[cfg(unix)]
#[tokio::test]
async fn a_guardian_parent_delegates_review_to_its_child() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let parent_id = "session-guardian-parent";
    let script: Script = Box::new(move |request| {
        if is_child(request) {
            let ran = messages(request)
                .iter()
                .any(|message| message["role"] == "tool");
            return if ran {
                Reply::Text("Done.".into())
            } else {
                Reply::Call(
                    "bash",
                    json!({ "description": "Escalate", "command": "echo escalated", "sandbox_permissions": "danger-full-access", "justification": "needs the network" }),
                )
            };
        }
        if delegating(request) {
            delegate()
        } else {
            Reply::Text("ok".into())
        }
    });
    let (url, _gateway) = start_gateway(script).await;
    let (app, engine) = engine(home.path(), workspace.path(), &url).await;
    let reviewer = Arc::new(Reviewer(Mutex::default()));
    engine
        .set_reviewer(&app.context().child("guardian"), reviewer.clone())
        .unwrap();
    let parent = engine.create(parent_id, None).await.unwrap();
    turn::prompt(&engine, prompt_as(parent_id, "Delegate it", "guardian"))
        .await
        .unwrap();
    wait_for("the settlement notice", || {
        events(&parent).iter().any(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "subagent-settled"
        }) && !parent.running()
    })
    .await;
    let child_id = of_kind(&events(&parent), "subagent/catalog")[0]["data"]["childId"]
        .as_str()
        .unwrap()
        .to_owned();
    let child = engine.session(&child_id).unwrap().unwrap();
    let child_events = events(&child);
    // 继承预设，审批策略仍是委派来的 never
    assert_eq!(
        of_kind(&child_events, "permission/preset").last().unwrap()["data"],
        json!({ "preset": "guardian" })
    );
    assert_eq!(
        of_kind(&child_events, "approval/policy").last().unwrap()["data"],
        json!({ "policy": "never", "source": "delegation" })
    );
    // 提权送审一次，审查者放行后执行；工具体内的申请按审查放行批准，没有问用户
    let reviews = reviewer.0.lock().unwrap().clone();
    assert_eq!(reviews.len(), 1);
    assert_eq!(
        reviews[0]
            .escalation
            .as_ref()
            .map(|escalation| escalation.mode),
        Some(SandboxMode::DangerFullAccess)
    );
    let results = of_kind(&child_events, "tool/result");
    assert_eq!(results.len(), 1);
    assert!(results[0]["data"].get("error").is_none());
    assert!(
        results[0]["data"]["message"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("escalated")
    );
    let decided = of_kind(&child_events, "approval/decided");
    assert!(
        decided
            .iter()
            .all(|event| event["data"]["outcome"] == "allowed-once"),
        "{decided:?}"
    );
    // 运行环境：没有「审批关闭」与「一律拒绝」，委派说明讲审查者
    let snapshot = of_kind(&child_events, "user/message")
        .into_iter()
        .find(|event| event["data"]["source"]["kind"] == "runtime-context")
        .unwrap()["data"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(!snapshot.contains("Approval is turned off"), "{snapshot}");
    assert!(!snapshot.contains("rejected automatically"), "{snapshot}");
    assert!(
        snapshot.contains("are checked by the automatic reviewer, and the user is never asked"),
        "{snapshot}"
    );
    assert!(
        snapshot.ends_with("Report unresolved questions or deliverable file paths to the parent agent via send_message."),
        "{snapshot}"
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn parent_interrupts_and_lists_its_child() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let parent_id = "session-p3";
    let script: Script = Box::new(move |request| {
        if is_child(request) {
            return Reply::Stall;
        }
        let last = last_text(request);
        if delegating(request) {
            return delegate();
        }
        // 委派之后打断它；收到结束通知后列出子 agent
        if let Some(child) = child_id(request)
            && last.starts_with("started subagent ")
        {
            return Reply::Call("interrupt_agent", json!({ "agent_id": child }));
        }
        if last.starts_with("Background subagent ") {
            return Reply::Call("list_agents", json!({}));
        }
        Reply::Text("ok".into())
    });
    let (url, _gateway) = start_gateway(script).await;
    let (_app, engine) = engine(home.path(), workspace.path(), &url).await;
    let parent = engine.create(parent_id, None).await.unwrap();
    turn::prompt(&engine, prompt(parent_id, "Delegate it"))
        .await
        .unwrap();
    wait_for("the listing", || {
        of_kind(&events(&parent), "tool/result").len() == 3 && !parent.running()
    })
    .await;
    let parent_events = events(&parent);
    let child_id = of_kind(&parent_events, "subagent/catalog")[0]["data"]["childId"]
        .as_str()
        .unwrap()
        .to_owned();
    let results = of_kind(&parent_events, "tool/result");
    assert_eq!(
        results[1]["data"]["message"]["content"][0]["text"],
        format!("interrupt requested for agent {child_id}")
    );
    assert_eq!(
        results[2]["data"]["message"]["content"][0]["text"],
        format!("{child_id} [inactive] — Check workspace")
    );
    let notice = of_kind(&parent_events, "user/message")
        .into_iter()
        .find(|event| event["data"]["source"]["kind"] == "subagent-settled")
        .unwrap();
    assert_eq!(
        notice["data"]["content"][0]["text"],
        format!("Background subagent {child_id} was stopped before it finished.")
    );
    // 子 agent 的这一轮以父 agent 打断结束
    let child = engine.session(&child_id).unwrap().unwrap();
    let child_events = events(&child);
    let end = of_kind(&child_events, "turn/end")[0];
    assert_eq!(
        end["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "parent" } })
    );
    session_shapes::check(home.path());
}

/// 归档父会话：问工作时列出在跑的子 agent（id 与委派时的描述），停下时像父 agent 打断那样取消它。
#[tokio::test]
async fn archiving_the_parent_stops_its_running_child() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let parent_id = "session-p4";
    let script: Script = Box::new(move |request| {
        if is_child(request) {
            return Reply::Stall;
        }
        if delegating(request) {
            return delegate();
        }
        Reply::Text("ok".into())
    });
    let (url, _gateway) = start_gateway(script).await;
    let (app, engine) = engine(home.path(), workspace.path(), &url).await;
    let parent = engine.create(parent_id, None).await.unwrap();
    turn::prompt(&engine, prompt(parent_id, "Delegate it"))
        .await
        .unwrap();
    wait_for("the parent to hand off", || {
        !of_kind(&events(&parent), "subagent/catalog").is_empty() && !parent.running()
    })
    .await;
    let child_id = of_kind(&events(&parent), "subagent/catalog")[0]["data"]["childId"]
        .as_str()
        .unwrap()
        .to_owned();
    let child = engine.session(&child_id).unwrap().unwrap();
    wait_for("the child to run", || child.running()).await;

    let activity = app
        .context()
        .waterfall::<WorkspaceSessionActivity, _, _>(
            SessionActivityRequest {
                session_id: parent_id.to_owned(),
            },
            |_| async { Vec::new() },
        )
        .await;
    assert_eq!(
        activity,
        [SessionActivity {
            kind: "subagent".into(),
            items: Some(vec![SessionActivityItem {
                id: child_id.to_owned(),
                label: Some("Check workspace".into()),
            }]),
        }]
    );
    app.context()
        .parallel::<WorkspaceSessionStop, ftai_remote::RemoteError>(SessionActivityRequest {
            session_id: parent_id.to_owned(),
        })
        .await;
    wait_for("the child to stop", || !child.running()).await;
    assert_eq!(
        of_kind(&events(&child), "turn/end")[0]["data"]["reason"],
        json!({ "kind": "aborted", "reason": { "kind": "parent" } })
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn child_cannot_present_deliverables() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join("out.txt"), "done").unwrap();
    let parent_id = "session-present-subagent";
    let script: Script = Box::new(move |request| {
        if is_child(request) {
            let results = messages(request)
                .iter()
                .filter(|message| message["role"] == "tool")
                .count();
            return match results {
                0 => Reply::Call("present", json!({ "files": [{ "path": "out.txt" }] })),
                _ => Reply::Text("Returned path to parent.".into()),
            };
        }
        if delegating(request) {
            delegate()
        } else {
            Reply::Text("ok".into())
        }
    });
    let (url, _gateway) = start_gateway(script).await;
    let (app, engine) = engine(home.path(), workspace.path(), &url).await;
    app.register(ftai_agent::fs::plugin()).unwrap();
    app.register(ftai_agent::present::plugin()).unwrap();
    app.compose(&[("fs", Value::Null), ("present", Value::Null)])
        .unwrap();
    app.all_settled().await;
    assert_eq!(app.status("present"), Some(PluginStatus::Active));

    let parent = engine.create(parent_id, None).await.unwrap();
    turn::prompt(&engine, prompt(parent_id, "Delegate it"))
        .await
        .unwrap();
    wait_for("the settlement notice", || {
        events(&parent).iter().any(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "subagent-settled"
        }) && !parent.running()
    })
    .await;
    let child_id = of_kind(&events(&parent), "subagent/catalog")[0]["data"]["childId"]
        .as_str()
        .unwrap()
        .to_owned();
    let child = engine.session(&child_id).unwrap().unwrap();
    let child_events = events(&child);
    let results: Vec<&Value> = of_kind(&child_events, "tool/result");
    assert_eq!(results.len(), 1);
    assert_eq!(
        results[0]["data"]["message"]["content"][0]["text"],
        "Error: present is not available to sub-agents; pass deliverable file paths and descriptions back to the parent agent via send_message"
    );
    assert_eq!(results[0]["data"]["message"]["isError"], true);
    assert!(of_kind(&child_events, "deliverables/presented").is_empty());
    session_shapes::check(home.path());
}

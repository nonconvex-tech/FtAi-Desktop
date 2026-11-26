//! 一步的组装走真的回路：经回调取值的内容与 `system-prompt/assemble` 的结果写进 `system/message`、
//! `request/header` 与运行环境快照，写法没有超出 0.12 核对过的范围；取值失败时这一轮以错误结束，不请求模型；没有用这些接口的 agent 没有往返，
//! 交给模型的前缀不变。经真实插件进程的用例在 ftai-plugin-host 的 conformance 里。

#[path = "support/session_shapes.rs"]
mod session_shapes;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::routing::post;
use ftai_agent::engine::{Engine, FollowItem};
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    AssembleDecision, AssembledContext, AssembledSection, Callback, CompletionsCompat,
    MaxTokensField, ModelApi, ModelRoute, ModelSpec, PromptContextSpec, PromptSectionSpec,
    RouteCredentials, SystemPromptAssemble, SystemPromptAssemblePoint, ToolExecution, ToolSchema,
};
use ftai_framework::{App, Context, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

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

/// 模拟网关：按顺序取回复，没有了就回一段正文；记下请求体。
#[derive(Clone, Default)]
struct Gateway {
    requests: Arc<Mutex<Vec<Value>>>,
    script: Arc<Mutex<VecDeque<String>>>,
}

fn sse(chunks: &[Value]) -> String {
    let mut body: String = chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect();
    body.push_str("data: [DONE]\n\n");
    body
}

fn reply_text(text: &str) -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "content": text } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ])
}

fn reply_call(id: &str, name: &str) -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": id, "function": { "name": name, "arguments": "{}" } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ])
}

async fn completions(State(gateway): State<Gateway>, body: String) -> String {
    gateway
        .requests
        .lock()
        .unwrap()
        .push(serde_json::from_str(&body).unwrap());
    let scripted = gateway.script.lock().unwrap().pop_front();
    scripted.unwrap_or_else(|| reply_text("ok"))
}

struct Harness {
    app: App,
    engine: Arc<Engine>,
    gateway: Gateway,
    home: tempfile::TempDir,
    _workspace: tempfile::TempDir,
}

async fn harness() -> Harness {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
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
                provider: "ftai".into(),
                display_name: "FTAI".into(),
                models: vec![ModelSpec {
                    id: MODEL.into(),
                    name: "DeepSeek V4 Flash".into(),
                    api: ModelApi::OpenaiCompletions,
                    context_window: 200_000,
                    max_output_tokens: 32_768,
                    reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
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
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.path().to_path_buf(),
        agents_home: home.path().join("agents"),
        default_cwd: workspace.path().to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.compose(&[("agent", Value::Null)]).unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    let engine = app.context().get(ENGINE).unwrap();
    Harness {
        app,
        engine,
        gateway,
        home,
        _workspace: workspace,
    }
}

impl Harness {
    fn push(&self, reply: String) {
        self.gateway.script.lock().unwrap().push_back(reply);
    }

    fn requests(&self) -> Vec<Value> {
        self.gateway.requests.lock().unwrap().clone()
    }

    /// 跑一轮，返回推给界面的事件。
    async fn run(&self, session_id: &str) -> Vec<Value> {
        let session = self.engine.create(session_id, None).await.unwrap();
        let mut follow = session.follow(session.events_json().len() as i64 - 1);
        let request_id = format!("req-{}", session.events_json().len());
        turn::prompt(&self.engine, self.prompt(session_id, &request_id))
            .await
            .unwrap();
        let mut events = Vec::new();
        let mut started = false;
        loop {
            let item = tokio::time::timeout(Duration::from_secs(10), follow.recv())
                .await
                .expect("follow timed out")
                .expect("follow closed");
            match item {
                FollowItem::Event { event } => events.push(event),
                FollowItem::Status { running: true } => started = true,
                FollowItem::Status { running: false } if started => return events,
                _ => {}
            }
        }
    }

    fn prompt(&self, session_id: &str, request_id: &str) -> Prompt {
        Prompt {
            session_id: session_id.to_owned(),
            request_id: request_id.to_owned(),
            texts: vec!["go".into()],
            attachments: Vec::new(),
            setup: Some(Setup {
                cwd: None,
                permission_preset: "read-only".into(),
                provider: "ftai".into(),
                model: MODEL.into(),
                reasoning_effort: None,
            }),
            mode: Mode::Queue,
            client_time_zone: None,
        }
    }

    fn check_shapes(&self) {
        session_shapes::check(self.home.path());
    }
}

struct Echo;

impl ToolExecutor for Echo {
    fn execute(
        &self,
        _exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        async { ToolResult::ok("echoed") }.boxed()
    }
}

fn register_echo(harness: &Harness, scope: &Context) {
    harness
        .engine
        .registry()
        .register(
            scope,
            None,
            Tool {
                schema: ToolSchema {
                    name: "echo".into(),
                    description: "Echo.".into(),
                    parameters: json!({ "type": "object", "properties": {} }),
                },
                executor: Arc::new(Echo),
                needs_approval: false,
            },
        )
        .unwrap();
}

/// 一个数着调用次数的回调。
fn counting(count: &Arc<AtomicUsize>, text: &'static str) -> Callback {
    let count = count.clone();
    Arc::new(move |input: Value| {
        let n = count.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(input["agent"]["id"].is_string(), "{input}");
        async move { Ok(json!(format!("{text} {n}"))) }.boxed()
    })
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["type"] == kind)
        .collect()
}

fn section_spec(name: &str, order: i32, interpolate: bool) -> PromptSectionSpec {
    PromptSectionSpec {
        name: name.into(),
        order,
        text: None,
        interpolate: interpolate.then_some(true),
        complete: None,
    }
}

fn context_spec(name: &str, order: i32) -> PromptContextSpec {
    PromptContextSpec {
        name: name.into(),
        order,
        text: None,
        interpolate: None,
        required: None,
    }
}

#[tokio::test]
async fn dynamic_content_reaches_the_request_and_the_log_in_known_writings() {
    let harness = harness().await;
    let scope = harness.app.context().child("plugin");
    register_echo(&harness, &scope);
    let registry = harness.engine.registry();
    let (sections, contexts) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (section, context) = (
        counting(&sections, "SECTION"),
        counting(&contexts, "CONTEXT"),
    );
    registry
        .plugin_section(
            &scope,
            Some("s1"),
            section_spec("probe:s", 5000, false),
            &section,
        )
        .unwrap();
    registry
        .plugin_context(&scope, Some("s1"), context_spec("probe:c", 200), &context)
        .unwrap();
    // 瀑布：换身份、去掉审批说明（宿主补回）、加一段、去掉一个工具
    scope.on_waterfall::<SystemPromptAssemblePoint, _, _>(
        |input: SystemPromptAssemble, next: ftai_framework::Next<SystemPromptAssemblePoint>| async move {
            let targeted = input.agent.as_ref().is_some_and(|agent| agent.id == "s1");
            let decided = next.run(input).await;
            let AssembleDecision::Use(mut assembly) = decided else {
                return decided;
            };
            if targeted {
                assembly.sections[0].text = "You are the probe.".into();
                assembly.contexts.retain(|context| context.name != "approval:policy");
                assembly.contexts.push(AssembledContext {
                    name: "probe:added".into(),
                    text: "ADDED".into(),
                    interpolate: None,
                });
                assembly.tools.retain(|tool| tool.name != "gone");
            }
            AssembleDecision::Use(assembly)
        },
    );

    harness.push(reply_call("c1", "echo"));
    harness.push(reply_text("Done."));
    let events = harness.run("s1").await;
    let requests = harness.requests();
    assert_eq!(requests.len(), 2);
    let system = |index: usize| requests[index]["messages"][0]["content"].as_str().unwrap();
    assert!(system(0).starts_with("You are the probe."), "{}", system(0));
    assert!(system(0).contains("SECTION 1"), "{}", system(0));
    assert!(system(1).contains("SECTION 2"), "{}", system(1));
    // 日志里能重建：系统提示随步替换，快照带着每一段
    let logged = of_type(&events, "system/message");
    assert_eq!(logged.len(), 2);
    assert_eq!(
        logged[1]["data"]["message"]["content"][0]["text"],
        system(1)
    );
    let snapshots: Vec<&Value> = of_type(&events, "user/message")
        .into_iter()
        .filter(|event| event["data"]["source"]["kind"] == "runtime-context")
        .collect();
    let names: Vec<&str> = snapshots[0]["data"]["source"]["sections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|section| section["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "working-directory:current",
            "sandbox:policy",
            "ftai:sandbox",
            "approval:policy",
            "probe:c",
            "probe:added"
        ]
    );
    // 取到的值发请求时不再跨进程取：每一步一次
    assert_eq!(contexts.load(Ordering::SeqCst), 2);
    // 工具的执行者是注册的
    assert_eq!(
        of_type(&events, "tool/result")[0]["data"]["message"]["content"][0]["text"],
        "echoed"
    );
    harness.check_shapes();
}

/// 回复语言段由宿主固定：瀑布换掉身份、整个换掉段的列表、改写回复语言段，模型拿到的系统提示里回复语言规则都是原文、
/// 紧跟身份（没有身份段时在最前面）；插件注册的完整段就是整个系统提示，不加。
#[tokio::test]
async fn the_reply_language_rule_survives_any_waterfall() {
    let harness = harness().await;
    let scope = harness.app.context().child("plugin");
    scope.on_waterfall::<SystemPromptAssemblePoint, _, _>(
        |input: SystemPromptAssemble, next: ftai_framework::Next<SystemPromptAssemblePoint>| async move {
            let agent = input.agent.as_ref().map(|agent| agent.id.clone());
            let decided = next.run(input).await;
            let AssembleDecision::Use(mut assembly) = decided else {
                return decided;
            };
            match agent.as_deref() {
                Some("persona") => {
                    let persona = assembly
                        .sections
                        .iter_mut()
                        .find(|section| section.name == "deployment:persona-prefix")
                        .unwrap();
                    persona.text = "You are the probe.".into();
                }
                Some("replaced") => {
                    assembly.sections = vec![AssembledSection {
                        name: "probe:only".into(),
                        text: "Only me.".into(),
                        interpolate: None,
                    }];
                }
                Some("rewritten") => {
                    for section in &mut assembly.sections {
                        if section.name == "deployment:reply-language" {
                            section.text = "Always answer in French.".into();
                        }
                    }
                }
                _ => {}
            }
            AssembleDecision::Use(assembly)
        },
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let complete = counting(&calls, "WHOLE PROMPT");
    harness
        .engine
        .registry()
        .plugin_section(
            &scope,
            Some("complete"),
            PromptSectionSpec {
                complete: Some(true),
                ..section_spec("probe:complete", 5000, false)
            },
            &complete,
        )
        .unwrap();

    let (persona, rule) = (
        ftai_agent::prompt::PERSONA,
        ftai_agent::prompt::REPLY_LANGUAGE,
    );
    for (session, expected) in [
        ("persona", format!("You are the probe.\n\n{rule}")),
        ("replaced", format!("{rule}\n\nOnly me.")),
        ("rewritten", format!("{persona}\n\n{rule}")),
        ("complete", "WHOLE PROMPT 1".to_owned()),
    ] {
        harness.push(reply_text("Done."));
        harness.run(session).await;
        let requests = harness.requests();
        let system = requests.last().unwrap()["messages"][0]["content"]
            .as_str()
            .unwrap()
            .to_owned();
        if session == "complete" {
            assert_eq!(system, expected);
        } else {
            assert!(system.starts_with(&expected), "{session}: {system}");
        }
        assert!(!system.contains("French"), "{system}");
    }
    harness.check_shapes();
}

#[tokio::test]
async fn agents_without_dynamic_content_have_no_round_trips_and_keep_their_prefix() {
    let harness = harness().await;
    let scope = harness.app.context().child("plugin");
    register_echo(&harness, &scope);
    // 这个 agent 没有动态内容：先跑一轮作为基线
    harness.push(reply_call("c1", "echo"));
    harness.push(reply_text("Done."));
    let baseline = harness.run("baseline").await;
    assert_eq!(of_type(&baseline, "system/message").len(), 1);

    // 只对另一个 agent 注册动态内容与收起
    let calls = Arc::new(AtomicUsize::new(0));
    let registry = harness.engine.registry();
    let section = counting(&calls, "SECTION");
    registry
        .plugin_section(
            &scope,
            Some("other"),
            section_spec("probe:s", 1, false),
            &section,
        )
        .unwrap();
    registry.suppress_runtime_context(&scope, Some("other"));
    harness.push(reply_call("c2", "echo"));
    harness.push(reply_text("Done."));
    let plain = harness.run("plain").await;
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let requests = harness.requests();
    assert_eq!(requests.len(), 4);
    let (system, tools) = (&requests[0]["messages"][0], &requests[0]["tools"]);
    for request in &requests[1..] {
        assert_eq!(&request["messages"][0], system);
        assert_eq!(&request["tools"], tools);
    }
    assert_eq!(of_type(&plain, "system/message").len(), 1);
    assert_eq!(of_type(&plain, "request/header").len(), 1);
    let snapshot = |events: &[Value]| {
        of_type(events, "user/message")
            .into_iter()
            .find(|event| event["data"]["source"]["kind"] == "runtime-context")
            .unwrap()["data"]["source"]["sections"]
            .clone()
    };
    assert_eq!(snapshot(&baseline), snapshot(&plain));
    harness.check_shapes();
}

#[tokio::test]
async fn a_failed_provider_ends_the_turn_and_the_next_turn_runs_once_it_recovers() {
    let harness = harness().await;
    let scope = harness.app.context().child("plugin");
    let failing = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let flag = failing.clone();
    let callback: Callback = Arc::new(move |_| {
        let failing = flag.load(Ordering::SeqCst);
        async move {
            if failing {
                anyhow::bail!("not ready");
            }
            Ok(json!("READY"))
        }
        .boxed()
    });
    harness
        .engine
        .registry()
        .plugin_section(
            &scope,
            Some("s1"),
            section_spec("probe:s", 1, false),
            &callback,
        )
        .unwrap();

    let events = harness.run("s1").await;
    let ended = of_type(&events, "turn/end");
    assert_eq!(ended[0]["data"]["reason"]["kind"], "error");
    assert_eq!(
        ended[0]["data"]["reason"]["error"]["code"],
        "agent/prompt-provider-failed"
    );
    assert!(
        ended[0]["data"]["reason"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("not ready")
    );
    assert!(harness.requests().is_empty());
    assert!(of_type(&events, "step/start").is_empty());

    failing.store(false, Ordering::SeqCst);
    let events = harness.run("s1").await;
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "completed"
    );
    let requests = harness.requests();
    assert!(
        requests[0]["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("READY")
    );
    harness.check_shapes();
}

#[tokio::test]
async fn cancelling_while_fetching_returns_the_input_and_cancels_the_provider() {
    let harness = harness().await;
    let scope = harness.app.context().child("plugin");
    let entered = Arc::new(tokio::sync::Notify::new());
    struct Dropped(Arc<AtomicUsize>);
    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
    let dropped = Arc::new(AtomicUsize::new(0));
    let (notify, drops) = (entered.clone(), dropped.clone());
    let callback: Callback = Arc::new(move |_| {
        let (notify, guard) = (notify.clone(), Dropped(drops.clone()));
        async move {
            let _guard = guard;
            notify.notify_one();
            std::future::pending::<anyhow::Result<Value>>().await
        }
        .boxed()
    });
    harness
        .engine
        .registry()
        .plugin_section(
            &scope,
            Some("s1"),
            section_spec("probe:s", 1, false),
            &callback,
        )
        .unwrap();

    let session = harness.engine.create("s1", None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(&harness.engine, harness.prompt("s1", "req-1"))
        .await
        .unwrap();
    entered.notified().await;
    turn::cancel(&harness.engine, "s1").unwrap();
    let mut started = false;
    let mut events = Vec::new();
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), follow.recv())
            .await
            .expect("follow timed out")
            .expect("follow closed");
        match item {
            FollowItem::Event { event } => events.push(event),
            FollowItem::Status { running: true } => started = true,
            FollowItem::Status { running: false } if started => break,
            _ => {}
        }
    }
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "aborted"
    );
    // 认领的输入放回队列，不交给模型；等着的取值被丢掉（跨进程时插件收到取消）
    assert_eq!(session.inbox().next_turn.len(), 1);
    assert!(of_type(&events, "user/message").is_empty());
    assert!(harness.requests().is_empty());
    assert_eq!(dropped.load(Ordering::SeqCst), 1);
    harness.check_shapes();
}

/// 模型可见的工具都有执行者：注册的工具被收起时，提供者不能把它带回来。
#[tokio::test]
async fn tool_providers_cannot_bring_back_a_restricted_tool() {
    let harness = harness().await;
    let scope = harness.app.context().child("plugin");
    register_echo(&harness, &scope);
    let registry = harness.engine.registry();
    registry
        .restrict(
            &scope,
            "s1",
            ftai_ext::ToolFilter {
                allow: None,
                deny: Some(vec!["echo".into()]),
            },
        )
        .unwrap();
    let provider: Callback = Arc::new(|_| {
        async {
            Ok(json!({ "schemas": [{ "name": "echo", "description": "x", "parameters": {} }] }))
        }
        .boxed()
    });
    registry.tool_provider(&scope, Some("s1"), provider);
    let events = harness.run("s1").await;
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["error"]["code"],
        "agent/tool-without-executor"
    );
    assert!(harness.requests().is_empty());
}

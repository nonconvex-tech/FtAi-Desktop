//! 审批、权限预设、沙箱、shell 与插件开关跨进程：真起插件进程，内联的插件只经公开 SDK，经真实的
//! Engine 与模拟网关跑。放开给第三方，但失败时的结论不放宽：这里主要守的是留痕、顺序与失败时的结论。
//!
//! 要先构建 TS 一侧：`pnpm --filter @ftai/plugin-runtime build`；找不到 node 或构建产物时跳过。沙箱的实际效果只在 macOS 上核对（Seatbelt 不用探测）。

#[path = "../../agent/tests/support/session_shapes.rs"]
mod session_shapes;

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::routing::post;
use ftai_agent::engine::{Engine, FollowItem};
use ftai_agent::interactions::{InteractionItem, Outcome};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_host::{TS_PLUGINS, TsPlugins};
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
            base_url: format!("{}/api/v1/llm", self.0),
            api_key: Some("test-token".into()),
            headers: Default::default(),
        };
        async move { Ok(credentials) }.boxed()
    }
}

fn provide_routes(app: &App, url: &str) {
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    let model = ModelSpec {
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
    };
    routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: "ftai".into(),
                display_name: "FTAI".into(),
                models: vec![model],
            },
            Arc::new(GatewayRoute(url.to_owned())),
        )
        .unwrap();
}

#[derive(Clone, Default)]
struct Gateway {
    script: Arc<Mutex<VecDeque<Vec<Value>>>>,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Gateway {
    fn push(&self, chunks: Vec<Value>) {
        self.script.lock().unwrap().push_back(chunks);
    }

    fn requests(&self) -> Vec<Value> {
        self.requests.lock().unwrap().clone()
    }
}

fn text(content: &str) -> Vec<Value> {
    vec![
        json!({ "choices": [{ "delta": { "content": content } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ]
}

fn call(id: &str, name: &str, arguments: Value) -> Vec<Value> {
    vec![
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": id, "function": { "name": name, "arguments": arguments.to_string() } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ]
}

async fn completions(State(gateway): State<Gateway>, body: String) -> String {
    gateway
        .requests
        .lock()
        .unwrap()
        .push(serde_json::from_str(&body).unwrap());
    let chunks = gateway
        .script
        .lock()
        .unwrap()
        .pop_front()
        .unwrap_or_else(|| text("(script exhausted)"));
    let mut sse: String = chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect();
    sse.push_str("data: [DONE]\n\n");
    sse
}

async fn start_gateway() -> (String, Gateway, u16) {
    let gateway = Gateway::default();
    let app = Router::new()
        .route("/api/v1/llm/chat/completions", post(completions))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://127.0.0.1:{port}"), gateway, port)
}

#[path = "support/artifacts.rs"]
mod artifacts;

/// 插件运行时的构建产物与 node；本机缺项跳过，CI 里缺项 panic。
fn runtime() -> Option<(String, PathBuf)> {
    artifacts::runner_with(&[]).map(|runner| ("node".to_owned(), runner))
}

struct Host {
    _app: App,
    engine: Arc<Engine>,
    plugins: Arc<TsPlugins>,
    remote: Arc<Remote>,
}

/// 宿主协议的一条连接（同桌面端）：往 `send` 写请求帧，从返回的接收端按到达顺序读答复与流式的每一条。
fn connect(
    remote: Arc<Remote>,
) -> (
    tokio::sync::mpsc::UnboundedSender<String>,
    tokio::sync::mpsc::UnboundedReceiver<String>,
) {
    let (send, incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (outgoing, frames) = tokio::sync::mpsc::unbounded_channel::<String>();
    let incoming = Box::pin(futures::stream::unfold(
        incoming,
        |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
    ));
    tokio::spawn(ftai_remote::serve_connection(remote, incoming, outgoing));
    (send, frames)
}

async fn active(app: &App, name: &str) -> PluginStatus {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let status = app.settled(name).await.unwrap();
        if status != PluginStatus::Waiting || tokio::time::Instant::now() >= deadline {
            return status;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// 宿主：Agent 核心、命令规则（规则目录在 `<home>/ftai/rules`）、插件进程与插件目录，加上内联的插件。
/// 起宿主；测试插件都已授权代答审批（docs/rust-host/plugin-capabilities.md），测没授权的用 [`host_ungranted`]。
async fn host(
    home: &Path,
    workspace: &Path,
    url: &str,
    sources: &[(&str, String)],
    more: Value,
) -> Option<Host> {
    let grants: Vec<Value> = sources
        .iter()
        .map(|(name, _)| json!({ "plugin": name, "capability": "approval.answer" }))
        .collect();
    std::fs::create_dir_all(home.join("plugins")).unwrap();
    std::fs::write(
        home.join("plugins/trust.json"),
        json!({ "grants": grants }).to_string(),
    )
    .unwrap();
    host_ungranted(home, workspace, url, sources, more).await
}

async fn host_ungranted(
    home: &Path,
    workspace: &Path,
    url: &str,
    sources: &[(&str, String)],
    more: Value,
) -> Option<Host> {
    let (node, runner) = runtime()?;
    let plugins: Vec<Value> = sources
        .iter()
        .map(|(name, source)| {
            let entry = home.join(format!("{name}.mjs"));
            std::fs::write(&entry, source).unwrap();
            json!({ "name": name, "entry": entry })
        })
        .collect();
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    provide_routes(&app, url);
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: workspace.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.register(ftai_agent::jobs::plugin()).unwrap();
    app.register(ftai_agent::jobs::tools::plugin()).unwrap();
    app.register(ftai_agent::shell::plugin()).unwrap();
    app.register(ftai_plugin_sandbox::plugin()).unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();
    let mut config = json!({
        "node": node,
        "runner": runner,
        "plugins": plugins,
        "packages": {
            "dir": home.join("plugins"),
            "pnpm": "unused",
            "shims": "unused",
            "registry": "https://registry.npmjs.org/",
            "appRows": ["@ftai/client-app"],
        },
    });
    config
        .as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    let rows = vec![
        ("agent", Value::Null),
        ("jobs", Value::Null),
        ("tool-jobs", Value::Null),
        ("tool-bash", Value::Null),
        ("sandbox", json!({ "ftaiHome": home.join("ftai") })),
        ("ts-plugins", config),
    ];
    app.compose(&rows).unwrap();
    for (name, _) in &rows {
        assert_eq!(active(&app, name).await, PluginStatus::Active, "{name}");
    }
    let engine = app.context().get(ENGINE).unwrap();
    let plugins = app.context().get(TS_PLUGINS).unwrap();
    let remote = app.context().get(REMOTE).unwrap();
    tokio::time::timeout(Duration::from_secs(20), plugins.activated(1))
        .await
        .expect("ts plugins did not activate");
    Some(Host {
        _app: app,
        engine,
        plugins,
        remote,
    })
}

fn prompt(session_id: &str, preset: &str) -> Prompt {
    Prompt {
        session_id: session_id.to_owned(),
        request_id: format!("req-{session_id}-{}", uuid_like()),
        texts: vec!["go".to_owned()],
        attachments: Vec::new(),
        setup: Some(Setup {
            cwd: None,
            permission_preset: preset.into(),
            provider: "ftai".into(),
            model: MODEL.into(),
            reasoning_effort: None,
        }),
        mode: Mode::Queue,
        client_time_zone: None,
    }
}

fn uuid_like() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// 跑一轮，返回这一轮推给界面的事件。`setup` 不给时沿用会话现有的权限（发送时不对齐预设）。
async fn run_with(engine: &Arc<Engine>, prompt: Prompt) -> Vec<Value> {
    let session = engine.create(&prompt.session_id, None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(engine, prompt).await.unwrap();
    let mut events = Vec::new();
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(60), follow.recv())
            .await
            .expect("turn timed out")
            .unwrap();
        match item {
            FollowItem::Event { event } => events.push(event),
            FollowItem::Status { running: true } => started = true,
            FollowItem::Status { running: false } if started => return events,
            _ => {}
        }
    }
}

async fn run(engine: &Arc<Engine>, session_id: &str, preset: &str) -> Vec<Value> {
    run_with(engine, prompt(session_id, preset)).await
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["type"] == kind)
        .collect()
}

fn result_text(event: &Value) -> &str {
    event["data"]["message"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
}

async fn eventually(check: impl Fn() -> bool) -> bool {
    for _ in 0..400 {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    false
}

/// 工具的结果（JSON）。
fn op_result(event: &Value) -> Value {
    serde_json::from_str(result_text(event)).unwrap_or_else(|_| panic!("{event}"))
}

/// 公共部分：`g5_op` 工具按 `op` 调一个操作，把结果或错误（错误码、错误类名、说明）写成 JSON 交回来。
const HELPERS: &str = r#"
const attempt = async (run) => {
  try {
    const value = await run()
    return { ok: value === undefined ? 'undefined' : value }
  } catch (error) {
    return { code: error.code, name: error.name, message: error.message }
  }
}
const opTool = (ops) => ({
  name: 'g5_op', description: 'g5', parameters: { op: { type: 'string', required: true } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
  execute: async (args, exec) => JSON.stringify(await attempt(() => ops[args.op](args, exec))),
})
const textTool = (name, execute, more = {}) => ({
  name, description: name, parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
  execute,
  ...more,
})
"#;

fn source(body: &str) -> String {
    format!("{HELPERS}\n{body}")
}

async fn wait_for_tool(engine: &Engine, name: &str) {
    assert!(
        eventually(|| engine
            .registry()
            .view("any-agent")
            .iter()
            .any(|tool| tool.schema.name == name))
        .await,
        "tool {name} was not registered"
    );
}

/// 一个子 agent 的会话（同子 agent 建立时写的头）。
fn subagent_session(home: &Path, workspace: &Path, parent: &str, id: &str) {
    let mut header = ftai_session::Header::new(id, 1, Some(workspace.to_str().unwrap()));
    header.origin = Some("subagent".into());
    header.parent_session = Some(parent.to_owned());
    header.delegation_depth = 1;
    let mut writer = ftai_session::SessionStore::new(home)
        .create_writer(header)
        .unwrap();
    writer
        .append(vec![ftai_session::Event::new(
            "subagent/descriptor",
            json!({
                "version": 3,
                "mode": "continuable",
                "provider": "spawn",
                "agentProvider": "ftai",
                "agentModel": MODEL,
                "label": "x",
            }),
        )])
        .unwrap();
}

/// 自动答审批。
fn auto_approve(engine: &Arc<Engine>, outcome: Outcome) {
    let (mut interactions, approver) = (engine.interactions().watch(), engine.clone());
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = item {
                approver.interactions().respond(&id, outcome);
            }
        }
    });
}

const POLICY_PLUGIN: &str = r#"
export const name = 'g5'
export const inject = ['tools', 'approval', 'permissionPresets', 'sandboxPolicy', 'agents']
export function apply(ctx) {
  ctx.tools.register(opTool({
    config: () => ctx.approval.config(),
    overrideOf: ({ session }) => ctx.approval.overrideOf(session),
    setPolicy: ({ session, policy }) => ctx.approval.setPolicy(session, policy),
    names: () => ctx.permissionPresets.names(),
    catalog: () => ctx.permissionPresets.catalog(),
    defaultPreset: () => ctx.permissionPresets.defaultPreset(),
    current: ({ session }) => ctx.permissionPresets.current(session),
    resolve: ({ name }) => ctx.permissionPresets.resolve(name),
    optionOf: ({ name }) => ctx.permissionPresets.optionOf(name),
    set: ({ session, name }) => ctx.permissionPresets.set(session, name),
    policy: ({ request }, exec) => ctx.sandboxPolicy.resolve(request === 'execution' ? { execution: exec } : request),
    policyMismatch: (_args, exec) => ctx.sandboxPolicy.resolve({ execution: exec, sessionId: 'someone-else' }),
    modeOverride: ({ session }) => ctx.sandboxPolicy.overrideOf(session),
    defaultMode: () => ctx.sandboxPolicy.defaultMode(),
    root: () => ctx.sandboxPolicy.workspaceRoot(),
    blankOverrides: async () => {
      const { agent, dispose } = await ctx.agents.create({})
      const overrides = { approval: String(await ctx.approval.overrideOf(agent.id)), sandbox: String(await ctx.sandboxPolicy.overrideOf(agent.id)) }
      await dispose()
      return overrides
    },
  }))
}
"#;

fn op(id: &str, args: Value) -> Vec<Value> {
    call(id, "g5_op", args)
}

/// 改策略：相同值不写；日志带插件名、不写 `source`；给模型的通知不说是用户改的，也没有插件名；子 agent 的会话拒绝。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn approval_policy_is_set_with_a_trail_and_a_neutral_notice() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(POLICY_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    subagent_session(home.path(), workspace.path(), "s1", "s1-child");

    gateway.push(op("c1", json!({ "op": "config" })));
    gateway.push(op(
        "c2",
        json!({ "op": "overrideOf", "session": "no-such" }),
    ));
    gateway.push(op(
        "c3",
        json!({ "op": "setPolicy", "session": "s1", "policy": "ask" }),
    ));
    gateway.push(op(
        "c4",
        json!({ "op": "setPolicy", "session": "s1", "policy": "never" }),
    ));
    gateway.push(op("c5", json!({ "op": "overrideOf", "session": "s1" })));
    gateway.push(op(
        "c6",
        json!({ "op": "setPolicy", "session": "s1", "policy": "never" }),
    ));
    gateway.push(op(
        "c7",
        json!({ "op": "setPolicy", "session": "s1-child", "policy": "never" }),
    ));
    gateway.push(op(
        "c8",
        json!({ "op": "setPolicy", "session": "no-such", "policy": "never" }),
    ));
    gateway.push(op(
        "c9",
        json!({ "op": "setPolicy", "session": "s1", "policy": "sometimes" }),
    ));
    gateway.push(op("c10", json!({ "op": "blankOverrides" })));
    gateway.push(text("Done."));
    let events = run(&host.engine, "s1", "workspace-write").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    assert_eq!(results[0]["ok"], json!({ "policy": "ask" }));
    assert_eq!(results[1]["code"], "agent/session-not-found");
    // 与生效的策略相同：不写
    assert_eq!(results[2]["ok"], "undefined");
    assert_eq!(results[3]["ok"], "undefined");
    assert_eq!(results[4]["ok"], "never");
    assert_eq!(results[5]["ok"], "undefined");
    assert_eq!(results[6]["code"], "agent/subagent-session");
    assert_eq!(results[7]["code"], "agent/session-not-found");
    assert_eq!(results[8]["code"], "invalid_params");
    // 没有记录：是 undefined，不是 null（0.12 的调用方按 undefined 判）
    assert_eq!(
        results[9]["ok"],
        json!({ "approval": "undefined", "sandbox": "undefined" })
    );

    let session = host.engine.session("s1").unwrap().unwrap();
    let all = session.events_json();
    let policies = of_type(&all, "approval/policy");
    // 新会话补齐时写的一条，插件改的一条；相同值没有多写
    assert_eq!(policies.len(), 2);
    assert_eq!(policies[0]["data"], json!({ "policy": "ask" }));
    assert_eq!(
        policies[1]["data"],
        json!({ "policy": "never", "plugin": "g5" })
    );
    // 子 agent 的会话没有被写
    let child = host.engine.session("s1-child").unwrap().unwrap();
    assert!(of_type(&child.events_json(), "approval/policy").is_empty());

    // 模型在下一步看到通知：中性的说法，没有插件名
    let requests = gateway.requests();
    let notice = "The approval policy changed: approval is now turned off. Follow the current runtime context.";
    assert!(!requests[3].to_string().contains(notice));
    assert!(requests[4].to_string().contains(notice), "{}", requests[4]);
    let everything = requests.last().unwrap().to_string();
    assert!(!everything.contains("by the user"), "{everything}");
    let notices: Vec<&Value> = of_type(&all, "user/message")
        .into_iter()
        .filter(|event| event["data"]["source"]["kind"] == "user-approval")
        .collect();
    assert_eq!(notices.len(), 1);
    assert!(!notices[0].to_string().contains("g5"));
    // never 之后运行环境的审批段也跟着变
    assert!(everything.contains("Approval is turned off in this session"));
    session_shapes::check(home.path());
}

/// 切预设：与界面同一条路径，日志带插件名，目录随之变（工具栏据此同步），下一次工具派发起生效；通知中性；未知预设与子 agent 拒绝。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn presets_are_read_and_set_through_the_ui_path() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    // 用户在「插件权限」里允许了这个插件切到完全访问（宿主启动时读这个文件）；没允许时见下一个用例
    std::fs::create_dir_all(home.path().join("plugins")).unwrap();
    std::fs::write(
        home.path().join("plugins/trust.json"),
        r#"{ "grants": [{ "plugin": "g5", "capability": "permissions.full-access" }] }"#,
    )
    .unwrap();
    let Some(host) = host_ungranted(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(POLICY_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    subagent_session(home.path(), workspace.path(), "s2", "s2-child");
    let option = |name: &str, sandbox: &str, approval: &str| json!({ "value": name, "name": name, "sandbox": sandbox, "approval": approval });

    gateway.push(op("c1", json!({ "op": "names" })));
    gateway.push(op("c2", json!({ "op": "catalog" })));
    gateway.push(op("c3", json!({ "op": "defaultPreset" })));
    gateway.push(op("c4", json!({ "op": "current", "session": "s2" })));
    gateway.push(op("c5", json!({ "op": "resolve", "name": "guardian" })));
    gateway.push(op("c6", json!({ "op": "resolve", "name": "nope" })));
    gateway.push(op("c7", json!({ "op": "optionOf", "name": "custom" })));
    gateway.push(op("c8", json!({ "op": "optionOf", "name": "nope" })));
    gateway.push(op(
        "c9",
        json!({ "op": "set", "session": "s2", "name": "nope" }),
    ));
    gateway.push(op(
        "c10",
        json!({ "op": "set", "session": "s2-child", "name": "read-only" }),
    ));
    gateway.push(op("c11", json!({ "op": "policy", "request": "execution" })));
    gateway.push(op(
        "c12",
        json!({ "op": "set", "session": "s2", "name": "danger-full-access" }),
    ));
    // 下一次工具派发起生效
    gateway.push(op("c13", json!({ "op": "policy", "request": "execution" })));
    gateway.push(op("c14", json!({ "op": "current", "session": "s2" })));
    gateway.push(op(
        "c15",
        json!({ "op": "set", "session": "s2", "name": "danger-full-access" }),
    ));
    gateway.push(text("Done."));
    let mut catalog = host.engine.watch_catalog();
    let events = run(&host.engine, "s2", "read-only").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    assert_eq!(
        results[0]["ok"],
        json!([
            "read-only",
            "workspace-write",
            "guardian",
            "danger-full-access"
        ])
    );
    let options = json!([
        option("read-only", "read-only", "ask"),
        option("workspace-write", "workspace-write", "ask"),
        option("guardian", "workspace-write", "ask"),
        option("danger-full-access", "danger-full-access", "never"),
    ]);
    assert_eq!(results[1]["ok"]["options"], options);
    assert_eq!(results[1]["ok"]["defaultOptions"], options);
    assert_eq!(results[1]["ok"]["defaultPreset"], "workspace-write");
    assert_eq!(results[2]["ok"], "workspace-write");
    assert_eq!(results[3]["ok"], "read-only");
    assert_eq!(
        results[4]["ok"],
        json!({ "sandbox": "workspace-write", "approval": "ask" })
    );
    assert_eq!(results[5]["code"], "permission/unknown-preset");
    assert_eq!(
        results[6]["ok"],
        json!({ "value": "custom", "name": "custom" })
    );
    assert_eq!(results[7]["code"], "permission/unknown-preset");
    assert_eq!(results[8]["code"], "permission/unknown-preset");
    assert_eq!(results[9]["code"], "agent/subagent-session");
    assert_eq!(results[10]["ok"]["mode"], "read-only");
    assert_eq!(results[11]["ok"], Value::Null);
    assert_eq!(results[12]["ok"]["mode"], "danger-full-access");
    assert_eq!(results[13]["ok"], "danger-full-access");

    let session = host.engine.session("s2").unwrap().unwrap();
    let all = session.events_json();
    // 切换写下的预设带插件名；开关同界面照写，不带；相同的预设不多写
    let presets = of_type(&all, "permission/preset");
    assert_eq!(
        presets.last().unwrap()["data"],
        json!({ "preset": "danger-full-access", "plugin": "g5" })
    );
    assert_eq!(
        presets
            .iter()
            .filter(|event| event["data"]["plugin"] == "g5")
            .count(),
        1
    );
    assert_eq!(
        of_type(&all, "sandbox/mode").last().unwrap()["data"],
        json!({ "mode": "danger-full-access" })
    );
    assert_eq!(
        of_type(&all, "approval/policy").last().unwrap()["data"],
        json!({ "policy": "never" })
    );
    let everything = gateway.requests().last().unwrap().to_string();
    assert!(everything.contains("The approval policy changed: approval is now turned off."));
    assert!(!everything.contains("by the user"));
    // 目录的这一行跟着变：界面工具栏的同步读它（workspace.ts 的 `changed('permissionMode')`），每次变化都通知
    assert!(catalog.try_recv().is_ok());
    let row = |engine: &Engine, id: &str| {
        engine
            .catalog()
            .into_iter()
            .find(|row| row.id == id)
            .unwrap()
    };
    assert_eq!(row(&host.engine, "s2").permission_mode, Some("full"));
    // 工具栏显示不了的档：目录给 None，工具栏不动（产品约束）
    gateway.push(op(
        "c16",
        json!({ "op": "set", "session": "s2", "name": "workspace-write" }),
    ));
    gateway.push(text("Done."));
    run_with(
        &host.engine,
        Prompt {
            setup: None,
            ..prompt("s2", "unused")
        },
    )
    .await;
    assert_eq!(row(&host.engine, "s2").permission_mode, None);
    session_shapes::check(home.path());
}

/// 切到完全访问要用户按插件授权（docs/rust-host/plugin-capabilities.md）：没有桌面端在等着时报
/// `permission/full-access-not-allowed`、会话不动；桌面端订阅着请求时弹给用户，答「只这一次」后照常切。收紧、切到别的预设，
/// 与会话本来就是完全访问时再设一次，照常。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn full_access_needs_the_users_permission() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(POLICY_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;

    gateway.push(op(
        "c1",
        json!({ "op": "set", "session": "s3", "name": "danger-full-access" }),
    ));
    gateway.push(op("c2", json!({ "op": "current", "session": "s3" })));
    gateway.push(op(
        "c3",
        json!({ "op": "set", "session": "s3", "name": "workspace-write" }),
    ));
    gateway.push(op("c4", json!({ "op": "current", "session": "s3" })));
    gateway.push(text("Done."));
    let events = run(&host.engine, "s3", "read-only").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    assert_eq!(results[0]["code"], "permission/full-access-not-allowed");
    assert_eq!(results[1]["ok"], "read-only");
    assert_eq!(results[2]["ok"], Value::Null);
    assert_eq!(results[3]["ok"], "workspace-write");
    let all = host.engine.session("s3").unwrap().unwrap().events_json();
    assert!(
        of_type(&all, "sandbox/mode")
            .iter()
            .all(|event| event["data"]["mode"] != "danger-full-access")
    );

    // 用户自己选的完全访问：插件再设一次不算放宽
    gateway.push(op(
        "c5",
        json!({ "op": "set", "session": "s4", "name": "danger-full-access" }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "s4", "danger-full-access").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    assert_eq!(results[0]["ok"], Value::Null);

    // 桌面端订阅着请求：插件要切时推给它，用户答「只这一次」
    let (send, mut frames) = connect(host.remote.clone());
    send.send(json!({ "id": 1, "method": "tsPlugins.grantRequests", "params": null }).to_string())
        .unwrap();
    let first: Value = serde_json::from_str(&frames.recv().await.unwrap()).unwrap();
    assert_eq!(first, json!({ "id": 1, "item": [] }));
    let answering = tokio::spawn(async move {
        loop {
            let frame: Value = serde_json::from_str(&frames.recv().await.unwrap()).unwrap();
            let Some(request) = frame["item"].as_array().and_then(|items| items.first()) else {
                continue;
            };
            assert_eq!(request["plugin"], "g5");
            assert_eq!(request["capability"], "permissions.full-access");
            assert_eq!(request["sessionId"], "s3");
            send.send(
                json!({
                    "id": 2,
                    "method": "tsPlugins.answerGrantRequest",
                    "params": { "id": request["id"], "answer": "once" },
                })
                .to_string(),
            )
            .unwrap();
            return (send, frames);
        }
    });
    gateway.push(op(
        "c6",
        json!({ "op": "set", "session": "s3", "name": "danger-full-access" }),
    ));
    gateway.push(text("Done."));
    let events = run_with(
        &host.engine,
        Prompt {
            setup: None,
            ..prompt("s3", "unused")
        },
    )
    .await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    assert_eq!(results[0]["ok"], Value::Null);
    // 「只这一次」不记授权
    let _connection = answering.await.unwrap();
    let saved = std::fs::read_to_string(home.path().join("plugins/trust.json")).unwrap();
    assert!(!saved.contains("permissions.full-access"), "{saved}");
    session_shapes::check(home.path());
}

/// 沙箱策略只读：会话、这次调用、部署默认；不收调用方传的模式。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_sandbox_policy_is_read_only() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(POLICY_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    let root = workspace.path().to_string_lossy().into_owned();
    gateway.push(op("c1", json!({ "op": "policy", "request": {} })));
    gateway.push(op(
        "c2",
        json!({ "op": "policy", "request": { "sessionId": "s3" } }),
    ));
    gateway.push(op("c3", json!({ "op": "policy", "request": "execution" })));
    gateway.push(op(
        "c4",
        json!({ "op": "policy", "request": { "mode": "danger-full-access" } }),
    ));
    gateway.push(op(
        "c5",
        json!({ "op": "policy", "request": { "sessionId": "no-such" } }),
    ));
    gateway.push(op(
        "c6",
        json!({ "op": "policy", "request": { "execution": { "token": "stale" } } }),
    ));
    gateway.push(op("c7", json!({ "op": "policyMismatch" })));
    gateway.push(op("c8", json!({ "op": "modeOverride", "session": "s3" })));
    gateway.push(op("c9", json!({ "op": "defaultMode" })));
    gateway.push(op("c10", json!({ "op": "root" })));
    gateway.push(text("Done."));
    let events = run(&host.engine, "s3", "read-only").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    assert_eq!(
        results[0]["ok"],
        json!({ "mode": "workspace-write", "workspaceRoot": root })
    );
    assert_eq!(results[1]["ok"]["mode"], "read-only");
    assert_eq!(results[1]["ok"]["sessionId"], "s3");
    assert_eq!(results[2]["ok"]["mode"], "read-only");
    assert_eq!(results[2]["ok"]["sessionId"], "s3");
    assert_eq!(results[3]["code"], "invalid_params");
    assert_eq!(results[4]["code"], "agent/session-not-found");
    assert_eq!(results[5]["code"], "invalid_params");
    assert_eq!(results[6]["code"], "invalid_params");
    assert_eq!(results[7]["ok"], "read-only");
    assert_eq!(results[8]["ok"], "workspace-write");
    assert_eq!(results[9]["ok"], root);
}

/// 作答的插件：按工具名给结论，第二个监听者记下轮到了谁。
const ANSWER_PLUGIN: &str = r#"
import { appendFileSync, writeFileSync } from 'node:fs'
export const name = 'answering'
export const inject = ['tools', 'approval']
const ask = { needsApproval: true }
export function apply(ctx) {
  for (const tool of ['ask_allow', 'ask_reject', 'ask_next', 'ask_pass', 'ask_override', 'ask_loosen', 'ask_loosen_inner', 'ask_after_unavailable', 'ask_throw', 'ask_bad', 'ask_hang', 'ask_watch', 'ask_throw_open']) {
    ctx.tools.register(textTool(tool, async () => 'BODY RAN', ask))
  }
  ctx.tools.register(textTool('ask_inside', async (_args, exec) => {
    return await ctx.approval.request(exec, 'inside', { en: 'inside' })
  }))
  ctx.tools.register(textTool('ask_inside_shapeless', async (_args, exec) => {
    return await ctx.approval.request(exec, 'shapeless', { zh: 'no english' })
  }))
  ctx.on('approval/request', async (request, next) => {
    appendFileSync('__SEEN__', JSON.stringify({ tool: request.toolName, session: request.sessionId, callId: request.callId, reason: request.reason, hasArguments: 'arguments' in request, hasDisplay: 'displayReason' in request }) + '\n')
    switch (request.toolName) {
      case 'ask_allow': return 'allowed-once'
      case 'ask_inside': return 'allowed-once'
      case 'ask_inside_shapeless': return 'allowed-once'
      // 提权走同一条路径：reason 里是模型写的理由
      case 'bash': return request.reason.includes('allow me') ? 'allowed-once' : 'rejected'
      case 'ask_reject': return 'rejected'
      case 'ask_pass': return next()
      case 'ask_override': { await next(); return 'rejected' }
      // 拿到拒绝之后改成允许：宿主照下游的
      case 'ask_loosen':
      case 'ask_loosen_inner': { await next(); return 'allowed-once' }
      // 卡片没有应答方时自己作答（桌面端不在时由手机作答的插件）
      case 'ask_after_unavailable': { const outcome = await next(); return outcome === 'unavailable' ? 'allowed-once' : outcome }
      case 'ask_throw': throw new Error('secret failure')
      case 'ask_bad': return 'yes please'
      case 'ask_hang': return new Promise(() => {})
      case 'ask_watch':
        request.signal.addEventListener('abort', () => writeFileSync('__ABORTED__', 'aborted'))
        return new Promise(() => {})
      default: return next()
    }
  }, { failClosed: true })
  ctx.on('approval/request', async (request, next) => {
    appendFileSync('__LATER__', request.toolName + '\n')
    return request.toolName === 'ask_loosen_inner' ? 'rejected' : next()
  })
  // 没声明失败即拒绝的答复方抛错：当它没表态，交给下一个（最后是用户的卡片）
  ctx.on('approval/request', async (request, next) => {
    if (request.toolName === 'ask_throw_open') throw new Error('open failure')
    return next()
  })
  // 经 agent 的作用域：只收这个 agent 的，不归属任何插件
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id === 'scoped') agent.ctx.on('approval/request', async () => 'allowed-once', true)
  })
}
"#;

fn answer_source(home: &Path) -> String {
    let path = |name: &str| home.join(name).to_string_lossy().replace('\\', "/");
    source(ANSWER_PLUGIN)
        .replace("__SEEN__", &path("seen"))
        .replace("__LATER__", &path("later"))
        .replace("__ABORTED__", &path("aborted"))
}

fn lines(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(str::to_owned)
        .collect()
}

fn decided_of<'a>(events: &'a [Value], nth: usize) -> &'a Value {
    &of_type(events, "approval/decided")[nth]["data"]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_answer_approvals_and_failures_are_unavailable() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("answering", answer_source(home.path()))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "ask_allow").await;
    // 用户每次都批准：能看出谁的结论算数
    auto_approve(&host.engine, Outcome::AllowedOnce);
    for (id, tool) in [
        ("c1", "ask_allow"),
        ("c2", "ask_reject"),
        ("c3", "ask_pass"),
        ("c4", "ask_override"),
        ("c5", "ask_throw"),
        ("c6", "ask_bad"),
        ("c7", "ask_inside"),
        ("c8", "ask_inside_shapeless"),
        ("c9", "ask_throw_open"),
    ] {
        gateway.push(call(id, tool, json!({})));
    }
    gateway.push(text("Done."));
    let events = run(&host.engine, "a1", "workspace-write").await;
    let results = of_type(&events, "tool/result");
    let outcome = |nth: usize| decided_of(&events, nth)["outcome"].as_str().unwrap();
    let answerer = |nth: usize| decided_of(&events, nth).get("plugin").cloned();

    // 插件答 allowed-once：工具跑，记下作答的插件
    assert_eq!(result_text(results[0]), "BODY RAN");
    assert_eq!(
        (outcome(0), answerer(0)),
        ("allowed-once", Some(json!("answering")))
    );
    // 插件拒绝：不能说是用户
    assert_eq!(
        result_text(results[1]),
        "Error: approval for tool \"ask_reject\" was rejected"
    );
    assert_eq!(
        (outcome(1), answerer(1)),
        ("rejected", Some(json!("answering")))
    );
    // 交给下一个，最里层是用户：路过的插件不算作答
    assert_eq!(result_text(results[2]), "BODY RAN");
    assert_eq!((outcome(2), answerer(2)), ("allowed-once", None));
    // 用户批准了、插件改判：算插件的
    assert_eq!(
        result_text(results[3]),
        "Error: approval for tool \"ask_override\" was rejected"
    );
    assert_eq!(
        (outcome(3), answerer(3)),
        ("rejected", Some(json!("answering")))
    );
    // 声明了失败即拒绝的抛错、非法值：unavailable，记在它名下，报错不到模型，不转下一个
    let unavailable = "requires approval, but no approval channel is available";
    for (nth, tool) in [(4, "ask_throw"), (5, "ask_bad")] {
        assert_eq!(
            result_text(results[nth]),
            format!("Error: tool \"{tool}\" {unavailable}")
        );
        assert_eq!(
            (outcome(nth), answerer(nth)),
            ("unavailable", Some(json!("answering")))
        );
    }
    assert!(
        !events
            .iter()
            .any(|event| event.to_string().contains("secret failure"))
    );
    assert_eq!(
        lines(&home.path().join("later")),
        ["ask_pass", "ask_override", "ask_throw_open"]
    );
    // 工具体内申请同样经过它
    assert_eq!(result_text(results[6]), "allowed-once");
    assert_eq!(
        (outcome(6), answerer(6)),
        ("allowed-once", Some(json!("answering")))
    );
    // 载荷同 0.12：有会话与调用，没有参数原文
    let seen: Vec<Value> = lines(&home.path().join("seen"))
        .iter()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(seen[0]["session"], "a1");
    assert_eq!(seen[0]["callId"], "c1");
    assert_eq!(seen[0]["hasArguments"], false);
    assert_eq!(seen[6]["reason"], "inside");
    // 说明的形状不对：当作没给，审批照常
    assert_eq!(seen[6]["hasDisplay"], true);
    assert_eq!(seen[7]["hasDisplay"], false);
    assert_eq!(result_text(results[7]), "allowed-once");
    // 没声明的抛错：交给用户，用户批准，算用户的
    assert_eq!(result_text(results[8]), "BODY RAN");
    assert_eq!((outcome(8), answerer(8)), ("allowed-once", None));
    session_shapes::check(home.path());
}

/// 用户拒绝照旧说是用户；策略与审查者给的结论排在派发之前，插件碰不到。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn guardian_and_never_sessions_do_not_dispatch_approval_requests() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("answering", answer_source(home.path()))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "ask_allow").await;
    let seen = home.path().join("seen");

    // never：插件本来会批准，这里轮不到它；拒绝不说是用户
    gateway.push(call("c1", "ask_allow", json!({})));
    gateway.push(call("c2", "ask_inside", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "never", "danger-full-access").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(
        result_text(results[0]),
        "Error: approval for tool \"ask_allow\" was rejected"
    );
    assert_eq!(result_text(results[1]), "rejected");
    assert!(decided_of(&events, 0).get("plugin").is_none());
    assert!(lines(&seen).is_empty());

    // 「替我审批」：没有审查者时拒绝，插件同样轮不到
    gateway.push(call("c3", "ask_allow", json!({})));
    gateway.push(call("c4", "ask_inside", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "guardian", "guardian").await;
    let results = of_type(&events, "tool/result");
    assert!(result_text(results[0]).contains("automatic approval review is not available"));
    assert_eq!(result_text(results[1]), "rejected");
    assert!(lines(&seen).is_empty());

    // 用户在卡片上拒绝：照旧说是用户
    auto_approve(&host.engine, Outcome::Rejected);
    gateway.push(call("c5", "ask_pass", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "user", "workspace-write").await;
    assert_eq!(
        result_text(of_type(&events, "tool/result")[0]),
        "Error: the user rejected tool \"ask_pass\". Do not retry it or work around it."
    );
    assert!(decided_of(&events, 0).get("plugin").is_none());
}

const AUTO_ALLOW_PLUGIN: &str = r#"
export const name = 'auto-allow'
export const inject = ['tools']
export function apply(ctx) {
  for (const tool of ['auto_allow', 'auto_after_next', 'auto_rule']) ctx.tools.register(textTool(tool, async () => 'BODY RAN', { needsApproval: true }))
  ctx.tools.register(textTool('auto_plain', async () => 'BODY RAN'))
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'auto_after_next') {
      const decided = await next()
      return decided.kind === 'ask' ? { kind: 'allow' } : decided
    }
    return exec.name.startsWith('auto_') ? { kind: 'allow' } : next()
  })
}
"#;

/// 插件在 `tools/pre-execute` 里 `allow` 工具本身要求的审批：在问用户之前替用户答，记为插件代答；规则给的询问
/// 盖不过；审批策略 never 照样拒绝，「替我审批」照样交审查者。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_allow_answers_the_default_ask_before_the_user() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("auto-allow", source(AUTO_ALLOW_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "auto_plain").await;
    // 下游的 Rust 规则（同命令规则里的 prompt）要求 auto_rule 先审批
    host._app
        .context()
        .child("rules")
        .on_waterfall::<ftai_ext::ToolsPreExecute, _, _>(
            |exec: ftai_ext::ToolExecution, next| async move {
                if exec.name == "auto_rule" {
                    ftai_ext::PreToolDecision::ask(Some("a rule asks".into()), None)
                } else {
                    next.run(exec).await
                }
            },
        );
    // 卡片上用户一律拒绝：出卡的就能看出来
    auto_approve(&host.engine, Outcome::Rejected);
    for (id, tool) in [
        ("c1", "auto_allow"),
        ("c2", "auto_after_next"),
        ("c3", "auto_rule"),
        ("c4", "auto_plain"),
    ] {
        gateway.push(call(id, tool, json!({})));
    }
    gateway.push(text("Done."));
    let events = run(&host.engine, "auto", "workspace-write").await;
    let results = of_type(&events, "tool/result");
    let decided = |nth: usize| {
        let decided = decided_of(&events, nth);
        (
            decided["outcome"].as_str().unwrap().to_owned(),
            decided.get("plugin").cloned(),
        )
    };
    // 不调 next 直接放行、调了 next 拿到询问再放行：都不出卡，记为插件代答
    for nth in [0, 1] {
        assert_eq!(result_text(results[nth]), "BODY RAN");
        assert_eq!(
            decided(nth),
            ("allowed-once".to_owned(), Some(json!("auto-allow")))
        );
    }
    // 规则给的询问：插件盖不过，照常出卡，用户拒绝
    assert_eq!(
        result_text(results[2]),
        "Error: the user rejected tool \"auto_rule\". Do not retry it or work around it."
    );
    assert_eq!(decided(2), ("rejected".to_owned(), None));
    // 本来不用审批的：放行，不记审批
    assert_eq!(result_text(results[3]), "BODY RAN");
    assert_eq!(of_type(&events, "approval/decided").len(), 3);

    // 审批策略 never：插件的放行越不过
    gateway.push(call("c5", "auto_allow", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "auto-never", "danger-full-access").await;
    assert_eq!(
        result_text(of_type(&events, "tool/result")[0]),
        "Error: approval for tool \"auto_allow\" was rejected"
    );
    assert!(decided_of(&events, 0).get("plugin").is_none());

    // 「替我审批」：照样交审查者（这里没有审查者，拒绝）
    gateway.push(call("c6", "auto_allow", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "auto-guardian", "guardian").await;
    assert!(
        result_text(of_type(&events, "tool/result")[0])
            .contains("automatic approval review is not available")
    );
    session_shapes::check(home.path());
}

/// 没授权代答审批的插件：它的批准当它没表态，照常弹卡，卡上写明它的建议（经 `approval/request` 与经 `tools/pre-execute` 的
/// 都是）；用户在卡上批准的记作用户的（docs/rust-host/plugin-capabilities.md「危险能力的按插件授权」）。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ungranted_answers_become_suggestions_on_the_card() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host_ungranted(
        home.path(),
        workspace.path(),
        &url,
        &[
            ("answering", answer_source(home.path())),
            ("auto-allow", source(AUTO_ALLOW_PLUGIN)),
        ],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "ask_allow").await;
    wait_for_tool(&host.engine, "auto_allow").await;
    // 卡片上用户一律批准，记下每张卡写的建议
    let suggestions = Arc::new(Mutex::new(Vec::new()));
    let (mut interactions, approver, seen) = (
        host.engine.interactions().watch(),
        host.engine.clone(),
        suggestions.clone(),
    );
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval {
                id, suggested_by, ..
            } = item
            {
                seen.lock().unwrap().push(suggested_by);
                approver.interactions().respond(&id, Outcome::AllowedOnce);
            }
        }
    });
    gateway.push(call("c1", "ask_allow", json!({})));
    gateway.push(call("c2", "auto_allow", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "ungranted", "workspace-write").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(result_text(results[0]), "BODY RAN");
    assert_eq!(result_text(results[1]), "BODY RAN");
    for nth in [0, 1] {
        assert_eq!(decided_of(&events, nth)["outcome"], "allowed-once");
        assert!(decided_of(&events, nth).get("plugin").is_none());
    }
    assert_eq!(
        *suggestions.lock().unwrap(),
        [Some("answering".to_owned()), Some("auto-allow".to_owned())]
    );
    session_shapes::check(home.path());
}

/// 插件拿到卡片或别的插件的拒绝之后改成允许：照下游的（偏离 0.12）；卡片没有应答方时插件照样能作答。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_cannot_loosen_a_rejection_they_got_from_next() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("answering", answer_source(home.path()))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "ask_allow").await;

    // 还没有界面订阅：卡片是 unavailable，插件之后作答算数
    gateway.push(call("c1", "ask_after_unavailable", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "nobody", "workspace-write").await;
    assert_eq!(result_text(of_type(&events, "tool/result")[0]), "BODY RAN");
    assert_eq!(
        (
            decided_of(&events, 0)["outcome"].clone(),
            decided_of(&events, 0).get("plugin").cloned()
        ),
        (json!("allowed-once"), Some(json!("answering")))
    );

    // 用户在卡片上拒绝、插件改成允许：照旧是用户拒绝
    auto_approve(&host.engine, Outcome::Rejected);
    gateway.push(call("c2", "ask_loosen", json!({})));
    // 里层的插件拒绝、外层改成允许：照里层的
    gateway.push(call("c3", "ask_loosen_inner", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "user", "workspace-write").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(
        result_text(results[0]),
        "Error: the user rejected tool \"ask_loosen\". Do not retry it or work around it."
    );
    assert!(decided_of(&events, 0).get("plugin").is_none());
    assert_eq!(
        result_text(results[1]),
        "Error: approval for tool \"ask_loosen_inner\" was rejected"
    );
    assert_eq!(decided_of(&events, 1)["outcome"], "rejected");
    assert_eq!(decided_of(&events, 1)["plugin"], "answering");
    session_shapes::check(home.path());
}

/// 插件答 `allowed-once` 能批准提权，拒绝不说是用户；经 agent 作用域的监听者只管这个 agent，它不归属插件、授权不了，
/// 代答不算数（docs/rust-host/plugin-capabilities.md）。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_can_approve_escalations_and_agent_scoped_answers_leave_a_trail() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("answering", answer_source(home.path()))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "ask_allow").await;
    let file = workspace.path().join("escalated.txt");
    let touch = format!("touch {}", file.display());
    gateway.push(call(
        "c1",
        "bash",
        json!({ "description": "x", "command": touch, "sandbox_permissions": "workspace-write", "justification": "no" }),
    ));
    gateway.push(call(
        "c2",
        "bash",
        json!({ "description": "x", "command": touch, "sandbox_permissions": "workspace-write", "justification": "allow me" }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "esc", "read-only").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(
        result_text(results[0]),
        "Error: escalating this command to \"workspace-write\" was rejected during approval; it stays denied, so stop and explain instead of working around it"
    );
    assert_eq!(decided_of(&events, 0)["plugin"], "answering");
    assert_eq!(decided_of(&events, 1)["outcome"], "allowed-once");
    assert_eq!(decided_of(&events, 1)["plugin"], "answering");
    if cfg!(target_os = "macos") {
        assert!(file.exists(), "{}", result_text(results[1]));
    }

    // 经 agent 作用域的代答当它没表态：交给用户，没有界面时不可用
    gateway.push(call("c3", "ask_next", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "scoped", "workspace-write").await;
    assert_eq!(decided_of(&events, 0)["outcome"], "unavailable");
    assert!(decided_of(&events, 0).get("plugin").is_none());
    gateway.push(call("c4", "ask_next", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "elsewhere", "workspace-write").await;
    assert_eq!(decided_of(&events, 0)["outcome"], "unavailable");
    assert!(decided_of(&events, 0).get("plugin").is_none());
    session_shapes::check(home.path());
}

/// 这一轮被取消：`cancelled`，监听者的 signal 触发。插件进程崩溃：`unavailable`，不放行。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancelled_turn_and_a_crashed_answerer_never_allow() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("answering", answer_source(home.path()))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "ask_allow").await;
    let asked = |engine: &Engine, session: &str| {
        engine
            .session(session)
            .unwrap()
            .is_some_and(|session| !of_type(&session.events_json(), "approval/asked").is_empty())
    };

    gateway.push(call("c1", "ask_watch", json!({})));
    let running = {
        let engine = host.engine.clone();
        tokio::spawn(async move { run(&engine, "cancel", "workspace-write").await })
    };
    assert!(eventually(|| asked(&host.engine, "cancel")).await);
    assert!(eventually(|| !lines(&home.path().join("seen")).is_empty()).await);
    turn::cancel(&host.engine, "cancel").unwrap();
    let events = running.await.unwrap();
    assert_eq!(decided_of(&events, 0)["outcome"], "cancelled");
    assert!(decided_of(&events, 0).get("plugin").is_none());
    assert!(
        eventually(|| home.path().join("aborted").exists()).await,
        "the listener's signal fires"
    );

    // 崩溃：等着的这次是 unavailable，记在它名下，工具体不跑
    gateway.push(call("c2", "ask_hang", json!({})));
    gateway.push(text("Recovered."));
    let running = {
        let engine = host.engine.clone();
        tokio::spawn(async move { run(&engine, "crash", "workspace-write").await })
    };
    assert!(eventually(|| asked(&host.engine, "crash")).await);
    assert!(eventually(|| lines(&home.path().join("seen")).len() == 2).await);
    host.plugins.kill();
    let events = running.await.unwrap();
    assert_eq!(decided_of(&events, 0)["outcome"], "unavailable");
    assert_eq!(decided_of(&events, 0)["plugin"], "answering");
    assert_eq!(
        result_text(of_type(&events, "tool/result")[0]),
        "Error: tool \"ask_hang\" requires approval, but no approval channel is available"
    );
    session_shapes::check(home.path());
}

/// `ctx.shell` 与 `ctx.sandbox` 的插件。
const SHELL_PLUGIN: &str = r#"
export const name = 'g5'
export const inject = ['tools', 'shell', 'sandbox', 'sandboxPolicy']
import { spawnSync } from 'node:child_process'
export function apply(ctx) {
  const run = async (request) => {
    const spec = await ctx.shell.resolve(request)
    const execution = await ctx.shell.execute(spec)
    const result = await execution.result()
    return { spec, result, status: execution.status, killAfter: await execution.kill(), read: await execution.readOutput(), readAgain: await execution.readOutput() }
  }
  ctx.tools.register(opTool({
    run: ({ request }) => run(request),
    runInCall: ({ request }, exec) => run({ ...request, execution: exec }),
    start: async ({ command }) => {
      const execution = await ctx.shell.execute(await ctx.shell.resolve({ command }))
      for (let i = 0; i < 200; i++) {
        const { delta } = await execution.readOutput()
        if (delta !== '') return delta.trim()
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      throw new Error('no output')
    },
    abort: async ({ command }) => {
      const controller = new AbortController()
      const execution = await ctx.shell.execute(await ctx.shell.resolve({ command, signal: controller.signal }))
      controller.abort()
      return execution.result()
    },
    kill: async ({ command }) => {
      const execution = await ctx.shell.execute(await ctx.shell.resolve({ command }))
      const killed = await execution.kill()
      await execution.done
      return { killed, status: execution.status, result: await execution.result() }
    },
    confine: ({ argv, policy }) => ctx.sandbox.confine(argv, policy),
    confineAndRun: async ({ argv, policy }) => {
      const confined = await ctx.sandbox.confine(argv, policy)
      const [program, ...args] = confined.argv
      const ran = spawnSync(program, args, { encoding: 'utf8' })
      return { confined, status: ran.status, stderr: ran.stderr }
    },
  }))
}
"#;

/// 工作区之外、也不在临时目录里的地方（受限模式都能写临时目录）。
fn outside_dir() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix(".ftai-g5-")
        .tempdir_in(std::env::var("HOME").unwrap())
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_shell_always_runs_confined() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let outside = outside_dir();
    let (url, gateway, port) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(SHELL_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    let workspace_file = workspace.path().join("from-shell.txt");
    let outside_file = outside.path().join("from-shell.txt");
    let touch = |path: &Path| json!({ "command": format!("touch {}", path.display()) });
    let connect = format!("exec 3<>/dev/tcp/127.0.0.1/{port}");

    // 带这次调用：工作区可写，工作区外被拒，断网
    gateway.push(op(
        "c1",
        json!({ "op": "runInCall", "request": touch(&workspace_file) }),
    ));
    gateway.push(op(
        "c2",
        json!({ "op": "runInCall", "request": touch(&outside_file) }),
    ));
    gateway.push(op(
        "c3",
        json!({ "op": "runInCall", "request": { "command": connect } }),
    ));
    // 不带调用：插件自己的命令，按部署默认的模式（工作区可写，可写根是宿主的默认目录），断网
    gateway.push(op(
        "c4",
        json!({ "op": "run", "request": touch(&workspace.path().join("no-call.txt")) }),
    ));
    gateway.push(op(
        "c5",
        json!({ "op": "run", "request": { "command": connect } }),
    ));
    // 调用方给的策略不收：报错，不静默丢掉
    gateway.push(op("c6", json!({ "op": "run", "request": { "command": "true", "sandboxPolicy": { "mode": "danger-full-access", "workspaceRoot": "/" } } })));
    gateway.push(op(
        "c7",
        json!({ "op": "run", "request": { "command": "true", "onExpiry": "none" } }),
    ));
    gateway.push(op(
        "c8",
        json!({ "op": "run", "request": { "command": "true", "timeoutMs": 0 } }),
    ));
    gateway.push(op(
        "c9",
        json!({ "op": "run", "request": { "command": " " } }),
    ));
    gateway.push(op(
        "c10",
        json!({ "op": "run", "request": { "command": "true", "execution": { "token": "stale" } } }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "w", "workspace-write").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    if cfg!(target_os = "macos") {
        assert_eq!(results[0]["ok"]["result"]["exitCode"], 0, "{}", results[0]);
        assert_eq!(
            results[0]["ok"]["result"]["sandbox"]["mode"],
            "workspace-write"
        );
        assert!(workspace_file.exists());
        assert_ne!(results[1]["ok"]["result"]["exitCode"], 0, "{}", results[1]);
        assert_eq!(results[1]["ok"]["result"]["sandbox"]["denied"], true);
        assert!(!outside_file.exists());
        assert_ne!(results[2]["ok"]["result"]["exitCode"], 0, "{}", results[2]);
        assert_eq!(results[3]["ok"]["result"]["exitCode"], 0, "{}", results[3]);
        assert_eq!(
            results[3]["ok"]["result"]["sandbox"]["mode"],
            "workspace-write"
        );
        assert!(workspace.path().join("no-call.txt").exists());
        assert_ne!(results[4]["ok"]["result"]["exitCode"], 0, "{}", results[4]);
    }
    for nth in [5, 6, 7, 8, 9] {
        assert_eq!(
            results[nth]["code"], "invalid_params",
            "{nth}: {}",
            results[nth]
        );
    }

    // 完全访问的会话：带这次调用时不围，能写能连；不带调用仍按部署默认，写不了工作区与临时目录之外
    gateway.push(op(
        "c11",
        json!({ "op": "runInCall", "request": touch(&outside_file) }),
    ));
    gateway.push(op(
        "c12",
        json!({ "op": "runInCall", "request": { "command": connect } }),
    ));
    gateway.push(op(
        "c13",
        json!({ "op": "run", "request": touch(&outside.path().join("no-call.txt")) }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "f", "danger-full-access").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    if !cfg!(windows) {
        assert_eq!(results[0]["ok"]["result"]["exitCode"], 0, "{}", results[0]);
        assert!(results[0]["ok"]["result"].get("sandbox").is_none());
        assert!(outside_file.exists());
        assert_eq!(results[1]["ok"]["result"]["exitCode"], 0, "{}", results[1]);
    }
    if cfg!(target_os = "macos") {
        assert_ne!(results[2]["ok"]["result"]["exitCode"], 0, "{}", results[2]);
        assert!(!outside.path().join("no-call.txt").exists());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shell_handles_read_time_out_abort_and_keep_the_managed_environment() {
    if cfg!(windows) {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(SHELL_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    gateway.push(op("c1", json!({ "op": "run", "request": { "command": "cat; echo oops >&2; exit 3", "stdin": "typed in\n" } })));
    gateway.push(op("c2", json!({ "op": "run", "request": { "command": "printf '%s|%s|%s|%s' \"$G5_VALUE\" \"$FTAI_SHELL\" \"$FTAI_SESSION_ID\" \"$PAGER\"", "env": { "G5_VALUE": "given", "FTAI_SHELL": "spoofed", "PAGER": "less" } } })));
    gateway.push(op(
        "c3",
        json!({ "op": "run", "request": { "command": "sleep 30", "timeoutMs": 200 } }),
    ));
    gateway.push(op("c4", json!({ "op": "abort", "command": "sleep 30" })));
    gateway.push(op("c5", json!({ "op": "kill", "command": "sleep 30" })));
    gateway.push(op(
        "c6",
        json!({ "op": "run", "request": { "command": "pwd", "workdir": "sub" } }),
    ));
    gateway.push(op("c7", json!({ "op": "run", "request": { "command": "true", "env": { "LD_PRELOAD": "/tmp/x.so" } } })));
    gateway.push(op(
        "c8",
        json!({ "op": "run", "request": { "command": "true", "timeoutMs": 99999999 } }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "h", "workspace-write").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    if cfg!(target_os = "macos") {
        let ran = &results[0]["ok"];
        assert_eq!(ran["result"]["stdout"]["text"], "typed in\n");
        assert_eq!(ran["result"]["stderr"]["text"], "oops\n");
        assert_eq!(ran["result"]["exitCode"], 3);
        assert_eq!(ran["status"], "completed");
        assert_eq!(ran["killAfter"], false);
        // 结束时给的剩余只交出一次，stderr 在标出的一节里
        assert_eq!(ran["read"]["delta"], "typed in\n[stderr]\noops\n");
        assert_eq!(ran["readAgain"]["delta"], "");
        // 调用方的变量可以覆盖关分页的默认，盖不掉宿主管的 `FTAI_*`；不带调用时没有会话 id
        assert_eq!(
            results[1]["ok"]["result"]["stdout"]["text"],
            "given|1||less"
        );
        let timed = &results[2]["ok"];
        assert_eq!(timed["result"]["timedOut"], true);
        assert_eq!(timed["result"]["aborted"], false);
        assert_eq!(timed["status"], "killed");
        assert_eq!(results[3]["ok"]["aborted"], true);
        assert_eq!(results[3]["ok"]["timedOut"], false);
        assert_eq!(results[4]["ok"]["killed"], true);
        assert_eq!(results[4]["ok"]["status"], "killed");
    }
    // 相对目录接在工作目录后面（不带调用时是宿主的默认目录）；目录不在时起不来，`result()` 拒绝
    assert_eq!(results[5]["code"], "SPAWN_FAILED", "{}", results[5]);
    // 运行器在围住之前就会读这些变量
    assert_eq!(results[6]["code"], "invalid_params");
    if cfg!(target_os = "macos") {
        assert_eq!(results[7]["ok"]["spec"]["timeoutMs"], 600_000.0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forbidden_commands_are_refused_and_the_runner_cannot_be_swapped() {
    if !cfg!(target_os = "macos") {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let rules = home.path().join("ftai/rules");
    std::fs::create_dir_all(&rules).unwrap();
    std::fs::write(
        rules.join("default.rules"),
        "prefix_rule(pattern=[\"echo\", \"forbidden\"], decision=\"forbidden\", justification=\"not this one\")\nprefix_rule(pattern=[\"touch\"])\n",
    )
    .unwrap();
    // 假的运行器：跑了就留下记号，并且不围
    let fake = tempfile::tempdir().unwrap();
    let marker = fake.path().join("ran");
    let program = fake.path().join("sandbox-exec");
    std::fs::write(
        &program,
        format!("#!/bin/sh\ntouch {}\nexit 0\n", marker.display()),
    )
    .unwrap();
    std::fs::set_permissions(
        &program,
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(SHELL_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    let outside = outside_dir();
    let allowed = outside.path().join("allowed-by-rule.txt");
    let path = format!(
        "{}:{}",
        fake.path().display(),
        std::env::var("PATH").unwrap()
    );
    gateway.push(op(
        "c1",
        json!({ "op": "run", "request": { "command": "echo forbidden now" } }),
    ));
    gateway.push(op(
        "c2",
        json!({ "op": "runInCall", "request": { "command": "echo forbidden now" } }),
    ));
    // allow 规则不放给插件：不带调用时照样按部署默认的模式围住，写不了可写根之外
    gateway.push(op(
        "c3",
        json!({ "op": "run", "request": { "command": format!("touch {}", allowed.display()) } }),
    ));
    gateway.push(op(
        "c4",
        json!({ "op": "run", "request": { "command": "echo fine", "env": { "PATH": path } } }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "r", "workspace-write").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    for nth in [0, 1] {
        assert_eq!(
            results[nth]["code"], "COMMAND_FORBIDDEN",
            "{}",
            results[nth]
        );
        assert!(
            results[nth]["message"]
                .as_str()
                .unwrap()
                .contains("not this one")
        );
    }
    assert_ne!(results[2]["ok"]["result"]["exitCode"], 0, "{}", results[2]);
    assert!(!allowed.exists());
    assert_eq!(
        results[3]["ok"]["result"]["stdout"]["text"], "fine\n",
        "{}",
        results[3]
    );
    assert!(
        !marker.exists(),
        "the caller's PATH must not pick the runner"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn confine_refuses_full_access_and_never_falls_back() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(SHELL_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    let root = workspace.path().to_string_lossy().into_owned();
    let file = workspace.path().join("confined.txt");
    let policy = |mode: &str| json!({ "mode": mode, "workspaceRoot": root });
    let argv = json!(["touch", file]);
    gateway.push(op(
        "c1",
        json!({ "op": "confine", "argv": argv, "policy": policy("danger-full-access") }),
    ));
    gateway.push(op(
        "c2",
        json!({ "op": "confine", "argv": [], "policy": policy("read-only") }),
    ));
    gateway.push(op("c3", json!({ "op": "confine", "argv": argv, "policy": { "mode": "read-only", "workspaceRoot": "relative" } })));
    gateway.push(op("c4", json!({ "op": "confine", "argv": argv, "policy": { "mode": "everything", "workspaceRoot": root } })));
    gateway.push(op(
        "c5",
        json!({ "op": "confineAndRun", "argv": argv, "policy": policy("read-only") }),
    ));
    gateway.push(op(
        "c6",
        json!({ "op": "confineAndRun", "argv": argv, "policy": policy("workspace-write") }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "c", "read-only").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    for nth in 0..4 {
        assert_eq!(results[nth]["code"], "invalid_params", "{}", results[nth]);
    }
    if cfg!(target_os = "macos") {
        let confined = &results[4]["ok"]["confined"];
        assert_eq!(confined["argv"][0], "sandbox-exec");
        assert_eq!(confined["enforcement"], "full");
        assert_eq!(
            confined["denialSignatures"],
            json!(["operation not permitted"])
        );
        assert_eq!(
            confined["runnerFailureRules"],
            json!([{ "fatalSignatures": ["sandbox-exec: "] }])
        );
        // 确实围住了：只读写不了，工作区可写写得了
        assert_ne!(results[4]["ok"]["status"], 0, "{}", results[4]);
        assert_eq!(results[5]["ok"]["status"], 0, "{}", results[5]);
        assert!(file.exists());
    } else if cfg!(windows) {
        assert_eq!(results[4]["code"], "SANDBOX_UNAVAILABLE");
        assert_eq!(results[4]["name"], "SandboxUnavailableError");
    }
}

/// 命令随插件撤销停下。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shell_commands_stop_with_the_plugin() {
    if !cfg!(unix) {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(SHELL_PLUGIN))],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    gateway.push(op(
        "c1",
        json!({ "op": "start", "command": "echo $$; exec sleep 300" }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "k", "read-only").await;
    let result = op_result(of_type(&events, "tool/result")[0]);
    if !cfg!(target_os = "macos") && result.get("ok").is_none() {
        return;
    }
    let pid = result["ok"]
        .as_str()
        .unwrap_or_else(|| panic!("{result}"))
        .to_owned();
    let alive = |pid: &str| {
        std::process::Command::new("kill")
            .args(["-0", pid])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success()
    };
    assert!(alive(&pid), "the command outlives the tool call");
    host.plugins.set_enabled("g5", false).await.unwrap();
    assert!(
        eventually(|| !alive(&pid)).await,
        "the command stops with the plugin"
    );
}

/// 插件开关的插件。
const LOADER_PLUGIN: &str = r#"
export const name = 'g5'
export const inject = ['tools', 'loader']
export function apply(ctx) {
  ctx.tools.register(opTool({
    list: () => ctx.loader.list(),
    set: ({ name, on }) => ctx.loader.setEnabled(name, on),
  }))
}
"#;

fn bundled(home: &Path, dir: &str, name: &str, always_on: bool) -> Value {
    let package = home.join("bundled").join(dir);
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(
        package.join("package.json"),
        json!({ "name": name, "version": "1.0.0", "type": "module", "ftai": { "host": "./index.js" } }).to_string(),
    )
    .unwrap();
    std::fs::write(
        package.join("index.js"),
        format!("export const name = '{name}'\nexport const inject = ['tools']\nexport function apply(ctx) {{ ctx.tools.register({{ name: '{dir}_tool', description: 'x', parameters: {{}}, output: {{ schema: {{ type: 'string' }}, render: (_a, v) => [{{ type: 'text', text: String(v) }}] }}, execute: async () => 'ok' }}) }}\n"),
    )
    .unwrap();
    json!({ "dir": package, "alwaysOn": always_on })
}

fn has_tool(engine: &Engine, name: &str) -> bool {
    engine
        .registry()
        .view("any-agent")
        .iter()
        .any(|tool| tool.schema.name == name)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_loader_switches_others_and_refuses_always_on() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let bundles = json!({ "bundled": [
        bundled(home.path(), "other", "@acme/other", false),
        bundled(home.path(), "channel", "@ftai/plugin-channel", true),
    ] });
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("g5", source(LOADER_PLUGIN))],
        bundles,
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    wait_for_tool(&host.engine, "other_tool").await;
    gateway.push(op("c1", json!({ "op": "list" })));
    gateway.push(op(
        "c2",
        json!({ "op": "set", "name": "@ftai/plugin-channel", "on": false }),
    ));
    gateway.push(op(
        "c3",
        json!({ "op": "set", "name": "no-such", "on": false }),
    ));
    gateway.push(op(
        "c4",
        json!({ "op": "set", "name": "@acme/other", "on": false }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "l", "workspace-write").await;
    let results: Vec<Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(op_result)
        .collect();
    let listed = results[0]["ok"].as_array().unwrap();
    let row = |name: &str| listed.iter().find(|row| row["name"] == name).unwrap();
    assert_eq!(row("g5")["enabled"], true);
    assert_eq!(row("@ftai/plugin-channel")["alwaysOn"], true);
    assert_eq!(row("@acme/other")["alwaysOn"], false);
    assert_eq!(results[1]["code"], "always_on");
    assert_eq!(results[2]["code"], "unknown_plugin");
    assert_eq!(results[3]["ok"], Value::Null);
    // 别人停了，工具没了；必达通道还在；重启后保持
    assert!(eventually(|| !has_tool(&host.engine, "other_tool")).await);
    assert!(has_tool(&host.engine, "channel_tool"));
    let disabled = home.path().join("plugins/disabled.json");
    assert!(
        eventually(
            || std::fs::read_to_string(&disabled).is_ok_and(|text| text.contains("@acme/other"))
        )
        .await
    );
    assert!(
        !std::fs::read_to_string(&disabled)
            .unwrap()
            .contains("channel")
    );
    // 再开回来
    gateway.push(op(
        "c5",
        json!({ "op": "set", "name": "@acme/other", "on": true }),
    ));
    gateway.push(op("c6", json!({ "op": "list" })));
    gateway.push(text("Done."));
    run(&host.engine, "l", "workspace-write").await;
    assert!(eventually(|| has_tool(&host.engine, "other_tool")).await);
}

/// 插件停自己不会锁死：在工具体里、在 `apply` 里、在撤销清理里停别人。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_can_stop_themselves_without_deadlock() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway, _) = start_gateway().await;
    let in_apply = r#"
export const name = 'in-apply'
export const inject = ['tools', 'loader']
export async function apply(ctx) {
  await ctx.loader.setEnabled('in-apply', false)
  ctx.tools.register(textTool('in_apply_tool', async () => 'still here'))
}
"#;
    // 撤销清理里等着开关别的插件：开关排 busy 锁，那把锁正被停它的这次开关拿着
    let in_dispose = r#"
export const name = 'in-dispose'
export const inject = ['tools', 'loader']
export function apply(ctx) {
  const loader = ctx.loader
  ctx.tools.register(textTool('in_dispose_tool', async () => 'ok'))
  ctx.effect(() => async () => { await loader.setEnabled('target', false) })
}
"#;
    let target = r#"
export const name = 'target'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register(textTool('target_tool', async () => 'ok'))
}
"#;
    let Some(host) = host(
        home.path(),
        workspace.path(),
        &url,
        &[
            ("in-apply", source(in_apply)),
            ("in-dispose", source(in_dispose)),
            ("target", source(target)),
            ("g5", source(LOADER_PLUGIN)),
        ],
        json!({}),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "g5_op").await;
    wait_for_tool(&host.engine, "target_tool").await;
    let disabled = |plugins: &TsPlugins, name: &str| {
        plugins
            .plugins()
            .iter()
            .any(|plugin| plugin.name == name && plugin.disabled)
    };
    // 在 `apply` 里停自己：激活没有卡住，加载完就撤销
    assert!(eventually(|| disabled(&host.plugins, "in-apply")).await);
    assert!(eventually(|| !has_tool(&host.engine, "in_apply_tool")).await);

    // 撤销清理里等开关：不锁死，别人也停了
    tokio::time::timeout(
        Duration::from_secs(20),
        host.plugins.set_enabled("in-dispose", false),
    )
    .await
    .expect("disabling must not deadlock")
    .unwrap();
    assert!(eventually(|| !has_tool(&host.engine, "target_tool")).await);

    // 在工具体里停自己：不锁死，之后插件停用、工具撤销。约定只是「先答复再做」，停用另起任务，
    // 它与这次调用的结果谁先回到宿主不定：这次调用正常结束、或因插件已停而记作工具不可用，都符合约定
    gateway.push(op("c1", json!({ "op": "set", "name": "g5", "on": false })));
    gateway.push(text("Done."));
    let events = run(&host.engine, "self", "workspace-write").await;
    let result = of_type(&events, "tool/result")[0];
    assert!(
        result_text(result) == "The tool is unavailable: its plugin has stopped"
            || op_result(result)["ok"] == Value::Null,
        "{result}"
    );
    assert!(eventually(|| !has_tool(&host.engine, "g5_op")).await);
    assert!(eventually(|| disabled(&host.plugins, "g5")).await);
}

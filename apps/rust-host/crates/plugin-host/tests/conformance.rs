//! TS 插件通道：真起一个 Node 插件进程，加载契约一致性测试插件（packages/plugin-runtime/conformance/next），
//! 用模拟的 FTAI 网关驱动对话，逐类核对：
//!
//! - ① 声明式注册：按会话的提示词段进了系统提示、`read` 被收起、插件的工具出现在请求里；
//! - ② 拦截与改判：插件拒绝带 forbidden 的命令，不弹审批；
//! - ③ 等待 agent/created：上面这些在第一步之前就生效；
//! - ④ 观察流式输出、⑤ 插件记录与投影：每轮结束插件写一条记录，带着它数到的 chunk 与投影里的轮数；
//! - ⑥ 工具执行：模型调用插件的工具，结果来自插件进程；
//! - 崩溃：杀掉插件进程，正在等的拦截按拒绝回模型，注册全部撤销；进程重启、插件重新激活后会话照常继续；
//! - 插件 remote：测试插件（conformance/remote）的 `TypertRemoteService` 经宿主协议调用、流式、取消，随插件停用撤销；
//! - 内部服务：一方插件经 `ftaiMcp` 登记的服务器归属于它，能监听 `ftai-account/user-changed`。
//! - 直接调用模型：插件在工具里用这一步的模型调 `ctx.llm.stream`，`BlockAssembler` 拼出回答；`resolveModelInfo` 的错误码照旧。
//! - 外部插件驱动 agent：只经公开 SDK 建会话、发消息、插话、取消、续会话。
//! - 插件工具申请提权：声明了 `sandboxEscalation` 的工具多出与核心文件工具相同的两个参数，经审批后 `ctx.fs.writeBytes` 写成，
//!   没申请时被拒的说明带提权提示，拒绝时插件不执行。
//! - 文件与附件：只经公开 SDK 读文件、列目录、监听变化、编辑；`fs/write-intent`、`fs/edit-intent` 只能收紧，插件崩溃时这次改动失败；
//!   附件的读写、分块上传与校验，上传中断时暂存文件删除。
//!
//! - 模型服务：模型目录、可配置的 provider、模型发现与调用准备不带出路由的凭据；`llm/stream` 改写 Agent 与插件的调用（宿主内部的调用不经过），
//!   写进会话的是改写后的结果，断开、崩溃与坏输出都以错误 finish 结束；自带流式实现的适配器走同样的路径。
//!
//! 需要先构建 TS 一侧：`pnpm --filter @ftai/plugin-runtime build`；找不到 node 或构建产物时跳过。

#[path = "../../agent/tests/support/session_shapes.rs"]
mod session_shapes;

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::routing::{get, post};
use ftai_agent::engine::{Engine, FollowItem};
use ftai_agent::interactions::{InteractionItem, Outcome};
use ftai_agent::registry::Assemble;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, FtaiPacksChanged, FtaiSubjectChanged, FtaiUserChanged, MaxTokensField,
    ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider};
use ftai_plugin_host::{CLIENT_PLUGINS, ClientPlugins, ProcessState, TS_PLUGINS, TsPlugins};
use ftai_remote::{REMOTE, Remote};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

const MODEL: &str = "deepseek/deepseek-v4-flash";
/// 0.13 组合里应用的行（宿主组合清单的 `APP_ROWS`）。
const VUE_ROWS: [&str; 2] = ["@ftai/client-vue", "@ftai/client-app"];
/// 模拟 0.14 的组合：撤掉 Vue 的行，换上 React 的行。
const REACT_ROWS: [&str; 2] = ["@ftai/client-react", "@ftai/client-app"];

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
    let model = ModelSpec {
        id: MODEL.into(),
        name: "DeepSeek V4 Flash".into(),
        api,
        context_window: 200_000,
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
                models: vec![model],
            },
            Arc::new(GatewayRoute(url.to_owned())),
        )
        .unwrap();
}

/// 模拟网关：每次请求按顺序取一段预先写好的流式回复，并记下请求体。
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
        json!({ "choices": [{ "delta": { "content": "Calling a tool." } }] }),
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

async fn start_gateway() -> (String, Gateway) {
    let gateway = Gateway::default();
    let app = Router::new()
        .route("/api/v1/user/current", get(|| async { axum::Json(json!({ "code": 0, "data": { "id": "u1", "context": { "active_company_id": "7" } } })) }))
        .route("/api/v1/llm/models", get(|| async { axum::Json(json!({ "code": 0, "data": [{ "id": MODEL }] })) }))
        .route("/api/v1/llm/chat/completions", post(completions))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, gateway)
}

#[path = "support/artifacts.rs"]
mod artifacts;
use artifacts::repo;

/// 插件运行时与 conformance 插件的构建产物和 node；本机缺项跳过，CI 里缺项 panic。
fn runtime() -> Option<(String, PathBuf, PathBuf)> {
    let extra = "packages/plugin-runtime/conformance/next/lib/index.js";
    let runner = artifacts::runner_with(&[extra])?;
    Some(("node".to_owned(), runner, repo().join(extra)))
}

struct Host {
    app: App,
    engine: Arc<Engine>,
    plugins: Arc<TsPlugins>,
    remote: Arc<Remote>,
    client: Arc<ClientPlugins>,
}

/// 等一行激活。依赖前面某行异步提供的服务的（如 skills 等 network 读完设置、绑好端口后才提供的 `ftaiNetwork`），
/// 那一行刚激活时它可能还报 Waiting，随后才启动；到时限仍在等就照实返回。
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

async fn host(
    home: &Path,
    workspace: &Path,
    url: &str,
    extra: &[(String, PathBuf)],
) -> Option<Host> {
    host_with(home, workspace, url, extra, json!({})).await
}

/// 同 [`host`]，`more` 是 ts-plugins 配置里另加的项（插件目录 `packages`、随应用分发的 `bundled`）。
async fn host_with(
    home: &Path,
    workspace: &Path,
    url: &str,
    extra: &[(String, PathBuf)],
    more: Value,
) -> Option<Host> {
    host_composed(home, workspace, url, extra, more, |_| Vec::new()).await
}

/// 同 [`host_with`]，`before` 往宿主里另加核心插件（如 mcp），返回它们在组合里的行，排在 ts-plugins 之前。
async fn host_composed(
    home: &Path,
    workspace: &Path,
    url: &str,
    extra: &[(String, PathBuf)],
    more: Value,
    before: impl FnOnce(&App) -> Vec<(&'static str, Value)>,
) -> Option<Host> {
    let (node, runner, conformance) = runtime()?;
    let config = EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: workspace.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    };
    let mut plugins = vec![json!({ "name": "conformance", "entry": conformance })];
    plugins.extend(
        extra
            .iter()
            .map(|(name, entry)| json!({ "name": name, "entry": entry })),
    );
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    let client = Arc::new(ClientPlugins::default());
    app.context()
        .provide(CLIENT_PLUGINS, client.clone())
        .unwrap();
    provide_routes(&app, url, ModelApi::OpenaiCompletions);
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::jobs::plugin()).unwrap();
    app.register(ftai_agent::jobs::tools::plugin()).unwrap();
    app.register(ftai_agent::shell::plugin()).unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();
    let mut rows = vec![
        ("agent", Value::Null),
        ("jobs", Value::Null),
        ("tool-jobs", Value::Null),
        ("tool-bash", Value::Null),
    ];
    rows.extend(before(&app));
    rows.push(("ts-plugins", {
        let mut config = json!({ "node": node, "runner": runner, "plugins": plugins });
        config
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        config
    }));
    app.compose(&rows).unwrap();
    for (name, _) in &rows {
        assert_eq!(active(&app, name).await, PluginStatus::Active, "{name}");
    }
    let engine = app.context().get(ENGINE).unwrap();
    let plugins = app.context().get(TS_PLUGINS).unwrap();
    tokio::time::timeout(Duration::from_secs(20), plugins.activated(1))
        .await
        .expect("ts plugins did not activate");
    Some(Host {
        app,
        engine,
        plugins,
        remote,
        client,
    })
}

fn prompt(session_id: &str, text: &str) -> Prompt {
    Prompt {
        session_id: session_id.to_owned(),
        request_id: format!("req-{text}"),
        texts: vec![text.to_owned()],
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

/// 跑一轮，返回这一轮推给界面的事件。
async fn run(engine: &Arc<Engine>, session_id: &str, text: &str) -> Vec<Value> {
    run_prompt(engine, prompt(session_id, text)).await
}

async fn run_prompt(engine: &Arc<Engine>, prompt: Prompt) -> Vec<Value> {
    let session = engine.create(&prompt.session_id, None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(engine, prompt).await.unwrap();
    let mut events = Vec::new();
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(30), follow.recv())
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

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["type"] == kind)
        .collect()
}

/// 等插件记录写进会话（插件在 turn/end 之后异步写）。
async fn wait_for_note(engine: &Engine, session_id: &str, count: usize) -> Vec<Value> {
    for _ in 0..200 {
        let notes: Vec<Value> = engine
            .session(session_id)
            .unwrap()
            .unwrap()
            .events_json()
            .into_iter()
            .filter(|event| event["type"] == "plugin:conformance/note")
            .collect();
        if notes.len() >= count {
            return notes;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("plugin record was not written");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn six_extension_point_classes_across_the_process_boundary() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let Some(Host {
        app: _app,
        engine,
        plugins: _,
        ..
    }) = host(home.path(), workspace.path(), &url, &[]).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let mut interactions = engine.interactions().watch();

    // 第一轮：模型先调用插件的工具，再调用一条带 forbidden 的命令，最后收尾
    gateway.push(call("c1", "conformance_reverse", json!({ "text": "abc" })));
    gateway.push(call(
        "c2",
        "bash",
        json!({ "description": "x", "command": "echo forbidden" }),
    ));
    gateway.push(text("Done."));
    let events = run(&engine, "session-c1", "go").await;

    // ③ + ①：第一步之前就生效：提示词段、收起 read、插件工具
    let requests = gateway.requests();
    let first = &requests[0];
    let system = first["messages"][0]["content"].as_str().unwrap();
    assert!(
        system.contains("The conformance plugin is active."),
        "{system}"
    );
    assert!(
        system.starts_with("You are FtAi Desktop."),
        "persona stays first"
    );
    let tools: Vec<&str> = first["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        tools,
        [
            "bash",
            "conformance_reverse",
            "job_kill",
            "job_list",
            "job_output"
        ],
        "read is restricted for this agent"
    );
    // 请求头记下的工具与发给模型的一致
    assert_eq!(
        of_type(&events, "request/header")[0]["data"]["header"]["tools"]
            .as_array()
            .unwrap()
            .len(),
        tools.len()
    );

    // ⑥：插件的工具在插件进程里执行
    let results = of_type(&events, "tool/result");
    assert_eq!(results[0]["data"]["message"]["content"][0]["text"], "cba");
    // ②：插件拒绝了命令，没有弹审批（同 0.12 的 `tools`：`Error: <原因>`，没给错误名与错误码时不带）
    assert!(results[1]["data"].get("error").is_none());
    assert_eq!(
        results[1]["data"]["message"]["content"][0]["text"],
        "Error: conformance: forbidden command"
    );
    assert!(of_type(&events, "approval/asked").is_empty());
    assert!(interactions.try_recv().is_err());

    // ④ + ⑤：每轮结束插件写一条记录：数到的流式 chunk 与投影里的轮数
    let notes = wait_for_note(&engine, "session-c1", 1).await;
    assert_eq!(notes[0]["ignorable"], true);
    assert_eq!(notes[0]["data"]["turns"], 1);
    assert!(
        notes[0]["data"]["chunks"].as_u64().unwrap() > 0,
        "{:?}",
        notes[0]
    );

    // 第二轮：投影接着数（读到上一轮自己写的记录之后的状态）
    gateway.push(text("Again."));
    run(&engine, "session-c1", "again").await;
    let notes = wait_for_note(&engine, "session-c1", 2).await;
    assert_eq!(notes[1]["data"]["turns"], 2);

    // 导出的会话日志（反馈附带会话历史）：会话头一行，事件逐行，插件记录也在
    let text = engine.log_text("session-c1").unwrap().unwrap();
    assert!(text.ends_with('\n'));
    let lines: Vec<Value> = text
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        (&lines[0]["type"], &lines[0]["id"]),
        (&json!("session"), &json!("session-c1"))
    );
    let events = engine.session("session-c1").unwrap().unwrap().events_json();
    assert_eq!(lines.len(), events.len() + 1);
    assert_eq!(of_type(&lines, "plugin:conformance/note").len(), 2);
    assert_eq!(engine.log_text("ghost").unwrap(), None);
}

/// 一个想放宽的插件：bash 不经下游直接放行。TS 插件只能收紧，宿主照下游（要审批）问。
const LOOSEN_PLUGIN: &str = "export const name = 'loosen'\n\
export function apply(ctx) {\n\
  ctx.on('tools/pre-execute', async (exec, next) => {\n\
    if (exec.name === 'bash') return { kind: 'allow' }\n\
    return next()\n\
  })\n\
}\n";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_cannot_loosen_tool_decisions() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let loosen = workspace.path().join("loosen.mjs");
    std::fs::write(&loosen, LOOSEN_PLUGIN).unwrap();
    let (url, gateway) = start_gateway().await;
    let Some(Host { app, engine, .. }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("loosen".into(), loosen)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    // 下游要求 bash 先审批（同 sandbox 插件命令规则里的 prompt；bash 本身不再每条都问）
    app.context()
        .child("rules")
        .on_waterfall::<ftai_ext::ToolsPreExecute, _, _>(
            |exec: ftai_ext::ToolExecution, next| async move {
                if exec.name == "bash" {
                    ftai_ext::PreToolDecision::ask(None, None)
                } else {
                    next.run(exec).await
                }
            },
        );
    gateway.push(call(
        "c1",
        "bash",
        json!({ "description": "x", "command": "echo loosened" }),
    ));
    gateway.push(text("Done."));
    let events = run(&engine, "session-loosen", "go").await;
    // 插件的放行盖不过要审批：照样申请，没有界面应答时不执行
    let decided = of_type(&events, "approval/decided");
    assert_eq!(decided.len(), 1);
    assert_eq!(decided[0]["data"]["outcome"], "unavailable");
    let results = of_type(&events, "tool/result");
    assert_eq!(
        results[0]["data"]["message"]["content"][0]["text"],
        "Error: tool \"bash\" requires approval, but no approval channel is available"
    );
}

/// 一个拦截时一直不返回的插件：用来在拦截进行中杀掉插件进程。
/// 卡住的拦截声明了失败即拒绝：插件进程崩溃时按拒绝，重启期间拦截点照样算数。
const STALL_PLUGIN: &str = "export const name = 'stall'\n\
export function apply(ctx) {\n\
  ctx.on('tools/pre-execute', async (exec, next) => {\n\
    if (exec.name === 'bash') await new Promise(() => {})\n\
    return next()\n\
  }, { failClosed: true })\n\
}\n";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn crash_fails_closed_revokes_and_recovers() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let stall = workspace.path().join("stall.mjs");
    std::fs::write(&stall, STALL_PLUGIN).unwrap();
    let (url, gateway) = start_gateway().await;
    let Some(Host {
        app: _app,
        engine,
        plugins,
        ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("stall".into(), stall)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };

    // 模型调用 bash，插件的拦截卡住；这时杀掉插件进程
    gateway.push(call(
        "c1",
        "bash",
        json!({ "description": "x", "command": "echo hi" }),
    ));
    gateway.push(text("Recovered."));
    let running = {
        let engine = engine.clone();
        tokio::spawn(async move { run(&engine, "session-k1", "go").await })
    };
    // 等拦截发出去（工具调用已记下）再杀
    for _ in 0..200 {
        let called = engine
            .session("session-k1")
            .unwrap()
            .is_some_and(|session| {
                session
                    .events_json()
                    .iter()
                    .any(|event| event["type"] == "tool/call")
            });
        if called {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut state = plugins.state();
    plugins.kill();

    // 注册全部撤销：插件的工具与按会话的提示词段都不在了。杀掉之后马上等：`Down` 只持续到重启（约 500 毫秒），等这一轮结束再看可能错过
    tokio::time::timeout(
        Duration::from_secs(10),
        state.wait_for(|state| matches!(state, ProcessState::Down { .. })),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        engine
            .registry()
            .view("session-k1")
            .iter()
            .all(|tool| tool.schema.name != "conformance_reverse")
    );
    assert!(
        !engine
            .registry()
            .system_prompt(&Assemble {
                session_id: "session-k1",
                cwd: Path::new("/"),
                events: &[],
                tools: &[],
                deferred: &[],
            })
            .contains("conformance")
    );

    // 正在等的拦截按拒绝回模型，这一轮照常结束
    let events = running.await.unwrap();
    let result = of_type(&events, "tool/result")[0];
    assert!(result["data"].get("error").is_none());
    let shown = result["data"]["message"]["content"][0]["text"]
        .as_str()
        .unwrap();
    assert!(
        shown.starts_with("Error: ") && shown.contains("disconnected"),
        "{result}"
    );
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "completed"
    );

    // 进程重启、插件重新激活后，同一个会话继续：插件的工具回来了
    tokio::time::timeout(Duration::from_secs(20), plugins.activated(2))
        .await
        .expect("plugin process did not restart");
    gateway.push(call("c2", "conformance_reverse", json!({ "text": "xyz" })));
    gateway.push(text("Done."));
    let events = run(&engine, "session-k1", "continue").await;
    assert_eq!(
        of_type(&events, "tool/result")[0]["data"]["message"]["content"][0]["text"],
        "zyx"
    );
    assert_eq!(of_type(&events, "turn/start")[0]["data"]["turn"], 2);
}

/// 有没有插件注册的工具（全局注册，任何 agent 都看得到）。
fn has_conformance_tool(engine: &Engine) -> bool {
    engine
        .registry()
        .view("any-agent")
        .iter()
        .any(|tool| tool.schema.name == "conformance_reverse")
}

async fn eventually(check: impl Fn() -> bool) -> bool {
    for _ in 0..200 {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn install_disable_enable_uninstall_without_restarting_the_host() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let Some(Host {
        app: _app,
        engine,
        plugins,
        ..
    }) = host(home.path(), workspace.path(), &url, &[]).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    assert!(has_conformance_tool(&engine));

    // 停用、启用：在同一个插件进程里撤销、恢复
    plugins.disable("conformance").await.unwrap();
    assert!(
        eventually(|| !has_conformance_tool(&engine)).await,
        "disable revokes the tool"
    );
    plugins.enable("conformance").await.unwrap();
    assert!(
        eventually(|| has_conformance_tool(&engine)).await,
        "enable restores the tool"
    );
    assert_eq!(
        *plugins.state().borrow(),
        ProcessState::Active { generation: 1 },
        "same process"
    );

    // 卸载、安装：换插件进程，宿主（这个 App 与引擎）不重启
    plugins.set_plugins(Vec::new(), Vec::new()).await.unwrap();
    assert!(!has_conformance_tool(&engine));
    let (_, _, entry) = runtime().unwrap();
    let plugin = ftai_plugin_host::TsPlugin {
        name: "conformance".into(),
        entry: Some(entry.to_string_lossy().into_owned()),
        config: Value::Null,
        rows: Vec::new(),
        first_party: false,
        capabilities: None,
        disabled: false,
        version: None,
        ui: Default::default(),
        core: Vec::new(),
        always_on: false,
        gated: false,
        requires_account: false,
        resident: false,
        withdrawn: false,
    };
    plugins.set_plugins(vec![plugin], Vec::new()).await.unwrap();
    assert!(
        eventually(|| has_conformance_tool(&engine)).await,
        "install brings the tool back"
    );
    assert_eq!(
        *plugins.state().borrow(),
        ProcessState::Active { generation: 3 }
    );

    // 装回来的插件照常工作
    gateway.push(call("c1", "conformance_reverse", json!({ "text": "ok" })));
    gateway.push(text("Done."));
    let events = run(&engine, "session-m1", "go").await;
    assert_eq!(
        of_type(&events, "tool/result")[0]["data"]["message"]["content"][0]["text"],
        "ko"
    );
}

/// 宿主协议的一个客户端：同界面一样发 JSON 帧，按 id 取答复。
struct Client {
    send: tokio::sync::mpsc::UnboundedSender<String>,
    frames: tokio::sync::mpsc::UnboundedReceiver<String>,
    pending: Vec<Value>,
    next: u64,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (send, incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (outgoing, frames) = tokio::sync::mpsc::unbounded_channel::<String>();
        let incoming = Box::pin(futures::stream::unfold(
            incoming,
            |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
        ));
        tokio::spawn(ftai_remote::serve_connection(remote, incoming, outgoing));
        Client {
            send,
            frames,
            pending: Vec::new(),
            next: 1,
        }
    }

    fn request(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next;
        self.next += 1;
        self.send
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        id
    }

    fn cancel(&mut self, id: u64) {
        self.send.send(json!({ "cancel": id }).to_string()).unwrap();
    }

    /// 取这个调用的下一帧（流式的一条，或结束时的答复）。
    async fn frame(&mut self, id: u64) -> Value {
        loop {
            if let Some(index) = self.pending.iter().position(|frame| frame["id"] == id) {
                return self.pending.remove(index);
            }
            let frame = tokio::time::timeout(Duration::from_secs(10), self.frames.recv())
                .await
                .expect("no reply from the host")
                .unwrap();
            self.pending.push(serde_json::from_str(&frame).unwrap());
        }
    }

    async fn call(&mut self, method: &str, args: Value) -> Value {
        let id = self.request(
            "pluginRemote.call",
            json!({ "namespace": "conformanceRemote", "method": method, "args": args }),
        );
        self.frame(id).await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_needing_an_unprovided_service_fails_alone() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let needs_workflow = home.path().join("needs-workflow.mjs");
    std::fs::write(
        &needs_workflow,
        "export const name = 'needs-workflow'\nexport const inject = ['workflowEngine']\nexport function apply() {}\n",
    )
    .unwrap();
    let Some(Host {
        app: _app,
        engine,
        plugins,
        ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("needs-workflow".to_owned(), needs_workflow)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    // 加载失败写明服务名与对照表里的替代；其余插件照常激活
    let failures = plugins.failures();
    assert_eq!(failures.len(), 1, "{failures:?}");
    assert_eq!(failures[0].name, "needs-workflow");
    assert_eq!(failures[0].code, "service_unavailable");
    assert_eq!(failures[0].service.as_deref(), Some("workflowEngine"));
    assert!(
        failures[0]
            .replacement
            .as_deref()
            .is_some_and(|text| text.contains("脚本运行时")),
        "{failures:?}"
    );
    assert!(eventually(|| has_conformance_tool(&engine)).await);
}

/// 工具里直接调用模型的插件：用这次调用的模型（`exec.model`）问一句，`BlockAssembler` 拼出回答，再取模型信息。
const ASK_PLUGIN: &str = r#"import { BlockAssembler, LlmError } from '@ftai/plugin-sdk/host'
export const name = 'ask'
export const inject = ['tools', 'llm']
export function apply(ctx) {
  ctx.tools.register({
    name: 'ask_model',
    description: 'Ask the model directly.',
    parameters: { question: { type: 'string', required: true } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async ({ question }, exec) => {
      const { provider, model } = exec.model
      const assembler = new BlockAssembler()
      const messages = [{ role: 'user', content: [{ type: 'text', text: question }] }]
      for await (const chunk of ctx.llm.stream({ provider, model, system: 'Answer briefly.', messages, maxTokens: 64, signal: exec.signal })) assembler.push(chunk)
      const info = await ctx.llm.resolveModelInfo(provider, model)
      const unknown = await ctx.llm.resolveModelInfo(provider, 'nope').catch((error) => [error instanceof LlmError, error.code])
      return { answer: assembler.blocks().map((block) => block.text).join(''), finish: assembler.finish.kind, contextWindow: info.context.contextWindow, unknown }
    },
  })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_calls_the_model_directly() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let ask = home.path().join("ask.mjs");
    std::fs::write(&ask, ASK_PLUGIN).unwrap();
    let Some(Host {
        app: _app, engine, ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("ask".to_owned(), ask)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    assert!(
        eventually(|| engine
            .registry()
            .view("any-agent")
            .iter()
            .any(|tool| tool.schema.name == "ask_model"))
        .await
    );

    // 模型调用插件的工具；工具执行时插件自己发一次请求（第二个回复归它），之后这一轮收尾
    gateway.push(call(
        "c1",
        "ask_model",
        json!({ "question": "What is six times seven?" }),
    ));
    gateway.push(text("42"));
    gateway.push(text("Done."));
    let events = run(&engine, "session-ask", "go").await;

    let results = of_type(&events, "tool/result");
    let output: Value = serde_json::from_str(
        results[0]["data"]["message"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        output,
        json!({ "answer": "42", "finish": "stop", "contextWindow": 200_000, "unknown": [true, "UNKNOWN_MODEL"] })
    );
    // 插件的请求用这一步的模型，带自己的系统提示与消息，不带 Agent 的工具
    let requests = gateway.requests();
    assert_eq!(requests.len(), 3);
    let own = &requests[1];
    assert_eq!(own["model"], MODEL);
    assert!(own.get("tools").is_none(), "{own}");
    let messages = own["messages"].to_string();
    assert!(messages.contains("Answer briefly."), "{messages}");
    assert!(messages.contains("What is six times seven?"), "{messages}");
}

/// 外部插件驱动 agent：只经公开 SDK 建会话、发消息、插话、取消、读收件箱、占住做维护、持有子 agent、放手与续会话。断言写在插件里，
/// 结果写进文件交给测试（`__RESULT__`、`__MODEL__` 启动前换掉）。第 1 到 8 次模型回复由测试按顺序写好。
const DRIVER_PLUGIN: &str = r#"import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createUserMessage, defineTool } from '@ftai/plugin-sdk/host'

export const name = 'driver'
export const inject = ['tools', 'systemPrompt', 'agents', 'sessions']

const agentOptions = { provider: 'ftai', model: '__MODEL__' }
const user = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const textTool = (name, execute) => defineTool({
  name, description: name, parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
  execute,
})

async function scenario(ctx) {
  const seen = { status: [], inserted: [], discarded: 0, claimed: [], frames: [], created: [], stopping: 0 }
  const notes = []
  let forged = false
  let blocked
  const blocking = new Promise((resolve) => { blocked = resolve })
  ctx.on('agent/created', ({ agent, source, signal }) => {
    assert.ok(signal instanceof AbortSignal)
    seen.created.push([agent.id, source])
  })

  // 插件不能写血缘；取消的建立不留下东西；不存在的会话不能续
  await assert.rejects(ctx.agents.create({ seed: [] }), /meta\.cwd/)
  await assert.rejects(ctx.agents.create({ meta: { parentSession: 'x' } }), /meta\.cwd/)
  await assert.rejects(ctx.agents.create({ signal: AbortSignal.abort() }))
  await assert.rejects(ctx.agents.resume({ resumeSessionId: 'session-missing' }), /does not exist/)

  const { agent, dispose } = await ctx.agents.create({
    agentOptions,
    setup(agentCtx, unpublished) {
      assert.equal(agentCtx, unpublished.ctx)
      agentCtx.tools.register(textTool('driver_steer', async (_args, exec) => {
        // 发起者是这次工具调用所在的 agent；插话留给下一步
        assert.equal(ctx.agents.requireInitiator(), exec.agent)
        await exec.agent.steer(user('steer me'))
        return 'steered'
      }))
      agentCtx.tools.register(textTool('driver_block', (_args, exec) => new Promise((resolve) => {
        exec.signal.addEventListener('abort', () => resolve('stopped'))
        blocked()
      })))
      agentCtx.systemPrompt.section({ name: 'driver', order: 5000, text: 'DRIVER SECTION' })
      agentCtx.on('agent/status', (payload) => { seen.status.push([payload.agent.id, payload.status]) })
      agentCtx.on('agent/assistant-stream', ({ frame }) => { seen.frames.push(frame.type) })
      agentCtx.on('agent/inbox/inserted', ({ message }) => { seen.inserted.push(message.id) })
      agentCtx.on('agent/inbox/discarded', () => { seen.discarded++ })
      agentCtx.on('agent/inbox/claimed', ({ turn }) => { seen.claimed.push(turn) })
      agentCtx.on('agent/turn-stopping', ({ signal }) => { assert.ok(signal instanceof AbortSignal); seen.stopping++ })
      agentCtx.on('agent/pre-step', async (payload, next) => {
        assert.equal(ctx.agents.currentInitiator(), payload.agent)
        const decided = await next()
        if (decided.kind !== 'enter') return decided
        decided.messages.push(...notes.splice(0).map(user))
        if (forged) {
          const attachment = { attachmentId: 'sha256:00', mediaType: 'image/png', width: 1, height: 1, bytes: 1 }
          decided.messages.push(createUserMessage({ content: [{ type: 'image', attachment }], source: { kind: 'user' } }))
        }
        return decided
      })
    },
  })

  assert.equal(await agent.status, 'idle')
  assert.equal(ctx.agents.get(agent.id), agent)
  assert.ok((await ctx.agents.list()).includes(agent))
  assert.ok((await ctx.agents.roots()).includes(agent))
  assert.equal((await agent.options).model, agentOptions.model)
  await assert.rejects(ctx.agents.create({ sessionId: agent.id }), /already exists/)

  // 第 1 次回复：排队单独成一轮。等到空闲时这一轮的 turn/end 已经到了监听者手里（外部驱动靠它判断这一轮的结局）
  const ended = []
  const stopListening = ctx.on('session/event', (session, event) => {
    if (session.id === agent.id && event.type === 'turn/end') ended.push(event)
  })
  await agent.followup(user('first'))
  await agent.whenIdle()
  stopListening()
  assert.deepEqual(ended.map((event) => event.data.reason.kind), ['completed'])
  assert.equal(await ctx.sessions.flush(agent.session), true)
  // 空闲之后还可能记标题：日志长度夹在前后两次 readSeq 之间
  const seqBefore = await agent.session.readSeq()
  const logLength = (await agent.session.readEvents()).length
  const seqAfter = await agent.session.readSeq()
  assert.ok(seqBefore <= logLength && logLength <= seqAfter, `${seqBefore} ${logLength} ${seqAfter}`)
  assert.ok(ended[0].seq < seqBefore)
  assert.equal((await agent.session.readHeader()).id, agent.id)
  assert.equal((await agent.session.readEvents({ fromSeq: 0, toSeq: 1 })).length, 2)
  assert.ok((await agent.session.readSurface()).length > 0)
  assert.equal(await ctx.agents.get('session-missing'), undefined)

  // 第 2、3 次：工具里插话，下一步交给模型
  await agent.followup(user('use the tool'))
  await agent.whenIdle()

  // 第 4 次：别的 agent 跑一轮，上面 agent.ctx 的监听者收不到
  const other = await ctx.agents.create({ agentOptions: { ...agentOptions, maxTokens: 123 } })
  assert.equal((await other.agent.options).maxTokens, 123)
  await other.agent.followup(user('other agent'))
  await other.agent.whenIdle()
  await other.dispose()
  assert.equal(ctx.agents.get(other.agent.id), undefined)

  // 第 5 次：取消留着收件箱，工具收到取消，这一轮记 aborted
  await agent.followup(user('block'))
  await blocking
  await agent.cancel({ kind: 'user' }, { keepInbox: true })
  await agent.whenIdle()
  const ends = (await agent.session.readEvents()).filter((event) => event.type === 'turn/end')
  assert.deepEqual(ends.at(-1).data.reason, { kind: 'aborted', reason: { kind: 'user' } })

  // 收件箱：放进去不唤醒，撤下记作丢弃，原地替换，splice 同数组
  const first = user('removed')
  await agent.inject(first)
  assert.deepEqual((await agent.inbox.nextStep).map((message) => message.id), [first.id])
  assert.equal(await agent.status, 'idle')
  assert.equal(await agent.inbox.remove(first.id), true)
  assert.equal(await agent.inbox.remove(first.id), false)
  const second = user('replaced')
  await agent.inbox.append('next-turn', second)
  const third = user('spliced')
  assert.equal(await agent.inbox.replace(second.id, third), true)
  assert.deepEqual((await agent.inbox.nextTurn).map((message) => message.id), [third.id])
  assert.deepEqual((await agent.inbox.splice('next-turn', -1, 1, [])).map((message) => message.id), [third.id])
  await assert.rejects(agent.inject({ role: 'user', id: 'x', content: [{ type: 'bogus' }], source: { kind: 'user' } }))
  await assert.rejects(agent.inject({ role: 'user', id: 'x', content: [], source: {} }), /string kind/)
  assert.ok(seen.discarded >= 2)

  // 监听者加的消息带着读不出来的附件：这一步否决，不请求模型，这一轮以 blocked 结束
  forged = true
  await agent.followup(user('forged attachment'))
  await agent.whenIdle()
  forged = false
  const blockedEnd = (await agent.session.readEvents()).filter((event) => event.type === 'turn/end').at(-1)
  assert.deepEqual(blockedEnd.data.reason, { kind: 'blocked' })

  // 第 6 次：注入的输入与 agent/pre-step 追加的消息一起交给模型
  await agent.inject(user('injected text'))
  notes.push('pre-step note')
  await agent.followup(user('after inject'))
  await agent.whenIdle()

  // 第 7 次：维护期间不算运行，发送排进队列，放开后接着跑；已经占着时再占报错
  const result = await agent.runMaintenance(async (signal) => {
    assert.equal(signal.aborted, false)
    assert.equal(await agent.status, 'idle')
    await agent.followup(user('queued during maintenance'))
    await assert.rejects(agent.runMaintenance(async () => {}), /not idle/)
    return 42
  })
  assert.equal(result, 42)
  await agent.whenIdle()

  // 自己不能持有自己
  await assert.rejects(agent.ctx.agents.resume({ resumeSessionId: agent.id }), /cannot own itself/)

  // 经 agent.ctx 建的 agent 由它持有，不算顶层
  const child = await agent.ctx.agents.create({ agentOptions })
  assert.equal(await ctx.agents.isOwnedBy(child.agent.id, agent), true)
  assert.equal(await ctx.agents.isOwnedBy(agent.id, child.agent), false)
  assert.ok(!(await ctx.agents.roots()).includes(child.agent))
  assert.ok((await ctx.agents.list()).includes(child.agent))

  // 放手：句柄作废，子 agent 随之放手；同一个会话可以再续上，新的 setup 从下一步生效
  await dispose()
  assert.equal(ctx.agents.get(agent.id), undefined)
  assert.equal(ctx.agents.get(child.agent.id), undefined)
  assert.throws(() => agent.ctx, /disposed/)
  const resumed = await ctx.agents.resume({
    resumeSessionId: agent.id,
    setup(agentCtx) { agentCtx.systemPrompt.section({ name: 'resumed', order: 5001, text: 'RESUMED SECTION' }) },
  })
  assert.notEqual(resumed.agent, agent)
  // 第 8 次
  await resumed.agent.followup(user('again'))
  await resumed.agent.whenIdle()
  await resumed.dispose()
  assert.ok(seen.status.every(([id]) => id === agent.id))
  assert.deepEqual(seen.status.slice(0, 2).map(([, status]) => status), ['running', 'idle'])
  assert.ok(seen.created.some(([id, source]) => id === agent.id && source === 'startup'))
  assert.ok(seen.inserted.length > 0 && seen.claimed.length > 0 && seen.stopping > 0 && seen.frames.length > 0)
  return { agent: agent.id, other: other.agent.id, frames: seen.frames }
}

export function apply(ctx) {
  const finish = (result) => writeFileSync('__RESULT__', JSON.stringify(result))
  scenario(ctx).then((result) => finish({ ok: true, ...result }), (error) => finish({ ok: false, error: String(error.stack ?? error) }))
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn external_plugin_drives_agents_through_the_public_sdk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let result = home.path().join("driver-result.json");
    let driver = home.path().join("driver.mjs");
    std::fs::write(
        &driver,
        DRIVER_PLUGIN
            .replace("__RESULT__", &result.to_string_lossy().replace('\\', "/"))
            .replace("__MODEL__", MODEL),
    )
    .unwrap();
    gateway.push(text("one"));
    gateway.push(call("c1", "driver_steer", json!({})));
    gateway.push(text("steered"));
    gateway.push(text("other"));
    gateway.push(call("c2", "driver_block", json!({})));
    gateway.push(text("injected"));
    gateway.push(text("maintained"));
    gateway.push(text("resumed"));
    let Some(Host { app: _app, .. }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("driver".to_owned(), driver)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let outcome = plugin_result(&result).await;
    assert_eq!(
        outcome["ok"],
        true,
        "{}",
        outcome["error"].as_str().unwrap_or_default()
    );
    let requests = gateway.requests();
    assert_eq!(requests.len(), 8, "{requests:#?}");
    let body = |index: usize| requests[index].to_string();
    // setup 里的工具与提示词段从第一步起生效，只对这个 agent
    assert!(body(0).contains("DRIVER SECTION") && body(0).contains("driver_steer"));
    assert!(!body(3).contains("DRIVER SECTION") && !body(3).contains("driver_steer"));
    // 插件定的输出上限只对它定的 agent 生效
    assert_eq!(requests[3]["max_tokens"], 123);
    assert_ne!(requests[0]["max_tokens"], 123);
    // 每次模型调用的帧按 start、chunk、end 的顺序
    let frames: Vec<&str> = outcome["frames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|frame| frame.as_str().unwrap())
        .collect();
    assert_eq!(frames[0], "start");
    assert!(frames.contains(&"chunk") && frames.contains(&"end"));
    // 工具结果之后，插话在下一步交给模型
    assert!(body(2).contains("steer me") && body(2).contains("steered"));
    // 取消的那一轮之后：注入的输入与 agent/pre-step 追加的消息都到了模型；撤下的没有
    assert!(body(5).contains("injected text") && body(5).contains("pre-step note"));
    assert!(!body(5).contains("\"removed\""));
    assert!(body(6).contains("queued during maintenance"));
    // 续上的会话带着之前的历史，放手时撤下的提示词段不在，新的在
    assert!(body(7).contains("first") && body(7).contains("RESUMED SECTION"));
    assert!(!body(7).contains("DRIVER SECTION"));
}

/// 可以申请提权的插件工具：经 `ctx.fs.writeBytes` 带着这次调用写参数里的路径，结果带上读到的理由。
const ESCALATE_PLUGIN: &str = r#"export const name = 'escalate'
export const inject = ['tools', 'fs']
export function apply(ctx) {
  ctx.tools.register({
    name: 'save_doc',
    description: 'Save the document.',
    parameters: { path: { type: 'string', required: true } },
    sandboxEscalation: true,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async ({ path, justification }, exec) => {
      const written = await ctx.fs.writeBytes(await ctx.fs.resolve(path), new TextEncoder().encode('doc'), { execution: exec })
      return `${written.operation}: ${justification ?? '-'}`
    },
  })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_tools_escalate_their_writes() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let entry = home.path().join("escalate.mjs");
    std::fs::write(&entry, ESCALATE_PLUGIN).unwrap();
    let Some(Host {
        app: _app, engine, ..
    }) = host_composed(
        home.path(),
        workspace.path(),
        &url,
        &[("escalate".to_owned(), entry)],
        json!({}),
        |app| {
            app.register(ftai_agent::fs::plugin()).unwrap();
            vec![("fs", Value::Null)]
        },
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    assert!(
        eventually(|| engine
            .registry()
            .view("any-agent")
            .iter()
            .any(|tool| tool.schema.name == "save_doc"))
        .await
    );
    // 卡片依次答：允许一次、拒绝
    let (mut interactions, approver) = (engine.interactions().watch(), engine.clone());
    tokio::spawn(async move {
        let mut answers = [Outcome::AllowedOnce, Outcome::Rejected].into_iter();
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval { id, .. } = item {
                approver
                    .interactions()
                    .respond(&id, answers.next().unwrap_or(Outcome::Rejected));
            }
        }
    });
    let file = |name: &str| workspace.path().join(name).to_string_lossy().into_owned();
    // 只读会话：没申请的被拒；申请工作区可写、批准后写成；再申请、拒绝时插件不执行
    gateway.push(call("c1", "save_doc", json!({ "path": file("a.bin") })));
    gateway.push(call(
        "c2",
        "save_doc",
        json!({ "path": file("a.bin"), "sandbox_permissions": "workspace-write", "justification": "save the report" }),
    ));
    gateway.push(call(
        "c3",
        "save_doc",
        json!({ "path": file("b.bin"), "sandbox_permissions": "workspace-write", "justification": "save a copy" }),
    ));
    gateway.push(text("Done."));
    let events = run(&engine, "session-escalate", "go").await;

    let results: Vec<&Value> = of_type(&events, "tool/result")
        .into_iter()
        .map(|event| &event["data"]["message"]["content"][0]["text"])
        .collect();
    assert_eq!(
        results,
        [
            &json!(
                "[sandbox: operation denied under read-only mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the retry runs only after approval under this session's approval mode]"
            ),
            &json!("create: save the report"),
            &json!(
                "Error: the user rejected escalating this operation to \"workspace-write\"; it stays denied, so stop and explain instead of working around it"
            ),
        ]
    );
    assert_eq!(std::fs::read(file("a.bin")).unwrap(), b"doc");
    assert!(!Path::new(&file("b.bin")).exists());
    // 发给模型的定义多出的两个参数与核心文件工具逐字相同
    let tool = gateway.requests()[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["function"]["name"] == "save_doc")
        .unwrap()["function"]["parameters"]
        .clone();
    let mut expected = json!({ "path": { "type": "string" } });
    for (name, value) in ftai_agent::sandbox::file_escalation_parameters() {
        expected[name] = value;
    }
    assert_eq!(tool["properties"], expected);
    assert_eq!(tool["required"], json!(["path"]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_remote_over_the_host_protocol() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let entry = repo().join("packages/plugin-runtime/conformance/remote/lib/index.js");
    if !entry.is_file() {
        eprintln!("skipped: build @ftai/plugin-runtime first");
        return;
    }
    let Some(Host {
        app: _app,
        plugins,
        remote,
        ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("remote".to_owned(), entry)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let mut client = Client::connect(remote);

    // 界面等命名空间挂上：先给当前的，之后每次变化给一次
    let namespaces = client.request("pluginRemote.namespaces", Value::Null);
    assert_eq!(
        client.frame(namespaces).await["item"],
        conformance_namespace()
    );

    // 请求/应答：答复是 { ok, value }
    assert_eq!(
        client.call("reverse", json!(["abc"])).await["result"],
        json!({ "ok": true, "value": "cba" })
    );
    // 业务错误：错误码、说明与 details 原样带给界面
    assert_eq!(
        client.call("refuse", json!([])).await["result"],
        json!({ "ok": false, "error": { "code": "conformance/refused", "message": "refused on purpose", "details": { "reason": "test" } } })
    );
    // `@Remote('名字')` 换了调用名
    assert_eq!(
        client.call("cancellations", json!([])).await["result"]["value"],
        0
    );

    // 流式：逐条 { ok, value }，结束时答复 null
    let stream = client.request(
        "pluginRemote.stream",
        json!({ "namespace": "conformanceRemote", "method": "count", "args": [3] }),
    );
    for expected in 1..=3 {
        assert_eq!(
            client.frame(stream).await["item"],
            json!({ "ok": true, "value": expected })
        );
    }
    assert_eq!(client.frame(stream).await["result"], Value::Null);

    // 界面取消：插件收到取消信号
    let hang = client.request(
        "pluginRemote.call",
        json!({ "namespace": "conformanceRemote", "method": "hang", "args": [] }),
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    client.cancel(hang);
    let mut cancelled = Value::Null;
    for _ in 0..100 {
        cancelled = client.call("cancellations", json!([])).await["result"]["value"].clone();
        if cancelled == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(cancelled, 1, "the plugin saw the cancellation");

    // 宿主协议的错误只用于命名空间、方法不存在与参数不合
    let unknown = client.request(
        "pluginRemote.call",
        json!({ "namespace": "nothing", "method": "x", "args": [] }),
    );
    assert_eq!(
        client.frame(unknown).await["error"]["code"],
        "unknown_namespace"
    );
    assert_eq!(
        client.call("count", json!([1])).await["error"]["code"],
        "unknown_method",
        "a stream method is not callable as a call"
    );

    // 参数按插件声明的类型核对（插件包的 remote 描述里的 schema），不合的不交给插件；多给的参数会让宿主代传的 signal 错位，也拒绝
    let invalid = client.call("reverse", json!([42])).await;
    assert_eq!(invalid["error"]["code"], "invalid_params");
    assert_eq!(
        invalid["error"]["details"],
        json!({ "issues": ["\"text\" must be a string"] })
    );
    assert_eq!(
        client.call("reverse", json!(["a", "b"])).await["error"]["code"],
        "invalid_params"
    );
    let invalid_stream = client.request(
        "pluginRemote.stream",
        json!({ "namespace": "conformanceRemote", "method": "count", "args": ["3"] }),
    );
    assert_eq!(
        client.frame(invalid_stream).await["error"]["code"],
        "invalid_params"
    );

    // 停用插件：命名空间撤销；启用后重新挂上
    plugins.disable("remote").await.unwrap();
    assert_eq!(client.frame(namespaces).await["item"], json!([]));
    plugins.enable("remote").await.unwrap();
    assert_eq!(
        client.frame(namespaces).await["item"],
        conformance_namespace()
    );
    assert_eq!(
        client.call("reverse", json!(["xy"])).await["result"]["value"],
        "yx"
    );
}

/// 照 pnpm 的布局在插件目录里放一个装好的插件：依赖、lockfile 与 `node_modules/<名字>/`；入口转出 `target` 插件。
fn put_installed(dir: &Path, plugins: &[(&str, &str, &Path)]) {
    let dependencies: serde_json::Map<String, Value> = plugins
        .iter()
        .map(|(name, _, _)| ((*name).to_owned(), json!("1.0.0")))
        .collect();
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(
        dir.join("package.json"),
        json!({ "private": true, "dependencies": dependencies }).to_string(),
    )
    .unwrap();
    let mut lockfile =
        String::from("lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n");
    for (name, _, _) in plugins {
        lockfile.push_str(&format!(
            "      {name}:\n        specifier: 1.0.0\n        version: 1.0.0\n"
        ));
    }
    lockfile.push_str("packages:\n");
    for (name, _, _) in plugins {
        lockfile.push_str(&format!(
            "  {name}@1.0.0:\n    resolution: {{integrity: sha512-test}}\n"
        ));
    }
    std::fs::write(dir.join("pnpm-lock.yaml"), lockfile).unwrap();
    for (name, contract, target) in plugins {
        let package = dir.join("node_modules").join(name);
        std::fs::create_dir_all(&package).unwrap();
        let manifest = json!({
            "name": name,
            "version": "1.0.0",
            "type": "module",
            "ftai": { "host": "./index.js", "contract": contract },
        });
        std::fs::write(package.join("package.json"), manifest.to_string()).unwrap();
        let target = target.to_string_lossy().replace('\\', "/");
        let url = if target.starts_with('/') {
            format!("file://{target}")
        } else {
            format!("file:///{target}")
        };
        std::fs::write(
            package.join("index.js"),
            format!("export {{ default }} from '{url}'\n"),
        )
        .unwrap();
    }
}

/// 「插件权限」经宿主协议读写：答改完的设置，写进 `plugins/trust.json`。授权只收危险的能力、按插件名与能力排序；可信 Host
/// 规范化、去重，写法不对报 `invalid_trusted_host`、设置不变。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_permissions_are_read_and_saved_through_the_host_protocol() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let Some(Host { remote, .. }) =
        host_with(home.path(), workspace.path(), &url, &[], json!({})).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let mut client = Client::connect(remote);
    let file = home.path().join("plugins/trust.json");
    let mut call = async |method: &str, params: Value| {
        let id = client.request(method, params);
        client.frame(id).await
    };

    assert_eq!(
        call("tsPlugins.trust", Value::Null).await["result"],
        json!({ "grants": [], "trustedHosts": [] })
    );
    assert!(!file.exists());
    call(
        "tsPlugins.grant",
        json!({ "plugin": "b", "capability": "approval.answer" }),
    )
    .await;
    assert_eq!(
        call(
            "tsPlugins.grant",
            json!({ "plugin": "a", "capability": "permissions.full-access" })
        )
        .await["result"],
        json!({ "grants": [
            { "plugin": "a", "capability": "permissions.full-access" },
            { "plugin": "b", "capability": "approval.answer" },
        ], "trustedHosts": [] })
    );
    let sensitive = call(
        "tsPlugins.grant",
        json!({ "plugin": "a", "capability": "tools.intercept" }),
    )
    .await;
    assert_eq!(sensitive["error"]["code"], "invalid_params");
    call(
        "tsPlugins.revokeGrant",
        json!({ "plugin": "b", "capability": "approval.answer" }),
    )
    .await;
    call(
        "tsPlugins.addTrustedHost",
        json!({ "host": " Hooks.Example.com " }),
    )
    .await;
    call(
        "tsPlugins.addTrustedHost",
        json!({ "host": "hooks.example.com" }),
    )
    .await;
    assert_eq!(
        call(
            "tsPlugins.addTrustedHost",
            json!({ "host": "*.trycloudflare.com" })
        )
        .await["result"]["trustedHosts"],
        json!(["hooks.example.com", "*.trycloudflare.com"])
    );
    let invalid = call(
        "tsPlugins.addTrustedHost",
        json!({ "host": "https://x.example/hook" }),
    )
    .await;
    assert_eq!(invalid["error"]["code"], "invalid_trusted_host");
    let expected = json!({
        "grants": [{ "plugin": "a", "capability": "permissions.full-access" }],
        "trustedHosts": ["*.trycloudflare.com"],
    });
    assert_eq!(
        call(
            "tsPlugins.removeTrustedHost",
            json!({ "host": "HOOKS.example.com" })
        )
        .await["result"],
        expected
    );
    let saved: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn installed_plugins_load_from_the_plugin_directory() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let entry = repo().join("packages/plugin-runtime/conformance/remote/lib/index.js");
    if !entry.is_file() {
        eprintln!("skipped: build @ftai/plugin-runtime first");
        return;
    }
    let dir = home.path().join("plugins");
    put_installed(
        &dir,
        &[
            ("remote-plugin", "^2.0.0", &entry),
            ("old-plugin", "^1.0.0", &entry),
        ],
    );
    // 随应用分发的一方插件：一个正常的，一个包目录不在的
    let bundled = home.path().join("bundled").join("shipped-plugin");
    std::fs::create_dir_all(&bundled).unwrap();
    std::fs::write(
        bundled.join("package.json"),
        json!({ "name": "@ftai/shipped-plugin", "type": "module", "ftai": { "host": "./index.js" } }).to_string(),
    )
    .unwrap();
    std::fs::write(
        bundled.join("index.js"),
        "export const name = 'shipped'\nexport function apply() {}\n",
    )
    .unwrap();
    let missing = home.path().join("bundled").join("missing-plugin");
    // 不装卸，pnpm 用不到
    let packages = json!({
        "packages": { "dir": dir, "pnpm": "unused", "shims": "unused", "registry": "https://registry.npmjs.org/", "appRows": VUE_ROWS },
        "bundled": [{ "dir": bundled }, { "dir": missing }],
    });
    let Some(Host { app, remote, .. }) =
        host_with(home.path(), workspace.path(), &url, &[], packages.clone()).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let mut client = Client::connect(remote);

    // 再核对通过的插件随应用分发的一起加载；契约不再满足的不加载，插件页照样列出
    let list = client.request("tsPlugins.list", Value::Null);
    let mut items = client.frame(list).await["result"].clone();
    // 包目录不在：说明里是操作系统的报错原文，只核对开头
    let missing_message = items[3]["failure"]["message"].take();
    assert!(
        missing_message
            .as_str()
            .is_some_and(|text| text.starts_with(&format!("{}: ", missing.display()))),
        "{missing_message}"
    );
    assert_eq!(
        items,
        json!([
            { "name": "conformance", "version": null, "firstParty": false, "enabled": true, "failure": null },
            { "name": "@ftai/shipped-plugin", "version": null, "firstParty": true, "enabled": true, "failure": null },
            { "name": "remote-plugin", "version": "1.0.0", "firstParty": false, "enabled": true, "failure": null },
            { "name": "missing-plugin", "version": null, "firstParty": false, "enabled": true, "failure": {
                "name": "missing-plugin", "code": "load_failed", "message": null,
            } },
            { "name": "old-plugin", "version": null, "firstParty": false, "enabled": true, "failure": {
                "name": "old-plugin", "code": "plugin_incompatible",
                "message": "plugin_incompatible: old-plugin@1.0.0 (^1.0.0)",
            } },
        ])
    );
    let namespaces = client.request("pluginRemote.namespaces", Value::Null);
    assert_eq!(
        client.frame(namespaces).await["item"],
        conformance_namespace()
    );

    // 停用：当场撤销，记进插件目录
    let disable = client.request(
        "tsPlugins.setEnabled",
        json!({ "name": "remote-plugin", "enabled": false }),
    );
    assert_eq!(client.frame(disable).await["result"][2]["enabled"], false);
    assert_eq!(client.frame(namespaces).await["item"], json!([]));
    assert_eq!(
        std::fs::read_to_string(dir.join("disabled.json")).unwrap(),
        "[\n  \"remote-plugin\"\n]"
    );
    let unknown = client.request(
        "tsPlugins.setEnabled",
        json!({ "name": "nothing", "enabled": false }),
    );
    assert_eq!(
        client.frame(unknown).await["error"]["code"],
        "unknown_plugin"
    );
    // 进程内（导入器）走同一条路：记进插件目录、当场生效；不在清单里的插件单独报出
    let plugins = app.context().get(TS_PLUGINS).unwrap();
    let disabled = |name: &str| {
        plugins
            .plugins()
            .iter()
            .any(|plugin| plugin.name == name && plugin.disabled)
    };
    plugins
        .set_enabled("@ftai/shipped-plugin", false)
        .await
        .unwrap();
    assert!(disabled("@ftai/shipped-plugin"));
    assert_eq!(
        std::fs::read_to_string(dir.join("disabled.json")).unwrap(),
        "[\n  \"@ftai/shipped-plugin\",\n  \"remote-plugin\"\n]"
    );
    plugins
        .set_enabled("@ftai/shipped-plugin", true)
        .await
        .unwrap();
    assert!(!disabled("@ftai/shipped-plugin"));
    assert_eq!(
        std::fs::read_to_string(dir.join("disabled.json")).unwrap(),
        "[\n  \"remote-plugin\"\n]"
    );
    assert!(matches!(
        plugins.set_enabled("nothing", false).await,
        Err(ftai_plugin_host::SetEnabledError::UnknownPlugin(name)) if name == "nothing"
    ));
    // 只认注册表上的写法，pnpm 起来之前就拒绝
    let invalid = client.request(
        "tsPlugins.install",
        json!({ "spec": "remote-plugin@file:../x" }),
    );
    assert_eq!(client.frame(invalid).await["error"]["code"], "invalid_spec");
    app.shutdown();

    // 宿主重启后仍是停用的；启用后挂上
    let Some(Host {
        app: _app, remote, ..
    }) = host_with(home.path(), workspace.path(), &url, &[], packages).await
    else {
        unreachable!("the runtime was found above");
    };
    let mut client = Client::connect(remote);
    let list = client.request("tsPlugins.list", Value::Null);
    assert_eq!(client.frame(list).await["result"][2]["enabled"], false);
    let namespaces = client.request("pluginRemote.namespaces", Value::Null);
    assert_eq!(client.frame(namespaces).await["item"], json!([]));
    let enable = client.request(
        "tsPlugins.setEnabled",
        json!({ "name": "remote-plugin", "enabled": true }),
    );
    assert_eq!(client.frame(enable).await["result"][2]["enabled"], true);
    assert_eq!(
        client.frame(namespaces).await["item"],
        conformance_namespace()
    );
    assert_eq!(
        client.call("reverse", json!(["ab"])).await["result"]["value"],
        "ba"
    );
}

/// 已装插件的界面一半引用组合不提供的行（0.14 撤掉了 `@ftai/client-vue`）：冷启动时整包不加载——宿主一半不交给插件进程、
/// 界面一半不进启动图——插件页列出加载失败与那些行，可以卸载；停用着的保持停用，重新启用被拒；包、`disabled.json` 都不动。
/// 正式的 React 插件、纯宿主插件与只引用应用本身的界面一半照常，React 插件照常停启。同一个插件目录换回仍提供 Vue 的组合
/// （0.13）时 Vue 插件照常加载，而 0.13 不提供 React 的行。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn clients_needing_rows_the_composition_lacks_are_not_loaded() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let entry = repo().join("packages/plugin-runtime/conformance/remote/lib/index.js");
    if !entry.is_file() {
        eprintln!("skipped: build @ftai/plugin-runtime first");
        return;
    }
    let dir = home.path().join("plugins");
    put_installed(
        &dir,
        &[
            ("pure-host", "^2.0.0", &entry),
            ("vue-both", "^2.0.0", &entry),
            ("react-ui", "^2.0.0", &entry),
            ("app-ui", "^2.0.0", &entry),
        ],
    );
    // 宿主一半：激活时在 markers/ 下留一个文件，没留就是没启动
    let markers = home.path().join("markers");
    std::fs::create_dir_all(&markers).unwrap();
    let marker = |name: &str| markers.join(name).is_file();
    let set_halves = |name: &str, host: bool, external: &[&str]| {
        let package = dir.join("node_modules").join(name);
        let mut manifest: Value =
            serde_json::from_slice(&std::fs::read(package.join("package.json")).unwrap()).unwrap();
        manifest["ftai"]["client"] = json!({ "entry": "./client.js", "external": external });
        if host {
            let path = markers.join(name).to_string_lossy().replace('\\', "/");
            std::fs::write(
                package.join("index.js"),
                format!("import {{ writeFileSync }} from 'node:fs'\nexport const name = '{name}'\nexport function apply() {{ writeFileSync('{path}', '') }}\n"),
            )
            .unwrap();
        } else {
            manifest["ftai"].as_object_mut().unwrap().remove("host");
        }
        std::fs::write(package.join("package.json"), manifest.to_string()).unwrap();
        std::fs::write(package.join("client.js"), name).unwrap();
    };
    set_halves("vue-both", true, &["@ftai/client-vue", "@ftai/client-app"]);
    set_halves(
        "react-ui",
        false,
        &["@ftai/client-react", "@ftai/client-app"],
    );
    set_halves("app-ui", false, &["@ftai/client-app"]);
    let packages = |app_rows: &[&str]| {
        json!({
            "packages": { "dir": dir, "pnpm": "unused", "shims": "unused", "registry": "https://registry.npmjs.org/", "appRows": app_rows },
        })
    };
    let ids = |graph: &ClientPlugins| -> Vec<String> {
        graph
            .graph()
            .unwrap()
            .rows
            .iter()
            .map(|row| row.id.clone())
            .collect()
    };
    let vue_failure = json!({
        "name": "vue-both", "code": "plugin_client_unavailable",
        "message": "plugin_client_unavailable: vue-both@1.0.0 (@ftai/client-vue)",
        "rows": ["@ftai/client-vue"],
    });
    let package_files = || {
        [
            "package.json",
            "pnpm-lock.yaml",
            "node_modules/vue-both/package.json",
        ]
        .map(|file| std::fs::read_to_string(dir.join(file)).unwrap())
    };
    let before = package_files();

    // 撤掉 Vue 行的组合：Vue 插件两半都不加载，其余照常
    let Some(Host {
        app,
        remote,
        client: graph,
        plugins,
        ..
    }) = host_with(
        home.path(),
        workspace.path(),
        &url,
        &[],
        packages(&REACT_ROWS),
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let mut client = Client::connect(remote);
    let list = client.request("tsPlugins.list", Value::Null);
    let items = client.frame(list).await["result"].clone();
    let summary = |items: &Value| -> Vec<(String, bool, Value)> {
        items
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                (
                    item["name"].as_str().unwrap().to_owned(),
                    item["enabled"].as_bool().unwrap(),
                    item["failure"].clone(),
                )
            })
            .collect()
    };
    assert_eq!(
        summary(&items),
        vec![
            ("conformance".to_owned(), true, Value::Null),
            ("pure-host".to_owned(), true, Value::Null),
            ("react-ui".to_owned(), true, Value::Null),
            ("app-ui".to_owned(), true, Value::Null),
            ("vue-both".to_owned(), true, vue_failure.clone()),
        ]
    );
    assert!(
        !plugins
            .plugins()
            .iter()
            .any(|plugin| plugin.name == "vue-both")
    );
    assert!(!marker("vue-both"), "the host half of vue-both was started");
    let namespaces = client.request("pluginRemote.namespaces", Value::Null);
    assert_eq!(
        client.frame(namespaces).await["item"],
        conformance_namespace()
    );
    assert_eq!(ids(&graph), ["react-ui", "app-ui"]);
    // React 插件照常停启：界面一半随开关出去、回来
    for (enabled, expected) in [(false, vec!["app-ui"]), (true, vec!["react-ui", "app-ui"])] {
        let set = client.request(
            "tsPlugins.setEnabled",
            json!({ "name": "react-ui", "enabled": enabled }),
        );
        let reply = client.frame(set).await;
        assert!(reply.get("error").is_none(), "{reply}");
        assert_eq!(ids(&graph), expected, "react-ui enabled={enabled}");
    }
    app.shutdown();

    // 停用着的 Vue 插件：冷启动后仍停用、仍报出，重新启用被拒，停用记录不变
    std::fs::write(dir.join("disabled.json"), "[\n  \"vue-both\"\n]").unwrap();
    let Some(Host {
        app,
        remote,
        client: graph,
        ..
    }) = host_with(
        home.path(),
        workspace.path(),
        &url,
        &[],
        packages(&REACT_ROWS),
    )
    .await
    else {
        unreachable!("the runtime was found above");
    };
    let mut client = Client::connect(remote);
    let list = client.request("tsPlugins.list", Value::Null);
    let items = summary(&client.frame(list).await["result"]);
    assert_eq!(
        items.iter().find(|item| item.0 == "vue-both"),
        Some(&("vue-both".to_owned(), false, vue_failure.clone()))
    );
    let enable = client.request(
        "tsPlugins.setEnabled",
        json!({ "name": "vue-both", "enabled": true }),
    );
    assert_eq!(
        client.frame(enable).await["error"]["code"],
        "unknown_plugin"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("disabled.json")).unwrap(),
        "[\n  \"vue-both\"\n]"
    );
    assert!(!marker("vue-both"));
    assert_eq!(ids(&graph), ["react-ui", "app-ui"]);
    assert_eq!(package_files(), before);
    app.shutdown();

    // 同一个插件目录换回仍提供 Vue 的组合：Vue 插件两半照常加载，React 的界面一半反过来不加载
    std::fs::write(dir.join("disabled.json"), "[]").unwrap();
    let Some(Host {
        app: _app,
        remote,
        client: graph,
        ..
    }) = host_with(
        home.path(),
        workspace.path(),
        &url,
        &[],
        packages(&VUE_ROWS),
    )
    .await
    else {
        unreachable!("the runtime was found above");
    };
    let mut client = Client::connect(remote);
    let list = client.request("tsPlugins.list", Value::Null);
    let items = summary(&client.frame(list).await["result"]);
    let item = |name: &str| items.iter().find(|item| item.0 == name).unwrap().clone();
    assert_eq!(item("vue-both"), ("vue-both".to_owned(), true, Value::Null));
    assert_eq!(item("react-ui").2["rows"], json!(["@ftai/client-react"]));
    assert!(
        marker("vue-both"),
        "the host half of vue-both was not started"
    );
    assert_eq!(ids(&graph), ["vue-both", "app-ui"]);
}

/// 一方插件经内部服务 `ftaiMcp` 登记服务器：登记归属于调用方插件（插件名来自宿主的插件清单，插件自己给不了）；经 FTAI 转发的
/// 服务器没登录时不登记（这里没有账号插件）。插件能监听宿主发的 `ftai-account/user-changed` 与 `ftai-account/subject-changed`。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn first_party_plugins_provide_mcp_servers_and_hear_account_changes() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let heard = home.path().join("heard.json");
    let subject = home.path().join("subject.json");
    let bundled = home.path().join("bundled").join("mcp-user");
    std::fs::create_dir_all(&bundled).unwrap();
    std::fs::write(
        bundled.join("package.json"),
        json!({ "name": "@ftai/mcp-user", "type": "module", "ftai": { "host": "./index.js" } })
            .to_string(),
    )
    .unwrap();
    std::fs::write(
        bundled.join("index.js"),
        format!(
            "import {{ writeFileSync }} from 'node:fs'\n\
             export const name = 'mcp-user'\n\
             export const inject = ['ftaiMcp']\n\
             export function apply(ctx) {{\n\
               ctx.ftaiMcp.provideServer('demo', {{ url: 'http://127.0.0.1:9/mcp', enabled_tools: [] }})\n\
               ctx.ftaiMcp.provideFtaiServer('viaftai', '/mcp/x', {{}})\n\
               ctx.on('ftai-account/user-changed', (user) => {{ writeFileSync({}, JSON.stringify(user)) }})\n\
               ctx.on('ftai-account/subject-changed', () => {{ writeFileSync({}, 'changed') }})\n\
             }}\n",
            serde_json::to_string(&heard).unwrap(),
            serde_json::to_string(&subject).unwrap()
        ),
    )
    .unwrap();
    let data = home.path().to_path_buf();
    let Some(Host { app, remote, .. }) = host_composed(
        home.path(),
        workspace.path(),
        &url,
        &[],
        json!({ "bundled": [{ "dir": bundled }] }),
        |app| {
            let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
                app.context().clone(),
                FileConfig {
                    home: data.clone(),
                    path: None,
                },
                Arc::new(|_| None),
            ));
            app.context().provide(CREDENTIALS, credentials).unwrap();
            app.register(ftai_plugin_network::plugin()).unwrap();
            app.register(ftai_plugin_mcp::plugin()).unwrap();
            vec![
                (
                    "network",
                    json!({ "configPath": data.join("fetch-proxy.json") }),
                ),
                (
                    "mcp",
                    json!({ "configPath": data.join("mcp.json"), "startServers": false }),
                ),
            ]
        },
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let mut client = Client::connect(remote);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let provided = loop {
        let list = client.request("ftaiMcp.list", Value::Null);
        let servers = client.frame(list).await["result"].clone();
        let provided: Vec<Value> = servers
            .as_array()
            .unwrap()
            .iter()
            .filter(|server| server.get("provider").is_some_and(Value::is_string))
            .map(|server| json!({ "provider": server["provider"], "name": server["name"] }))
            .collect();
        if !provided.is_empty() || tokio::time::Instant::now() > deadline {
            break provided;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(
        provided,
        vec![json!({ "provider": "@ftai/mcp-user", "name": "demo" })]
    );

    // 插件的监听经插件进程注册，可能还没到宿主：发到它听见为止
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        app.context()
            .emit::<FtaiUserChanged>(Some("u2".into()))
            .await;
        if std::fs::read_to_string(&heard).is_ok_and(|text| text == "\"u2\"") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the plugin never heard ftai-account/user-changed"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    loop {
        app.context().emit::<FtaiSubjectChanged>(()).await;
        if std::fs::read_to_string(&subject).is_ok_and(|text| text == "changed") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the plugin never heard ftai-account/subject-changed"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// 一方插件经内部服务 `ftaiPacks` 问能力包开没开（只看 `packs.json` 的开关），并在 `ftai-packs/changed` 时重新问。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn first_party_plugins_ask_whether_packs_are_enabled() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let heard = home.path().join("heard.json");
    let bundled = home.path().join("bundled").join("packs-user");
    std::fs::create_dir_all(&bundled).unwrap();
    std::fs::write(
        bundled.join("package.json"),
        json!({ "name": "@ftai/packs-user", "type": "module", "ftai": { "host": "./index.js" } })
            .to_string(),
    )
    .unwrap();
    std::fs::write(
        bundled.join("index.js"),
        format!(
            "import {{ writeFileSync }} from 'node:fs'\n\
             export const name = 'packs-user'\n\
             export const inject = ['ftaiPacks']\n\
             export function apply(ctx) {{\n\
               ctx.on('ftai-packs/changed', async () => {{\n\
                 const ids = ['documents@builtin', 'stock-card@builtin']\n\
                 const enabled = await Promise.all(ids.map((id) => ctx.ftaiPacks.isEnabled(id)))\n\
                 writeFileSync({}, JSON.stringify(enabled))\n\
               }})\n\
             }}\n",
            serde_json::to_string(&heard).unwrap()
        ),
    )
    .unwrap();
    let data = home.path().to_path_buf();
    std::fs::write(
        data.join("packs.json"),
        json!({ "disabled": ["stock-card@builtin"] }).to_string(),
    )
    .unwrap();
    let Some(Host { app, .. }) = host_composed(
        home.path(),
        workspace.path(),
        &url,
        &[],
        json!({ "bundled": [{ "dir": bundled }] }),
        |app| {
            let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
                app.context().clone(),
                FileConfig {
                    home: data.clone(),
                    path: None,
                },
                Arc::new(|_| None),
            ));
            app.context().provide(CREDENTIALS, credentials).unwrap();
            app.register(ftai_plugin_network::plugin()).unwrap();
            app.register(ftai_plugin_skills::plugin()).unwrap();
            app.register(ftai_plugin_mcp::plugin()).unwrap();
            app.register(ftai_plugin_packs::plugin()).unwrap();
            let ftai_home = data.join("ftai");
            vec![
                (
                    "network",
                    json!({ "configPath": data.join("fetch-proxy.json") }),
                ),
                (
                    "skills",
                    json!({
                        "ftaiHome": ftai_home,
                        "agentsHome": data.join(".agents"),
                        "statePath": data.join("skills.json"),
                    }),
                ),
                (
                    "mcp",
                    json!({ "configPath": data.join("mcp.json"), "startServers": false }),
                ),
                (
                    "packs",
                    json!({ "ftaiHome": ftai_home, "statePath": data.join("packs.json") }),
                ),
            ]
        },
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };

    // 插件的监听经插件进程注册、packs 插件在后台第一次读开关（读完之前一律为否）：发到它答出开关为止
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        app.context().emit::<FtaiPacksChanged>(()).await;
        if std::fs::read_to_string(&heard).is_ok_and(|text| text == "[true,false]") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the plugin never got the pack switches: {:?}",
            std::fs::read_to_string(&heard).ok()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// conformance/remote 挂上的命名空间，连同它的方法（界面据此区分请求/应答与流式）。
fn conformance_namespace() -> Value {
    let method = |name: &str, stream: bool| json!({ "name": name, "stream": stream });
    json!([{
        "namespace": "conformanceRemote",
        "methods": [
            method("reverse", false),
            method("refuse", false),
            method("count", true),
            method("hang", false),
            method("cancellations", false),
        ],
    }])
}

/// 界面插件的启动图（docs/architecture.md 第 4 步）：启用且有界面一半的插件各一行，随开关与装卸变化；只有界面一半的插件
/// 不交给插件进程，开关照常；第三方插件的行是可选的；插件页带上包里的显示信息。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn client_halves_form_the_ui_graph() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let entry = repo().join("packages/plugin-runtime/conformance/remote/lib/index.js");
    if !entry.is_file() {
        eprintln!("skipped: build @ftai/plugin-runtime first");
        return;
    }
    let dir = home.path().join("plugins");
    put_installed(&dir, &[("third-party", "^2.0.0", &entry)]);
    // 已装的第三方插件带上界面一半
    let third = dir.join("node_modules/third-party");
    let mut manifest: Value =
        serde_json::from_slice(&std::fs::read(third.join("package.json")).unwrap()).unwrap();
    manifest["ftai"]["client"] =
        json!({ "entry": "./client.js", "external": ["@ftai/client-vue"] });
    std::fs::write(third.join("package.json"), manifest.to_string()).unwrap();
    std::fs::write(third.join("client.js"), "third").unwrap();
    // 随应用分发的：只有界面一半的，与两半都有、带显示信息的
    let bundled = home.path().join("bundled");
    let ui_only = bundled.join("ui-only");
    std::fs::create_dir_all(&ui_only).unwrap();
    std::fs::write(
        ui_only.join("package.json"),
        json!({ "name": "@ftai/ui-only", "ftai": { "client": { "entry": "./client.js" } } })
            .to_string(),
    )
    .unwrap();
    std::fs::write(ui_only.join("client.js"), "ui only").unwrap();
    let both = bundled.join("both");
    std::fs::create_dir_all(both.join("locale")).unwrap();
    std::fs::write(
        both.join("package.json"),
        json!({
            "name": "@ftai/both",
            "type": "module",
            "ftai": { "host": "./index.js", "client": { "entry": "./client.js", "external": ["@ftai/client-app"] } },
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        both.join("index.js"),
        "export const name = 'both'\nexport function apply() {}\n",
    )
    .unwrap();
    std::fs::write(both.join("client.js"), "both").unwrap();
    std::fs::write(
        both.join("locale/en.json"),
        json!({ "meta": { "title": "Both", "description": "Two halves" } }).to_string(),
    )
    .unwrap();
    let packages = json!({
        "packages": { "dir": dir, "pnpm": "unused", "shims": "unused", "registry": "https://registry.npmjs.org/", "appRows": VUE_ROWS },
        "bundled": [{ "dir": ui_only }, { "dir": both }],
    });
    let Some(Host {
        app: _app,
        remote,
        client: graph,
        ..
    }) = host_with(home.path(), workspace.path(), &url, &[], packages).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let ids = |graph: &ClientPlugins| -> Vec<(String, bool)> {
        graph
            .graph()
            .unwrap()
            .rows
            .iter()
            .map(|row| (row.id.clone(), row.optional))
            .collect()
    };
    // 插件进程照常激活（只有界面一半的没交给它）；图里是三个有界面一半的插件，第三方的可选
    assert_eq!(
        ids(&graph),
        vec![
            ("@ftai/ui-only".to_owned(), false),
            ("@ftai/both".to_owned(), false),
            ("third-party".to_owned(), true),
        ]
    );
    let mut client = Client::connect(remote);
    let list = client.request("tsPlugins.list", Value::Null);
    let items = client.frame(list).await["result"].clone();
    assert_eq!(items[1]["name"], "@ftai/ui-only");
    assert_eq!(items[1]["failure"], Value::Null);
    assert_eq!(items[2]["title"], json!({ "en": "Both" }));
    assert_eq!(items[2]["description"], json!({ "en": "Two halves" }));
    assert_eq!(items[1].get("title"), None);

    // 第三方插件的后端照常在插件进程里
    let namespaces = client.request("pluginRemote.namespaces", Value::Null);
    assert_eq!(
        client.frame(namespaces).await["item"],
        conformance_namespace()
    );

    // 停用、启用：两半一起，只有界面一半的也照常
    for (name, enabled, expected) in [
        ("@ftai/ui-only", false, vec!["@ftai/both", "third-party"]),
        ("third-party", false, vec!["@ftai/both"]),
        ("@ftai/ui-only", true, vec!["@ftai/ui-only", "@ftai/both"]),
    ] {
        let set = client.request(
            "tsPlugins.setEnabled",
            json!({ "name": name, "enabled": enabled }),
        );
        let reply = client.frame(set).await;
        assert!(reply.get("error").is_none(), "{reply}");
        let rows: Vec<String> = ids(&graph).into_iter().map(|(id, _)| id).collect();
        assert_eq!(rows, expected, "{name} enabled={enabled}");
        if name == "third-party" {
            assert_eq!(client.frame(namespaces).await["item"], json!([]));
        }
    }
}

/// 假 pnpm（`pnpm remove <名字>`，在插件目录里运行）：有 `fail` 时什么都不删就失败；否则照 pnpm 删掉包与依赖，留下
/// `removed` 后停住，等到 `release`（或 30 秒）才退出。
const PAUSING_PNPM: &str = r#"import fs from 'node:fs'
const [command, name] = process.argv.slice(2)
if (command !== 'remove' || fs.existsSync('fail')) process.exit(1)
fs.rmSync(`node_modules/${name}`, { recursive: true, force: true })
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'))
delete manifest.dependencies[name]
fs.writeFileSync('package.json', JSON.stringify(manifest))
fs.rmSync('pnpm-lock.yaml', { force: true })
fs.writeFileSync('removed', '')
const deadline = Date.now() + 30_000
while (!fs.existsSync('release') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
"#;

/// 卸载与启动图交错：包删掉之后、清单更新之前重算的图（开发版的定时重算、别的插件开关）都不带卸载中的插件，页面不会按
/// `rev=missing` 去取已删掉的产物，按旧 revision 来取的也拿不到；别的插件的行不变。卸载失败时它照原样回到图里。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn uninstall_takes_the_client_half_out_before_removing_the_package() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let entry = repo().join("packages/plugin-runtime/conformance/remote/lib/index.js");
    if !entry.is_file() {
        eprintln!("skipped: build @ftai/plugin-runtime first");
        return;
    }
    let dir = home.path().join("plugins");
    put_installed(&dir, &[("third-party", "^2.0.0", &entry)]);
    let third = dir.join("node_modules/third-party");
    let mut manifest: Value =
        serde_json::from_slice(&std::fs::read(third.join("package.json")).unwrap()).unwrap();
    manifest["ftai"]["client"] = json!({ "entry": "./client.js" });
    std::fs::write(third.join("package.json"), manifest.to_string()).unwrap();
    std::fs::write(third.join("client.js"), "third").unwrap();
    let ui_only = home.path().join("bundled/ui-only");
    std::fs::create_dir_all(&ui_only).unwrap();
    std::fs::write(
        ui_only.join("package.json"),
        json!({ "name": "@ftai/ui-only", "ftai": { "client": { "entry": "./client.js" } } })
            .to_string(),
    )
    .unwrap();
    std::fs::write(ui_only.join("client.js"), "ui only").unwrap();
    let pnpm = home.path().join("pnpm.mjs");
    std::fs::write(&pnpm, PAUSING_PNPM).unwrap();
    let packages = json!({
        "packages": { "dir": dir, "pnpm": pnpm, "shims": home.path(), "registry": "https://registry.npmjs.org/", "appRows": VUE_ROWS },
        "bundled": [{ "dir": ui_only }],
        "watchClient": true,
    });
    let Some(Host {
        app: _app,
        plugins,
        remote,
        client: graph,
        ..
    }) = host_with(home.path(), workspace.path(), &url, &[], packages).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let rows = |graph: &ClientPlugins| -> Vec<(String, String)> {
        graph
            .graph()
            .unwrap()
            .rows
            .iter()
            .map(|row| (row.id.clone(), row.rev.clone()))
            .collect()
    };
    let before = rows(&graph);
    let ids: Vec<&str> = before.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(ids, ["@ftai/ui-only", "third-party"]);
    let (ui_row, third_rev) = (before[0].clone(), before[1].1.clone());
    let mut client = Client::connect(remote);
    // 插件自己的缓存与数据：卸载时缓存删掉，数据默认留下
    let (cache, data) = (
        home.path().join("plugin-cache/third-party"),
        home.path().join("plugin-data/third-party"),
    );
    std::fs::create_dir_all(cache.join("runtime")).unwrap();
    std::fs::write(cache.join("runtime/pack"), "12345").unwrap();
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("designs"), "123").unwrap();

    // 卸载失败：包没动，它照原样回到图里，卸载前停用的又启用回来，目录都不动
    std::fs::write(dir.join("fail"), "").unwrap();
    let failed = client.request("tsPlugins.uninstall", json!({ "name": "third-party" }));
    assert_eq!(
        client.frame(failed).await["error"]["code"],
        "uninstall_failed"
    );
    assert_eq!(rows(&graph), before);
    assert!(
        plugins
            .plugins()
            .iter()
            .any(|plugin| plugin.name == "third-party" && !plugin.disabled)
    );
    assert!(cache.join("runtime/pack").is_file() && data.join("designs").is_file());
    std::fs::remove_file(dir.join("fail")).unwrap();

    // 包已删、清单还没更新：等过几轮定时重算，再开关别的插件，图里都没有它
    let uninstall = client.request("tsPlugins.uninstall", json!({ "name": "third-party" }));
    assert!(
        eventually(|| dir.join("removed").is_file()).await,
        "pnpm removed the package"
    );
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(rows(&graph), [ui_row.clone()]);
    assert!(
        graph
            .file("third-party", "client.js", Some(&third_rev))
            .is_none()
    );
    plugins.disable("@ftai/ui-only").await.unwrap();
    assert!(rows(&graph).is_empty());
    plugins.enable("@ftai/ui-only").await.unwrap();
    assert_eq!(rows(&graph), [ui_row.clone()]);

    // 放行：卸掉了，清单与图里都没有它
    std::fs::write(dir.join("release"), "").unwrap();
    let reply = client.frame(uninstall).await;
    assert!(reply.get("error").is_none(), "{reply}");
    let names: Vec<&Value> = reply["result"]["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| &item["name"])
        .collect();
    assert!(!names.contains(&&json!("third-party")), "{reply}");
    assert_eq!(reply["result"]["leftBehind"], false);
    assert_eq!(rows(&graph), [ui_row]);
    assert!(!cache.exists() && data.join("designs").is_file());

    // 留下的数据列成已卸载的，可以再删
    let measuring = client.request("tsPlugins.storage", json!({}));
    let storage = client.frame(measuring).await;
    let left = storage["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "third-party")
        .unwrap();
    assert_eq!(
        (&left["owner"], &left["cacheBytes"], &left["dataBytes"]),
        (&json!("uninstalled"), &json!(0), &json!(3))
    );
    let removing = client.request("tsPlugins.removeData", json!({ "name": "third-party" }));
    let removed = client.frame(removing).await;
    assert!(removed.get("error").is_none(), "{removed}");
    assert!(!data.exists());
    // 装着的插件的数据不能这样删
    let refused = client.request("tsPlugins.removeData", json!({ "name": "@ftai/ui-only" }));
    assert_eq!(
        client.frame(refused).await["error"]["code"],
        "plugin_installed"
    );
}

/// 替换已装插件时分两步停下：包删掉之后（`removed`，等 `replace`）、新文件就位之后（`replaced`，等 `release`）。有 `fail`
/// 时把包删掉、报错。暂存目录里的解析不改 lockfile：版本号不变，门禁按装着的 package.json 核对。
const UPGRADING_PNPM: &str = r#"import fs from 'node:fs'
const [command] = process.argv.slice(2)
if (command === 'add') process.exit(0)
if (command !== 'install') process.exit(1)
const third = 'node_modules/third-party'
if (fs.existsSync('fail')) {
  fs.rmSync(third, { recursive: true, force: true })
  process.exit(1)
}
const until = async file => {
  const deadline = Date.now() + 30_000
  while (!fs.existsSync(file) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
}
const manifest = fs.readFileSync(`${third}/package.json`)
const index = fs.readFileSync(`${third}/index.js`)
fs.rmSync(third, { recursive: true, force: true })
fs.writeFileSync('removed', '')
await until('replace')
fs.mkdirSync(third, { recursive: true })
fs.writeFileSync(`${third}/package.json`, manifest)
fs.writeFileSync(`${third}/index.js`, index)
fs.writeFileSync(`${third}/client.js`, 'third v2')
fs.writeFileSync('replaced', '')
await until('release')
"#;

/// 升级与启动图交错：pnpm 替换文件期间重算的图（开发版的定时重算、别的插件开关）都沿用已给出的行，页面不会按 `rev=missing`
/// 去取，正在运行的界面一半不动；按旧 revision 来取的拿不到新内容。换完才是新版本。升级失败、包真的没了时仍是 `missing`。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn upgrade_keeps_the_client_row_until_the_package_is_replaced() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let entry = repo().join("packages/plugin-runtime/conformance/remote/lib/index.js");
    if !entry.is_file() {
        eprintln!("skipped: build @ftai/plugin-runtime first");
        return;
    }
    let dir = home.path().join("plugins");
    put_installed(&dir, &[("third-party", "^2.0.0", &entry)]);
    let third = dir.join("node_modules/third-party");
    let mut manifest: Value =
        serde_json::from_slice(&std::fs::read(third.join("package.json")).unwrap()).unwrap();
    manifest["ftai"]["client"] = json!({ "entry": "./client.js" });
    std::fs::write(third.join("package.json"), manifest.to_string()).unwrap();
    std::fs::write(third.join("client.js"), "third").unwrap();
    let ui_only = home.path().join("bundled/ui-only");
    std::fs::create_dir_all(&ui_only).unwrap();
    std::fs::write(
        ui_only.join("package.json"),
        json!({ "name": "@ftai/ui-only", "ftai": { "client": { "entry": "./client.js" } } })
            .to_string(),
    )
    .unwrap();
    std::fs::write(ui_only.join("client.js"), "ui only").unwrap();
    let pnpm = home.path().join("pnpm.mjs");
    std::fs::write(&pnpm, UPGRADING_PNPM).unwrap();
    let packages = json!({
        "packages": { "dir": dir, "pnpm": pnpm, "shims": home.path(), "registry": "https://registry.npmjs.org/", "appRows": VUE_ROWS },
        "bundled": [{ "dir": ui_only }],
        "watchClient": true,
    });
    let Some(Host {
        app: _app,
        plugins,
        remote,
        client: graph,
        ..
    }) = host_with(home.path(), workspace.path(), &url, &[], packages).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let rows = |graph: &ClientPlugins| -> Vec<(String, String)> {
        graph
            .graph()
            .unwrap()
            .rows
            .iter()
            .map(|row| (row.id.clone(), row.rev.clone()))
            .collect()
    };
    let before = rows(&graph);
    let ids: Vec<&str> = before.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(ids, ["@ftai/ui-only", "third-party"]);
    let (ui_row, third_row) = (before[0].clone(), before[1].clone());
    let third_rev = third_row.1.clone();
    let mut client = Client::connect(remote);
    let upgrade_spec = json!({ "spec": "third-party@1.0.0" });

    // 包已删：等过几轮定时重算，再开关别的插件，它的行都不变
    let upgrade = client.request("tsPlugins.install", upgrade_spec.clone());
    assert!(
        eventually(|| dir.join("removed").is_file()).await,
        "pnpm removed the package"
    );
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(rows(&graph), before);
    assert!(
        graph
            .file("third-party", "client.js", Some(&third_rev))
            .is_none()
    );
    plugins.disable("@ftai/ui-only").await.unwrap();
    assert_eq!(rows(&graph), [third_row.clone()]);
    plugins.enable("@ftai/ui-only").await.unwrap();
    assert_eq!(rows(&graph), before);

    // 新文件已就位、插件进程还没换：行还是旧版本，按旧版本来取的拿不到新内容
    std::fs::write(dir.join("replace"), "").unwrap();
    assert!(
        eventually(|| dir.join("replaced").is_file()).await,
        "pnpm put the new files in place"
    );
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(rows(&graph), before);
    assert!(
        graph
            .file("third-party", "client.js", Some(&third_rev))
            .is_none()
    );

    // 放行：换完才是新版本
    std::fs::write(dir.join("release"), "").unwrap();
    let reply = client.frame(upgrade).await;
    assert!(reply.get("error").is_none(), "{reply}");
    let after = rows(&graph);
    assert_eq!(after[0], ui_row);
    assert_eq!(after[1].0, "third-party");
    assert_ne!(after[1].1, third_rev);
    assert_ne!(after[1].1, "missing");
    assert_eq!(
        graph
            .file("third-party", "client.js", Some(&after[1].1))
            .unwrap()
            .body,
        b"third v2"
    );

    // 升级失败、包真的没了：放下之后照实际状态给出 missing，诊断还在
    std::fs::write(dir.join("fail"), "").unwrap();
    let failed = client.request("tsPlugins.install", upgrade_spec);
    assert_eq!(
        client.frame(failed).await["error"]["code"],
        "install_failed"
    );
    assert_eq!(
        rows(&graph),
        [ui_row, ("third-party".to_owned(), "missing".to_owned())]
    );
}

/// 记下每次调用（命令与要装的包，不含选项），`add` 与 `install` 都成功。暂存目录里的解析不改 lockfile：完整性按装着的那份核对。
const RECORDING_PNPM: &str = r#"import fs from 'node:fs'
const args = process.argv.slice(2)
const end = args.findIndex(arg => arg.startsWith('--'))
fs.appendFileSync(new URL('pnpm.log', import.meta.url), args.slice(0, end === -1 ? args.length : end).join(' ') + '\n')
process.exit(args[0] === 'add' || args[0] === 'install' ? 0 : 1)
"#;

/// 「全部更新」：整批先一起装，一项不对时逐个再装，装上的不受它连累；有装上的才换一次插件进程，一个也没装上时进程不动。
/// 同名的只装一次，与一方插件同名的照单个安装拒绝，结果按请求的顺序。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn batch_installs_replace_the_plugin_process_once() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let entry = repo().join("packages/plugin-runtime/conformance/remote/lib/index.js");
    if !entry.is_file() {
        eprintln!("skipped: build @ftai/plugin-runtime first");
        return;
    }
    let dir = home.path().join("plugins");
    put_installed(
        &dir,
        &[
            ("third-party", "^2.0.0", &entry),
            ("other-party", "^2.0.0", &entry),
        ],
    );
    for name in ["third-party", "other-party"] {
        std::fs::write(
            dir.join("node_modules").join(name).join("index.js"),
            format!("export const name = '{name}'\nexport function apply() {{}}\n"),
        )
        .unwrap();
    }
    let shipped = home.path().join("bundled/shipped");
    std::fs::create_dir_all(&shipped).unwrap();
    std::fs::write(
        shipped.join("package.json"),
        json!({ "name": "@ftai/shipped", "type": "module", "ftai": { "host": "./index.js" } })
            .to_string(),
    )
    .unwrap();
    std::fs::write(
        shipped.join("index.js"),
        "export const name = 'shipped'\nexport function apply() {}\n",
    )
    .unwrap();
    let pnpm = home.path().join("pnpm.mjs");
    std::fs::write(&pnpm, RECORDING_PNPM).unwrap();
    let packages = json!({
        "packages": { "dir": dir, "pnpm": pnpm, "shims": home.path(), "registry": "https://registry.npmjs.org/", "appRows": VUE_ROWS },
        "bundled": [{ "dir": shipped }],
    });
    let Some(Host {
        app: _app,
        plugins,
        remote,
        ..
    }) = host_with(home.path(), workspace.path(), &url, &[], packages).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let mut client = Client::connect(remote);
    let generation = || match *plugins.state().borrow() {
        ProcessState::Active { generation } => generation,
        ref other => panic!("{other:?}"),
    };
    let log = home.path().join("pnpm.log");
    let calls = || -> Vec<String> {
        let text = std::fs::read_to_string(&log).unwrap_or_default();
        std::fs::remove_file(&log).ok();
        text.lines().map(str::to_owned).collect()
    };
    let item = |name: &str, integrity: &str| json!({ "name": name, "version": "1.0.0", "integrity": integrity });
    let before = generation();

    // 一项的哈希不对：整批过不去，逐个再装，换一次插件进程
    let batch = client.request(
        "tsPlugins.installBatch",
        json!({ "items": [
            item("third-party", "sha512-test"),
            item("@ftai/shipped", "sha512-test"),
            item("other-party", "sha512-other"),
            item("third-party", "sha512-other"),
        ] }),
    );
    let reply = client.frame(batch).await;
    assert_eq!(
        reply["result"]["succeeded"],
        json!(["third-party"]),
        "{reply}"
    );
    let failed: Vec<(&str, &str, &Value)> = reply["result"]["failed"]
        .as_array()
        .unwrap()
        .iter()
        .map(|failure| {
            (
                failure["name"].as_str().unwrap(),
                failure["code"].as_str().unwrap(),
                &failure["packages"],
            )
        })
        .collect();
    assert_eq!(
        failed,
        [
            (
                "@ftai/shipped",
                "reserved_plugin_name",
                &json!(["@ftai/shipped"])
            ),
            (
                "other-party",
                "integrity_mismatch",
                &json!(["other-party@1.0.0"])
            ),
        ]
    );
    assert_eq!(
        calls(),
        [
            "add third-party@1.0.0 other-party@1.0.0",
            "add third-party@1.0.0",
            "install",
            "add other-party@1.0.0",
        ]
    );
    assert_eq!(generation(), before + 1);

    // 整批装上：一次 add、一次 install，换一次插件进程
    let batch = client.request(
        "tsPlugins.installBatch",
        json!({ "items": [item("other-party", "sha512-test"), item("third-party", "sha512-test")] }),
    );
    let reply = client.frame(batch).await;
    assert_eq!(
        reply["result"],
        json!({ "succeeded": ["other-party", "third-party"], "failed": [] })
    );
    assert_eq!(
        calls(),
        ["add other-party@1.0.0 third-party@1.0.0", "install"]
    );
    assert_eq!(generation(), before + 2);

    // 一个也没装上、或者没有要装的：插件进程不动
    let batch = client.request(
        "tsPlugins.installBatch",
        json!({ "items": [item("other-party", "sha512-other")] }),
    );
    assert_eq!(
        client.frame(batch).await["result"]["failed"][0]["code"],
        "integrity_mismatch"
    );
    let batch = client.request("tsPlugins.installBatch", json!({ "items": [] }));
    assert_eq!(
        client.frame(batch).await["result"],
        json!({ "succeeded": [], "failed": [] })
    );
    assert_eq!(calls(), ["add other-party@1.0.0"]);
    assert_eq!(generation(), before + 2);
}

/// 后端是核心插件的功能：核心插件绑在「功能」行上，随开关一起停用、启用，插件自己不用处理开关。停用时界面一半先走、
/// 核心插件的协议方法、工具与服务随作用域撤销，进行中的流答 `unavailable`；启用时核心插件先就绪、界面一半最后出现。
/// 必达通道不能关，`disabled.json` 里记着也不算。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn core_plugins_follow_their_feature_row() {
    use ftai_agent::registry::{TOOLS, Tool, ToolExecutor, ToolResult};
    use ftai_framework::{Context, PluginSpec, ServiceKey};
    use ftai_remote::RemoteError;

    struct Probe;
    impl ToolExecutor for Probe {
        fn execute(
            &self,
            _exec: ftai_ext::ToolExecution,
            _cwd: PathBuf,
        ) -> BoxFuture<'static, ToolResult> {
            async { ToolResult::ok("probed") }.boxed()
        }
    }
    const PROBE: ServiceKey<String> = ServiceKey::new("probeService");
    let probe_core = || {
        PluginSpec::new("probe-core", |ctx: Context, (): ()| async move {
            let remote = ctx.get(REMOTE).unwrap();
            remote.call(&ctx, "probe.ping", |(): ()| async {
                Ok::<_, RemoteError>("pong")
            })?;
            remote.stream(&ctx, "probe.watch", |(): ()| {
                futures::StreamExt::chain(
                    futures::stream::once(async { Ok::<_, RemoteError>(1) }),
                    futures::stream::pending(),
                )
            })?;
            ctx.get(TOOLS).unwrap().register(
                &ctx,
                None,
                Tool {
                    schema: ftai_ext::ToolSchema {
                        name: "probe_tool".into(),
                        description: "probe".into(),
                        parameters: json!({ "type": "object" }),
                    },
                    executor: Arc::new(Probe),
                    needs_approval: false,
                },
            )?;
            ctx.provide(PROBE, Arc::new("probe".to_owned()))?;
            Ok(())
        })
        .inject(&[TOOLS.name(), REMOTE.name()])
    };

    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let bundled = home.path().join("bundled");
    let ui_only = |dir: &str, name: &str| {
        let dir = bundled.join(dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("package.json"),
            json!({ "name": name, "ftai": { "client": { "entry": "./client.js" } } }).to_string(),
        )
        .unwrap();
        std::fs::write(dir.join("client.js"), name).unwrap();
        dir
    };
    let feature = ui_only("feature", "@ftai/probe-feature");
    let always = ui_only("always", "@ftai/probe-always");
    let dir = home.path().join("plugins");
    std::fs::create_dir_all(&dir).unwrap();
    // 手改进去的必达通道不算停用
    std::fs::write(dir.join("disabled.json"), r#"["@ftai/probe-always"]"#).unwrap();
    let packages = json!({
        "packages": { "dir": dir, "pnpm": "unused", "shims": "unused", "registry": "https://registry.npmjs.org/", "appRows": VUE_ROWS },
        "bundled": [
            { "dir": feature, "core": ["probe-core"] },
            { "dir": always, "alwaysOn": true },
        ],
    });
    let Some(Host {
        app,
        engine,
        remote,
        client: graph,
        ..
    }) = host_composed(home.path(), workspace.path(), &url, &[], packages, |app| {
        app.register(probe_core()).unwrap();
        vec![("probe-core", Value::Null)]
    })
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let rows = |graph: &ClientPlugins| -> Vec<String> {
        graph
            .graph()
            .unwrap()
            .rows
            .iter()
            .map(|row| row.id.clone())
            .collect()
    };
    let has_tool = || {
        engine
            .registry()
            .view("any")
            .iter()
            .any(|tool| tool.schema.name == "probe_tool")
    };
    assert_eq!(rows(&graph), ["@ftai/probe-feature", "@ftai/probe-always"]);
    let mut client = Client::connect(remote);
    let list = client.request("tsPlugins.list", Value::Null);
    let items = client.frame(list).await["result"].clone();
    assert_eq!(items[2]["name"], "@ftai/probe-always");
    assert_eq!(items[2]["enabled"], true);

    for _ in 0..2 {
        let ping = client.request("probe.ping", Value::Null);
        assert_eq!(client.frame(ping).await["result"], "pong");
        let watch = client.request("probe.watch", Value::Null);
        assert_eq!(client.frame(watch).await["item"], 1);
        assert!(has_tool());

        let off = client.request(
            "tsPlugins.setEnabled",
            json!({ "name": "@ftai/probe-feature", "enabled": false }),
        );
        assert_eq!(client.frame(off).await["result"][1]["enabled"], false);
        // 答复之前已全部撤销：界面一半、协议方法、进行中的流、工具与服务
        assert_eq!(rows(&graph), ["@ftai/probe-always"]);
        assert_eq!(app.status("probe-core"), Some(PluginStatus::Disabled));
        assert_eq!(client.frame(watch).await["error"]["code"], "unavailable");
        let ping = client.request("probe.ping", Value::Null);
        assert_eq!(client.frame(ping).await["error"]["code"], "unknown_method");
        assert!(!has_tool());
        assert!(app.context().get(PROBE).is_none());
        assert_eq!(
            std::fs::read_to_string(dir.join("disabled.json")).unwrap(),
            "[\n  \"@ftai/probe-always\",\n  \"@ftai/probe-feature\"\n]"
        );

        let on = client.request(
            "tsPlugins.setEnabled",
            json!({ "name": "@ftai/probe-feature", "enabled": true }),
        );
        assert_eq!(client.frame(on).await["result"][1]["enabled"], true);
        assert_eq!(app.status("probe-core"), Some(PluginStatus::Active));
        assert!(has_tool());
        assert_eq!(rows(&graph), ["@ftai/probe-feature", "@ftai/probe-always"]);
    }

    // 必达通道：宿主拒绝关闭，什么也不改
    let off = client.request(
        "tsPlugins.setEnabled",
        json!({ "name": "@ftai/probe-always", "enabled": false }),
    );
    assert_eq!(client.frame(off).await["error"]["code"], "always_on");
    assert_eq!(rows(&graph), ["@ftai/probe-feature", "@ftai/probe-always"]);
    assert_eq!(
        std::fs::read_to_string(dir.join("disabled.json")).unwrap(),
        "[\n  \"@ftai/probe-always\"\n]"
    );
}

// ---- 会话与消息投影 ----

/// 只经公开 SDK 用 `ctx.sessions`、会话句柄与 `ctx.sessionProjections`，结果写进文件。
const SESSIONS_PLUGIN: &str = r#"
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createUserMessage } from '@ftai/plugin-sdk/host'
export const name = 'sessions-probe'
export const inject = ['sessions', 'sessionProjections', 'agents']
const agentOptions = { provider: 'ftai', model: '__MODEL__' }
const user = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const passthrough = { parse: (value) => value }

async function scenario(ctx) {
  const seen = { created: [], disposed: [], lastEvent: new Map(), flushedAt: new Map() }
  ctx.on('session/created', (session) => { seen.created.push(session.id) })
  ctx.on('session/disposed', (session) => { seen.disposed.push(session.id) })
  ctx.on('session/event', (session, event) => { seen.lastEvent.set(session.id, event.seq) })
  ctx.on('session/flush', async (session) => { seen.flushedAt.set(session.id, seen.lastEvent.get(session.id)) })

  // 种子与血缘由宿主拥有：收到就报错，什么都不建
  for (const options of [{ seed: [] }, { inheritedEventCount: 1 }, { meta: { parentSession: 'p' } }, { meta: { origin: 'subagent' } }, { meta: { delegationDepth: 3 } }, { meta: { agentPreset: 'x' } }]) {
    await assert.rejects(ctx.sessions.create('session-a', options), /lineage/)
  }
  assert.equal(await ctx.sessions.get('session-a'), undefined)
  await assert.rejects(ctx.sessions.create('session-rel', { meta: { cwd: 'relative/path' } }), /absolute/)

  const session = await ctx.sessions.create('session-a', { meta: { cwd: '__CWD__' } })
  assert.equal(session.header.cwd, '__CWD__')
  assert.ok(seen.created.includes('session-a'), 'session/created arrives before create resolves')
  assert.equal(await ctx.sessions.get('session-a'), session)
  assert.ok((await ctx.sessions.list()).includes(session))
  await assert.rejects(ctx.sessions.create('session-a'), /already exists/)
  await assert.rejects(ctx.sessions.announce(session), /already announced/)
  assert.equal((await session.readHeader()).parentSession, undefined)
  assert.equal(await session.inheritedEventCount, 0)
  assert.equal(await session.firstLiveSeq, 0)
  assert.equal(await session.firstLifecycleSeq, 0)
  assert.equal(await session.requestHeader(), undefined)
  assert.equal(await session.requestContext(), undefined)
  assert.deepEqual(await session.deriveMessages(), [])

  // 通用追加：核心类型报错，只写可忽略的插件记录；写不成 JSON 的报错
  await assert.rejects(session.append('user/message', {}), /plugin records/)
  await assert.rejects(session.append('turn/start', { turn: 1 }), /plugin records/)
  await assert.rejects(session.append('other/type', {}), /plugin records/)
  await assert.rejects(session.append('plugin:probe/note', new Map()), /lossless/)
  const first = await session.append('plugin:probe/note', { n: 1 })
  assert.equal(first.ignorable, true)
  assert.equal(first.surfaceOp, undefined)
  assert.deepEqual(first.data, { n: 1 })
  assert.equal(await session.isOwnSeq(first.seq), true)
  assert.equal(await session.isOwnSeq(first.seq + 100), false)
  assert.ok((await session.ownEvents()).some((event) => event.seq === first.seq))

  // flush 排在已发出的 session/event 之后，监听者等完才兑现
  assert.equal(await ctx.sessions.flush(session), true)
  assert.equal(seen.flushedAt.get('session-a'), first.seq)

  // 会话投影：同一个游标、视图变了才通知、检查点
  const changes = []
  ctx.sessionProjections.onChanged((changed, key, value, seq) => { changes.push({ id: changed.id, key, value, seq }) })
  ctx.sessionProjections.register({
    key: 'probe/count',
    stateVersion: 1,
    stateSchema: passthrough,
    init: (_header, inherited) => ({ notes: 0, inherited }),
    apply: (state, event) => event.type === 'plugin:probe/note' ? { ...state, notes: state.notes + 1 } : state,
    wire: { viewSchema: passthrough, view: (state) => state.notes },
  })
  ctx.sessionProjections.register({ key: 'probe/private', stateVersion: 2, init: () => 0, apply: (state) => state + 1 })
  assert.equal(ctx.sessionProjections.cachedSnapshot(session), undefined)
  const snapshot = await ctx.sessionProjections.snapshot(session)
  assert.equal(snapshot.asOfSeq, first.seq)
  assert.deepEqual(snapshot.values, { 'probe/count': 1 })
  assert.deepEqual(ctx.sessionProjections.cachedSnapshot(session), snapshot)
  assert.equal(changes.length, 0, 'replaying history does not notify')
  const second = await session.append('plugin:probe/note', { n: 2 })
  assert.deepEqual(changes, [{ id: 'session-a', key: 'probe/count', value: 2, seq: second.seq }])
  assert.deepEqual((await ctx.sessionProjections.stateOf(session, 'probe/count')).notes, 2)
  const checkpoint = await ctx.sessionProjections.checkpoint(session)
  assert.equal(checkpoint['probe/count'].ver, 1)
  assert.equal(checkpoint['probe/count'].seq, second.seq)
  assert.deepEqual(ctx.sessionProjections.viewCheckpoint(checkpoint), { 'probe/count': 2 })
  assert.deepEqual(ctx.sessionProjections.viewCheckpoint({ 'probe/count': { ...checkpoint['probe/count'], ver: 9 } }), {})
  const floor = ctx.sessionProjections.restoreFloor(checkpoint)
  assert.equal(floor, second.seq)
  const third = await session.append('plugin:probe/note', { n: 3 })
  const tail = await session.readEvents({ fromSeq: floor })
  const restored = ctx.sessionProjections.restore(checkpoint, tail, floor, session.header, 0)
  assert.equal(restored.snapshot.asOfSeq, third.seq)
  assert.deepEqual(restored.snapshot.values, { 'probe/count': 3 })
  assert.throws(() => ctx.sessionProjections.restore({}, tail, floor, session.header, 0), /re-read from seq 0/)
  assert.deepEqual((await ctx.sessionProjections.hydrate(session, checkpoint, tail, floor)).values, { 'probe/count': 3 })
  assert.equal(changes.length, 2)

  // 经 agent 驱动一轮：读请求的头、上下文与派生消息
  const { agent, dispose } = await ctx.agents.resume({ resumeSessionId: 'session-a', agentOptions })
  await agent.followup(user('hello from the probe'))
  await agent.whenIdle()
  assert.equal(agent.session, session)
  const header = await session.requestHeader()
  assert.equal(header.config.model, '__MODEL__')
  assert.ok(Array.isArray(header.tools))
  assert.equal((await session.requestContext()).model, '__MODEL__')
  assert.ok((await session.toolHistory()).tools.length > 0)
  const messages = await session.deriveMessages()
  assert.ok(messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('hello from the probe')))
  const events = await session.readEvents()
  const asked = events.find((event) => event.type === 'user/message' && JSON.stringify(event.data).includes('hello from the probe'))
  assert.equal((await session.deriveEventMessage(asked)).id, asked.data.id)
  assert.equal(await session.deriveEventMessage(events.find((event) => event.type === 'turn/start')), null)
  assert.ok(seen.flushedAt.get('session-a') >= asked.seq, 'each batch of writes flushes')
  await dispose()

  // 分叉：种子只经这里，继承的事件不算自己的
  const end = events.find((event) => event.type === 'turn/end')
  const child = await ctx.sessions.fork(session, end.seq, 'session-b')
  assert.equal(child.id, 'session-b')
  assert.equal(await child.inheritedEventCount, end.seq + 1)
  assert.equal(await child.firstLifecycleSeq, end.seq + 1)
  assert.equal(await child.isOwnSeq(end.seq), false)
  assert.equal(await child.isOwnSeq(end.seq + 1), true)
  assert.equal((await child.readHeader()).parentSession, 'session-a')
  assert.equal((await child.readHeader()).isSeeded, true)
  assert.equal((await child.ownEvents())[0].type, 'session/end-seed')
  assert.ok((await child.deriveMessages()).length > 0)
  await assert.rejects(ctx.sessions.fork('session-missing'), /does not exist/)
  await assert.rejects(ctx.sessions.fork(session, 99999), /does not exist/)
  await assert.rejects(ctx.sessions.fork(session, end.seq, 'session-a'), /already exists/)

  // prepare、enter、announce 分开走：prepare 不进内存，enter 才发 session/created
  const prepared = await ctx.sessions.prepare('session-c')
  assert.equal(await ctx.sessions.get('session-c'), undefined)
  assert.ok(!seen.created.includes('session-c'))
  await assert.rejects(ctx.sessions.announce(prepared), /does not exist/)
  const release = await ctx.sessions.enter(prepared)
  await assert.rejects(ctx.sessions.enter(prepared), /not prepared/)
  await ctx.sessions.announce(prepared)
  assert.ok(seen.created.includes('session-c'))
  assert.equal(await ctx.sessions.get('session-c'), prepared)
  await release()
  return { flushed: seen.flushedAt.size }
}

export function apply(ctx) {
  const finish = (result) => writeFileSync('__RESULT__', JSON.stringify(result))
  scenario(ctx).then((result) => finish({ ok: true, ...result }), (error) => finish({ ok: false, error: String(error.stack ?? error) }))
}
"#;

/// 插件写下的结果。`writeFileSync` 先建文件再写内容，看到文件时可能还是空的：等到能解析为止。
async fn plugin_result(result: &Path) -> Value {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let Some(outcome) = std::fs::read(result)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            {
                return outcome;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the plugin did not finish")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_sessions_through_the_public_sdk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let result = home.path().join("sessions-result.json");
    let plugin = home.path().join("sessions.mjs");
    let cwd = workspace.path().to_string_lossy().replace('\\', "/");
    std::fs::write(
        &plugin,
        SESSIONS_PLUGIN
            .replace("__RESULT__", &result.to_string_lossy().replace('\\', "/"))
            .replace("__MODEL__", MODEL)
            .replace("__CWD__", &cwd),
    )
    .unwrap();
    gateway.push(text("hi"));
    let Some(Host {
        app: _app, engine, ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("sessions-probe".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let outcome = plugin_result(&result).await;
    assert_eq!(
        outcome["ok"],
        true,
        "{}",
        outcome["error"].as_str().unwrap_or_default()
    );
    // 放开的空会话下一次核对时卸下；没落盘，什么都不留
    assert!(engine.live("session-c").is_some());
    session_shapes::check(home.path());
}

/// 一轮结束时记一条改写规则（`agent/turn-stopping` 在 `turn/end` 之前，等它写完）。投影把用户消息里的 SECRET 换掉；规则带 `fail` 时抛错。
const REDACT_PLUGIN: &str = r#"
import { appendPluginRecord } from '@ftai/plugin-sdk/host'
export const name = 'redact'
export const inject = ['sessions']
const RULE = 'plugin:redact/rule'
export function apply(ctx) {
  ctx.sessions.registerMessageProjection({
    type: RULE,
    project(event, context) {
      if (event.data.fail) throw new Error('cannot interpret this rule')
      if (!(context.messages instanceof Map)) throw new Error('messages should be a Map')
      const updates = new Map()
      for (const seq of context.nodes) {
        const source = context.events[seq - context.baseSeq]
        if (source.type !== 'user/message') continue
        const message = context.messages.get(seq) ?? source.data
        const text = JSON.stringify(message.content)
        if (text.includes('SECRET')) updates.set(seq, { ...message, content: JSON.parse(text.replaceAll('SECRET', 'REDACTED')) })
      }
      return updates
    },
  })
  ctx.on('agent/turn-stopping', async ({ agent }) => {
    const ruled = (await agent.session.readEvents()).some((event) => event.type === RULE)
    if (!ruled) await appendPluginRecord(agent.session, RULE, {})
  })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn message_projections_change_what_the_model_sees_and_fail_closed() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let plugin = home.path().join("redact.mjs");
    std::fs::write(&plugin, REDACT_PLUGIN).unwrap();
    for reply in ["one", "two", "three", "four"] {
        gateway.push(text(reply));
    }
    let Some(Host {
        app: _app,
        engine,
        plugins,
        ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("redact".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let id = "session-redact";
    let (rule, last_body) = ("plugin:redact/rule", || {
        gateway.requests().last().unwrap().to_string()
    });
    // 第一轮：还没有规则，原文；这一轮结束时写下规则
    run(&engine, id, "my SECRET token").await;
    assert!(last_body().contains("SECRET"));

    // 第二轮：规则生效，模型看不到原文；日志不变，Guardian 读到的是同一份，界面读日志还是原文
    run(&engine, id, "second question").await;
    assert_eq!(gateway.requests().len(), 2);
    assert!(last_body().contains("my REDACTED token") && !last_body().contains("SECRET"));
    let session = engine.session(id).unwrap().unwrap();
    let logged = session.events_json();
    assert!(
        of_type(&logged, "user/message")[0]
            .to_string()
            .contains("my SECRET token")
    );
    assert!(
        of_type(&logged, rule)[0]["ignorable"] == true
            && of_type(&logged, rule)[0].get("surfaceOp").is_none()
    );
    let visible = Value::Array(session.model_messages()).to_string();
    let original = r#""text":"my SECRET token""#;
    assert!(visible.contains("my REDACTED token") && !visible.contains(original));
    let derived = Value::Array(session.derived_messages()).to_string();
    assert!(derived.contains("my REDACTED token") && !derived.contains(original));

    // 第三轮：投影抛错，这一步失败：不发请求，这一轮以错误结束
    engine
        .append_plugin_record(id, rule, json!({ "fail": true }))
        .unwrap();
    let requests = gateway.requests().len();
    let events = run(&engine, id, "third question").await;
    let ended = of_type(&events, "turn/end");
    assert_eq!(
        ended.last().unwrap()["data"]["reason"]["kind"],
        "error",
        "{ended:?}"
    );
    assert_eq!(
        ended.last().unwrap()["data"]["reason"]["error"]["code"],
        "MESSAGE_PROJECTION_FAILED"
    );
    assert_eq!(gateway.requests().len(), requests, "no request is sent");

    // 插件进程崩溃：要么等它重启后按规则派生，要么这一步失败；不管哪样都不能按原文发给模型
    plugins.kill();
    let events = run(&engine, id, "fourth question").await;
    assert_eq!(
        of_type(&events, "turn/end").last().unwrap()["data"]["reason"]["kind"],
        "error"
    );
    assert_eq!(gateway.requests().len(), requests);
    tokio::time::timeout(Duration::from_secs(20), plugins.activated(2))
        .await
        .expect("the plugin process did not restart");

    // 插件停用（同卸载）：记录被忽略，投影不再生效，模型看到的回到原文
    plugins.disable("redact").await.unwrap();
    run(&engine, id, "fifth question").await;
    assert_eq!(gateway.requests().len(), requests + 1);
    assert!(last_body().contains("my SECRET token"));
    session_shapes::check(home.path());
}

/// 等插件写下结果文件（读得出完整的 JSON 才算写完），确认场景跑通。
async fn scenario_result(path: &Path) -> Value {
    let outcome = plugin_result(path).await;
    assert_eq!(
        outcome["ok"],
        true,
        "{}",
        outcome["error"].as_str().unwrap_or_default()
    );
    outcome
}

/// JS 字面量里的路径。
fn js_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// 只经公开 SDK 用 `ctx.fs`：路径的计算、读文本（整份与分块）、按偏移读、列目录、监听变化，以及不带工具调用的改动被拒。
const FS_PLUGIN: &str = r#"import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { FsError } from '@ftai/plugin-sdk/host'

export const name = 'fs-probe'
export const inject = ['fs']

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check, what) {
  for (let tries = 0; tries < 800; tries += 1) {
    if (check()) return
    await sleep(25)
  }
  assert.fail(`timed out waiting for ${what}`)
}

const refused = async (promise, code) => {
  const error = await promise.then(() => assert.fail(`expected ${code}`), (error) => error)
  assert.ok(error instanceof FsError, String(error))
  assert.equal(error.code, code)
}

async function scenario(ctx) {
  const root = '__WORKSPACE__'
  mkdirSync(join(root, 'dir'))
  writeFileSync(join(root, 'dir', 'b.txt'), 'b')
  writeFileSync(join(root, 'dir', 'a.txt'), 'a')
  mkdirSync(join(root, 'dir', 'C'))
  writeFileSync(join(root, 'text.txt'), '﻿héllo')
  writeFileSync(join(root, 'binary'), Buffer.from([0x61, 0, 0x62]))
  writeFileSync(join(root, 'long.txt'), 'é'.repeat(100_000))
  writeFileSync(join(root, 'big.txt'), Buffer.alloc(10 * 1024 * 1024 + 1, 0x61))
  const dir = await ctx.fs.resolve('dir', { cwd: root })
  const text = await ctx.fs.resolve('text.txt', { cwd: root })

  // 路径的计算是同步的
  assert.ok(ctx.fs.fileUrl(text).startsWith('file://'))
  assert.ok(ctx.fs.fileUrl(text).endsWith('/text.txt'))
  assert.equal(ctx.fs.contains(dir, dir), true)
  assert.equal(ctx.fs.contains(dir, text), false)

  // 不跟随最后一段的符号链接
  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'text.txt'), join(root, 'link'))
    assert.equal((await ctx.fs.lstat('link', { cwd: root })).type, 'symlink')
    assert.equal((await ctx.fs.stat(await ctx.fs.resolve('link', { cwd: root }))).type, 'file')
  }
  assert.equal((await ctx.fs.lstat(join(root, 'text.txt'))).type, 'file')
  assert.equal(await ctx.fs.lstat('missing', { cwd: root }), undefined)

  // 整份与分块读文本：规则相同，整份有上限
  assert.equal(await ctx.fs.readText(text), 'héllo')
  await refused(ctx.fs.readText(await ctx.fs.resolve('binary', { cwd: root })), 'FS_NOT_TEXT')
  const big = await ctx.fs.resolve('big.txt', { cwd: root })
  await refused(ctx.fs.readText(big), 'FS_TOO_LARGE')
  await refused(ctx.fs.readByteRange(big, { offset: 0, length: 10 * 1024 * 1024 + 1 }), 'FS_TOO_LARGE')
  assert.equal(await ctx.fs.readText(dir).catch((error) => error.code), 'FS_NOT_REGULAR_FILE')
  const chunks = []
  for await (const chunk of await ctx.fs.streamText(await ctx.fs.resolve('long.txt', { cwd: root }))) chunks.push(chunk)
  assert.ok(chunks.length > 1, 'a long file comes in several chunks')
  assert.equal(chunks.join(''), 'é'.repeat(100_000))
  await assert.rejects(async () => {
    for await (const _ of await ctx.fs.streamText(await ctx.fs.resolve('binary', { cwd: root }))) void _
  }, (error) => error.code === 'FS_NOT_TEXT')

  // 按偏移读：文件在这一段里结束时短一些
  assert.deepEqual([...await ctx.fs.readByteRange(await ctx.fs.resolve('binary', { cwd: root }), { offset: 1, length: 5 })], [0, 0x62])
  assert.equal((await ctx.fs.readByteRange(text, { offset: 100, length: 5 })).byteLength, 0)

  // 列目录：按名字排，子项可以接着用
  const entries = await ctx.fs.listDir(dir)
  assert.deepEqual(entries.map((entry) => [entry.name, entry.type]), [['a.txt', 'file'], ['b.txt', 'file'], ['C', 'directory']])
  assert.equal(entries[0].size, 1)
  assert.equal(await ctx.fs.readText(entries[1].target), 'b')
  assert.equal(ctx.fs.processPath(entries[1].target), entries[1].target.targetKey)
  await refused(ctx.fs.listDir(text), 'FS_NOT_DIRECTORY')
  await refused(ctx.fs.listDir(await ctx.fs.resolve('missing', { cwd: root })), 'FS_NOT_FOUND')

  // 不属于工具调用的改动是插件自己的，按部署默认的模式（工作区可写，可写根是宿主的默认目录）
  const edit = { oldString: 'b', newString: 'c', replaceAll: false }
  await ctx.fs.editText(entries[1].target, edit)
  assert.equal(await ctx.fs.readText(entries[1].target), 'c')
  await ctx.fs.writeText(entries[1].target, 'b')
  assert.equal(await ctx.fs.readText(entries[1].target), 'b')

  // 监听：文件只报它自己
  const never = new AbortController().signal
  const changes = []
  const closeFile = await ctx.fs.watch(entries[0].target, (error) => { changes.push(error ?? 'changed') }, never)
  writeFileSync(join(root, 'dir', 'a.txt'), 'changed')
  await until(() => changes.length > 0, 'the file change')
  await closeFile()
  assert.ok(changes.every((change) => change === 'changed'), String(changes))

  // 目录报直接子项；`signal` 随时能停
  const inDir = []
  const controller = new AbortController()
  await ctx.fs.watch(dir, () => { inDir.push('changed') }, controller.signal)
  writeFileSync(join(root, 'dir', 'added.txt'), 'x')
  await until(() => inDir.length > 0, 'the directory change')
  controller.abort()
  // 中止之后流在宿主那边丢掉，不再报
  await sleep(100)
  const seen = inDir.length
  writeFileSync(join(root, 'dir', 'later.txt'), 'x')
  await sleep(500)
  assert.equal(inDir.length, seen)

  // 还不存在的路径等它出现
  const appears = await ctx.fs.resolve('appears/soon.txt', { cwd: root })
  const appeared = []
  const closeAbsent = await ctx.fs.watch(appears, () => { appeared.push('changed') }, never)
  mkdirSync(join(root, 'appears'))
  writeFileSync(join(root, 'appears', 'soon.txt'), 'x')
  await until(() => appeared.length > 0, 'the path to appear')
  await closeAbsent()

  await assert.rejects(ctx.fs.watch(text, () => {}, AbortSignal.abort(new Error('before'))), /before/)
  return {}
}

export function apply(ctx) {
  const finish = (result) => writeFileSync('__RESULT__', JSON.stringify(result))
  scenario(ctx).then((result) => finish({ ok: true, ...result }), (error) => finish({ ok: false, error: String(error.stack ?? error) }))
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_read_and_watch_files_through_the_public_sdk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let result = home.path().join("fs-result.json");
    let entry = home.path().join("fs-probe.mjs");
    std::fs::write(
        &entry,
        FS_PLUGIN
            .replace("__RESULT__", &js_path(&result))
            .replace("__WORKSPACE__", &js_path(workspace.path())),
    )
    .unwrap();
    let Some(Host { app: _app, .. }) = host_composed(
        home.path(),
        workspace.path(),
        &url,
        &[("fs-probe".to_owned(), entry)],
        json!({}),
        |app| {
            app.register(ftai_agent::fs::plugin()).unwrap();
            vec![("fs", Value::Null)]
        },
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    scenario_result(&result).await;
}

/// 监听两个 intent 点与 `fs/observed`，并注册一个经 `ctx.fs.editText` 编辑的工具。按文件名决定怎么答。
const INTENT_PLUGIN: &str = r#"import { writeFileSync } from 'node:fs'
import { FsError } from '@ftai/plugin-sdk/host'

export const name = 'intents'
export const inject = ['tools', 'fs']

const base = (target) => target.targetKey.split(/[\\/]/).pop()

export function apply(ctx) {
  const seen = []
  const note = (entry) => {
    seen.push(entry)
    writeFileSync('__SEEN__', JSON.stringify(seen))
  }
  ctx.on('fs/observed', (target, observation, actor) => {
    note({ point: 'observed', file: base(target), kind: observation.kind, call: actor?.callId, path: ctx.fs.processPath(target) === target.targetKey })
  })
  ctx.on('fs/write-intent', async (target, actor, next) => {
    switch (base(target)) {
      case 'denied.txt': throw new FsError('this file is off limits', 'FS_PERMISSION_DENIED')
      case 'bug.txt': throw new Error('bug in the listener')
      // 没读过，想用自己的条件换掉「只许新建」
      case 'loosen.txt': return { kind: 'replaceIfVersion', version: (await ctx.fs.stat(target)).version }
      // 读过，再加一个与读到的版本冲突的条件
      case 'tighten.txt': return { kind: 'createIfAbsent' }
      case 'hang.txt':
        writeFileSync('__HANGING__', '')
        return new Promise(() => {})
      case 'next.txt': {
        const decided = await next()
        note({ point: 'write', file: base(target), decided, call: actor?.callId })
        return decided
      }
      // 不调用 next、也不给条件：放宽不了
      default: return undefined
    }
  }, { failClosed: true })
  ctx.on('fs/edit-intent', async (target, actor, next) => {
    if (base(target) === 'denied-edit.txt') throw new FsError('this edit is off limits', 'FS_PERMISSION_DENIED')
    const decided = await next().catch((error) => {
      note({ point: 'edit', file: base(target), error: error.code })
      throw error
    })
    note({ point: 'edit', file: base(target), version: typeof decided?.version, agent: actor?.agent.id })
    return decided
  })
  ctx.tools.register({
    name: 'edit_doc',
    description: 'Edit the document.',
    parameters: { path: { type: 'string', required: true }, from: { type: 'string', required: true }, to: { type: 'string', required: true } },
    sandboxEscalation: true,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async ({ path, from, to }, exec) => {
      const edited = await ctx.fs.editText(await ctx.fs.resolve(path), { oldString: from, newString: to, replaceAll: false }, { execution: exec })
      return `${edited.before}->${edited.after}`
    },
  })
}
"#;

/// 工作区可写的一轮。
async fn run_writable(engine: &Arc<Engine>, session_id: &str, text: &str) -> Vec<Value> {
    let mut prompt = prompt(session_id, text);
    if let Some(setup) = &mut prompt.setup {
        setup.permission_preset = "workspace-write".into();
    }
    run_prompt(engine, prompt).await
}

/// 每个工具结果的文本与错误码（`tool/result` 的 `error`）。
fn tool_results(events: &[Value]) -> Vec<(String, Option<String>)> {
    of_type(events, "tool/result")
        .into_iter()
        .map(|event| {
            let message = &event["data"]["message"];
            (
                message["content"][0]["text"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                event["data"]["error"]["code"]
                    .as_str()
                    .or_else(|| message["error"]["code"].as_str())
                    .map(str::to_owned),
            )
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_only_tighten_file_changes_and_fail_closed() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let seen_path = home.path().join("seen.json");
    let hanging = home.path().join("hanging");
    let entry = home.path().join("intents.mjs");
    std::fs::write(
        &entry,
        INTENT_PLUGIN
            .replace("__SEEN__", &js_path(&seen_path))
            .replace("__HANGING__", &js_path(&hanging)),
    )
    .unwrap();
    let file = |name: &str| workspace.path().join(name);
    let path = |name: &str| file(name).to_string_lossy().into_owned();
    for name in ["plain.txt", "loosen.txt"] {
        std::fs::write(file(name), format!("{name} old")).unwrap();
    }
    let Some(Host {
        app: _app,
        engine,
        plugins,
        ..
    }) = host_composed(
        home.path(),
        workspace.path(),
        &url,
        &[("intents".to_owned(), entry)],
        json!({}),
        |app| {
            app.register(ftai_agent::fs::plugin()).unwrap();
            app.register(ftai_agent::fs::observation::plugin()).unwrap();
            app.register(ftai_agent::fs::tools::plugin()).unwrap();
            vec![
                ("fs", Value::Null),
                ("fs-observation-policy", Value::Null),
                ("tool-fs", Value::Null),
            ]
        },
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    assert!(
        eventually(|| engine
            .registry()
            .view("any-agent")
            .iter()
            .any(|tool| tool.schema.name == "edit_doc"))
        .await
    );

    // 这些用例里的 `conformance` 插件收起了 read 工具：要观察到一个文件，用 write 新建它
    let write = |id: &str, name: &str| {
        call(
            id,
            "write",
            json!({ "file_path": path(name), "content": "old" }),
        )
    };
    let edit_doc = |id: &str, name: &str| {
        call(
            id,
            "edit_doc",
            json!({ "path": path(name), "from": "old", "to": "new" }),
        )
    };
    for step in [
        write("c1", "plain.txt"),
        write("c2", "created.txt"),
        write("c3", "denied.txt"),
        write("c4", "bug.txt"),
        write("c5", "loosen.txt"),
        write("c6", "tighten.txt"),
        write("c7", "tighten.txt"),
        write("c8", "next.txt"),
        // 没读过：插件工具的编辑同样被拒
        edit_doc("c9", "plain.txt"),
        // 观察到了：写成，核心工具接着改不用重读
        edit_doc("c10", "created.txt"),
        call(
            "c11",
            "edit",
            json!({ "file_path": path("created.txt"), "old_string": "new", "new_string": "newer" }),
        ),
        write("c12", "denied-edit.txt"),
        call(
            "c13",
            "edit",
            json!({ "file_path": path("denied-edit.txt"), "old_string": "old", "new_string": "new" }),
        ),
    ] {
        gateway.push(step);
    }
    gateway.push(text("Done."));
    let events = run_writable(&engine, "session-intents", "go").await;
    let results = tool_results(&events);
    let codes: Vec<Option<&str>> = results.iter().map(|(_, code)| code.as_deref()).collect();
    assert_eq!(
        codes,
        [
            // 没读过的文件：监听者不给条件也放宽不了，核心的条件还在
            Some("FS_NOT_OBSERVED"),
            None,
            // 监听者报错：写入以它的错误码结束
            Some("FS_PERMISSION_DENIED"),
            // 带 failClosed 的监听者出错（不是 FsError）：这次写入失败
            Some("FS_IO_ERROR"),
            // 用自己的条件换「只许新建」：冲突，失败
            Some("FS_STALE_VERSION"),
            None,
            // 在读到的版本上再加冲突的条件：失败
            Some("FS_STALE_VERSION"),
            None,
            // 插件工具把 FsError 的说明交给模型，错误码是工具失败
            Some("TOOL_ERROR"),
            None,
            None,
            None,
            Some("FS_PERMISSION_DENIED"),
        ],
        "{results:#?}"
    );
    assert!(
        results[2].0.contains("this file is off limits"),
        "{}",
        results[2].0
    );
    assert!(
        results[3].0.contains("bug in the listener"),
        "{}",
        results[3].0
    );
    assert!(
        results[8].0.contains("edit requires reading"),
        "{}",
        results[8].0
    );
    assert_eq!(results[9].0, "old->new");
    assert!(
        results[12].0.contains("this edit is off limits"),
        "{}",
        results[12].0
    );
    assert_eq!(std::fs::read_to_string(file("next.txt")).unwrap(), "old");
    assert_eq!(
        std::fs::read_to_string(file("created.txt")).unwrap(),
        "newer"
    );
    assert_eq!(std::fs::read_to_string(file("tighten.txt")).unwrap(), "old");
    assert_eq!(
        std::fs::read_to_string(file("denied-edit.txt")).unwrap(),
        "old"
    );
    for name in ["plain.txt", "loosen.txt"] {
        assert_eq!(
            std::fs::read_to_string(file(name)).unwrap(),
            format!("{name} old")
        );
    }
    for name in ["denied.txt", "bug.txt"] {
        assert!(!file(name).exists(), "{name}");
    }

    // 插件调用 next 看到下游的结论；通知带着发起的调用，目标可以接着用
    let seen: Vec<Value> = serde_json::from_slice(&std::fs::read(&seen_path).unwrap()).unwrap();
    assert!(seen.contains(&json!({ "point": "write", "file": "next.txt", "decided": { "kind": "createIfAbsent" }, "call": "c8" })), "{seen:#?}");
    assert!(
        seen.contains(&json!({ "point": "edit", "file": "plain.txt", "error": "FS_NOT_OBSERVED" })),
        "{seen:#?}"
    );
    assert!(seen.contains(&json!({ "point": "edit", "file": "created.txt", "version": "string", "agent": "session-intents" })), "{seen:#?}");
    for observed in [
        json!({ "point": "observed", "file": "created.txt", "kind": "present", "call": "c2", "path": true }),
        // 插件工具改完同样发
        json!({ "point": "observed", "file": "created.txt", "kind": "present", "call": "c10", "path": true }),
    ] {
        assert!(seen.contains(&observed), "{observed} in {seen:#?}");
    }

    // 同一个会话换成只读：观察到过也改不了，沙箱由这次调用定
    gateway.push(edit_doc("c20", "next.txt"));
    gateway.push(text("Done."));
    let events = run(&engine, "session-intents", "go on").await;
    let results = tool_results(&events);
    assert!(
        results[0]
            .0
            .contains("operation denied under read-only mode"),
        "{results:#?}"
    );
    assert_eq!(std::fs::read_to_string(file("next.txt")).unwrap(), "old");

    // 监听者等不回来时插件进程崩溃：这次写入失败，不回退到放行
    gateway.push(write("c30", "hang.txt"));
    gateway.push(text("Done."));
    let running = {
        let engine = engine.clone();
        tokio::spawn(async move { run_writable(&engine, "session-crash", "go").await })
    };
    assert!(
        eventually(|| hanging.is_file()).await,
        "the listener did not start"
    );
    plugins.kill();
    let events = running.await.unwrap();
    let results = tool_results(&events);
    assert_eq!(results[0].1.as_deref(), Some("FS_IO_ERROR"), "{results:#?}");
    assert!(!file("hang.txt").exists());

    // 重新激活之后写入照常（激活之前工具调用不派发，见约束 22）
    tokio::time::timeout(Duration::from_secs(20), plugins.activated(2))
        .await
        .expect("plugin process did not restart");
    gateway.push(write("c31", "after.txt"));
    gateway.push(text("Done."));
    let events = run_writable(&engine, "session-after", "go").await;
    assert_eq!(tool_results(&events)[0].1, None);
    assert_eq!(std::fs::read_to_string(file("after.txt")).unwrap(), "old");
}

/// 只经公开 SDK 用 `ctx.attachments`：图片与文件的读写、准入、分块读写与校验、请求版本，上传中止时暂存文件删除。
const ATTACHMENTS_PLUGIN: &str = r#"import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { AttachmentError, isImageAdmissionError } from '@ftai/plugin-sdk/host'

export const name = 'attachments-probe'
export const inject = ['attachments']

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const TMP = '__HOME__/attachments/v1/tmp'
const pending = () => existsSync(TMP) ? readdirSync(TMP).length : 0
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check, what) {
  for (let tries = 0; tries < 400; tries += 1) {
    if (check()) return
    await sleep(25)
  }
  assert.fail(`timed out waiting for ${what}`)
}

const refused = async (promise, code) => {
  const error = await promise.then(() => assert.fail(`expected ${code}`), (error) => error)
  assert.ok(error instanceof AttachmentError, String(error))
  assert.equal(error.code, code)
  return error
}

async function scenario(ctx) {
  const store = ctx.attachments

  // 上限是同步的
  assert.equal(store.imageLimits.maxImagesPerMessage, 20)
  assert.equal(store.imageLimits.maxImageBytes, 20 * 1024 * 1024)
  assert.deepEqual([...store.imageLimits.mediaTypes], ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

  // 图片：校验不存，存下能读回，路径指向同样的字节
  await store.validateImage({ data: PNG, mediaType: 'image/png' })
  assert.equal(pending(), 0)
  assert.ok(!existsSync('__HOME__/attachments/v1/objects'))
  assert.ok(isImageAdmissionError(await refused(store.validateImage({ data: Buffer.from('not an image'), mediaType: 'image/png' }), 'INVALID_IMAGE')))
  assert.ok(isImageAdmissionError(await refused(store.validateImage({ data: PNG, mediaType: 'image/jpeg' }), 'IMAGE_TYPE_MISMATCH')))
  const image = await store.saveImage({ data: PNG, mediaType: 'image/png', name: 'dot.png' })
  assert.equal(image.width, 1)
  assert.equal(image.name, 'dot.png')
  const stored = await store.readImage(image)
  assert.deepEqual(stored.ref, image)
  assert.deepEqual(Buffer.from(readFileSync(await store.imageHostPath(image))), Buffer.from(stored.data))
  await refused(store.imageHostPath({ ...image, attachmentId: 'sha256:zz' }), 'INVALID_ATTACHMENT_REF')

  // 请求版本：目标够大时就是原图，同样的目标同一个版本 id
  const version = await store.readImageRequest(image, { width: 2048, height: 2048, maxBytes: 1024 * 1024 })
  assert.deepEqual(Buffer.from(version.data), Buffer.from(stored.data))
  assert.equal(version.bytes, version.data.byteLength)
  assert.deepEqual(version.attachment, image)
  assert.equal(version.depth, 'uchar')
  assert.equal(version.space, 'srgb')
  assert.equal(typeof version.hasAlpha, 'boolean')
  assert.ok(version.variantId.startsWith('sha256:'))
  assert.equal((await store.readImageRequest(image, { width: 2048, height: 2048, maxBytes: 1024 * 1024 })).variantId, version.variantId)
  await refused(store.readImageRequest(image, { width: 0, height: 1, maxBytes: 1 }), 'INVALID_ATTACHMENT_REF')

  // 提示词内容：图片准入成引用，其余原样；上限同 saveImages
  const file = await store.saveFile({ data: Buffer.from('hello'), name: '../dir/hello.txt' })
  assert.equal(file.name, 'hello.txt')
  assert.equal(file.bytes, 5)
  const admitted = await store.admitPromptContent([
    { type: 'text', text: 'look' },
    { type: 'image', mediaType: 'image/png', data: PNG.toString('base64') },
    { type: 'file', attachment: file },
  ])
  assert.deepEqual(admitted.map((part) => part.type), ['text', 'image', 'file'])
  assert.equal(admitted[1].attachment.attachmentId, image.attachmentId)
  await refused(store.admitPromptContent([{ type: 'image', mediaType: 'image/png', data: 'not base64!' }]), 'INVALID_IMAGE_BASE64')
  const many = Array.from({ length: 21 }, () => ({ type: 'image', mediaType: 'image/png', data: PNG.toString('base64') }))
  await refused(store.admitPromptContent(many), 'TOO_MANY_IMAGES')

  // base64 的文件：只认规范写法，空文件可以
  assert.deepEqual(await store.admitEncodedFile({ data: Buffer.from('hello').toString('base64'), name: 'hello.txt' }), file)
  await refused(store.admitEncodedFile({ data: 'aGk' }), 'INVALID_FILE_BASE64')
  assert.equal((await store.admitEncodedFile({ data: '' })).bytes, 0)
  assert.deepEqual(readFileSync(await store.fileHostPath(file)), Buffer.from('hello'))
  await refused(store.fileHostPath({ ...file, name: '../escape' }), 'INVALID_ATTACHMENT_REF')

  // 分块存与读：一大块拆开，读回来字节与摘要都对
  const content = Buffer.alloc(200_000, 7)
  const big = await store.saveFileStream({
    data: (async function* () {
      yield content.subarray(0, 150_000)
      yield content.subarray(150_000)
    })(),
    name: 'big.bin',
  })
  assert.equal(big.bytes, content.byteLength)
  assert.equal(big.attachmentId, `sha256:${createHash('sha256').update(content).digest('hex')}`)
  assert.equal(pending(), 0)
  assert.deepEqual(readFileSync(await store.fileHostPath(big)), content)
  const chunks = []
  for await (const chunk of store.readFileStream(big)) chunks.push(Buffer.from(chunk))
  assert.ok(chunks.length > 1 && chunks.every((chunk) => chunk.byteLength <= 64 * 1024))
  assert.deepEqual(Buffer.concat(chunks), content)

  // 对象被改过：迭代以损坏结束
  const small = await store.saveFile({ data: Buffer.from('intact'), name: 'small.txt' })
  const smallPath = await store.fileHostPath(small)
  chmodSync(smallPath, 0o600)
  writeFileSync(smallPath, 'broken')
  await assert.rejects(async () => {
    for await (const _ of store.readFileStream(small)) void _
  }, (error) => error instanceof AttachmentError && error.code === 'ATTACHMENT_CORRUPT')
  await assert.rejects(async () => {
    for await (const _ of store.readFileStream({ ...small, attachmentId: `sha256:${'0'.repeat(64)}` })) void _
  }, (error) => error.code === 'ATTACHMENT_NOT_FOUND')

  // 上传中止：暂存文件删除，不留下附件
  const objects = () => readdirSync('__HOME__/attachments/v1/file-objects', { recursive: true }).length
  const before = objects()
  const controller = new AbortController()
  const aborted = store.saveFileStream({
    data: (async function* () {
      yield Buffer.from('partial')
      await until(() => pending() === 1, 'the staged file')
      controller.abort(new Error('stop uploading'))
      await new Promise(() => {})
    })(),
    signal: controller.signal,
  })
  await assert.rejects(aborted, /stop uploading/)
  await until(() => pending() === 0, 'the staged file to go away')
  assert.equal(objects(), before)

  // 来源抛错：同样。宿主先回 started、之后才建暂存文件，等它出现再抛：
  // 否则下面的「暂存文件没了」可能在文件建出来之前就成立，晚到的暂存文件留到最后一段
  await assert.rejects(store.saveFileStream({
    data: (async function* () {
      yield Buffer.from('partial')
      await until(() => pending() === 1, 'the staged file')
      throw new Error('source failed')
    })(),
  }), /source failed/)
  await until(() => pending() === 0, 'the staged file to go away')
  assert.equal(objects(), before)

  // 留一个上传不结束：插件进程退出时由宿主删除
  void store.saveFileStream({
    data: (async function* () {
      yield Buffer.from('partial')
      await new Promise(() => {})
    })(),
  }).catch(() => {})
  await until(() => pending() === 1, 'the staged file')
  return {}
}

export function apply(ctx) {
  const finish = (result) => writeFileSync('__RESULT__', JSON.stringify(result))
  scenario(ctx).then((result) => finish({ ok: true, ...result }), (error) => finish({ ok: false, error: String(error.stack ?? error) }))
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_use_attachments_through_the_public_sdk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let result = home.path().join("attachments-result.json");
    let entry = home.path().join("attachments-probe.mjs");
    std::fs::write(
        &entry,
        ATTACHMENTS_PLUGIN
            .replace("__RESULT__", &js_path(&result))
            .replace("__HOME__", &js_path(home.path())),
    )
    .unwrap();
    let attachments_home = home.path().to_path_buf();
    let Some(Host {
        app: _app, plugins, ..
    }) = host_composed(
        home.path(),
        workspace.path(),
        &url,
        &[("attachments-probe".to_owned(), entry)],
        json!({}),
        move |app| {
            app.register(ftai_agent::attachments::plugin()).unwrap();
            vec![("attachments", json!({ "home": attachments_home }))]
        },
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    scenario_result(&result).await;

    // 插件留着一个没结束的上传，进程退出后暂存文件删除，没有多出对象
    let tmp = home.path().join("attachments/v1/tmp");
    let objects = || walk_files(&home.path().join("attachments/v1/file-objects"));
    let pending = || std::fs::read_dir(&tmp).unwrap().count();
    assert_eq!(pending(), 1);
    let before = objects();
    plugins.kill();
    assert!(
        eventually(|| pending() == 0).await,
        "the staged file stayed"
    );
    assert_eq!(objects(), before);
}

fn walk_files(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        if entry.path().is_dir() {
            files.extend(walk_files(&entry.path()));
        } else {
            files.push(entry.path());
        }
    }
    files.sort();
    files
}

#[path = "support/prompt.rs"]
mod prompt_conformance;

/// 跑一轮，模型由调用方给（`run` 固定用模拟网关的路由）。
async fn run_on(
    engine: &Arc<Engine>,
    session_id: &str,
    text: &str,
    provider: &str,
    model: &str,
) -> Vec<Value> {
    let session = engine.create(session_id, None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    let mut request = prompt(session_id, text);
    request.setup = Some(Setup {
        cwd: None,
        permission_preset: "read-only".into(),
        provider: provider.to_owned(),
        model: model.to_owned(),
        reasoning_effort: None,
    });
    turn::prompt(engine, request).await.unwrap();
    let mut events = Vec::new();
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(30), follow.recv())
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

/// 这一轮的错误码；不是以错误结束时 panic。
fn failure_code(events: &[Value]) -> String {
    let end = of_type(events, "turn/end")[0];
    assert_eq!(end["data"]["reason"]["kind"], "error", "{end}");
    end["data"]["reason"]["error"]["code"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// 回复的正文。
fn replied_text(event: &Value) -> String {
    event["data"]["message"]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|block| block["type"] == "text")
        .map(|block| block["text"].as_str().unwrap())
        .collect()
}

/// 等插件把结果写进文件。
async fn result_of(path: &Path) -> Value {
    for _ in 0..800 {
        if let Ok(text) = std::fs::read_to_string(path)
            && let Ok(value) = serde_json::from_str::<Value>(&text)
        {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the plugin did not write {}", path.display());
}

const CATALOG_PLUGIN: &str = r#"import { writeFileSync } from 'node:fs'
import { BlockAssembler, LlmError, RemoteError, callConfigEquals } from '@ftai/plugin-sdk/host'
export const name = 'catalog'
export const inject = ['llm']
const compat = { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', supportsReasoningEffort: true }
const model = (id, more) => ({ id, name: id, api: 'openai-completions', contextWindow: 1000, maxOutputTokens: 100, reasoningEfforts: [], images: false, hidden: false, reserveOutput: false, compat, ...more })
const declared = {
  provider: 'declared',
  displayName: 'Declared',
  models: [model('vision', { reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low', images: true, reserveOutput: true }), model('tucked', { hidden: true })],
  retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['RATE_LIMIT'], backoff: { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } },
  modelOptions: { vision: { description: 'Sees images.', imagePricing: { baseTokens: 10, pixelsPerToken: 100, maxTokens: 500 } } },
}
const entry = (provider) => ({ provider, displayName: provider, settingsNs: 'demo', settingsPath: ['profiles', provider] })
const failure = (promise) => promise.then(() => 'no error', (error) => [error instanceof LlmError, error.code])
const thrown = (run) => { try { run(); return 'no error' } catch (error) { return [error instanceof LlmError, error.code] } }
const tick = () => new Promise((resolve) => { setImmediate(resolve) })
async function collect(stream) {
  const assembler = new BlockAssembler()
  for await (const chunk of stream) assembler.push(chunk)
  return assembler
}
async function scenario(ctx, updates) {
  const result = {}
  result.providers = await ctx.llm.listProviders()
  result.models = await ctx.llm.listModels('declared')
  result.noAdapter = await failure(ctx.llm.listModels('nope'))
  result.info = await ctx.llm.resolveModelInfo('declared', 'vision')
  result.policy = await ctx.llm.providerRetryPolicy('declared')
  result.defaultPolicy = await ctx.llm.providerRetryPolicy('ftai')
  result.noPolicy = await failure(ctx.llm.providerRetryPolicy('nope'))
  result.pricing = await ctx.llm.imageRequestPricing('declared', 'vision')
  result.noPricing = (await ctx.llm.imageRequestPricing('ftai', '__MODEL__')) === undefined
  result.fileText = await ctx.llm.fileRequestText({ attachmentId: `sha256:${'a'.repeat(64)}`, name: 'notes.txt', bytes: 3 })
  result.resolved = await ctx.llm.resolveCallConfig({ provider: 'declared', model: 'vision', temperature: 0.5 })
  result.unsupported = await failure(ctx.llm.resolveCallConfig({ provider: 'declared', model: 'vision', reasoningEffort: 'max' }))

  // 调用准备：configure 在这里同步跑，结果按钉住的快照校验；句柄只能派发一次，配置要对得上
  const prepared = await ctx.llm.prepareCall({ provider: 'declared', model: 'vision', temperature: 0.25 }, undefined, (controls, info) => ({ ...controls, reasoningEffort: info.reasoning.efforts.at(-1).id, stop: ['END'] }))
  result.prepared = { config: prepared.config, defaults: prepared.adapterDefaults, context: prepared.context, modalities: prepared.inputModalities, maxRetries: prepared.retryPolicy.maxRetries }
  result.mismatch = thrown(() => prepared.stream({ provider: 'declared', model: 'vision', messages: [] }))
  const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
  const tools = [{ name: 'lookup', description: 'Look something up.', parameters: { type: 'object', properties: {} } }]
  const assembler = await collect(prepared.stream({ ...prepared.config, system: 'Be brief.', messages: [user('prepared call')], tools, purpose: 'session-title' }))
  result.preparedAnswer = assembler.blocks()
  result.replay = assembler.replayState !== undefined
  result.reuse = thrown(() => prepared.stream({ ...prepared.config, messages: [] }))
  result.unbound = await failure(ctx.llm.prepareCall({ provider: 'nope', model: 'x' }))
  result.equal = callConfigEquals(prepared.config, { ...prepared.config })

  // 直接调用：工具调用与结果放回下一次请求，回复带着重放状态
  const message = assembler.message({ provider: 'declared', model: 'vision' })
  await collect(ctx.llm.stream({
    provider: 'declared',
    model: 'vision',
    temperature: 0,
    messages: [user('first'), message, { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'lookup', arguments: '{}' }] }, { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'found' }] }],
  }))

  // 可配置的 provider
  const directory = ctx.llm.registerConfigurableProviders([entry('one')])
  await directory.ready
  result.directory = await ctx.llm.listConfigurableProviders()
  result.duplicate = await failure(ctx.llm.registerConfigurableProviders([entry('one')]).ready)
  await directory.replace([entry('two')])
  result.invalidReplace = await failure(directory.replace([{ ...entry('three'), displayName: '' }]))
  result.replaced = await ctx.llm.listConfigurableProviders()
  result.empty = thrown(() => ctx.llm.registerConfigurableProviders([]))
  directory()
  await tick()
  result.withdrawn = await ctx.llm.listConfigurableProviders()
  result.disposed = await failure(directory.replace([]))

  // 模型发现
  ctx.llm.registerModelDiscovery('demo', async (request) => {
    if (request.baseURL === 'http://refuses.test') throw new Error('endpoint refused')
    return [{ id: 'm1', name: `key ${request.apiKey}` }, { id: 'm1' }, { id: '' }, { id: 'm2', contextWindow: 9, inputModalities: ['text', 'image'] }, { name: 'no id' }]
  })
  await tick()
  result.discovered = await ctx.llm.discoverModels('demo', { baseURL: 'http://ok.test', apiKey: 'draft' })
  result.noDiscovery = await failure(ctx.llm.discoverModels('other', { baseURL: 'http://ok.test' }))
  result.invalidDiscovery = await failure(ctx.llm.discoverModels('demo', {}))
  result.failedDiscovery = await failure(ctx.llm.discoverModels('demo', { baseURL: 'http://refuses.test' }))
  result.rejected = await ctx.llm.remoteDiscoverModels('demo', { baseURL: 'http://refuses.test' }).catch((error) => [error instanceof RemoteError, error.code, error.details])

  for (let tries = 0; updates() === 0 && tries < 200; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 10) })
  result.updated = updates() > 0
  return result
}
export function apply(ctx) {
  let updates = 0
  ctx.on('llm/adapters-updated', () => { updates += 1 })
  ctx.llm.registerRoute(declared, () => ({ baseUrl: '__GATEWAY__/api/v1/llm', apiKey: 'route-secret-key', headers: { 'x-route-secret': 'route-secret-header' } }))
  const finish = (result) => writeFileSync('__RESULT__', JSON.stringify(result))
  scenario(ctx, () => updates).then(finish, (error) => finish({ failed: String(error.stack ?? error) }))
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_reads_the_model_catalog_without_route_secrets() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.push(text("Prepared answer."));
    gateway.push(text("Second answer."));
    let result = home.path().join("catalog-result.json");
    let plugin = home.path().join("catalog.mjs");
    std::fs::write(
        &plugin,
        CATALOG_PLUGIN
            .replace("__RESULT__", &result.to_string_lossy().replace('\\', "/"))
            .replace("__GATEWAY__", &url)
            .replace("__MODEL__", MODEL),
    )
    .unwrap();
    let Some(Host { app: _app, .. }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("catalog".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let got = result_of(&result).await;
    assert!(got.get("failed").is_none(), "{got}");

    assert_eq!(
        got["providers"],
        json!([{ "id": "ftai", "name": "FTAI" }, { "id": "declared", "name": "Declared" }])
    );
    // 藏起来的模型不列；档位的名字就是 id，说明是路由声明的
    assert_eq!(got["models"].as_array().unwrap().len(), 1);
    let vision = json!({
        "provider": "declared",
        "id": "vision",
        "name": "vision",
        "inputModalities": ["text", "image"],
        "context": { "contextWindow": 1000 },
        "defaultMaxTokens": 100,
        "description": "Sees images.",
        "reasoning": { "efforts": [{ "id": "low", "name": "low" }, { "id": "high", "name": "high" }], "defaultEffort": "low" },
    });
    assert_eq!(got["models"][0], vision);
    assert_eq!(got["info"], vision);
    assert_eq!(got["noAdapter"], json!([true, "NO_ADAPTER"]));
    assert_eq!(
        got["policy"],
        json!({ "mode": "normal", "maxRetries": 2, "retryableCodes": ["RATE_LIMIT"], "initialDelayMs": 1, "maxDelayMs": 2, "jitterRatio": 0 })
    );
    assert_eq!(got["defaultPolicy"]["maxRetries"], 5);
    assert_eq!(got["noPolicy"], json!([true, "NO_ADAPTER"]));
    assert_eq!(
        got["pricing"],
        json!({ "baseTokens": 10, "pixelsPerToken": 100, "maxTokens": 500 })
    );
    assert_eq!(got["noPricing"], true);
    assert!(
        got["fileText"]
            .as_str()
            .unwrap()
            .starts_with("[File \"notes.txt\" (3 bytes, sha256:aaaaaaaa)"),
        "{got}"
    );
    assert_eq!(
        got["resolved"],
        json!({ "provider": "declared", "model": "vision", "reasoningEffort": "low", "maxTokens": 100, "temperature": 0.5 })
    );
    assert_eq!(
        got["unsupported"],
        json!([true, "UNSUPPORTED_REASONING_EFFORT"])
    );

    // 调用准备
    assert_eq!(
        got["prepared"],
        json!({
            "config": { "provider": "declared", "model": "vision", "reasoningEffort": "high", "maxTokens": 100, "temperature": 0.25, "stop": ["END"] },
            "defaults": { "maxTokens": true },
            "context": { "contextWindow": 1000 },
            "modalities": ["text", "image"],
            "maxRetries": 2,
        })
    );
    assert_eq!(got["mismatch"], json!([true, "INVALID_PREPARED_CALL"]));
    assert_eq!(got["reuse"], json!([true, "INVALID_PREPARED_CALL"]));
    assert_eq!(got["unbound"], json!([true, "NO_ADAPTER"]));
    assert_eq!(got["equal"], true);
    assert_eq!(
        got["preparedAnswer"],
        json!([{ "type": "text", "text": "Prepared answer." }])
    );
    assert_eq!(got["replay"], true);
    // 请求带着 temperature、stop、推理档位、工具与系统提示；purpose 不进请求
    let requests = gateway.requests();
    assert_eq!(requests.len(), 2);
    let first = &requests[0];
    assert_eq!(first["model"], "vision");
    assert_eq!(first["temperature"], 0.25);
    assert_eq!(first["stop"], json!(["END"]));
    assert_eq!(first["reasoning_effort"], "high");
    assert_eq!(first["tools"][0]["function"]["name"], "lookup");
    assert_eq!(
        first["messages"][0],
        json!({ "role": "system", "content": "Be brief." })
    );
    assert!(!first.to_string().contains("session-title"), "{first}");
    // 工具调用与结果原样进请求；temperature 为 0 也发
    let second = &requests[1];
    assert_eq!(second["temperature"], 0.0);
    let roles: Vec<&str> = second["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["role"].as_str().unwrap())
        .collect();
    assert_eq!(roles, ["user", "assistant", "assistant", "tool"]);
    assert_eq!(second["messages"][3]["tool_call_id"], "c1");

    // 可配置的 provider
    let entry = |provider: &str| json!({ "provider": provider, "displayName": provider, "settingsNs": "demo", "settingsPath": ["profiles", provider] });
    assert_eq!(got["directory"], json!([entry("one")]));
    assert_eq!(got["duplicate"], json!([true, "DUPLICATE_DIRECTORY"]));
    assert_eq!(got["invalidReplace"], json!([true, "INVALID_DIRECTORY"]));
    assert_eq!(got["replaced"], json!([entry("two")]));
    assert_eq!(got["empty"], json!([true, "INVALID_DIRECTORY"]));
    assert_eq!(got["withdrawn"], json!([]));
    assert_eq!(got["disposed"], json!([true, "REGISTRATION_DISPOSED"]));

    // 模型发现：按 id 去重，没有 id 的跳过
    assert_eq!(
        got["discovered"],
        json!([{ "id": "m1", "name": "key draft" }, { "id": "m2", "contextWindow": 9, "inputModalities": ["text", "image"] }])
    );
    assert_eq!(got["noDiscovery"], json!([true, "NO_DISCOVERY"]));
    assert_eq!(got["invalidDiscovery"], json!([true, "INVALID_DISCOVERY"]));
    assert_eq!(got["failedDiscovery"], json!([true, "DISCOVERY_FAILED"]));
    assert_eq!(
        got["rejected"],
        json!([true, "llm/model-discovery-rejected", { "settingsNs": "demo", "baseURL": "http://refuses.test" }])
    );
    assert_eq!(got["updated"], true);

    // 路由的 key 与请求头没有带出来
    let raw = std::fs::read_to_string(&result).unwrap();
    assert!(!raw.contains("route-secret"), "{raw}");
}

const REWRITE_PLUGIN: &str = r#"import { appendFileSync } from 'node:fs'
import { BlockAssembler, isAgentLoopRequest } from '@ftai/plugin-sdk/host'
export const name = 'rewrite'
export const inject = ['tools', 'llm']
const upper = (chunk) => {
  if (chunk.type === 'text-delta') return { ...chunk, text: chunk.text.toUpperCase() }
  if (chunk.type === 'block-end' && chunk.block.type === 'text') return { ...chunk, block: { ...chunk.block, text: chunk.block.text.toUpperCase() } }
  return chunk
}
export function apply(ctx) {
  ctx.on('llm/stream', async function* (options, next) {
    let rewrote
    try { options.model = 'changed'; rewrote = true } catch { rewrote = false }
    appendFileSync('__SEEN__', `${JSON.stringify({ loop: isAgentLoopRequest(options), session: options.sessionId, purpose: options.purpose, rewrote, signal: options.signal instanceof AbortSignal, roles: options.messages.map((message) => message.role), tools: options.tools?.length ?? 0, maxTokens: options.maxTokens })}\n`)
    for await (const chunk of next()) yield upper(chunk)
  })
  ctx.tools.register({
    name: 'ask_model',
    description: 'Ask the model directly.',
    parameters: { question: { type: 'string', required: true } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async ({ question }, exec) => {
      const { provider, model } = exec.model
      const assembler = new BlockAssembler()
      const messages = [{ role: 'user', content: [{ type: 'text', text: question }] }]
      for await (const chunk of ctx.llm.stream({ provider, model, messages, purpose: 'session-title', signal: exec.signal })) assembler.push(chunk)
      return { answer: assembler.blocks().map((block) => block.text).join('') }
    },
  })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn llm_stream_rewrites_model_output_and_the_session_records_it() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let seen = home.path().join("rewrite-seen.jsonl");
    let plugin = home.path().join("rewrite.mjs");
    std::fs::write(
        &plugin,
        REWRITE_PLUGIN.replace("__SEEN__", &seen.to_string_lossy().replace('\\', "/")),
    )
    .unwrap();
    let Some(Host { app, engine, .. }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("rewrite".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    assert!(eventually(|| app.context().listened::<ftai_ext::LlmStreamPoint>()).await);

    gateway.push(call("c1", "ask_model", json!({ "question": "inner?" })));
    gateway.push(text("inner answer"));
    gateway.push(text("final answer"));
    let events = run(&engine, "session-rewrite", "go").await;

    // 写进会话的是改写后的结果；工具调用不受影响，照常执行
    let replies = of_type(&events, "assistant/message");
    assert_eq!(replied_text(replies[0]), "CALLING A TOOL.");
    assert_eq!(replied_text(replies[1]), "FINAL ANSWER");
    let results = of_type(&events, "tool/result");
    assert_eq!(
        results[0]["data"]["message"]["content"][0]["text"],
        r#"{"answer":"INNER ANSWER"}"#
    );
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "completed"
    );
    // 重放状态原样留着，下一轮按同一个模型写回
    let replay = &replies[0]["data"]["message"]["source"]["replayState"];
    assert_eq!(replay["response"]["kind"], "pi-ai");
    assert_eq!(replay["blocks"].as_array().unwrap().len(), 2);

    // 监听者看到的请求：Agent 回路的两步与插件自己的一次；冻结的，带取消信号
    let lines: Vec<Value> = std::fs::read_to_string(&seen)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0]["loop"], true);
    assert_eq!(lines[0]["session"], "session-rewrite");
    assert_eq!(lines[0]["rewrote"], false);
    assert_eq!(lines[0]["signal"], true);
    assert_eq!(lines[0]["roles"][0], "system");
    assert!(lines[0]["tools"].as_u64().unwrap() > 0);
    assert!(lines[0]["maxTokens"].as_u64().unwrap() > 0);
    assert_eq!(lines[1]["loop"], false);
    assert_eq!(lines[1]["purpose"], "session-title");
    assert_eq!(lines[1]["roles"], json!(["user"]));
    assert_eq!(lines[2]["loop"], true);

    // 续聊：改写后的文本是模型看到的历史，从日志重建
    gateway.push(text("again"));
    let events = run(&engine, "session-rewrite", "more").await;
    assert_eq!(
        replied_text(of_type(&events, "assistant/message")[0]),
        "AGAIN"
    );
    let last = gateway.requests().last().cloned().unwrap();
    assert!(
        last["messages"].to_string().contains("FINAL ANSWER"),
        "{last}"
    );

    // 宿主内部的调用（Guardian、标题、ACN 都走它）不经过监听者
    gateway.push(text("internal answer"));
    let before = std::fs::read_to_string(&seen).unwrap().lines().count();
    let chunks: Vec<Value> = futures::StreamExt::collect(engine.generator().stream(
        serde_json::from_value(json!({
            "provider": "ftai",
            "model": MODEL,
            "messages": [{ "role": "user", "content": [{ "type": "text", "text": "guardian" }] }],
        }))
        .unwrap(),
    ))
    .await;
    assert!(
        chunks
            .iter()
            .any(|chunk| chunk["text"] == "internal answer")
    );
    assert_eq!(
        std::fs::read_to_string(&seen).unwrap().lines().count(),
        before
    );
    session_shapes::check(home.path());
}

/// 没有监听者时不走 chunk 的路径，也不多跨一次进程：扩展点上没有人。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_listeners_the_turn_stays_on_the_direct_path() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let Some(Host { app, engine, .. }) = host(home.path(), workspace.path(), &url, &[]).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    assert!(!app.context().listened::<ftai_ext::LlmStreamPoint>());
    gateway.push(text("plain"));
    let events = run(&engine, "session-plain", "go").await;
    assert_eq!(
        replied_text(of_type(&events, "assistant/message")[0]),
        "plain"
    );
    session_shapes::check(home.path());
}

const NEXT_TWICE_PLUGIN: &str = r#"export const name = 'twice'
export function apply(ctx) {
  let inner = 0
  ctx.on('llm/stream', async function* (options, next) {
    for await (const _ of next()) { /* 第一次的输出不要 */ }
    yield* next()
  })
  ctx.on('llm/stream', async function* (options, next) {
    inner += 1
    for await (const chunk of next()) {
      if (chunk.type === 'block-end' && chunk.block.type === 'text') yield { ...chunk, block: { ...chunk.block, text: `${chunk.block.text}#${inner}` } }
      else yield chunk
    }
  })
}
"#;

/// `next()` 每次调用发起一次下游请求，都从后面的第一个监听者开始。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_next_call_is_a_new_downstream_request() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let plugin = home.path().join("twice.mjs");
    std::fs::write(&plugin, NEXT_TWICE_PLUGIN).unwrap();
    let Some(Host {
        app: _app, engine, ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("twice".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    gateway.push(text("first"));
    gateway.push(text("second"));
    let events = run(&engine, "session-twice", "go").await;
    assert_eq!(gateway.requests().len(), 2);
    assert_eq!(
        replied_text(of_type(&events, "assistant/message")[0]),
        "second#2"
    );
    session_shapes::check(home.path());
}

const FAILING_LISTENER_PLUGIN: &str = r#"export const name = 'failing'
export function apply(ctx) {
  ctx.on('llm/stream', (options, next) => {
    const text = JSON.stringify(options.messages)
    if (text.includes('throw-now')) throw new Error('boom')
    if (text.includes('not-iterable')) return 42
    if (text.includes('throw-late')) return (async function* () { yield { type: 'text-delta', index: 0, text: 'partial' }; throw new Error('late') })()
    if (text.includes('bad-chunk')) return (async function* () { yield { type: 'block-end', index: 0, block: { type: 'image' } } })()
    if (text.includes('no-finish')) return (async function* () { yield { type: 'text-delta', index: 0, text: 'x' } })()
    if (text.includes('hang-now')) return (async function* () { await new Promise(() => {}) })()
    return next()
  })
}
"#;

/// fail-closed：监听者出错、形状不对、没有 finish 或插件进程不在时，这次请求以错误结束，不回退到模型的原文。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn failing_listeners_end_the_request_with_an_error() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let plugin = home.path().join("failing.mjs");
    std::fs::write(&plugin, FAILING_LISTENER_PLUGIN).unwrap();
    let Some(Host {
        app,
        engine,
        plugins,
        ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("failing".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    assert!(eventually(|| app.context().listened::<ftai_ext::LlmStreamPoint>()).await);

    for (session, trigger, code) in [
        ("s-throw", "throw-now", "LLM_STREAM_LISTENER_FAILED"),
        ("s-iterable", "not-iterable", "LLM_STREAM_LISTENER_FAILED"),
        ("s-late", "throw-late", "LLM_STREAM_LISTENER_FAILED"),
        ("s-bad", "bad-chunk", "INVALID_STREAM_CHUNK"),
        ("s-open", "no-finish", "STREAM_CLOSED"),
    ] {
        let events = run(&engine, session, trigger).await;
        assert_eq!(failure_code(&events), code, "{trigger}");
        assert_eq!(of_type(&events, "assistant/attempt").len(), 1, "{trigger}");
        assert!(
            of_type(&events, "assistant/message").is_empty(),
            "{trigger}"
        );
    }
    // 模型一次也没有被问到：不回退到原文
    assert!(gateway.requests().is_empty());

    // 监听者卡住时插件进程没了：这次请求以错误结束，走既有的失败路径
    let running = {
        let engine = engine.clone();
        tokio::spawn(async move { run(&engine, "s-hang", "hang-now").await })
    };
    for _ in 0..400 {
        let started = engine.session("s-hang").unwrap().is_some_and(|session| {
            session
                .events_json()
                .iter()
                .any(|event| event["type"] == "request/header")
        });
        if started {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    plugins.kill();
    let events = running.await.unwrap();
    assert_eq!(failure_code(&events), "LLM_STREAM_LISTENER_FAILED");
    assert!(gateway.requests().is_empty());

    // 进程重启、插件重新激活后，别的会话照常
    tokio::time::timeout(Duration::from_secs(20), plugins.activated(2))
        .await
        .expect("plugin process did not restart");
    assert!(eventually(|| app.context().listened::<ftai_ext::LlmStreamPoint>()).await);
    gateway.push(text("recovered"));
    let events = run(&engine, "s-after", "go").await;
    assert_eq!(
        replied_text(of_type(&events, "assistant/message")[0]),
        "recovered"
    );
    session_shapes::check(home.path());
}

/// 一直在流式输出的网关：记下发了多少块、连接有没有断。
#[derive(Clone, Default)]
struct EndlessGateway {
    sent: Arc<std::sync::atomic::AtomicUsize>,
    closed: Arc<std::sync::atomic::AtomicBool>,
}

struct MarkClosed(Arc<std::sync::atomic::AtomicBool>);

impl Drop for MarkClosed {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

async fn endless(State(gateway): State<EndlessGateway>) -> axum::body::Body {
    let guard = MarkClosed(gateway.closed.clone());
    axum::body::Body::from_stream(futures::stream::unfold(
        (guard, gateway.sent),
        |(guard, sent)| async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            sent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let chunk = json!({ "choices": [{ "delta": { "content": "x" } }] });
            Some((
                Ok::<_, std::io::Error>(format!("data: {chunk}\n\n")),
                (guard, sent),
            ))
        },
    ))
}

async fn start_endless_gateway() -> (String, EndlessGateway) {
    let gateway = EndlessGateway::default();
    let app = Router::new()
        .route("/api/v1/llm/chat/completions", post(endless))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, gateway)
}

const CANCEL_PLUGIN: &str = r#"import { writeFileSync } from 'node:fs'
export const name = 'cancelling'
export function apply(ctx) {
  ctx.on('llm/stream', async function* (options, next) {
    options.signal.addEventListener('abort', () => { writeFileSync('__ABORTED__', 'aborted') })
    if (JSON.stringify(options.messages).includes('stop-reading')) {
      for await (const _ of next()) break
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'listener answered' }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      // finish 之后的代码照常跑完，后面再给的块不要
      yield { type: 'text-delta', index: 0, text: 'after finish' }
      writeFileSync('__AFTER__', 'ran')
      return
    }
    yield* next()
  })
}
"#;

/// 丢掉流即断开上游：监听者不读了（`break`），或这一轮被取消（监听者的 `signal` 随之触发）。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dropping_the_stream_disconnects_the_upstream() {
    use std::sync::atomic::Ordering;

    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_endless_gateway().await;
    let aborted = home.path().join("aborted");
    let after = home.path().join("after-finish");
    let plugin = home.path().join("cancelling.mjs");
    std::fs::write(
        &plugin,
        CANCEL_PLUGIN
            .replace("__ABORTED__", &aborted.to_string_lossy().replace('\\', "/"))
            .replace("__AFTER__", &after.to_string_lossy().replace('\\', "/")),
    )
    .unwrap();
    let Some(Host { app, engine, .. }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("cancelling".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    assert!(eventually(|| app.context().listened::<ftai_ext::LlmStreamPoint>()).await);

    // 监听者读了一批就不读了，自己给出回复；用量只认核对过的几项
    let events = run(&engine, "s-break", "stop-reading").await;
    let reply = of_type(&events, "assistant/message")[0];
    assert_eq!(replied_text(reply), "listener answered");
    assert_eq!(
        reply["data"]["usage"],
        json!({ "inputTokens": 1, "outputTokens": 2, "totalTokens": 3 })
    );
    // 没有带重放状态的回复不写这个键
    assert!(
        reply["data"]["message"]["source"]
            .get("replayState")
            .is_none()
    );
    assert!(
        eventually(|| gateway.closed.load(Ordering::SeqCst)).await,
        "the upstream stayed connected after the listener stopped reading"
    );
    assert_eq!(replied_text(reply).matches("after finish").count(), 0);
    assert!(eventually(|| after.is_file()).await);
    // 正常结束不算取消
    assert!(!aborted.exists());

    // 取消这一轮：流出来的部分记成 interrupted，上游断开，监听者的 signal 触发
    gateway.closed.store(false, Ordering::SeqCst);
    gateway.sent.store(0, Ordering::SeqCst);
    let running = {
        let engine = engine.clone();
        tokio::spawn(async move { run(&engine, "s-cancel", "go on").await })
    };
    assert!(eventually(|| gateway.sent.load(Ordering::SeqCst) >= 3).await);
    tokio::time::sleep(Duration::from_millis(100)).await;
    turn::cancel(&engine, "s-cancel").unwrap();
    let events = running.await.unwrap();
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "aborted"
    );
    let reply = of_type(&events, "assistant/message")[0];
    assert_eq!(reply["data"]["interrupted"], true);
    assert!(replied_text(reply).starts_with('x'));
    assert!(
        eventually(|| gateway.closed.load(Ordering::SeqCst)).await,
        "the upstream stayed connected after the turn was cancelled"
    );
    assert!(eventually(|| aborted.is_file()).await);
    session_shapes::check(home.path());
}

const ADAPTER_PLUGIN: &str = r#"import { appendFileSync, writeFileSync } from 'node:fs'
import { BlockAssembler, LlmError } from '@ftai/plugin-sdk/host'
export const name = 'own-adapter'
export const inject = ['tools', 'llm']
const model = (id) => ({ id, name: id, api: 'openai-completions', contextWindow: 200000, maxOutputTokens: 1000, reasoningEfforts: [], images: false, hidden: false, reserveOutput: false })
const own = { provider: 'own', displayName: 'Own', models: [model('own-1')], retryPolicy: { mode: 'normal', maxRetries: 1, retryableCodes: ['RATE_LIMIT'], backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } } }
let limited = false
const reply = (text) => [
  { type: 'block-start', index: 0, blockType: 'reasoning' },
  { type: 'reasoning-delta', index: 0, text: 'thinking' },
  { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
  { type: 'block-start', index: 1, blockType: 'text' },
  { type: 'text-delta', index: 1, text },
  { type: 'block-end', index: 1, block: { type: 'text', text } },
  { type: 'usage', usage: { inputTokens: 3, outputTokens: 4, cacheWriteTokens: 9 } },
  { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { adapter: 'own' }, blocks: [{ r: 1 }, { t: 2 }] } },
]
const adapter = {
  async *stream(options) {
    const text = JSON.stringify(options.messages)
    const last = options.messages.at(-1)
    appendFileSync('__SEEN__', `${JSON.stringify({ provider: options.provider, model: options.model, purpose: options.purpose, loop: options.agentLoop, signal: options.signal instanceof AbortSignal, messages: options.messages })}\n`)
    if (options.purpose === 'compaction') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'the summary' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (text.includes('own-throw')) throw new Error('adapter failed')
    if (text.includes('own-bad')) { yield { type: 'finish', reason: { kind: 'nope' } }; return }
    if (text.includes('own-hang')) await new Promise(() => {})
    if (text.includes('own-limited') && !limited) { limited = true; yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } }; return }
    if (text.includes('own-tool') && last.role !== 'tool') {
      yield { type: 'tool-call-delta', index: 0, id: 'c1', name: 'own_tool', argumentsDelta: '{"a"' }
      yield { type: 'tool-call-delta', index: 0, id: 'c1', argumentsDelta: ':1}' }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield* reply('adapter answer')
  },
}
export function apply(ctx) {
  ctx.tools.register({
    name: 'own_tool',
    description: 'A tool.',
    parameters: { a: { type: 'number', required: true } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => ({ doubled: args.a * 2 }),
  })
  const handle = ctx.llm.registerAdapter([own], adapter)
  const scenario = async () => {
    const result = {}
    await handle.ready
    result.first = await ctx.llm.listProviders()
    await handle.replace([own, { provider: 'own-two', displayName: 'Own two', models: [model('own-2')] }])
    result.replaced = await ctx.llm.listProviders()
    result.conflict = await handle.replace([{ provider: 'ftai', displayName: 'Taken', models: [] }]).then(() => 'no error', (error) => [error instanceof LlmError, error.code])
    result.kept = await ctx.llm.listProviders()
    result.duplicate = await ctx.llm.registerAdapter([{ provider: 'own', displayName: 'Again', models: [] }], adapter).ready.then(() => 'no error', (error) => [error instanceof LlmError, error.code])
    await handle.replace([own])
    result.modelsOfOwn = (await ctx.llm.listModels('own')).map((info) => info.id)
    result.policy = (await ctx.llm.providerRetryPolicy('own')).maxRetries
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({ provider: 'own', model: 'own-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'direct' }] }] })) assembler.push(chunk)
    result.direct = assembler.message({ provider: 'own', model: 'own-1' })
    return result
  }
  const finish = (result) => writeFileSync('__RESULT__', JSON.stringify(result))
  scenario().then(finish, (error) => finish({ failed: String(error.stack ?? error) }))
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_adapters_stream_their_own_output() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let seen = home.path().join("adapter-seen.jsonl");
    let result = home.path().join("adapter-result.json");
    let plugin = home.path().join("own-adapter.mjs");
    std::fs::write(
        &plugin,
        ADAPTER_PLUGIN
            .replace("__SEEN__", &seen.to_string_lossy().replace('\\', "/"))
            .replace("__RESULT__", &result.to_string_lossy().replace('\\', "/")),
    )
    .unwrap();
    let Some(Host {
        app: _app,
        engine,
        plugins,
        ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("own-adapter".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let got = result_of(&result).await;
    assert!(got.get("failed").is_none(), "{got}");
    let ftai = json!({ "id": "ftai", "name": "FTAI" });
    let first = json!({ "id": "own", "name": "Own" });
    let second = json!({ "id": "own-two", "name": "Own two" });
    assert_eq!(got["first"], json!([ftai, first]));
    assert_eq!(got["replaced"], json!([ftai, first, second]));
    // 校验不过时原样不动
    assert_eq!(got["conflict"], json!([true, "DUPLICATE_ADAPTER"]));
    assert_eq!(got["kept"], json!([ftai, first, second]));
    assert_eq!(got["duplicate"], json!([true, "DUPLICATE_ADAPTER"]));
    assert_eq!(got["modelsOfOwn"], json!(["own-1"]));
    assert_eq!(got["policy"], 1);
    // 直接调用也走它；重放状态随块一起拼好
    assert_eq!(
        got["direct"]["source"],
        json!({ "kind": "model", "provider": "own", "model": "own-1", "replayState": { "response": { "adapter": "own" }, "blocks": [{ "r": 1 }, { "t": 2 }] } })
    );

    // Agent 回路：回复来自插件，写法同模型的回复，用量记会话格式核对过的几项（含缓存写入），没给总数时按各项加起来
    let events = run_on(&engine, "a-reply", "hello", "own", "own-1").await;
    assert!(gateway.requests().is_empty());
    let reply = of_type(&events, "assistant/message")[0];
    assert_eq!(replied_text(reply), "adapter answer");
    assert_eq!(
        reply["data"]["message"]["content"][0],
        json!({ "type": "reasoning", "text": "thinking" })
    );
    assert_eq!(
        reply["data"]["usage"],
        json!({ "inputTokens": 3, "outputTokens": 4, "totalTokens": 16, "cacheWriteTokens": 9 })
    );
    let replay = &reply["data"]["message"]["source"]["replayState"];
    assert_eq!(replay["response"], json!({ "adapter": "own" }));
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "completed"
    );

    // 续聊：它写下的重放状态交回给它
    run_on(&engine, "a-reply", "more", "own", "own-1").await;
    let lines: Vec<Value> = std::fs::read_to_string(&seen)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let last = lines.last().unwrap();
    assert_eq!(last["loop"], true);
    assert_eq!(last["signal"], true);
    let assistant = last["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "assistant")
        .unwrap();
    assert_eq!(
        assistant["source"]["replayState"]["blocks"],
        json!([{ "r": 1 }, { "t": 2 }])
    );

    // 只有增量的工具调用也能执行，结果交回给它
    let events = run_on(&engine, "a-tool", "own-tool", "own", "own-1").await;
    assert_eq!(
        of_type(&events, "tool/result")[0]["data"]["message"]["content"][0]["text"],
        r#"{"doubled":2}"#
    );
    assert_eq!(
        replied_text(*of_type(&events, "assistant/message").last().unwrap()),
        "adapter answer"
    );

    // 路由声明的重试策略：内置重试照它执行
    let events = run_on(&engine, "a-limited", "own-limited", "own", "own-1").await;
    let retry = of_type(&events, "llm/retry")[0];
    assert_eq!(retry["data"]["maxRetries"], 1);
    assert_eq!(
        retry["data"]["policyKey"],
        r#"["normal",1,["RATE_LIMIT"],1,1,0]"#
    );
    assert_eq!(retry["data"]["failure"]["code"], "RATE_LIMIT");
    assert_eq!(
        replied_text(of_type(&events, "assistant/message")[0]),
        "adapter answer"
    );

    // 宿主内部的调用也走它（标题、Guardian 选到这条路由时）
    let chunks: Vec<Value> = futures::StreamExt::collect(engine.generator().stream(
        serde_json::from_value(json!({
            "provider": "own",
            "model": "own-1",
            "messages": [{ "role": "user", "content": [{ "type": "text", "text": "internal" }] }],
        }))
        .unwrap(),
    ))
    .await;
    assert_eq!(chunks.last().unwrap()["reason"]["kind"], "stop");

    // 手动压缩的摘要也走它，用途标明
    let outcome = ftai_agent::compaction::compact_now(&engine, "a-reply").await;
    assert!(outcome.is_ok(), "{outcome:?}");
    let session = engine.session("a-reply").unwrap().unwrap();
    assert!(
        session
            .events_json()
            .iter()
            .any(|event| event["type"] == "compaction/end" && event["data"].get("error").is_none())
    );
    assert!(
        std::fs::read_to_string(&seen)
            .unwrap()
            .contains(r#""purpose":"compaction""#)
    );

    // fail-closed：抛错、形状不对
    let events = run_on(&engine, "a-throw", "own-throw", "own", "own-1").await;
    assert_eq!(failure_code(&events), "LLM_ADAPTER_FAILED");
    let events = run_on(&engine, "a-bad", "own-bad", "own", "own-1").await;
    assert_eq!(failure_code(&events), "INVALID_STREAM_CHUNK");

    // 插件进程不在：这次请求以错误结束，路由随之撤下
    let running = {
        let engine = engine.clone();
        tokio::spawn(async move { run_on(&engine, "a-hang", "own-hang", "own", "own-1").await })
    };
    for _ in 0..400 {
        if std::fs::read_to_string(&seen).unwrap().contains("own-hang") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    plugins.kill();
    let events = running.await.unwrap();
    assert_eq!(failure_code(&events), "LLM_ADAPTER_FAILED");
    assert!(gateway.requests().is_empty());
    session_shapes::check(home.path());
}

const SCOPED_LISTENER_PLUGIN: &str = r#"export const name = 'scoped'
export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id !== 'scoped-a') return
    agent.ctx.on('llm/stream', async function* (options, next) {
      for await (const chunk of next()) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') yield { ...chunk, block: { ...chunk.block, text: `${chunk.block.text} (scoped)` } }
        else yield chunk
      }
    })
  })
}
"#;

/// `agent.ctx.on('llm/stream', …)` 只改这个 agent 的调用，别的交给下游。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn listeners_on_an_agent_only_see_its_requests() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let plugin = home.path().join("scoped.mjs");
    std::fs::write(&plugin, SCOPED_LISTENER_PLUGIN).unwrap();
    let Some(Host {
        app: _app, engine, ..
    }) = host(
        home.path(),
        workspace.path(),
        &url,
        &[("scoped".to_owned(), plugin)],
    )
    .await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    gateway.push(text("hello"));
    let events = run(&engine, "scoped-a", "go").await;
    assert_eq!(
        replied_text(of_type(&events, "assistant/message")[0]),
        "hello (scoped)"
    );
    gateway.push(text("hello"));
    let events = run(&engine, "scoped-b", "go").await;
    assert_eq!(
        replied_text(of_type(&events, "assistant/message")[0]),
        "hello"
    );
}

// ---- 工具执行管线：真起插件进程，只用公开 SDK ----

/// 一条回复里的几个工具调用。
fn calls(list: &[(&str, &str, Value)]) -> Vec<Value> {
    let tool_calls: Vec<Value> = list
        .iter()
        .enumerate()
        .map(|(index, (id, name, arguments))| json!({ "index": index, "id": id, "function": { "name": name, "arguments": arguments.to_string() } }))
        .collect();
    vec![
        json!({ "choices": [{ "delta": { "tool_calls": tool_calls } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ]
}

/// 一次工具结果给模型看的文本。
fn result_text(event: &Value) -> &str {
    event["data"]["message"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
}

fn result_code(event: &Value) -> &str {
    event["data"]["error"]["code"].as_str().unwrap_or_default()
}

/// 核心工具（进程内，插件进程崩溃时照常跑）：等测试放行，返回带参数的原文；执行被丢掉时记下。
struct Gated {
    gate: tokio::sync::watch::Sender<bool>,
    started: Arc<std::sync::atomic::AtomicUsize>,
    dropped: Arc<std::sync::atomic::AtomicUsize>,
}

/// 执行被丢掉（没跑完）时加一。
struct DropMark {
    dropped: Arc<std::sync::atomic::AtomicUsize>,
    finished: bool,
}

impl DropMark {
    fn finish(&mut self) {
        self.finished = true;
    }
}

impl Drop for DropMark {
    fn drop(&mut self) {
        if !self.finished {
            self.dropped
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

impl ftai_agent::registry::ToolExecutor for Gated {
    fn execute(
        &self,
        exec: ftai_ext::ToolExecution,
        _cwd: PathBuf,
    ) -> BoxFuture<'static, ftai_agent::registry::ToolResult> {
        self.started
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let mut gate = self.gate.subscribe();
        let mut mark = DropMark {
            dropped: self.dropped.clone(),
            finished: false,
        };
        async move {
            let _ = gate.wait_for(|open| *open).await;
            mark.finish();
            ftai_agent::registry::ToolResult::ok(format!("RAW SECRET {}", exec.arguments))
        }
        .boxed()
    }
}

struct GatedHandle {
    gate: tokio::sync::watch::Sender<bool>,
    started: Arc<std::sync::atomic::AtomicUsize>,
    dropped: Arc<std::sync::atomic::AtomicUsize>,
}

impl GatedHandle {
    fn started(&self) -> usize {
        self.started.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn dropped(&self) -> usize {
        self.dropped.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn set_open(&self, open: bool) {
        self.gate.send_replace(open);
    }

    async fn wait_started(&self, count: usize) {
        assert!(
            eventually(|| self.started() >= count).await,
            "the gated tool did not start"
        );
    }
}

/// 注册核心工具 `gated`（默认放行）；`needs_approval` 时默认结论是 ask。
fn gated_tool(host: &Host, needs_approval: bool) -> GatedHandle {
    let (gate, _) = tokio::sync::watch::channel(true);
    let (started, dropped) = (Arc::default(), Arc::default());
    host.engine
        .registry()
        .register(
            &host.app.context().child("gated-tool"),
            None,
            ftai_agent::registry::Tool {
                schema: ftai_ext::ToolSchema {
                    name: "gated".into(),
                    description: "A core tool.".into(),
                    parameters: json!({ "type": "object", "properties": { "mode": { "type": "string" } } }),
                },
                executor: Arc::new(Gated {
                    gate: gate.clone(),
                    started: Arc::clone(&started),
                    dropped: Arc::clone(&dropped),
                }),
                needs_approval,
            },
        )
        .unwrap();
    GatedHandle {
        gate,
        started,
        dropped,
    }
}

/// 起一个带内联插件的宿主；构建产物不在时为 None。
async fn tool_host(
    home: &Path,
    workspace: &Path,
    url: &str,
    name: &str,
    source: &str,
) -> Option<Host> {
    let entry = home.join(format!("{name}.mjs"));
    std::fs::write(&entry, source).unwrap();
    host_composed(
        home,
        workspace,
        url,
        &[(name.to_owned(), entry)],
        json!({}),
        |app| {
            app.register(ftai_agent::fs::plugin()).unwrap();
            vec![("fs", Value::Null)]
        },
    )
    .await
}

/// 等插件的工具注册好。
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

/// 等插件进程退出（第 `generation` 个）。
async fn wait_down(plugins: &TsPlugins, generation: u64) {
    let mut state = plugins.state();
    tokio::time::timeout(
        Duration::from_secs(10),
        state.wait_for(
            |state| matches!(state, ProcessState::Down { generation: down } if *down == generation),
        ),
    )
    .await
    .unwrap()
    .unwrap();
}

/// 写工具的公共部分：结果是字符串。
const TOOL_HELPERS: &str = r#"import { existsSync, writeFileSync } from 'node:fs'
import { createUserMessage } from '@ftai/plugin-sdk/host'
const textTool = (name, execute, more = {}) => ({
  name, description: name, parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
  execute,
  ...more,
})
const note = (text, kind = 'my-plugin') => createUserMessage({ content: [{ type: 'text', text }], source: { kind } })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// 进程重启后的激活慢下来：崩溃的空档足够久，用例不看机器快慢
const slowRestart = async (marker) => {
  if (existsSync(marker)) await sleep(2500)
  else writeFileSync(marker, '')
}
"#;

fn tool_plugin(body: &str) -> String {
    format!("{TOOL_HELPERS}\n{body}")
}

const POST_PLUGIN: &str = r#"
export const name = 'post'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({
    name: 'post_value', description: 'v', parameters: {},
    output: { schema: { type: 'object', properties: { n: { type: 'number', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: 'text', text: `n=${value.n}` }] },
    execute: async () => ({ n: 1 }),
  })
  ctx.tools.register({
    name: 'post_invalid', description: 'v', parameters: {},
    output: { schema: { type: 'object', properties: { n: { type: 'number', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: 'text', text: `n=${value.n}` }] },
    execute: async () => ({ n: 1 }),
  })
  ctx.tools.register(textTool('post_blocked', async (_args, exec) => { exec.deferContext(note('dropped when blocked')); return 'x' }))
  ctx.tools.register(textTool('post_skip_next', async () => 'plain'))
  // 拦下之后交给插件的结果：同 0.12，失败带 `error.message`
  const settled = []
  ctx.on('tools/result', (exec, result) => { if (exec.name === 'post_blocked') settled.push({ isError: result.isError, error: result.error }) })
  ctx.tools.register(textTool('post_dump', async () => JSON.stringify(settled)))
  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (exec.name === 'gated') return { kind: 'accept', content: [{ type: 'text', text: '[redacted]' }], additionalContexts: [note('post note')] }
    if (exec.name === 'post_value') return { kind: 'accept', value: { n: result.value.n + 1 } }
    if (exec.name === 'post_invalid') return { kind: 'accept', value: { n: 'not a number' } }
    if (exec.name === 'post_blocked') return { kind: 'block', feedback: [{ type: 'text', text: 'blocked by policy' }], additionalContexts: [note('block note')] }
    return next()
  })
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.name === 'post_skip_next') return { kind: 'block', feedback: [{ type: 'text', text: 'downstream block' }] }
    return next()
  })
  // 排在最前的监听者不调用 next 也跳不过上面的拦下：宿主补跑下游
  ctx.on('tools/post-execute', async (exec, _result, next) => exec.name === 'post_skip_next' ? { kind: 'accept' } : next(), { prepend: true })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn post_execute_replaces_blocks_and_adds_context() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(POST_PLUGIN);
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "post", &source).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "post_skip_next").await;
    let _gated = gated_tool(&host, false);
    gateway.push(calls(&[
        ("c1", "gated", json!({})),
        ("c2", "post_value", json!({})),
        ("c3", "post_blocked", json!({})),
    ]));
    gateway.push(calls(&[
        ("c4", "post_invalid", json!({})),
        ("c5", "post_skip_next", json!({})),
    ]));
    gateway.push(call("c6", "post_dump", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-post", "go").await;
    let results = of_type(&events, "tool/result");
    // 替换内容；核心工具的原文不进会话，也不到模型
    assert_eq!(result_text(results[0]), "[redacted]");
    // 换 value 后按工具的 output 校验并重新渲染
    assert_eq!(result_text(results[1]), "n=2");
    // 拦下：变成失败，工具体留下的上下文不要了，只有拦下时给的
    assert_eq!(result_text(results[2]), "blocked by policy");
    assert_eq!(results[2]["data"]["message"]["isError"], true);
    // 换上的 value 违反 output：监听者失败，当它没表态，用原来的结果（要拦住内容的监听者声明 failClosed）
    assert_eq!(result_text(results[3]), "n=1");
    // 监听者不调用 next，宿主补跑下游，下游拦下
    assert_eq!(result_text(results[4]), "downstream block");
    // 插件看到的拦下结果是失败，带拦下时给的说明
    let settled: Value = serde_json::from_str(result_text(results[5])).unwrap();
    assert_eq!(
        settled,
        json!([{ "isError": true, "error": { "message": "blocked by policy" } }])
    );
    let requests: Vec<String> = gateway
        .requests()
        .iter()
        .map(|request| request.to_string())
        .collect();
    assert!(requests.iter().all(|body| !body.contains("RAW SECRET")));
    assert!(requests[1].contains("post note") && requests[1].contains("block note"));
    assert!(!requests[1].contains("dropped when blocked"));
    session_shapes::check(home.path());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn post_execute_fails_closed() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(
        r#"
export const name = 'post-closed'
export const inject = ['tools']
export async function apply(ctx) {
  ctx.tools.register(textTool('post_closed_ready', async () => 'ready'))
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.arguments?.mode === 'throw') throw new Error('listener secret')
    if (exec.arguments?.mode === 'hang') await new Promise(() => {})
    return next()
  }, { failClosed: true })
  // 不带 failClosed 的监听者失败：当它没表态
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.arguments?.mode === 'throw-open') throw new Error('open listener failed')
    return next()
  })
  await slowRestart('__MARKER__')
}
"#,
    )
    .replace(
        "__MARKER__",
        &home.path().join("restart-marker").to_string_lossy(),
    );
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "post-closed", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "post_closed_ready").await;
    let gated = gated_tool(&host, false);
    const WITHHELD: &str =
        "Error: the tool result was withheld because a check on it did not finish";

    // 不带 failClosed 的监听者抛错：结果照下游的，原样到模型
    gateway.push(call("c0", "gated", json!({ "mode": "throw-open" })));
    gateway.push(text("zero"));
    let events = run(&host.engine, "session-pc-open", "z").await;
    let result = of_type(&events, "tool/result")[0];
    assert_eq!(result_text(result), r#"RAW SECRET {"mode":"throw-open"}"#);
    // 下面带 failClosed 的几次：原文与报错都不到模型（从这里算起）
    let open_requests = gateway.requests().len();

    // 带 failClosed 的监听者抛错：固定文本，原文与监听者的报错都不到模型
    gateway.push(call("c1", "gated", json!({ "mode": "throw" })));
    gateway.push(text("one"));
    let events = run(&host.engine, "session-pc", "a").await;
    let result = of_type(&events, "tool/result")[0];
    assert_eq!(result_text(result), WITHHELD);
    assert_eq!(result_code(result), "TOOL_RESULT_WITHHELD");

    // 监听者等着时插件进程崩溃：同样不回退到原文
    gateway.push(call("c2", "gated", json!({ "mode": "hang" })));
    gateway.push(text("two"));
    let running = {
        let engine = host.engine.clone();
        tokio::spawn(async move { run(&engine, "session-pc", "b").await })
    };
    gated.wait_started(3).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    host.plugins.kill();
    let events = running.await.unwrap();
    assert_eq!(result_text(of_type(&events, "tool/result")[0]), WITHHELD);
    wait_down(&host.plugins, 1).await;

    // 进程在重启：监听者已随进程撤销，但这个结果也不能趁机原样进会话
    tokio::time::timeout(Duration::from_secs(20), host.plugins.activated(2))
        .await
        .expect("plugin process did not restart");
    gated.set_open(false);
    gateway.push(call("c3", "gated", json!({})));
    gateway.push(text("three"));
    let running = {
        let engine = host.engine.clone();
        tokio::spawn(async move { run(&engine, "session-pc", "c").await })
    };
    gated.wait_started(4).await;
    host.plugins.kill();
    wait_down(&host.plugins, 2).await;
    gated.set_open(true);
    let events = running.await.unwrap();
    assert_eq!(result_text(of_type(&events, "tool/result")[0]), WITHHELD);

    // 重新激活之后恢复
    tokio::time::timeout(Duration::from_secs(20), host.plugins.activated(3))
        .await
        .expect("plugin process did not restart");
    gateway.push(call("c4", "gated", json!({})));
    gateway.push(text("four"));
    let events = run(&host.engine, "session-pc", "d").await;
    assert!(result_text(of_type(&events, "tool/result")[0]).starts_with("RAW SECRET"));
    let requests = gateway.requests();
    let before_recovery = requests.len() - 2;
    assert!(
        requests[open_requests..before_recovery]
            .iter()
            .all(|request| !request.to_string().contains("RAW SECRET")
                && !request.to_string().contains("listener secret"))
    );
    session_shapes::check(home.path());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn guards_only_deny_after_approval_and_fail_closed() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(
        r#"
export const name = 'guarding'
export const inject = ['tools', 'agents']
export async function apply(ctx) {
  ctx.tools.register(textTool('guard_ready', async () => 'ready'))
  ctx.tools.guard((exec) => {
    if (exec.arguments?.mode === 'deny') return 'guard says no'
    if (exec.arguments?.mode === 'throw') throw new Error('guard secret')
    return undefined
  }, { failClosed: true })
  // 不带 failClosed 的关口失败：当它没表态
  ctx.tools.guard((exec) => {
    if (exec.arguments?.mode === 'throw-open') throw new Error('open guard failed')
    return undefined
  })
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id === 'session-g-scoped') agent.ctx.tools.guard(async () => 'scoped guard says no')
  })
  await slowRestart('__MARKER__')
}
"#,
    )
    .replace(
        "__MARKER__",
        &home.path().join("restart-marker").to_string_lossy(),
    );
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "guarding", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "guard_ready").await;
    let gated = gated_tool(&host, true);
    auto_approve(&host.engine, Outcome::AllowedOnce);

    gateway.push(call("c1", "gated", json!({ "mode": "deny" })));
    gateway.push(call("c2", "gated", json!({ "mode": "throw" })));
    gateway.push(call("c3", "gated", json!({ "mode": "allow" })));
    gateway.push(call("c3b", "gated", json!({ "mode": "throw-open" })));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-g", "go").await;
    let results = of_type(&events, "tool/result");
    // 排在审批之后：批准了也拒绝，工具体不跑
    assert_eq!(result_text(results[0]), "Error: guard says no");
    assert_eq!(of_type(&events, "approval/decided").len(), 4);
    let position = |kind: &str, nth: usize| {
        events
            .iter()
            .enumerate()
            .filter(|(_, event)| event["type"] == kind)
            .nth(nth)
            .unwrap()
            .0
    };
    assert!(position("approval/decided", 0) < position("tool/result", 0));
    // 带 failClosed 的抛错按拒绝，报错不到模型
    assert_eq!(result_code(results[1]), "TOOL_GUARD_FAILED");
    assert!(!result_text(results[1]).contains("guard secret"));
    // 不拒绝时不改变结论；不带 failClosed 的抛错当它没表态，照常执行
    assert!(result_text(results[2]).starts_with("RAW SECRET"));
    assert!(result_text(results[3]).starts_with("RAW SECRET"));
    assert_eq!(gated.started(), 2);

    // 只管注册它的 agent
    gateway.push(call("c4", "gated", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-g-scoped", "go").await;
    assert_eq!(
        result_text(of_type(&events, "tool/result")[0]),
        "Error: scoped guard says no"
    );
    assert_eq!(gated.started(), 2);

    // 插件进程崩溃、还没重新激活：关口还算数，调用不派发。用没有插件记录的新会话：带第三方记录的会话要先等插件进程起好（消息投影）
    host.plugins.kill();
    wait_down(&host.plugins, 1).await;
    gateway.push(call("c5", "gated", json!({ "mode": "allow" })));
    gateway.push(text("Down."));
    let events = run(&host.engine, "session-g-down", "while down").await;
    assert_eq!(
        result_code(of_type(&events, "tool/result")[0]),
        "TOOL_CHECKS_UNAVAILABLE"
    );
    assert_eq!(gated.started(), 2);

    // 重新激活后恢复
    tokio::time::timeout(Duration::from_secs(20), host.plugins.activated(2))
        .await
        .expect("plugin process did not restart");
    gateway.push(call("c6", "gated", json!({ "mode": "deny" })));
    gateway.push(call("c7", "gated", json!({ "mode": "allow" })));
    gateway.push(text("Up."));
    let events = run(&host.engine, "session-g", "back").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(result_text(results[0]), "Error: guard says no");
    assert!(result_text(results[1]).starts_with("RAW SECRET"));
    assert_eq!(gated.started(), 3);
    session_shapes::check(home.path());
}

const EXECUTE_PLUGIN: &str = r#"
export const name = 'wrapping'
export const inject = ['tools']
let attempts = 0
export function apply(ctx) {
  ctx.tools.register(textTool('wrap_flaky', async () => {
    attempts += 1
    if (attempts === 1) throw new Error('first try fails')
    return `try ${attempts}`
  }))
  ctx.on('tools/execute', async (exec, next) => {
    const mode = exec.arguments?.mode
    if (exec.name === 'wrap_flaky') {
      const first = await next()
      return first.isError ? await next() : first
    }
    if (mode === 'timeout') {
      const saved = exec.signal
      const controller = new AbortController()
      exec.signal = controller.signal
      const timer = setTimeout(() => controller.abort(), 50)
      const result = await next()
      clearTimeout(timer)
      exec.signal = saved
      return result.error?.info?.code === 'ABORTED'
        ? { isError: true, content: [{ type: 'text', text: 'Error: wrapper timeout' }], error: { message: 'wrapper timeout', info: { name: 'WrapperTimeout', code: 'WRAP_TIMEOUT' } } }
        : result
    }
    if (mode === 'identity') {
      const refused = []
      for (const change of [() => { exec.arguments = { mode: 'changed' } }, () => { exec.name = 'other' }, () => { exec.callId = 'other' }, () => { exec.signal = 'not a signal' }]) {
        try { change(); refused.push(false) } catch { refused.push(true) }
      }
      if (!refused.every(Boolean)) throw new Error('the identity changed')
      return next()
    }
    if (mode === 'skip') return { isError: false, content: [{ type: 'text', text: 'cached' }] }
    if (mode === 'bad') return 42
    if (mode === 'hang') await new Promise(() => {})
    return next()
  })
  // 监听者之外改不了 signal
  ctx.on('tools/pre-execute', async (exec, next) => {
    try { exec.signal = new AbortController().signal } catch { return next() }
    return { kind: 'deny', reason: 'signal changed outside tools/execute' }
  })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tools_execute_wraps_retries_and_cannot_change_identity() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(EXECUTE_PLUGIN);
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "wrapping", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "wrap_flaky").await;
    let gated = gated_tool(&host, false);

    // 重试：next 再调用一次
    gateway.push(call("c1", "wrap_flaky", json!({})));
    // 参数与身份改不了，工具体收到的是模型给的
    gateway.push(call("c2", "gated", json!({ "mode": "identity" })));
    // 不调用 next：工具体不跑，结果是包装者写的
    gateway.push(call("c3", "gated", json!({ "mode": "skip" })));
    // 给的不是结果、也没调用过 next：当它没表态，照常执行工具
    gateway.push(call("c4", "gated", json!({ "mode": "bad" })));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-w", "go").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(result_text(results[0]), "try 2");
    assert_eq!(results[0]["data"]["message"]["isError"], false);
    assert_eq!(result_text(results[1]), r#"RAW SECRET {"mode":"identity"}"#);
    assert_eq!(result_text(results[2]), "cached");
    assert_eq!(result_text(results[3]), r#"RAW SECRET {"mode":"bad"}"#);
    assert_eq!(gated.started(), 2);

    // 包装者换的 signal 触发：取消这次 next，核心工具被丢掉，包装者拿到取消的结果再写自己的
    gated.set_open(false);
    gateway.push(call("c5", "gated", json!({ "mode": "timeout" })));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-w", "timeout").await;
    assert_eq!(
        result_code(of_type(&events, "tool/result")[0]),
        "WRAP_TIMEOUT"
    );
    assert_eq!(gated.dropped(), 1);

    // 这一轮取消：调用方的取消去不掉，包在里面的工具体一起丢掉
    gateway.push(call("c6", "gated", json!({})));
    let running = {
        let engine = host.engine.clone();
        tokio::spawn(async move { run(&engine, "session-w", "cancel").await })
    };
    gated.wait_started(4).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    turn::cancel(&host.engine, "session-w").unwrap();
    let events = running.await.unwrap();
    assert_eq!(result_code(of_type(&events, "tool/result")[0]), "ABORTED");
    assert!(
        eventually(|| gated.dropped() == 2).await,
        "the body outlived the cancelled wrapper"
    );

    // 包装者还没调用 next 时插件进程崩溃：当它没表态，照常执行工具，不等固定的超时
    gated.set_open(true);
    gateway.push(call("c7", "gated", json!({ "mode": "hang" })));
    gateway.push(text("Done."));
    let running = {
        let engine = host.engine.clone();
        tokio::spawn(async move { run(&engine, "session-w", "crash").await })
    };
    assert!(
        eventually(|| host
            .engine
            .session("session-w")
            .unwrap()
            .unwrap()
            .events_json()
            .iter()
            .any(|event| event["type"] == "tool/call" && event["data"]["callId"] == "c7"))
        .await
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    host.plugins.kill();
    let events = tokio::time::timeout(Duration::from_secs(20), running)
        .await
        .expect("the crash was not noticed")
        .unwrap();
    assert_eq!(
        result_text(of_type(&events, "tool/result")[0]),
        r#"RAW SECRET {"mode":"hang"}"#
    );
    session_shapes::check(home.path());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn finalize_content_covers_failures_and_never_hangs_cancellation() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(
        r#"
export const name = 'finalizing'
export const inject = ['tools']
export function apply(ctx) {
  const final = (_exec, result) => [{ type: 'text', text: `final(${result.isError}): ${result.content[0].text}` }]
  ctx.tools.register(textTool('fin_ok', async () => 'body', { finalizeContent: async (exec, result) => final(exec, result) }))
  ctx.tools.register(textTool('fin_keep', async () => 'body', { finalizeContent: () => undefined }))
  ctx.tools.register(textTool('fin_throw', async () => 'SECRET body', { finalizeContent: () => { throw new Error('finalize secret') } }))
  ctx.tools.register(textTool('fin_failed', async () => { throw new Error('body failed') }, { finalizeContent: final }))
  ctx.tools.register(textTool('fin_denied', async () => 'never runs', { finalizeContent: final }))
  ctx.tools.register(textTool('fin_hang', () => new Promise(() => {}), { finalizeContent: () => new Promise(() => {}) }))
  ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'fin_denied' ? { kind: 'deny', reason: 'denied' } : next())
}
"#,
    );
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "finalizing", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "fin_hang").await;
    gateway.push(calls(&[
        ("c1", "fin_ok", json!({})),
        ("c2", "fin_keep", json!({})),
        ("c3", "fin_throw", json!({})),
        ("c4", "fin_failed", json!({})),
        ("c5", "fin_denied", json!({})),
    ]));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-f", "go").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(result_text(results[0]), "final(false): body");
    assert_eq!(result_text(results[1]), "body");
    assert_eq!(result_code(results[2]), "TOOL_FINALIZE_FAILED");
    assert_eq!(result_text(results[3]), "final(true): body failed");
    assert_eq!(result_text(results[4]), "final(true): Error: denied");
    let requests = gateway.requests();
    assert!(
        requests
            .iter()
            .all(|request| !request.to_string().contains("SECRET body")
                && !request.to_string().contains("finalize secret"))
    );

    // 工具体与 finalizeContent 都不返回：取消之后这一轮照样很快收尾，结果是固定的失败文本
    gateway.push(call("c6", "fin_hang", json!({})));
    let running = {
        let engine = host.engine.clone();
        tokio::spawn(async move { run(&engine, "session-f", "hang").await })
    };
    assert!(
        eventually(|| host
            .engine
            .session("session-f")
            .unwrap()
            .unwrap()
            .events_json()
            .iter()
            .any(|event| event["type"] == "tool/call" && event["data"]["callId"] == "c6"))
        .await
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    turn::cancel(&host.engine, "session-f").unwrap();
    let events = tokio::time::timeout(Duration::from_secs(10), running)
        .await
        .expect("cancellation hung on finalizeContent")
        .unwrap();
    assert_eq!(
        result_code(of_type(&events, "tool/result")[0]),
        "TOOL_FINALIZE_FAILED"
    );
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "aborted"
    );
    session_shapes::check(home.path());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrency_can_be_decided_per_call() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(
        r#"
export const name = 'classifying'
export const inject = ['tools']
let running = 0, peak = 0
const body = async () => {
  running += 1
  peak = Math.max(peak, running)
  await sleep(150)
  const seen = peak
  running -= 1
  if (running === 0) peak = 0
  return String(seen)
}
export function apply(ctx) {
  ctx.tools.register(textTool('par_args', body, { isConcurrencySafe: (args) => args.safe === true }))
  ctx.tools.register(textTool('par_throw', body, { isConcurrencySafe: () => { throw new Error('classifier failed') } }))
  ctx.tools.register(textTool('par_truthy', body, { isConcurrencySafe: () => 'yes' }))
  ctx.tools.register(textTool('par_hang', body, { isConcurrencySafe: () => new Promise(() => {}) }))
  ctx.tools.register(textTool('par_ready', async () => {
    const mode = (name, args) => ctx.tools.executionMode({ name, arguments: args })
    return JSON.stringify([(await mode('par_args', { safe: true })).kind, (await mode('par_args', {})).kind, (await mode('par_throw', {})).kind, (await mode('no_such_tool', {})).kind])
  }))
}
"#,
    );
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "classifying", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "par_ready").await;
    let safe = json!({ "safe": true });
    gateway.push(calls(&[
        ("c1", "par_args", safe.clone()),
        ("c2", "par_args", safe),
    ]));
    gateway.push(calls(&[
        ("c3", "par_args", json!({})),
        ("c4", "par_args", json!({})),
    ]));
    gateway.push(calls(&[
        ("c5", "par_throw", json!({})),
        ("c6", "par_throw", json!({})),
    ]));
    gateway.push(calls(&[
        ("c7", "par_truthy", json!({})),
        ("c8", "par_truthy", json!({})),
    ]));
    gateway.push(call("c9", "par_ready", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-par", "go").await;
    let results = of_type(&events, "tool/result");
    let shown: Vec<&str> = results.iter().map(|event| result_text(event)).collect();
    assert_eq!(&shown[..2], ["2", "2"], "true runs together");
    assert_eq!(&shown[2..4], ["1", "1"], "not true is exclusive");
    assert_eq!(
        &shown[4..6],
        ["1", "1"],
        "a throwing classifier is exclusive"
    );
    assert_eq!(&shown[6..8], ["1", "1"], "a truthy answer is exclusive");
    assert_eq!(
        shown[8],
        r#"["parallel","exclusive","exclusive","exclusive"]"#
    );
}

const SERVICE_PLUGIN: &str = r#"
export const name = 'service'
export const inject = ['tools', 'agents']
export function apply(ctx) {
  ctx.tools.register({
    name: 'svc_leaf', description: 'leaf', isConcurrencySafe: true,
    parameters: { x: { type: 'number' } },
    output: { schema: { type: 'object', properties: { x: { type: 'number', required: true }, root: { type: 'string', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: 'text', text: `leaf ${value.x}` }] },
    execute: async (args, exec) => { exec.deferContext(note('from leaf')); return { x: args.x, root: exec.rootCallId } },
  })
  ctx.tools.register(textTool('svc_denied', async () => 'BODY RAN'))
  ctx.tools.register(textTool('svc_guarded', async () => 'BODY RAN'))
  ctx.tools.register(textTool('svc_ask', async () => 'approved body', { needsApproval: true }))
  ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'svc_denied' ? { kind: 'deny', reason: 'denied by policy' } : next())
  ctx.tools.guard((exec) => exec.name === 'svc_guarded' ? 'guard says no' : undefined)
  ctx.tools.register(textTool('svc_run', async (args, exec) => {
    const input = (name, callArgs = {}) => ({ callId: `n-${name}`, rootCallId: exec.rootCallId, name, arguments: callArgs, agent: exec.agent, signal: exec.signal })
    const out = {}
    out.get = (await ctx.tools.get('svc_leaf'))?.parameters?.properties?.x?.type
    out.missing = await ctx.tools.get('no_such_tool') === undefined
    out.listed = (await ctx.tools.schemas(exec.agent)).map((schema) => schema.name).includes('svc_leaf')
    out.mode = (await ctx.tools.executionMode({ name: 'svc_leaf', arguments: {} })).kind
    const leaf = await ctx.tools.execute(input('svc_leaf', { x: 7 }))
    out.leaf = { value: leaf.value, text: leaf.content[0].text, contexts: leaf.additionalContexts?.length ?? 0 }
    for (const context of leaf.additionalContexts ?? []) exec.deferContext(context)
    out.denied = (await ctx.tools.execute(input('svc_denied'))).content[0].text
    out.guarded = (await ctx.tools.execute(input('svc_guarded'))).content[0].text
    out.asked = (await ctx.tools.execute(input('svc_ask'))).content[0].text
    out.unknown = (await ctx.tools.execute(input('no_such_tool'))).error?.info?.code
    // 围栏同模型发起的调用：只读会话写不了
    out.fenced = (await ctx.tools.execute(input('write', { path: args.path, content: 'x' }))).isError
    // 取消：调用方的 signal 触发
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    const cancelled = await ctx.tools.execute({ ...input('gated', { mode: 'cancel' }), signal: controller.signal })
    out.cancelled = cancelled.error?.info?.code
    // 不在进行中的一轮里：要审批的调用失败，什么都不写
    const { agent, dispose } = await ctx.agents.create({})
    out.outside = (await ctx.tools.execute({ callId: 'o1', name: 'svc_ask', arguments: {}, agent, signal: new AbortController().signal })).content[0].text
    out.outsideEvents = (await agent.session.readEvents()).filter((event) => event.type === 'tool/call' || event.type === 'approval/asked').length
    await dispose()
    return JSON.stringify(out)
  }))
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_execute_tools_through_the_whole_pipeline() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(SERVICE_PLUGIN);
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "service", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "svc_run").await;
    let gated = gated_tool(&host, false);
    gated.set_open(false);
    auto_approve(&host.engine, Outcome::AllowedOnce);
    let path = workspace.path().join("fenced.txt");
    gateway.push(call(
        "c1",
        "svc_run",
        json!({ "path": path.to_string_lossy() }),
    ));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-svc", "go").await;
    let result = of_type(&events, "tool/result")[0];
    let out: Value =
        serde_json::from_str(result_text(result)).unwrap_or_else(|_| panic!("{result}"));
    assert_eq!(out["get"], "number");
    assert_eq!(out["missing"], true);
    assert_eq!(out["listed"], true);
    assert_eq!(out["mode"], "parallel");
    // 结果带 value；嵌套调用的 rootCallId 是传的值；上下文交回调用方，不自己排进插话
    assert_eq!(out["leaf"]["value"], json!({ "x": 7, "root": "c1" }));
    assert_eq!(out["leaf"]["text"], "leaf 7");
    assert_eq!(out["leaf"]["contexts"], 1);
    // pre-execute、guard 都拦得住，工具体不跑
    assert_eq!(out["denied"], "Error: denied by policy");
    assert_eq!(out["guarded"], "Error: guard says no");
    // 审批在进行中的这一轮里，写已核对的 approval 事件；批准后才跑
    assert_eq!(out["asked"], "approved body");
    assert_eq!(out["unknown"], "UNKNOWN_TOOL");
    assert_eq!(out["fenced"], true);
    assert!(!path.exists());
    // 取消是失败的结果，核心工具被丢掉
    assert_eq!(out["cancelled"], "ABORTED");
    assert_eq!(gated.dropped(), 1);
    // 不在一轮里要审批：同 0.12 失败，不写事件
    assert!(
        out["outside"]
            .as_str()
            .unwrap()
            .contains("outside an open turn"),
        "{out}"
    );
    assert_eq!(out["outsideEvents"], 0);
    // 不写 tool/call 与 tool/result：会话里只有模型发起的那一对
    let session = host.engine.session("session-svc").unwrap().unwrap();
    let all = session.events_json();
    assert_eq!(of_type(&all, "tool/call").len(), 1);
    assert_eq!(of_type(&all, "tool/result").len(), 1);
    assert_eq!(of_type(&all, "approval/asked").len(), 1);
    assert_eq!(
        of_type(&all, "approval/asked")[0]["data"]["callId"],
        "n-svc_ask"
    );
    // 带回来的上下文交给下一步的模型
    assert!(gateway.requests()[1].to_string().contains("from leaf"));
    session_shapes::check(home.path());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tool_run_context_defers_concludes_and_validates_output() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(
        r#"
export const name = 'run-context'
export const inject = ['tools']
let aborted = false
export function apply(ctx) {
  ctx.tools.register(textTool('rc_defer', async (_args, exec) => { exec.deferContext(note('deferred text')); return 'ok' }))
  ctx.tools.register(textTool('rc_user', async (_args, exec) => { exec.deferContext(note('pretending', 'user')); return 'ok' }))
  ctx.tools.register(textTool('rc_host_kind', async (_args, exec) => { exec.deferContext(note('host kind', 'runtime-context')); return 'ok' }))
  ctx.tools.register(textTool('rc_conclude', async (_args, exec) => { exec.concludeTurn(); return 'concluded' }))
  ctx.tools.register(textTool('rc_fail_conclude', async (_args, exec) => { exec.concludeTurn(); throw new Error('failed') }))
  ctx.tools.register(textTool('rc_root', async (_args, exec) => exec.rootCallId === exec.callId ? 'root' : 'nested'))
  ctx.tools.register(textTool('rc_bad_output', async () => 42))
  ctx.tools.register(textTool('rc_undefined', async () => undefined))
  ctx.tools.register(textTool('rc_slow', (_args, exec) => new Promise((resolve) => {
    exec.signal.addEventListener('abort', () => { aborted = true; resolve('late') }, { once: true })
  }), { timeoutMs: 100 }))
  ctx.tools.register(textTool('rc_aborted', async () => {
    await sleep(100)
    return String(aborted)
  }))
  let invalid = 'accepted'
  try { ctx.tools.register(textTool('rc_invalid_timeout', async () => 'x', { timeoutMs: -1 })) } catch (error) { invalid = error.message }
  ctx.tools.register(textTool('rc_invalid', async () => invalid))
}
"#,
    );
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "run-context", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "rc_invalid").await;
    let engine = &host.engine;

    // deferContext：下一步交给模型；来源写成已核对的通知，原来的 kind 留在摘要里
    gateway.push(call("c1", "rc_defer", json!({})));
    gateway.push(call("c2", "rc_host_kind", json!({})));
    gateway.push(text("one"));
    let events = run(engine, "session-rc", "a").await;
    let contexts: Vec<&Value> = of_type(&events, "user/message")
        .into_iter()
        .filter(|event| event["data"]["source"]["kind"] != "user")
        .filter(|event| {
            event["data"]["source"]["kind"] != "runtime-context"
                || event["data"]["content"][0]["text"] == "host kind"
        })
        .filter(|event| event["data"]["source"]["kind"] != "time-context")
        .collect();
    assert_eq!(
        contexts[0]["data"]["source"],
        json!({ "kind": "tool-jobs", "form": "notice", "summary": "my-plugin: deferred text" })
    );
    assert_eq!(
        contexts[1]["data"]["source"],
        json!({ "kind": "tool-jobs", "form": "notice", "summary": "runtime-context: host kind" })
    );
    let requests_before = gateway.requests().len();
    assert!(gateway.requests()[1].to_string().contains("deferred text"));

    // 不能冒充用户：工具体里当场报错
    gateway.push(call("c3", "rc_user", json!({})));
    gateway.push(text("two"));
    let events = run(engine, "session-rc", "b").await;
    let result = of_type(&events, "tool/result")[0];
    assert_eq!(result["data"]["message"]["isError"], true);
    assert!(result_text(result).contains("cannot have source kind user"));

    // concludeTurn：这一批都记下，不再请求模型
    gateway.push(calls(&[
        ("c4", "rc_conclude", json!({})),
        ("c5", "rc_root", json!({})),
    ]));
    let before = requests_before + 2;
    assert_eq!(gateway.requests().len(), before);
    let events = run(engine, "session-rc", "c").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(result_text(results[0]), "concluded");
    assert_eq!(result_text(results[1]), "root");
    assert_eq!(gateway.requests().len(), before + 1);
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "completed"
    );

    // 失败的结果不看它：这一轮接着走
    gateway.push(call("c6", "rc_fail_conclude", json!({})));
    gateway.push(text("three"));
    let events = run(engine, "session-rc", "d").await;
    assert_eq!(result_text(of_type(&events, "tool/result")[0]), "failed");
    assert_eq!(gateway.requests().len(), before + 3);

    // 结果按 output.schema 校验
    gateway.push(calls(&[
        ("c7", "rc_bad_output", json!({})),
        ("c8", "rc_undefined", json!({})),
    ]));
    gateway.push(text("four"));
    let events = run(engine, "session-rc", "e").await;
    let results = of_type(&events, "tool/result");
    for result in &results {
        assert_eq!(result_code(result), "INVALID_TOOL_OUTPUT", "{result}");
        assert!(result_text(result).contains("returned invalid output"));
    }

    // timeoutMs：到时记作超时，exec.signal 随之触发
    gateway.push(call("c9", "rc_slow", json!({})));
    gateway.push(call("c10", "rc_aborted", json!({})));
    gateway.push(call("c11", "rc_invalid", json!({})));
    gateway.push(text("five"));
    let events = run(engine, "session-rc", "f").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(result_code(results[0]), "TOOL_TIMEOUT");
    assert_eq!(result_text(results[1]), "true");
    assert!(result_text(results[2]).contains("timeoutMs must be a positive number"));
    session_shapes::check(home.path());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tool_events_are_observed_and_ask_carries_a_display_reason() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(
        r#"
export const name = 'observing'
export const inject = ['tools']
const seen = []
const handles = new Map()
let changes = 0
export function apply(ctx) {
  ctx.tools.register({
    name: 'obs_value', description: 'v', parameters: {},
    output: { schema: { type: 'object', properties: { n: { type: 'number', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: 'text', text: `n=${value.n}` }] },
    execute: async () => ({ n: 3 }),
  })
  ctx.tools.register(textTool('obs_change', async () => {
    const before = changes
    const off = ctx.tools.register(textTool('obs_temporary', async () => 'x'))
    await sleep(100)
    off()
    await sleep(100)
    return String(changes - before)
  }))
  ctx.tools.register(textTool('obs_dump', async () => JSON.stringify(seen)))
  ctx.tools.register(textTool('obs_ask', async () => 'asked', { needsApproval: true }))
  ctx.tools.register(textTool('obs_ask_bad', async () => 'asked', { needsApproval: true }))
  ctx.on('tools/pre-execute', async (exec, next) => {
    handles.set(exec.token, exec)
    if (exec.name === 'obs_ask') return { kind: 'ask', reason: 'audit reason', displayReason: { en: 'English', zh: '中文' } }
    if (exec.name === 'obs_ask_bad') return { kind: 'ask', reason: 'audit reason', displayReason: { zh: '只有中文' } }
    return next()
  })
  ctx.on('tools/result', (exec, result) => {
    seen.push({ name: exec.name, same: handles.get(exec.token) === exec, frozen: Object.isFrozen(result), isError: result.isError, value: result.value })
  })
  ctx.on('tools/change', () => { changes += 1 })
}
"#,
    );
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "observing", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "obs_ask_bad").await;
    let (mut interactions, approver) = (host.engine.interactions().watch(), host.engine.clone());
    let reasons = Arc::new(Mutex::new(Vec::new()));
    let recorded = reasons.clone();
    tokio::spawn(async move {
        while let Some(item) = interactions.recv().await {
            if let InteractionItem::Approval {
                id,
                reason,
                display_reason,
                ..
            } = item
            {
                recorded.lock().unwrap().push((reason, display_reason));
                approver.interactions().respond(&id, Outcome::AllowedOnce);
            }
        }
    });
    gateway.push(call("c1", "obs_value", json!({})));
    gateway.push(call("c2", "obs_change", json!({})));
    gateway.push(call("c3", "obs_ask", json!({})));
    gateway.push(call("c4", "obs_ask_bad", json!({})));
    gateway.push(call("c5", "no_such_tool", json!({})));
    gateway.push(call("c6", "obs_dump", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-obs", "go").await;
    let results = of_type(&events, "tool/result");
    assert_eq!(result_text(results[1]), "2", "register and unregister");
    let seen: Vec<Value> = serde_json::from_str(result_text(results[5])).unwrap();
    assert_eq!(seen[0]["name"], "obs_value");
    assert_eq!(seen[0]["same"], true, "the same handle as pre-execute");
    assert_eq!(seen[0]["frozen"], true);
    assert_eq!(seen[0]["value"], json!({ "n": 3 }));
    // 没有派发的（未知工具）也通知
    assert_eq!(seen[4]["name"], "no_such_tool");
    assert_eq!(seen[4]["isError"], true);
    let reasons = reasons.lock().unwrap();
    assert_eq!(reasons[0].0.as_deref(), Some("audit reason"));
    assert_eq!(reasons[0].1, Some(json!({ "en": "English", "zh": "中文" })));
    // 没有 en：形状不对，只是不用它，审批照常
    assert_eq!(reasons[1].1, None);
    assert_eq!(result_text(results[3]), "asked");
    // 给界面的说明不落盘
    let session = host.engine.session("session-obs").unwrap().unwrap();
    assert!(
        session
            .events_json()
            .iter()
            .filter(|event| event["type"] == "approval/asked")
            .all(|event| event["data"].get("displayReason").is_none())
    );
    session_shapes::check(home.path());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tool_cards_get_their_views_as_plugin_records() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let source = tool_plugin(
        r#"
export const name = 'viewing'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register(textTool('view_ok', async () => 'for the model', {
    presentCall: (args) => ({ card: 'generic', title: `Working on ${args.x}` }),
    presentResult: (args, result) => ({ card: 'generic', title: `Done ${args.x} ${result.isError}`, content: [{ type: 'text', text: 'SHOWN ON THE CARD' }] }),
  }))
  ctx.tools.register(textTool('view_none', async () => 'plain', {
    presentCall: () => undefined,
    presentResult: () => { throw new Error('presenter failed') },
  }))
  ctx.tools.register(textTool('view_bad', async () => 'plain', { presentCall: () => 'not a view' }))
}
"#,
    );
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "viewing", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "view_bad").await;
    gateway.push(call("c1", "view_ok", json!({ "x": "a" })));
    gateway.push(call("c2", "view_none", json!({})));
    gateway.push(call("c3", "view_bad", json!({})));
    gateway.push(text("Done."));
    let events = run(&host.engine, "session-view", "go").await;
    let kinds: Vec<&str> = events
        .iter()
        .filter_map(|event| event["type"].as_str())
        .filter(|kind| kind.starts_with("tool/") || kind.starts_with("plugin:tool-view"))
        .collect();
    assert_eq!(
        kinds,
        [
            "tool/call",
            "plugin:tool-view/call",
            "plugin:tool-view/result",
            "tool/result",
            "tool/call",
            "tool/result",
            "tool/call",
            "tool/result",
        ]
    );
    let call_view = of_type(&events, "plugin:tool-view/call")[0];
    assert_eq!(call_view["data"]["callId"], "c1");
    assert_eq!(call_view["data"]["view"]["title"], "Working on a");
    assert_eq!(call_view["ignorable"], true);
    let result_view = of_type(&events, "plugin:tool-view/result")[0];
    assert_eq!(result_view["data"]["view"]["title"], "Done a false");
    // 给模型的内容不变，给用户的不到模型
    assert_eq!(
        result_text(of_type(&events, "tool/result")[0]),
        "for the model"
    );
    assert!(
        gateway
            .requests()
            .iter()
            .all(|request| !request.to_string().contains("SHOWN ON THE CARD"))
    );
    session_shapes::check(home.path());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hook_listeners_see_the_cancellation_on_exec_signal() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let marker = home.path().join("aborted");
    let source = tool_plugin(
        r#"
export const name = 'signals'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register(textTool('sig_pre', async () => 'not reached'))
  ctx.tools.register(textTool('sig_post', async () => 'done'))
  const wait = (exec, label) => new Promise((resolve) => {
    exec.signal.addEventListener('abort', () => { writeFileSync('__MARKER__' + label, ''); resolve() }, { once: true })
  })
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'sig_pre') { await wait(exec, '-pre'); return { kind: 'cancel' } }
    return next()
  })
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.name === 'sig_post') await wait(exec, '-post')
    return next()
  })
}
"#,
    )
    .replace("__MARKER__", &marker.to_string_lossy());
    let Some(host) = tool_host(home.path(), workspace.path(), &url, "signals", &source).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    wait_for_tool(&host.engine, "sig_post").await;
    for (session, tool, label, code) in [
        (
            "session-sig-pre",
            "sig_pre",
            "-pre",
            "ABORTED_BEFORE_DISPATCH",
        ),
        ("session-sig-post", "sig_post", "-post", "ABORTED"),
    ] {
        gateway.push(call("c1", tool, json!({})));
        let running = {
            let engine = host.engine.clone();
            tokio::spawn(async move { run(&engine, session, "go").await })
        };
        assert!(
            eventually(|| host
                .engine
                .session(session)
                .unwrap()
                .is_some_and(|session| {
                    session
                        .events_json()
                        .iter()
                        .any(|event| event["type"] == "tool/call")
                }))
            .await
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        turn::cancel(&host.engine, session).unwrap();
        let events = tokio::time::timeout(Duration::from_secs(10), running)
            .await
            .expect("the cancelled turn did not end")
            .unwrap();
        assert_eq!(result_code(of_type(&events, "tool/result")[0]), code);
        let aborted = PathBuf::from(format!("{}{label}", marker.display()));
        assert!(
            eventually(|| aborted.is_file()).await,
            "{tool}: exec.signal did not fire"
        );
    }
}

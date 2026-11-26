//! 插件的数据目录与进程收尾：真起插件进程，内联的插件只经公开 SDK。
//!
//! - 宿主经 `activate` 给每个插件一个按包名编码的目录：同名的域互不相干，碰不到 `$FTAI_HOST_HOME/storages/`；
//! - 配置文档不合法时这个插件加载失败、别的照常，改配置后重新加载失败时插件页看得到，修好后消失；
//! - 结束进程之前（应用退出、换进程）有限地等它收尾：`exit` 送到、`ctx.effect` 跑了、写链落盘；不答复时到上限就走，之后被硬杀；
//!   崩溃时送不到。插件收尾时撤销了自己的拦截点，到下一代激活之前调用同样不派发。
//!
//! 需要先构建 TS 一侧：`pnpm --filter @ftai/plugin-runtime build`；找不到 node 或构建产物时跳过。

#[path = "../../agent/tests/support/session_shapes.rs"]
mod session_shapes;

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::State;
use axum::routing::post;
use ftai_agent::engine::{Engine, FollowItem};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_host::{TS_PLUGINS, TsPlugin, TsPlugins};
use ftai_remote::{REMOTE, Remote};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

const MODEL: &str = "deepseek/deepseek-v4-flash";

/// 模拟的模型网关：每次请求按顺序取一段预先写好的流式回复。
type Script = Arc<Mutex<VecDeque<Vec<Value>>>>;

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

async fn completions(State(script): State<Script>) -> String {
    let chunks = script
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

fn text(content: &str) -> Vec<Value> {
    vec![
        json!({ "choices": [{ "delta": { "content": content } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ]
}

fn tool_call(id: &str, name: &str) -> Vec<Value> {
    vec![
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": id, "function": { "name": name, "arguments": "{}" } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ]
}

async fn start_gateway(app: &App) -> Script {
    let script = Script::default();
    let router = Router::new()
        .route("/api/v1/llm/chat/completions", post(completions))
        .with_state(script.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    let model = ModelSpec {
        id: MODEL.into(),
        name: "DeepSeek V4 Flash".into(),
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
    };
    routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: "ftai".into(),
                display_name: "FTAI".into(),
                models: vec![model],
            },
            Arc::new(GatewayRoute(url)),
        )
        .unwrap();
    script
}

/// 跑一轮，返回这一轮推给界面的事件。
async fn run_turn(engine: &Arc<Engine>, session_id: &str) -> Vec<Value> {
    let session = engine.create(session_id, None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(
        engine,
        Prompt {
            session_id: session_id.to_owned(),
            request_id: format!("req-{session_id}"),
            texts: vec!["go".to_owned()],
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
        },
    )
    .await
    .unwrap();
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

/// 这一轮唯一一次工具调用的结果的错误码；调用成功时没有。
fn tool_result_code(events: &[Value]) -> Option<String> {
    let result = events
        .iter()
        .find(|event| event["type"] == "tool/result")
        .expect("a tool result");
    result["data"]["error"]["code"].as_str().map(str::to_owned)
}

#[path = "support/artifacts.rs"]
mod artifacts;

/// node 与插件运行时的构建产物；本机缺项跳过，CI 里缺项 panic。
fn runner() -> Option<PathBuf> {
    artifacts::runner_with(&[])
}

struct Host {
    app: App,
    plugins: Arc<TsPlugins>,
    home: tempfile::TempDir,
    script: Script,
}

impl Host {
    /// 写一个内联的插件，返回 `plugins` 要的一行。`__LOG__` 换成给插件记事的文件。
    fn source(home: &Path, name: &str, source: &str) -> Value {
        let path = home.join(format!("{}.mjs", name.replace(['@', '/'], "_")));
        std::fs::write(&path, with_log(home, source)).unwrap();
        json!({ "name": name, "entry": path })
    }

    /// 起一个只有 Agent 核心与 TS 插件进程的宿主。`prepare` 在进程起来之前准备数据目录。
    async fn start(plugins: &[(&str, &str)], prepare: impl FnOnce(&Path)) -> Option<Host> {
        Host::start_with(plugins, prepare, json!({})).await
    }

    /// 同 [`Host::start`]，`ts-plugins` 的配置另加 `extra` 里的键（如 `cli`）。
    async fn start_with(
        plugins: &[(&str, &str)],
        prepare: impl FnOnce(&Path),
        extra: Value,
    ) -> Option<Host> {
        let runner = runner()?;
        let home = tempfile::tempdir().unwrap();
        prepare(home.path());
        let rows: Vec<Value> = plugins
            .iter()
            .map(|(name, source)| Host::source(home.path(), name, source))
            .collect();
        let app = App::new();
        app.context()
            .provide(REMOTE, Arc::new(Remote::default()))
            .unwrap();
        let script = start_gateway(&app).await;
        app.register(ftai_agent::remote::plugin(EngineConfig {
            data_home: home.path().to_path_buf(),
            agents_home: home.path().join("agents"),
            default_cwd: home.path().to_path_buf(),
            http: ftai_llm::http_client().unwrap(),
        }))
        .unwrap();
        app.register(ftai_plugin_host::plugin()).unwrap();
        let mut config = json!({ "node": "node", "runner": runner, "plugins": rows });
        config
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        app.compose(&[("agent", Value::Null), ("ts-plugins", config)])
            .unwrap();
        // 依赖前一行异步提供的服务：刚组合完可能还报 Waiting
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let status = app.settled("ts-plugins").await.unwrap();
            if status == PluginStatus::Active {
                break;
            }
            assert!(Instant::now() < deadline, "ts-plugins is {status:?}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let plugins = app.context().get(TS_PLUGINS).unwrap();
        tokio::time::timeout(Duration::from_secs(20), plugins.activated(1))
            .await
            .expect("ts plugins did not activate");
        Some(Host {
            app,
            plugins,
            home,
            script,
        })
    }

    fn path(&self) -> &Path {
        self.home.path()
    }

    fn log(&self) -> Vec<Value> {
        read_log(self.path())
    }
}

fn with_log(home: &Path, source: &str) -> String {
    let log = home.join("log").to_string_lossy().replace('\\', "/");
    format!(
        "import {{ appendFileSync }} from 'node:fs'\nconst log = (entry) => appendFileSync('{log}', JSON.stringify(entry) + '\\n')\n{}",
        source.replace("__HOME__", &home.to_string_lossy().replace('\\', "/"))
    )
}

fn read_log(home: &Path) -> Vec<Value> {
    std::fs::read_to_string(home.join("log"))
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

async fn until(what: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

const NOTES: &str = r#"
import { defineDomain, domainTable } from '@ftai/plugin-sdk/host'
const SCHEMA = { parse: (value) => value, safeParse: () => ({ success: true }) }
const NOTES = defineDomain({ name: 'schedule', version: 1, tables: { items: domainTable(SCHEMA) } })
"#;

const CONFIG: &str = r#"
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(value) {
      if (value?.x !== undefined && typeof value.x !== 'number') return { issues: [{ message: 'expected number' }] }
      return { value: { x: 1, ...value } }
    },
  },
}
"#;

fn storing(name: &str, value: &str) -> String {
    format!(
        r#"{NOTES}
export const name = '{name}'
export const inject = ['storageDomain']
export async function apply(ctx) {{
  const domain = await ctx.storageDomain.open(NOTES)
  await domain.table('items').put('k', '{value}')
  log('{name} stored')
}}
"#
    )
}

fn table_of(path: &Path) -> Value {
    let document: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    document["tables"]["items"].clone()
}

/// `ctx.localInstall`：数据目录同存储用的那个；`ftai` 的位置来自宿主的配置，它与宿主只给插件进程的 `FTAI_WEB_PORT` 都不留在
/// 插件看得到的环境里，`cli.env` 只有插件进程启动环境里的 `FTAI_*`。
#[tokio::test]
async fn plugins_see_their_data_directory_and_the_cli_beside_the_host() {
    let source = r#"
export const name = '@scope/local'
export const inject = ['localInstall']
export function apply(ctx) {
  const { dataDir, cli } = ctx.localInstall
  log({ dataDir, cli, leaked: Object.keys(process.env).filter((key) => key === 'FTAI_CLI' || key === 'FTAI_WEB_PORT') })
}
"#;
    let cli = std::env::temp_dir().join("ftai-cli-for-test");
    let Some(host) =
        Host::start_with(&[("@scope/local", source)], |_| {}, json!({ "cli": cli })).await
    else {
        return;
    };
    until("the plugin to report", || !host.log().is_empty()).await;
    let entry = &host.log()[0];
    let data_dir = PathBuf::from(entry["dataDir"].as_str().unwrap());
    assert_eq!(
        data_dir,
        host.path().join("plugin-data").join("%40scope%2Flocal")
    );
    assert_eq!(entry["cli"]["path"], json!(cli));
    let env = entry["cli"]["env"].as_object().unwrap();
    let mut expected: Vec<String> = std::env::vars()
        .map(|(name, _)| name)
        .filter(|name| name.starts_with("FTAI_"))
        .collect();
    expected.sort();
    let mut seen: Vec<String> = env.keys().cloned().collect();
    seen.sort();
    assert_eq!(
        seen, expected,
        "only the launch environment's FTAI_* reach `cli.env`"
    );
    assert_eq!(entry["leaked"], json!([]));
    assert!(host.plugins.failures().is_empty());
}

/// 名字与核心的 `schedule` 域相同、包名带 scope 的两个插件：各写各的目录，核心的目录没有被碰。
#[tokio::test]
async fn the_host_gives_each_plugin_its_own_data_directory() {
    let first = storing("@scope/first", "from first");
    let second = storing("second.plugin", "from second");
    let Some(host) = Host::start(
        &[("@scope/first", &first), ("second.plugin", &second)],
        |home| {
            // 核心域的文件：插件打开同名的域不会读到它
            let core = home.join("storages");
            std::fs::create_dir_all(&core).unwrap();
            std::fs::write(core.join("schedule.json"), "core data").unwrap();
        },
    )
    .await
    else {
        return;
    };
    until("both plugins to store", || host.log().len() == 2).await;
    let data = host.path().join("plugin-data");
    assert_eq!(
        table_of(&data.join("%40scope%2Ffirst/storages/schedule.json")),
        json!({ "k": "from first" })
    );
    assert_eq!(
        table_of(&data.join("second%2Eplugin/storages/schedule.json")),
        json!({ "k": "from second" })
    );
    assert_eq!(
        std::fs::read_to_string(host.path().join("storages/schedule.json")).unwrap(),
        "core data"
    );
    assert!(host.plugins.failures().is_empty());
}

/// 配置文档在插件的数据目录里：不合法时只有这个插件加载失败，提示写明文件。
#[tokio::test]
async fn an_invalid_settings_document_fails_only_that_plugin() {
    let broken = format!(
        "{CONFIG}export const name = 'broken'\nexport function apply() {{ log('broken applied') }}\n"
    );
    let configured = format!(
        "{CONFIG}export const name = 'configured'\nexport function apply(ctx, config) {{ log(config) }}\n"
    );
    let Some(host) = Host::start(
        &[("broken", &broken), ("configured", &configured)],
        |home| {
            let data = home.join("plugin-data");
            std::fs::create_dir_all(data.join("broken")).unwrap();
            std::fs::write(data.join("broken/settings.json"), r#"{"x":"text"}"#).unwrap();
            std::fs::create_dir_all(data.join("configured")).unwrap();
            std::fs::write(data.join("configured/settings.json"), r#"{"x":5}"#).unwrap();
        },
    )
    .await
    else {
        return;
    };
    let failures = host.plugins.failures();
    assert_eq!(failures.len(), 1, "{failures:?}");
    assert_eq!(failures[0].name, "broken");
    assert_eq!(failures[0].code, "load_failed");
    assert!(
        failures[0].message.contains(
            &host
                .path()
                .join("plugin-data/broken/settings.json")
                .to_string_lossy()
                .into_owned()
        ),
        "{}",
        failures[0].message
    );
    assert_eq!(host.log(), vec![json!({ "x": 5 })]);
}

/// 插件进程自己发起的重新加载失败时，插件页看得到；下一次成功时消失。
#[tokio::test]
async fn a_failed_reload_shows_on_the_plugin_page_until_the_next_success() {
    let source = format!(
        r#"{CONFIG}
export const name = 'flaky'
export const inject = ['settings']
export function apply(ctx, config) {{
  log({{ x: config.x }})
  if (config.x === 2) throw new Error('refusing x = 2')
  if (config.x === 1) setTimeout(() => void ctx.settings.update('flaky', {{ x: 2 }}), 10)
}}
"#
    );
    let Some(host) = Host::start(&[("flaky", &source)], |_| {}).await else {
        return;
    };
    until("the reload to fail", || !host.plugins.failures().is_empty()).await;
    let failures = host.plugins.failures();
    assert_eq!(failures[0].name, "flaky");
    assert_eq!(failures[0].code, "load_failed");
    assert!(failures[0].message.contains("refusing x = 2"));
    assert_eq!(host.log(), vec![json!({ "x": 1 }), json!({ "x": 2 })]);
    // 用户改好文档，再从插件页启用
    std::fs::write(
        host.path().join("plugin-data/flaky/settings.json"),
        r#"{"x":3}"#,
    )
    .unwrap();
    host.plugins.disable("flaky").await.unwrap();
    host.plugins.enable("flaky").await.unwrap();
    assert!(host.plugins.failures().is_empty());
    assert_eq!(host.log().last(), Some(&json!({ "x": 3 })));
}

const WINDING_DOWN: &str = r#"
import { defineDomain, domainTable } from '@ftai/plugin-sdk/host'
const NOTES = defineDomain({ name: 'notes', version: 1, tables: { items: domainTable({ parse: (value) => value, safeParse: () => ({ success: true }) }) } })
export const name = 'winding'
export const inject = ['storageDomain']
export async function apply(ctx) {
  const table = (await ctx.storageDomain.open(NOTES)).table('items')
  log({ pid: process.pid })
  ctx.on('exit', (signal) => {
    log({ exit: signal })
    // 排进写链就返回：要等它落盘的是撤销
    void table.put('at-exit', 'flushed')
  })
  ctx.effect(() => () => log('effect'))
}
"#;

fn pid_of(log: &[Value]) -> u32 {
    log.iter()
        .find_map(|entry| entry["pid"].as_u64())
        .expect("the plugin logs its pid") as u32
}

fn process_alive(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// 应用退出：`exit` 送到，`ctx.effect` 跑了，写链落盘，都在结束进程之前。
#[tokio::test]
async fn exit_lets_the_process_wind_down_before_it_is_killed() {
    let Some(host) = Host::start(&[("winding", WINDING_DOWN)], |_| {}).await else {
        return;
    };
    until("the plugin to start", || !host.log().is_empty()).await;
    let started = Instant::now();
    host.plugins.exit().await;
    assert!(started.elapsed() < Duration::from_secs(2));
    let log = host.log();
    assert_eq!(&log[1..], &[json!({ "exit": "SIGTERM" }), json!("effect")]);
    assert_eq!(
        table_of(&host.path().join("plugin-data/winding/storages/notes.json")),
        json!({ "at-exit": "flushed" })
    );
    if cfg!(unix) {
        let pid = pid_of(&log);
        assert!(process_alive(pid));
        host.app.shutdown();
        until("the process to be killed", || !process_alive(pid)).await;
    }
}

/// 进程挂住（事件循环卡死，连答复都发不出）：到上限就走，之后被硬杀，不拖慢退出。
#[tokio::test]
async fn exit_gives_up_at_the_limit_when_the_process_hangs() {
    let source = r#"
export const name = 'hanging'
export function apply(ctx) {
  log({ pid: process.pid })
  ctx.on('exit', () => { for (;;) {} })
}
"#;
    let Some(host) = Host::start(&[("hanging", source)], |_| {}).await else {
        return;
    };
    until("the plugin to start", || !host.log().is_empty()).await;
    let started = Instant::now();
    host.plugins.exit().await;
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_millis(2900), "{elapsed:?}");
    assert!(elapsed < Duration::from_secs(4), "{elapsed:?}");
    if cfg!(unix) {
        let pid = pid_of(&host.log());
        host.app.shutdown();
        until("the process to be killed", || !process_alive(pid)).await;
    }
}

/// 崩溃时送不到：进程不在时立即返回，不等上限。
#[tokio::test]
async fn exit_does_not_wait_for_a_process_that_is_gone() {
    let source = "export const name = 'crashing'\nexport function apply(ctx) { ctx.on('exit', () => log('heard')); log({ pid: process.pid }) }\n";
    let Some(host) = Host::start(&[("crashing", source)], |_| {}).await else {
        return;
    };
    until("the plugin to start", || !host.log().is_empty()).await;
    host.plugins.kill();
    let mut state = host.plugins.state();
    tokio::time::timeout(
        Duration::from_secs(5),
        state.wait_for(|state| matches!(state, ftai_plugin_host::ProcessState::Down { .. })),
    )
    .await
    .unwrap()
    .unwrap();
    let started = Instant::now();
    host.plugins.exit().await;
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(!host.log().contains(&json!("heard")));
}

/// 换进程（装卸插件）同样先收尾：旧进程的写链落盘之后，新进程才读到它。
#[tokio::test]
async fn replacing_the_process_winds_the_old_one_down_first() {
    let Some(host) = Host::start(&[("winding", WINDING_DOWN)], |_| {}).await else {
        return;
    };
    until("the plugin to start", || !host.log().is_empty()).await;
    let plugins: Vec<TsPlugin> = host.plugins.plugins();
    host.plugins.set_plugins(plugins, Vec::new()).await.unwrap();
    let log = host.log();
    assert_eq!(log[1], json!({ "exit": "SIGTERM" }));
    assert_eq!(log[2], json!("effect"));
    assert!(log[3]["pid"].is_u64(), "{log:?}");
    assert_ne!(log[0]["pid"], log[3]["pid"]);
    assert_eq!(
        table_of(&host.path().join("plugin-data/winding/storages/notes.json")),
        json!({ "at-exit": "flushed" })
    );
}

/// 核心工具（进程内，插件进程不在时照常跑）：记下跑了几次。
struct CountingTool(Arc<AtomicUsize>);

impl ftai_agent::registry::ToolExecutor for CountingTool {
    fn execute(
        &self,
        _exec: ftai_ext::ToolExecution,
        _cwd: PathBuf,
    ) -> BoxFuture<'static, ftai_agent::registry::ToolResult> {
        self.0.fetch_add(1, Ordering::SeqCst);
        async { ftai_agent::registry::ToolResult::ok("done".to_owned()) }.boxed()
    }
}

/// 换进程时插件收尾撤销了自己的拦截点：声明了失败即拒绝的，到下一代激活之前同崩溃一样不放行，核心工具也不能趁这个空档绕过
/// 它们。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tool_checks_stay_closed_from_winding_down_until_the_next_generation() {
    winding_down(true).await;
}

/// 没声明失败即拒绝的拦截点：插件进程不在时当它没表态，重启期间别的会话的工具照常跑。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restarting_plugin_does_not_hold_up_every_session() {
    winding_down(false).await;
}

async fn winding_down(fail_closed: bool) {
    let source = format!(
        r#"
export const name = 'guarding'
export function apply(ctx) {{
  ctx.on('tools/pre-execute', (exec, next) => next(), {{ failClosed: {fail_closed} }})
}}
"#
    );
    let Some(host) = Host::start(&[("guarding", &source)], |_| {}).await else {
        return;
    };
    let engine = host.app.context().get(ENGINE).unwrap();
    let runs = Arc::new(AtomicUsize::new(0));
    engine
        .registry()
        .register(
            &host.app.context().child("core-tool"),
            None,
            ftai_agent::registry::Tool {
                schema: ftai_ext::ToolSchema {
                    name: "core_tool".into(),
                    description: "A core tool.".into(),
                    parameters: json!({ "type": "object", "properties": {} }),
                },
                executor: Arc::new(CountingTool(runs.clone())),
                needs_approval: false,
            },
        )
        .unwrap();
    let turn = |id: &'static str| {
        let mut script = host.script.lock().unwrap();
        script.push_back(tool_call(&format!("call-{id}"), "core_tool"));
        script.push_back(text("Finished."));
        drop(script);
        run_turn(&engine, id)
    };
    assert_eq!(tool_result_code(&turn("session-up").await), None);
    assert_eq!(runs.load(Ordering::SeqCst), 1);

    // 收尾已经做完：插件的监听者撤销了，进程还没结束
    host.plugins.exit().await;
    let (code, ran) = if fail_closed {
        (Some("TOOL_CHECKS_UNAVAILABLE"), 1)
    } else {
        (None, 2)
    };
    assert_eq!(
        tool_result_code(&turn("session-winding").await).as_deref(),
        code
    );
    assert_eq!(runs.load(Ordering::SeqCst), ran);

    // 下一代激活之后恢复
    host.plugins.kill();
    tokio::time::timeout(Duration::from_secs(20), host.plugins.activated(2))
        .await
        .expect("plugin process did not restart");
    assert_eq!(tool_result_code(&turn("session-back").await), None);
    assert_eq!(runs.load(Ordering::SeqCst), ran + 1);
    session_shapes::check(host.path());
}

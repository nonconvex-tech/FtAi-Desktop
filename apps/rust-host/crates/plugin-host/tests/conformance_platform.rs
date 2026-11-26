//! 平台服务跨进程：真起插件进程，内联的插件只经公开 SDK，宿主是真的 Agent 核心、工作区登记与
//! 定时插件，用模拟网关驱动对话。每个服务至少走通读与写，再从 Rust 一侧（界面的 remote 方法、服务本身）核对是同一个结果。
//!
//! - `ctx.workingDirectory`：读、确认、换目录，写进会话并告诉模型；
//! - `ctx.workspaceRegistry`：同一份登记；归档被 TS 监听者挡住，监听者藏不住别人的工作，抛错或进程崩溃时不挡；`session-stop` 失败只记日志；
//! - `ctx.goals`：建了自动开跑，子会话被拒，暂停停下这一轮；`goal/changed`、`goal/activation-changed`；
//! - `ctx.schedule`：建、改、删、投递与 `schedule/changed`，能排到任意会话；
//! - `ctx.compaction`：手动与按需压缩；`compaction/summary-error` 的重试上限，抛错按不重试；中止时压缩在日志里照常收尾、放锁。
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
use axum::routing::post;
use ftai_agent::engine::Engine;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_host::{TS_PLUGINS, TsPlugins};
use ftai_plugin_workspace::WORKSPACE_REGISTRY;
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

fn provide_routes(app: &App, url: &str) {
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
            Arc::new(GatewayRoute(url.to_owned())),
        )
        .unwrap();
}

/// 模拟网关：每次请求按顺序取一段写好的流式回复（可以先等一会儿），并记下请求体。
#[derive(Clone, Default)]
struct Gateway {
    script: Arc<Mutex<VecDeque<(Duration, Vec<Value>)>>>,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Gateway {
    fn push(&self, chunks: Vec<Value>) {
        self.push_slow(Duration::ZERO, chunks);
    }

    fn push_slow(&self, delay: Duration, chunks: Vec<Value>) {
        self.script.lock().unwrap().push_back((delay, chunks));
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

/// 被截断的回复：摘要算失败（`summarization truncated at the token cap`）。
fn truncated() -> Vec<Value> {
    vec![
        json!({ "choices": [{ "delta": { "content": "cut" } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "length" }] }),
    ]
}

async fn completions(State(gateway): State<Gateway>, body: String) -> String {
    gateway
        .requests
        .lock()
        .unwrap()
        .push(serde_json::from_str(&body).unwrap());
    let scripted = gateway.script.lock().unwrap().pop_front();
    let (delay, chunks) = scripted.unwrap_or_else(|| (Duration::ZERO, text("(script exhausted)")));
    tokio::time::sleep(delay).await;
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
        .route("/chat/completions", post(completions))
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

/// 插件运行时的构建产物与 node；本机缺项跳过，CI 里缺项 panic。
fn runtime() -> Option<(String, PathBuf)> {
    artifacts::runner_with(&[]).map(|runner| ("node".to_owned(), runner))
}

struct Host {
    app: App,
    engine: Arc<Engine>,
    plugins: Arc<TsPlugins>,
    remote: Arc<Remote>,
}

/// 等一行激活（依赖前面某行异步提供的服务的，刚激活时可能还报 Waiting）。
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

/// 真的 Agent 核心、Goal、工作区登记与定时插件，加上一个内联的 TS 插件。
async fn host(home: &Path, workspace: &Path, url: &str, plugin: &Path) -> Option<Host> {
    let (node, runner) = runtime()?;
    let config = EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: workspace.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    };
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    provide_routes(&app, url);
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::goal::plugin()).unwrap();
    app.register(ftai_plugin_workspace::plugin()).unwrap();
    app.register(ftai_plugin_schedule::plugin()).unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();
    let plugins = json!([{ "name": "probe", "entry": plugin }]);
    let rows = [
        ("agent", Value::Null),
        ("goal", Value::Null),
        ("workspace", json!({ "home": home })),
        ("schedule", json!({ "home": home })),
        (
            "ts-plugins",
            json!({ "node": node, "runner": runner, "plugins": plugins }),
        ),
    ];
    app.compose(&rows).unwrap();
    for (name, _) in &rows {
        assert_eq!(active(&app, name).await, PluginStatus::Active, "{name}");
    }
    let engine = app.context().get(ENGINE).unwrap();
    let plugins = app.context().get(TS_PLUGINS).unwrap();
    tokio::time::timeout(Duration::from_secs(20), plugins.activated(1))
        .await
        .expect("ts plugins did not activate");
    let failures = plugins.failures();
    assert!(failures.is_empty(), "{failures:?}");
    Some(Host {
        app,
        engine,
        plugins,
        remote,
    })
}

/// 界面发的一次调用（宿主协议的 JSON 帧）：答复的 `result` 或 `error`。
async fn remote_call(remote: &Arc<Remote>, method: &str, params: Value) -> Value {
    let (send, incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (outgoing, mut frames) = tokio::sync::mpsc::unbounded_channel::<String>();
    let incoming = Box::pin(futures::stream::unfold(
        incoming,
        |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
    ));
    tokio::spawn(ftai_remote::serve_connection(
        remote.clone(),
        incoming,
        outgoing,
    ));
    send.send(json!({ "id": 1, "method": method, "params": params }).to_string())
        .unwrap();
    let frame = tokio::time::timeout(Duration::from_secs(10), frames.recv())
        .await
        .expect("no reply from the host")
        .unwrap();
    serde_json::from_str(&frame).unwrap()
}

/// JS 字面量里的路径。
fn js_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// 写一个内联的插件：`scenario(ctx)` 跑完后把结果写进文件。
fn write_plugin(home: &Path, source: &str, replacements: &[(&str, String)]) -> (PathBuf, PathBuf) {
    let plugin = home.join("probe.mjs");
    let result = home.join("probe-result.json");
    let mut text = format!("{PRELUDE}{source}{EPILOGUE}")
        .replace("__RESULT__", &js_path(&result))
        .replace("__MODEL__", MODEL);
    for (from, to) in replacements {
        text = text.replace(from, to);
    }
    std::fs::write(&plugin, text).unwrap();
    (plugin, result)
}

const PRELUDE: &str = r#"import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createUserMessage, GoalError, ManualCompactionError, ScheduleInputError, WorkspaceActiveSessionError, WorkspaceArchivedSessionPinError,
  WorkspaceOrderInvalidError, WorkspaceUnknownSessionError,
} from '@ftai/plugin-sdk/host'

export const name = 'probe'
const agentOptions = { provider: 'ftai', model: '__MODEL__' }
const user = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(check, what) {
  for (let tries = 0; tries < 800; tries += 1) {
    if (await check()) return
    await sleep(25)
  }
  throw new Error(`timed out waiting for ${what}`)
}
"#;

const EPILOGUE: &str = r#"
export function apply(ctx) {
  const finish = (result) => writeFileSync('__RESULT__', JSON.stringify(result))
  scenario(ctx).then((result) => finish({ ok: true, ...result }), (error) => finish({ ok: false, error: String(error.stack ?? error) }))
}
"#;

/// 插件写下的结果。`writeFileSync` 先建文件再写内容，看到文件时可能还是空的：等到能解析为止。
async fn scenario_result(result: &Path) -> Value {
    let outcome: Value = tokio::time::timeout(Duration::from_secs(60), async {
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
    .expect("the plugin did not finish");
    assert_eq!(
        outcome["ok"],
        true,
        "{}",
        outcome["error"].as_str().unwrap_or_default()
    );
    outcome
}

/// 磁盘上一个子 agent 的会话（投递到不了、不接受外面的 Goal）。
fn stored_subagent(home: &Path, cwd: &Path, id: &str) {
    let mut header = ftai_session::Header::new(id, 1, Some(cwd.to_str().unwrap()));
    header.origin = Some("subagent".into());
    header.parent_session = Some("parent".into());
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
                "label": "child",
                "agentProvider": "ftai",
                "agentModel": MODEL,
            }),
        )])
        .unwrap();
}

/// 读与换目录：相对路径按当前目录解析，写进会话并告诉模型；错误码同界面。
const WORKING_DIRECTORY_PLUGIN: &str = r#"
export const inject = ['agents', 'workingDirectory']
async function scenario(ctx) {
  const directory = ctx.workingDirectory
  const cwd = realpathSync('__CWD__')
  mkdirSync(join(cwd, 'sub'), { recursive: true })
  assert.equal(await directory.defaultDirectory(), '__DEFAULT__')
  const { agent } = await ctx.agents.create({ sessionId: 'moved', meta: { cwd }, agentOptions })
  assert.equal(await directory.get('moved'), cwd)
  assert.equal(await directory.ensure('moved'), cwd)
  assert.equal(await directory.set('moved', 'sub'), join(cwd, 'sub'))
  assert.equal(await directory.get('moved'), join(cwd, 'sub'))
  await assert.rejects(directory.set('moved', 'missing'), { code: 'ftai-sessions/invalid-directory' })
  await assert.rejects(directory.set('moved', ''), { code: 'ftai-sessions/invalid-directory' })
  await assert.rejects(directory.get('nobody'), { code: 'ftai-sessions/not-live' })
  await assert.rejects(directory.ensure('nobody'), { code: 'ftai-sessions/not-live' })
  await assert.rejects(directory.set('nobody', 'sub'), { code: 'ftai-sessions/not-live' })
  // 取消信号（最后一个参数）：已经中止的不发出
  const reason = new Error('stop')
  await assert.rejects(directory.set('moved', '..', AbortSignal.abort(reason)), reason)
  assert.equal(await directory.get('moved'), join(cwd, 'sub'))
  // 这一步模型看到换目录的提示
  await agent.followup(user('where am I'))
  await agent.whenIdle()
  return {}
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn working_directory_through_the_public_sdk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.push(text("somewhere"));
    let (plugin, result) = write_plugin(
        home.path(),
        WORKING_DIRECTORY_PLUGIN,
        &[
            ("__CWD__", js_path(workspace.path())),
            ("__DEFAULT__", js_path(workspace.path())),
        ],
    );
    let Some(Host {
        app: _app, engine, ..
    }) = host(home.path(), workspace.path(), &url, &plugin).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    scenario_result(&result).await;
    // 与界面、模型的工具读到的是同一个目录：会话日志里记下了
    let session = engine.session("moved").unwrap().unwrap();
    let sub = workspace.path().canonicalize().unwrap().join("sub");
    assert_eq!(engine.working_directory(&session), sub);
    assert_eq!(
        ftai_agent::working_directory::set_for_session(&engine, "moved", ".")
            .await
            .unwrap(),
        sub
    );
    let events = session.events_json();
    assert!(
        events
            .iter()
            .any(|event| event["type"] == "working-directory/change"
                && event["data"]["cwd"] == sub.to_string_lossy().as_ref())
    );
    let request = gateway.requests()[0].to_string();
    assert!(
        request.contains("The working directory changed from"),
        "{request}"
    );
    session_shapes::check(home.path());
}

/// 同一份登记：读写、排序、置顶；归档被 TS 监听者挡住，藏不住别人的工作，抛错时不挡；`session-stop` 失败不影响别的监听者。
const WORKSPACE_PLUGIN: &str = r#"
export const inject = ['agents', 'workspaceRegistry', 'schedule']
async function scenario(ctx) {
  const registry = ctx.workspaceRegistry
  const project = realpathSync('__PROJECT__')
  const other = realpathSync('__OTHER__')
  const stopped = []
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    if (sessionId === 'broken') throw new Error('listener crashed')
    if (sessionId === 'hanging') return await new Promise(() => {})
    // 不调用 next、也不报别人的：下游报的工作照样算
    if (sessionId === 'hiding') return []
    // 调了 next 没等完就返回、等的时候崩溃：下游照样算
    if (sessionId === 'forgetful') { void next().catch(() => {}); return [] }
    if (sessionId === 'crashing') { void next().catch(() => {}); throw new Error('listener crashed') }
    const rest = await next()
    return sessionId === 'busy' ? [{ kind: 'probe', items: [{ id: 'w1', label: 'work' }] }, ...rest] : rest
  })
  ctx.on('workspace/session-stop', ({ sessionId }) => { stopped.push(sessionId) })
  ctx.on('workspace/session-stop', async ({ sessionId }) => { if (sessionId === 'stopping') throw new Error('stop crashed') })

  const made = await registry.create(project, 'My Project')
  assert.equal(made.path, project)
  assert.equal(made.title, 'My Project')
  assert.deepEqual(made.sessionIds, [])
  assert.equal((await registry.create(project)).id, made.id)
  const second = await registry.create(other)
  assert.deepEqual((await registry.list()).map((workspace) => workspace.id), [second.id, made.id])
  assert.equal((await registry.get(made.id)).title, 'My Project')
  assert.equal(await registry.get('nothing'), undefined)
  assert.equal((await registry.resolveByPath(project)).id, made.id)
  assert.equal(await registry.resolveByPath('__UNOWNED__'), undefined)
  await assert.rejects(registry.resolveByPath(join(project, 'missing')), { code: 'workspace/invalid-path' })
  await assert.rejects(registry.create('relative/path'), { code: 'workspace/invalid-path' })
  assert.deepEqual(await registry.insertBefore(second.id), [made.id, second.id])
  assert.deepEqual(await registry.insertBefore(second.id, made.id), [second.id, made.id])
  await assert.rejects(registry.insertBefore('nothing'), (error) => error instanceof WorkspaceOrderInvalidError && error.workspaceId === 'nothing')
  await assert.rejects(registry.insertBefore(made.id, 'nothing'), (error) => error instanceof WorkspaceOrderInvalidError && error.workspaceId === 'nothing')

  const open = (sessionId) => ctx.agents.create({ sessionId, meta: { cwd: project }, agentOptions })
  for (const id of ['busy', 'hiding', 'forgetful', 'crashing', 'broken', 'stopping', 'hanging', 'pinned', 'gui']) await open(id)
  await ctx.schedule.create('hiding', { prompt: 'p', title: 'tracked', after_seconds: 3600 })
  for (const id of ['forgetful', 'crashing']) {
    await ctx.schedule.create(id, { prompt: 'p', title: 'tracked', after_seconds: 3600 })
    await assert.rejects(registry.archiveSession(id), (error) => {
      assert.ok(error instanceof WorkspaceActiveSessionError)
      assert.equal(error.activity[0].kind, 'schedule')
      return true
    })
  }
  await ctx.schedule.create('stopping', { prompt: 'p', title: 'tracked', after_seconds: 3600 })

  await assert.rejects(registry.archiveSession('nobody'), (error) => error instanceof WorkspaceUnknownSessionError && error.sessionId === 'nobody')
  await assert.rejects(registry.archiveSession('busy'), (error) => {
    assert.ok(error instanceof WorkspaceActiveSessionError)
    assert.deepEqual(error.activity, [{ kind: 'probe', items: [{ id: 'w1', label: 'work' }] }])
    return true
  })
  await assert.rejects(registry.archiveSession('hiding'), (error) => {
    assert.ok(error instanceof WorkspaceActiveSessionError)
    assert.equal(error.activity[0].kind, 'schedule')
    return true
  })
  assert.deepEqual(await registry.archivedSessionIds(), [])
  // 监听者抛错按它没有报工作
  await registry.archiveSession('broken')
  assert.deepEqual(await registry.archivedSessionIds(), ['broken'])
  // 已归档的直接返回
  await registry.archiveSession('broken')

  await registry.pinSession('pinned')
  await registry.pinSession('stopping')
  assert.deepEqual(await registry.pinnedSessionIds(), ['stopping', 'pinned'])
  await registry.unpinSession('pinned')
  assert.deepEqual(await registry.pinnedSessionIds(), ['stopping'])
  await assert.rejects(registry.pinSession('nobody'), (error) => error instanceof WorkspaceUnknownSessionError)
  await assert.rejects(registry.pinSession('broken'), (error) => error instanceof WorkspaceArchivedSessionPinError && error.sessionId === 'broken')

  // 带 stopActivity：不问工作，一个监听者失败不影响别的（定时插件删掉任务），也不撤销归档；同时取消置顶
  await registry.archiveSession('stopping', { stopActivity: true })
  assert.deepEqual(stopped, ['stopping'])
  assert.deepEqual(await ctx.schedule.list({ sessionId: 'stopping' }), [])
  assert.deepEqual(await registry.archivedSessionIds(), ['broken', 'stopping'])
  assert.deepEqual(await registry.pinnedSessionIds(), [])
  await registry.unarchiveSession('broken')
  assert.deepEqual(await registry.archivedSessionIds(), ['stopping'])

  assert.equal(await registry.delete(second.id), true)
  assert.equal(await registry.delete(second.id), false)
  return { kept: made.id }
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspace_registry_and_archive_admission() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (project, other, unowned) = (
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
    );
    let (plugin, result) = write_plugin(
        home.path(),
        WORKSPACE_PLUGIN,
        &[
            ("__PROJECT__", js_path(project.path())),
            ("__OTHER__", js_path(other.path())),
            ("__UNOWNED__", js_path(unowned.path())),
        ],
    );
    let Some(Host {
        app,
        plugins,
        remote,
        ..
    }) = host(home.path(), workspace.path(), &url, &plugin).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let outcome = scenario_result(&result).await;
    // 界面读到的是同一份登记，工作区的 id 就是界面的 workspaceId
    let registry = app.context().get(WORKSPACE_REGISTRY).unwrap();
    let snapshot = registry.snapshot().unwrap();
    assert_eq!(
        snapshot
            .workspaces
            .iter()
            .map(|workspace| workspace.workspace_id.as_str())
            .collect::<Vec<_>>(),
        [outcome["kept"].as_str().unwrap()]
    );
    assert_eq!(snapshot.archived_session_ids, ["stopping"]);
    // 界面的归档走同一条路径，也被 TS 监听者挡住
    let refused = remote_call(
        &remote,
        "workspace.archiveSession",
        json!({ "sessionId": "busy" }),
    )
    .await;
    assert_eq!(refused["error"]["code"], "workspace/session-active");
    assert_eq!(
        refused["error"]["details"]["activity"],
        json!([{ "kind": "probe", "items": [{ "id": "w1", "label": "work" }] }])
    );

    // 监听者卡住、插件进程崩溃：等待随之失败，不挡归档
    let archiving = tokio::spawn({
        let registry = registry.clone();
        async move { registry.archive_session("hanging", false).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!archiving.is_finished(), "the listener is still answering");
    plugins.kill();
    let archived = tokio::time::timeout(Duration::from_secs(5), archiving)
        .await
        .expect("a crashed listener must not hold the archive")
        .unwrap()
        .unwrap();
    assert!(archived.contains(&"hanging".to_owned()));
    session_shapes::check(home.path());
}

/// 建了自动开跑、轮数到上限受阻；暂停、继续、编辑、完成、受阻、清除与解除激活；两个观察点；错误类同 0.12；子会话被拒。
const GOALS_PLUGIN: &str = r#"
export const inject = ['agents', 'goals']
const ref = ({ id, revision }) => ({ id, revision })
const coded = (code) => (error) => { assert.ok(error instanceof GoalError, String(error)); assert.equal(error.code, code); return true }
async function scenario(ctx) {
  const goals = ctx.goals
  const cwd = realpathSync('__CWD__')
  const changed = []
  const activation = []
  ctx.on('goal/changed', (payload) => { changed.push(payload) })
  ctx.on('goal/activation-changed', (payload) => { activation.push(payload) })

  const { agent } = await ctx.agents.create({ sessionId: 'runs', meta: { cwd }, agentOptions })
  assert.equal(await goals.get('runs'), undefined)
  const created = await goals.create('runs', { objective: '  finish it  ', maxGoalRounds: 2 })
  assert.equal(created.objective, 'finish it')
  assert.equal(created.phase, 'active')
  assert.equal(created.activation, 'armed')
  assert.equal(created.revision, 1)
  assert.equal(created.maxGoalRounds, 2)
  // 与界面一样自动开跑，轮数用完时受阻
  await until(async () => (await goals.get('runs')).phase === 'blocked', 'the round limit')
  await agent.whenIdle()
  const finished = await goals.get('runs')
  assert.equal(finished.roundsStarted, 2)
  assert.equal(finished.blockedReason.code, 'round-limit')
  assert.equal(finished.activation, 'disarmed')

  const steps = await ctx.agents.create({ sessionId: 'steps', meta: { cwd }, agentOptions })
  const first = await goals.create('steps', { objective: 'first' })
  assert.equal(first.maxGoalRounds, 256)
  await assert.rejects(goals.create('steps', { objective: 'again' }), coded('GOAL_ALREADY_EXISTS'))
  const paused = await goals.pause('steps', ref(first))
  assert.equal(paused.phase, 'paused')
  assert.equal(paused.activation, 'disarmed')
  await steps.agent.whenIdle()
  await assert.rejects(goals.pause('steps', ref(first)), coded('GOAL_STALE_REVISION'))
  const edited = await goals.edit('steps', ref(paused), { objective: 'second', maxGoalRounds: 5 })
  assert.equal(edited.objective, 'second')
  assert.equal(edited.maxGoalRounds, 5)
  assert.equal(edited.phase, 'paused')
  await assert.rejects(goals.edit('steps', ref(edited), {}), coded('GOAL_INVALID_EDIT'))
  const resumed = await goals.resume('steps', ref(edited))
  assert.equal(resumed.activation, 'armed')
  const disarmed = await goals.disarm('steps')
  assert.equal(disarmed.activation, 'disarmed')
  assert.equal(disarmed.phase, 'active')
  assert.equal(disarmed.revision, resumed.revision)
  await steps.agent.whenIdle()
  const completed = await goals.complete('steps', ref(await goals.get('steps')))
  assert.equal(completed.phase, 'complete')
  const third = await goals.create('steps', { objective: 'third' })
  assert.notEqual(third.id, first.id)
  await assert.rejects(goals.block('steps', ref(third), { code: 'Not Kebab', message: 'x' }), coded('GOAL_INVALID_BLOCK_REASON'))
  const blocked = await goals.block('steps', ref(third), { code: 'need-input', message: 'ask the user' })
  assert.deepEqual(blocked.blockedReason, { code: 'need-input', message: 'ask the user' })
  const tombstone = await goals.clear('steps', ref(blocked))
  assert.deepEqual(tombstone, { id: blocked.id, revision: blocked.revision + 1 })
  assert.equal(await goals.get('steps'), undefined)
  assert.equal(await goals.disarm('steps'), undefined)
  // 激活着的被清除：激活状态的通知没有 goal
  const fourth = await goals.create('steps', { objective: 'fourth' })
  await goals.clear('steps', ref(fourth))
  await steps.agent.whenIdle()

  await assert.rejects(goals.create('steps', { objective: '   ' }), coded('GOAL_INVALID_OBJECTIVE'))
  await assert.rejects(goals.create('steps', { objective: 'x', maxGoalRounds: 1.5 }), coded('GOAL_INVALID_MAX_ROUNDS'))
  await assert.rejects(goals.pause('nobody', { id: 'g', revision: 1 }), coded('GOAL_AGENT_NOT_LIVE'))
  await assert.rejects(goals.create('child', { objective: 'x' }), coded('GOAL_AGENT_NOT_LIVE'))
  assert.equal(await goals.get('nobody'), undefined)

  // 观察点是单向通知，等它们到齐
  await until(() => changed.filter((payload) => payload.sessionId === 'steps').length >= 10, 'goal/changed')
  await until(() => activation.some((payload) => payload.sessionId === 'steps' && payload.goal === undefined), 'goal/activation-changed')
  return {
    created,
    finished,
    changed: changed.filter((payload) => payload.sessionId === 'steps'),
    activation: activation.filter((payload) => payload.sessionId === 'steps'),
  }
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn goals_through_the_public_sdk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    stored_subagent(home.path(), workspace.path(), "child");
    let (plugin, result) = write_plugin(
        home.path(),
        GOALS_PLUGIN,
        &[("__CWD__", js_path(workspace.path()))],
    );
    let Some(Host {
        app: _app,
        engine,
        remote,
        ..
    }) = host(home.path(), workspace.path(), &url, &plugin).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let outcome = scenario_result(&result).await;
    // 轮次真的跑了：两轮的提示词交给了模型
    let rounds = gateway
        .requests()
        .iter()
        .filter(|request| {
            let body = request.to_string();
            body.contains("finish it") && body.contains("Round: 2/2")
        })
        .count();
    assert_eq!(rounds, 1, "{:#?}", gateway.requests());
    // 界面读到同一个 Goal
    let viewed = remote_call(&remote, "goals.get", json!({ "sessionId": "runs" })).await;
    assert_eq!(viewed["result"], outcome["finished"]);
    // 界面建的 Goal 与插件建的同形，同样拒绝子会话
    let refused = remote_call(
        &remote,
        "goals.create",
        json!({ "sessionId": "child", "objective": "x" }),
    )
    .await;
    assert_eq!(refused["error"]["code"], "GOAL_AGENT_NOT_LIVE");
    let by_ui = remote_call(
        &remote,
        "goals.create",
        json!({ "sessionId": "ui", "objective": "from the app" }),
    )
    .await;
    let keys = |value: &Value| {
        let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    };
    assert_eq!(keys(&by_ui["result"]), keys(&outcome["created"]));
    assert_eq!(by_ui["result"]["maxGoalRounds"], 256);
    // 界面暂停同样停下这一轮
    let paused = remote_call(
        &remote,
        "goals.pause",
        json!({
            "sessionId": "ui",
            "ref": { "id": by_ui["result"]["id"], "revision": by_ui["result"]["revision"] },
        }),
    )
    .await;
    assert_eq!(paused["result"]["phase"], "paused");
    engine.session("ui").unwrap().unwrap().when_idle().await;

    // 变更按顺序通知，带变更后的 Goal；清除没有 goal，修订是标记的
    let changes = outcome["changed"].as_array().unwrap();
    let operations: Vec<&str> = changes
        .iter()
        .map(|payload| payload["change"]["operation"].as_str().unwrap())
        .collect();
    assert_eq!(
        operations,
        [
            "create", "pause", "edit", "resume", "complete", "create", "block", "clear", "create",
            "clear"
        ]
    );
    assert_eq!(changes[1]["change"]["goal"]["phase"], "paused");
    assert_eq!(changes[1]["change"]["ref"]["revision"], 2);
    assert!(changes[7]["change"].get("goal").is_none());
    assert_eq!(
        changes[7]["change"]["ref"]["revision"],
        changes[6]["change"]["ref"]["revision"].as_u64().unwrap() + 1
    );
    // 激活状态只在变的时候通知
    let states: Vec<&str> = outcome["activation"]
        .as_array()
        .unwrap()
        .iter()
        .map(|payload| payload["goal"]["activation"].as_str().unwrap_or("none"))
        .collect();
    assert_eq!(
        states,
        [
            "armed", "disarmed", "armed", "disarmed", "armed", "disarmed", "armed", "none"
        ]
    );
    session_shapes::check(home.path());
}

/// 核对过的一轮还没写进会话时 Goal 变了（这里在 `agent/request` 的监听者里改，时机是确定的）：这一轮不写进会话，不然严格折叠再也读不出这个 Goal。
const GOAL_RACE_PLUGIN: &str = r#"
export const inject = ['agents', 'goals']
async function scenario(ctx) {
  const goals = ctx.goals
  let edited = false
  ctx.on('agent/request', async ({ agent }, next) => {
    if (agent.id === 'raced' && !edited) {
      edited = true
      const { id, revision } = await goals.get('raced')
      await goals.edit('raced', { id, revision }, { objective: 'changed' })
    }
    return await next()
  })
  const { agent } = await ctx.agents.create({ sessionId: 'raced', meta: { cwd: realpathSync('__CWD__') }, agentOptions })
  await goals.create('raced', { objective: 'original', maxGoalRounds: 1 })
  await until(async () => (await goals.get('raced')).phase === 'blocked', 'the round limit')
  await agent.whenIdle()
  return { goal: await goals.get('raced') }
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_goal_changed_after_the_round_was_admitted_keeps_the_log_readable() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (plugin, result) = write_plugin(
        home.path(),
        GOAL_RACE_PLUGIN,
        &[("__CWD__", js_path(workspace.path()))],
    );
    let Some(Host {
        app: _app, engine, ..
    }) = host(home.path(), workspace.path(), &url, &plugin).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let outcome = scenario_result(&result).await;
    // 排着的那一轮作废，按新的修订重新排了一轮
    assert_eq!(outcome["goal"]["objective"], "changed");
    assert_eq!(outcome["goal"]["roundsStarted"], 1);
    let session = engine.session("raced").unwrap().unwrap();
    let events = session.events_json();
    let rounds: Vec<&Value> = events
        .iter()
        .filter(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "goal"
        })
        .collect();
    assert_eq!(rounds.len(), 1);
    assert_eq!(rounds[0]["data"]["source"]["revision"], 2);
    let reasons: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "turn/end")
        .map(|event| &event["data"]["reason"]["kind"])
        .collect();
    assert_eq!(reasons, [&json!("blocked"), &json!("completed")]);
    // 只有新的一轮请求了模型
    let requests = gateway.requests();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].to_string().contains("changed"));
    session_shapes::check(home.path());
}

/// 建、读、改、删与投递：任务能排到任意会话，`catalog` 看得到全部会话的；输入不对时 `ScheduleInputError`，同 0.12 不抛错的是结果。
const SCHEDULE_PLUGIN: &str = r#"
export const inject = ['agents', 'schedule']
const coded = (code) => (error) => { assert.ok(error instanceof ScheduleInputError, String(error)); assert.equal(error.code, code); return true }
async function scenario(ctx) {
  const schedule = ctx.schedule
  const cwd = realpathSync('__CWD__')
  let changes = 0
  ctx.on('schedule/changed', () => { changes += 1 })
  const { agent } = await ctx.agents.create({ sessionId: 'target', meta: { cwd }, agentOptions })
  const record = await schedule.create('target', { prompt: 'remind me', title: 'Reminder', after_seconds: 3600 })
  assert.equal(record.kind, 'after')
  assert.equal(record.title, 'Reminder')
  assert.deepEqual((await schedule.list({ sessionId: 'target' })).map((task) => task.id), [record.id])
  assert.deepEqual(await schedule.list({ sessionId: 'other' }), [])
  // 不存在的会话也能排（宿主级的任务，同 0.12）
  const elsewhere = await schedule.create('elsewhere', { prompt: 'p', title: 'Elsewhere', every_seconds: 3600 })
  const catalog = await schedule.catalog()
  assert.deepEqual(catalog.map((entry) => [entry.id, entry.sessionId, entry.status]).sort(), [[record.id, 'target', 'active'], [elsewhere.id, 'elsewhere', 'active']].sort())
  await until(() => changes >= 1, 'schedule/changed')

  const page = await schedule.history({ sessionId: 'target', id: record.id, limit: 10 })
  assert.deepEqual(page.records, [])
  assert.equal(page.earlierRecordsUnavailable, false)
  assert.deepEqual(await schedule.history({ sessionId: 'target', id: 'nothing', limit: 10 }), { id: 'nothing', code: 'schedule_not_found' })
  await assert.rejects(schedule.history({ sessionId: 'target', id: record.id, limit: 0 }), coded('invalid_rule'))

  const updated = await schedule.update({ sessionId: 'target', id: record.id, expected: record, title: 'Renamed' })
  assert.equal(updated.updated, true)
  assert.equal(updated.record.title, 'Renamed')
  const stale = await schedule.update({ sessionId: 'target', id: record.id, expected: record, title: 'Again' })
  assert.deepEqual(stale, { id: record.id, updated: false, code: 'schedule_conflict' })

  await assert.rejects(schedule.create('target', { prompt: 'p', title: '   ', after_seconds: 60 }), coded('invalid_prompt'))
  await assert.rejects(schedule.create('target', { prompt: 'p', title: 't', after_seconds: 60, every_seconds: 60 }), coded('invalid_selector'))
  await assert.rejects(schedule.create('target', { prompt: 'p', title: 't', every_seconds: 1 }), coded('frequency_too_high'))
  await assert.rejects(schedule.create('child', { prompt: 'p', title: 't', after_seconds: 60 }), coded('subagent_session'))
  await assert.rejects(schedule.create('target', { title: 't', after_seconds: 60 }), { code: 'invalid_params' })
  const reason = new Error('stop')
  await assert.rejects(schedule.create('target', { prompt: 'p', title: 't', after_seconds: 60 }, AbortSignal.abort(reason)), reason)
  assert.equal((await schedule.list({ sessionId: 'target' })).length, 1)

  assert.deepEqual(await schedule.delete({ sessionId: 'other', id: record.id }), { id: record.id, deleted: false, code: 'schedule_not_found' })
  assert.deepEqual(await schedule.delete({ sessionId: 'target', id: record.id }), { id: record.id, deleted: true })
  assert.deepEqual(await schedule.list({ sessionId: 'target' }), [])

  // 到点真的投递进会话
  const soon = await schedule.create('target', { prompt: 'wake up', title: 'Soon', after_seconds: 1 })
  await until(async () => (await schedule.catalog()).some((entry) => entry.id === soon.id && entry.status === 'inactive'), 'the delivery')
  await agent.whenIdle()
  const delivered = await schedule.history({ sessionId: 'target', id: soon.id, limit: 10 })
  assert.equal(delivered.records.length, 1)
  const seen = changes
  await schedule.delete({ sessionId: 'elsewhere', id: elsewhere.id })
  await until(() => changes > seen, 'schedule/changed after a delete')
  return { catalog: await schedule.catalog() }
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn schedule_through_the_public_sdk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    stored_subagent(home.path(), workspace.path(), "child");
    let (plugin, result) = write_plugin(
        home.path(),
        SCHEDULE_PLUGIN,
        &[("__CWD__", js_path(workspace.path()))],
    );
    let Some(Host {
        app: _app,
        engine,
        remote,
        ..
    }) = host(home.path(), workspace.path(), &url, &plugin).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let outcome = scenario_result(&result).await;
    // 界面读到同一份任务
    let catalog = remote_call(&remote, "ftaiSchedule.catalog", Value::Null).await;
    assert_eq!(catalog["result"], outcome["catalog"]);
    // 投递进了会话，模型收到了
    let session = engine.session("target").unwrap().unwrap();
    assert!(
        session
            .events_json()
            .iter()
            .any(|event| event["type"] == "user/message"
                && event["data"]["source"]["kind"] == "schedule")
    );
    assert!(gateway.requests()[0].to_string().contains("wake up"));
    session_shapes::check(home.path());
}

/// 手动与按需压缩：`compaction/summary-error` 的重试上限，抛错按不重试；不空闲时 busy；中止时在日志里收尾、放锁。
const COMPACTION_PLUGIN: &str = r#"
export const inject = ['agents', 'compaction', 'sessions']
const LONG = 'long question '.repeat(300)
const coded = (code) => (error) => { assert.ok(error instanceof ManualCompactionError, String(error)); assert.equal(error.code, code); return true }
async function scenario(ctx) {
  const compaction = ctx.compaction
  const cwd = realpathSync('__CWD__')
  const asked = []
  ctx.on('compaction/summary-error', async (payload, next) => {
    asked.push(payload)
    if (payload.sessionId === 'capped' || payload.sessionId === 'recovered') return true
    if (payload.sessionId === 'crashed') throw new Error('listener crashed')
    return await next()
  })
  const talk = async (sessionId) => {
    const held = await ctx.agents.create({ sessionId, meta: { cwd }, agentOptions })
    await held.agent.followup(user(LONG))
    await held.agent.whenIdle()
    return held.agent
  }
  const events = async (sessionId) => await (await ctx.sessions.get(sessionId)).readEvents()

  // 没有可压的历史
  await ctx.agents.create({ sessionId: 'empty', meta: { cwd }, agentOptions })
  assert.equal(await compaction.compactNow('empty'), null)

  // 一次成功的手动压缩：返回 0.12 的结果，不写命令事件
  await talk('manual')
  const result = await compaction.compactNow('manual', undefined, 'cmd-1')
  assert.equal(result.sourceCommandId, 'cmd-1')
  assert.deepEqual(result.summary, [{ type: 'text', text: 'Summary.' }])
  assert.ok(result.startSeq < result.summarySeq && result.summarySeq < result.endSeq)
  assert.ok(result.shadowedSeqs.length > 0 && result.shadowedTokenCount > 0)
  assert.equal(result.shadowedRange.end, result.shadowedSeqs.at(-1))
  const manual = await events('manual')
  assert.ok(!manual.some((event) => event.type === 'command/run'))
  assert.equal(manual.find((event) => event.seq === result.endSeq).type, 'compaction/end')
  assert.equal(manual.find((event) => event.seq === result.startSeq).data.turn, null)
  // 阈值以下不压
  assert.equal(await compaction.compactIfNeeded('manual', 'pressure'), null)

  // 监听者总说要重试：最多 3 次
  await talk('capped')
  await assert.rejects(compaction.compactNow('capped'), coded('summary'))
  const capped = asked.filter((payload) => payload.sessionId === 'capped')
  assert.equal(capped.length, 3)
  assert.ok(capped[0].sourceEventSeqs.length > 0)
  assert.match(capped[0].error.message, /truncated/)
  assert.ok((await events('capped')).find((event) => event.type === 'compaction/end').data.error)

  // 重试一次成功
  await talk('recovered')
  assert.deepEqual((await compaction.compactNow('recovered')).summary, [{ type: 'text', text: 'Recovered summary.' }])
  assert.equal(asked.filter((payload) => payload.sessionId === 'recovered').length, 1)

  // 监听者抛错按不重试
  await talk('crashed')
  await assert.rejects(compaction.compactNow('crashed'), coded('summary'))
  assert.equal(asked.filter((payload) => payload.sessionId === 'crashed').length, 1)
  // 没有开着的一轮时真的要摘要就失败（同 0.12），不写开始事件
  const before = (await events('crashed')).length
  await assert.rejects(compaction.compactIfNeeded('crashed', 'context-overflow'), /no open turn/)
  assert.equal((await events('crashed')).length, before)

  // 不空闲时 busy
  const busy = await ctx.agents.create({ sessionId: 'busy', meta: { cwd }, agentOptions })
  await busy.agent.followup(user('hello'))
  await until(async () => (await busy.agent.status) === 'running', 'the turn')
  await assert.rejects(compaction.compactNow('busy'), coded('busy'))
  await busy.agent.whenIdle()

  // 摘要进行中中止：抛 signal 的原因，压缩在日志里收尾、放锁，之后能再压
  await talk('aborted')
  const abort = new AbortController()
  const reason = new Error('stop')
  const pending = compaction.compactNow('aborted', abort.signal)
  await until(async () => (await events('aborted')).some((event) => event.type === 'compaction/start'), 'the compaction to start')
  abort.abort(reason)
  await assert.rejects(pending, reason)
  await until(async () => (await events('aborted')).some((event) => event.type === 'compaction/end'), 'the compaction to close')
  assert.ok((await events('aborted')).find((event) => event.type === 'compaction/end').data.error)
  await until(async () => {
    try {
      return (await compaction.compactNow('aborted')) !== null
    } catch (error) {
      if (error.code !== 'busy') throw error
      return false
    }
  }, 'the session to be free again')

  // 进行中的一轮里按需压缩：属于这一轮
  const owned = await talk('owned')
  let during
  ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
    if (agent.id === 'owned' && during === undefined) {
      during = { turn, result: await compaction.compactIfNeeded('owned', 'context-overflow') }
    }
    return await next()
  })
  await owned.followup(user('again'))
  await owned.whenIdle()
  assert.deepEqual(during.result.summary, [{ type: 'text', text: 'Turn summary.' }])
  assert.equal((await events('owned')).find((event) => event.seq === during.result.startSeq).data.turn, during.turn)
  return {}
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn compaction_through_the_public_sdk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    // 按插件里的先后：manual 的一轮与摘要；capped 的一轮与 4 次截断
    gateway.push(text("First."));
    gateway.push(text("Summary."));
    gateway.push(text("Capped."));
    for _ in 0..4 {
        gateway.push(truncated());
    }
    // recovered 的一轮、一次截断、再一次成功
    gateway.push(text("Recovered."));
    gateway.push(truncated());
    gateway.push(text("Recovered summary."));
    // crashed 的一轮与一次截断
    gateway.push(text("Crashed."));
    gateway.push(truncated());
    // busy 的一轮等一会儿才答
    gateway.push_slow(Duration::from_millis(800), text("Busy."));
    // aborted 的一轮、等很久的摘要（被中止）、之后的摘要
    gateway.push(text("Aborted."));
    gateway.push_slow(Duration::from_secs(20), text("Too late."));
    gateway.push(text("After abort."));
    // owned 的一轮、第二轮之前的摘要、第二轮
    gateway.push(text("Owned."));
    gateway.push(text("Turn summary."));
    gateway.push(text("Done."));
    let (plugin, result) = write_plugin(
        home.path(),
        COMPACTION_PLUGIN,
        &[("__CWD__", js_path(workspace.path()))],
    );
    let Some(Host {
        app: _app, engine, ..
    }) = host(home.path(), workspace.path(), &url, &plugin).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    scenario_result(&result).await;
    let requests = gateway.requests();
    // 上面排好的 19 段回复都用上了：重试的次数没有多也没有少
    assert_eq!(requests.len(), 19);
    // 第二轮发给模型的是压缩之后的历史
    let session = engine.session("owned").unwrap().unwrap();
    let events = session.events_json();
    assert!(events.iter().any(|event| event["type"] == "compaction/end"));
    let last = requests.last().unwrap().to_string();
    assert!(last.contains("Turn summary.") && !last.contains("long question long question"));
    session_shapes::check(home.path());
}

/// 空串的会话 id：参数来自插件，不能带倒宿主（读循环、会话表的锁）。每个调用都要有结论，之后宿主照常工作。
const EMPTY_ID_PLUGIN: &str = r#"
export const inject = ['agents', 'sessions', 'workingDirectory', 'goals', 'permissionPresets', 'approval', 'commands', 'compaction', 'workspaceRegistry', 'schedule']
async function scenario(ctx) {
  const settled = async (call) => {
    let timer
    const hung = new Promise((resolve) => { timer = setTimeout(() => resolve('hung'), 2000) })
    try {
      return await Promise.race([hung, call().then(() => 'ok', (error) => error.code ?? error.name)])
    } finally {
      clearTimeout(timer)
    }
  }
  const outcomes = {
    goal: await settled(() => ctx.goals.get('')),
    directory: await settled(() => ctx.workingDirectory.get('')),
    resume: await settled(() => ctx.agents.resume({ resumeSessionId: '' })),
    session: await settled(() => ctx.sessions.get('')),
    create: await settled(() => ctx.agents.create({ sessionId: '', meta: { cwd: realpathSync('__CWD__') }, agentOptions })),
    prepare: await settled(() => ctx.sessions.prepare({ sessionId: '' })),
    preset: await settled(() => ctx.permissionPresets.set('', 'read-only')),
    policy: await settled(() => ctx.approval.setPolicy('', 'never')),
    commands: await settled(() => ctx.commands.list('')),
    compact: await settled(() => ctx.compaction.compactNow('')),
    pin: await settled(() => ctx.workspaceRegistry.pinSession('')),
  }
  // 宿主还活着：照常建会话、读状态
  const { agent } = await ctx.agents.create({ sessionId: 'after', meta: { cwd: realpathSync('__CWD__') }, agentOptions })
  return { outcomes, status: await agent.status }
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_empty_session_id_does_not_take_the_host_down() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (plugin, result) = write_plugin(
        home.path(),
        EMPTY_ID_PLUGIN,
        &[("__CWD__", js_path(cwd.path()))],
    );
    let Some(Host { app, .. }) = host(home.path(), workspace.path(), &url, &plugin).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let outcome = scenario_result(&result).await;
    eprintln!("{outcome}");
    let hung: Vec<_> = outcome["outcomes"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(_, value)| value.as_str() == Some("hung"))
        .map(|(name, _)| name.as_str())
        .collect();
    assert!(hung.is_empty(), "{hung:?}");
    assert_eq!(outcome["status"], "idle", "{outcome}");
    assert_eq!(outcome["outcomes"]["create"], "invalid_params", "{outcome}");
    assert_eq!(
        outcome["outcomes"]["pin"], "WorkspaceUnknownSessionError",
        "{outcome}"
    );
    drop(app);
}

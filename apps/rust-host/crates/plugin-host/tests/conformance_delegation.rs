//! `ctx.subagents`、`subagent/start`、`subagent/end` 与 `ctx.jobs` 跨进程：真起插件进程，内联的插件只经公开 SDK，用模拟网关驱动真实的 Engine。
//!
//! - 子 agent：起、拿结局、打断、放开、列出、冷恢复；深度与并发上限对插件同样生效；权限照工具的派生，收起的工具放不开；
//! - 后台任务：输出、进度、取消、结束都跨进程走通，上限 10 按插件名算；插件撤销时任务被取消，插件进程退出时任务按失败结束；
//! - 归档：`workspace/session-activity` 看得到插件起的任务与子 agent，`workspace/session-stop` 停得下它们。
//!
//! 需要先构建 TS 一侧：`pnpm --filter @ftai/plugin-runtime build`；找不到 node 或构建产物时跳过。

#[path = "../../agent/tests/support/session_shapes.rs"]
mod session_shapes;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ftai_agent::engine::{Engine, FollowItem};
use ftai_agent::jobs::{JOBS, JobRegistry, JobStatus};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
    SessionActivityItem, SessionActivityRequest, WorkspaceSessionActivity, WorkspaceSessionStop,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_host::{CLIENT_PLUGINS, ClientPlugins, TS_PLUGINS, TsPlugins};
use ftai_remote::{REMOTE, Remote};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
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

/// 模拟网关，按请求内容答复：带 `STALL-TASK` 的送出一段后不再结束（等着被取消）；带 `PLEASE-DELEGATE`、还没调用过的调用插件的
/// `delegate` 工具；其余回一句 `reply`。
#[derive(Clone, Default)]
struct Gateway {
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Gateway {
    fn requests(&self) -> Vec<Value> {
        self.requests.lock().unwrap().clone()
    }

    /// 带这段文字的请求。
    fn requests_with(&self, text: &str) -> Vec<Value> {
        self.requests()
            .into_iter()
            .filter(|request| request.to_string().contains(text))
            .collect()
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
    gateway.requests.lock().unwrap().push(request);
    if body.contains("STALL-TASK") {
        let prefix = "data: {\"choices\":[{\"delta\":{\"content\":\"Working\"}}]}\n\n".to_owned();
        let chunks = futures::stream::once(async move { Ok::<_, std::io::Error>(prefix) })
            .chain(futures::stream::pending());
        return Body::from_stream(chunks).into_response();
    }
    if body.contains("PLEASE-DELEGATE") && !body.contains("call_delegate") {
        return sse(&[
            json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_delegate", "function": { "name": "delegate", "arguments": "{}" } }] } }] }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
        ])
        .into_response();
    }
    sse(&[
        json!({ "choices": [{ "delta": { "content": "reply" } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ])
    .into_response()
}

async fn start_gateway() -> (String, Gateway) {
    let gateway = Gateway::default();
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

#[path = "support/artifacts.rs"]
mod artifacts;

struct Host {
    app: App,
    engine: Arc<Engine>,
    plugins: Arc<TsPlugins>,
    jobs: Arc<JobRegistry>,
}

/// 真实的 Agent 核心、后台任务、子 agent 与插件进程；没有 node 或构建产物时为 None。
async fn host(
    home: &Path,
    workspace: &Path,
    url: &str,
    plugins: &[(&str, PathBuf)],
) -> Option<Host> {
    let runner = artifacts::runner_with(&[])?;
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
    app.context()
        .provide(CLIENT_PLUGINS, Arc::new(ClientPlugins::default()))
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
    app.register(ftai_agent::subagent::plugin()).unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();
    let entries: Vec<Value> = plugins
        .iter()
        .map(|(name, entry)| json!({ "name": name, "entry": entry }))
        .collect();
    let rows = [
        ("agent", Value::Null),
        ("jobs", Value::Null),
        ("tool-jobs", Value::Null),
        ("subagent", Value::Null),
        (
            "ts-plugins",
            json!({ "node": "node", "runner": runner, "plugins": entries }),
        ),
    ];
    app.compose(&rows).unwrap();
    for (name, _) in &rows {
        assert_eq!(
            app.settled(name).await.unwrap(),
            PluginStatus::Active,
            "{name}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    let jobs = app.context().get(JOBS).unwrap();
    let ts_plugins = app.context().get(TS_PLUGINS).unwrap();
    tokio::time::timeout(Duration::from_secs(20), ts_plugins.activated(1))
        .await
        .expect("ts plugins did not activate");
    Some(Host {
        app,
        engine,
        plugins: ts_plugins,
        jobs,
    })
}

/// 内联插件共用的开头。
const PRELUDE: &str = r#"
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { SubagentDepthError, SubagentError } from '@ftai/plugin-sdk/host'
const agentOptions = { provider: 'ftai', model: '__MODEL__' }
const never = new AbortController().signal
const text = (text) => ({ type: 'text', text })
const report = (result) => writeFileSync('__RESULT__', JSON.stringify(result))
const until = async (check) => {
  for (let i = 0; i < 800; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('condition not reached')
}
// 等子 agent 认领了任务、开始了第一步：在那之前打断的话，任务留在队列里等下一次唤醒（同 0.12），这一段不结算
const running = (ctx, parent, child) => until(async () => {
  const listed = (await ctx.subagents.listDescendants(parent)).some((row) => row.id === child && row.activity === 'running')
  const session = await ctx.sessions.get(child)
  return listed && session !== undefined && (await session.readEvents()).some((event) => event.type === 'step/start')
})
const run = (ctx, scenario) => scenario(ctx).then((result) => report({ ok: true, ...result }), (error) => report({ ok: false, error: String(error.stack ?? error) }))
"#;

/// 写一个内联插件，返回给 `host` 的一行与结果文件。
fn inline_plugin(
    home: &Path,
    name: &'static str,
    source: &str,
) -> ((&'static str, PathBuf), PathBuf) {
    let path = home.join(format!("{name}.mjs"));
    let result = home.join(format!("{name}.result"));
    let source = format!("{PRELUDE}{source}")
        .replace("__RESULT__", &result.to_string_lossy().replace('\\', "/"))
        .replace("__MODEL__", MODEL);
    std::fs::write(&path, source).unwrap();
    ((name, path), result)
}

/// 等插件写下结果文件（读得出完整的 JSON 才算写完），确认场景跑通。
async fn scenario_result(path: &Path) -> Value {
    let outcome = tokio::time::timeout(Duration::from_secs(90), async {
        loop {
            if let Some(outcome) = std::fs::read(path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            {
                return outcome;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("plugin scenario did not finish");
    assert_eq!(
        outcome["ok"],
        true,
        "{}",
        outcome["error"].as_str().unwrap_or_default()
    );
    outcome
}

async fn eventually(what: &str, check: impl Fn() -> bool) {
    for _ in 0..800 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{what}");
}

fn events_of(engine: &Engine, session: &str) -> Vec<Value> {
    engine.session(session).unwrap().unwrap().events_json()
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["type"] == kind)
        .collect()
}

const SUBAGENTS_PLUGIN: &str = r#"
export const name = 'delegator'
export const inject = ['subagents', 'agents', 'sessions']
const start = (ctx, parent, prompt, more = {}) => ctx.subagents.startActivation({ provider: 'spawn', label: prompt, delivery: 'caller', signal: never, request: { parent, prompt: [text(prompt)] }, ...more })
async function scenario(ctx) {
  const edges = []
  ctx.on('subagent/start', (info) => { edges.push(['start', info]) })
  ctx.on('subagent/end', (info) => { edges.push(['end', info]) })
  assert.deepEqual(await ctx.subagents.list(), ['spawn', 'fork'])
  const { agent } = await ctx.agents.create({ agentOptions })
  const parent = agent.id

  // 父会话是空闲的。caller：结局只交给调用方，父会话不开新的一轮
  const first = await start(ctx, parent, 'first task')
  assert.equal(typeof first.messageId, 'string')
  const result = await first.result
  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.output, [text('reply')])
  assert.equal((await agent.session.readEvents()).filter((event) => event.type === 'turn/start').length, 0)

  // 列出：父会话的清单，子孙带父会话与深度；结算之后不算在跑
  const children = await ctx.subagents.listChildren(parent)
  assert.equal(children.length, 1)
  assert.equal(children[0].id, first.childId)
  assert.equal(children[0].mode, 'continuable')
  assert.equal(children[0].label, 'first task')
  assert.equal(typeof children[0].createdAt, 'number')
  assert.deepEqual(await ctx.subagents.listDescendants(parent), [{ kind: 'child', id: first.childId, parentId: parent, depth: 1, mode: 'continuable', label: 'first task', activity: 'inactive', hasChildren: false }])
  await assert.rejects(ctx.subagents.listChildren('session-missing'), { code: 'agent/session-not-found' })

  // 打断：权限不对时拒绝；祖先的权限记 parent，队列留着
  const stalled = await start(ctx, parent, 'STALL-TASK one')
  await running(ctx, parent, stalled.childId)
  await assert.rejects(ctx.subagents.interrupt(stalled.childId, { kind: 'user', parentSessionId: 'someone-else' }), (error) => error instanceof SubagentError && error.code === 'UNAUTHORIZED')
  await assert.rejects(ctx.subagents.interrupt(stalled.childId, { kind: 'ancestor', agent: stalled.childId }), (error) => error.code === 'UNAUTHORIZED')
  await ctx.subagents.interrupt(stalled.childId, { kind: 'ancestor', agent: parent })
  assert.equal((await stalled.result).stopReason, 'aborted')
  // 不常驻时什么也不做
  await ctx.subagents.interrupt(stalled.childId, { kind: 'user', parentSessionId: parent })

  // 用户的权限只认直接的父会话，这一轮记 user
  const asUser = await start(ctx, parent, 'STALL-TASK two')
  await running(ctx, parent, asUser.childId)
  await ctx.subagents.interrupt(asUser.childId, { kind: 'user', parentSessionId: parent })
  assert.equal((await asUser.result).stopReason, 'aborted')

  // 发消息：不是父会话的报错；冷恢复的这一段结局通知父会话，它开新的一轮
  const other = await ctx.agents.create({ agentOptions })
  await assert.rejects(ctx.subagents.sendMessage(other.agent.id, first.childId, [text('hello')], { signal: never }), (error) => error instanceof SubagentError && error.code === 'UNAUTHORIZED')
  await assert.rejects(ctx.subagents.sendMessage(parent, first.childId, [text('hello')], { signal: AbortSignal.abort() }))
  const sent = await ctx.subagents.sendMessage(parent, first.childId, [text('COLD RESUME MESSAGE')], { signal: never })
  assert.equal(typeof sent, 'string')
  assert.equal(await ctx.subagents.waitForChildren(parent), true)
  await agent.whenIdle()
  assert.equal(await ctx.subagents.waitForChildren(parent), false)

  // parent：结局通知父会话的模型
  const notifying = await start(ctx, parent, 'notify the parent', { delivery: 'parent' })
  assert.equal((await notifying.result).stopReason, 'completed')
  await agent.whenIdle()

  // fork：带着父会话已完成的轮次
  const forked = await start(ctx, parent, 'forked task', { provider: 'fork' })
  assert.equal((await forked.result).stopReason, 'completed')

  // 放开：停下、结算，再放一次什么也不做；这一段的 result 随之兑现
  const released = await start(ctx, parent, 'STALL-TASK three')
  await running(ctx, parent, released.childId)
  await released.dispose()
  assert.equal((await released.result).stopReason, 'aborted')
  await released.dispose()

  // 失败：错误类与错误码同 0.12
  await assert.rejects(start(ctx, parent, 'x', { provider: 'acp' }), (error) => error instanceof SubagentError && error.code === 'NO_PROVIDER')
  await assert.rejects(start(ctx, parent, 'x', { childId: first.childId }), (error) => error.code === 'DUPLICATE_CHILD')
  await assert.rejects(ctx.subagents.startActivation({ provider: 'spawn', label: 'x', delivery: 'caller', signal: never, request: { parent, prompt: [text('x')], outputSchema: { type: 'object' } } }), (error) => error.code === 'UNSUPPORTED_CAPABILITY')
  await assert.rejects(start(ctx, 'session-missing', 'x'), { code: 'agent/session-not-found' })
  await assert.rejects(start(ctx, parent, 'x', { signal: AbortSignal.abort() }))
  // 深度：子 agent 不能再委派，插件给的上限只能更严
  await assert.rejects(start(ctx, first.childId, 'x'), (error) => error instanceof SubagentDepthError)
  await assert.rejects(ctx.subagents.startActivation({ provider: 'spawn', label: 'x', delivery: 'caller', signal: never, request: { parent, prompt: [text('x')], maxDepth: 0 } }), (error) => error instanceof SubagentDepthError)
  await assert.rejects(ctx.subagents.startActivation({ provider: 'spawn', label: 'x', delivery: 'caller', signal: never, request: { parent, prompt: [text('x')], agentOptions: { provider: 'nobody', model: 'nothing' } } }))

  // 并发上限：每棵委派树 8 个，别的树不受影响
  const held = []
  for (let i = 0; i < 8; i++) held.push(await start(ctx, parent, `STALL-TASK held ${i}`))
  await assert.rejects(start(ctx, parent, 'one too many'), (error) => error instanceof SubagentError && error.code === 'ACTIVATION_LIMIT_REACHED')
  const elsewhere = await start(ctx, other.agent.id, 'another tree')
  assert.equal((await elsewhere.result).stopReason, 'completed')
  await Promise.all(held.map((activation) => activation.dispose()))
  // 放开之后名额回来了
  const again = await start(ctx, parent, 'after the limit')
  assert.equal((await again.result).stopReason, 'completed')

  // 观察点：同一段先 start 后 end，按 runId 成对，异步送达
  await until(() => edges.filter(([edge]) => edge === 'end').length === edges.filter(([edge]) => edge === 'start').length && edges.length > 0)
  const starts = new Map()
  for (const [edge, info] of edges) {
    if (edge === 'start') {
      assert.deepEqual(Object.keys(info).sort(), ['id', 'local', 'provider', 'runId'])
      assert.equal(info.local, true)
      starts.set(info.runId, info)
    } else {
      assert.equal(starts.get(info.runId)?.id, info.id)
      assert.equal(starts.get(info.runId)?.provider, info.provider)
      assert.equal(typeof info.stopReason, 'string')
    }
  }
  const ofFirst = edges.filter(([, info]) => info.id === first.childId)
  // 建立的一段与冷恢复的一段，runId 不同
  assert.deepEqual(ofFirst.map(([edge]) => edge), ['start', 'end', 'start', 'end'])
  assert.notEqual(ofFirst[0][1].runId, ofFirst[2][1].runId)
  assert.deepEqual(ofFirst[1][1].lastAssistantMessage, [text('reply')])
  return { parent, first: first.childId, forked: forked.childId, stalled: stalled.childId, asUser: asUser.childId }
}
export function apply(ctx) { void run(ctx, scenario) }
"#;

/// 起、拿结局、打断、放开、列出与冷恢复都走工具的那条路径；写下的会话在核对过的写法之内。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_run_subagents_like_the_tools_do() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (row, result) = inline_plugin(home.path(), "delegator", SUBAGENTS_PLUGIN);
    let Some(host) = host(home.path(), workspace.path(), &url, &[row]).await else {
        return;
    };
    let outcome = scenario_result(&result).await;
    let id = |key: &str| outcome[key].as_str().unwrap().to_owned();

    // 子 agent 是普通的子会话：血缘在会话头，描述符同委派工具，审批固定为 never
    let first = events_of(&host.engine, &id("first"));
    let descriptor = &of_type(&first, "subagent/descriptor")[0]["data"];
    assert_eq!(descriptor["provider"], "spawn");
    assert_eq!(descriptor["agentProvider"], "ftai");
    assert_eq!(descriptor["agentModel"], MODEL);
    assert_eq!(
        descriptor["toolFilter"]["deny"],
        json!([
            "schedule_create",
            "schedule_delete",
            "schedule_list",
            "schedule_update"
        ])
    );
    assert_eq!(
        of_type(&first, "approval/policy")[0]["data"],
        json!({ "policy": "never", "source": "delegation" })
    );
    let header = host.engine.session(&id("first")).unwrap().unwrap().header();
    assert_eq!(
        header.parent_session.as_deref(),
        Some(id("parent").as_str())
    );
    assert_eq!(header.origin.as_deref(), Some("subagent"));
    assert_eq!(header.delegation_depth, 1);

    // caller 没有回报的说明：结局由调用方拿，子 agent 不用回给谁；parent 有
    let cold = gateway.requests_with("COLD RESUME MESSAGE");
    assert!(!cold.is_empty());
    let task = gateway.requests_with("first task");
    assert!(!task[0].to_string().contains("send_message({"));
    assert!(
        gateway.requests_with("notify the parent")[0]
            .to_string()
            .contains("Before you finish, send your result")
    );

    // 冷恢复的一段与 delivery: parent 的结局通知了父会话的模型
    assert!(
        !gateway
            .requests_with(&format!("Background subagent {}", id("first")))
            .is_empty()
    );
    // 打断的原因：祖先记 parent，用户记 user
    let reason = |session: String| {
        of_type(&events_of(&host.engine, &session), "turn/end")
            .last()
            .unwrap()["data"]["reason"]["reason"]["kind"]
            .clone()
    };
    assert_eq!(reason(id("stalled")), "parent");
    assert_eq!(reason(id("asUser")), "user");
    // fork 带着父会话已完成的轮次
    assert!(
        host.engine
            .session(&id("forked"))
            .unwrap()
            .unwrap()
            .header()
            .is_seeded
    );
    drop(host);
    session_shapes::check(home.path());
}

const PERMISSIONS_PLUGIN: &str = r#"
export const name = 'permissions'
export const inject = ['subagents', 'tools']
const start = (ctx, parent, prompt, more) => ctx.subagents.startActivation({ provider: 'spawn', label: prompt, delivery: 'caller', signal: never, request: { parent, prompt: [text(prompt)], ...more } })
const tool = (name, execute) => ({ name, description: name, parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute })
export function apply(ctx) {
  ctx.tools.register(tool('schedule_create', async () => 'should not be reachable'))
  ctx.tools.register(tool('probe_tool', async () => 'probe'))
  // 工具里委派：父会话在一轮中，子 agent 的权限从它派生
  ctx.tools.register(tool('delegate', async (_args, exec) => {
    try {
      const plain = await start(ctx, exec.agent.id, 'CHILD-PROBE plain')
      await plain.result
      const widened = await start(ctx, exec.agent.id, 'CHILD-PROBE widened', { toolFilter: { allow: ['schedule_create', 'probe_tool'] }, persona: 'CUSTOM PERSONA' })
      await widened.result
      const denied = await start(ctx, exec.agent.id, 'CHILD-PROBE denied', { toolFilter: { deny: ['probe_tool', 'send_message'] } })
      await denied.result
      report({ ok: true, plain: plain.childId, widened: widened.childId, denied: denied.childId })
    } catch (error) {
      report({ ok: false, error: String(error.stack ?? error) })
    }
    return 'delegated'
  }))
}
"#;

fn tool_names(request: &Value) -> Vec<&str> {
    request["tools"]
        .as_array()
        .map(|tools| {
            tools
                .iter()
                .map(|tool| tool["function"]["name"].as_str().unwrap())
                .collect()
        })
        .unwrap_or_default()
}

/// 跑一轮用户消息，等它结束。
async fn run_turn(engine: &Arc<Engine>, session: &str, text: &str, preset: &str) {
    let live = engine.create(session, None).await.unwrap();
    let mut follow = live.follow(live.events_json().len() as i64 - 1);
    turn::prompt(
        engine,
        Prompt {
            session_id: session.to_owned(),
            request_id: format!("req-{text}"),
            texts: vec![text.to_owned()],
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
        },
    )
    .await
    .unwrap();
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(60), follow.recv())
            .await
            .expect("turn timed out")
            .unwrap();
        match item {
            FollowItem::Status { running: true } => started = true,
            FollowItem::Status { running: false } if started => return,
            _ => {}
        }
    }
}

/// 插件起的子 agent 的权限照工具的派生：沙箱照抄父会话、审批是 never；收起的工具 `allow` 里写了也放不开。`persona` 只换身份段。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_subagents_do_not_get_wider_permissions() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (row, result) = inline_plugin(home.path(), "permissions", PERMISSIONS_PLUGIN);
    let Some(host) = host(home.path(), workspace.path(), &url, &[row]).await else {
        return;
    };
    run_turn(
        &host.engine,
        "readonly-parent",
        "PLEASE-DELEGATE",
        "read-only",
    )
    .await;
    let outcome = scenario_result(&result).await;
    let id = |key: &str| outcome[key].as_str().unwrap().to_owned();

    for key in ["plain", "widened", "denied"] {
        let events = events_of(&host.engine, &id(key));
        assert_eq!(
            of_type(&events, "sandbox/mode")[0]["data"],
            json!({ "mode": "read-only", "source": "delegation" }),
            "{key}"
        );
        assert_eq!(
            of_type(&events, "approval/policy")[0]["data"],
            json!({ "policy": "never", "source": "delegation" }),
            "{key}"
        );
        let filter = &of_type(&events, "subagent/descriptor")[0]["data"]["toolFilter"];
        assert!(
            filter["deny"]
                .as_array()
                .unwrap()
                .contains(&json!("schedule_create")),
            "{key}"
        );
    }
    // 没有收起时看得到插件的工具，看不到收起的
    let plain = gateway.requests_with("CHILD-PROBE plain");
    let names = tool_names(plain.last().unwrap());
    assert!(names.contains(&"probe_tool") && !names.contains(&"schedule_create"));
    // allow 放不开收起的工具；persona 换掉身份段，回复语言规则照旧紧跟在后面
    let widened = gateway.requests_with("CHILD-PROBE widened");
    let request = widened.last().unwrap();
    assert_eq!(tool_names(request), ["probe_tool"]);
    let system = request["messages"][0]["content"].as_str().unwrap();
    assert!(system.contains("CUSTOM PERSONA") && !system.contains("You are FtAi Desktop"));
    assert!(
        system.starts_with(&format!(
            "CUSTOM PERSONA\n\n{}",
            ftai_agent::prompt::REPLY_LANGUAGE
        )),
        "{system}"
    );
    // 其余子 agent 的身份段不变
    let system = plain.last().unwrap()["messages"][0]["content"]
        .as_str()
        .unwrap();
    assert!(system.contains("You are FtAi Desktop"));
    // 收起了 send_message：不提一个看不到的工具
    let denied = gateway.requests_with("CHILD-PROBE denied");
    let request = denied.last().unwrap();
    let names = tool_names(request);
    assert!(!names.contains(&"probe_tool") && !names.contains(&"send_message"));
    assert!(!request.to_string().contains("send_message({"));
}

const JOBS_PLUGIN: &str = r#"
export const name = 'producer'
export const inject = ['jobs', 'agents']
const hanging = () => {
  let settle
  const done = new Promise((resolve) => { settle = resolve })
  return { cancel(reason) { settle({ status: 'killed', detail: reason }) }, done }
}
async function scenario(ctx) {
  const { agent } = await ctx.agents.create({ agentOptions })
  const owner = agent.id
  const events = []
  const foreign = []
  ctx.jobs.events.subscribe({ owners: 'all' }, (event) => { events.push(event) })
  ctx.jobs.events.subscribe({ owner: 'someone-else' }, (event) => { foreign.push(event) })

  // 登记：run 里写下的随登记可见，归属会话的任务只有那个会话读得到
  let handle, finish
  const cancelled = []
  const id = await ctx.jobs.start({
    kind: 'work', label: 'crunch', owner,
    run(job) {
      handle = job
      job.append('staged\n')
      job.updateProgress('0/2')
      return { cancel(reason) { cancelled.push(reason); finish({ status: 'killed', detail: 'stopped' }) }, done: new Promise((resolve) => { finish = resolve }) }
    },
  })
  assert.equal(id, 'work-1')
  assert.equal(handle.id, id)
  const view = await ctx.jobs.get(id, owner)
  assert.equal(view.status, 'running')
  assert.equal(view.owner, owner)
  assert.equal(view.progress, '0/2')
  assert.deepEqual(view.output, { total: 7, earliest: 0 })
  await assert.rejects(ctx.jobs.get(id), /belongs to another session/)
  await assert.rejects(ctx.jobs.get(id, 'someone-else'), { code: 'job/foreign' })
  await assert.rejects(ctx.jobs.get('work-404', owner), { code: 'job/not-found' })
  assert.deepEqual(await ctx.jobs.list(), [])
  assert.deepEqual((await ctx.jobs.list(owner)).map((job) => job.id), [id])

  // 输出：写入不等答复，按调用的顺序生效；消费式读取给上次之后的，readAt 不动它的位置
  handle.append('')
  handle.append('out\n', { channel: 'stdout' })
  handle.append('err\n', { channel: 'stderr', gapBefore: true })
  handle.append('note\n', { channel: 'log' })
  handle.updateProgress('1/2')
  const read = await ctx.jobs.read(id, owner)
  assert.deepEqual(read.chunks.map((chunk) => [chunk.at, chunk.text, chunk.channel, chunk.gapBefore]), [
    [0, 'staged\n', undefined, undefined], [7, 'out\n', 'stdout', undefined], [11, 'err\n', 'stderr', true], [15, 'note\n', 'log', undefined],
  ])
  assert.equal(read.lossy, false)
  assert.equal(read.job.progress, '1/2')
  assert.deepEqual((await ctx.jobs.read(id, owner)).chunks, [])
  assert.deepEqual((await ctx.jobs.readAt(id, 11, owner)).chunks.map((chunk) => chunk.text), ['err\n', 'note\n'])
  assert.equal((await ctx.jobs.readAt(id, 0, owner)).next, 20)
  await assert.rejects(ctx.jobs.readAt(id, -1, owner), /non-negative/)

  // 等待：到时任务照常在跑；中止只取消这次等待
  assert.equal((await ctx.jobs.wait(id, 10, owner)).status, 'running')
  await assert.rejects(ctx.jobs.wait(id, 0, owner), /invalid wait timeout/)
  const stop = new AbortController()
  const waiting = ctx.jobs.wait(id, 60000, owner, stop.signal)
  stop.abort()
  await assert.rejects(waiting, /wait aborted/)
  await assert.rejects(ctx.jobs.remove(id, owner), { code: 'job/still-running' })

  // 取消：跨进程到生产方，结局的说明带上原因
  assert.equal(await ctx.jobs.kill(id, owner, 'enough'), 'requested')
  const killed = await ctx.jobs.wait(id, 10000, owner)
  assert.equal(killed.status, 'killed')
  assert.equal(killed.detail, 'stopped; enough')
  assert.equal(killed.progress, undefined)
  assert.equal(typeof killed.finishedAt, 'number')
  assert.deepEqual(cancelled, ['enough'])
  assert.equal(await ctx.jobs.kill(id, owner), 'already-finished')
  // 结束之后的写入丢掉，不抛错
  handle.append('late\n')
  handle.updateProgress('late')
  assert.equal((await ctx.jobs.get(id, owner)).output.total, 20)
  await ctx.jobs.remove(id, owner)
  await assert.rejects(ctx.jobs.get(id, owner), { code: 'job/not-found' })

  // 结果：结束后第一次读取时交出，只交一次。不归属会话的任何调用方都看得到
  const valued = await ctx.jobs.start({ kind: 'work', label: 'value', outputLimitBytes: 4096, run: () => ({ cancel() {}, done: Promise.resolve({ status: 'completed', result: 'the value' }) }) })
  const finished = await ctx.jobs.wait(valued, 10000)
  assert.equal(finished.status, 'completed')
  assert.equal(finished.outputLimitBytes, 4096)
  assert.deepEqual((await ctx.jobs.list()).map((job) => job.id), [valued])
  assert.equal((await ctx.jobs.read(valued)).result, 'the value')
  assert.equal((await ctx.jobs.read(valued)).result, undefined)
  await ctx.jobs.remove(valued)

  // run 抛错：什么也不留，抛给调用方
  const before = events.length
  await assert.rejects(ctx.jobs.start({ kind: 'work', label: 'broken', run() { throw new Error('boom') } }), /boom/)
  await assert.rejects(ctx.jobs.start({ kind: 'work', label: 'broken', owner: 'session-missing', run: hanging }), { code: 'agent/session-not-found' })
  await assert.rejects(ctx.jobs.start({ kind: '', label: 'broken', run: hanging }), { code: 'job/invalid' })
  assert.deepEqual(await ctx.jobs.list(), [])
  // done 拒绝算失败
  const rejected = await ctx.jobs.start({ kind: 'work', label: 'rejected', run: () => ({ cancel() {}, done: Promise.reject(new Error('producer broke')) }) })
  const failed = await ctx.jobs.wait(rejected, 10000)
  assert.equal(failed.status, 'failed')
  assert.match(failed.detail, /producer broke/)
  await ctx.jobs.remove(rejected)

  // 拉取的来源：在插件进程里读，结束前再读最后一次；存着完整输出的文件报给宿主
  let produced = 'pulled'
  let release
  const pulled = await ctx.jobs.start({
    kind: 'work', label: 'pulled',
    output: [{ channel: 'stderr', read: (from) => ({ text: produced.slice(from), nextOffset: produced.length, lossy: false, spillPath: '/tmp/spill.log' }) }],
    run: () => ({ cancel() {}, done: new Promise((resolve) => { release = resolve }) }),
  })
  await until(async () => (await ctx.jobs.get(pulled)).output.spillPaths?.[0] === '/tmp/spill.log')
  produced = 'pulled and the rest'
  release({ status: 'completed' })
  await ctx.jobs.wait(pulled, 10000)
  const pulledRead = await ctx.jobs.read(pulled)
  assert.equal(pulledRead.chunks.map((chunk) => chunk.text).join(''), 'pulled and the rest')
  assert.ok(pulledRead.chunks.every((chunk) => chunk.channel === 'stderr'))
  await ctx.jobs.remove(pulled)

  // 上限：每个插件同时 10 个，超出时报错，停掉一个就回来了；已结束的不算
  const held = []
  for (let i = 0; i < 10; i++) held.push(await ctx.jobs.start({ kind: 'held', label: `held ${i}`, run: hanging }))
  await assert.rejects(ctx.jobs.start({ kind: 'held', label: 'one too many', run: hanging }), { code: 'job/limit-reached' })
  await assert.rejects(ctx.jobs.start({ kind: 'held', label: 'one too many', owner, run: hanging }), { code: 'job/limit-reached' })
  await ctx.jobs.kill(held[0])
  await ctx.jobs.wait(held[0], 10000)
  held[0] = await ctx.jobs.start({ kind: 'held', label: 'back again', run: hanging })
  await Promise.all(held.map((job) => ctx.jobs.kill(job)))
  await Promise.all(held.map((job) => ctx.jobs.wait(job, 10000)))

  // 事件：第一个总是登记，只在提交之后发；{ owner } 只给这个会话的与不归属会话的
  await until(() => events.some((event) => event.type === 'removed' && event.job.id === id))
  const ofFirst = events.filter((event) => (event.job?.id ?? event.id) === id).map((event) => event.type)
  assert.equal(ofFirst[0], 'registered')
  assert.deepEqual(ofFirst.filter((type) => type !== 'output'), ['registered', 'progress', 'stopping', 'settled', 'removed'])
  assert.ok(ofFirst.includes('output'))
  const settled = events.find((event) => event.type === 'settled' && event.job.id === id)
  assert.equal(settled.cause, 'kill')
  assert.ok(!events.slice(before).some((event) => event.job?.label === 'broken'))
  await until(() => foreign.some((event) => event.job?.id === valued))
  assert.ok(!foreign.some((event) => (event.job?.owner ?? event.owner) === owner))

  // 任务自己结束而没人等它：通知归属会话的模型，它开新的一轮
  await ctx.jobs.start({ kind: 'work', label: 'noticed', owner, run: () => ({ cancel() {}, done: Promise.resolve({ status: 'completed', detail: 'exit code: 0' }) }) })
  await until(async () => (await agent.session.readEvents()).some((event) => event.type === 'turn/end'))
  await agent.whenIdle()
  return { owner }
}
export function apply(ctx) { void run(ctx, scenario) }
"#;

/// 输出、进度、取消与结束跨进程走通，上限 10 按插件名算；结束时通知归属会话的模型。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_jobs_cross_the_process_boundary() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (row, result) = inline_plugin(home.path(), "producer", JOBS_PLUGIN);
    let Some(host) = host(home.path(), workspace.path(), &url, &[row]).await else {
        return;
    };
    let outcome = scenario_result(&result).await;
    // 归属会话的任务自己结束：它的模型知道
    assert!(
        !gateway
            .requests_with("(work: noticed) finished [status: completed, exit code: 0]. Read its output with job_output.")
            .is_empty()
    );
    let owner = outcome["owner"].as_str().unwrap();
    assert!(
        host.jobs
            .list(Some(owner))
            .iter()
            .all(|job| job.status.terminal())
    );
    drop(host);
    session_shapes::check(home.path());
}

const REVOKED_PLUGIN: &str = r#"
export const name = 'revoked'
export const inject = ['jobs', 'agents', 'subagents', 'sessions']
async function scenario(ctx) {
  const { agent } = await ctx.agents.create({ agentOptions })
  const owner = agent.id
  let settle
  const polite = await ctx.jobs.start({ kind: 'work', label: 'polite', owner, run: () => ({ cancel(reason) { settle({ status: 'killed', detail: 'released' }) }, done: new Promise((resolve) => { settle = resolve }) }) })
  const stuck = await ctx.jobs.start({ kind: 'work', label: 'stuck', owner, run: () => ({ cancel() {}, done: new Promise(() => {}) }) })
  const done = await ctx.jobs.start({ kind: 'work', label: 'done', owner, run: () => ({ cancel() {}, done: Promise.resolve({ status: 'completed' }) }) })
  await ctx.jobs.wait(done, 10000, owner)
  const child = await ctx.subagents.startActivation({ provider: 'spawn', label: 'revoked child', delivery: 'caller', signal: never, request: { parent: owner, prompt: [text('STALL-TASK revoked')] } })
  await running(ctx, owner, child.childId)
  return { owner, polite, stuck, done, child: child.childId }
}
export function apply(ctx) { void run(ctx, scenario) }
"#;

/// 插件撤销：任务被取消，等不到生产方时按失败结束，不留僵尸；已经结束的不动。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revoking_a_plugin_cancels_its_jobs() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (row, result) = inline_plugin(home.path(), "revoked", REVOKED_PLUGIN);
    let Some(host) = host(home.path(), workspace.path(), &url, &[row]).await else {
        return;
    };
    let outcome = scenario_result(&result).await;
    let id = |key: &str| outcome[key].as_str().unwrap().to_owned();
    let owner = id("owner");
    let view = |key: &str| host.jobs.get(&id(key), Some(&owner)).unwrap();
    assert_eq!(view("polite").status, JobStatus::Running);
    assert_eq!(view("stuck").status, JobStatus::Running);

    host.plugins.disable("revoked").await.unwrap();

    let polite = view("polite");
    assert_eq!(polite.status, JobStatus::Killed);
    assert_eq!(polite.detail.as_deref(), Some("released; plugin disposed"));
    let stuck = view("stuck");
    assert_eq!(stuck.status, JobStatus::Failed);
    assert!(
        stuck
            .detail
            .as_deref()
            .unwrap()
            .contains("plugin disposed before the job stopped"),
        "{stuck:?}"
    );
    assert_eq!(view("done").status, JobStatus::Completed);
    // 句柄随调用方撤销：子 agent 被放开，它的一轮记作父 agent 停下
    let child = host.engine.session(&id("child")).unwrap().unwrap();
    assert!(!child.running());
    assert_eq!(
        of_type(&child.events_json(), "turn/end").last().unwrap()["data"]["reason"]["reason"]["kind"],
        "parent"
    );
}

const CRASHING_PLUGIN: &str = r#"
export const name = 'crashing'
export const inject = ['jobs', 'agents', 'subagents', 'sessions']
async function scenario(ctx) {
  const { agent } = await ctx.agents.create({ agentOptions })
  const owner = agent.id
  const job = await ctx.jobs.start({ kind: 'work', label: 'orphan', owner, run: () => ({ cancel() {}, done: new Promise(() => {}) }) })
  const child = await ctx.subagents.startActivation({ provider: 'spawn', label: 'surviving child', delivery: 'caller', signal: never, request: { parent: owner, prompt: [text('STALL-TASK crash')] } })
  await running(ctx, owner, child.childId)
  return { owner, job, child: child.childId }
}
export function apply(ctx) { void run(ctx, scenario) }
"#;

/// 插件进程退出：任务按失败结束，状态写明是插件进程退出；进程重启后新的任务照常。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_process_exit_fails_its_jobs() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (row, result) = inline_plugin(home.path(), "crashing", CRASHING_PLUGIN);
    let Some(host) = host(home.path(), workspace.path(), &url, &[row]).await else {
        return;
    };
    let outcome = scenario_result(&result).await;
    let job = outcome["job"].as_str().unwrap();
    let owner = outcome["owner"].as_str().unwrap();
    assert_eq!(
        host.jobs.get(job, Some(owner)).unwrap().status,
        JobStatus::Running
    );
    std::fs::remove_file(&result).unwrap();

    host.plugins.kill();

    eventually("the job did not settle", || {
        host.jobs.get(job, Some(owner)).unwrap().status.terminal()
    })
    .await;
    let view = host.jobs.get(job, Some(owner)).unwrap();
    assert_eq!(view.status, JobStatus::Failed);
    assert_eq!(
        view.detail.as_deref(),
        Some("plugin process exited before the job finished")
    );
    // 子 agent 属于父会话，不随插件进程停下（同插件建的 agent：崩溃时只解除持有）
    let child = host
        .engine
        .session(outcome["child"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert!(child.running());
    // 重启后插件重新激活，又起了一个
    let again = scenario_result(&result).await;
    assert_ne!(again["job"], outcome["job"]);
}

const ARCHIVED_PLUGIN: &str = r#"
export const name = 'archived'
export const inject = ['jobs', 'agents', 'subagents', 'sessions']
async function scenario(ctx) {
  const { agent } = await ctx.agents.create({ agentOptions })
  const parent = agent.id
  let settle
  const job = await ctx.jobs.start({ kind: 'work', label: 'archived job', owner: parent, run: () => ({ cancel(reason) { settle({ status: 'killed' }) }, done: new Promise((resolve) => { settle = resolve }) }) })
  const child = await ctx.subagents.startActivation({ provider: 'spawn', label: 'archived child', delivery: 'caller', signal: never, request: { parent, prompt: [text('STALL-TASK archived')] } })
  await running(ctx, parent, child.childId)
  child.result.then((result) => { writeFileSync('__RESULT__.child', JSON.stringify({ ok: true, stopReason: result.stopReason })) })
  return { parent, job, child: child.childId }
}
export function apply(ctx) { void run(ctx, scenario) }
"#;

/// 归档时看得到插件起的任务与子 agent，也停得下它们。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn archiving_sees_and_stops_plugin_work() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (row, result) = inline_plugin(home.path(), "archived", ARCHIVED_PLUGIN);
    let Some(host) = host(home.path(), workspace.path(), &url, &[row]).await else {
        return;
    };
    let outcome = scenario_result(&result).await;
    let id = |key: &str| outcome[key].as_str().unwrap().to_owned();
    let parent = id("parent");

    let activity = host
        .app
        .context()
        .waterfall::<WorkspaceSessionActivity, _, _>(
            SessionActivityRequest {
                session_id: parent.clone(),
            },
            |_| async { Vec::new() },
        )
        .await;
    let items = |kind: &str| {
        activity
            .iter()
            .find(|entry| entry.kind == kind)
            .and_then(|entry| entry.items.clone())
            .unwrap_or_default()
    };
    assert_eq!(
        items("job"),
        [SessionActivityItem {
            id: id("job"),
            label: Some("archived job".into())
        }]
    );
    assert_eq!(
        items("subagent"),
        [SessionActivityItem {
            id: id("child"),
            label: Some("archived child".into())
        }]
    );

    host.app
        .context()
        .parallel::<WorkspaceSessionStop, _>(SessionActivityRequest {
            session_id: parent.clone(),
        })
        .await;

    let job = id("job");
    eventually("the job did not stop", || {
        host.jobs
            .get(&job, Some(&parent))
            .unwrap()
            .status
            .terminal()
    })
    .await;
    let view = host.jobs.get(&job, Some(&parent)).unwrap();
    assert_eq!(view.status, JobStatus::Killed);
    assert_eq!(view.detail.as_deref(), Some("session archived"));
    let child = scenario_result(&PathBuf::from(format!("{}.child", result.display()))).await;
    assert_eq!(child["stopReason"], "aborted");
    // 都停下了：再问没有任务与子 agent。这里没有真的归档，任务的结束通知会开新的一轮（真归档时被门禁拦下），所以不看 `turn`
    let activity = host
        .app
        .context()
        .waterfall::<WorkspaceSessionActivity, _, _>(
            SessionActivityRequest { session_id: parent },
            |_| async { Vec::new() },
        )
        .await;
    assert!(
        activity
            .iter()
            .all(|entry| entry.kind != "job" && entry.kind != "subagent"),
        "{activity:?}"
    );
}

/// 空串的会话 id：`jobs.start` 在协议的读循环上同步查会话，`subagents` 持着子 agent 表的锁查。查不到就是查不到，
/// 不能让路径编码的断言带倒读循环或毒化那把锁。
const EMPTY_ID_PLUGIN: &str = r#"
export const name = 'empty-ids'
export const inject = ['subagents', 'jobs', 'agents']
async function scenario(ctx) {
  const signal = new AbortController().signal
  const codeOf = (call) => call().then(() => 'ok', (error) => error.code ?? error.name)
  const job = await codeOf(() => ctx.jobs.start({ kind: 'k', label: 'l', owner: '', run: () => ({ cancel() {}, done: new Promise(() => {}) }) }))
  const send = await codeOf(() => ctx.subagents.sendMessage('', '', [{ type: 'text', text: 'x' }], { signal }))
  const children = await codeOf(() => ctx.subagents.listChildren(''))
  // 读循环与锁都还好：照常建会话、列子 agent
  const { agent } = await ctx.agents.create({ sessionId: 'after', meta: {}, agentOptions })
  return { job, send, children, afterwards: await ctx.subagents.listChildren(agent.id) }
}
export function apply(ctx) { void run(ctx, scenario) }
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_empty_session_id_does_not_break_the_plugin_channel() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let (row, result) = inline_plugin(home.path(), "empty-ids", EMPTY_ID_PLUGIN);
    let Some(_host) = host(home.path(), workspace.path(), &url, &[row]).await else {
        return;
    };
    let outcome = scenario_result(&result).await;
    assert_eq!(outcome["job"], "agent/session-not-found", "{outcome}");
    assert_eq!(outcome["afterwards"], json!([]), "{outcome}");
}

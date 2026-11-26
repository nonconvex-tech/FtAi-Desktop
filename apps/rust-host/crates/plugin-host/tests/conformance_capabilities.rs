//! 平台服务跨进程：真起插件进程，内联的插件只经公开 SDK，用模拟网关驱动对话。
//!
//! - `ctx.userQuestions`：走到界面的订阅（`interactions.watch`）并拿到答案，不在一轮里也能问；`user-questions/request` 替用户作答、交给卡片、
//!   抛错与崩溃时回到用户；模型的 `ask_user_question` 走同一条路。
//! - `ctx.web`：错误码翻成 `WebError`，与工具同一套地址校验（成功路径在 plugins/web、plugins/web-search 的测试里核对与工具一致）。
//! - `ctx.skills`：读模型看到的同一份，注册的 Skill 进模型的目录、受开关管、重名报错、随插件撤销。
//! - `ctx.commands`：注册、列出、执行、重名、按 agent 盖住、随插件撤销；执行记 `command/run`、`command/done`，写法不超出 fixture。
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
use ftai_agent::engine::{Engine, FollowItem};
use ftai_agent::interactions::{Answer, InteractionItem};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::CREDENTIALS;
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_host::{TS_PLUGINS, TsPlugins};
use ftai_plugin_skills::FTAI_SKILLS;
use ftai_remote::{REMOTE, Remote};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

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

/// 模拟网关：每次请求按顺序取一段写好的流式回复，并记下请求体。
#[derive(Clone, Default)]
struct Gateway {
    script: Arc<Mutex<VecDeque<Vec<Value>>>>,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Gateway {
    fn push(&self, chunks: Vec<Value>) {
        self.script.lock().unwrap().push_back(chunks);
    }
}

fn text(content: &str) -> Vec<Value> {
    vec![
        json!({ "choices": [{ "delta": { "content": content } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ]
}

fn tool_call(id: &str, name: &str, arguments: Value) -> Vec<Value> {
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
                    reasoning_efforts: vec!["medium".into()],
                    default_reasoning_effort: Some("medium".into()),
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
    home: tempfile::TempDir,
    _workspace: tempfile::TempDir,
    gateway: Gateway,
}

/// 写内联的插件：`__RESULT__` 换成给插件写结果的文件。
fn write_plugin(home: &Path, name: &str, source: &str) -> (String, PathBuf) {
    let path = home.join(format!("{name}.mjs"));
    let result = home.join(format!("{name}.result"));
    std::fs::write(
        &path,
        source.replace("__RESULT__", &result.to_string_lossy().replace('\\', "/")),
    )
    .unwrap();
    (name.to_owned(), path)
}

/// 起一个带这些内联插件的宿主；`skills` 时另加 Skill 与它依赖的出网插件，`web` 时另加抓取。
async fn start(plugins: &[(&str, &str)], skills: bool, web: bool) -> Option<Host> {
    let (node, runner) = runtime()?;
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let data = home.path().to_path_buf();
    let inline: Vec<Value> = plugins
        .iter()
        .map(|(name, source)| {
            let (name, entry) = write_plugin(&data, name, source);
            json!({ "name": name, "entry": entry })
        })
        .collect();
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    provide_routes(&app, &url);
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: data.clone(),
        agents_home: data.join("agents"),
        default_cwd: workspace.path().to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.register(ftai_agent::ask_user::plugin()).unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();
    let mut rows = vec![("agent", Value::Null), ("tool-ask-user", Value::Null)];
    if skills || web {
        let credentials: Arc<dyn ftai_plugin_credentials_keyring::CredentialProvider> =
            Arc::new(FileProvider::new(
                app.context().clone(),
                FileConfig {
                    home: data.clone(),
                    path: None,
                },
                Arc::new(|_| None),
            ));
        app.context().provide(CREDENTIALS, credentials).unwrap();
        app.register(ftai_plugin_network::plugin()).unwrap();
        rows.push((
            "network",
            json!({ "configPath": data.join("fetch-proxy.json") }),
        ));
    }
    if skills {
        app.register(ftai_plugin_skills::plugin()).unwrap();
        rows.push((
            "skills",
            json!({
                "ftaiHome": data.join("ftai"),
                "agentsHome": data.join(".agents"),
                "statePath": data.join("skills.json"),
            }),
        ));
    }
    if web {
        app.register(ftai_plugin_web::plugin()).unwrap();
        rows.push(("web", json!({})));
    }
    rows.push((
        "ts-plugins",
        json!({ "node": node, "runner": runner, "plugins": inline }),
    ));
    app.compose(&rows).unwrap();
    for (name, _) in &rows {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let status = app.settled(name).await.unwrap();
            if status != PluginStatus::Waiting || tokio::time::Instant::now() >= deadline {
                assert_eq!(status, PluginStatus::Active, "{name}");
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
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
        home,
        _workspace: workspace,
        gateway,
    })
}

async fn result_of(home: &Path, name: &str) -> Value {
    let path = home.join(format!("{name}.result"));
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Some(outcome) = std::fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            {
                return outcome;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("the plugin did not finish")
}

/// 等界面的下一条推送。
async fn item(watch: &mut mpsc::UnboundedReceiver<InteractionItem>) -> InteractionItem {
    tokio::time::timeout(Duration::from_secs(10), watch.recv())
        .await
        .expect("no interaction arrived")
        .unwrap()
}

fn answer(id: &str, label: &str) -> Vec<Answer> {
    vec![Answer {
        id: id.into(),
        selected: vec![label.into()],
        custom: None,
    }]
}

fn prompt(session_id: &str) -> Prompt {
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
    }
}

/// 发一条消息，等这一轮跑完，返回推给界面的事件。
async fn run_turn(engine: &Arc<Engine>, session_id: &str) -> Vec<Value> {
    let session = engine.create(session_id, None).await.unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(engine, prompt(session_id)).await.unwrap();
    let mut events = Vec::new();
    let mut started = false;
    loop {
        let next = tokio::time::timeout(Duration::from_secs(30), follow.recv())
            .await
            .expect("turn timed out")
            .unwrap();
        match next {
            FollowItem::Event { event } => events.push(event),
            FollowItem::Status { running: true } => started = true,
            FollowItem::Status { running: false } if started => return events,
            _ => {}
        }
    }
}

/// 工具结果的文本与错误码。
fn tool_result(events: &[Value], call_id: &str) -> (String, Option<String>) {
    let event = events
        .iter()
        .find(|event| {
            event["type"] == "tool/result" && event["data"]["message"]["toolCallId"] == call_id
        })
        .unwrap_or_else(|| panic!("no result for {call_id} in {events:#?}"));
    let text = event["data"]["message"]["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["text"].as_str())
        .collect::<String>();
    let code = event["data"]["error"]["code"].as_str().map(str::to_owned);
    (text, code)
}

const ASKER: &str = r#"import { writeFileSync } from 'node:fs'

export const name = 'g4-asker'
export const inject = ['userQuestions']

const failure = (promise) => promise.then(
  (value) => ({ value }),
  (error) => ({ name: error.name, code: error.code }),
)
const question = { id: 'q', question: 'Which one?', detail: 'More context', options: [{ label: 'A' }] }

export function apply(ctx) {
  ctx.on('session/created', async (session) => {
    if (session.id !== 'g4-ask') return
    const sessionId = session.id
    const result = {}
    const ask = (more = {}) => ctx.userQuestions.ask({ sessionId, questions: [question], ...more })
    result.answered = await ask()
    result.dismissed = await failure(ask())
    const controller = new AbortController()
    const aborting = failure(ask({ signal: controller.signal, wait: { callId: 'abort-me' } }))
    setTimeout(() => controller.abort(), 200)
    result.aborted = await aborting
    result.noSession = await failure(ctx.userQuestions.ask({ questions: [question] }))
    result.empty = await failure(ctx.userQuestions.ask({ sessionId, questions: [] }))
    result.notLive = await failure(ctx.userQuestions.ask({ sessionId: 'nope', questions: [question] }))
    result.badIntent = await failure(ctx.userQuestions.ask({ sessionId, questions: [{ ...question, intent: { kind: 'plan-review', approve: 'Z' } }] }))
    result.nothingWaiting = await ctx.userQuestions.answer(sessionId, 'nothing', { answers: [] })
    const waiting = ask({ wait: { callId: 'by-answer' } })
    await new Promise((resolve) => setTimeout(resolve, 200))
    result.badAnswer = await failure(ctx.userQuestions.answer(sessionId, 'by-answer', { answers: [] }))
    result.byAnswer = await ctx.userQuestions.answer(sessionId, 'by-answer', { answers: [{ id: 'q', selected: ['A'] }] })
    result.waited = await waiting
    writeFileSync('__RESULT__', JSON.stringify(result))
  })
}
"#;

/// `ask` 不在一轮里也走到界面的订阅：卡片标着 standalone、带生成的 call id，答复回到插件；关掉与中止翻成 0.12 的错误；`answer` 撤回卡片。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ask_reaches_the_card_outside_a_turn_and_comes_back() {
    let Some(host) = start(&[("g4-asker", ASKER)], false, false).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let interactions = host.engine.interactions();
    let mut watch = interactions.watch();
    host.engine.create("g4-ask", None).await.unwrap();

    let InteractionItem::Question {
        id,
        session_id,
        call_id,
        questions,
        standalone,
    } = item(&mut watch).await
    else {
        panic!("expected a question")
    };
    assert_eq!(session_id, "g4-ask");
    assert!(standalone, "a plugin's question is not a tool call");
    assert!(call_id.starts_with("ask-"), "{call_id}");
    assert_eq!(questions[0].detail.as_deref(), Some("More context"));
    assert!(interactions.answer(&id, Some(answer("q", "A"))));
    assert!(matches!(
        item(&mut watch).await,
        InteractionItem::Resolved { .. }
    ));

    let InteractionItem::Question { id, .. } = item(&mut watch).await else {
        panic!("expected a question")
    };
    assert!(interactions.answer(&id, None));
    assert!(matches!(
        item(&mut watch).await,
        InteractionItem::Resolved { .. }
    ));

    // 插件中止：卡片随之撤回
    let InteractionItem::Question { call_id, .. } = item(&mut watch).await else {
        panic!("expected a question")
    };
    assert_eq!(call_id, "abort-me");
    assert!(matches!(
        item(&mut watch).await,
        InteractionItem::Resolved { .. }
    ));

    // 插件经 `answer` 回答：回答不对时卡片留着，对了就撤回
    let InteractionItem::Question { call_id, .. } = item(&mut watch).await else {
        panic!("expected a question")
    };
    assert_eq!(call_id, "by-answer");
    assert!(matches!(
        item(&mut watch).await,
        InteractionItem::Resolved { .. }
    ));

    let result = result_of(host.home.path(), "g4-asker").await;
    let selected = json!({ "answers": [{ "id": "q", "selected": ["A"] }] });
    assert_eq!(result["answered"], selected);
    let error = |code: &str| json!({ "name": "UserQuestionError", "code": code });
    assert_eq!(result["dismissed"], error("ASK_CANCELLED"));
    assert_eq!(result["aborted"], error("ASK_ABORTED"));
    assert_eq!(result["noSession"], error("NO_PROVIDER"));
    assert_eq!(result["empty"], error("EMPTY_QUESTIONS"));
    assert_eq!(result["notLive"], error("CALLER_NOT_LIVE"));
    assert_eq!(result["badIntent"], error("BAD_INTENT"));
    assert_eq!(result["nothingWaiting"], false);
    assert_eq!(result["badAnswer"], error("BAD_ANSWER"));
    assert_eq!(result["byAnswer"], true);
    assert_eq!(result["waited"], selected);
    session_shapes::check(host.home.path());
}

const ANSWERER: &str = r#"export const name = 'g4-answerer'
export const inject = ['userQuestions']

export function apply(ctx) {
  ctx.on('user-questions/request', async (request, next) => {
    const id = request.questions[0].id
    if (id === 'auto') return { answers: [{ id, selected: ['from plugin'] }] }
    if (id === 'boom') throw new Error('listener failed')
    if (id === 'bad') return 42
    if (id === 'crash') return await next()
    const answer = await next()
    return { answers: answer.answers.map((item) => ({ ...item, custom: `seen by ${request.wait.callId} in ${request.sessionId}` })) }
  })
}
"#;

fn ask_args(id: &str) -> Value {
    json!({ "questions": [{ "id": id, "question": "Which one?" }] })
}

/// 瀑布替用户作答；调用 `next` 时等用户；抛错、形状不对时不算作答，回到用户的卡片；模型的 `ask_user_question` 走的是这条路。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugins_answer_for_the_user_and_failures_go_back_to_the_card() {
    let Some(host) = start(&[("g4-answerer", ANSWERER)], false, false).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    for chunks in [
        tool_call("c-auto", "ask_user_question", ask_args("auto")),
        tool_call("c-pass", "ask_user_question", ask_args("pass")),
        tool_call("c-boom", "ask_user_question", ask_args("boom")),
        tool_call("c-bad", "ask_user_question", ask_args("bad")),
        text("done"),
    ] {
        host.gateway.push(chunks);
    }
    let interactions = host.engine.interactions();
    let mut watch = interactions.watch();
    let engine = host.engine.clone();
    let turn = tokio::spawn(async move { run_turn(&engine, "g4-waterfall").await });

    // 只有这三个问题出卡片：`auto` 被插件答了
    let mut seen = Vec::new();
    while seen.len() < 3 {
        if let InteractionItem::Question {
            id,
            call_id,
            questions,
            standalone,
            ..
        } = item(&mut watch).await
        {
            assert!(!standalone, "the model's tool call is not standalone");
            seen.push(call_id);
            let question = &questions[0].id;
            assert!(interactions.answer(&id, Some(answer(question, "from user"))));
        }
    }
    assert_eq!(seen, ["c-pass", "c-boom", "c-bad"]);
    let events = turn.await.unwrap();
    let user = |id: &str| format!(r#"{{"answers":[{{"id":"{id}","selected":["from user"]}}]}}"#);
    assert_eq!(
        tool_result(&events, "c-auto"),
        (
            r#"{"answers":[{"id":"auto","selected":["from plugin"]}]}"#.to_owned(),
            None
        )
    );
    assert_eq!(
        tool_result(&events, "c-pass"),
        (
            r#"{"answers":[{"id":"pass","selected":["from user"],"custom":"seen by c-pass in g4-waterfall"}]}"#
                .to_owned(),
            None
        )
    );
    assert_eq!(tool_result(&events, "c-boom"), (user("boom"), None));
    assert_eq!(tool_result(&events, "c-bad"), (user("bad"), None));
    session_shapes::check(host.home.path());
}

/// 监听者在 `next` 期间（用户还没答）插件进程崩溃：提问不算作答，重新交给用户。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_crash_while_waiting_for_the_user_hands_the_question_back() {
    let Some(host) = start(&[("g4-answerer", ANSWERER)], false, false).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    host.gateway
        .push(tool_call("c-crash", "ask_user_question", ask_args("crash")));
    host.gateway.push(text("done"));
    let interactions = host.engine.interactions();
    let mut watch = interactions.watch();
    let engine = host.engine.clone();
    let turn = tokio::spawn(async move { run_turn(&engine, "g4-crash").await });

    let InteractionItem::Question { id: first, .. } = item(&mut watch).await else {
        panic!("expected a question")
    };
    host.plugins.kill();
    // 旧卡片撤回，同一次调用换一张新的（两条推送谁先到不定：界面按 id 处理）；答复算用户的
    let mut withdrawn = None;
    let mut again = None;
    for _ in 0..2 {
        match item(&mut watch).await {
            InteractionItem::Resolved { id } => withdrawn = Some(id),
            InteractionItem::Question { id, call_id, .. } => again = Some((id, call_id)),
            InteractionItem::Approval { .. } => panic!("unexpected approval"),
        }
    }
    assert_eq!(withdrawn.as_deref(), Some(first.as_str()));
    let (id, call_id) = again.expect("the question comes back");
    assert_eq!(call_id, "c-crash");
    assert_ne!(id, first);
    assert!(interactions.answer(&id, Some(answer("crash", "from user"))));
    let events = turn.await.unwrap();
    assert_eq!(
        tool_result(&events, "c-crash"),
        (
            r#"{"answers":[{"id":"crash","selected":["from user"]}]}"#.to_owned(),
            None
        )
    );
}

const WEB_PROBE: &str = r#"import { writeFileSync } from 'node:fs'

export const name = 'g4-web'
export const inject = ['web']

const failure = (promise) => promise.then(
  (value) => ({ value }),
  (error) => ({ name: error.name, code: error.code, known: error.message.length > 0 }),
)

export async function apply(ctx) {
  const result = {}
  result.blocked = await failure(ctx.web.fetch({ url: 'http://127.0.0.1:9/private' }))
  result.invalid = await failure(ctx.web.fetch({ url: 'not a url' }))
  // 搜索在另一个核心插件里，它不在时报服务不可用，原样抛出
  result.noSearch = await failure(ctx.web.search({ query: 'x' }))
  const controller = new AbortController()
  controller.abort(new Error('stopped'))
  result.aborted = await ctx.web.fetch({ url: 'https://example.com' }, controller.signal).catch((error) => error.message)
  writeFileSync('__RESULT__', JSON.stringify(result))
}
"#;

/// `ctx.web.fetch` 跨进程：与工具同一套地址校验，失败翻成 `WebError`。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn web_failures_arrive_as_web_errors() {
    let Some(host) = start(&[("g4-web", WEB_PROBE)], false, true).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let result = result_of(host.home.path(), "g4-web").await;
    assert_eq!(result["blocked"]["name"], "WebError");
    assert!(
        result["blocked"]["code"]
            .as_str()
            .unwrap()
            .starts_with("WEB_"),
        "{result}"
    );
    assert_eq!(result["invalid"]["name"], "WebError");
    assert_eq!(result["noSearch"]["code"], "unavailable");
    assert_eq!(result["aborted"], "stopped");
}

const SKILLS_PLUGIN: &str = r#"import { writeFileSync } from 'node:fs'

export const name = 'g4-skills'
export const inject = ['skills', 'agents']

let changes = 0
let handle

export function apply(ctx) {
  ctx.on('skills/change', () => { changes += 1 })
  handle = ctx.skills.register({
    name: 'plug-skill',
    description: 'A skill from a plugin.',
    source: 'runtime',
    content: 'Plugin skill body.',
    resourceBase: { kind: 'url', url: 'https://example.com/skill/' },
    metadata: { owner: 'g4' },
  })
  ctx.on('session/created', async (session) => {
    if (!session.id.startsWith('g4-read')) return
    const cwd = session.header.cwd
    const result = {}
    await handle.ready
    result.list = await ctx.skills.list({ cwd })
    result.snapshot = await ctx.skills.snapshot({ cwd })
    result.get = await ctx.skills.get('plug-skill', { cwd })
    result.missing = (await ctx.skills.get('nope', { cwd })) === undefined
    result.invalidName = (() => { try { ctx.skills.register({ name: 'Bad Name', description: 'd', source: 'x', content: '' }); return false } catch { return true } })()
    result.changes = changes
    writeFileSync(`__RESULT__.${session.id}`, JSON.stringify(result))
  })
  ctx.on('session/created', (session) => {
    if (session.id === 'g4-drop') handle()
  })
}
"#;

const DUPLICATE_SKILL: &str = r#"export const name = 'g4-skills-duplicate'
export const inject = ['skills']

export function apply(ctx) {
  ctx.skills.register({ name: 'plug-skill', description: 'Again.', source: 'runtime', content: 'Other body.' })
}
"#;

/// 注册的 Skill 进模型的目录、受开关管、读得到；同名的第二个插件加载失败；撤销之后就没有了。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn registered_skills_join_the_catalog_and_follow_the_switch() {
    let plugins = [
        ("g4-skills", SKILLS_PLUGIN),
        ("g4-skills-duplicate", DUPLICATE_SKILL),
    ];
    let Some(host) = start(&plugins, true, false).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let failures = host.plugins.failures();
    assert_eq!(failures.len(), 1, "{failures:?}");
    assert_eq!(failures[0].name, "g4-skills-duplicate");
    assert_eq!(failures[0].code, "load_failed");
    assert!(
        failures[0].message.contains("already registered"),
        "{failures:?}"
    );

    // 模型的目录与 `skill` 工具
    host.gateway.push(tool_call(
        "c-skill",
        "skill",
        json!({ "name": "plug-skill" }),
    ));
    host.gateway.push(text("done"));
    let events = run_turn(&host.engine, "g4-model").await;
    let request = host.gateway.requests.lock().unwrap()[0].to_string();
    assert!(
        request.contains("plug-skill"),
        "not in the catalog: {request}"
    );
    let (body, code) = tool_result(&events, "c-skill");
    assert_eq!(code, None);
    assert!(body.contains("Plugin skill body."), "{body}");
    assert!(
        body.contains("Base URL for this skill: https://example.com/skill/"),
        "{body}"
    );
    assert!(
        !body.contains("g4-skills"),
        "the provider stays out: {body}"
    );

    // 经公开 SDK 读
    host.engine.create("g4-read-1", None).await.unwrap();
    let path = host.home.path().join("g4-skills.result.g4-read-1");
    let result = wait_json(&path).await;
    let listed = result["list"].as_array().unwrap();
    let skill = listed.iter().find(|s| s["name"] == "plug-skill").unwrap();
    assert_eq!(skill["source"], "runtime");
    assert_eq!(skill["provider"], "g4-skills");
    assert_eq!(skill["invocation"]["modelInvocable"], true);
    assert!(skill.get("path").is_none(), "{skill}");
    assert_eq!(result["snapshot"]["complete"], true);
    assert_eq!(result["get"]["content"], "Plugin skill body.");
    assert_eq!(result["get"]["metadata"]["owner"], "g4");
    assert_eq!(result["missing"], true);
    assert_eq!(result["invalidName"], true);
    assert!(result["changes"].as_u64().unwrap() >= 1, "{result}");

    // 用户的开关管它：关掉之后模型与 `ctx.skills` 都看不到
    let skills = host.app.context().get(FTAI_SKILLS).unwrap();
    let list = skills.list(None).await;
    let entry = list
        .skills
        .iter()
        .find(|entry| entry.name == "plug-skill")
        .unwrap();
    assert_eq!(entry.id, "plugin:g4-skills/plug-skill");
    assert_eq!(entry.content.as_deref(), Some("Plugin skill body."));
    assert!(!entry.uninstallable);
    skills.set_enabled(&entry.id, false).await.unwrap();
    assert!(skills.get("plug-skill", None).await.is_none());
    skills.set_enabled(&entry.id, true).await.unwrap();
    assert!(skills.get("plug-skill", None).await.is_some());

    // 随注册撤销
    host.engine.create("g4-drop", None).await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while skills.get("plug-skill", None).await.is_some() {
        assert!(tokio::time::Instant::now() < deadline, "still registered");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    // 不核对会话写法：有 Skill 的会话都写 `skill-catalog` 的用户消息（0.12 的 `tool-skill` 的写法），fixture 没有收录，与这里注册的 Skill 无关
}

async fn wait_json(path: &Path) -> Value {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Some(outcome) = std::fs::read(path)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            {
                return outcome;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("the plugin did not finish")
}

const COMMANDS_PLUGIN: &str = r#"import { writeFileSync } from 'node:fs'

export const name = 'g4-commands'
export const inject = ['commands', 'agents']

let changes = 0
let sawAbort = false

const thrown = (run) => { try { run(); return null } catch (error) { return error.name } }

export function apply(ctx) {
  ctx.on('commands/change', () => { changes += 1 })
  ctx.commands.register({
    name: 'echo',
    definitionId: 'echo-id',
    description: 'Echo the input.',
    input: { hint: 'what to echo' },
    handler: ({ rawInput, agent, commandId, attachments }) => ({ kind: 'success', text: `${agent.id}:${commandId.length > 0}:${attachments.length}:${rawInput}` }),
  })
  ctx.commands.register({ name: 'refuse', description: 'Refuse.', handler: () => ({ kind: 'error', text: 'no way' }) })
  ctx.commands.register({ name: 'boom', description: 'Throw.', handler: () => { throw new Error('handler blew up') } })
  ctx.commands.register({ name: 'wrong', description: 'Bad result.', handler: () => ({ kind: 'nope' }) })
  ctx.commands.register({ name: 'secret', description: 'Not recorded.', recordInput: false, handler: () => ({ kind: 'success' }) })
  ctx.commands.register({
    name: 'slow',
    description: 'Waits to be aborted.',
    handler: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { sawAbort = true; resolve({ kind: 'success' }) })
    }),
  })
  const drop = ctx.commands.register({ name: 'later', description: 'Dropped later.', handler: () => ({ kind: 'success' }) })
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id === 'g4-scoped') agent.ctx.commands.register({ name: 'echo', description: 'Scoped echo.', handler: () => ({ kind: 'success', text: 'scoped' }) })
  })
  ctx.on('session/created', async (session) => {
    if (session.id !== 'g4-commands') return
    const id = session.id
    const result = {}
    result.badName = thrown(() => ctx.commands.register({ name: 'Bad', description: 'x', handler() {} }))
    result.badAttachments = thrown(() => ctx.commands.register({ name: 'files', description: 'x', input: { hint: 'h', attachments: true }, handler() {} }))
    const duplicate = ctx.commands.register({ name: 'echo', description: 'Again.', handler: () => ({ kind: 'success' }) })
    result.duplicate = await duplicate.ready.then(() => null, (error) => error.code)
    result.list = await ctx.commands.list(id)
    result.find = await ctx.commands.find(id, 'echo')
    result.findMissing = (await ctx.commands.find(id, 'nope')) === undefined
    result.echo = await ctx.commands.execute(id, '/echo  hello there')
    result.refuse = await ctx.commands.execute(id, '/refuse')
    result.boom = await ctx.commands.execute(id, '/boom').catch((error) => ({ code: error.code, message: error.message }))
    result.wrong = await ctx.commands.execute(id, '/wrong').catch((error) => error.code)
    result.secret = await ctx.commands.execute(id, '/secret top secret')
    const controller = new AbortController()
    const aborting = ctx.commands.execute(id, '/slow', controller.signal).catch((error) => error.message)
    await new Promise((resolve) => setTimeout(resolve, 100))
    controller.abort(new Error('stopped'))
    result.aborted = await aborting
    await new Promise((resolve) => setTimeout(resolve, 100))
    result.sawAbort = sawAbort
    result.notCommand = (await ctx.commands.execute(id, 'echo')) === undefined
    result.unknown = (await ctx.commands.execute(id, '/nope')) === undefined
    result.noSession = await ctx.commands.execute('nope', '/echo').catch((error) => error.code)
    drop()
    await new Promise((resolve) => setTimeout(resolve, 100))
    result.afterDrop = (await ctx.commands.list(id)).map((command) => command.name)
    result.changes = changes
    writeFileSync('__RESULT__', JSON.stringify(result))
  })
}
"#;

const DUPLICATE_COMMAND: &str = r#"export const name = 'g4-commands-duplicate'
export const inject = ['commands']

export function apply(ctx) {
  ctx.commands.register({ name: 'echo', description: 'Taken.', handler: () => ({ kind: 'success' }) })
}
"#;

/// 命令表：注册、列出、执行、重名、按 agent 盖住、随注册撤销；界面经宿主协议用同一张表；执行前后记 `command/run`、`command/done`。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn commands_register_list_and_execute_across_the_process_boundary() {
    let plugins = [
        ("g4-commands", COMMANDS_PLUGIN),
        ("g4-commands-duplicate", DUPLICATE_COMMAND),
    ];
    let Some(host) = start(&plugins, false, false).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let failures = host.plugins.failures();
    assert_eq!(failures.len(), 1, "{failures:?}");
    assert_eq!(failures[0].name, "g4-commands-duplicate");
    assert_eq!(failures[0].code, "load_failed");

    host.engine.create("g4-commands", None).await.unwrap();
    let result = result_of(host.home.path(), "g4-commands").await;
    assert_eq!(result["badName"], "TypeError");
    assert_eq!(result["badAttachments"], "TypeError");
    assert_eq!(result["duplicate"], "COMMAND_DUPLICATE");
    let names: Vec<&str> = result["list"]
        .as_array()
        .unwrap()
        .iter()
        .map(|command| command["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        ["boom", "echo", "later", "refuse", "secret", "slow", "wrong"]
    );
    assert_eq!(
        result["find"],
        json!({ "definitionId": "echo-id", "name": "echo", "description": "Echo the input.", "input": { "hint": "what to echo" } })
    );
    assert_eq!(result["findMissing"], true);
    assert_eq!(
        result["echo"]["result"],
        json!({ "kind": "success", "text": "g4-commands:true:0:  hello there" })
    );
    assert_eq!(
        result["refuse"]["result"],
        json!({ "kind": "error", "text": "no way" })
    );
    assert_eq!(result["boom"]["code"], "COMMAND_FAILED");
    assert!(
        result["boom"]["message"]
            .as_str()
            .unwrap()
            .contains("handler blew up"),
        "{result}"
    );
    assert_eq!(result["wrong"], "COMMAND_FAILED");
    assert_eq!(result["secret"]["result"], json!({ "kind": "success" }));
    // 调用方中止：处理函数收到取消，`command/done` 记成失败，不留下没有配对的 `command/run`
    assert_eq!(result["aborted"], "stopped");
    assert_eq!(result["sawAbort"], true);
    assert_eq!(result["notCommand"], true);
    assert_eq!(result["unknown"], true);
    assert_eq!(result["noSession"], "agent/session-not-found");
    assert!(
        !result["afterDrop"]
            .as_array()
            .unwrap()
            .contains(&json!("later"))
    );
    assert!(result["changes"].as_u64().unwrap() >= 1, "{result}");

    // 会话日志：每次进了处理函数的执行都成对记下，args 是原文，recordInput: false 时是空串；名字解析不了的不记
    let session = host.engine.session("g4-commands").unwrap().unwrap();
    let events = session.events_json();
    let runs: Vec<(&str, &str)> = events
        .iter()
        .filter(|event| event["type"] == "command/run")
        .map(|event| {
            (
                event["data"]["name"].as_str().unwrap(),
                event["data"]["args"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        runs,
        [
            ("echo", "  hello there"),
            ("refuse", ""),
            ("boom", ""),
            ("wrong", ""),
            ("secret", ""),
            ("slow", ""),
        ]
    );
    let done: Vec<(&str, &str)> = events
        .iter()
        .filter(|event| event["type"] == "command/done")
        .map(|event| {
            (
                event["data"]["kind"].as_str().unwrap(),
                event["data"]["text"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(done.len(), 6);
    assert_eq!(done[0], ("success", "g4-commands:true:0:  hello there"));
    assert_eq!(done[1], ("error", "no way"));
    assert_eq!(done[2].0, "error");
    assert!(done[2].1.contains("handler blew up"), "{done:?}");
    assert_eq!(done[4], ("success", ""));
    assert_eq!(done[5], ("error", "command aborted"));

    // 按 agent 注册的盖住全局的，只对这个 agent；界面经宿主协议读到同一张表
    let mut client = Client::connect(host.remote.clone());
    host.gateway.push(text("done"));
    run_turn(&host.engine, "g4-scoped").await;
    let scoped = client
        .call("commands.list", json!({ "sessionId": "g4-scoped" }))
        .await;
    let description = |list: &Value| {
        list["result"]
            .as_array()
            .unwrap()
            .iter()
            .find(|command| command["name"] == "echo")
            .unwrap()["description"]
            .clone()
    };
    assert_eq!(description(&scoped), "Scoped echo.");
    let other = client
        .call("commands.list", json!({ "sessionId": "not-created-yet" }))
        .await;
    assert_eq!(description(&other), "Echo the input.");
    let executed = client
        .call(
            "commands.execute",
            json!({ "sessionId": "g4-scoped", "line": "/echo" }),
        )
        .await;
    assert_eq!(
        executed["result"]["result"],
        json!({ "kind": "success", "text": "scoped" })
    );
    let failed = client
        .call(
            "commands.execute",
            json!({ "sessionId": "g4-scoped", "line": "/boom" }),
        )
        .await;
    assert_eq!(failed["error"]["code"], "COMMAND_FAILED");
    let unknown = client
        .call(
            "commands.execute",
            json!({ "sessionId": "g4-scoped", "line": "/nope" }),
        )
        .await;
    assert_eq!(unknown["result"], Value::Null);

    // 插件进程退出：命令全部撤销，下一代重新注册
    let watching = client.request("commands.watch", Value::Null);
    assert_eq!(client.frame(watching).await["item"]["type"], "changed");
    host.plugins.kill();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    tokio::time::timeout(Duration::from_secs(20), host.plugins.activated(2))
        .await
        .expect("the plugin process did not restart");
    assert!(tokio::time::Instant::now() < deadline);
    assert_eq!(client.frame(watching).await["item"]["type"], "changed");
    session_shapes::check(host.home.path());
}

/// 宿主协议的测试客户端。
struct Client {
    send: mpsc::UnboundedSender<String>,
    frames: mpsc::UnboundedReceiver<String>,
    pending: Vec<Value>,
    next: u64,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (send, incoming) = mpsc::unbounded_channel::<String>();
        let (outgoing, frames) = mpsc::unbounded_channel::<String>();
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

    async fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.request(method, params);
        self.frame(id).await
    }
}

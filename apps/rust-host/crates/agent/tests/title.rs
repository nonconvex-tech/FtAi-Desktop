//! 会话标题的端到端：本地起一个模型网关（Chat Completions），起标题的请求回一个带强调的标题，其余回一句话。核对第一条消息
//! 之后先记回退标题、这一轮的请求头之后请模型起标题并记下请求、目录显示新标题；改名定住标题，之后的消息不再改它。
//! 插件在第一条消息之前改名（sessions 插件的 chat_create）时不起标题；起标题的请求途中改名，模型的结果作废。

#[path = "support/session_shapes.rs"]
mod session_shapes;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::routing::post;
use ftai_agent::engine::Engine;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, serve_connection};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::{Semaphore, mpsc};

const MODEL: &str = "deepseek/deepseek-v4-flash";
const SESSION: &str = "title-session";
const PRESET: &str = "read-only";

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

fn sse(text: &str) -> String {
    let chunks = [
        json!({ "choices": [{ "delta": { "content": text } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ];
    let mut body: String = chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect();
    body.push_str("data: [DONE]\n\n");
    body
}

/// 起标题的请求：系统提示是起标题的那段。
fn is_title_request(request: &Value) -> bool {
    request["messages"][0]["content"]
        .as_str()
        .is_some_and(|text| text.starts_with("Create a concise title"))
}

#[derive(Clone)]
struct Gateway {
    requests: Arc<Mutex<Vec<Value>>>,
    /// 起标题的请求拿到许可才回复：没有许可时停在请求途中。
    titles: Arc<Semaphore>,
}

async fn completions(State(gateway): State<Gateway>, body: String) -> String {
    let request: Value = serde_json::from_str(&body).unwrap();
    let title = is_title_request(&request);
    gateway.requests.lock().unwrap().push(request);
    if !title {
        return sse("好的。");
    }
    let _permit = gateway.titles.acquire().await.unwrap();
    sse("**修复构建**\n（根据第一条消息）")
}

struct Lines(mpsc::UnboundedReceiver<String>);

impl futures::Stream for Lines {
    type Item = String;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<String>> {
        self.0.poll_recv(cx)
    }
}

struct Host {
    _dir: tempfile::TempDir,
    _app: App,
    engine: Arc<Engine>,
    requests: Arc<Mutex<Vec<Value>>>,
    title_permits: Arc<Semaphore>,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
    next_id: u64,
}

/// `title_permits` 是起标题的请求能拿到的许可数，0 时都停在请求途中，由 `title_permits` 字段放行。
async fn host(title_permits: usize) -> Host {
    let requests: Arc<Mutex<Vec<Value>>> = Arc::default();
    let title_permits = Arc::new(Semaphore::new(title_permits));
    let router = Router::new()
        .route("/api/v1/llm/chat/completions", post(completions))
        .with_state(Gateway {
            requests: requests.clone(),
            titles: title_permits.clone(),
        });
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
    app.context().provide(REMOTE, remote.clone()).unwrap();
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
                    reasoning_efforts: vec!["low".into(), "medium".into()],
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
            Arc::new(GatewayRoute(url)),
        )
        .unwrap();
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::title::plugin()).unwrap();
    let names = ["agent", "session-title"];
    app.compose(&names.map(|name| (name, Value::Null))).unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    let engine = app.context().get(ENGINE).unwrap();
    let (to_host, incoming) = mpsc::unbounded_channel();
    let (outgoing, from_host) = mpsc::unbounded_channel();
    tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
    Host {
        _dir: dir,
        _app: app,
        engine,
        requests,
        title_permits,
        to_host,
        from_host,
        next_id: 1,
    }
}

impl Host {
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(10), self.from_host.recv())
            .await
            .expect("remote call timed out")
            .unwrap();
        let frame: Value = serde_json::from_str(&frame).unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }

    async fn say(&self, request_id: &str, text: &str) {
        turn::prompt(
            &self.engine,
            Prompt {
                session_id: SESSION.into(),
                request_id: request_id.into(),
                texts: vec![text.into()],
                attachments: Vec::new(),
                setup: Some(Setup {
                    cwd: None,
                    permission_preset: PRESET.into(),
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
    }

    fn titles(&self) -> Vec<Value> {
        self.engine
            .session(SESSION)
            .unwrap()
            .unwrap()
            .events_json()
            .into_iter()
            .filter(|event| event["type"] == "session/title")
            .map(|event| event["data"].clone())
            .collect()
    }

    fn title_requests(&self) -> usize {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|request| is_title_request(request))
            .count()
    }

    fn catalog_title(&self) -> Value {
        self.engine
            .catalog()
            .into_iter()
            .find(|row| row.id == SESSION)
            .map(|row| json!(row.title))
            .unwrap_or_default()
    }

    async fn wait_idle(&self) {
        for _ in 0..200 {
            if !self.engine.session(SESSION).unwrap().unwrap().running() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the session never went idle");
    }
}

async fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test]
async fn the_first_message_gets_a_fallback_then_a_model_title_and_renames_pin_it() {
    let mut host = host(1).await;
    host.say("req-1", "请帮我把这个仓库的构建修好，然后跑一遍全部测试")
        .await;
    wait_for("the model title", || host.titles().len() == 2).await;
    host.wait_idle().await;

    let titles = host.titles();
    let user_seq = host
        .engine
        .session(SESSION)
        .unwrap()
        .unwrap()
        .events_json()
        .into_iter()
        .find(|event| event["type"] == "user/message" && event["data"]["source"]["kind"] == "user")
        .map(|event| event["seq"].clone())
        .unwrap();
    assert_eq!(
        titles[0],
        json!({ "title": "请帮我把这个仓库的构建修好", "messageSeqs": [user_seq], "source": { "kind": "fallback" } })
    );
    assert_eq!(
        titles[1],
        json!({ "title": "修复构建", "messageSeqs": [user_seq], "source": { "kind": "provider", "provider": "session-title-first-prompt-llm", "model": { "provider": "ftai", "model": MODEL } } })
    );
    assert_eq!(host.catalog_title(), "修复构建");

    // 起标题的请求：系统提示、框成 JSON 的第一条消息、最低的推理档位。记下的请求在这一轮的请求头与回退标题之后、
    // 模型起的标题之前（回退标题与请求头的先后不定：会话事件在另一个任务上分发，0.12 里回退标题也在请求头之后）
    let events = host.engine.session(SESSION).unwrap().unwrap().events_json();
    let seq_of = |kind: &str, nth: usize| {
        events
            .iter()
            .filter(|event| event["type"] == kind)
            .nth(nth)
            .and_then(|event| event["seq"].as_u64())
            .unwrap()
    };
    let requested = seq_of("session/title-llm-request", 0);
    assert!(seq_of("request/header", 0) < requested);
    assert!(seq_of("session/title", 0) < requested);
    assert!(requested < seq_of("session/title", 1));
    let record = events
        .iter()
        .find(|event| event["type"] == "session/title-llm-request")
        .unwrap();
    assert_eq!(record["data"]["reasoningEffort"], "low");
    assert_eq!(record["data"]["maxTokens"], 4096);
    let request = host
        .requests
        .lock()
        .unwrap()
        .iter()
        .find(|request| is_title_request(request))
        .cloned()
        .unwrap();
    assert_eq!(request["reasoning_effort"], "low");
    assert_eq!(
        request["messages"][1]["content"],
        format!(
            "Generate the session title from this JSON array of human messages:\n[{{\"seq\":{user_seq},\"text\":\"请帮我把这个仓库的构建修好，然后跑一遍全部测试\"}}]"
        )
    );

    // 改名：规整后为空的被拒；用户起的标题定住，之后的消息不再改它
    let invalid = host
        .call(
            "session.rename",
            json!({ "sessionId": SESSION, "title": " \u{202e}\u{200b} " }),
        )
        .await
        .unwrap_err();
    assert_eq!(invalid["code"], "session/title-invalid");
    let renamed = host
        .call(
            "session.rename",
            json!({ "sessionId": SESSION, "title": "  我的\n标题  " }),
        )
        .await
        .unwrap();
    assert_eq!(renamed["title"], "我的 标题");
    assert_eq!(host.catalog_title(), "我的 标题");
    host.say("req-2", "再看看还有没有别的失败").await;
    host.wait_idle().await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(host.titles().len(), 3);
    assert_eq!(
        host.titles()[2],
        json!({ "title": "我的 标题", "messageSeqs": [], "source": { "kind": "user" } })
    );
    assert_eq!(host.title_requests(), 1);
    session_shapes::check(&host._dir.path().join("home"));
}

#[tokio::test]
async fn a_plugin_rename_before_the_first_message_skips_automatic_titles() {
    let host = host(1).await;
    // chat_create 的顺序（同 0.12）：建会话、选模型、改名、设权限预设，再发第一条消息
    let session = host.engine.create(SESSION, None).await.unwrap();
    host.engine
        .select_model(&session, "ftai", MODEL, None)
        .unwrap();
    let invalid = host
        .engine
        .rename(&session, " \u{1b}[31m\u{200b} ")
        .unwrap_err();
    assert_eq!(invalid.code, "session/title-invalid");
    assert_eq!(invalid.details, Some(json!({ "sessionId": SESSION })));
    let (title, seq) = host.engine.rename(&session, "  新的\t对话 ").unwrap();
    assert_eq!(title, "新的 对话");
    host.engine.set_permission_preset(&session, PRESET).unwrap();
    host.say("req-1", "请帮我把这个仓库的构建修好").await;
    host.wait_idle().await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    assert_eq!(
        host.titles(),
        [json!({ "title": "新的 对话", "messageSeqs": [], "source": { "kind": "user" } })]
    );
    let events = session.events_json();
    assert_eq!(events[seq as usize]["type"], "session/title");
    assert_eq!(host.catalog_title(), "新的 对话");
    assert_eq!(host.title_requests(), 0);
    assert!(
        !events
            .iter()
            .any(|event| event["type"] == "session/title-llm-request")
    );
}

#[tokio::test]
async fn a_rename_during_title_generation_discards_the_model_title() {
    let host = host(0).await;
    host.say("req-1", "请帮我把这个仓库的构建修好").await;
    wait_for("the title request", || host.title_requests() == 1).await;
    let session = host.engine.session(SESSION).unwrap().unwrap();
    host.engine.rename(&session, "我的标题").unwrap();
    host.title_permits.add_permits(1);
    host.wait_idle().await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    let titles = host.titles();
    assert_eq!(titles.len(), 2, "{titles:?}");
    assert_eq!(titles[0]["source"]["kind"], "fallback");
    assert_eq!(
        titles[1],
        json!({ "title": "我的标题", "messageSeqs": [], "source": { "kind": "user" } })
    );
    assert_eq!(host.catalog_title(), "我的标题");
}

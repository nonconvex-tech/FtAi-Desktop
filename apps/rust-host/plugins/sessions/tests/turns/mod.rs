//! 跑真的轮次的测试共用：本地起一个模拟的模型网关，起 Agent 核心、附件库、Goal、工作区登记与本插件。
// 各测试只用到其中一部分
#![allow(dead_code)]

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::response::IntoResponse;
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
use ftai_remote::{REMOTE, Remote, serve_connection};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

pub const PROVIDER: &str = "gateway";
pub const MODEL: &str = "m1";
/// 同一路由上的另一个模型（chat_create 显式指定模型）。
pub const OTHER_MODEL: &str = "m2";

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

/// 模拟的网关：按顺序回复，用完了只回「ok」；记下每个请求。
#[derive(Clone, Default)]
pub struct Gateway {
    replies: Arc<Mutex<VecDeque<String>>>,
    pub requests: Arc<Mutex<Vec<Value>>>,
}

fn sse(chunks: &[Value]) -> String {
    let mut body: String = chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect();
    body.push_str("data: [DONE]\n\n");
    body
}

pub fn text_reply(text: &str) -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "content": text } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ])
}

pub fn tool_call(id: &str, name: &str, arguments: Value) -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": id, "function": { "name": name, "arguments": arguments.to_string() } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ])
}

async fn completions(State(gateway): State<Gateway>, body: String) -> impl IntoResponse {
    gateway
        .requests
        .lock()
        .unwrap()
        .push(serde_json::from_str(&body).unwrap());
    let reply = gateway.replies.lock().unwrap().pop_front();
    reply.unwrap_or_else(|| text_reply("ok"))
}

pub struct Harness {
    pub _home: tempfile::TempDir,
    pub root: PathBuf,
    pub app: App,
    pub engine: Arc<Engine>,
    pub remote: Arc<Remote>,
    pub gateway: Gateway,
}

fn model(id: &str) -> ModelSpec {
    ModelSpec {
        id: id.into(),
        name: id.to_uppercase(),
        api: ModelApi::OpenaiCompletions,
        context_window: 200_000,
        max_output_tokens: 32_768,
        reasoning_efforts: vec!["low".into(), "high".into()],
        default_reasoning_effort: Some("high".into()),
        images: false,
        hidden: false,
        reserve_output: false,
        verbosity: None,
        compat: Some(ftai_ext::ModelCompat::Completions(CompletionsCompat {
            supports_developer_role: false,
            supports_store: false,
            max_tokens_field: MaxTokensField::MaxTokens,
            supports_reasoning_effort: true,
        })),
    }
}

pub async fn harness() -> Harness {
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
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: PROVIDER.into(),
                display_name: "Gateway".into(),
                models: vec![model(MODEL), model(OTHER_MODEL)],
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
    app.register(ftai_agent::attachments::plugin()).unwrap();
    app.register(ftai_agent::fs::plugin()).unwrap();
    app.register(ftai_agent::present::plugin()).unwrap();
    app.register(ftai_agent::goal::plugin()).unwrap();
    app.register(ftai_plugin_workspace::plugin()).unwrap();
    app.register(ftai_plugin_sessions::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        ("attachments", json!({ "home": root })),
        ("fs", Value::Null),
        ("present", Value::Null),
        ("goal", Value::Null),
        ("workspace", json!({ "home": root })),
        ("sessions", json!({ "home": root })),
    ])
    .unwrap();
    for name in [
        "agent",
        "attachments",
        "fs",
        "present",
        "goal",
        "workspace",
        "sessions",
    ] {
        assert_eq!(
            app.settled(name).await.unwrap(),
            PluginStatus::Active,
            "{name}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    Harness {
        _home: home,
        root,
        app,
        engine,
        remote,
        gateway,
    }
}

impl Harness {
    pub fn reply(&self, reply: String) {
        self.gateway.replies.lock().unwrap().push_back(reply);
    }

    /// 发一条消息并跑到这一轮结束，返回这一轮的事件。`preset` 为 None 时不带设置（用会话现有的模型与权限）。
    pub async fn turn(&self, session_id: &str, text: &str, preset: Option<&str>) -> Vec<Value> {
        let session = match self.engine.session(session_id).unwrap() {
            Some(session) => session,
            None => self.engine.create(session_id, None).await.unwrap(),
        };
        let mut follow = session.follow(session.events_json().len() as i64 - 1);
        turn::prompt(
            &self.engine,
            Prompt {
                session_id: session_id.into(),
                request_id: format!("req-{}", session.events_json().len()),
                texts: vec![text.into()],
                attachments: Vec::new(),
                setup: preset.map(|preset| Setup {
                    cwd: None,
                    permission_preset: preset.into(),
                    provider: PROVIDER.into(),
                    model: MODEL.into(),
                    reasoning_effort: Some("low".into()),
                }),
                mode: Mode::Queue,
                client_time_zone: None,
            },
        )
        .await
        .unwrap();
        until_idle(&mut follow).await
    }

    /// 经宿主协议调一次方法。
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, Value> {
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
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, mut from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve_connection(
            self.remote.clone(),
            Lines(incoming),
            outgoing,
        ));
        to_host
            .send(json!({ "id": 1, "method": method, "params": params }).to_string())
            .unwrap();
        let frame: Value = serde_json::from_str(&from_host.recv().await.unwrap()).unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }

    /// 会话的全部事件。
    pub fn events(&self, session_id: &str) -> Vec<Value> {
        self.engine
            .session(session_id)
            .unwrap()
            .unwrap()
            .events_json()
    }
}

pub async fn until_idle(follow: &mut mpsc::UnboundedReceiver<FollowItem>) -> Vec<Value> {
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

/// 这一轮的工具结果：给模型的文本、错误与 meta。
pub fn tool_results(events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .filter(|event| event["type"] == "tool/result")
        .map(|event| event["data"].clone())
        .collect()
}

/// 请求里交给模型的全部文本（系统提示与消息），用来找某一段在不在。
pub fn request_text(request: &Value) -> String {
    request["messages"].to_string()
}

//! 本机的模型桩（Chat Completions 流式）：登记成宿主的一条模型路由，按顺序回复编排好的内容，记下收到的请求。经它跑真的一轮，
//! 核对 Agent 核心的事件、会话日志与交给模型的请求。

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::post;
use ftai_agent::engine::FollowItem;
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::Harness;

pub const PROVIDER: &str = "gateway";
pub const MODEL: &str = "m1";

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

/// 模拟的模型网关：按顺序回复，用完了只回「ok」；记下收到的请求（原文与解析后的）。
#[derive(Clone, Default)]
pub struct Gateway {
    pub replies: Arc<Mutex<VecDeque<String>>>,
    pub requests: Arc<Mutex<Vec<Value>>>,
    /// 请求体的原文，量体积用。
    pub bodies: Arc<Mutex<Vec<String>>>,
}

pub fn sse(chunks: &[Value]) -> String {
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
    gateway.bodies.lock().unwrap().push(body);
    let reply = gateway.replies.lock().unwrap().pop_front();
    reply.unwrap_or_else(|| text_reply("ok"))
}

fn model() -> ModelSpec {
    ModelSpec {
        id: MODEL.into(),
        name: MODEL.to_uppercase(),
        api: ModelApi::OpenaiCompletions,
        context_window: 1_000_000,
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
    }
}

/// 起模型桩，登记成宿主的一条模型路由。
pub async fn gateway(h: &Harness) -> Gateway {
    let gateway = Gateway::default();
    let router = Router::new()
        .route("/chat/completions", post(completions))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    h.app
        .context()
        .get(LLM)
        .unwrap()
        .register(
            &h.app.context().child("gateway-route"),
            ModelRoute {
                provider: PROVIDER.into(),
                display_name: "Gateway".into(),
                models: vec![model()],
            },
            Arc::new(GatewayRoute(url)),
        )
        .unwrap();
    gateway
}

/// 在会话里发一条消息跑一轮，模型按 `replies` 的顺序回复（之后回「ok」）。完全访问，不经审批（审批规则见
/// tests/approval.rs）。返回界面实时收到的事件。
pub async fn run_turn(
    h: &Harness,
    gateway: &Gateway,
    session_id: &str,
    request_id: &str,
    text: &str,
    replies: impl IntoIterator<Item = String>,
) -> Vec<Value> {
    gateway.replies.lock().unwrap().extend(replies);
    let session = match h.engine.session(session_id).unwrap() {
        Some(session) => session,
        None => h.engine.create(session_id, None).await.unwrap(),
    };
    let mut follow = session.follow_view(session.last_seq());
    turn::prompt(
        &h.engine,
        Prompt {
            session_id: session_id.into(),
            request_id: request_id.into(),
            texts: vec![text.into()],
            attachments: Vec::new(),
            setup: Some(Setup {
                cwd: None,
                permission_preset: "danger-full-access".into(),
                provider: PROVIDER.into(),
                model: MODEL.into(),
                reasoning_effort: None,
            }),
            mode: Mode::Queue,
            client_time_zone: None,
        },
    )
    .await
    .unwrap();
    until_idle(&mut follow).await
}

async fn until_idle(follow: &mut mpsc::UnboundedReceiver<FollowItem>) -> Vec<Value> {
    let mut events = Vec::new();
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(20), follow.recv())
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

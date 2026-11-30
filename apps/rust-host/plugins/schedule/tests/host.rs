//! 接进真的宿主：Agent 核心、工作区登记与本插件一起组合（对应 0.12 的 delivery、serial-delivery 两个用 agent loop 跑的
//! 测试，并覆盖宿主协议这一层）。
//! - 到点投递写进真的会话：一条 `source.kind` 为 `schedule` 的用户消息，文本是提醒，不改会话目录的排序时间。
//! - 宿主协议 `ftaiSchedule.*` 的参数与结果同 0.12 的 remote，`ftaiSchedule.changes` 先推一次、每次改动再推。
//! - 归档：有还没结束的任务时报 `schedule` 工作、不让直接归档；带停下的归档删掉这些任务。
//! - 模型在一轮里调 `schedule_create`，结果是任务视图的 JSON。
//! - 「新对话」的任务会话只经 `session.selectModel`、`session.setPermissionPreset` 配置、不发送：立即运行与到点投递的
//!   第一轮就用配置的模型、推理强度与权限。

use std::collections::VecDeque;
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
use ftai_plugin_workspace::WORKSPACE_REGISTRY;
use ftai_remote::{REMOTE, Remote, serve_connection};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

const PROVIDER: &str = "gateway";
const MODEL: &str = "m1";
/// 有推理强度档位的模型。
const REASONING_MODEL: &str = "m2";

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

/// 模拟的模型网关：按顺序回复，用完了只回「ok」；记下收到的请求。设了 `gate` 时下一个请求等它放行再回复。
#[derive(Clone, Default)]
struct Gateway {
    replies: Arc<Mutex<VecDeque<String>>>,
    requests: Arc<Mutex<Vec<Value>>>,
    gate: Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>,
}

fn sse(chunks: &[Value]) -> String {
    let mut body: String = chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect();
    body.push_str("data: [DONE]\n\n");
    body
}

fn text_reply(text: &str) -> String {
    sse(&[
        json!({ "choices": [{ "delta": { "content": text } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ])
}

fn tool_call(id: &str, name: &str, arguments: Value) -> String {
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
    let gate = gateway.gate.lock().unwrap().take();
    if let Some(gate) = gate {
        gate.notified().await;
    }
    let reply = gateway.replies.lock().unwrap().pop_front();
    reply.unwrap_or_else(|| text_reply("ok"))
}

fn model(id: &str) -> ModelSpec {
    ModelSpec {
        id: id.into(),
        name: id.to_uppercase(),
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
    }
}

struct Harness {
    _home: tempfile::TempDir,
    app: App,
    engine: Arc<Engine>,
    remote: Arc<Remote>,
    gateway: Gateway,
}

async fn harness() -> Harness {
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
                models: vec![model(MODEL), {
                    let mut reasoning = model(REASONING_MODEL);
                    reasoning.reasoning_efforts = vec!["low".into(), "high".into()];
                    reasoning.compat.as_mut().unwrap().supports_reasoning_effort = true;
                    reasoning
                }],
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
    // Goal 同真实宿主一起组合：用户可以在运行会话里开 Goal。
    app.register(ftai_agent::goal::plugin()).unwrap();
    app.register(ftai_plugin_workspace::plugin()).unwrap();
    app.register(ftai_plugin_schedule::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        ("goal", Value::Null),
        ("workspace", json!({ "home": root })),
        ("schedule", json!({ "home": root })),
    ])
    .unwrap();
    for name in ["agent", "goal", "workspace", "schedule"] {
        assert_eq!(
            app.settled(name).await.unwrap(),
            PluginStatus::Active,
            "{name}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    Harness {
        _home: home,
        app,
        engine,
        remote,
        gateway,
    }
}

/// 宿主协议上的一条连接。
struct Connection {
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
    next: u64,
}

impl Connection {
    fn open(remote: &Arc<Remote>) -> Connection {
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
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve_connection(remote.clone(), Lines(incoming), outgoing));
        Connection {
            to_host,
            from_host,
            next: 0,
        }
    }

    fn send(&mut self, method: &str, params: Value) -> u64 {
        self.next += 1;
        self.to_host
            .send(json!({ "id": self.next, "method": method, "params": params }).to_string())
            .unwrap();
        self.next
    }

    async fn frame(&mut self) -> Value {
        let line = tokio::time::timeout(Duration::from_secs(10), self.from_host.recv())
            .await
            .expect("host replied in time")
            .expect("connection open");
        serde_json::from_str(&line).unwrap()
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.send(method, params);
        let frame = self.frame().await;
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

impl Harness {
    fn connect(&self) -> Connection {
        Connection::open(&self.remote)
    }

    fn events(&self, session_id: &str) -> Vec<Value> {
        self.engine
            .session(session_id)
            .unwrap()
            .unwrap()
            .events_json()
    }

    /// 发一条消息并跑到这一轮结束，返回这一轮的事件。
    async fn turn(&self, session_id: &str, text: &str) -> Vec<Value> {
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
                setup: Some(Setup {
                    cwd: None,
                    permission_preset: "workspace-write".into(),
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
}

async fn until_idle(follow: &mut mpsc::UnboundedReceiver<FollowItem>) -> Vec<Value> {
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

/// 等到会话里出现已安排任务投递的那条用户消息。
async fn scheduled_message(h: &Harness, session_id: &str) -> Value {
    for _ in 0..100 {
        if let Some(message) = h.events(session_id).into_iter().find(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "schedule"
        }) {
            return message;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no scheduled message arrived");
}

#[tokio::test]
async fn a_due_reminder_lands_in_the_real_session_as_a_scheduled_user_message() {
    let h = harness().await;
    h.turn("main", "hello").await;
    let rows = h.engine.catalog();
    let sorted_at = rows.iter().find(|row| row.id == "main").unwrap().updated_at;
    let mut connection = h.connect();
    let created = connection
        .call(
            "ftaiSchedule.create",
            json!({ "sessionId": "main", "title": "Stretch", "prompt": "Stand up and stretch", "after_seconds": 1 }),
        )
        .await
        .unwrap();
    let id = created["record"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["record"]["kind"], "after");

    let message = scheduled_message(&h, "main").await;
    let text = message["data"]["content"][0]["text"].as_str().unwrap();
    assert!(text.starts_with("[SCHEDULE REMINDER]\nThis is a scheduled message from the user. Do what the reminder prompt asks and reply as you would to a normal request; do not mention the schedule id or the fields above.\n"));
    assert!(text.contains(&format!("schedule_id_json: \"{id}\"")));
    assert!(text.ends_with("reminder_prompt_json: \"Stand up and stretch\""));
    assert_eq!(message["data"]["source"], json!({ "kind": "schedule" }));

    // 投递不算提问：会话目录的排序时间不变
    let rows = h.engine.catalog();
    assert_eq!(
        rows.iter().find(|row| row.id == "main").unwrap().updated_at,
        sorted_at
    );

    // 结束的任务连同这次投递的回执留在目录里
    tokio::time::sleep(Duration::from_millis(100)).await;
    let catalog = connection
        .call("ftaiSchedule.catalog", Value::Null)
        .await
        .unwrap();
    assert_eq!(catalog[0]["id"], id.as_str());
    assert_eq!(catalog[0]["status"], "inactive");
    assert_eq!(
        catalog[0]["lastDelivery"]["messageId"],
        message["data"]["id"]
    );
    let history = connection
        .call(
            "ftaiSchedule.history",
            json!({ "sessionId": "main", "id": id, "limit": 10 }),
        )
        .await
        .unwrap();
    assert_eq!(history["records"][0]["prompt"], "Stand up and stretch");
}

#[tokio::test]
async fn the_protocol_methods_take_0_12_requests_and_the_change_stream_reports_every_write() {
    let h = harness().await;
    h.engine.create("main", None).await.unwrap();
    let mut connection = h.connect();
    let stream = connection.send("ftaiSchedule.changes", Value::Null);
    let first = connection.frame().await;
    assert_eq!(first["id"], stream);

    let mut calls = h.connect();
    let created = calls
        .call(
            "ftaiSchedule.create",
            json!({ "sessionId": "main", "title": "Standup", "prompt": "Daily standup", "daily": { "time": "09:30:00", "time_zone": "Asia/Shanghai" } }),
        )
        .await
        .unwrap();
    let record = created["record"].clone();
    let id = record["id"].as_str().unwrap().to_owned();
    assert_eq!(connection.frame().await["id"], stream);

    let listed = calls
        .call("ftaiSchedule.list", json!({ "sessionId": "main" }))
        .await
        .unwrap();
    assert_eq!(listed, json!([record]));
    let paused = calls
        .call(
            "ftaiSchedule.pause",
            json!({ "sessionId": "main", "id": id }),
        )
        .await
        .unwrap();
    assert_eq!(paused["status"], "paused");
    assert_eq!(connection.frame().await["id"], stream);
    assert_eq!(
        calls
            .call("ftaiSchedule.list", json!({ "sessionId": "main" }))
            .await
            .unwrap(),
        json!([])
    );
    let resumed = calls
        .call(
            "ftaiSchedule.resume",
            json!({ "sessionId": "main", "id": id }),
        )
        .await
        .unwrap();
    assert_eq!(resumed["status"], "active");
    let updated = calls
        .call(
            "ftaiSchedule.update",
            json!({ "sessionId": "main", "id": id, "expected": resumed["record"], "title": "Team standup" }),
        )
        .await
        .unwrap();
    assert_eq!(updated["updated"], true);
    assert_eq!(updated["record"]["title"], "Team standup");
    let moved = calls
        .call(
            "ftaiSchedule.transfer",
            json!({ "fromSessionId": "main", "toSessionId": "next" }),
        )
        .await
        .unwrap();
    assert_eq!(moved, json!({ "moved": 1 }));
    let deleted = calls
        .call(
            "ftaiSchedule.delete",
            json!({ "sessionId": "next", "id": id }),
        )
        .await
        .unwrap();
    assert_eq!(deleted, json!({ "id": id, "deleted": true }));

    let bad = calls
        .call(
            "ftaiSchedule.history",
            json!({ "sessionId": "main", "id": id, "limit": 0 }),
        )
        .await
        .unwrap_err();
    assert_eq!(bad["code"], "ftai-schedule/invalid_rule");
    // 请求的形状不对（没给条数）在解码时就拒绝，不当作默认值
    let missing = calls
        .call(
            "ftaiSchedule.history",
            json!({ "sessionId": "main", "id": id }),
        )
        .await
        .unwrap_err();
    assert_eq!(missing["code"], "invalid_params");
    let invalid = calls
        .call(
            "ftaiSchedule.create",
            json!({ "sessionId": "main", "title": "x", "prompt": "y", "every_seconds": 5 }),
        )
        .await
        .unwrap();
    assert_eq!(
        invalid,
        json!({ "code": "frequency_too_high", "message": "every_seconds must be at least 60." })
    );
}

#[tokio::test]
async fn unfinished_tasks_hold_off_a_plain_archive_and_an_archive_that_stops_work_deletes_them() {
    let h = harness().await;
    h.turn("main", "hello").await;
    let schedule = h.app.context().get(ftai_plugin_schedule::SCHEDULE).unwrap();
    let record = schedule
        .create(
            "main",
            &json!({ "title": "Hourly", "prompt": "Check in", "every_seconds": 3600 }),
        )
        .await
        .unwrap();
    let registry = h.app.context().get(WORKSPACE_REGISTRY).unwrap();
    let refused = registry.archive_session("main", false).await.unwrap_err();
    assert_eq!(refused.code, "workspace/session-active");
    let activity = &refused.details.as_ref().unwrap()["activity"];
    assert_eq!(
        activity,
        &json!([{ "kind": "schedule", "items": [{ "id": record.id, "label": "Hourly" }] }])
    );
    registry.archive_session("main", true).await.unwrap();
    assert!(schedule.catalog().unwrap().is_empty());
}

#[tokio::test]
async fn the_model_creates_a_reminder_in_its_own_session_through_a_real_turn() {
    let h = harness().await;
    h.gateway.replies.lock().unwrap().push_back(tool_call(
        "c1",
        "schedule_create",
        json!({ "title": "Drink water", "prompt": "Drink a glass of water", "every_seconds": 7200 }),
    ));
    let events = h
        .turn("main", "remind me to drink water every two hours")
        .await;
    let result = events
        .iter()
        .find(|event| event["type"] == "tool/result")
        .unwrap();
    assert_eq!(result["data"]["message"]["isError"], false);
    let view: Value = serde_json::from_str(
        result["data"]["message"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(view["kind"], "every");
    assert_eq!(view["everySeconds"], 7200);
    assert_eq!(view["state"], "scheduled");
    assert_eq!(view["deliveryMode"], "host");
    let schedule = h.app.context().get(ftai_plugin_schedule::SCHEDULE).unwrap();
    assert_eq!(schedule.list("main").unwrap()[0].id, view["id"]);
}

/// 已安排任务的「新对话」：会话只配置、不发送（同 Vue 与 React 建任务前的 selectModel → setPermissionPreset），立即运行
/// 与到点投递的第一轮都用配置的模型、推理强度与权限，提醒各进一次请求。
#[tokio::test]
async fn a_new_chat_set_up_without_sending_runs_now_and_when_due_with_its_settings() {
    let h = harness().await;
    let mut connection = h.connect();
    for (method, params) in [
        ("session.create", json!({ "sessionId": "nightly" })),
        (
            "session.rename",
            json!({ "sessionId": "nightly", "title": "Nightly report" }),
        ),
        (
            "session.selectModel",
            json!({ "sessionId": "nightly", "provider": PROVIDER, "model": REASONING_MODEL, "reasoningEffort": "high" }),
        ),
        (
            "session.setPermissionPreset",
            json!({ "sessionId": "nightly", "preset": "guardian" }),
        ),
    ] {
        connection.call(method, params).await.unwrap();
    }
    let row = h
        .engine
        .catalog()
        .into_iter()
        .find(|row| row.id == "nightly")
        .unwrap();
    assert_eq!(row.permission_mode, Some("autoReview"));
    assert!(h.gateway.requests.lock().unwrap().is_empty());
    let session = h.engine.session("nightly").unwrap().unwrap();

    // 立即运行
    let created = connection
        .call(
            "ftaiSchedule.create",
            json!({ "sessionId": "nightly", "title": "Nightly report", "prompt": "Summarize the day", "every_seconds": 86400 }),
        )
        .await
        .unwrap();
    let id = created["record"]["id"].as_str().unwrap().to_owned();
    let mut follow = session.follow(session.last_seq());
    connection
        .call(
            "ftaiSchedule.trigger",
            json!({ "sessionId": "nightly", "id": id }),
        )
        .await
        .unwrap();
    let now = until_idle(&mut follow).await;

    // 到点投递
    connection
        .call(
            "ftaiSchedule.create",
            json!({ "sessionId": "nightly", "title": "Once", "prompt": "Check the inbox", "after_seconds": 1 }),
        )
        .await
        .unwrap();
    let mut follow = session.follow(session.last_seq());
    let due = until_idle(&mut follow).await;

    // 第一轮的请求头记下配置的模型与推理强度；第二轮没变，不再记
    let header = |events: &[Value]| {
        events
            .iter()
            .find(|event| event["type"] == "request/header")
            .map(|event| event["data"]["header"]["config"].clone())
    };
    assert_eq!(
        header(&now),
        Some(json!({ "provider": PROVIDER, "model": REASONING_MODEL, "reasoningEffort": "high" }))
    );
    assert_eq!(header(&due), None);
    for (events, prompt) in [(&now, "Summarize the day"), (&due, "Check the inbox")] {
        let user = events
            .iter()
            .find(|event| event["type"] == "user/message")
            .unwrap();
        assert_eq!(user["data"]["source"], json!({ "kind": "schedule" }));
        assert!(
            user["data"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains(prompt)
        );
        let end = events
            .iter()
            .find(|event| event["type"] == "turn/end")
            .unwrap();
        assert_eq!(end["data"]["reason"], json!({ "kind": "completed" }));
    }
    let requests = h.gateway.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    for (request, prompt) in requests
        .iter()
        .zip(["Summarize the day", "Check the inbox"])
    {
        assert_eq!(request["model"], REASONING_MODEL);
        assert_eq!(request["reasoning_effort"], "high");
        assert_eq!(request.to_string().matches(prompt).count(), 1, "{request}");
    }
    // 第二次请求带着上一轮的提醒，但每条提醒只出现一次
    assert_eq!(
        requests[1].to_string().matches("Summarize the day").count(),
        1
    );
    let row = h
        .engine
        .catalog()
        .into_iter()
        .find(|row| row.id == "nightly")
        .unwrap();
    assert_eq!(
        row.model,
        Some(
            json!({ "providerName": PROVIDER, "model": REASONING_MODEL, "reasoningEffort": "high" })
        )
    );
    assert_eq!(row.permission_mode, Some("autoReview"));
}

#[tokio::test]
async fn a_run_inherits_settings_without_history_and_archives_only_normal_completion() {
    let h = harness().await;
    h.turn("main", "Do not inherit this user message").await;
    let main = h.engine.session("main").unwrap().unwrap();
    h.engine
        .select_model(&main, PROVIDER, REASONING_MODEL, Some("high"))
        .unwrap();
    h.engine.set_permission_preset(&main, "guardian").unwrap();
    h.engine
        .append_plugin_record("main", "plugin:ftai/web-search", json!({"enabled": true}))
        .unwrap();
    let mut connection = h.connect();
    let task = connection
        .call(
            "ftaiSchedule.create",
            json!({
                "sessionId": "main", "title": "Nightly report", "prompt": "Summarize today",
                "every_seconds": 86400, "new_chat_per_run": true, "archive_successful_runs": true
            }),
        )
        .await
        .unwrap();
    let id = task["record"]["id"].as_str().unwrap();
    let registry = h.app.context().get(WORKSPACE_REGISTRY).unwrap();
    let schedule = h.app.context().get(ftai_plugin_schedule::SCHEDULE).unwrap();
    let mut ids = Vec::new();
    // 先跑截断的一轮，再跑正常的一轮：等到后者已归档后再看前者，「没有归档」才不是归档还没来得及发生。
    for completed in [false, true] {
        if !completed {
            h.gateway.replies.lock().unwrap().push_back(sse(&[
                json!({"choices": [{"delta": {"content": "partial"}, "finish_reason": "length"}]}),
            ]));
        }
        connection
            .call(
                "ftaiSchedule.trigger",
                json!({"sessionId": "main", "id": id}),
            )
            .await
            .unwrap();
        let receipt = schedule
            .catalog()
            .unwrap()
            .pop()
            .unwrap()
            .last_delivery
            .unwrap();
        let run_id = receipt.session_id.unwrap();
        let session = h.engine.session(&run_id).unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(5), session.when_idle())
            .await
            .unwrap();
        session.notices_delivered().await;
        let events = session.events_json();
        let reason = events
            .iter()
            .find(|event| event["type"] == "turn/end")
            .unwrap()["data"]["reason"]["kind"]
            .clone();
        assert_eq!(reason, if completed { "completed" } else { "max-tokens" });
        if completed {
            tokio::time::timeout(Duration::from_secs(5), async {
                while !ftai_ext::SessionWorkspaces::is_archived(&*registry, &run_id) {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        } else {
            assert!(!ftai_ext::SessionWorkspaces::is_archived(
                &*registry, &run_id
            ));
        }
        let row = h
            .engine
            .catalog()
            .into_iter()
            .find(|row| row.id == run_id)
            .unwrap();
        assert_eq!(row.title.as_deref(), Some("Nightly report"));
        assert_eq!(row.permission_mode, Some("autoReview"));
        assert!(row.web_search_enabled);
        assert_eq!(row.model.unwrap()["reasoningEffort"], "high");
        assert!(
            !json!(events)
                .to_string()
                .contains("Do not inherit this user message")
        );
        ids.push(run_id);
    }
    assert_ne!(ids[0], ids[1]);
    assert!(!ftai_ext::SessionWorkspaces::is_archived(
        &*registry, &ids[0]
    ));
}

/// 用户在运行会话里怎样接着用：按某种方式发消息，或开一个 Goal（开好就暂停，让会话停在空闲）。
enum FollowUp {
    Message(Mode),
    Goal,
}

/// 定时那一轮还在跑时，用户在运行会话里 `follow_up`；跑到空闲，断言运行会话一直没有归档，返回各轮的结束原因。
async fn follow_up_during_a_run(follow_up: FollowUp) -> Vec<Value> {
    let h = harness().await;
    h.turn("main", "hello").await;
    let mut connection = h.connect();
    let task = connection
        .call(
            "ftaiSchedule.create",
            json!({
                "sessionId": "main", "title": "Nightly report", "prompt": "Summarize today",
                "every_seconds": 86400, "new_chat_per_run": true, "archive_successful_runs": true
            }),
        )
        .await
        .unwrap();
    let id = task["record"]["id"].as_str().unwrap();
    // 定时那一轮的模型请求先压住，让追问在这一轮还在跑时进来。
    let gate = Arc::new(tokio::sync::Notify::new());
    *h.gateway.gate.lock().unwrap() = Some(gate.clone());
    let sent = h.gateway.requests.lock().unwrap().len();
    connection
        .call(
            "ftaiSchedule.trigger",
            json!({"sessionId": "main", "id": id}),
        )
        .await
        .unwrap();
    let schedule = h.app.context().get(ftai_plugin_schedule::SCHEDULE).unwrap();
    let run_id = schedule
        .catalog()
        .unwrap()
        .pop()
        .unwrap()
        .last_delivery
        .unwrap()
        .session_id
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while h.gateway.requests.lock().unwrap().len() == sent {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    // 压住的必须是定时那一轮的请求，否则这个用例测不到追问与它并发的情况。
    let held = h.gateway.requests.lock().unwrap()[sent].to_string();
    assert!(held.contains("Summarize today"), "{held}");
    match follow_up {
        FollowUp::Message(mode) => {
            turn::prompt(
                &h.engine,
                Prompt {
                    session_id: run_id.clone(),
                    request_id: "follow-up".into(),
                    texts: vec!["One more thing".into()],
                    attachments: Vec::new(),
                    setup: None,
                    mode,
                    client_time_zone: None,
                },
            )
            .await
            .unwrap();
            gate.notify_one();
        }
        FollowUp::Goal => {
            // 界面的 `goals.create` 同样经这项服务写 `goal/change`；先暂停再放行，Goal 不起新的一轮，定时那一轮结束后即空闲。
            let goals = h.app.context().get(ftai_agent::goal::GOALS).unwrap();
            let session = h.engine.session(&run_id).unwrap().unwrap();
            let view = goals
                .create(&session, "Keep refining the report", None)
                .unwrap();
            goals
                .pause(
                    &session,
                    &ftai_agent::goal::GoalRef {
                        id: view.goal.id.clone(),
                        revision: view.goal.revision,
                    },
                )
                .unwrap();
            gate.notify_one();
        }
    }
    let session = h.engine.session(&run_id).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(5), session.when_idle())
        .await
        .unwrap();
    // 没有修复时归档在空闲后几毫秒内发生；留出足够长的时间再断言它没有发生。
    let registry = h.app.context().get(WORKSPACE_REGISTRY).unwrap();
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert!(!ftai_ext::SessionWorkspaces::is_archived(
            &*registry, &run_id
        ));
    }
    session
        .events_json()
        .into_iter()
        .filter(|event| event["type"] == "turn/end")
        .map(|event| event["data"]["reason"]["kind"].clone())
        .collect()
}

#[tokio::test]
async fn a_run_with_a_queued_follow_up_is_not_archived() {
    // 排队的追问另起一轮。
    assert_eq!(
        follow_up_during_a_run(FollowUp::Message(Mode::Queue)).await,
        ["completed", "completed"]
    );
}

#[tokio::test]
async fn a_run_with_a_steered_follow_up_is_not_archived() {
    // 插话并进定时那一轮，不另起一轮。
    assert_eq!(
        follow_up_during_a_run(FollowUp::Message(Mode::Steer)).await,
        ["completed"]
    );
}

#[tokio::test]
async fn a_run_with_a_goal_started_in_it_is_not_archived() {
    // 暂停的 Goal 不起新的一轮，只有定时那一轮。
    assert_eq!(follow_up_during_a_run(FollowUp::Goal).await, ["completed"]);
}

#[tokio::test]
async fn a_run_of_a_project_chat_joins_the_project_and_keeps_its_data_sources() {
    let h = harness().await;
    let folder = h._home.path().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let mut connection = h.connect();
    let created = connection
        .call("workspace.create", json!({ "path": folder }))
        .await
        .unwrap();
    let workspace_id = created["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_owned();
    connection
        .call(
            "session.create",
            json!({ "sessionId": "main", "projectId": workspace_id }),
        )
        .await
        .unwrap();
    let selections = json!([{ "sourceId": "news", "categoryIds": [] }]);
    h.engine
        .append_plugin_record(
            "main",
            "plugin:ftai/data-sources",
            json!({ "selections": selections }),
        )
        .unwrap();
    let task = connection
        .call(
            "ftaiSchedule.create",
            json!({
                "sessionId": "main", "title": "Project run", "prompt": "Check the repo",
                "every_seconds": 86400, "new_chat_per_run": true
            }),
        )
        .await
        .unwrap();
    connection
        .call(
            "ftaiSchedule.trigger",
            json!({"sessionId": "main", "id": task["record"]["id"]}),
        )
        .await
        .unwrap();
    let schedule = h.app.context().get(ftai_plugin_schedule::SCHEDULE).unwrap();
    let run_id = schedule.catalog().unwrap()[0]
        .last_delivery
        .clone()
        .unwrap()
        .session_id
        .unwrap();
    let registry = h.app.context().get(WORKSPACE_REGISTRY).unwrap();
    assert_eq!(
        ftai_ext::SessionWorkspaces::workspace_of(&*registry, &run_id),
        Some(workspace_id)
    );
    let rows = h.engine.catalog();
    let row = |id: &str| rows.iter().find(|row| row.id == id).unwrap();
    assert_eq!(row(&run_id).cwd, row("main").cwd);
    assert_eq!(
        row(&run_id).data_source_selections,
        row("main").data_source_selections
    );
    assert!(!row("main").data_source_selections.is_empty());
}

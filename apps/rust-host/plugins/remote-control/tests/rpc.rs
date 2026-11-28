//! 手机端的 JSON-RPC 与集线器，照 0.12 的 rpc.test.ts 与 translate.test.ts 里两边同时问的用例：只认 9 个方法、参数校验、
//! 先 thread/start 或 thread/resume 才能 turn/start、桌面端发给手机的请求的往返与撤回、断开时收尾，以及手机的模型选择。
//! 宿主一侧的操作用替身，帧经真的虚拟客户端层收发。

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_agent::interactions::{Answer, InteractionItem, Outcome, Question};
use ftai_agent::models::{CatalogModel, CatalogProvider, ModelCatalog, ModelSelection};
use ftai_plugin_remote_control::desktop::{
    model_selection_for, model_selection_for_with_alias, remote_models, usable_default,
};
use ftai_plugin_remote_control::envelope::{ServerBody, ServerEnvelope, parse_client_envelope};
use ftai_plugin_remote_control::hub::Hub;
use ftai_plugin_remote_control::rpc::{
    Desktop, DesktopIndex, ModelChoice, PermissionMode, RPC_INVALID_PARAMS, RPC_INVALID_REQUEST,
    RPC_METHOD_NOT_FOUND, RemoteModels, RpcError, ThreadInfo, TurnInput, WatchSeed,
};
use ftai_plugin_remote_control::translate::{StreamAttempt, Turn};
use futures::future::BoxFuture;
use serde_json::{Value, json};

#[derive(Default)]
struct Fake {
    calls: Mutex<Vec<String>>,
    responded: Mutex<Vec<(String, Outcome)>>,
    answered: Mutex<Vec<(String, Option<Vec<Answer>>)>>,
    seeds: Mutex<HashMap<String, WatchSeed>>,
    pending: Mutex<HashMap<String, Vec<InteractionItem>>>,
    watched_changes: AtomicUsize,
}

impl Fake {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn info(session_id: &str) -> ThreadInfo {
        ThreadInfo {
            session_id: session_id.into(),
            model: "m".into(),
            model_provider: "ftai".into(),
            cwd: "/p".into(),
        }
    }
}

impl Desktop for Fake {
    fn app_version(&self) -> &str {
        "1.2.3"
    }

    async fn start_thread(
        &self,
        choice: ModelChoice,
        cwd: Option<String>,
    ) -> Result<ThreadInfo, RpcError> {
        self.calls.lock().unwrap().push(format!(
            "start {cwd:?} {:?} {:?}",
            choice.model_provider, choice.model
        ));
        Ok(Fake::info("new"))
    }

    async fn resume_thread(
        &self,
        session_id: String,
        _choice: ModelChoice,
    ) -> Result<ThreadInfo, RpcError> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("resume {session_id}"));
        Ok(Fake::info(&session_id))
    }

    async fn read_turns(&self, _session_id: String) -> Result<Vec<Turn>, RpcError> {
        Ok(vec![Turn {
            id: "old:1".into(),
            status: "completed",
            error: Value::Null,
            items: Vec::new(),
        }])
    }

    async fn start_turn(&self, session_id: String, input: TurnInput) -> Result<(), RpcError> {
        let images: Vec<String> = input
            .images
            .iter()
            .map(|image| format!(" [{} {}]", image.media_type, image.data))
            .collect();
        let files: Vec<String> = input
            .files
            .iter()
            .map(|file| format!(" <{} {}>", file.name, file.data))
            .collect();
        self.calls.lock().unwrap().push(format!(
            "turn {session_id} {}{}{}",
            input.text,
            images.concat(),
            files.concat()
        ));
        Ok(())
    }

    fn interrupt_turn(&self, session_id: &str) {
        self.calls
            .lock()
            .unwrap()
            .push(format!("interrupt {session_id}"));
    }

    async fn models(&self) -> Result<RemoteModels, RpcError> {
        Ok(remote_models(&catalog()))
    }

    async fn desktop_index(&self) -> Result<DesktopIndex, RpcError> {
        Ok(DesktopIndex {
            projects: Vec::new(),
            sessions: Vec::new(),
            permission_mode: Some(PermissionMode::Request),
            available: true,
        })
    }

    fn update_permission_mode(&self, mode: PermissionMode) {
        self.calls.lock().unwrap().push(format!("mode {mode:?}"));
    }

    async fn delete_session(&self, session_id: String) -> Result<(), RpcError> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("delete {session_id}"));
        Ok(())
    }

    fn watch_seed(&self, session_id: &str) -> Option<WatchSeed> {
        Some(
            self.seeds
                .lock()
                .unwrap()
                .get(session_id)
                .cloned()
                .unwrap_or(WatchSeed {
                    cwd: "/p".into(),
                    events: Vec::new(),
                    through: -1,
                    streaming: Vec::new(),
                }),
        )
    }

    fn pending_interactions(&self, session_id: &str) -> Vec<InteractionItem> {
        self.pending
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .unwrap_or_default()
    }

    fn respond(&self, id: &str, outcome: Outcome) -> bool {
        self.responded.lock().unwrap().push((id.into(), outcome));
        true
    }

    fn answer(&self, id: &str, answers: Option<Vec<Answer>>) -> bool {
        self.answered.lock().unwrap().push((id.into(), answers));
        true
    }

    fn watched_changed(&self) {
        self.watched_changes.fetch_add(1, Ordering::SeqCst);
    }

    fn spawn(&self, task: BoxFuture<'static, ()>) {
        tokio::spawn(task);
    }
}

struct Harness {
    fake: Arc<Fake>,
    hub: Arc<Hub<Fake>>,
    frames: Arc<Mutex<Vec<ServerEnvelope>>>,
    seqs: HashMap<String, u64>,
}

impl Harness {
    fn new() -> Harness {
        let fake = Arc::new(Fake::default());
        let frames = Arc::new(Mutex::new(Vec::new()));
        let sink = frames.clone();
        let hub = Hub::new(fake.clone(), None, move |envelope| {
            sink.lock().unwrap().push(envelope.clone())
        });
        Harness {
            fake,
            hub,
            frames,
            seqs: HashMap::new(),
        }
    }

    /// 一台手机发来一条消息。
    fn send(&mut self, phone: &str, message: Value) {
        let seq = self.seqs.entry(phone.to_owned()).or_default();
        *seq += 1;
        let frame = json!({ "type": "client_message", "client_id": phone, "stream_id": "s", "seq_id": *seq, "message": message });
        self.hub
            .envelope(parse_client_envelope(&frame.to_string()).unwrap());
    }

    /// 发给这台手机的消息。
    fn messages(&self, phone: &str) -> Vec<Value> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter(|envelope| envelope.client_id == phone)
            .filter_map(|envelope| match &envelope.body {
                ServerBody::ServerMessage { message } => Some(Value::Object(message.clone())),
                _ => None,
            })
            .collect()
    }

    /// 发一个请求，等到回复。
    async fn request(&mut self, phone: &str, id: u64, method: &str, params: Value) -> Value {
        self.send(
            phone,
            json!({ "id": id, "method": method, "params": params }),
        );
        for _ in 0..200 {
            let reply = self.messages(phone).into_iter().find(|message| {
                message["id"] == id
                    && (message.get("result").is_some() || message.get("error").is_some())
            });
            if let Some(reply) = reply {
                return reply;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no reply to {method}");
    }

    async fn connect(&mut self, phone: &str) {
        self.request(phone, 0, "initialize", json!({})).await;
    }
}

fn error_code(reply: &Value) -> i64 {
    reply["error"]["code"].as_i64().unwrap()
}

#[tokio::test]
async fn initialize_and_thread_start_answer_the_thread_and_the_new_chat_is_watched_by_this_connection()
 {
    let mut h = Harness::new();
    assert_eq!(
        h.request(
            "phone",
            1,
            "initialize",
            json!({ "clientInfo": { "name": "ftai-mini" } })
        )
        .await,
        json!({ "id": 1, "result": { "userAgent": "FtAi Desktop/1.2.3" } })
    );
    h.send("phone", json!({ "method": "initialized", "params": {} }));
    let started = h
        .request(
            "phone",
            2,
            "thread/start",
            json!({ "cwd": "/p", "model": "deepseek/deepseek-v4-pro", "modelProvider": "FTAI", "config": { "ignored": true }, "ftaiUserToken": "secret" }),
        )
        .await;
    assert_eq!(
        started,
        json!({ "id": 2, "result": { "thread": { "id": "new", "cwd": "/p", "turns": [] }, "model": "m", "modelProvider": "ftai", "cwd": "/p" } })
    );
    // 手机传来的 provider 配置与令牌不交给宿主
    assert_eq!(
        h.fake.calls(),
        [r#"start Some("/p") Some("FTAI") Some("deepseek/deepseek-v4-pro")"#]
    );
    assert_eq!(h.hub.watched_session_ids(), ["new"]);
}

#[tokio::test]
async fn only_the_nine_methods_answer_and_turn_start_needs_the_thread_loaded_on_this_connection() {
    let mut h = Harness::new();
    h.connect("phone").await;
    let exec = h
        .request(
            "phone",
            1,
            "command/exec",
            json!({ "command": ["rm", "-rf", "/"] }),
        )
        .await;
    assert_eq!(error_code(&exec), RPC_METHOD_NOT_FOUND);
    assert_eq!(
        exec["error"]["message"],
        "command/exec is not available to remote clients"
    );
    let read = h
        .request("phone", 2, "fs/readFile", json!({ "path": "/etc/passwd" }))
        .await;
    assert_eq!(error_code(&read), RPC_METHOD_NOT_FOUND);
    let early = h
        .request(
            "phone",
            3,
            "turn/start",
            json!({ "threadId": "old", "input": [{ "type": "text", "text": "hi" }] }),
        )
        .await;
    assert_eq!(error_code(&early), RPC_INVALID_REQUEST);
    let missing = h.request("phone", 4, "thread/resume", json!({})).await;
    assert_eq!(error_code(&missing), RPC_INVALID_PARAMS);
    assert_eq!(missing["error"]["message"], "threadId is required");
    h.request("phone", 5, "thread/resume", json!({ "threadId": "old" }))
        .await;
    let blank = h
        .request(
            "phone",
            6,
            "turn/start",
            json!({ "threadId": "old", "input": [{ "type": "text", "text": "  " }] }),
        )
        .await;
    assert_eq!(error_code(&blank), RPC_INVALID_PARAMS);
    assert_eq!(
        h.request(
            "phone",
            7,
            "turn/start",
            json!({ "threadId": "old", "input": [{ "type": "text", "text": "继续" }] })
        )
        .await,
        json!({ "id": 7, "result": {} })
    );
    assert_eq!(h.fake.calls(), ["resume old", "turn old 继续"]);
}

#[tokio::test]
async fn turn_start_takes_data_url_images_after_the_text() {
    let mut h = Harness::new();
    h.connect("phone").await;
    h.request("phone", 1, "thread/resume", json!({ "threadId": "old" }))
        .await;
    let turn = |input: Value| json!({ "threadId": "old", "input": input });
    // 文字与图片：图片拆出格式与 base64，格式转成小写
    let params = turn(json!([
        { "type": "text", "text": "看图" },
        { "type": "image", "url": "data:Image/PNG;base64,iVBORw==" },
    ]));
    assert_eq!(
        h.request("phone", 2, "turn/start", params).await,
        json!({ "id": 2, "result": {} })
    );
    // 只发图片：空白文字当作没有文字
    let params = turn(json!([
        { "type": "text", "text": "  " },
        { "type": "image", "url": "data:image/jpeg;base64,/9j/" },
    ]));
    assert_eq!(
        h.request("phone", 3, "turn/start", params).await,
        json!({ "id": 3, "result": {} })
    );
    // 网络图片与不是图片的 data URL 都按参数错误拒绝，不交给宿主
    for (id, url) in [
        (4, json!("https://example.com/a.png")),
        (5, json!("data:text/plain;base64,aGk=")),
        (6, json!("data:image/png;base64,")),
        (7, Value::Null),
    ] {
        let params = turn(json!([{ "type": "image", "url": url }]));
        let error = h.request("phone", id, "turn/start", params).await;
        assert_eq!(error_code(&error), RPC_INVALID_PARAMS);
        assert_eq!(
            error["error"]["message"],
            "image url must be a base64 data URL"
        );
    }
    assert_eq!(
        h.fake.calls(),
        [
            "resume old",
            "turn old 看图 [image/png iVBORw==]",
            "turn old  [image/jpeg /9j/]",
        ]
    );
}

#[tokio::test]
async fn turn_start_takes_data_url_files_with_their_names() {
    let mut h = Harness::new();
    h.connect("phone").await;
    h.request("phone", 1, "thread/resume", json!({ "threadId": "old" }))
        .await;
    let turn = |input: Value| json!({ "threadId": "old", "input": input });
    // 文字与文件：格式不限，带文件名；只发文件也可以，没有文件名的叫「文件」
    let params = turn(json!([
        { "type": "text", "text": "看看这份" },
        { "type": "file", "name": "报告.pdf", "url": "data:application/pdf;base64,JVBERi0=" },
    ]));
    assert_eq!(
        h.request("phone", 2, "turn/start", params).await,
        json!({ "id": 2, "result": {} })
    );
    let params = turn(json!([{ "type": "file", "name": " ", "url": "data:;base64,aGk=" }]));
    assert_eq!(
        h.request("phone", 3, "turn/start", params).await,
        json!({ "id": 3, "result": {} })
    );
    // 没有数据、不是 data URL 的按参数错误拒绝
    for (id, url) in [
        (4, json!("https://example.com/a.pdf")),
        (5, json!("data:application/pdf;base64,")),
        (6, Value::Null),
    ] {
        let params = turn(json!([{ "type": "file", "name": "a.pdf", "url": url }]));
        let error = h.request("phone", id, "turn/start", params).await;
        assert_eq!(error_code(&error), RPC_INVALID_PARAMS);
        assert_eq!(
            error["error"]["message"],
            "file url must be a base64 data URL"
        );
    }
    assert_eq!(
        h.fake.calls(),
        [
            "resume old",
            "turn old 看看这份 <报告.pdf JVBERi0=>",
            "turn old  <文件 aGk=>",
        ]
    );
}

#[tokio::test]
async fn thread_read_interrupt_permission_mode_delete_and_the_desktop_index() {
    let mut h = Harness::new();
    h.connect("phone").await;
    h.connect("other").await;
    assert_eq!(
        h.request(
            "phone",
            1,
            "thread/read",
            json!({ "threadId": "old", "includeTurns": true })
        )
        .await,
        json!({ "id": 1, "result": { "thread": { "id": "old", "turns": [{ "id": "old:1", "status": "completed", "error": null, "items": [] }] } } })
    );
    assert_eq!(
        h.request(
            "phone",
            2,
            "turn/interrupt",
            json!({ "threadId": "old", "turnId": "old:1" })
        )
        .await,
        json!({ "id": 2, "result": {} })
    );
    let bad = h
        .request(
            "phone",
            3,
            "remoteControl/permissionMode/update",
            json!({ "permissionMode": "root" }),
        )
        .await;
    assert_eq!(error_code(&bad), RPC_INVALID_PARAMS);
    assert_eq!(
        h.request(
            "phone",
            4,
            "remoteControl/permissionMode/update",
            json!({ "permissionMode": "full" })
        )
        .await,
        json!({ "id": 4, "result": {} })
    );
    // 广播给所有手机端，含改的那台
    for phone in ["phone", "other"] {
        assert!(h.messages(phone).contains(
            &json!({ "method": "remoteControl/permissionMode/changed", "params": { "permissionMode": "full" } })
        ));
    }
    assert_eq!(
        h.request(
            "phone",
            5,
            "remoteControl/session/delete",
            json!({ "sessionId": "old" })
        )
        .await,
        json!({ "id": 5, "result": { "threadId": "old" } })
    );
    let index = h
        .request("phone", 6, "remoteControl/desktopIndex/read", Value::Null)
        .await;
    assert_eq!(index["result"]["permissionMode"], "request");
    assert_eq!(index["result"]["available"], true);
    let models = h
        .request("phone", 7, "remoteControl/models/list", Value::Null)
        .await;
    assert_eq!(models["result"]["providers"][1]["name"], "ftai");
    assert_eq!(
        models["result"]["default"],
        json!({ "provider": "managed-alt", "model": "managed-alt/deepseek/deepseek-v4.1-flash" })
    );
    assert_eq!(h.fake.calls(), ["interrupt old", "mode Full", "delete old"]);
}

/// 两台手机都看着会话 s，它正在第 1 轮。
async fn two_phones_watching(h: &mut Harness) {
    h.fake.seeds.lock().unwrap().insert(
        "s".into(),
        WatchSeed {
            cwd: "/p".into(),
            events: vec![json!({ "type": "turn/start", "seq": 10, "data": { "turn": 1 } })],
            through: 10,
            ..Default::default()
        },
    );
    for phone in ["a", "b"] {
        h.connect(phone).await;
        h.request(phone, 1, "thread/resume", json!({ "threadId": "s" }))
            .await;
    }
}

fn approval(id: &str, tool_name: &str, arguments: Value) -> InteractionItem {
    InteractionItem::Approval {
        id: id.into(),
        session_id: "s".into(),
        tool_name: tool_name.into(),
        call_id: Some("c1".into()),
        arguments: Some(arguments.to_string()),
        reason: Some("needs network".into()),
        display_reason: Some(json!({ "en": "needs network", "zh": "要联网" })),
        suggested_by: None,
    }
}

fn requests(h: &Harness, phone: &str) -> Vec<Value> {
    h.messages(phone)
        .into_iter()
        .filter(|message| message.get("method").is_some() && message.get("id").is_some())
        .collect()
}

fn withdrawals(h: &Harness, phone: &str) -> Vec<Value> {
    h.messages(phone)
        .into_iter()
        .filter(|message| message["method"] == "serverRequest/resolved")
        .map(|message| message["params"].clone())
        .collect()
}

#[tokio::test]
async fn an_approval_goes_to_every_watching_phone_and_the_first_answer_counts_and_withdraws_the_rest()
 {
    let mut h = Harness::new();
    two_phones_watching(&mut h).await;
    h.hub.interaction(&approval(
        "approval-1",
        "bash",
        json!({ "command": "curl x" }),
    ));
    for phone in ["a", "b"] {
        assert_eq!(
            requests(&h, phone),
            [
                json!({ "id": 1, "method": "item/commandExecution/requestApproval", "params": {
                "threadId": "s", "turnId": "s:1", "itemId": "c1", "reason": "要联网", "command": "curl x", "cwd": "/p",
            } })
            ]
        );
    }
    h.send("a", json!({ "id": 1, "result": { "decision": "accept" } }));
    assert_eq!(
        *h.fake.responded.lock().unwrap(),
        [("approval-1".to_owned(), Outcome::AllowedOnce)]
    );
    assert_eq!(
        withdrawals(&h, "b"),
        [json!({ "threadId": "s", "requestId": 1 })]
    );
    assert!(withdrawals(&h, "a").is_empty());
    // 晚到的答复不再交给核心
    h.send("b", json!({ "id": 1, "result": { "decision": "decline" } }));
    assert_eq!(h.fake.responded.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn when_the_desktop_answers_first_or_the_core_withdraws_the_phones_are_withdrawn() {
    let mut h = Harness::new();
    two_phones_watching(&mut h).await;
    // 界面先答：会话日志里记下了这次审批的结论
    h.hub.interaction(&approval(
        "approval-1",
        "write",
        json!({ "file_path": "/p/a", "content": "x" }),
    ));
    assert_eq!(
        requests(&h, "a")[0]["method"],
        "item/fileChange/requestApproval"
    );
    h.hub.session_event("s", &json!({ "type": "approval/asked", "seq": 11, "data": { "id": "ap-1", "toolName": "write", "callId": "c1" } }));
    h.hub.session_event("s", &json!({ "type": "approval/decided", "seq": 12, "data": { "id": "ap-1", "outcome": "allowed-once" } }));
    for phone in ["a", "b"] {
        assert_eq!(
            withdrawals(&h, phone),
            [json!({ "threadId": "s", "requestId": 1 })]
        );
    }
    // 核心撤回（轮次取消等）
    h.hub
        .interaction(&approval("approval-2", "bash", json!({ "command": "ls" })));
    h.hub.interaction(&InteractionItem::Resolved {
        id: "approval-2".into(),
    });
    for phone in ["a", "b"] {
        assert_eq!(withdrawals(&h, phone).len(), 2);
    }
    assert!(h.fake.responded.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_phone_that_errors_or_disconnects_drops_out_and_an_empty_answer_dismisses_the_question() {
    let mut h = Harness::new();
    two_phones_watching(&mut h).await;
    let question = InteractionItem::Question {
        id: "question-1".into(),
        session_id: "s".into(),
        call_id: "q1".into(),
        questions: vec![Question {
            id: "x".into(),
            question: "继续吗？".into(),
            detail: None,
            header: None,
            options: None,
            multi_select: None,
            intent: None,
        }],
        standalone: false,
    };
    h.hub.interaction(&question);
    assert_eq!(requests(&h, "a")[0]["method"], "item/tool/requestUserInput");
    h.send(
        "a",
        json!({ "id": 1, "error": { "code": -1, "message": "nope" } }),
    );
    assert!(h.fake.answered.lock().unwrap().is_empty());
    h.send("b", json!({ "id": 1, "result": { "answers": {} } }));
    assert_eq!(
        *h.fake.answered.lock().unwrap(),
        [("question-1".to_owned(), None)]
    );

    let before = h.fake.watched_changes.load(Ordering::SeqCst);
    h.hub
        .interaction(&approval("approval-3", "bash", json!({ "command": "ls" })));
    let closed = json!({ "type": "client_closed", "client_id": "a", "stream_id": "s" });
    h.hub
        .envelope(parse_client_envelope(&closed.to_string()).unwrap());
    assert!(h.fake.watched_changes.load(Ordering::SeqCst) > before);
    assert_eq!(h.hub.watched_session_ids(), ["s"]);
    // 断开的那台不再收到撤回
    h.hub.interaction(&InteractionItem::Resolved {
        id: "approval-3".into(),
    });
    assert_eq!(
        withdrawals(&h, "b"),
        [json!({ "threadId": "s", "requestId": 2 })]
    );
    assert!(withdrawals(&h, "a").is_empty());
}

#[tokio::test]
async fn approvals_outside_a_turn_or_in_unwatched_chats_stay_on_the_desktop_while_tool_approvals_reach_watching_phones()
 {
    let mut h = Harness::new();
    h.connect("c").await;
    h.request("c", 1, "thread/resume", json!({ "threadId": "idle" }))
        .await;
    let item = |session_id: &str, tool_name: &str| InteractionItem::Approval {
        id: format!("{session_id}-{tool_name}"),
        session_id: session_id.into(),
        tool_name: tool_name.into(),
        call_id: Some("c1".into()),
        arguments: Some("{}".into()),
        reason: None,
        display_reason: None,
        suggested_by: None,
    };
    h.hub.interaction(&item("idle", "bash"));
    h.hub.interaction(&item("elsewhere", "bash"));
    assert!(requests(&h, "c").is_empty());
    two_phones_watching(&mut h).await;
    h.hub.interaction(&item("s", "mcp__github__create_issue"));
    assert!(requests(&h, "c").is_empty());
    for phone in ["a", "b"] {
        let reqs = requests(&h, phone);
        assert_eq!(reqs.len(), 1, "{phone}");
        assert_eq!(reqs[0]["method"], "item/tool/requestApproval");
        assert_eq!(reqs[0]["params"]["kind"], "mcp");
        assert_eq!(reqs[0]["params"]["title"], "github · create_issue");
    }
}

fn catalog() -> ModelCatalog {
    let model = |id: &str| CatalogModel {
        id: id.into(),
        name: id.into(),
        reasoning_efforts: Vec::new(),
        default_reasoning_effort: None,
        profile: None,
        orchestrator: None,
    };
    ModelCatalog {
        default_orchestrator: None,
        route_default_selection: None,
        providers: vec![
            CatalogProvider {
                name: "managed-alt".into(),
                display_name: "Managed Alt".into(),
                models: vec![
                    model("managed-alt/deepseek/deepseek-v4.1-flash"),
                    model("managed-alt/openai/gpt-6-astra"),
                ],
            },
            CatalogProvider {
                name: "ftai".into(),
                display_name: "FtAi".into(),
                models: vec![model("deepseek/deepseek-v4-pro")],
            },
        ],
        default_selection: Some(selection(
            "managed-alt",
            "managed-alt/deepseek/deepseek-v4.1-flash",
        )),
    }
}

fn selection(provider: &str, model: &str) -> ModelSelection {
    ModelSelection {
        provider_name: provider.into(),
        model: model.into(),
        reasoning_effort: None,
    }
}

fn choice(provider: &str, model: Option<&str>) -> ModelChoice {
    ModelChoice {
        model_provider: Some(provider.into()),
        model: model.map(str::to_owned),
        reasoning_effort: None,
    }
}

#[test]
fn the_phone_reasoning_effort_applies_only_when_the_chosen_model_supports_it() {
    let mut catalog = catalog();
    let pro = &mut catalog.providers[1].models[0];
    pro.reasoning_efforts = vec!["low".into(), "medium".into(), "high".into()];
    pro.default_reasoning_effort = Some("medium".into());
    let with_effort = |provider: &str, model: &str, effort: &str| ModelChoice {
        reasoning_effort: Some(effort.into()),
        ..choice(provider, Some(model))
    };
    // 支持的强度带上
    assert_eq!(
        model_selection_for(
            &catalog,
            &with_effort("FTAI", "deepseek/deepseek-v4-pro", "high")
        ),
        Some(ModelSelection {
            reasoning_effort: Some("high".into()),
            ..selection("ftai", "deepseek/deepseek-v4-pro")
        })
    );
    // 不支持的强度、不支持选强度的模型、退回默认模型时：都不带，用模型自己的默认
    assert_eq!(
        model_selection_for(
            &catalog,
            &with_effort("FTAI", "deepseek/deepseek-v4-pro", "max")
        ),
        Some(selection("ftai", "deepseek/deepseek-v4-pro"))
    );
    assert_eq!(
        model_selection_for(
            &catalog,
            &with_effort("managed-alt", "managed-alt/openai/gpt-6-astra", "high")
        ),
        Some(selection("managed-alt", "managed-alt/openai/gpt-6-astra"))
    );
    assert_eq!(
        model_selection_for(&catalog, &with_effort("Mystery", "x", "high")),
        catalog.default_selection
    );
    // 模型列表把可选强度与默认强度给手机；不支持选择的模型不带这两项
    let models = serde_json::to_value(remote_models(&catalog)).unwrap();
    assert_eq!(
        models["providers"][1]["models"][0],
        json!({
            "id": "deepseek/deepseek-v4-pro",
            "name": "deepseek/deepseek-v4-pro",
            "reasoningEfforts": ["low", "medium", "high"],
            "defaultReasoningEffort": "medium",
        })
    );
    assert_eq!(
        models["providers"][0]["models"][0],
        json!({ "id": "managed-alt/deepseek/deepseek-v4.1-flash", "name": "managed-alt/deepseek/deepseek-v4.1-flash" })
    );
}

#[test]
fn phone_provider_names_map_to_routes_and_prefixed_ids_match_with_or_without_the_prefix() {
    let catalog = catalog();
    let alias = |name: &str| (name == "Managed Alt").then_some("managed-alt");
    assert_eq!(
        model_selection_for_with_alias(
            &catalog,
            &choice("FTAI", Some("deepseek/deepseek-v4-pro")),
            alias
        ),
        Some(selection("ftai", "deepseek/deepseek-v4-pro"))
    );
    assert_eq!(
        model_selection_for_with_alias(
            &catalog,
            &choice("Managed Alt", Some("managed-alt/openai/gpt-6-astra")),
            alias
        ),
        Some(selection("managed-alt", "managed-alt/openai/gpt-6-astra"))
    );
    assert_eq!(
        model_selection_for_with_alias(
            &catalog,
            &choice("Managed Alt", Some("openai/gpt-6-astra")),
            alias
        ),
        Some(selection("managed-alt", "managed-alt/openai/gpt-6-astra"))
    );
    assert_eq!(
        model_selection_for(&catalog, &choice("FTAI", None)),
        Some(selection("ftai", "deepseek/deepseek-v4-pro"))
    );
}

#[test]
fn providers_or_models_this_desktop_does_not_have_fall_back_to_the_desktop_default() {
    let catalog = catalog();
    let alias = |name: &str| (name == "Managed Alt").then_some("managed-alt");
    let only_alt = ModelCatalog {
        default_orchestrator: None,
        providers: vec![catalog.providers[0].clone()],
        ..catalog.clone()
    };
    assert_eq!(
        model_selection_for(&only_alt, &choice("FTAI", Some("deepseek/deepseek-v4-pro"))),
        catalog.default_selection
    );
    assert_eq!(
        model_selection_for_with_alias(
            &catalog,
            &choice("Managed Alt", Some("managed-alt/openai/gpt-5.6-sol")),
            alias
        ),
        catalog.default_selection
    );
    assert_eq!(
        model_selection_for(&catalog, &choice("Mystery", Some("x"))),
        catalog.default_selection
    );
}

#[test]
fn route_names_from_the_model_list_are_used_as_is() {
    let catalog = catalog();
    assert_eq!(
        model_selection_for(&catalog, &choice("ftai", Some("deepseek/deepseek-v4-pro"))),
        Some(selection("ftai", "deepseek/deepseek-v4-pro"))
    );
    assert_eq!(
        model_selection_for(
            &catalog,
            &choice("managed-alt", Some("managed-alt/openai/gpt-6-astra"))
        ),
        Some(selection("managed-alt", "managed-alt/openai/gpt-6-astra"))
    );
}

#[test]
fn a_default_this_desktop_does_not_have_falls_back_to_the_first_listed_model() {
    // 存着的默认模型在当前不可用的路由上时回落到目录里第一个模型
    let only_alt = ModelCatalog {
        default_orchestrator: None,
        default_selection: Some(selection("ftai", "deepseek/deepseek-v4-flash")),
        route_default_selection: None,
        providers: vec![catalog().providers[0].clone()],
    };
    let first = selection("managed-alt", "managed-alt/deepseek/deepseek-v4.1-flash");
    assert_eq!(usable_default(&only_alt), Some(first.clone()));
    assert_eq!(
        model_selection_for(&only_alt, &choice("FTAI", Some("deepseek/deepseek-v4-pro"))),
        Some(first.clone())
    );
    assert_eq!(
        model_selection_for(&only_alt, &choice("FTAI", None)),
        Some(first.clone())
    );
    let models = remote_models(&only_alt);
    assert_eq!(models.providers.len(), 1);
    assert_eq!(
        models
            .default
            .map(|default| (default.provider, default.model)),
        Some((first.provider_name, first.model))
    );
    // 目录为空：没有可用的模型，手机端也没有默认项
    let empty = ModelCatalog {
        default_orchestrator: None,
        providers: Vec::new(),
        ..only_alt
    };
    assert_eq!(usable_default(&empty), None);
    assert_eq!(model_selection_for(&empty, &choice("FTAI", None)), None);
    assert_eq!(remote_models(&empty).default, None);
}

#[tokio::test]
async fn a_late_joining_phone_receives_pending_approvals_seeded_stream_and_resolves_for_peers() {
    let mut h = Harness::new();
    h.fake.seeds.lock().unwrap().insert(
        "s".into(),
        WatchSeed {
            cwd: "/p".into(),
            events: vec![json!({ "type": "turn/start", "seq": 10, "data": { "turn": 1 } })],
            through: 10,
            streaming: vec![StreamAttempt {
                id: "a1".into(),
                turn: 1,
                step: 0,
                text: "已输出".into(),
                through_index: Some(1),
            }],
        },
    );
    h.fake.pending.lock().unwrap().insert(
        "s".into(),
        vec![approval(
            "ap-pending",
            "bash",
            json!({ "command": "echo hi" }),
        )],
    );

    // 桌面已经在跑、审批已经挂起：手机 a 首次连上来也要立刻收到待确认审批
    h.connect("a").await;
    h.request("a", 1, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert_eq!(requests(&h, "a").len(), 1);
    assert_eq!(
        requests(&h, "a")[0]["method"],
        "item/commandExecution/requestApproval"
    );

    // 手机 b 随后切进同一会话：同样立刻收到同一笔还在等的审批
    h.connect("b").await;
    h.request("b", 1, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert_eq!(requests(&h, "b").len(), 1);
    assert_eq!(requests(&h, "b")[0]["params"]["itemId"], "c1");

    // 已被 seed 覆盖的 index=1 不重复推送；index=2 从 UTF-16 offset=3 接续推给两台手机
    h.hub.stream_frame(
        "s",
        "a1",
        Some(1),
        1,
        0,
        &json!({ "type": "text-delta", "text": "出" }),
    );
    h.hub.stream_frame(
        "s",
        "a1",
        Some(2),
        1,
        0,
        &json!({ "type": "text-delta", "text": "部分" }),
    );
    for phone in ["a", "b"] {
        let deltas: Vec<Value> = h
            .messages(phone)
            .into_iter()
            .filter(|m| m["method"] == "item/agentMessage/delta")
            .collect();
        assert_eq!(deltas.len(), 1);
        assert_eq!(deltas[0]["params"]["offset"], 3);
        assert_eq!(deltas[0]["params"]["delta"], "部分");
    }

    // 手机 b 批了：桌面拿到答案，同时手机 a 的挂起卡片被撤回
    let req_b = requests(&h, "b")[0]["id"].as_u64().unwrap();
    h.send(
        "b",
        json!({ "id": req_b, "result": { "decision": "accept" } }),
    );
    assert_eq!(
        *h.fake.responded.lock().unwrap(),
        [("ap-pending".to_owned(), Outcome::AllowedOnce)]
    );
    assert_eq!(withdrawals(&h, "a").len(), 1);
}

#[tokio::test]
async fn re_entering_watched_session_replays_errored_pending_approval() {
    let mut h = Harness::new();
    h.fake.seeds.lock().unwrap().insert(
        "s".into(),
        WatchSeed {
            cwd: "/p".into(),
            events: vec![json!({ "type": "turn/start", "seq": 1, "data": { "turn": 1 } })],
            through: 1,
            streaming: Vec::new(),
        },
    );
    h.fake.pending.lock().unwrap().insert(
        "s".into(),
        vec![approval(
            "ap-reenter",
            "bash",
            json!({ "command": "echo hi" }),
        )],
    );

    h.connect("a").await;
    h.request("a", 1, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert_eq!(requests(&h, "a").len(), 1);
    let first_req_id = requests(&h, "a")[0]["id"].as_u64().unwrap();
    // 响应必须先于重放的审批请求到达，防止客户端在 thread/resume 完成前收到请求又回 -32601
    let messages_after_first = h.messages("a");
    let first_reply_pos = messages_after_first
        .iter()
        .position(|m| m["id"] == 1 && m.get("result").is_some())
        .unwrap();
    let first_req_pos = messages_after_first
        .iter()
        .position(|m| {
            m["method"] == "item/commandExecution/requestApproval" && m["id"] == first_req_id
        })
        .unwrap();
    assert!(
        first_reply_pos < first_req_pos,
        "thread/resume reply must precede replayed approval: {messages_after_first:#?}"
    );

    // 手机当时不在该对话视图而回 -32601：只将该连接移出 asked.phones，核心请求仍挂起
    h.send(
        "a",
        json!({ "id": first_req_id, "error": { "code": -32601, "message": "not in view" } }),
    );
    assert!(h.fake.responded.lock().unwrap().is_empty());

    // 同一连接再次回到该会话时应重放待处理审批，且同样晚于本次 thread/resume 响应；未作答前重复 watch 不会二次重发
    h.request("a", 2, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert_eq!(requests(&h, "a").len(), 2);
    let replay_req_id = requests(&h, "a")[1]["id"].as_u64().unwrap();
    assert_ne!(replay_req_id, first_req_id);
    let messages_after_reenter = h.messages("a");
    let reenter_reply_pos = messages_after_reenter
        .iter()
        .position(|m| m["id"] == 2 && m.get("result").is_some())
        .unwrap();
    let reenter_req_pos = messages_after_reenter
        .iter()
        .position(|m| {
            m["method"] == "item/commandExecution/requestApproval" && m["id"] == replay_req_id
        })
        .unwrap();
    assert!(
        reenter_reply_pos < reenter_req_pos,
        "re-enter thread/resume reply must precede replayed approval: {messages_after_reenter:#?}"
    );

    h.request("a", 3, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert_eq!(requests(&h, "a").len(), 2);

    h.send(
        "a",
        json!({ "id": replay_req_id, "result": { "decision": "accept" } }),
    );
    assert_eq!(
        *h.fake.responded.lock().unwrap(),
        [("ap-reenter".to_owned(), Outcome::AllowedOnce)]
    );
}

#[tokio::test]
async fn disconnecting_all_watchers_clears_stale_asked_and_does_not_replay_resolved_approval() {
    let mut h = Harness::new();
    h.fake.seeds.lock().unwrap().insert(
        "s".into(),
        WatchSeed {
            cwd: "/p".into(),
            events: vec![json!({ "type": "turn/start", "seq": 1, "data": { "turn": 1 } })],
            through: 1,
            streaming: Vec::new(),
        },
    );
    h.fake.pending.lock().unwrap().insert(
        "s".into(),
        vec![approval(
            "ap-stale",
            "bash",
            json!({ "command": "echo old" }),
        )],
    );

    h.connect("a").await;
    h.request("a", 1, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert_eq!(requests(&h, "a").len(), 1);

    // 所有监听该会话的连接都断开后，桌面端在无远程监听期间处理掉审批并结束该轮（不会有 Resolved 推给 Hub）
    h.hub.close_all();
    h.fake.pending.lock().unwrap().remove("s");
    h.fake.seeds.lock().unwrap().insert(
        "s".into(),
        WatchSeed {
            cwd: "/p".into(),
            events: vec![
                json!({ "type": "turn/start", "seq": 1, "data": { "turn": 1 } }),
                json!({ "type": "turn/end", "seq": 2, "data": { "turn": 1, "reason": { "kind": "completed" } } }),
            ],
            through: 2,
            streaming: Vec::new(),
        },
    );

    // 之后任意手机重新进入该会话，不应收到已经过期的历史审批卡片
    h.connect("b").await;
    h.request("b", 1, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert!(
        requests(&h, "b").is_empty(),
        "stale approval must not be replayed after watchers disconnected: {:#?}",
        requests(&h, "b")
    );
}

#[tokio::test]
async fn turn_end_withdraws_remaining_asked_for_session() {
    let mut h = Harness::new();
    h.fake.seeds.lock().unwrap().insert(
        "s".into(),
        WatchSeed {
            cwd: "/p".into(),
            events: vec![json!({ "type": "turn/start", "seq": 1, "data": { "turn": 1 } })],
            through: 1,
            streaming: Vec::new(),
        },
    );
    h.fake.pending.lock().unwrap().insert(
        "s".into(),
        vec![approval(
            "ap-ended",
            "bash",
            json!({ "command": "echo hi" }),
        )],
    );

    h.connect("a").await;
    h.request("a", 1, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert_eq!(requests(&h, "a").len(), 1);

    // 即使漏收 Resolved，当前轮结束也应撤回残留审批并防止后续重入再推
    h.fake.pending.lock().unwrap().remove("s");
    h.hub.session_event(
        "s",
        &json!({ "type": "turn/end", "seq": 2, "data": { "turn": 1, "reason": { "kind": "aborted" } } }),
    );
    assert_eq!(withdrawals(&h, "a").len(), 1);

    h.request("a", 2, "thread/resume", json!({ "threadId": "s" }))
        .await;
    assert_eq!(requests(&h, "a").len(), 1);
}

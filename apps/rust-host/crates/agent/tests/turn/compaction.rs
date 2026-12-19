//! 从网关检查压缩后第一次发出的请求。摘要只回一个独立标记，不能靠模拟模型替宿主抄回用户输入或工作区规则。

use super::*;

const EARLY: &str = "analysis-571384";
const LATE: &str = "findings-260951";
const SECOND: &str = "Only inspect the totals in column 85941.";
const RULE: &str = "Use the reporting convention 726493.";

pub(super) fn first_input() -> String {
    format!("history-item {}end-346257", "detail ".repeat(300))
}

fn read_reply(path: &Path, answer: &str, prompt_tokens: u32) -> Scripted {
    let args = json!({ "file_path": path }).to_string();
    Scripted::Sse(sse(&[
        json!({ "choices": [{ "delta": { "content": answer } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "read_table", "function": { "name": "read", "arguments": args } }] } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": prompt_tokens, "completion_tokens": 20 } }),
    ]))
}

/// 同一轮制造两个大小相近的可压单元。第一段带工具调用，缩小范围时必须连同结果一起处理。
/// 末条回复可能原样保留，前面仍有足够空间容纳摘要和用户原话。
pub(super) fn queue_history(gateway: &Gateway, workspace: &Path) {
    let path = workspace.join("seed.txt");
    std::fs::write(&path, "sample").unwrap();
    let early = format!("{EARLY} {}", "first part ".repeat(1500));
    let late = format!("{LATE} {}", "second part ".repeat(1500));
    gateway.then(read_reply(&path, &early, 100));
    gateway.then(Scripted::Sse(text_reply(&late, "stop")));
}

/// 两段原话分别可能在检查点或保留区，只核对发给模型的内容、顺序和唯一性。
pub(super) fn assert_resumed(request: &Value, second: &str) {
    let messages = request["messages"].to_string();
    assert!(messages.contains("summary-marker"));
    assert!(!messages.contains(EARLY));
    let first = first_input();
    assert_eq!(messages.matches(&first).count(), 1, "第一轮输入");
    assert_eq!(messages.matches(second).count(), 1, "第二轮输入");
    assert!(messages.find(&first).unwrap() < messages.find(second).unwrap());
}

async fn follow_up_turn(engine: &Arc<Engine>, id: &str, rpc: &str, text: &str) -> Vec<Value> {
    // 手动压缩也会广播 running 变化。每轮从当前末尾订阅，避免误把维护结束当成模型完成。
    let session = engine.session(id).unwrap().unwrap();
    let mut follow = session.follow(session.last_seq());
    turn::prompt(engine, follow_up(id, rpc, text, Mode::Queue))
        .await
        .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"]["kind"],
        "completed"
    );
    events
}

fn overflow() -> Scripted {
    Scripted::Sse(sse(&[
        json!({"error": {"code": "context_length_exceeded"}}),
    ]))
}

#[tokio::test]
async fn first_request_after_read_keeps_the_middle_under_pressure() {
    // 第一档为对照，后两档分别在读取之后和读取之前达到压力阈值。
    for tokens in [100, 32_000, 35_000] {
        let home = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let (url, gateway) = start_gateway().await;
        let (_app, engine) = engine(
            home.path(),
            workspace.path(),
            &url,
            ModelApi::OpenaiCompletions,
        )
        .await;
        let path = workspace.path().join("table.txt");
        let middle = "net-income-586792";
        let rows = ("a".repeat(100) + "\n").repeat(60);
        std::fs::write(&path, format!("{rows}{middle}\n{rows}")).unwrap();
        gateway.then(read_reply(&path, "Checking.", tokens));
        gateway.then(Scripted::Sse(text_reply("done", "stop")));
        let events = say(
            &engine,
            "session-read-pressure",
            SMALL_MODEL,
            "Check the table.",
        )
        .await;
        let result = &find(&events, "tool/result")["data"]["message"];
        assert_eq!(result["isError"], false);
        let original = result["content"][0]["text"].as_str().unwrap();
        assert!(original.contains(middle));
        let requests = gateway.requests.lock().unwrap();
        let sent = requests[1]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|message| message["role"] == "tool" && message["tool_call_id"] == "read_table")
            .expect("首次续跑请求缺少 read 结果");
        let text = sent["content"].as_str().unwrap();
        assert!(text.contains(middle), "用量 {tokens} 时丢失文件中段");
        assert!(text == original, "用量 {tokens} 时首次交付的结果不完整");
        session_shapes::check(home.path());
    }
}

#[tokio::test]
async fn read_is_only_shortened_after_success_and_has_a_retrievable_copy() {
    use ftai_agent::spill::{SPILL, SpillStore};
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(SPILL, SpillStore::new(home.path().to_owned()))
        .unwrap();
    let id = "session-delivered-read";
    let path = workspace.path().join("large.txt");
    let rows = ("a".repeat(100) + "\n").repeat(125);
    std::fs::write(&path, format!("{rows}marker-2880\n{rows}")).unwrap();
    gateway.then(read_reply(&path, "Checking", 35_000));
    gateway.then(Scripted::Sse(sse(&[
        json!({"choices":[{"delta":{"content":"Checked"}}]}),
        json!({"choices":[{"delta":{},"finish_reason":"stop"}]}),
        json!({"choices":[],"usage":{"prompt_tokens":35_000,"completion_tokens":10}}),
    ])));
    let original = say(&engine, id, SMALL_MODEL, "Check the table.").await;
    let original = &find(&original, "tool/result")["data"]["message"]["content"][0]["text"];
    assert!(
        gateway.requests.lock().unwrap()[1]["messages"]
            .to_string()
            .contains("marker-2880")
    );
    std::fs::write(&path, "changed").unwrap();
    gateway.then(Scripted::Sse(text_reply("Done", "stop")));
    let events = follow_up_turn(&engine, id, "req-2", "Continue").await;
    let replacement = &find(&events, "tool/result")["data"]["message"]["content"];
    assert!(!replacement.to_string().contains("marker-2880"));
    let files: Vec<_> = std::fs::read_dir(home.path())
        .unwrap()
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("ftai-spill-")
        })
        .flat_map(|root| std::fs::read_dir(root.path()).unwrap().flatten())
        .flat_map(|dir| std::fs::read_dir(dir.path()).unwrap().flatten())
        .collect();
    let file = files
        .iter()
        .find(|file| {
            replacement.as_array().unwrap().iter().any(|b| {
                b["text"]
                    .as_str()
                    .is_some_and(|text| text.contains(file.path().to_string_lossy().as_ref()))
            })
        })
        .expect("missing spill reference");
    assert_eq!(
        std::fs::read_to_string(file.path()).unwrap(),
        original.as_str().unwrap()
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn only_a_confirmed_overflow_can_page_an_unseen_result() {
    use ftai_agent::spill::{SPILL, SpillStore};
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(SPILL, SpillStore::new(home.path().to_owned()))
        .unwrap();
    let path = workspace.path().join("large.txt");
    let rows = ("a".repeat(100) + "\n").repeat(90);
    std::fs::write(&path, format!("{rows}marker-699238\n{rows}")).unwrap();
    gateway.then(read_reply(&path, "Checking", 35_000));
    gateway.then(overflow());
    gateway.then(Scripted::Sse(text_reply("Done", "stop")));
    let events = say(&engine, "session-recover-read", SMALL_MODEL, SECOND).await;
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"]["kind"],
        "completed"
    );
    let requests = gateway.requests.lock().unwrap();
    assert!(
        requests[1]["messages"]
            .to_string()
            .contains("marker-699238")
    );
    let retried = requests.last().unwrap()["messages"].to_string();
    assert!(retried.contains(SECOND) && !retried.contains("marker-699238"));
    let replacement = events
        .iter()
        .find(|e| e["type"] == "tool/result" && e["surfaceOp"]["op"] == "replace")
        .unwrap();
    let reference = replacement["data"]["message"]["content"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()["text"]
        .as_str()
        .unwrap();
    assert!(reference.contains(home.path().to_str().unwrap()));
    assert!(!events.iter().any(|e| e["type"] == "compaction/summary"));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn manual_without_savings_keeps_original_history_and_spends_no_summary_tokens() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let id = "session-no-saving";
    gateway.then(Scripted::Sse(text_reply("OK", "stop")));
    say(&engine, id, MODEL, &first_input()).await;
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "success");
    assert!(outcome.source_event_seq.is_none());
    let events = engine.session(id).unwrap().unwrap().events_json();
    assert!(events.iter().all(|e| e["type"] != "compaction/start"));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn pressure_restores_todos_without_replaying_the_tool() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let path = workspace.path().join("source.txt");
    std::fs::write(&path, "Source 592647").unwrap();
    gateway.then(read_reply(
        &path,
        &format!("{EARLY} {}", "text ".repeat(2000)),
        100,
    ));
    let arguments =
        json!({"todos":[{"content":"verify-source-673872", "status":"in_progress"}]}).to_string();
    // 长回复把保留区填满，旧的 read 组可摘要。todo 刚执行，在暂停期间不能丢失或重复执行。
    gateway.then(Scripted::Sse(sse(&[
        json!({"choices":[{"delta":{"content":"note ".repeat(14_000)}}]}),
        json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"plan-1","function":{"name":"todo_write","arguments":arguments}}]}}]}),
        json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
        json!({"choices":[],"usage":{"prompt_tokens":35_000,"completion_tokens":100}}),
    ])));
    gateway.then(Scripted::Sse(text_reply("summary-marker", "stop")));
    gateway.then(Scripted::Sse(text_reply("Done", "stop")));
    let events = say(&engine, "session-pressure-state", SMALL_MODEL, SECOND).await;
    assert_eq!(
        events.iter().filter(|e| e["type"] == "todo/write").count(),
        1
    );
    let status = events
        .iter()
        .find(|e| e["data"]["source"]["kind"] == "compact-state")
        .unwrap();
    assert!(
        status["data"]["content"]
            .to_string()
            .contains("verify-source-673872")
    );
    let requests = gateway.requests.lock().unwrap();
    let resumed = requests.last().unwrap()["messages"].to_string();
    assert!(
        resumed.contains("summary-marker") && resumed.contains(SECOND) && !resumed.contains(EARLY)
    );
    assert!(
        requests.last().unwrap()["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["role"] == "tool" && m["tool_call_id"] == "plan-1")
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn manual_compaction_keeps_both_user_turns_in_order() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let id = "session-manual-users";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 1).await;
    gateway.then(Scripted::Sse(text_reply("Noted.", "stop")));
    follow_up_turn(&engine, id, "req-2", SECOND).await;
    gateway.then(Scripted::Sse(text_reply("summary-marker", "stop")));
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "success", "{}", outcome.text);
    let session = engine.session(id).unwrap().unwrap();
    assert_retried_checkpoint(&session.events_json());
    gateway.then(Scripted::Sse(text_reply("resumed", "stop")));
    follow_up_turn(&engine, id, "req-3", "Continue.").await;
    assert_resumed(gateway.requests.lock().unwrap().last().unwrap(), SECOND);
    assert_eq!(
        user_messages(&session.events_json()),
        vec![
            ("req-1".into(), 1),
            ("req-2".into(), 2),
            ("req-3".into(), 3)
        ]
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn compacted_file_is_reprojected_as_a_readable_handle() {
    use ftai_agent::attachments::ATTACHMENTS;
    use ftai_agent::turn::PromptAttachment;
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let id = "session-compact-file";
    let session = engine.create(id, None).await.unwrap();
    let chunks = futures::stream::iter([Ok::<_, std::io::Error>(b"col1,col2\n3,5\n".to_vec())]);
    let staged = engine
        .upload_file(id, chunks, Some("rows.csv"))
        .await
        .unwrap();
    let path = app
        .context()
        .get(ATTACHMENTS)
        .unwrap()
        .file_host_path(&staged.file)
        .unwrap();
    let mut input = prompt(id);
    input.attachments.push(PromptAttachment::File {
        receipt_id: staged.receipt_id,
    });
    queue_history(&gateway, workspace.path());
    let mut follow = session.follow(-1);
    turn::prompt(&engine, input).await.unwrap();
    follow_until_idle(&mut follow).await;
    gateway.then(Scripted::Sse(text_reply("summary-marker", "stop")));
    assert!(
        compaction::compact_now(&engine, id)
            .await
            .unwrap()
            .source_event_seq
            .is_some()
    );
    gateway.then(Scripted::Sse(text_reply("Done", "stop")));
    follow_up_turn(&engine, id, "req-2", "Review the original CSV").await;
    let requests = gateway.requests.lock().unwrap();
    let handle = serde_json::to_string(&path.to_string_lossy()).unwrap();
    let handle = handle.trim_matches('"');
    assert!(
        requests.last().unwrap()["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["content"].as_str().is_some_and(|s| s.contains(handle)))
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn five_pressure_checkpoints_preserve_one_user_quote_on_disk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let path = workspace.path().join("source.txt");
    std::fs::write(&path, "evidence-66590").unwrap();
    let id = "session-five-pressure";
    gateway.then(read_reply(&path, &"seed ".repeat(1600), 100));
    for round in 1..=5 {
        // 每轮保留最新的大调用组，上一轮的组及检查点恰好成为下一次摘要的输入。
        gateway.then(read_reply(&path, &"next ".repeat(13500), 35_000));
        gateway.then(Scripted::Sse(text_reply(
            &format!("checkpoint-{round}"),
            "stop",
        )));
    }
    gateway.then(Scripted::Sse(text_reply("Done", "stop")));
    let events = say(&engine, id, SMALL_MODEL, SECOND).await;
    assert_eq!(
        events
            .iter()
            .filter(|e| e["type"] == "compaction/summary")
            .count(),
        5
    );
    let requests = gateway.requests.lock().unwrap();
    let resumed = requests.last().unwrap()["messages"].to_string();
    assert_eq!(resumed.matches(SECOND).count(), 1);
    assert!(resumed.contains("checkpoint-5") && !resumed.contains("checkpoint-4"));
    let store = SessionStore::new(home.path());
    let loaded = store.load(&store.scan().first().unwrap().log).unwrap();
    let visible = ftai_agent::context::model_messages(&loaded.events);
    let messages = serde_json::to_string(&visible).unwrap();
    assert_eq!(messages.matches(SECOND).count(), 1);
    assert!(messages.contains("checkpoint-5") && messages.contains("evidence-66590"));
    session_shapes::check(home.path());
}

/// 用户在溢出摘要期间纠正需求：摘要不得消费队列，旧输入也不能抢在纠正之前再次出站。
#[tokio::test]
async fn steer_during_overflow_is_admitted_once_before_resuming() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let id = "session-compact-steer";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 0).await;
    gateway.requests.lock().unwrap().clear();
    let gate = Arc::new(tokio::sync::Notify::new());
    gateway.then(overflow());
    gateway.then(Scripted::Held(
        String::new(),
        gate.clone(),
        text_reply("summary-marker", "stop"),
    ));
    gateway.then(Scripted::Sse(text_reply("Done", "stop")));
    let session = engine.session(id).unwrap().unwrap();
    let mut follow = session.follow(session.last_seq());
    turn::prompt(&engine, follow_up(id, "req-2", SECOND, Mode::Queue))
        .await
        .unwrap();
    follow_until(
        &mut follow,
        |item| matches!(item,FollowItem::Event {event} if event["type"] == "compaction/start"),
    )
    .await;
    let correction = "Use net income in 10k units instead.";
    turn::prompt(&engine, follow_up(id, "req-steer", correction, Mode::Steer))
        .await
        .unwrap();
    gate.notify_one();
    let items = follow_until(
        &mut follow,
        |item| matches!(item,FollowItem::Event {event} if event["type"] == "turn/end"),
    )
    .await;
    let events = events_of(&items);
    assert_eq!(
        find(&events, "turn/end")["data"]["reason"]["kind"],
        "completed"
    );
    let requests = gateway.requests.lock().unwrap();
    assert!(!requests[1]["messages"].to_string().contains(correction));
    let resumed = requests[2]["messages"].to_string();
    assert_eq!(resumed.matches(correction).count(), 1);
    assert!(resumed.contains(SECOND) && resumed.contains("summary-marker"));
    session_shapes::check(home.path());
}

async fn check_workspace_rule(existing: Option<&str>) {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let instructions = workspace.path().join("AGENTS.md");
    if let Some(rule) = existing {
        std::fs::write(&instructions, rule).unwrap();
    }
    let id = "session-overflow-instructions";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 1).await;
    if existing != Some(RULE) {
        std::fs::write(&instructions, RULE).unwrap();
    }
    // 老规则可能被摘要覆盖，新规则则排在本轮输入之后。两种情况都要在同一步首次重发时可见。
    gateway.requests.lock().unwrap().clear();
    gateway.then(overflow());
    gateway.then(Scripted::Sse(text_reply("summary-marker", "stop")));
    gateway.then(Scripted::Sse(text_reply("resumed", "stop")));
    let events = follow_up_turn(&engine, id, "req-2", SECOND).await;
    assert_retried_checkpoint(&events);
    let requests = gateway.requests.lock().unwrap();
    let rejected = requests[0]["messages"].to_string();
    assert!(rejected.contains(RULE) && rejected.contains(SECOND));
    let resumed = &requests[2];
    let messages = resumed["messages"].to_string();
    assert!(messages.contains(SECOND), "新增说明挤掉了用户输入");
    assert!(!messages.contains("Outdated instruction 384687"));
    let history = engine.session(id).unwrap().unwrap().events_json();
    let sources: Vec<_> = history
        .iter()
        .filter(|e| {
            e["type"] == "user/message" && e["data"]["source"]["kind"] == "agent-instructions"
        })
        .map(|e| &e["data"]["source"])
        .collect();
    assert_eq!(sources[0]["baseline"], true);
    assert!(sources[0]["baselineIdentity"].is_string());
    if existing.is_some_and(|text| text != RULE) {
        assert!(
            sources[1].get("baseline").is_none() && sources[1].get("baselineIdentity").is_none()
        );
        assert_eq!(sources[1]["changes"][0]["action"], "replace");
    }
    assert_eq!(
        messages.matches(RULE).count(),
        1,
        "工作区说明应恰好出现一次"
    );
    assert_resumed(resumed, SECOND);
    session_shapes::check(home.path());
}

#[tokio::test]
async fn overflow_restores_existing_workspace_instructions() {
    check_workspace_rule(Some(RULE)).await;
}

#[tokio::test]
async fn overflow_keeps_user_input_before_new_workspace_instructions() {
    check_workspace_rule(None).await;
}

#[tokio::test]
async fn overflow_does_not_replay_replaced_workspace_instructions() {
    check_workspace_rule(Some("Outdated instruction 384687")).await;
}

#[tokio::test]
async fn overflowing_summary_retries_a_shorter_prefix_and_keeps_the_rest() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let id = "session-overflow-summary";
    let (_app, engine, gateway) = compaction_history(home.path(), workspace.path(), id, 0).await;
    gateway.requests.lock().unwrap().clear();
    // 主请求和第一份摘要依次超窗。关闭网络重试，只有范围真正缩小后才应再次请求摘要。
    gateway.then(overflow());
    gateway.then(overflow());
    gateway.then(Scripted::Sse(text_reply("summary-marker", "stop")));
    gateway.then(Scripted::Sse(text_reply("resumed", "stop")));
    let events = follow_up_turn(&engine, id, "req-2", SECOND).await;
    assert_retried_checkpoint(&events);
    assert_eq!(
        find(&events, "assistant/message")["data"]["message"]["content"][0]["text"],
        "resumed"
    );
    let requests = gateway.requests.lock().unwrap();
    let whole = requests[1]["messages"].to_string();
    let smaller = requests[2]["messages"].to_string();
    assert!(whole.contains(EARLY) && whole.contains(LATE));
    assert!(smaller.len() < whole.len());
    assert!(smaller.contains(EARLY) && !smaller.contains(LATE));
    assert!(
        requests[2]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|message| message["role"] == "tool" && message["tool_call_id"] == "read_table")
    );
    let resumed = &requests[3];
    assert_resumed(resumed, SECOND);
    assert!(resumed["messages"].to_string().contains(LATE));
    session_shapes::check(home.path());
}

//! 轮次还原成消息与中断的收敛，由 0.12 的 `turn-messages.test.ts`、`interruption.test.ts` 翻译。

mod common;

use common::assert_matches;
use ftai_plugin_importer::legacy::interruption::{
    mark_message_interrupted, reconcile_stale_messages,
};
use ftai_plugin_importer::legacy::thread_history::Turn;
use ftai_plugin_importer::legacy::turn_messages::{
    TurnMessageOptions, is_supplemental_turn_text, messages_from_turns,
};
use serde_json::{Value, json};

fn text(value: &str) -> Value {
    json!({ "type": "text", "text": value, "text_elements": [] })
}

fn user(id: &str, content: Vec<Value>, client_id: Option<&str>) -> Value {
    json!({ "type": "userMessage", "id": id, "clientId": client_id, "content": content })
}

fn agent(id: &str, value: &str, phase: Option<&str>) -> Value {
    json!({ "type": "agentMessage", "id": id, "text": value, "phase": phase, "memoryCitation": null })
}

fn reasoning(id: &str, summary: &[&str], content: &[&str]) -> Value {
    json!({ "type": "reasoning", "id": id, "summary": summary, "content": content })
}

fn turn(id: &str, items: Vec<Value>) -> Turn {
    Turn {
        id: id.into(),
        items,
        status: "completed",
        started_at: Some(100),
        completed_at: Some(103),
        duration_ms: None,
        sampling_request_count: None,
        sampling_retry_count: None,
    }
}

fn convert(turns: &[Turn], cwd: Option<&str>) -> Vec<Value> {
    messages_from_turns(
        turns,
        &TurnMessageOptions {
            session_id: "s",
            cwd,
            fallback_started_at: &|_| 42_000.0,
        },
    )
}

#[test]
fn a_question_and_answer_keep_backend_ids_and_point_back_to_the_user_message() {
    let messages = convert(
        &[turn(
            "t1",
            vec![
                user("u1", vec![text("问题")], Some("client-1")),
                agent("a1", "回答", Some("final_answer")),
            ],
        )],
        None,
    );
    assert_matches(
        &messages[0],
        &json!({ "id": "u1", "backendItemId": "u1", "clientUserMessageId": "client-1", "turnId": "t1", "role": "user", "content": "问题", "createdAt": 100_000, "status": "done" }),
    );
    assert_matches(
        &messages[1],
        &json!({ "id": "hist-assistant-t1", "turnId": "t1", "responseToClientUserMessageId": "client-1", "role": "assistant", "content": "回答", "status": "done", "createdAt": 100_000, "endedAt": 103_000, "operation": "turn" }),
    );
    assert_eq!(
        messages[1]["blocks"],
        json!([{ "type": "text", "text": "回答", "itemId": "a1", "phase": "final_answer" }])
    );
}

#[test]
fn follow_up_inputs_split_segments_and_only_the_last_one_is_interrupted() {
    let mut interrupted = turn(
        "t1",
        vec![
            user("u1", vec![text("第一问")], Some("c1")),
            agent("a1", "第一段", None),
            user("u2", vec![text("补充")], Some("c2")),
            agent("a2", "第二段", None),
        ],
    );
    interrupted.status = "interrupted";
    let messages = convert(&[interrupted], None);
    let summary: Vec<(&str, &str, &str)> = messages
        .iter()
        .map(|m| {
            (
                m["role"].as_str().unwrap(),
                m["id"].as_str().unwrap(),
                m["status"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        [
            ("user", "u1", "done"),
            ("assistant", "hist-assistant-t1:c1", "done"),
            ("user", "u2", "done"),
            ("assistant", "hist-assistant-t1:c2", "stopped"),
        ]
    );
    assert!(messages[1].get("interruption").is_none());
    assert_eq!(
        messages[3]["interruption"],
        json!({ "source": "backend", "occurredAt": 103_000 })
    );
}

#[test]
fn reasoning_prefers_summaries_merges_neighbours_and_uses_the_turn_start() {
    let messages = convert(
        &[turn(
            "t1",
            vec![
                user("u1", vec![text("q")], None),
                reasoning("r1", &["想"], &[]),
                reasoning("r2", &[], &["再想"]),
                agent("a1", "答", None),
            ],
        )],
        None,
    );
    assert_eq!(messages[1]["reasoning"], "想再想");
    assert_eq!(
        messages[1]["blocks"],
        json!([
            { "type": "reasoning", "text": "想再想", "startedAt": 100_000, "endedAt": 100_000 },
            { "type": "text", "text": "答", "itemId": "a1" },
        ])
    );
}

#[test]
fn tool_items_get_cwd_and_status_and_resource_probes_are_hidden() {
    let messages = convert(
        &[turn(
            "t1",
            vec![
                user("u1", vec![text("q")], None),
                json!({ "type": "fileChange", "id": "f1", "status": "inProgress", "changes": [{ "path": "a.ts", "kind": { "type": "update", "move_path": "b.ts" }, "diff": "@@" }] }),
                json!({ "type": "fileChange", "id": "f1", "status": "completed", "changes": [{ "path": "c.ts", "kind": { "type": "delete" }, "diff": "x" }] }),
                json!({ "type": "webSearch", "id": "w1", "query": "q", "action": null }),
                json!({ "type": "mcpToolCall", "id": "m1", "server": "s", "tool": "list_mcp_resources", "status": "completed", "arguments": null, "appContext": null, "pluginId": null, "result": null, "error": null, "durationMs": null }),
            ],
        )],
        Some("/work"),
    );
    let tools: Vec<&Value> = messages[1]["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|block| block["type"] == "tool")
        .map(|block| &block["item"])
        .collect();
    assert_eq!(tools.len(), 2);
    assert_matches(
        tools[0],
        &json!({ "id": "f1", "status": "completed", "cwd": "/work", "changes": [{ "path": "c.ts", "kind": { "type": "delete" }, "diff": "x" }] }),
    );
    assert_matches(tools[1], &json!({ "id": "w1", "status": "completed" }));
}

#[test]
fn in_progress_and_interrupted_turns_stop_and_completed_ones_without_output_produce_nothing() {
    let mut restarting = turn(
        "t1",
        vec![user("u1", vec![text("q")], None), agent("a1", "半截", None)],
    );
    restarting.status = "inProgress";
    restarting.completed_at = None;
    assert_matches(
        &convert(&[restarting], None)[1],
        &json!({ "status": "stopped", "interruption": { "source": "appRestart" } }),
    );
    let mut interrupted = turn("t1", vec![user("u1", vec![text("q")], None)]);
    interrupted.status = "interrupted";
    assert_matches(
        &convert(&[interrupted], None)[1],
        &json!({ "role": "assistant", "status": "stopped", "interruption": { "source": "backend" } }),
    );
    let roles: Vec<Value> = convert(&[turn("t2", vec![user("u1", vec![text("q")], None)])], None)
        .iter()
        .map(|message| message["role"].clone())
        .collect();
    assert_eq!(roles, [json!("user")]);
}

#[test]
fn user_inputs_drop_supplements_and_turn_images_mentions_and_skills_into_attachments() {
    let messages = convert(
        &[turn(
            "t1",
            vec![user(
                "u1",
                vec![
                    text("正文"),
                    text(&json!({ "type": "user_quoted_references", "items": [] }).to_string()),
                    json!({ "type": "localImage", "path": "/img/a.png", "detail": null }),
                    json!({ "type": "mention", "name": "设计稿", "path": "C:\\docs\\a.pdf" }),
                    json!({ "type": "mention", "name": "相对", "path": "docs/a.pdf" }),
                    json!({ "type": "skill", "name": "review", "path": "/skills/review/SKILL.md" }),
                ],
                None,
            )],
        )],
        None,
    );
    let question = &messages[0];
    assert_eq!(question["content"], "正文");
    assert_eq!(
        question["attachments"],
        json!([
            { "id": "hist-attachment-t1:0:0", "kind": "image", "name": "a.png", "path": "/img/a.png", "createdAt": 100_000 },
            { "id": "hist-attachment-t1:0:1", "kind": "file", "name": "设计稿", "path": "C:\\docs\\a.pdf", "createdAt": 100_000 },
        ])
    );
    assert_eq!(
        question["skills"],
        json!([{ "id": "/skills/review/SKILL.md", "name": "review", "displayName": "review", "path": "/skills/review/SKILL.md" }])
    );
}

#[test]
fn turns_without_a_start_use_the_callers_time() {
    let mut untimed = turn("rollout-3", vec![user("u1", vec![text("q")], None)]);
    untimed.started_at = None;
    untimed.completed_at = None;
    assert_eq!(convert(&[untimed], None)[0]["createdAt"], 42_000);
}

#[test]
fn a_turn_with_only_a_compaction_is_a_compaction_operation() {
    let messages = convert(
        &[turn(
            "t1",
            vec![
                user("u1", vec![text("q")], None),
                json!({ "type": "contextCompaction", "id": "c1" }),
            ],
        )],
        None,
    );
    assert_eq!(messages[1]["operation"], "compaction");
}

#[test]
fn stock_card_snapshots_drop_wrong_versions_sort_by_index_and_carry_the_turn() {
    let card = |card_id: &str, card_index: u64, schema_version: u64| json!({ "type": "stockCardSnapshot", "id": format!("item-{card_id}"), "cardId": card_id, "cardIndex": card_index, "schemaVersion": schema_version, "capturedAtMillis": 1, "quoteUpdatedAtMillis": 1, "snapshot": { "params": {} } });
    let messages = convert(
        &[turn(
            "t1",
            vec![
                user("u1", vec![text("q")], None),
                card("b", 1, 1),
                card("x", 2, 2),
                card("a", 0, 1),
            ],
        )],
        None,
    );
    assert_eq!(messages[1]["stockCardSnapshotVersion"], 1);
    let cards: Vec<(Value, Value)> = messages[1]["stockCardSnapshots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|snapshot| (snapshot["cardId"].clone(), snapshot["turnId"].clone()))
        .collect();
    assert_eq!(
        cards,
        [(json!("a"), json!("t1")), (json!("b"), json!("t1"))]
    );
    let invalid_only = convert(
        &[turn(
            "t2",
            vec![
                user("u1", vec![text("q")], None),
                card("x", 0, 2),
                agent("a1", "答", None),
            ],
        )],
        None,
    );
    assert!(invalid_only[1].get("stockCardSnapshots").is_none());
    assert!(invalid_only[1].get("stockCardSnapshotVersion").is_none());
}

#[test]
fn only_supplemental_payloads_are_dropped_from_user_text() {
    assert!(is_supplemental_turn_text(
        &json!({ "type": "user_quoted_references", "references": [] }).to_string()
    ));
    assert!(is_supplemental_turn_text(
        &json!({ "type": "user_review_comment_context", "comments": [] }).to_string()
    ));
    assert!(!is_supplemental_turn_text(
        &json!({ "type": "other", "value": 1 }).to_string()
    ));
    assert!(!is_supplemental_turn_text(
        r#"{"type":"user_quoted_references""#
    ));
    assert!(!is_supplemental_turn_text("看下这个引用"));
}

fn streaming_message() -> Value {
    json!({
        "id": "assistant-1",
        "sessionId": "session-1",
        "role": "assistant",
        "content": "已经生成的部分",
        "createdAt": 1_000,
        "lastActivityAt": 3_500,
        "status": "streaming",
        "operation": "turn",
        "steps": [{ "id": "step-1", "messageId": "assistant-1", "toolName": "read", "args": {}, "status": "running", "startedAt": 2_000 }],
        "blocks": [
            { "type": "text", "text": "已经生成的部分", "itemId": "message-1" },
            { "type": "reasoning", "itemId": "reasoning-1", "text": "思考中", "startedAt": 2_200 },
            { "type": "tool", "item": { "type": "toolCall", "id": "tool-1", "tool": "read", "arguments": null, "status": "inProgress", "output": null, "error": null, "durationMs": null } },
        ],
        "retryState": { "status": "retrying", "attempt": 1, "maxAttempts": 5, "startedAt": 3_000, "updatedAt": 3_500 },
    })
}

#[test]
fn interrupting_freezes_time_and_closes_reasoning_tools_and_steps() {
    let mut message = streaming_message();
    mark_message_interrupted(&mut message, json!("backend"), Some(&json!(4_000)));
    assert_matches(
        &message,
        &json!({ "status": "stopped", "endedAt": 4_000, "lastActivityAt": 4_000, "interruption": { "source": "backend", "occurredAt": 4_000 }, "content": "已经生成的部分" }),
    );
    assert!(message.get("retryState").is_none());
    assert_matches(
        &message["steps"][0],
        &json!({ "status": "failed", "endedAt": 4_000 }),
    );
    assert_matches(
        &message["blocks"][1],
        &json!({ "type": "reasoning", "endedAt": 4_000 }),
    );
    assert_matches(
        &message["blocks"][2],
        &json!({ "type": "tool", "item": { "status": "failed" } }),
    );
}

#[test]
fn a_stale_stream_on_disk_stops_at_its_last_activity_as_an_app_restart() {
    let mut messages = vec![streaming_message()];
    assert!(reconcile_stale_messages(&mut messages));
    assert_matches(
        &messages[0],
        &json!({ "status": "stopped", "endedAt": 3_500, "interruption": { "source": "appRestart", "occurredAt": 3_500 } }),
    );
}

#[test]
fn a_cleanly_stopped_message_is_left_alone() {
    let mut message = streaming_message();
    mark_message_interrupted(&mut message, json!("user"), Some(&json!(3_800)));
    let mut messages = vec![message];
    assert!(!reconcile_stale_messages(&mut messages));
    assert_eq!(
        messages[0]["interruption"],
        json!({ "source": "user", "occurredAt": 3_800 })
    );
}

#[test]
fn unfinished_auto_reviews_abort_and_stale_ones_on_disk_too() {
    let mut message = streaming_message();
    message["blocks"] = json!([{ "type": "autoReview", "review": { "reviewId": "review-1", "status": "inProgress", "actionKind": "command", "startedAt": 2_500 } }]);
    mark_message_interrupted(&mut message, json!("backend"), Some(&json!(4_000)));
    assert_matches(
        &message["blocks"][0],
        &json!({ "review": { "status": "aborted", "completedAt": 4_000 } }),
    );

    let mut stale = streaming_message();
    let object = stale.as_object_mut().unwrap();
    object.insert("status".into(), json!("stopped"));
    object.insert("endedAt".into(), json!(3_500));
    object.insert(
        "interruption".into(),
        json!({ "source": "backend", "occurredAt": 3_500 }),
    );
    object.shift_remove("retryState");
    object.insert("steps".into(), json!([]));
    object.insert(
        "blocks".into(),
        json!([{ "type": "autoReview", "review": { "reviewId": "review-1", "status": "inProgress", "actionKind": "applyPatch", "startedAt": 2_500 } }]),
    );
    let mut messages = vec![stale];
    assert!(reconcile_stale_messages(&mut messages));
    assert_matches(
        &messages[0]["blocks"][0],
        &json!({ "review": { "status": "aborted" } }),
    );
}

#[test]
fn an_interrupted_compaction_keeps_its_operation() {
    let mut message = streaming_message();
    let object = message.as_object_mut().unwrap();
    object.insert("content".into(), json!(""));
    object.shift_remove("operation");
    object.insert(
        "blocks".into(),
        json!([{ "type": "tool", "item": { "type": "contextCompaction", "id": "compact-1", "status": "inProgress", "error": null } }]),
    );
    mark_message_interrupted(&mut message, json!("appRestart"), Some(&json!(4_200)));
    assert_eq!(message["operation"], "compaction");
    assert_matches(
        &message["blocks"][0],
        &json!({ "item": { "status": "failed" } }),
    );
}

//! 回放与缓存的合并、每轮改动摘要，由 0.12 的 `message-merge.test.ts`、`turn-changes.test.ts` 翻译。

mod common;

use common::assert_matches;
use ftai_plugin_importer::legacy::message_merge::merge_with_cache;
use ftai_plugin_importer::legacy::turn_changes::{
    build_turn_change_summary, diff_stats, file_changes_from_unified_diff,
    merge_file_change_history, normalize_turn_change_summary,
};
use serde_json::{Value, json};

fn with(base: Value, fields: Value) -> Value {
    let mut object = base.as_object().unwrap().clone();
    for (key, value) in fields.as_object().unwrap() {
        object.insert(key.clone(), value.clone());
    }
    Value::Object(object)
}

fn user_message(fields: Value) -> Value {
    with(
        json!({ "sessionId": "s", "role": "user", "createdAt": 1_000, "status": "done" }),
        fields,
    )
}

fn assistant_message(fields: Value) -> Value {
    with(
        json!({ "sessionId": "s", "role": "assistant", "content": "", "createdAt": 1_000, "status": "done" }),
        fields,
    )
}

fn ids(messages: &[Value]) -> Vec<&str> {
    messages
        .iter()
        .map(|message| message["id"].as_str().unwrap())
        .collect()
}

#[test]
fn user_text_and_references_come_from_the_cache_when_client_ids_match() {
    let reference = json!({ "origin": { "type": "message", "messageId": "assistant-local" }, "content": "精确内容", "comment": "本地评论" });
    let local = user_message(
        json!({ "id": "local-user-id", "clientUserMessageId": "client-user-id", "content": "用户原始正文", "references": [reference] }),
    );
    let backend = user_message(
        json!({ "id": "backend-display-id", "clientUserMessageId": "client-user-id", "content": "@精确内容… 用户原始正文" }),
    );
    let merged = merge_with_cache(&[backend], Some(&[local]));
    assert_matches(
        &merged[0],
        &json!({ "id": "local-user-id", "clientUserMessageId": "client-user-id", "content": "用户原始正文", "references": [reference] }),
    );
}

#[test]
fn a_typed_at_mention_is_not_a_reference() {
    let merged = merge_with_cache(
        &[user_message(
            json!({ "id": "backend", "clientUserMessageId": "manual", "content": "请检查 @xxx，保持原样" }),
        )],
        Some(&[user_message(
            json!({ "id": "manual", "clientUserMessageId": "manual", "content": "请检查 @xxx，保持原样" }),
        )]),
    );
    assert_eq!(merged[0]["content"], "请检查 @xxx，保持原样");
    assert!(merged[0].get("references").is_none());
}

#[test]
fn expanded_backend_input_does_not_override_cached_review_comments() {
    let review_comment = json!({ "id": "review-1", "origin": "file", "path": "/repo/src/app.ts", "comment": "请补异常分支" });
    let merged = merge_with_cache(
        &[user_message(
            json!({ "id": "backend-review", "clientUserMessageId": "client-review", "content": "expanded review transport" }),
        )],
        Some(&[user_message(
            json!({ "id": "local-review", "clientUserMessageId": "client-review", "content": "", "reviewComments": [review_comment] }),
        )]),
    );
    assert_eq!(merged[0]["content"], "");
    assert_eq!(merged[0]["reviewComments"], json!([review_comment]));
}

#[test]
fn assistant_messages_keep_cached_ids_by_turn_with_backend_answers() {
    let local = assistant_message(json!({
        "id": "assistant-local-id", "turnId": "turn-1", "content": "旧缓存", "completedGoalTimeUsedSeconds": 87,
        "automationResultIds": ["automation-a"], "chatCreateResultSessionIds": ["session-target"],
    }));
    let mut backend = with(
        local.clone(),
        json!({ "id": "hist-assistant-turn-1", "content": "权威后端回答" }),
    );
    backend
        .as_object_mut()
        .unwrap()
        .shift_remove("completedGoalTimeUsedSeconds");
    let merged = merge_with_cache(&[backend], Some(&[local]));
    assert_matches(
        &merged[0],
        &json!({
            "id": "assistant-local-id", "content": "权威后端回答", "completedGoalTimeUsedSeconds": 87,
            "automationResultIds": ["automation-a"], "chatCreateResultSessionIds": ["session-target"],
        }),
    );
}

#[test]
fn system_notes_go_back_before_their_answers() {
    let goal_prompt = json!({ "id": "goal-prompt", "sessionId": "s", "role": "system", "content": "完成 Goal", "systemNote": { "kind": "goalPrompt" }, "createdAt": 2_000, "status": "done" });
    let local_assistant = assistant_message(
        json!({ "id": "assistant-local", "turnId": "goal-turn-1", "content": "本地缓存" }),
    );
    let backend = with(
        local_assistant.clone(),
        json!({ "id": "assistant-backend", "content": "权威后端回答" }),
    );
    let merged = merge_with_cache(&[backend], Some(&[goal_prompt, local_assistant]));
    assert_eq!(ids(&merged), ["goal-prompt", "assistant-local"]);
    assert_eq!(merged[1]["content"], "权威后端回答");
}

#[test]
fn segments_of_one_turn_keep_ids_by_the_user_message_they_answer() {
    let local = vec![
        assistant_message(
            json!({ "id": "first-local", "turnId": "turn-shared", "responseToClientUserMessageId": "client-first", "content": "旧第一段" }),
        ),
        assistant_message(
            json!({ "id": "second-local", "turnId": "turn-shared", "responseToClientUserMessageId": "client-second", "content": "旧第二段" }),
        ),
    ];
    let backend: Vec<Value> = local
        .iter()
        .enumerate()
        .map(|(index, message)| with(message.clone(), json!({ "id": format!("hist-{index}"), "content": format!("权威第{}段", index + 1) })))
        .collect();
    let merged = merge_with_cache(&backend, Some(&local));
    let pairs: Vec<(Value, Value)> = merged
        .iter()
        .map(|m| (m["id"].clone(), m["content"].clone()))
        .collect();
    assert_eq!(
        pairs,
        [
            (json!("first-local"), json!("权威第1段")),
            (json!("second-local"), json!("权威第2段"))
        ]
    );
}

#[test]
fn only_unconsumed_direct_deliveries_survive_and_other_unmatched_messages_count_as_rolled_back() {
    let pending_user = user_message(
        json!({ "id": "pending-user", "clientUserMessageId": "pending-user", "directDeliveryId": "direct-1", "content": "尚未消费", "createdAt": 2 }),
    );
    let pending_assistant = assistant_message(
        json!({ "id": "pending-assistant", "directDeliveryId": "direct-1", "responseToClientUserMessageId": "pending-user", "status": "streaming", "createdAt": 3 }),
    );
    let stale_ordinary = user_message(
        json!({ "id": "ordinary-local-only", "clientUserMessageId": "ordinary-local-only", "content": "不应复活" }),
    );
    let backend = user_message(json!({ "id": "backend-existing", "content": "已有历史" }));
    let merged = merge_with_cache(
        std::slice::from_ref(&backend),
        Some(&[
            backend.clone(),
            pending_user,
            pending_assistant,
            stale_ordinary,
        ]),
    );
    assert_eq!(
        ids(&merged),
        ["backend-existing", "pending-user", "pending-assistant"]
    );
}

#[test]
fn merging_by_client_id_keeps_the_backend_item_id() {
    let merged = merge_with_cache(
        &[user_message(
            json!({ "id": "backend-user", "clientUserMessageId": "client-user", "content": "展开后的 transport", "backendItemId": "backend-item-1" }),
        )],
        Some(&[user_message(
            json!({ "id": "local-user", "clientUserMessageId": "client-user", "content": "本地原文" }),
        )]),
    );
    assert_matches(
        &merged[0],
        &json!({ "id": "local-user", "content": "本地原文", "backendItemId": "backend-item-1" }),
    );
}

const SMALL_DIFF: &str = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n";

fn huge_diff() -> String {
    format!(
        "diff --git a/huge.ts b/huge.ts\n--- a/huge.ts\n+++ b/huge.ts\n@@ -1,1 +1,1 @@\n{}",
        "+val\n".repeat(20_000)
    )
}

#[test]
fn several_edits_of_one_file_merge_in_order() {
    let changes = merge_file_change_history(
        &[
            json!({ "path": "demo.txt", "kind": { "type": "update", "move_path": null }, "diff": "+temporary\n" }),
        ],
        &[
            json!({ "path": "demo.txt", "kind": { "type": "update", "move_path": null }, "diff": "-temporary\n" }),
        ],
    );
    assert_eq!(
        changes,
        [
            json!({ "path": "demo.txt", "kind": { "type": "update", "move_path": null }, "diff": "+temporary\n-temporary" })
        ]
    );
}

#[test]
fn an_aggregate_patch_splits_into_files_and_renames_become_move_paths() {
    let diff =
        "diff --git a/old.ts b/new.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -1 +1 @@\n-old\n+new\n";
    assert_eq!(
        file_changes_from_unified_diff(diff),
        [
            json!({ "path": "old.ts", "kind": { "type": "update", "move_path": "new.ts" }, "diff": diff })
        ]
    );
}

#[test]
fn line_counts_handle_unified_and_plain_diffs_and_whole_added_or_deleted_files() {
    assert_eq!(diff_stats(SMALL_DIFF, None), (2, 1));
    assert_eq!(diff_stats("+line1\n+line2\n-line3", None), (2, 1));
    assert_eq!(diff_stats("content1\ncontent2", Some("add")), (2, 0));
    assert_eq!(diff_stats("content1\ncontent2", Some("delete")), (0, 2));
}

#[test]
fn a_usable_aggregate_builds_file_summaries_and_large_diffs_are_not_inlined() {
    assert_eq!(
        build_turn_change_summary(
            "t-1",
            "turn-1",
            Some("/w"),
            Some(SMALL_DIFF),
            Some(true),
            &[]
        ),
        Some(json!({
            "threadId": "t-1", "turnId": "turn-1", "cwd": "/w", "unifiedDiff": SMALL_DIFF,
            "files": [{ "path": "a.ts", "oldPath": null, "kind": "update", "added": 2, "removed": 1, "diff": SMALL_DIFF }],
        }))
    );
    let huge =
        build_turn_change_summary("t-1", "turn-1", None, Some(&huge_diff()), Some(true), &[])
            .unwrap();
    assert!(huge.get("unifiedDiff").is_none());
    assert_eq!(
        huge["files"],
        json!([{ "path": "huge.ts", "oldPath": null, "kind": "update", "added": 20_000, "removed": 0, "tooLarge": true }])
    );
}

#[test]
fn an_invalid_aggregate_merges_with_file_records_and_an_empty_one_uses_them() {
    let fallback = [json!({ "path": "b.ts", "kind": { "type": "add" }, "diff": "x\ny" })];
    let invalid =
        build_turn_change_summary("t", "u", None, Some(SMALL_DIFF), Some(false), &fallback)
            .unwrap();
    let files: Vec<(Value, Value, Value, Value)> = invalid["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| {
            (
                f["path"].clone(),
                f["kind"].clone(),
                f["added"].clone(),
                f["removed"].clone(),
            )
        })
        .collect();
    assert_eq!(
        files,
        [
            (json!("b.ts"), json!("add"), json!(2), json!(0)),
            (json!("a.ts"), json!("update"), json!(2), json!(1)),
        ]
    );
    assert!(invalid.get("unifiedDiff").is_none());
    let empty = build_turn_change_summary("t", "u", None, Some(""), None, &fallback).unwrap();
    assert_eq!(empty["files"][0]["path"], "b.ts");
    assert_eq!(empty["files"].as_array().unwrap().len(), 1);
    assert_eq!(
        build_turn_change_summary("t", "u", None, Some(""), None, &[]),
        None
    );
}

#[test]
fn cached_summaries_in_the_old_format_are_converted_and_oversized_parts_dropped() {
    let normalized = normalize_turn_change_summary(Some(&json!({
        "threadId": "t-1", "turnId": "turn-1", "cwd": "/w", "unifiedDiff": huge_diff(),
        "changes": [{ "path": "huge.ts", "kind": { "type": "update", "move_path": null }, "diff": "+huge content\n".repeat(10_000) }],
    })))
    .unwrap();
    let paths: Vec<&Value> = normalized["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| &f["path"])
        .collect();
    assert_eq!(paths, [&json!("huge.ts")]);
    assert!(normalized.get("unifiedDiff").is_none());
    assert!(normalized.get("changes").is_none());
    let files = json!([{ "path": "a.ts", "kind": "update", "added": 1, "removed": 0 }]);
    assert_eq!(
        normalize_turn_change_summary(Some(
            &json!({ "threadId": "t", "turnId": "u", "files": files, "unifiedDiff": SMALL_DIFF, "changes": [] })
        )),
        Some(json!({ "threadId": "t", "turnId": "u", "files": files, "unifiedDiff": SMALL_DIFF }))
    );
}

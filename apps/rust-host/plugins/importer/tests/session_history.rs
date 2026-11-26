//! 打开一个旧会话时的规则，由 0.12 的 `session-history.test.ts` 翻译：缓存与 thread 的取舍、读 thread 的路、worktree 失败的原请求、
//! rollout 的查找与读不出的缓存、Windows 上 thread 的工作目录。

mod common;

use std::sync::Arc;

use common::assert_matches;
use ftai_plugin_importer::legacy::js::date_parse;
use ftai_plugin_importer::legacy::path_uri::PathConvention;
use ftai_plugin_importer::legacy::rollout::{parse_rollout, rollout_session_cwd};
use ftai_plugin_importer::legacy::session_history::{
    HistorySources, LegacySessionReader, LegacyThread, session_history,
};
use ftai_plugin_importer::legacy_files::LegacyFiles;
use serde_json::{Value, json};

const THREAD: &str = "019f1331-13de-7ad1-9928-3a6fb3d8b449";

fn line(timestamp: &str, kind: &str, payload: Value) -> String {
    json!({ "timestamp": timestamp, "type": kind, "payload": payload }).to_string()
}

fn event(timestamp: &str, payload: Value) -> String {
    line(timestamp, "event_msg", payload)
}

fn session_meta(cwd: &str) -> String {
    line(
        "2026-01-01T00:00:00.000Z",
        "session_meta",
        json!({ "id": THREAD, "timestamp": "2026-01-01T00:00:00.000Z", "cwd": cwd, "originator": "ftai_desktop", "cli_version": "0.11.0" }),
    )
}

fn user_message(message: &str, client_id: Option<&str>) -> Value {
    json!({ "type": "user_message", "client_id": client_id, "message": message, "images": [], "local_images": [], "text_elements": [] })
}

fn agent_message(message: &str) -> Value {
    json!({ "type": "agent_message", "message": message, "phase": null })
}

/// `new Date(seconds * 1000).toISOString()`。
fn iso(seconds: u64) -> String {
    let (minutes, second) = (seconds / 60, seconds % 60);
    format!("1970-01-01T00:{minutes:02}:{second:02}.000Z")
}

/// 一个显式轮次：开始、用户输入、回答、完成。
fn explicit_turn(
    turn: &str,
    started_at: u64,
    question: &str,
    answer: &str,
    client_id: Option<&str>,
) -> Vec<String> {
    let at = iso(started_at);
    vec![
        event(
            &at,
            json!({ "type": "task_started", "turn_id": turn, "started_at": started_at, "model_context_window": null }),
        ),
        event(&at, user_message(question, client_id)),
        event(&at, agent_message(answer)),
        event(
            &at,
            json!({ "type": "task_complete", "turn_id": turn, "completed_at": started_at + 2, "duration_ms": 2000 }),
        ),
    ]
}

fn thread(lines: &[String], cwd: &str) -> LegacyThread {
    let text = std::iter::once(session_meta(cwd))
        .chain(lines.iter().cloned())
        .collect::<Vec<_>>()
        .join("\n");
    LegacyThread {
        items: parse_rollout(&text),
        cwd: rollout_session_cwd(&text).unwrap(),
    }
}

fn session(extra: Value) -> Value {
    let mut base = json!({ "id": "s-1", "createdAt": 5_000, "threadId": THREAD, "cwd": "/work", "selectedProviderName": "ftai" });
    for (key, value) in extra.as_object().unwrap() {
        if value.is_null() {
            base.as_object_mut().unwrap().shift_remove(key);
        } else {
            base[key] = value.clone();
        }
    }
    base
}

fn cached(fields: Value) -> Value {
    let mut base =
        json!({ "sessionId": "s-1", "content": "", "createdAt": 1_000, "status": "done" });
    for (key, value) in fields.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn sources(
    cache: Option<Vec<Value>>,
    thread: Option<LegacyThread>,
    local_changes: Vec<Value>,
) -> HistorySources {
    HistorySources {
        cache,
        thread,
        local_changes: Arc::new(local_changes),
    }
}

fn history(
    session: &Value,
    sources: &HistorySources,
) -> ftai_plugin_importer::legacy::session_history::SessionHistory {
    session_history(session, sources, PathConvention::Posix)
}

fn ids(messages: &[Value]) -> Vec<&str> {
    messages
        .iter()
        .map(|message| message["id"].as_str().unwrap())
        .collect()
}

fn rule_cache() -> Vec<Value> {
    vec![
        cached(
            json!({ "id": "local-user", "role": "user", "clientUserMessageId": "c1", "content": "原始正文", "turnId": "t1" }),
        ),
        cached(
            json!({ "id": "local-assistant", "role": "assistant", "turnId": "t1", "content": "缓存回答" }),
        ),
    ]
}

fn rule_rollout() -> LegacyThread {
    thread(
        &explicit_turn("t1", 100, "问题", "后端回答", Some("c1")),
        "/work",
    )
}

#[test]
fn a_usable_cache_is_shown_without_reading_the_thread() {
    let shown = history(
        &session(json!({})),
        &sources(Some(rule_cache()), Some(rule_rollout()), vec![]),
    );
    assert_eq!(shown.source, "cache");
    let contents: Vec<&Value> = shown.messages.iter().map(|m| &m["content"]).collect();
    assert_eq!(contents, [&json!("原始正文"), &json!("缓存回答")]);
}

#[test]
fn a_stale_stream_or_a_thread_without_cwd_reads_the_thread_and_merges_the_cache() {
    let mut stale = rule_cache();
    stale[1]["status"] = json!("streaming");
    let from_stale = history(
        &session(json!({})),
        &sources(Some(stale), Some(rule_rollout()), vec![]),
    );
    assert_eq!(from_stale.source, "thread");
    let rows: Vec<(Value, Value, Value)> = from_stale
        .messages
        .iter()
        .map(|m| (m["id"].clone(), m["content"].clone(), m["status"].clone()))
        .collect();
    assert_eq!(
        rows,
        [
            (json!("local-user"), json!("原始正文"), json!("done")),
            (json!("local-assistant"), json!("后端回答"), json!("done")),
        ]
    );
    let without_cwd = history(
        &session(json!({ "cwd": null })),
        &sources(Some(rule_cache()), Some(rule_rollout()), vec![]),
    );
    assert_matches(
        &without_cwd.to_json(),
        &json!({ "source": "thread", "cwd": "/work" }),
    );
}

#[test]
fn missing_stock_card_snapshots_read_the_thread() {
    let mut needs = rule_cache();
    needs[1]["stockCardSnapshotVersion"] = json!(1);
    needs[1]["content"] = json!("```stock-card\n{}\n```");
    assert_eq!(
        history(
            &session(json!({})),
            &sources(Some(needs), Some(rule_rollout()), vec![])
        )
        .source,
        "thread"
    );
}

#[test]
fn without_a_provider_or_a_readable_thread_the_cache_is_used_and_nothing_at_all_is_empty() {
    let mut stale = rule_cache();
    stale[1]["status"] = json!("streaming");
    let no_provider = history(
        &session(json!({ "selectedProviderName": null })),
        &sources(Some(stale), Some(rule_rollout()), vec![]),
    );
    assert_eq!(no_provider.source, "cache");
    assert_matches(
        &no_provider.messages[1],
        &json!({ "status": "stopped", "interruption": { "source": "appRestart" } }),
    );
    let all_streaming: Vec<Value> = rule_cache()
        .into_iter()
        .map(|mut m| {
            m["status"] = json!("streaming");
            m
        })
        .collect();
    assert_eq!(
        history(
            &session(json!({})),
            &sources(Some(all_streaming), None, vec![])
        )
        .source,
        "cache"
    );
    assert_matches(
        &history(&session(json!({})), &sources(None, None, vec![])).to_json(),
        &json!({ "source": "empty", "messages": [] }),
    );
    assert_eq!(
        history(
            &session(json!({})),
            &sources(None, Some(rule_rollout()), vec![])
        )
        .source,
        "thread"
    );
}

#[test]
fn implicit_turns_use_their_opening_line_and_unloaded_in_progress_turns_are_backend_interrupts() {
    let mut lines = vec![
        event(
            "2026-03-04T05:06:07.000Z",
            user_message("旧版没有轮次事件", None),
        ),
        event("2026-03-04T05:06:08.000Z", agent_message("回答")),
    ];
    lines.extend(
        explicit_turn("t2", 200, "第二问", "半截", None)
            .into_iter()
            .take(3),
    );
    let shown = history(
        &session(json!({})),
        &sources(None, Some(thread(&lines, "/work")), vec![]),
    );
    let opened = date_parse("2026-03-04T05:06:07.000Z").unwrap();
    let rows: Vec<(Value, Value, Value, Value)> = shown
        .messages
        .iter()
        .map(|m| {
            (
                m["role"].clone(),
                m["createdAt"].clone(),
                m["status"].clone(),
                m.get("interruption")
                    .map_or(Value::Null, |i| i["source"].clone()),
            )
        })
        .collect();
    assert_eq!(
        rows,
        [
            (
                json!("user"),
                json!(opened as i64),
                json!("done"),
                Value::Null
            ),
            (
                json!("assistant"),
                json!(opened as i64),
                json!("done"),
                Value::Null
            ),
            (json!("user"), json!(200_000), json!("done"), Value::Null),
            (
                json!("assistant"),
                json!(200_000),
                json!("stopped"),
                json!("backend")
            ),
        ]
    );
}

#[test]
fn cached_turn_changes_snapshots_and_prompt_digests_are_carried_over() {
    let turn_changes = json!({ "threadId": THREAD, "turnId": "t1", "files": [{ "path": "a.ts", "kind": "update", "added": 1, "removed": 0 }] });
    let snapshots = json!([{ "schemaVersion": 1, "turnId": "t1", "cardId": "c", "cardIndex": 0, "capturedAtMillis": 1, "quoteUpdatedAtMillis": 1 }]);
    // 缓存里的用户消息与回放的对不上 id（旧版没记 clientId），提示词摘要仍按原文认领
    let cache = vec![
        cached(
            json!({ "id": "u", "role": "user", "content": "问题", "promptDigest": { "kind": "review", "summary": "审查" } }),
        ),
        cached(
            json!({ "id": "a", "role": "assistant", "turnId": "t1", "status": "streaming", "turnChanges": turn_changes, "stockCardSnapshotVersion": 1, "stockCardSnapshots": snapshots }),
        ),
    ];
    let shown = history(
        &session(json!({})),
        &sources(
            Some(cache),
            Some(thread(
                &explicit_turn("t1", 100, "问题", "回答", None),
                "/work",
            )),
            vec![],
        ),
    );
    assert_matches(
        &shown.messages[0],
        &json!({ "content": "问题", "promptDigest": { "kind": "review", "summary": "审查" }, "turnChanges": turn_changes }),
    );
    assert_ne!(shown.messages[0]["id"], "u");
    assert_matches(
        &shown.messages[1],
        &json!({ "id": "a", "content": "回答", "turnChanges": turn_changes, "stockCardSnapshotVersion": 1, "stockCardSnapshots": snapshots }),
    );
}

#[test]
fn local_change_records_rebuild_turn_summaries() {
    let diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n";
    let record = |extra: Value| {
        let mut base = json!({ "id": "r", "cwd": "/work", "sessionId": "s-1", "threadId": THREAD, "turnId": "t1", "createdAt": 1, "status": "completed", "changes": [] });
        for (key, value) in extra.as_object().unwrap() {
            base[key] = value.clone();
        }
        base
    };
    let edit = |path: &str| json!({ "path": path, "kind": { "type": "add" }, "diff": "new\n" });
    let mut lines = explicit_turn("t1", 100, "一", "改了", None);
    lines.extend(explicit_turn("t2", 200, "二", "又改了", None));
    let local_changes = vec![
        record(
            json!({ "id": "old-aggregate", "createdAt": 1, "unifiedDiff": "diff --git a/z.ts b/z.ts\n--- a/z.ts\n+++ b/z.ts\n@@ -1 +1 @@\n-1\n+2\n" }),
        ),
        record(json!({ "id": "aggregate", "createdAt": 2, "unifiedDiff": diff })),
        record(
            json!({ "id": "invalid", "turnId": "t2", "createdAt": 3, "unifiedDiff": diff, "diffValid": false }),
        ),
        record(json!({ "id": "file", "turnId": "t2", "createdAt": 4, "changes": [edit("b.ts")] })),
        record(
            json!({ "id": "declined", "turnId": "t2", "createdAt": 5, "status": "declined", "changes": [edit("c.ts")] }),
        ),
        record(
            json!({ "id": "other-cwd", "cwd": "/elsewhere", "turnId": "t2", "changes": [edit("d.ts")] }),
        ),
        record(
            json!({ "id": "other-thread", "threadId": "another", "turnId": "t2", "changes": [edit("e.ts")] }),
        ),
    ];
    let shown = history(
        &session(json!({})),
        &sources(None, Some(thread(&lines, "/work")), local_changes),
    );
    let files = |turn: &str| -> Vec<Value> {
        shown
            .messages
            .iter()
            .find(|m| m["role"] == "assistant" && m["turnId"] == turn)
            .unwrap()["turnChanges"]["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["path"].clone())
            .collect()
    };
    assert_eq!(files("t1"), [json!("a.ts")]);
    assert_eq!(files("t2"), [json!("a.ts"), json!("b.ts")]);
}

#[test]
fn old_format_summaries_in_the_cache_become_file_summaries() {
    let legacy = json!({ "threadId": THREAD, "turnId": "t1", "changes": [{ "path": "a.ts", "kind": { "type": "add" }, "diff": "x\n" }] });
    let shown = history(
        &session(json!({ "threadId": null })),
        &sources(
            Some(vec![cached(
                json!({ "id": "a", "role": "assistant", "turnId": "t1", "turnChanges": legacy }),
            )]),
            None,
            vec![],
        ),
    );
    assert_eq!(
        shown.messages[0]["turnChanges"],
        json!({ "threadId": THREAD, "turnId": "t1", "files": [{ "path": "a.ts", "oldPath": null, "kind": "add", "added": 1, "removed": 0, "diff": "x\n" }] })
    );
}

fn failure() -> Value {
    json!({ "noteMessageId": "note", "request": { "content": "原任务", "reviewComments": [] } })
}

fn note() -> Value {
    cached(json!({ "id": "note", "role": "system", "content": "创建失败" }))
}

#[test]
fn a_failed_worktree_request_becomes_a_user_message_before_the_note() {
    let shown = history(
        &session(json!({ "threadId": null, "worktreeCreationFailure": failure() })),
        &sources(Some(vec![note()]), None, vec![]),
    );
    assert_eq!(
        shown.worktree_request_message_id.as_deref(),
        Some("m-worktree-request-s-1")
    );
    assert_eq!(ids(&shown.messages), ["m-worktree-request-s-1", "note"]);
    assert_matches(
        &shown.messages[0],
        &json!({ "role": "user", "content": "原任务", "createdAt": 5_000, "clientUserMessageId": "m-worktree-request-s-1" }),
    );
}

#[test]
fn a_request_already_in_the_session_is_not_migrated_again() {
    let mut failure = failure();
    failure["request"]["userMessageId"] = json!("sent");
    let shown = history(
        &session(json!({ "threadId": null, "worktreeCreationFailure": failure })),
        &sources(
            Some(vec![
                cached(json!({ "id": "sent", "role": "user", "content": "原任务" })),
                note(),
            ]),
            None,
            vec![],
        ),
    );
    assert_eq!(shown.worktree_request_message_id, None);
    assert_eq!(ids(&shown.messages), ["sent", "note"]);
}

fn write(ftai_home: &std::path::Path, path: &str, content: &[u8]) {
    let target = ftai_home.join(path);
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(target, content).unwrap();
}

#[tokio::test]
async fn rollouts_are_found_by_thread_id_preferring_sessions_and_decompressing() {
    let root = tempfile::tempdir().unwrap();
    let ftai_home = root.path().join(".ftai");
    let other = "019f1331-13de-7ad1-9928-3a6fb3d8b44a";
    let rollout = std::iter::once(session_meta("/work"))
        .chain(explicit_turn("t1", 100, "问", "答", None))
        .collect::<Vec<_>>()
        .join("\n");
    write(
        &ftai_home,
        &format!("sessions/2026/01/01/rollout-2026-01-01T00-00-00-{THREAD}.jsonl.zst"),
        &zstd::encode_all(rollout.as_bytes(), 0).unwrap(),
    );
    write(
        &ftai_home,
        &format!("archived_sessions/rollout-2026-01-01T00-00-00-{THREAD}.jsonl"),
        b"stale",
    );
    write(
        &ftai_home,
        &format!("archived_sessions/rollout-2026-01-01T00-00-00-{other}.jsonl"),
        explicit_turn("t1", 100, "问", "答", None)
            .join("\n")
            .as_bytes(),
    );
    let reader = LegacySessionReader::open(Arc::new(LegacyFiles::new(&ftai_home, None)))
        .await
        .unwrap();
    assert_eq!(
        reader.rollout_path(&THREAD.to_uppercase()),
        Some(format!("sessions/2026/01/01/rollout-2026-01-01T00-00-00-{THREAD}.jsonl").as_str())
    );
    assert_eq!(
        reader
            .sources(&session(json!({})))
            .await
            .unwrap()
            .thread
            .unwrap()
            .cwd,
        "/work"
    );
    assert!(
        reader
            .sources(&session(json!({ "threadId": other })))
            .await
            .unwrap()
            .thread
            .is_none()
    );
}

#[tokio::test]
async fn unreadable_caches_and_change_records_count_as_missing() {
    let root = tempfile::tempdir().unwrap();
    let ftai_home = root.path().join(".ftai");
    write(
        &ftai_home,
        "desktop/session-messages/s-1.json",
        br#"[{"id":"m","role":"user","content":"x","createdAt":1}]"#,
    );
    write(
        &ftai_home,
        "desktop/session-messages/s-2.json",
        br#"{"broken":"#,
    );
    write(
        &ftai_home,
        "desktop/session-messages/s-3.json",
        br#"[{"id":"m"}]"#,
    );
    write(
        &ftai_home,
        "desktop/local-changes.json",
        br#"[{"id":"r","cwd":"/work","changes":[]},null]"#,
    );
    let reader = LegacySessionReader::open(Arc::new(LegacyFiles::new(&ftai_home, None)))
        .await
        .unwrap();
    let cache_of = |id: &str| {
        let session = session(json!({ "id": id, "threadId": null }));
        let reader = &reader;
        async move { reader.sources(&session).await.unwrap().cache }
    };
    assert_eq!(
        cache_of("s-1").await,
        Some(vec![
            json!({ "id": "m", "role": "user", "content": "x", "createdAt": 1 })
        ])
    );
    assert_eq!(cache_of("s-2").await, None);
    assert_eq!(cache_of("s-3").await, None);
    assert_eq!(cache_of("../s-1").await, None);
    let ids: Vec<&Value> = reader
        .local_changes
        .iter()
        .map(|record| &record["id"])
        .collect();
    assert_eq!(ids, [&json!("r")]);
}

#[test]
fn windows_thread_directories_lose_the_verbatim_prefix_when_safe() {
    let cwd_of = |cwd: &str| {
        session_history(
            &session(json!({})),
            &sources(
                None,
                Some(thread(&explicit_turn("t1", 100, "问", "答", None), cwd)),
                vec![],
            ),
            PathConvention::Windows,
        )
        .cwd
    };
    assert_eq!(
        cwd_of("\\\\?\\C:\\Users\\me\\proj"),
        Some(json!("C:\\Users\\me\\proj"))
    );
    assert_eq!(
        cwd_of("\\\\?\\UNC\\server\\share\\proj"),
        Some(json!("\\\\server\\share\\proj"))
    );
    assert_eq!(
        cwd_of("\\\\?\\C:\\Users\\me\\con"),
        Some(json!("\\\\?\\C:\\Users\\me\\con"))
    );
}

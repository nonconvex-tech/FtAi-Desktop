//! 由 0.12 的 `packages/plugins/schedule/tests/ftai.test.ts` 逐例翻译（FtAi 派生的部分）：界面创建、暂停与恢复、立即运行、
//! 转到另一个会话、归档时一并删除暂停的任务、睡眠醒来后按时投递。期望值照抄 0.12。
//!
//! 0.12 的 `resolveAgent` + `agent.followup` + `session/flush` 在这里是假会话 `FakeSessions`（`resolve`、`deliver`）：
//! 「投递给某个会话的提醒」是记下的投递里那个会话的文本，`flush` 失败换成 `on_deliver` 失败，`resolve` 失败换成
//! `set_missing`。子 agent 的会话用 `set_delegated` 标出（0.12 是注册一个 `delegationDepth: 1` 的 agent）。
//!
//! 全部 14 个用例都翻了，其中两处换了观测点：
//! - 「归档会话」：0.12 经 `workspace/session-activity` 的 waterfall 与 `workspace/session-stop` 事件触发；Rust 的这两处
//!   接线在 `lib.rs` 的插件装载里（要 Agent 核心、工具表与宿主协议），这里直接调它们用的 `unfinished` 与
//!   `stop_session_tasks`，断言活动里列出的任务（`{id, label}` 取自记录的 id 与标题）与停下之后剩下的任务。
//! - 「转到另一个会话」的 `schedule/changed` 监听换成 `watch()` 的订阅（订阅时先推一次，先取掉）。
mod support;

use std::sync::Arc;

use ftai_plugin_schedule::rules;
use ftai_plugin_schedule::runtime::WAKE_CHECK_INTERVAL_MS;
use ftai_plugin_schedule::service::{Failure, Schedule, resumed_record};
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::types::{ScheduleCreateTaskRequest, ScheduleUpdateRequest};
use ftai_plugin_schedule::update::Content;
use serde_json::{Value, json};
use support::{FakeSessions, TestClock, advance, catalog_json, open, settle};

/// 一个宿主（持有任务、起了定时投递）与可以接收投递的会话（假会话里所有会话都在）。
struct Host {
    _home: tempfile::TempDir,
    clock: Arc<TestClock>,
    sessions: Arc<FakeSessions>,
    schedule: Arc<Schedule>,
}

fn setup() -> Host {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at("2026-09-16T00:00:00.000Z");
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), clock.clone(), sessions.clone());
    Host {
        _home: home,
        clock,
        sessions,
        schedule,
    }
}

/// 界面建任务：请求与结果都按宿主协议上的 JSON 写（期望值照抄 0.12）。
async fn create_task(host: &Host, request: Value) -> Value {
    let request: ScheduleCreateTaskRequest =
        serde_json::from_value(request).expect("a well-formed create request");
    json!(host.schedule.create_task(&request).await.unwrap())
}

/// 界面改任务，同 [`create_task`]。
async fn update_task(host: &Host, request: Value) -> Value {
    let request: ScheduleUpdateRequest =
        serde_json::from_value(request).expect("a well-formed update request");
    json!(host.schedule.update_task(&request).await.unwrap())
}

/// 创建成功时的记录；创建失败直接让用例失败。
#[track_caller]
fn record_of(result: Value) -> Value {
    match result.get("record") {
        Some(record) => record.clone(),
        None => panic!("create failed: {}", result["code"]),
    }
}

fn id_of(record: &Value) -> String {
    record["id"].as_str().unwrap().to_owned()
}

/// 投递给会话的提醒文本。
fn delivered_to(sessions: &FakeSessions, session_id: &str) -> Vec<String> {
    sessions
        .delivered()
        .into_iter()
        .filter(|delivered| delivered.session_id == session_id)
        .map(|delivered| delivered.text)
        .collect()
}

/// `toEqual([expect.stringContaining(text)])`。
#[track_caller]
fn assert_one_containing(texts: &[String], text: &str) {
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(
        texts[0].contains(text),
        "{texts:?} does not mention {text:?}"
    );
}

/// vitest 的 `toMatchObject`：对象只比期望里有的键，数组长度相同、逐项比。
fn matches(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => expected
            .iter()
            .all(|(key, value)| actual.get(key).is_some_and(|field| matches(field, value))),
        (Value::Array(actual), Value::Array(expected)) => {
            actual.len() == expected.len()
                && actual
                    .iter()
                    .zip(expected)
                    .all(|(item, value)| matches(item, value))
        }
        _ => actual == expected,
    }
}

#[track_caller]
fn assert_matches(actual: &Value, expected: &Value) {
    assert!(
        matches(actual, expected),
        "{actual:#}\ndoes not match\n{expected:#}"
    );
}

fn ms(text: &str) -> i64 {
    parse_canonical_instant(text).unwrap_or_else(|| panic!("not a canonical instant: {text}"))
}

// ── 界面创建 ────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn ui_create_stores_the_task_and_delivers_it_when_due() {
    let host = setup();
    let result = create_task(&host, json!({ "sessionId": "owner", "title": "Stand-up", "prompt": "Summarize", "after_seconds": 60 })).await;
    assert_matches(
        &result,
        &json!({ "record": { "kind": "after", "title": "Stand-up", "prompt": "Summarize" } }),
    );
    settle().await;
    advance(60_000).await;
    assert_one_containing(&delivered_to(&host.sessions, "owner"), "Summarize");
}

#[tokio::test(start_paused = true)]
async fn ui_create_returns_the_model_tool_errors_for_invalid_input_and_stores_nothing() {
    let host = setup();
    let past = create_task(&host, json!({ "sessionId": "owner", "title": "Past", "prompt": "x", "at": "2026-09-15T00:00:00Z" })).await;
    assert_matches(&past, &json!({ "code": "not_future" }));
    let blank = create_task(
        &host,
        json!({ "sessionId": "owner", "title": " ", "prompt": "x", "after_seconds": 60 }),
    )
    .await;
    assert_matches(&blank, &json!({ "code": "invalid_prompt" }));
    assert_eq!(catalog_json(&host.schedule), Vec::<Value>::new());
}

#[tokio::test(start_paused = true)]
async fn ui_create_refuses_a_subagent_session_that_never_receives_delivery() {
    let host = setup();
    host.sessions.set_delegated("child");
    let result = create_task(
        &host,
        json!({ "sessionId": "child", "title": "Child", "prompt": "x", "after_seconds": 60 }),
    )
    .await;
    assert_matches(&result, &json!({ "code": "subagent_session" }));
}

/// 界面的请求先解码成宿主协议的类型，选择器再写回 JSON 交给与模型工具共用的规则：每种写法都原样到达规则，结果是整份记录。
#[tokio::test(start_paused = true)]
async fn ui_create_passes_every_selector_through_to_the_rules() {
    let host = setup();
    let cases = [
        (
            json!({ "at": { "date": "2026-09-17", "time": "09:00:00", "time_zone": "Asia/Shanghai" } }),
            json!({ "kind": "at", "scheduledAt": "2026-09-17T01:00:00.000Z" }),
        ),
        (
            json!({ "weekly": { "time": "09:00:00", "time_zone": "UTC", "weekdays": [5, 1] } }),
            json!({
                "kind": "weekly", "time": "09:00:00.000", "timeZone": "UTC", "weekdays": [1, 5],
                "scheduledAt": "2026-09-18T09:00:00.000Z",
            }),
        ),
        (
            json!({ "cron": { "expression": "0 9 * * 1-5", "time_zone": "UTC" } }),
            json!({
                "kind": "cron", "expression": "0 9 * * 1-5", "timeZone": "UTC",
                "scheduledAt": "2026-09-16T09:00:00.000Z",
            }),
        ),
    ];
    for (selector, rule) in cases {
        let mut request = json!({ "sessionId": "owner", "title": "Task", "prompt": "Run" });
        request
            .as_object_mut()
            .unwrap()
            .extend(selector.as_object().unwrap().clone());
        let created = create_task(&host, request).await;
        let mut expected =
            json!({ "id": created["record"]["id"], "title": "Task", "prompt": "Run" });
        expected
            .as_object_mut()
            .unwrap()
            .extend(rule.as_object().unwrap().clone());
        assert_eq!(created, json!({ "record": expected }), "{selector}");
    }
    // 选择器多出的键在解码时就拒绝（规则同样只认这几个键）
    let extra = json!({
        "sessionId": "owner", "title": "Task", "prompt": "Run",
        "daily": { "time": "09:00:00", "time_zone": "UTC", "extra": 1 },
    });
    assert!(serde_json::from_value::<ScheduleCreateTaskRequest>(extra).is_err());
}

#[tokio::test(start_paused = true)]
async fn ui_update_retimes_renames_and_reports_misses_and_invalid_input() {
    let host = setup();
    let record = record_of(
        create_task(
            &host,
            json!({ "sessionId": "owner", "title": "Poll", "prompt": "Check", "every_seconds": 300 }),
        )
        .await,
    );
    let id = id_of(&record);
    let change =
        json!({ "kind": "cron", "cron": { "expression": "0 9 * * *", "time_zone": "UTC" } });
    let updated = update_task(
        &host,
        json!({ "sessionId": "owner", "id": id, "expected": record, "change": change, "title": "Daily poll" }),
    )
    .await;
    let retimed = json!({
        "id": id, "kind": "cron", "title": "Daily poll", "prompt": "Check", "expression": "0 9 * * *",
        "timeZone": "UTC", "scheduledAt": "2026-09-16T09:00:00.000Z",
    });
    assert_eq!(
        updated,
        json!({ "id": id, "updated": true, "record": retimed })
    );
    // 调用方看到的已经不是现在的记录
    assert_eq!(
        update_task(
            &host,
            json!({ "sessionId": "owner", "id": id, "expected": record, "prompt": "Other" })
        )
        .await,
        json!({ "id": id, "updated": false, "code": "schedule_conflict" })
    );
    assert_eq!(
        update_task(
            &host,
            json!({
                "sessionId": "owner", "id": id, "expected": retimed,
                "change": { "kind": "every", "every_seconds": 5 },
            })
        )
        .await,
        json!({ "code": "frequency_too_high", "message": "every_seconds must be at least 60." })
    );
    assert_eq!(
        update_task(
            &host,
            json!({ "sessionId": "other", "id": id, "expected": retimed, "title": "x" })
        )
        .await,
        json!({ "id": id, "updated": false, "code": "schedule_not_found" })
    );
}

// ── 暂停与恢复 ──────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn a_paused_task_is_not_delivered_nor_listed_and_resumes_from_the_resume_time() {
    let host = setup();
    let record = record_of(
        create_task(&host, json!({ "sessionId": "owner", "title": "Poll", "prompt": "Check", "every_seconds": 300 })).await,
    );
    let id = id_of(&record);
    assert_matches(
        &json!(host.schedule.pause("owner", &id).await.unwrap()),
        &json!({ "status": "paused" }),
    );
    assert_matches(
        &Value::from(catalog_json(&host.schedule)),
        &json!([{ "id": id, "status": "paused" }]),
    );
    assert!(host.schedule.list("owner").unwrap().is_empty());
    settle().await;
    advance(3_600_000).await;
    assert!(host.sessions.delivered().is_empty());

    // 暂停期间错过的十几次不补投；恢复后下一次是现在起五分钟
    let resumed = json!(host.schedule.resume("owner", &id).await.unwrap());
    assert_matches(
        &resumed,
        &json!({ "status": "active", "record": { "scheduledAt": "2026-09-16T01:05:00.000Z" } }),
    );
    settle().await;
    advance(300_000).await;
    assert_eq!(host.sessions.delivered().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_resumed_one_shot_keeps_its_original_time_and_is_delivered_at_once_when_past() {
    let host = setup();
    let record = record_of(
        create_task(
            &host,
            json!({ "sessionId": "owner", "title": "Once", "prompt": "Ping", "after_seconds": 60 }),
        )
        .await,
    );
    let id = id_of(&record);
    host.schedule.pause("owner", &id).await.unwrap();
    settle().await;
    advance(600_000).await;
    assert_matches(
        &json!(host.schedule.resume("owner", &id).await.unwrap()),
        &json!({ "status": "active", "record": { "scheduledAt": record["scheduledAt"] } }),
    );
    advance(0).await;
    assert_one_containing(&delivered_to(&host.sessions, "owner"), "Ping");
    assert_matches(
        &Value::from(catalog_json(&host.schedule)),
        &json!([{ "id": id, "status": "inactive" }]),
    );
}

#[tokio::test(start_paused = true)]
async fn an_ended_task_cannot_be_paused_or_resumed_and_a_wrong_binding_is_not_found() {
    let host = setup();
    let record = record_of(
        create_task(
            &host,
            json!({ "sessionId": "owner", "title": "Once", "prompt": "Ping", "after_seconds": 1 }),
        )
        .await,
    );
    let id = id_of(&record);
    settle().await;
    advance(1_000).await;
    assert_eq!(
        json!(host.schedule.pause("owner", &id).await.unwrap()),
        json!({ "id": id, "code": "schedule_ended" })
    );
    assert_eq!(
        json!(host.schedule.resume("owner", &id).await.unwrap()),
        json!({ "id": id, "code": "schedule_ended" })
    );
    assert_eq!(
        json!(host.schedule.pause("other", &id).await.unwrap()),
        json!({ "id": id, "code": "schedule_not_found" })
    );
}

#[tokio::test(start_paused = true)]
async fn a_paused_task_can_be_retimed_and_stays_paused() {
    let host = setup();
    let record = record_of(
        create_task(&host, json!({ "sessionId": "owner", "title": "Poll", "prompt": "Check", "every_seconds": 300 })).await,
    );
    let id = id_of(&record);
    host.schedule.pause("owner", &id).await.unwrap();
    let change = json!({ "kind": "every", "every_seconds": 600 });
    let outcome = host
        .schedule
        .update("owner", &id, &record, Some(&change), Content::default())
        .await
        .unwrap();
    assert_matches(
        &json!(outcome.into_result(&id)),
        &json!({ "updated": true, "record": { "everySeconds": 600 } }),
    );
    assert_matches(
        &Value::from(catalog_json(&host.schedule)),
        &json!([{ "status": "paused", "everySeconds": 600 }]),
    );
}

#[test]
fn resuming_recomputes_a_recurring_rule_from_the_resume_time_and_keeps_the_rule() {
    let now = ms("2026-09-16T10:30:00.000Z");
    let every = rules::create_every(
        "every",
        "x",
        3600.0,
        ms("2026-09-16T00:00:00.000Z"),
        "Every",
    )
    .unwrap();
    let mut expected = every.clone();
    expected.scheduled_at = "2026-09-16T11:30:00.000Z".into();
    assert_eq!(resumed_record(&every, now).unwrap(), expected);
    let daily = rules::create_daily(
        "daily",
        "x",
        &json!({ "time": "09:00:00", "time_zone": "Asia/Shanghai" }),
        ms("2026-09-10T00:00:00.000Z"),
        "Daily",
    )
    .unwrap();
    // 上海 18:30，下一个 09:00 是次日
    let mut expected = daily.clone();
    expected.scheduled_at = "2026-09-17T01:00:00.000Z".into();
    assert_eq!(resumed_record(&daily, now).unwrap(), expected);
}

// ── 立即运行 ────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn trigger_delivers_once_now_and_records_it_without_changing_the_next_run_or_status() {
    let host = setup();
    let record = record_of(
        create_task(
            &host,
            json!({
                "sessionId": "owner", "title": "Daily", "prompt": "Report",
                "daily": { "time": "09:00:00", "time_zone": "UTC" },
            }),
        )
        .await,
    );
    let id = id_of(&record);
    host.schedule.pause("owner", &id).await.unwrap();
    assert_eq!(
        json!(host.schedule.trigger("owner", &id).await.unwrap()),
        json!({ "id": id, "delivered": true })
    );
    assert_one_containing(&delivered_to(&host.sessions, "owner"), "Report");
    assert_matches(
        &Value::from(catalog_json(&host.schedule)),
        &json!([{ "id": id, "status": "paused", "scheduledAt": record["scheduledAt"] }]),
    );
    let message_id = host.sessions.delivered()[0].message_id.clone();
    assert_matches(
        &json!(
            host.schedule
                .history("owner", &id, &json!(10), None)
                .unwrap()
        ),
        &json!({
            "records": [{ "scheduledAt": "2026-09-16T00:00:00.000Z", "prompt": "Report", "messageId": message_id }],
        }),
    );
}

#[tokio::test(start_paused = true)]
async fn trigger_rejects_when_delivery_fails_leaving_the_task_unchanged_and_a_wrong_binding_is_not_found()
 {
    let host = setup();
    let record = record_of(
        create_task(&host, json!({ "sessionId": "owner", "title": "Daily", "prompt": "Report", "every_seconds": 600 })).await,
    );
    let id = id_of(&record);
    let mut failed = false;
    host.sessions.on_deliver(move |_| {
        if !failed {
            failed = true;
            anyhow::bail!("flush failed");
        }
        Ok(())
    });
    match host.schedule.trigger("owner", &id).await {
        Err(Failure::Internal(error)) => {
            assert!(format!("{error:#}").contains("flush failed"), "{error:#}")
        }
        other => panic!("expected the delivery failure, got {other:?}"),
    }
    assert_matches(
        &json!(
            host.schedule
                .history("owner", &id, &json!(10), None)
                .unwrap()
        ),
        &json!({ "records": [] }),
    );
    assert_eq!(
        json!(host.schedule.trigger("other", &id).await.unwrap()),
        json!({ "id": id, "code": "schedule_not_found" })
    );
}

// ── 转到另一个会话 ──────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn transfer_moves_every_task_with_its_status_and_later_deliveries_reach_the_new_session() {
    let host = setup();
    let create = |title: &str, prompt: &str, session: &str| json!({ "sessionId": session, "title": title, "prompt": prompt, "every_seconds": 300 });
    let kept = id_of(&record_of(
        create_task(&host, create("Poll", "Check", "old")).await,
    ));
    let paused = id_of(&record_of(
        create_task(&host, create("Paused", "Later", "old")).await,
    ));
    host.schedule.pause("old", &paused).await.unwrap();
    create_task(&host, create("Other", "x", "unrelated")).await;
    let mut changes = host.schedule.watch();
    changes.try_recv().unwrap();

    assert_eq!(
        json!(host.schedule.transfer("old", "new").await.unwrap()),
        json!({ "moved": 2 })
    );
    assert!(changes.try_recv().is_ok());
    let catalog = catalog_json(&host.schedule);
    let moved: Vec<(&str, &str)> = catalog
        .iter()
        .filter(|entry| entry["sessionId"] == "new")
        .map(|entry| {
            (
                entry["id"].as_str().unwrap(),
                entry["status"].as_str().unwrap(),
            )
        })
        .collect();
    assert!(moved.contains(&(kept.as_str(), "active")), "{moved:?}");
    assert!(moved.contains(&(paused.as_str(), "paused")), "{moved:?}");
    assert!(!catalog.iter().any(|entry| entry["sessionId"] == "old"));

    // 只有接替的会话还在（0.12 的 resolveAgent 对别的会话报 archived）
    host.sessions.set_missing("old");
    host.sessions.set_missing("unrelated");
    settle().await;
    advance(300_000).await;
    assert!(
        host.sessions
            .resolved
            .lock()
            .unwrap()
            .contains(&"new".to_owned())
    );
    assert_one_containing(&delivered_to(&host.sessions, "new"), "Check");
}

#[tokio::test(start_paused = true)]
async fn transfer_to_a_subagent_session_is_refused_and_moves_nothing() {
    let host = setup();
    host.sessions.set_delegated("child");
    create_task(
        &host,
        json!({ "sessionId": "old", "title": "Poll", "prompt": "Check", "every_seconds": 300 }),
    )
    .await;
    assert_matches(
        &json!(host.schedule.transfer("old", "child").await.unwrap()),
        &json!({ "code": "subagent_session" }),
    );
    assert_matches(
        &Value::from(catalog_json(&host.schedule)),
        &json!([{ "sessionId": "old" }]),
    );
}

// ── 归档会话 ────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn paused_tasks_count_as_session_activity_and_are_removed_on_stop_while_ended_ones_stay() {
    let host = setup();
    let ended = id_of(&record_of(
        create_task(
            &host,
            json!({ "sessionId": "owner", "title": "Ended", "prompt": "x", "after_seconds": 1 }),
        )
        .await,
    ));
    settle().await;
    advance(1_000).await;
    let paused = id_of(&record_of(
        create_task(
            &host,
            json!({ "sessionId": "owner", "title": "Paused", "prompt": "x", "every_seconds": 300 }),
        )
        .await,
    ));
    host.schedule.pause("owner", &paused).await.unwrap();
    // 会话活动里的 schedule 一项：`[{ kind: 'schedule', items: [{ id, label }] }]`，id 与标题取自这些记录
    let items: Vec<Value> = host
        .schedule
        .unfinished("owner")
        .unwrap()
        .iter()
        .map(|record| json!({ "id": record.id, "label": record.title }))
        .collect();
    assert_eq!(items, vec![json!({ "id": paused, "label": "Paused" })]);
    host.schedule.stop_session_tasks("owner").await.unwrap();
    let remaining: Vec<Value> = catalog_json(&host.schedule)
        .into_iter()
        .map(|entry| entry["id"].clone())
        .collect();
    assert_eq!(remaining, vec![json!(ended)]);
}

// ── 系统睡眠 ────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn after_a_sleep_a_due_task_is_delivered_within_a_minute_and_checks_before_it_only_read_the_clock()
 {
    let host = setup();
    create_task(
        &host,
        json!({ "sessionId": "owner", "title": "Hourly", "prompt": "Tick", "after_seconds": 3600 }),
    )
    .await;
    settle().await;
    for _ in 0..10 {
        advance(WAKE_CHECK_INTERVAL_MS as u64).await;
    }
    assert!(host.sessions.resolved.lock().unwrap().is_empty());
    // 睡眠：墙钟前进两小时，单调时钟（tokio 的时间）不动
    host.clock.jump(7_200_000);
    advance(WAKE_CHECK_INTERVAL_MS as u64).await;
    assert_one_containing(&delivered_to(&host.sessions, "owner"), "Tick");
}

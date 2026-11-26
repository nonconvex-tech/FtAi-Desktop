//! 由 0.12 的 `packages/plugins/schedule/tests/domain-restart.test.ts` 与 `update-restart.test.ts` 翻译：任务存储关掉再
//! 打开之后，绑定的会话、记录（时区别名与钉住的目标原样）、状态、最后一次投递与发送记录都不变，删掉的不再出现；存下的
//! 任务的严格解码（`scheduleTaskSchema`）；修改时间之后重启，文件内容与发送记录不变，等价的修改不写文件。期望值照抄 0.12。
//!
//! 与 0.12 写法不同的地方：
//! - 0.12 经存储域（JSON 后端或内存后端）读写，Rust 直接用 `Store`；「重新打开」就是在同一个目录上再 `Store::open`。
//!   比对按 `Task::to_json()`（存下的样子）对 0.12 的对象字面量。
//! - `scheduleTaskSchema.parse`/`safeParse` 换成 `Task::decode`。0.12 内存后端上的版本戳（`pool.versions`）换成文件内容
//!   不变。打开时拒绝坏任务的用例另外断言失败出在解码（`stored task "broken" is invalid`），免得被键与 id 不一致的检查
//!   顶替。
//! - update-restart 的两个用例经服务（`support::open`），重启是停下旧的、在同一个目录上打开新的；`resolve`、`flush` 没被
//!   调用换成假会话的 `resolve` 与 `deliver` 没被调用。
//!
//! 全部用例都翻了。
mod support;

use std::path::Path;

use ftai_plugin_schedule::rules::{
    self, RecurringOccurrence, Rule, resolve_every, resolve_recurring,
};
use ftai_plugin_schedule::service::{Clock, Schedule};
use ftai_plugin_schedule::store::{Store, Task};
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::update::Content;
use serde_json::{Value, json};
use support::{FakeSessions, TestClock, catalog_json, open, settle, storages};
use tokio::sync::mpsc::UnboundedReceiver;

/// `Date.parse`：规范的 UTC 时刻，毫秒可以省略。
fn ms(text: &str) -> i64 {
    let canonical = if text.len() == 20 {
        format!("{}.000Z", &text[..19])
    } else {
        text.to_owned()
    };
    parse_canonical_instant(&canonical).unwrap_or_else(|| panic!("not a canonical instant: {text}"))
}

/// 0.12 的 `{ ...base, ...extra }`。
fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

/// 0.12 的 `{ ...base, [key]: undefined }`：去掉这个键。
fn without(mut base: Value, key: &str) -> Value {
    base.as_object_mut().unwrap().remove(key);
    base
}

fn decode(task: &Value) -> Task {
    Task::decode(task).unwrap_or_else(|error| panic!("{task} must decode: {error:#}"))
}

#[track_caller]
fn assert_rejected(task: &Value) {
    assert!(Task::decode(task).is_err(), "{task} must not decode");
}

fn occurrence(at: &str, next: Option<&str>) -> RecurringOccurrence {
    RecurringOccurrence {
        occurrence_at: at.to_owned(),
        next_scheduled_at: next.map(str::to_owned),
    }
}

/// 照 0.12 的格式直接写存储文件（`dir` 是存储目录）。
fn write_table(dir: &Path, tasks: Value) {
    std::fs::create_dir_all(dir).unwrap();
    let document = json!({
        "unit": { "name": "schedule", "version": 1 },
        "global": null,
        "tables": { "tasks": tasks },
    });
    let text = format!("{}\n", serde_json::to_string_pretty(&document).unwrap());
    std::fs::write(dir.join("schedule.json"), text).unwrap();
}

// ── domain-restart.test.ts ──────────────────────────────────────────────────

#[test]
fn v1_run_options_omit_disabled_values_and_round_trip_enabled_values() {
    let legacy = json!({ "sessionId": "main", "record": {
        "id": "daily", "kind": "every", "title": "Report", "prompt": "Summarize",
        "everySeconds": 60, "scheduledAt": "2026-09-16T00:01:00.000Z"
    }, "status": "active" });
    assert_eq!(decode(&legacy).to_json().to_string(), legacy.to_string());
    assert_eq!(
        decode(&with(
            legacy.clone(),
            json!({"newChatPerRun": false, "archiveSuccessfulRuns": true})
        ))
        .to_json()
        .to_string(),
        legacy.to_string()
    );
    let enabled = with(
        legacy.clone(),
        json!({"newChatPerRun": true, "archiveSuccessfulRuns": true}),
    );
    assert_eq!(decode(&enabled).to_json(), enabled);
    assert_rejected(&with(legacy, json!({"newChatPerRun": "yes"})));
}

#[test]
fn reopens_persisted_task_bindings_and_coalesces_an_overdue_recurring_schedule() {
    let root = tempfile::tempdir().unwrap();
    let created_at = ms("2026-09-16T00:00:00Z");
    let record = rules::create_every(
        "persisted",
        "Check progress",
        300.0,
        created_at,
        "Check progress",
    )
    .unwrap();
    let task = json!({ "sessionId": "cold-session", "record": record, "status": "active" });
    Store::open(root.path())
        .unwrap()
        .put(&decode(&task))
        .unwrap();
    let second = Store::open(root.path()).unwrap();
    let stored = second
        .get(&record.id)
        .unwrap()
        .expect("the task survives reopening");
    assert_eq!(stored.to_json(), task);
    let Rule::Every { every_seconds } = stored.record.rule else {
        panic!("Expected recurring task");
    };
    assert_eq!(
        resolve_every(
            every_seconds,
            &stored.record.scheduled_at,
            created_at + 3_600_000
        )
        .unwrap(),
        occurrence("2026-09-16T01:00:00.000Z", Some("2026-09-16T01:05:00.000Z"))
    );
    second.delete(&record.id).unwrap();
    let third = Store::open(root.path()).unwrap();
    assert_eq!(third.tasks().unwrap(), vec![]);
}

#[test]
fn retains_an_ended_task_and_receipt_in_json_storage_until_explicit_deletion() {
    let root = tempfile::tempdir().unwrap();
    let record = rules::create_after(
        "ended",
        "Delivered",
        1.0,
        ms("2026-09-16T00:00:00Z"),
        "Delivered",
    )
    .unwrap();
    let task = json!({
        "sessionId": "original", "record": record, "status": "inactive",
        "lastDelivery": {
            "scheduledAt": record.scheduled_at, "deliveredAt": "2026-09-16T00:00:02.000Z",
            "messageId": "delivered-message",
        },
        "deliveryHistory": { "earlierRecordsUnavailable": false, "records": [{
            "scheduledAt": record.scheduled_at, "deliveredAt": "2026-09-16T00:00:02.000Z",
            "messageId": "delivered-message", "prompt": "Delivered",
        }] },
    });
    Store::open(root.path())
        .unwrap()
        .put(&decode(&task))
        .unwrap();
    let second = Store::open(root.path()).unwrap();
    assert_eq!(second.get(&record.id).unwrap().unwrap().to_json(), task);
    second.delete(&record.id).unwrap();
    let third = Store::open(root.path()).unwrap();
    assert_eq!(third.tasks().unwrap(), vec![]);
}

#[test]
fn reopens_active_and_ended_daily_tasks_with_their_rules_and_receipts_alongside_all_three_existing_kinds()
 {
    let root = tempfile::tempdir().unwrap();
    let created_at = ms("2026-09-16T00:00:00.000Z");
    let daily = rules::create_daily(
        "daily-active",
        "Daily check",
        &json!({ "time": "08:30:00.125", "time_zone": "Asia/Shanghai" }),
        created_at,
        "Daily check",
    )
    .unwrap();
    let ended = rules::create_daily(
        "daily-ended",
        "Final daily",
        &json!({ "time": "23:59:59.999", "time_zone": "UTC" }),
        ms("9999-12-31T00:00:00.000Z"),
        "Final daily",
    )
    .unwrap();
    let after = rules::create_after("old-after", "Delay", 60.0, created_at, "Delay").unwrap();
    let at = rules::create_at(
        "old-at",
        "Absolute",
        &json!("2026-09-16T01:00:00Z"),
        created_at,
        "Absolute",
    )
    .unwrap();
    let every =
        rules::create_every("old-every", "Fixed rate", 300.0, created_at, "Fixed rate").unwrap();
    let tasks = [
        json!({
            "sessionId": "daily-session", "status": "active", "record": daily,
            "lastDelivery": {
                "scheduledAt": "2026-09-15T00:30:00.125Z", "deliveredAt": "2026-09-15T00:30:02.000Z",
                "messageId": "previous-daily",
            },
        }),
        json!({
            "sessionId": "ended-session", "status": "inactive", "record": ended,
            "lastDelivery": {
                "scheduledAt": "9999-12-31T23:59:59.999Z", "deliveredAt": "9999-12-31T23:59:59.999Z",
                "messageId": "final-daily",
            },
        }),
        json!({ "sessionId": "after-session", "status": "active", "record": after }),
        json!({ "sessionId": "at-session", "status": "active", "record": at }),
        json!({ "sessionId": "every-session", "status": "active", "record": every }),
    ];
    let first = Store::open(root.path()).unwrap();
    for task in &tasks {
        first.put(&decode(task)).unwrap();
    }
    let second = Store::open(root.path()).unwrap();
    assert_eq!(second.tasks().unwrap().len(), tasks.len());
    for task in &tasks {
        let id = task["record"]["id"].as_str().unwrap();
        assert_eq!(second.get(id).unwrap().unwrap().to_json(), *task);
    }
    let stored = second.get(&daily.id).unwrap().unwrap();
    assert_eq!(stored.record.kind(), "daily", "Expected daily task");
    assert_eq!(
        resolve_recurring(&stored.record, ms("2026-09-18T02:00:00.000Z")).unwrap(),
        occurrence("2026-09-18T00:30:00.125Z", Some("2026-09-19T00:30:00.125Z"))
    );
    // 算下一次不改存下的任务
    assert_eq!(second.get(&daily.id).unwrap().unwrap().to_json(), tasks[0]);
}

#[test]
fn preserves_a_stored_daily_zone_alias_and_pinned_utc_target_across_json_reopen() {
    let root = tempfile::tempdir().unwrap();
    let task = json!({
        "sessionId": "alias-session", "status": "active",
        "record": {
            "id": "daily-alias", "kind": "daily", "title": "Preserve stored rule", "prompt": "Preserve stored rule",
            // 存下的目标不必与现在的时区库按规则算出的一致
            "time": "09:00:00.000", "timeZone": "US/Eastern", "scheduledAt": "2026-09-16T14:00:00.000Z",
        },
        "lastDelivery": {
            "scheduledAt": "2026-09-15T14:00:00.000Z", "deliveredAt": "2026-09-15T14:00:03.000Z",
            "messageId": "alias-receipt",
        },
    });
    Store::open(root.path())
        .unwrap()
        .put(&decode(&task))
        .unwrap();
    let second = Store::open(root.path()).unwrap();
    assert_eq!(second.get("daily-alias").unwrap().unwrap().to_json(), task);
    drop(second);
    let third = Store::open(root.path()).unwrap();
    assert_eq!(third.get("daily-alias").unwrap().unwrap().to_json(), task);
}

#[test]
fn reopens_a_weekly_task_with_its_stored_zone_alias_weekday_set_receipts_and_history() {
    let root = tempfile::tempdir().unwrap();
    let task = json!({
        "sessionId": "weekly-session", "status": "active",
        "record": {
            "id": "weekly-alias", "kind": "weekly", "title": "Weekly check", "prompt": "Weekly check",
            // 存下的目标不必与现在的时区库按规则算出的一致
            "time": "08:30:00.125", "timeZone": "US/Eastern", "weekdays": [1, 5],
            "scheduledAt": "2026-09-18T12:30:00.125Z",
        },
        "lastDelivery": {
            "scheduledAt": "2026-09-14T12:30:00.125Z", "deliveredAt": "2026-09-14T12:30:02.000Z",
            "messageId": "previous-weekly",
        },
        "deliveryHistory": {
            "earlierRecordsUnavailable": false,
            "records": [{
                "scheduledAt": "2026-09-14T12:30:00.125Z", "deliveredAt": "2026-09-14T12:30:02.000Z",
                "messageId": "previous-weekly", "prompt": "Weekly check",
            }],
        },
    });
    Store::open(root.path())
        .unwrap()
        .put(&decode(&task))
        .unwrap();
    let second = Store::open(root.path()).unwrap();
    assert_eq!(second.get("weekly-alias").unwrap().unwrap().to_json(), task);
    let stored = second.get("weekly-alias").unwrap().unwrap();
    let Rule::Weekly {
        time_zone,
        weekdays,
        ..
    } = &stored.record.rule
    else {
        panic!("Expected weekly task");
    };
    assert_eq!(time_zone, "US/Eastern");
    assert_eq!(weekdays, &vec![1, 5]);
    assert_eq!(stored.record.scheduled_at, "2026-09-18T12:30:00.125Z");
    assert_eq!(
        resolve_recurring(&stored.record, ms("2026-09-18T13:00:00.000Z")).unwrap(),
        occurrence(
            &stored.record.scheduled_at,
            Some("2026-09-21T12:30:00.125Z")
        )
    );
    drop(second);
    let third = Store::open(root.path()).unwrap();
    assert_eq!(third.get("weekly-alias").unwrap().unwrap().to_json(), task);
}

#[test]
fn opens_old_version_1_tasks_without_status_as_active_without_changing_the_stored_version() {
    let root = tempfile::tempdir().unwrap();
    let record = rules::create_after(
        "legacy-task",
        "Pending",
        1.0,
        ms("2026-09-16T00:00:00Z"),
        "Pending",
    )
    .unwrap();
    write_table(
        root.path(),
        json!({ "legacy-task": { "sessionId": "original", "record": record } }),
    );
    let file = root.path().join("schedule.json");
    let before = std::fs::read_to_string(&file).unwrap();
    let store = Store::open(root.path()).unwrap();
    assert_eq!(
        store.get(&record.id).unwrap().unwrap().to_json(),
        json!({ "sessionId": "original", "record": record, "status": "active" })
    );
    // 打开不改写文件，版本仍是 1
    assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
}

fn validation_record() -> Value {
    json!(
        rules::create_after(
            "validation",
            "Validate",
            1.0,
            ms("2026-09-16T00:00:00Z"),
            "Validate"
        )
        .unwrap()
    )
}

fn validation_receipt(record: &Value) -> Value {
    json!({
        "scheduledAt": record["scheduledAt"], "deliveredAt": "2026-09-16T00:00:02.000Z", "messageId": "receipt-message",
    })
}

#[test]
fn accepts_retained_statuses_and_optional_rigorously_decoded_delivery_receipts() {
    let record = validation_record();
    let last_delivery = validation_receipt(&record);
    assert_eq!(
        decode(&json!({ "sessionId": "cold", "record": record })).to_json(),
        json!({ "sessionId": "cold", "record": record, "status": "active" })
    );
    for status in ["active", "inactive"] {
        let task = json!({ "sessionId": "cold", "record": record, "status": status, "lastDelivery": last_delivery });
        assert_eq!(decode(&task).to_json(), task);
    }
}

#[test]
fn rejects_malformed_stored_delivery_receipts() {
    let record = validation_record();
    let last_delivery = validation_receipt(&record);
    for receipt in [
        json!(null),
        json!([]),
        json!({}),
        without(last_delivery.clone(), "scheduledAt"),
        without(last_delivery.clone(), "deliveredAt"),
        without(last_delivery.clone(), "messageId"),
        with(last_delivery.clone(), json!({ "messageId": "" })),
        with(last_delivery.clone(), json!({ "messageId": "  " })),
        with(last_delivery.clone(), json!({ "messageId": " message" })),
        with(last_delivery.clone(), json!({ "messageId": 42 })),
        with(last_delivery.clone(), json!({ "completion": "done" })),
    ] {
        assert_rejected(&json!({ "sessionId": "cold", "record": record, "lastDelivery": receipt }));
    }
}

#[test]
fn rejects_noncanonical_or_nonexistent_receipt_instants() {
    let record = validation_record();
    let last_delivery = validation_receipt(&record);
    for instant in [
        "2026-09-16T00:00:02Z",
        "2026-09-16T00:00:02.000+00:00",
        "2026-09-16",
        "invalid",
        "0000-01-01T00:00:00.000Z",
        "+010000-01-01T00:00:00.000Z",
        "2026-02-29T00:00:00.000Z",
        "2026-04-31T00:00:00.000Z",
        "2026-09-16T24:00:00.000Z",
        "2026-09-16T00:00:60.000Z",
    ] {
        for key in ["scheduledAt", "deliveredAt"] {
            let receipt = with(last_delivery.clone(), json!({ key: instant }));
            assert_rejected(
                &json!({ "sessionId": "cold", "record": record, "lastDelivery": receipt }),
            );
        }
    }
}

#[test]
fn requires_a_latest_receipt_for_nonempty_saved_history_and_accepts_empty_known_history() {
    let record = validation_record();
    let last_delivery = validation_receipt(&record);
    let delivery_history =
        json!({ "records": [last_delivery], "earlierRecordsUnavailable": false });
    assert_rejected(
        &json!({ "sessionId": "cold", "record": record, "deliveryHistory": delivery_history }),
    );
    let empty = json!({ "records": [], "earlierRecordsUnavailable": false });
    assert_eq!(
        decode(&json!({ "sessionId": "cold", "record": record, "deliveryHistory": empty }))
            .to_json(),
        json!({ "sessionId": "cold", "record": record, "status": "active", "deliveryHistory": empty })
    );
}

#[test]
fn accepts_append_ordered_history_despite_scheduled_and_delivered_wall_clock_rollback() {
    let record = validation_record();
    let last_delivery = validation_receipt(&record);
    let earlier = with(
        last_delivery.clone(),
        json!({
            "scheduledAt": "2026-09-17T00:00:00.000Z", "deliveredAt": "2026-09-18T00:00:00.000Z",
            "messageId": "earlier",
        }),
    );
    let task = json!({
        "sessionId": "cold", "record": record, "status": "inactive", "lastDelivery": last_delivery,
        "deliveryHistory": {
            "records": [earlier, with(last_delivery.clone(), json!({ "prompt": "Sent prompt" }))],
            "earlierRecordsUnavailable": true,
        },
    });
    assert_eq!(decode(&task).to_json(), task);
}

#[test]
fn rejects_malformed_persisted_schedule_values_rather_than_opening_a_partial_task() {
    let record = validation_record();
    assert_rejected(&json!({ "sessionId": "cold", "record": { "id": "invalid" } }));
    assert_rejected(&json!({ "sessionId": "", "record": {} }));
    assert_rejected(&json!({ "sessionId": "cold", "record": record, "status": "completed" }));
    assert_rejected(&json!({ "sessionId": "cold", "record": record, "status": null }));
}

fn daily_record() -> Value {
    json!({
        "id": "daily-validation", "kind": "daily", "title": "Validate daily", "prompt": "Validate daily",
        "time": "08:30:00.125", "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-16T00:30:00.125Z",
    })
}

/// 存下的每日记录按 `change` 改过之后不能解码（先确认没改的能解码，失败才是改动引起的）。
#[track_caller]
fn assert_daily_rejected(record: Value) {
    decode(&json!({ "sessionId": "cold", "record": daily_record() }));
    assert_rejected(&json!({ "sessionId": "cold", "record": record }));
}

#[test]
fn rejects_a_stored_daily_record_missing_any_field() {
    for key in [
        "id",
        "kind",
        "title",
        "prompt",
        "time",
        "timeZone",
        "scheduledAt",
    ] {
        assert_daily_rejected(without(daily_record(), key));
    }
}

#[test]
fn rejects_malformed_or_extra_durable_daily_fields() {
    let changed = |fields: Value| with(daily_record(), fields);
    for record in [
        changed(json!({ "id": "" })),
        changed(json!({ "id": " daily" })),
        changed(json!({ "title": "" })),
        changed(json!({ "title": " untrimmed" })),
        changed(json!({ "prompt": "" })),
        changed(json!({ "prompt": " untrimmed" })),
        changed(json!({ "time": null })),
        changed(json!({ "time": 830 })),
        changed(json!({ "timeZone": null })),
        changed(json!({ "timeZone": 8 })),
        without(daily_record(), "scheduledAt"),
        changed(json!({ "scheduledAt": "2026-09-16T00:30:00Z" })),
        changed(json!({ "scheduledAt": "2026-02-30T00:30:00.125Z" })),
        changed(json!({ "scheduledAt": "+010000-01-01T00:00:00.000Z" })),
        changed(json!({ "everySeconds": 300 })),
        changed(json!({ "time_zone": "Asia/Shanghai" })),
        changed(json!({ "date": "2026-09-16" })),
    ] {
        assert_daily_rejected(record);
    }
}

#[test]
fn rejects_a_noncanonical_or_nonexistent_stored_daily_time() {
    for time in [
        "",
        "08:30",
        "8:30:00.125",
        "08:30:00",
        "08:30:00.1",
        "08:30:00.12",
        "08:30:00.1234",
        "24:00:00.000",
        "08:60:00.000",
        "08:30:60.000",
        "08:30:00.000Z",
        " 08:30:00.125",
    ] {
        assert_daily_rejected(with(daily_record(), json!({ "time": time })));
    }
}

#[test]
fn rejects_an_invalid_stored_daily_zone() {
    for time_zone in ["", "UTC ", " Asia/Shanghai", "Not/A_Zone", "+08:00", "CST"] {
        assert_daily_rejected(with(daily_record(), json!({ "timeZone": time_zone })));
    }
}

#[test]
fn rejects_an_invalid_durable_task_while_opening_the_domain() {
    for invalid_record in [
        json!({}),
        // 标题出现之前写下的、别处都合法的记录：打开时整张表都拒绝
        without(daily_record(), "title"),
        with(daily_record(), json!({ "time": "24:00:00.000" })),
        with(daily_record(), json!({ "timeZone": "Not/A_Zone" })),
        with(daily_record(), json!({ "time_zone": "Asia/Shanghai" })),
    ] {
        let root = tempfile::tempdir().unwrap();
        write_table(
            root.path(),
            json!({ "broken": { "sessionId": "cold", "record": invalid_record } }),
        );
        let error = Store::open(root.path())
            .err()
            .expect("an invalid task must not open");
        let message = format!("{error:#}");
        assert!(
            message.contains("stored task \"broken\" is invalid"),
            "{invalid_record}: {message}"
        );
    }
}

// ── update-restart.test.ts ──────────────────────────────────────────────────

const UPDATE_START: &str = "2026-09-16T00:00:00.000Z";

/// 服务装载前写进存储的任务（0.12 经 JSON 存储写）。
fn seed(home: &Path, task: &Value) {
    Store::open(&storages(home))
        .unwrap()
        .put(&decode(task))
        .unwrap();
}

fn file_text(home: &Path) -> String {
    std::fs::read_to_string(storages(home).join("schedule.json")).unwrap()
}

fn watch(schedule: &Schedule) -> UnboundedReceiver<()> {
    let mut changes = schedule.watch();
    changes
        .try_recv()
        .expect("watch pushes once on subscription");
    changes
}

fn changes(receiver: &mut UnboundedReceiver<()>) -> usize {
    std::iter::from_fn(|| receiver.try_recv().ok()).count()
}

fn untouched(sessions: &FakeSessions) -> bool {
    sessions.resolved.lock().unwrap().is_empty() && sessions.delivered().is_empty()
}

async fn update(schedule: &Schedule, session_id: &str, expected: &Value, change: &Value) -> Value {
    let id = expected["id"].as_str().unwrap();
    json!(
        schedule
            .update(session_id, id, expected, Some(change), Content::default())
            .await
            .unwrap()
            .into_result(id)
    )
}

#[tokio::test(start_paused = true)]
async fn persists_same_id_daily_edits_with_and_without_saved_history_without_session_activation() {
    for with_history in [true, false] {
        let home = tempfile::tempdir().unwrap();
        let clock = TestClock::at(UPDATE_START);
        let session = "cold-original";
        let id = "daily-stable-id";
        let record = json!(
            rules::create_daily(
                id,
                "Retained exact prompt\nsecond line",
                &json!({ "time": "09:00:00.250", "time_zone": "UTC" }),
                ms(UPDATE_START),
                "Retained exact prompt",
            )
            .unwrap()
        );
        let last_delivery = json!({
            "scheduledAt": "2026-09-15T09:00:00.250Z", "deliveredAt": "2026-09-15T09:00:01.333Z", "messageId": "saved",
        });
        let mut task = json!({ "sessionId": session, "record": record, "status": "active", "lastDelivery": last_delivery });
        if with_history {
            task["deliveryHistory"] = json!({
                "earlierRecordsUnavailable": false,
                "records": [with(last_delivery.clone(), json!({ "prompt": record["prompt"] }))],
            });
        }
        seed(home.path(), &task);
        let first_sessions = FakeSessions::new();
        let first = open(home.path(), clock.clone(), first_sessions.clone());
        let change = json!({ "kind": "daily", "daily": { "time": "10:00:00.125", "time_zone": "Asia/Shanghai" } });
        let result = update(&first, session, &record, &change).await;
        let updated = with(
            record.clone(),
            json!({ "time": "10:00:00.125", "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-16T02:00:00.125Z" }),
        );
        assert_eq!(
            result,
            json!({ "id": id, "updated": true, "record": updated }),
            "{with_history}"
        );
        let bytes = file_text(home.path());
        assert_eq!(
            serde_json::from_str::<Value>(&bytes).unwrap(),
            json!({
                "unit": { "name": "schedule", "version": 1 },
                "global": null,
                "tables": { "tasks": { id: with(task.clone(), json!({ "record": updated })) } },
            }),
            "{with_history}"
        );
        settle().await;
        assert!(untouched(&first_sessions), "{with_history}");

        first.stop();
        let second_sessions = FakeSessions::new();
        let second = open(home.path(), clock.clone(), second_sessions.clone());
        assert_eq!(
            json!(second.list(session).unwrap()),
            json!([updated]),
            "{with_history}"
        );
        assert_eq!(
            catalog_json(&second),
            vec![with(
                updated.clone(),
                json!({ "sessionId": session, "status": "active", "lastDelivery": last_delivery }),
            )],
            "{with_history}"
        );
        let records = if with_history {
            json!([with(
                last_delivery.clone(),
                json!({ "prompt": record["prompt"] })
            )])
        } else {
            json!([last_delivery])
        };
        assert_eq!(
            json!(second.history(session, id, &json!(100), None).unwrap()),
            json!({
                "id": id, "records": records, "earlierRecordsUnavailable": !with_history,
                "earlierRecordsPruned": false, "retention": { "days": 30, "records": 200 },
            }),
            "{with_history}"
        );
        let mut changed = watch(&second);
        clock.jump(ms("2026-09-16T01:00:00Z") - clock.now());
        assert_eq!(
            update(&second, session, &updated, &change).await,
            json!({ "id": id, "updated": false, "record": updated }),
            "{with_history}"
        );
        assert_eq!(changes(&mut changed), 0, "{with_history}");
        assert_eq!(file_text(home.path()), bytes, "{with_history}");
        settle().await;
        assert!(untouched(&second_sessions), "{with_history}");
        second.stop();
        settle().await;
        assert_eq!(file_text(home.path()), bytes, "{with_history}");
    }
}

#[tokio::test(start_paused = true)]
async fn keeps_stored_iana_alias_spelling_and_a_pinned_millisecond_target_byte_identical_on_a_daily_no_op()
 {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(UPDATE_START);
    let session = "alias-session";
    let record = json!({
        "id": "alias", "kind": "daily", "title": "Pinned target", "prompt": "Pinned target", "time": "09:00:00.100",
        "timeZone": "US/Eastern", "scheduledAt": "2026-09-16T14:00:00.321Z",
    });
    seed(
        home.path(),
        &json!({ "sessionId": session, "status": "active", "record": record }),
    );
    let bytes = file_text(home.path());
    let schedule = open(home.path(), clock.clone(), FakeSessions::new());
    let mut changed = watch(&schedule);
    assert_eq!(
        update(
            &schedule,
            session,
            &record,
            &json!({ "kind": "daily", "daily": { "time": "09:00:00.1", "time_zone": "America/New_York" } }),
        )
        .await,
        json!({ "id": "alias", "updated": false, "record": record })
    );
    assert_eq!(file_text(home.path()), bytes);
    assert_eq!(changes(&mut changed), 0);
    schedule.stop();
    let restarted = open(home.path(), clock, FakeSessions::new());
    assert_eq!(json!(restarted.list(session).unwrap()), json!([record]));
    assert_eq!(file_text(home.path()), bytes);
}

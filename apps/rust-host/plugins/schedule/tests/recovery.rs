//! 由 0.12 的 `packages/plugins/schedule/tests/recovery.test.ts` 逐例翻译：启动时读真实的任务文件，坏了不藏、不改写。
//!
//! 对应关系：0.12 的插件启动在打开存储域时失败（`harness` 被拒绝、服务与工具都不注册）；Rust 插件启动的第一步是
//! [`Store::open`]，失败时插件起不来，所以这里直接看它。0.12 的存储错误码（`malformed-medium`、`version-mismatch`、
//! `invalid-record`）在 Rust 里没有，改为看错误说明里的原因。0.12 测试的会话默认取不到（harness 的 `resolveAgent` 抛
//! `missing Session`），这里需要时用 `set_missing` 对上。
//!
//! 没翻的：
//! - 启动失败后 `ctx.get('schedule')`、`facility.get('schedule')`、`ctx.tools.get('schedule_create')` 都没有：插件级的注册，
//!   要整套 Agent 核心；Rust 在打开存储之前什么也不注册。
//! - `returns the durable %s result when an ancestor unloads before dispatch admission` 里祖先插件卸载、
//!   `agents.withoutInitiator` 拒绝与 `logger.warn` 的部分：Rust 没有对应物。只翻了结果：改动返回之后立即停下，存下的
//!   与返回的一致，之后不再投递。
//! - `supports explicit initialization of a directly constructed service`：cordis 的服务要显式 `init`；Rust 的
//!   `Schedule::new` 就是直接构造，每个测试都这样建服务。
//! - `logs startup dispatch admission failure without rejecting initialized storage`、`does not start dispatch when storage
//!   opens after its owner begins unloading`：注入的是 `withoutInitiator` 与插件卸载的时机，断言 `logger.warn`，Rust 没有。
mod support;

use std::path::Path;

use ftai_plugin_schedule::store::Store;
use serde_json::{Value, json};
use support::{FakeSessions, TestClock, advance, catalog_json, open, settle, storages, stored};

const NOW: &str = "2026-09-16T00:00:00.000Z";

/// 0.12 测试里的 `encoded`：存储域文件的内容。
fn encoded(tasks: Value, version: u64) -> String {
    let document = json!({ "unit": { "name": "schedule", "version": version }, "global": null, "tables": { "tasks": tasks } });
    format!("{}\n", serde_json::to_string_pretty(&document).unwrap())
}

fn store_path(home: &Path) -> std::path::PathBuf {
    storages(home).join("schedule.json")
}

fn write_store(home: &Path, text: &str) {
    std::fs::create_dir_all(storages(home)).unwrap();
    std::fs::write(store_path(home), text).unwrap();
}

fn read_store(home: &Path) -> String {
    std::fs::read_to_string(store_path(home)).unwrap()
}

/// 到期的旧任务：没有 `status`（读出来是 active）。
fn old_task() -> Value {
    json!({
        "sessionId": "original",
        "record": {
            "id": "a-good", "kind": "after", "title": "Old due reminder", "prompt": "Old due reminder", "afterSeconds": 60,
            "scheduledAt": "2026-09-15T23:59:59.000Z",
        },
    })
}

/// 投递过、结束了的旧任务：只有最后一次投递，没有发送记录。
fn repaired_task() -> Value {
    json!({
        "sessionId": "original", "status": "inactive",
        "record": {
            "id": "z-broken", "kind": "at", "title": "Retained receipt", "prompt": "Retained receipt",
            "scheduledAt": "2026-09-15T20:00:00.000Z",
        },
        "lastDelivery": {
            "scheduledAt": "2026-09-15T20:00:00.000Z", "deliveredAt": "2026-09-15T20:00:01.000Z", "messageId": "original-message",
        },
    })
}

/// `{ ...base, ...extra }`。
fn merged(base: Value, extra: Value) -> Value {
    let mut object = base.as_object().unwrap().clone();
    object.extend(extra.as_object().unwrap().clone());
    Value::Object(object)
}

/// 坏掉的文件让整个任务域打不开、不被改写；修好之后照常打开。
async fn rejects_then_recovers(broken: &str, cause: &str) {
    let home = tempfile::tempdir().unwrap();
    write_store(home.path(), broken);
    let error = Store::open(&storages(home.path()))
        .err()
        .expect("the broken task domain must not open");
    assert!(format!("{error:#}").contains(cause), "{error:#}");
    assert_eq!(read_store(home.path()), broken);

    let repaired = encoded(
        json!({ "a-good": old_task(), "z-broken": repaired_task() }),
        1,
    );
    write_store(home.path(), &repaired);
    let restored = Store::open(&storages(home.path())).unwrap();
    assert_eq!(
        restored.get("a-good").unwrap().unwrap().to_json(),
        merged(old_task(), json!({ "status": "active" }))
    );
    assert_eq!(
        restored.get("z-broken").unwrap().unwrap().to_json(),
        repaired_task()
    );
    drop(restored);
    let sessions = FakeSessions::new();
    sessions.set_missing("original");
    let schedule = open(home.path(), TestClock::at(NOW), sessions);
    settle().await;
    assert_eq!(catalog_json(&schedule).len(), 2);
    assert_eq!(read_store(home.path()), repaired);
}

#[tokio::test(start_paused = true)]
async fn a_malformed_task_file_rejects_the_whole_domain_and_recovers_after_repair() {
    rejects_then_recovers("{broken json", "not valid JSON").await;
}

#[tokio::test(start_paused = true)]
async fn a_task_file_of_another_version_rejects_the_whole_domain_and_recovers_after_repair() {
    let broken = encoded(
        json!({ "a-good": old_task(), "z-broken": repaired_task() }),
        2,
    );
    rejects_then_recovers(&broken, "stored version 2").await;
}

#[tokio::test(start_paused = true)]
async fn an_invalid_task_record_rejects_the_whole_domain_and_recovers_after_repair() {
    let broken = encoded(
        json!({ "a-good": old_task(), "z-broken": { "invalid": true } }),
        1,
    );
    rejects_then_recovers(&broken, "z-broken").await;
}

#[test]
fn malformed_or_inconsistent_saved_history_is_rejected_without_rewriting_the_task_file() {
    let receipt = repaired_task()["lastDelivery"].clone();
    let with = |extra: Value| merged(receipt.clone(), extra);
    let cases = [
        Value::Null,
        json!([]),
        json!({}),
        json!({ "records": [], "earlierRecordsUnavailable": "true" }),
        json!({ "records": [], "earlierRecordsUnavailable": false, "earlierRecordsPruned": "true" }),
        json!({ "records": [], "earlierRecordsUnavailable": false, "extra": true }),
        // 0.12 的 `earlierRecordsUnavailable: undefined` 写进 JSON 就是没有这个键
        json!({ "records": [receipt] }),
        json!({ "records": [with(json!({ "prompt": 42 }))], "earlierRecordsUnavailable": false }),
        json!({ "records": [with(json!({ "extra": true }))], "earlierRecordsUnavailable": false }),
        json!({ "records": [with(json!({ "messageId": " padded " }))], "earlierRecordsUnavailable": false }),
        json!({ "records": [with(json!({ "deliveredAt": "2026-02-30T00:00:00.000Z" }))], "earlierRecordsUnavailable": false }),
        json!({ "records": [receipt, receipt], "earlierRecordsUnavailable": false }),
        json!({ "records": [], "earlierRecordsUnavailable": false }),
        json!({ "records": [with(json!({ "messageId": "different" }))], "earlierRecordsUnavailable": false }),
        json!({ "records": [with(json!({ "scheduledAt": "2026-09-15T19:00:00.000Z" }))], "earlierRecordsUnavailable": false }),
        json!({ "records": [with(json!({ "deliveredAt": "2026-09-15T19:00:00.000Z" }))], "earlierRecordsUnavailable": false }),
    ];
    for (index, history) in cases.into_iter().enumerate() {
        let home = tempfile::tempdir().unwrap();
        let bytes = encoded(
            json!({ "z-broken": merged(repaired_task(), json!({ "deliveryHistory": history })) }),
            1,
        );
        write_store(home.path(), &bytes);
        assert!(
            Store::open(&storages(home.path())).is_err(),
            "case {index} opened"
        );
        assert_eq!(read_store(home.path()), bytes, "case {index}");
    }
}

/// 旧数据没有发送记录：只看得到最后一次投递（有的话），更早的看不到；读不改写文件、不通知、不取会话。
async fn reads_legacy_history(legacy: Value) {
    let id = legacy["record"]["id"].as_str().unwrap().to_owned();
    let mut tasks = serde_json::Map::new();
    tasks.insert(id.clone(), legacy.clone());
    let bytes = encoded(Value::Object(tasks), 1);
    let home = tempfile::tempdir().unwrap();
    write_store(home.path(), &bytes);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let mut changes = schedule.watch();
    // 订阅时先推一次
    assert!(changes.try_recv().is_ok());
    let records = legacy
        .get("lastDelivery")
        .cloned()
        .into_iter()
        .collect::<Vec<_>>();
    assert_eq!(
        json!(json!(
            schedule
                .history("original", &id, &json!(100), None)
                .unwrap()
        )),
        json!({
            "id": id, "records": records, "earlierRecordsUnavailable": true,
            "earlierRecordsPruned": false, "retention": { "days": 30, "records": 200 },
        })
    );
    assert!(changes.try_recv().is_err());
    assert!(sessions.resolved.lock().unwrap().is_empty());
    assert_eq!(read_store(home.path()), bytes);
    schedule.stop();
    drop(schedule);
    settle().await;
    assert_eq!(read_store(home.path()), bytes);
}

#[tokio::test(start_paused = true)]
async fn legacy_history_with_a_receipt_is_read_without_rewriting_the_task_file() {
    reads_legacy_history(repaired_task()).await;
}

#[tokio::test(start_paused = true)]
async fn legacy_history_without_a_receipt_is_read_without_rewriting_the_task_file() {
    reads_legacy_history(merged(old_task(), json!({ "status": "inactive" }))).await;
}

#[tokio::test(start_paused = true)]
async fn a_create_result_stays_durable_when_the_service_stops_right_after() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    sessions.set_missing("original");
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let request = json!({ "prompt": "Accepted before unload", "after_seconds": 60, "title": "Accepted before unload" });
    let record = schedule.create("original", &request).await.unwrap();
    schedule.stop();
    let tasks = stored(home.path());
    let created: Vec<&Value> = tasks.as_object().unwrap().values().collect();
    assert_eq!(
        created,
        [&json!({
            "sessionId": "original", "record": record, "status": "active",
            "deliveryHistory": { "records": [], "earlierRecordsUnavailable": false },
        })]
    );
    assert_eq!(created[0]["record"]["prompt"], "Accepted before unload");
    assert_eq!(created[0]["record"]["kind"], "after");
    advance(86_400_000).await;
    assert!(sessions.resolved.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_delete_result_stays_durable_when_the_service_stops_right_after() {
    let home = tempfile::tempdir().unwrap();
    let future = merged(
        old_task(),
        json!({ "record": merged(old_task()["record"].clone(), json!({ "scheduledAt": "2026-09-17T00:00:00.000Z" })) }),
    );
    write_store(home.path(), &encoded(json!({ "a-good": future }), 1));
    let sessions = FakeSessions::new();
    sessions.set_missing("original");
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let outcome = json!(schedule.delete("original", "a-good").await.unwrap());
    schedule.stop();
    assert_eq!(stored(home.path()), json!({}));
    assert_eq!(outcome, json!({ "id": "a-good", "deleted": true }));
    advance(86_400_000).await;
    assert!(sessions.resolved.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_hand_authored_daily_alias_pinned_target_and_receipt_are_kept_without_rewriting_bytes() {
    let daily = json!({
        "sessionId": "daily-session", "status": "active",
        "record": {
            "id": "daily", "kind": "daily", "title": "Keep the committed target", "prompt": "Keep the committed target",
            "time": "12:00:00.250", "timeZone": "US/Eastern", "scheduledAt": "2026-12-01T13:30:00.125Z",
        },
        "lastDelivery": {
            "scheduledAt": "2026-09-15T16:00:00.250Z", "deliveredAt": "2026-09-15T16:00:01.000Z", "messageId": "daily-message",
        },
    });
    let bytes = encoded(json!({ "daily": daily }), 1);
    let home = tempfile::tempdir().unwrap();
    write_store(home.path(), &bytes);
    let expected = [merged(
        daily["record"].clone(),
        json!({ "sessionId": daily["sessionId"], "status": daily["status"], "lastDelivery": daily["lastDelivery"] }),
    )];
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert_eq!(catalog_json(&schedule), expected);
    assert!(sessions.resolved.lock().unwrap().is_empty());
    assert_eq!(read_store(home.path()), bytes);
    schedule.stop();
    drop(schedule);
    settle().await;
    let reopened = open(home.path(), TestClock::at(NOW), FakeSessions::new());
    settle().await;
    assert_eq!(catalog_json(&reopened), expected);
    assert_eq!(read_store(home.path()), bytes);
}

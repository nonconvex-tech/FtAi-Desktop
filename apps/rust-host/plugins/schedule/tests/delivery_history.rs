//! 由 0.12 的 `packages/plugins/schedule/tests/delivery-history.test.ts` 逐例翻译：发送记录只从任务存储里读，不读会话、
//! 不取会话；追加时按天数窗口与条数上限裁剪。
//!
//! 对应关系：
//! - 0.12 测试的会话默认取不到（harness 的 `resolveAgent` 抛 `missing Session`），mock 成功的用例在这里就是默认的假会话。
//! - `schedule/changed` 事件：`Schedule::watch`（订阅时先推一次）。
//! - 0.12 直接写服务自己的表、再读下一页：Rust 的服务不重读文件，这一例另开一个存储写，再重新打开服务读下一页。
//! - Rust 的 `Sessions::deliver` 把 followup 与 flush 合成一步：`flush-false`、`flush-reject` 两例合成「会话落盘失败」一例，
//!   `put` 一例把存储文件换成同名目录让写盘失败。
//! - `appendDelivery` 是 `Task::append_delivery`。
//!
//! 没翻的：
//! - `rejects invalid explicit history limit` 里的 `NaN` 与 `Infinity`：JSON 表示不了（经宿主协议传来时是 null，
//!   由 `does not default or coerce an invalid remote limit` 的 null 覆盖）。
//! - 改动返回的页（`Mutated response copy`）不影响下一次读：JS 的对象引用，Rust 返回的是值。
//! - `ctx.sessions.get`/`create` 没被调用、会话事件不变：假会话只记取会话与投递，改为看这两者。
mod support;

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use ftai_plugin_schedule::rules::{self, ScheduleRecord};
use ftai_plugin_schedule::service::{Failure, Schedule};
use ftai_plugin_schedule::store::{
    Delivery, DeliveryHistory, Receipt, Retention, Status, Store, Task,
};
use ftai_plugin_schedule::time::parse_canonical_instant;
use serde_json::{Value, json};
use support::{
    FakeSessions, RETENTION, TestClock, advance, catalog_json, open, open_with, settle, storages,
    stored,
};

const NOW: &str = "2026-09-16T00:00:00.000Z";
const SESSION: &str = "history-owner";
const ID: &str = "history-task";

fn ms(iso: &str) -> i64 {
    parse_canonical_instant(iso).expect("canonical instant")
}

/// 0.12 测试里的 `receipt(index)`：双数投在 09-15，单数投在 09-14。
fn receipt(index: usize) -> Delivery {
    let delivered_at = if index % 2 == 0 {
        "2026-09-15T00:00:01.000Z"
    } else {
        "2026-09-14T00:00:01.000Z"
    };
    Delivery {
        receipt: Receipt {
            scheduled_at: "2026-09-15T00:00:00.000Z".into(),
            delivered_at: delivered_at.into(),
            message_id: format!("message-{index}"),
            session_id: None,
        },
        prompt: Some(format!("Sent prompt {index}")),
    }
}

fn receipt_json(receipt: &Receipt) -> Value {
    json!({ "scheduledAt": receipt.scheduled_at, "deliveredAt": receipt.delivered_at, "messageId": receipt.message_id })
}

fn delivery_json(delivery: &Delivery) -> Value {
    let mut value = receipt_json(&delivery.receipt);
    if let Some(prompt) = &delivery.prompt {
        value["prompt"] = prompt.clone().into();
    }
    value
}

fn current_record() -> ScheduleRecord {
    rules::create_after(
        ID,
        "Current task prompt",
        1.0,
        ms(NOW),
        "Current task prompt",
    )
    .unwrap()
}

/// 0.12 测试里的 `stored(records)`：结束了的任务，带着这些发送记录，最后一次投递是其中最后一条。
fn stored_task(records: Vec<Delivery>) -> Task {
    Task {
        session_id: SESSION.into(),
        record: current_record(),
        status: Status::Inactive,
        last_delivery: records.last().map(|latest| latest.receipt.clone()),
        delivery_history: Some(DeliveryHistory {
            records,
            earlier_unavailable: false,
            earlier_pruned: None,
        }),
    }
}

fn put(home: &Path, task: &Task) {
    Store::open(&storages(home)).unwrap().put(task).unwrap();
}

/// `{ id, records, earlierRecordsPruned: false, retention: { days: 30, records: 200 }, earlierRecordsUnavailable: false }`。
fn page(id: &str, records: &[Delivery]) -> Value {
    json!({
        "id": id, "records": records.iter().rev().map(delivery_json).collect::<Vec<_>>(),
        "earlierRecordsPruned": false, "retention": { "days": 30, "records": 200 }, "earlierRecordsUnavailable": false,
    })
}

fn history(schedule: &Schedule, id: &str, limit: u64, before: Option<&str>) -> Value {
    json!(json!(
        schedule
            .history(SESSION, id, &json!(limit), before)
            .unwrap()
    ))
}

/// 投递在会话确认落盘之前失败：前 `times` 次失败，返回尝试的次数（0.12 的 followup 调用次数）。
fn failing_deliveries(sessions: &FakeSessions, times: usize) -> Arc<AtomicUsize> {
    let attempts = Arc::new(AtomicUsize::new(0));
    let counted = attempts.clone();
    sessions.on_deliver(move |_| {
        let attempt = counted.fetch_add(1, Ordering::SeqCst);
        anyhow::ensure!(
            attempt >= times,
            "Session persistence did not acknowledge the reminder"
        );
        Ok(())
    });
    attempts
}

/// 让写任务存储失败：把存储文件换成同名目录（改名覆盖不了目录，root 也一样），返回原来的内容。服务已打开，内存里有任务。
fn break_store(home: &Path) -> Vec<u8> {
    let path = storages(home).join("schedule.json");
    let bytes = std::fs::read(&path).unwrap();
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    bytes
}

fn repair_store(home: &Path, bytes: &[u8]) {
    let path = storages(home).join("schedule.json");
    std::fs::remove_dir(&path).unwrap();
    std::fs::write(&path, bytes).unwrap();
}

#[tokio::test(start_paused = true)]
async fn more_than_one_full_page_paginates_by_identity_across_appended_arrivals_and_clock_rollback()
{
    let home = tempfile::tempdir().unwrap();
    let records: Vec<Delivery> = (0..103).map(receipt).collect();
    put(home.path(), &stored_task(records.clone()));
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    let mut changes = schedule.watch();
    assert!(changes.try_recv().is_ok());
    let first = history(&schedule, ID, 100, None);
    assert_eq!(
        first,
        merged(
            page(ID, &records[3..]),
            json!({ "nextBefore": "message-3" })
        )
    );
    let arrival = receipt(103);
    // 另开的存储追加了一条：重新打开的服务读得到它，游标照样按身份接着翻
    put(
        home.path(),
        &stored_task([records.clone(), vec![arrival.clone()]].concat()),
    );
    let reopened = open(home.path(), TestClock::at(NOW), sessions.clone());
    let second = history(&reopened, ID, 100, first["nextBefore"].as_str());
    assert_eq!(second, page(ID, &records[..3]));
    let mut ids: Vec<&Value> = [&first, &second]
        .iter()
        .flat_map(|page| page["records"].as_array().unwrap())
        .map(|record| &record["messageId"])
        .collect();
    ids.sort_by_key(|id| id.as_str());
    ids.dedup();
    assert_eq!(ids.len(), 103);
    assert_eq!(
        history(&reopened, ID, 1, None),
        merged(
            page(ID, std::slice::from_ref(&arrival)),
            json!({ "nextBefore": "message-103" })
        )
    );
    assert_eq!(history(&reopened, ID, 1, Some("message-0")), page(ID, &[]));
    let all = [records.clone(), vec![arrival.clone()]].concat();
    assert_eq!(
        history(&reopened, ID, 100, None)["records"],
        page(ID, &all[4..])["records"]
    );
    let entry = merged(
        json!(current_record()),
        json!({ "sessionId": SESSION, "status": "inactive", "lastDelivery": receipt_json(&arrival.receipt) }),
    );
    assert_eq!(catalog_json(&reopened), [entry]);
    assert!(reopened.list(SESSION).unwrap().is_empty());
    assert!(sessions.resolved.lock().unwrap().is_empty());
    assert!(sessions.delivered().is_empty());
    assert!(changes.try_recv().is_err());
}

/// `{ ...base, ...extra }`。
fn merged(base: Value, extra: Value) -> Value {
    let mut object = base.as_object().unwrap().clone();
    object.extend(extra.as_object().unwrap().clone());
    Value::Object(object)
}

#[tokio::test(start_paused = true)]
async fn missing_task_wrong_binding_and_unknown_cursor_return_explicit_results() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let request = json!({ "prompt": "Pending", "after_seconds": 60, "title": "Pending" });
    let record = schedule.create(SESSION, &request).await.unwrap();
    assert_eq!(
        history(&schedule, &record.id, 1, None),
        page(&record.id, &[])
    );
    assert_eq!(
        history(&schedule, ID, 1, None),
        json!({ "id": ID, "code": "schedule_not_found" })
    );
    assert_eq!(
        json!(json!(
            schedule
                .history("wrong", &record.id, &json!(1), None)
                .unwrap()
        )),
        json!({ "id": record.id, "code": "schedule_not_found" })
    );
    assert_eq!(
        history(&schedule, &record.id, 1, Some("unknown")),
        json!({ "id": record.id, "code": "delivery_cursor_not_found" })
    );
    assert!(sessions.resolved.lock().unwrap().is_empty());
}

#[track_caller]
fn assert_invalid_limit(schedule: &Schedule, limit: Value) {
    match schedule.history(SESSION, ID, &limit, None) {
        Err(Failure::Input { code, message }) => {
            assert_eq!(code, "invalid_rule", "limit {limit}");
            assert_eq!(
                message,
                "Delivery history limit must be a safe integer from 1 through 100."
            );
        }
        other => panic!("limit {limit}: expected an input error, got {other:?}"),
    }
}

#[tokio::test(start_paused = true)]
async fn invalid_explicit_history_limits_are_rejected() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    for limit in [
        json!(0),
        json!(-1),
        json!(101),
        json!(1.5),
        json!(9_007_199_254_740_992_u64),
    ] {
        assert_invalid_limit(&schedule, limit);
    }
    assert!(sessions.resolved.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_invalid_remote_limit_is_neither_defaulted_nor_coerced() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(NOW), FakeSessions::new());
    // 宿主协议上条数不是数时解码就拒绝（见 host.rs）；服务自己同样不把 null 与字符串当作默认值或转成数
    for limit in [Value::Null, json!("1")] {
        assert_invalid_limit(&schedule, limit);
    }
}

/// 真实的投递记下当时的指令；重启后补投的那一次记的是改过的指令，两条都留着。
async fn retains_receipts_and_prompt_snapshots_across_restart(selector: Value) {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let first = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let request = merged(
        json!({ "prompt": "Original prompt", "title": "Original prompt" }),
        selector,
    );
    let record = first.create(SESSION, &request).await.unwrap();
    advance(300_000).await;
    let first_receipt = json!({
        "scheduledAt": "2026-09-16T00:05:00.000Z", "deliveredAt": "2026-09-16T00:05:00.000Z",
        "messageId": "message-1", "prompt": "Original prompt",
    });
    assert!(sessions.delivered()[0].text.contains("Original prompt"));
    first.stop();
    drop(first);
    settle().await;
    // 改时间改不了指令，直接改存储来留下一份不同的指令
    let store = Store::open(&storages(home.path())).unwrap();
    let mut task = store.get(&record.id).unwrap().unwrap();
    task.record.prompt = "Next prompt".into();
    store.put(&task).unwrap();
    drop(store);

    // 沿用同一个假会话：消息 id 接着编号
    let second = open(
        home.path(),
        TestClock::at("2026-09-19T00:06:00.000Z"),
        sessions.clone(),
    );
    settle().await;
    let delivered = sessions.delivered();
    assert_eq!(delivered.len(), 2);
    let second_receipt = json!({
        "scheduledAt": "2026-09-19T00:05:00.000Z", "deliveredAt": "2026-09-19T00:06:00.000Z",
        "messageId": delivered[1].message_id, "prompt": "Next prompt",
    });
    assert_ne!(second_receipt["messageId"], first_receipt["messageId"]);
    assert!(delivered[1].text.contains("Next prompt"));
    let expected = json!({
        "id": record.id, "records": [second_receipt, first_receipt], "earlierRecordsPruned": false,
        "retention": { "days": 30, "records": 200 }, "earlierRecordsUnavailable": false,
    });
    assert_eq!(history(&second, &record.id, 100, None), expected);
    let saved = &stored(home.path())[&record.id]["deliveryHistory"];
    assert_eq!(saved["records"], json!([first_receipt, second_receipt]));
    assert_eq!(saved["earlierRecordsUnavailable"], false);
    second.stop();
    drop(second);
    settle().await;
    let third = open(
        home.path(),
        TestClock::at("2026-09-19T00:06:00.000Z"),
        FakeSessions::new(),
    );
    assert_eq!(history(&third, &record.id, 100, None), expected);
}

#[tokio::test(start_paused = true)]
async fn real_every_receipts_and_immutable_prompt_snapshots_are_retained_across_restart_and_catchup()
 {
    retains_receipts_and_prompt_snapshots_across_restart(json!({ "every_seconds": 300 })).await;
}

#[tokio::test(start_paused = true)]
async fn real_daily_receipts_and_immutable_prompt_snapshots_are_retained_across_restart_and_catchup()
 {
    retains_receipts_and_prompt_snapshots_across_restart(
        json!({ "daily": { "time": "00:05:00", "time_zone": "UTC" } }),
    )
    .await;
}

/// 投递成功一次之后，下一次在会话落盘（`write_fails` 为 false）或写任务存储时失败：发送记录、目录、文件都不变，也不通知。
async fn publishes_nothing_after_a_failure(write_fails: bool) {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let request = json!({ "prompt": "Keep first receipt", "every_seconds": 300, "title": "Keep first receipt" });
    let record = schedule.create(SESSION, &request).await.unwrap();
    advance(300_000).await;
    let before = history(&schedule, &record.id, 100, None);
    let catalog = catalog_json(&schedule);
    let disk = stored(home.path())[&record.id].clone();
    let mut changes = schedule.watch();
    assert!(changes.try_recv().is_ok());
    if write_fails {
        let saved = break_store(home.path());
        advance(300_000).await;
        repair_store(home.path(), &saved);
        assert_eq!(sessions.delivered().len(), 2);
    } else {
        let attempts = failing_deliveries(&sessions, 1);
        advance(300_000).await;
        assert_eq!(
            sessions.delivered().len() + attempts.load(Ordering::SeqCst),
            2
        );
    }
    assert_eq!(history(&schedule, &record.id, 100, None), before);
    assert_eq!(catalog_json(&schedule), catalog);
    assert_eq!(stored(home.path())[&record.id], disk);
    assert!(changes.try_recv().is_err());
}

#[tokio::test(start_paused = true)]
async fn a_failed_session_flush_publishes_no_additional_history_or_notification() {
    publishes_nothing_after_a_failure(false).await;
}

#[tokio::test(start_paused = true)]
async fn a_failed_task_write_publishes_no_additional_history_or_notification() {
    publishes_nothing_after_a_failure(true).await;
}

#[tokio::test(start_paused = true)]
async fn deleting_an_ended_task_removes_it_with_its_complete_history() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let request = json!({ "prompt": "Only once", "after_seconds": 1, "title": "Only once" });
    let record = schedule.create(SESSION, &request).await.unwrap();
    advance(1_000).await;
    let retained = history(&schedule, &record.id, 100, None);
    assert_eq!(retained["records"].as_array().unwrap().len(), 1);
    assert_eq!(retained["records"][0]["prompt"], "Only once");
    assert_eq!(retained["earlierRecordsUnavailable"], false);
    advance(86_400_000).await;
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(history(&schedule, &record.id, 100, None), retained);
    let delivered = sessions.delivered();
    assert_eq!(
        json!(schedule.delete(SESSION, &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": true })
    );
    // 行没了，发送记录随之没了，两个列表都是空的
    assert_eq!(
        history(&schedule, &record.id, 100, None),
        json!({ "id": record.id, "code": "schedule_not_found" })
    );
    assert!(schedule.list(SESSION).unwrap().is_empty());
    assert!(catalog_json(&schedule).is_empty());
    assert!(stored(home.path()).get(&record.id).is_none());
    assert_eq!(
        json!(schedule.delete(SESSION, &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": false, "code": "schedule_not_found" })
    );
    // 已经排进会话的消息不动
    assert_eq!(sessions.delivered(), delivered);
}

#[tokio::test(start_paused = true)]
async fn a_deleted_row_stops_running_and_leaves_both_listings_across_restart() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let first = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let request =
        json!({ "prompt": "Keep records", "every_seconds": 300, "title": "Keep records" });
    let record = first.create(SESSION, &request).await.unwrap();
    advance(300_000).await;
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(
        history(&first, &record.id, 100, None)["records"][0]["prompt"],
        "Keep records"
    );
    assert_eq!(
        json!(first.delete(SESSION, &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": true })
    );
    let not_found = json!({ "id": record.id, "code": "schedule_not_found" });
    advance(3_600_000).await;
    assert_eq!(sessions.delivered().len(), 1);
    assert!(first.list(SESSION).unwrap().is_empty());
    assert!(catalog_json(&first).is_empty());
    assert_eq!(history(&first, &record.id, 100, None), not_found);
    first.stop();
    drop(first);
    settle().await;
    let restarted = FakeSessions::new();
    let second = open(home.path(), TestClock::at(NOW), restarted.clone());
    settle().await;
    advance(3_600_000).await;
    assert!(restarted.resolved.lock().unwrap().is_empty());
    assert!(second.list(SESSION).unwrap().is_empty());
    assert!(catalog_json(&second).is_empty());
    assert!(stored(home.path()).get(&record.id).is_none());
    assert_eq!(history(&second, &record.id, 100, None), not_found);
}

fn message_ids(task: &Task) -> Vec<&str> {
    let history = task.delivery_history.as_ref().unwrap();
    history
        .records
        .iter()
        .map(|delivery| delivery.receipt.message_id.as_str())
        .collect()
}

#[test]
fn appending_an_acknowledgment_retains_the_configured_window_and_cap() {
    let mut task = stored_task(vec![receipt(1), receipt(2)]);
    task.append_delivery(receipt(3).receipt, RETENTION);
    assert_eq!(message_ids(&task), ["message-1", "message-2", "message-3"]);
    let history = task.delivery_history.as_ref().unwrap();
    assert!(!history.earlier_unavailable);
    assert_eq!(history.earlier_pruned, Some(false));
    assert_eq!(task.last_delivery, Some(receipt(3).receipt));
}

#[test]
fn appending_a_receipt_does_not_infer_pruning_from_legacy_unavailability() {
    let mut task = stored_task(vec![receipt(1)]);
    task.delivery_history = Some(DeliveryHistory {
        records: vec![receipt(1)],
        earlier_unavailable: true,
        earlier_pruned: None,
    });
    task.append_delivery(receipt(2).receipt, RETENTION);
    let history = task.delivery_history.as_ref().unwrap();
    assert!(history.earlier_unavailable);
    assert_eq!(history.earlier_pruned, Some(false));
}

#[tokio::test(start_paused = true)]
async fn confirmed_pruning_and_the_configured_policy_are_published_across_restart() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let retention = Retention {
        days: 7,
        records: 2,
    };
    let first = open_with(home.path(), retention, TestClock::at(NOW), sessions.clone());
    settle().await;
    let request =
        json!({ "prompt": "Retained history", "title": "Retained history", "every_seconds": 300 });
    let record = first.create(SESSION, &request).await.unwrap();
    // 0.12 的 advanceTimersByTimeAsync(600_000) 让定时器按各自的时刻触发，投两次；tokio 的 advance 一步跳到终点，
    // 中间的那次会被补投合并掉，所以分两步走
    advance(300_000).await;
    advance(300_000).await;
    assert_eq!(sessions.delivered().len(), 2);
    let page = history(&first, &record.id, 20, None);
    assert_eq!(page["earlierRecordsPruned"], false);
    assert_eq!(page["retention"], json!({ "days": 7, "records": 2 }));
    advance(300_000).await;
    let page = history(&first, &record.id, 20, None);
    assert_eq!(page["earlierRecordsPruned"], true);
    assert_eq!(page["retention"], json!({ "days": 7, "records": 2 }));
    assert_eq!(page["records"].as_array().unwrap().len(), 2);
    first.stop();
    drop(first);
    settle().await;
    let retention = Retention {
        days: 14,
        records: 10,
    };
    let second = open_with(home.path(), retention, TestClock::at(NOW), sessions.clone());
    assert_eq!(
        history(&second, &record.id, 20, None),
        merged(page, json!({ "retention": { "days": 14, "records": 10 } }))
    );
}

#[test]
fn records_past_the_cap_are_dropped_oldest_first_and_earlier_records_marked_unavailable() {
    let mut task = stored_task(vec![receipt(1), receipt(2)]);
    task.append_delivery(
        receipt(3).receipt,
        Retention {
            days: 30,
            records: 2,
        },
    );
    assert_eq!(message_ids(&task), ["message-2", "message-3"]);
    let history = task.delivery_history.as_ref().unwrap();
    assert!(history.earlier_unavailable);
    assert_eq!(history.earlier_pruned, Some(true));
}

#[test]
fn records_outside_the_day_window_are_dropped_and_the_flag_stays_once_set() {
    let fresh = Receipt {
        delivered_at: "2026-09-16T00:00:00.000Z".into(),
        ..receipt(9).receipt
    };
    let mut task = stored_task(vec![receipt(1), receipt(2)]);
    task.append_delivery(
        fresh.clone(),
        Retention {
            days: 1,
            records: 200,
        },
    );
    // receipt(1) 投在 2026-09-14，落在一天的窗口之外
    assert_eq!(message_ids(&task), ["message-2", "message-9"]);
    let history = task.delivery_history.clone().unwrap();
    assert!(history.earlier_unavailable);
    assert_eq!(history.earlier_pruned, Some(true));
    let mut already = Task {
        delivery_history: Some(DeliveryHistory {
            records: history.records,
            earlier_unavailable: true,
            earlier_pruned: Some(true),
        }),
        ..task
    };
    already.append_delivery(
        Receipt {
            message_id: "message-10".into(),
            ..fresh
        },
        RETENTION,
    );
    assert_eq!(already.delivery_history.unwrap().earlier_pruned, Some(true));
}

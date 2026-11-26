//! 由 0.12 的 `packages/plugins/schedule/tests/runtime.test.ts` 逐例翻译：到点投递（`runtime::run`）。0.12 直接 new
//! `ScheduleRuntime` 并传入任务数组与 commit 的 spy；这里任务在打开服务之前写进存储，结果看存储文件与假会话的投递。
//!
//! 对应关系：
//! - `requestDrive()`：打开服务时的第一轮投递；之后的唤醒是管理改动（[`management_wake`]，在旁边的会话里建一个远期任务再删掉）。
//! - `resolveAgent` 与 `flush` 的 spy：假会话的 `on_resolve`、`on_deliver` 钩子。Rust 的 `Sessions::deliver` 把 0.12 的
//!   followup（入队）与 flush（落盘确认）合成一步，followup 抛错、flush 失败与 flush 不确认都是 deliver 报错，0.12 的
//!   followup 调用次数对应 deliver 的尝试次数（[`failing_deliveries`]）。
//! - `commit` 失败：把存储文件换成同名目录（[`break_store`]），写盘失败、内存里的状态回到写之前。
//! - `vi.getTimerCount()`：Rust 只有一个投递循环，定时器个数观测不到；改为推进时间，看有没有多投或漏投。
//! - `source: { kind: 'schedule' }`：由生产的 `EngineSessions` 加上，假会话看不到，不断言。
//!
//! 没翻的：
//! - `keeps an advanced task armed when another task in its batch cannot be persisted`：要让同一批的第二次写失败、第一次成功，
//!   Rust 的存储没有逐次写入的钩子。
//! - `logs a rejected serialization operation…`、`drains a rejected serialization promise during disposal`：注入的是串行队列
//!   （`transact`）本身的失败，Rust 的队列是服务内部的锁，不会失败；断言的是 `logger.warn` 的内容。
//! - `contains recomputation admission refusal…`：`agents.withoutInitiator` 与祖先插件卸载的先后，Rust 没有对应物。
//! - 两个 `rearms a future target after clock rollback and %s restoration failure`（returned、rejected）合成一个：Rust 的
//!   `resolve` 只有一种失败。
mod support;

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

use ftai_plugin_schedule::rules::{self, RunChange, ScheduleRecord};
use ftai_plugin_schedule::service::{Failure, Schedule};
use ftai_plugin_schedule::store::{Receipt, Status, Store, Task};
use ftai_plugin_schedule::time::parse_canonical_instant;
use serde_json::{Value, json};
use support::{FakeSessions, TestClock, advance, catalog_json, open, settle, storages, stored};

const NOW: &str = "2026-09-16T00:00:00.000Z";

#[tokio::test(start_paused = true)]
async fn due_recurring_tasks_in_new_chats_never_join_the_main_chat_batch() {
    let home = tempfile::tempdir().unwrap();
    let mut records: Vec<_> = ["normal", "first", "second"]
        .into_iter()
        .map(|id| every(id, id, 60, ms(NOW) - 60_000))
        .collect();
    for record in &mut records[1..] {
        record.run = record.run.with(RunChange {
            new_chat_per_run: Some(true),
            archive_successful_runs: None,
        });
    }
    seed(
        home.path(),
        &records.into_iter().map(task).collect::<Vec<_>>(),
    );
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let sent = sessions.delivered.lock().unwrap();
    assert_eq!(sent.len(), 3);
    let catalog = schedule.catalog().unwrap();
    for entry in catalog {
        let receipt = entry.last_delivery.unwrap();
        let delivery = sent
            .iter()
            .find(|message| message.message_id == receipt.message_id)
            .unwrap();
        assert_eq!(
            receipt.session_id.as_deref().unwrap_or("original"),
            delivery.session_id
        );
        assert_eq!(receipt.session_id.is_some(), entry.record.id != "normal");
        assert!(delivery.text.contains(&entry.record.prompt));
    }
    assert_ne!(sent[1].session_id, sent[2].session_id);
}

fn ms(iso: &str) -> i64 {
    parse_canonical_instant(iso).expect("canonical instant")
}

/// 0.12 测试里的 `task(record)`：绑定 `original`、进行中，没有发送记录（旧数据，所以追加后更早的记录看不到）。
fn task(record: ScheduleRecord) -> Task {
    Task {
        session_id: "original".into(),
        record,
        status: Status::Active,
        last_delivery: None,
        delivery_history: None,
    }
}

fn after(id: &str, prompt: &str, seconds: i64, now: i64) -> ScheduleRecord {
    rules::create_after(id, prompt, seconds as f64, now, prompt).unwrap()
}

fn at(id: &str, prompt: &str, target: &str, now: i64) -> ScheduleRecord {
    rules::create_at(id, prompt, &json!(target), now, prompt).unwrap()
}

fn every(id: &str, prompt: &str, seconds: i64, now: i64) -> ScheduleRecord {
    rules::create_every(id, prompt, seconds as f64, now, prompt).unwrap()
}

fn daily(id: &str, prompt: &str, time: &str, time_zone: &str, now: i64) -> ScheduleRecord {
    rules::create_daily(
        id,
        prompt,
        &json!({ "time": time, "time_zone": time_zone }),
        now,
        prompt,
    )
    .unwrap()
}

/// 打开服务之前把任务写进存储。
fn seed(home: &Path, tasks: &[Task]) {
    let store = Store::open(&storages(home)).unwrap();
    for task in tasks {
        store.put(task).unwrap();
    }
}

/// `{ ...record, scheduledAt }`。
fn retargeted(record: &ScheduleRecord, scheduled_at: &str) -> Value {
    let mut record = record.clone();
    record.scheduled_at = scheduled_at.into();
    json!(record)
}

fn receipt(scheduled_at: &str, delivered_at: &str, message_id: &str) -> Value {
    json!({ "scheduledAt": scheduled_at, "deliveredAt": delivered_at, "messageId": message_id })
}

fn resolved(sessions: &FakeSessions) -> Vec<String> {
    sessions.resolved.lock().unwrap().clone()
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

/// 只在第一次调用时做 `action`（0.12 的 `mockImplementationOnce`）。
fn once(
    mut action: impl FnMut() -> anyhow::Result<()> + Send + 'static,
) -> impl FnMut(&str) -> anyhow::Result<()> + Send + 'static {
    let mut first = true;
    move |_| {
        if std::mem::take(&mut first) {
            action()
        } else {
            Ok(())
        }
    }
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

/// 管理改动对投递的唤醒（0.12 的 `requestDrive`）：Rust 没有单独的入口，每次改动落盘后都唤醒投递。在旁边的会话里建一个
/// 远期任务再删掉，任务表回到原样。
async fn management_wake(schedule: &Schedule) {
    let request = json!({ "prompt": "Wake", "title": "Wake", "after_seconds": 30 * 86_400 });
    let record = schedule.create("wake", &request).await.unwrap();
    let deleted = json!(schedule.delete("wake", &record.id).await.unwrap());
    assert_eq!(deleted, json!({ "id": record.id, "deleted": true }));
}

type Wakes = Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>;

/// 在投递进行到一半时（钩子里）排两次管理改动：它们排在这一轮投递之后。测试最后 [`join`] 它们，失败时报出来。
fn wake_twice(schedule: &Weak<Schedule>, wakes: &Wakes) {
    for _ in 0..2 {
        let schedule = schedule.clone();
        wakes.lock().unwrap().push(tokio::spawn(async move {
            management_wake(&schedule.upgrade().unwrap()).await;
        }));
    }
}

async fn join(wakes: &Wakes) {
    let handles = std::mem::take(&mut *wakes.lock().unwrap());
    assert_eq!(handles.len(), 2);
    for handle in handles {
        handle.await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn legacy_history_is_seeded_only_from_its_actual_receipt_and_appends_through_a_clock_rollback()
 {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(NOW);
    let record = every("legacy-history", "Current prompt", 300, ms(NOW) - 300_000);
    seed(
        home.path(),
        &[Task {
            last_delivery: Some(Receipt {
                scheduled_at: "2026-09-15T00:00:00.000Z".into(),
                delivered_at: "2026-09-16T00:00:01.000Z".into(),
                message_id: "actual-legacy-message".into(),
                session_id: None,
            }),
            ..task(record)
        }],
    );
    let sessions = FakeSessions::new();
    // 会话落盘的期间墙钟回拨到 2026-09-15T23:59:59
    let rollback = clock.clone();
    sessions.on_deliver(once(move || {
        rollback.jump(-1_000);
        Ok(())
    }));
    let _schedule = open(home.path(), clock, sessions.clone());
    settle().await;
    // 旧数据的那一条没有当时的指令
    assert_eq!(
        stored(home.path())["legacy-history"]["deliveryHistory"],
        json!({ "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [
            receipt("2026-09-15T00:00:00.000Z", "2026-09-16T00:00:01.000Z", "actual-legacy-message"),
            {
                "scheduledAt": "2026-09-16T00:00:00.000Z", "deliveredAt": "2026-09-15T23:59:59.000Z",
                "messageId": "message-1", "prompt": "Current prompt",
            },
        ] })
    );
}

// ── Host Schedule timer ─────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn a_due_one_shot_is_delivered_to_its_session_and_ends_with_its_flushed_receipt() {
    let home = tempfile::tempdir().unwrap();
    let record = after("once", "Remember", 2, ms(NOW));
    seed(home.path(), &[task(record.clone())]);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    advance(1_999).await;
    assert!(resolved(&sessions).is_empty());
    advance(1).await;
    assert_eq!(resolved(&sessions), ["original"]);
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(
        stored(home.path()),
        json!({ "once": {
            "sessionId": "original", "status": "inactive", "record": record,
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": "2026-09-16T00:00:02.000Z", "deliveredAt": "2026-09-16T00:00:02.000Z",
                "messageId": "message-1", "prompt": "Remember",
            }] },
            "lastDelivery": receipt("2026-09-16T00:00:02.000Z", "2026-09-16T00:00:02.000Z", "message-1"),
        } })
    );
    management_wake(&schedule).await;
    advance(86_400_000).await;
    assert_eq!(sessions.delivered().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_recurring_task_delivers_one_latest_occurrence_after_downtime_and_keeps_the_fixed_rate_target()
 {
    let home = tempfile::tempdir().unwrap();
    seed(
        home.path(),
        &[task(every("repeat", "Repeat", 300, ms(NOW) - 3_000_000))],
    );
    let sessions = FakeSessions::new();
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert_eq!(sessions.delivered().len(), 1);
    let row = &stored(home.path())["repeat"];
    assert_eq!(row["status"], "active");
    assert_eq!(row["record"]["scheduledAt"], "2026-09-16T00:05:00.000Z");
    assert_eq!(
        row["lastDelivery"],
        receipt(
            "2026-09-16T00:00:00.000Z",
            "2026-09-16T00:00:00.000Z",
            "message-1"
        )
    );
    advance(300_000).await;
    assert_eq!(sessions.delivered().len(), 2);
    assert_eq!(
        stored(home.path())["repeat"]["lastDelivery"],
        receipt(
            "2026-09-16T00:05:00.000Z",
            "2026-09-16T00:05:00.000Z",
            "message-2"
        )
    );
}

#[tokio::test(start_paused = true)]
async fn a_future_target_is_rearmed_after_a_clock_rollback_and_a_failed_session_resolution() {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(NOW);
    seed(
        home.path(),
        &[task(after("rollback-failure", "Later", 2, ms(NOW)))],
    );
    let sessions = FakeSessions::new();
    // 到点去取会话时墙钟回拨到起点，取会话失败
    let rollback = clock.clone();
    sessions.on_resolve(once(move || {
        rollback.jump(-2_000);
        anyhow::bail!("Session unavailable")
    }));
    let _schedule = open(home.path(), clock, sessions.clone());
    settle().await;
    advance(2_000).await;
    assert!(sessions.delivered().is_empty());
    advance(1_999).await;
    assert_eq!(resolved(&sessions).len(), 1);
    advance(1).await;
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(
        stored(home.path())["rollback-failure"]["status"],
        "inactive"
    );
}

#[tokio::test(start_paused = true)]
async fn a_daily_task_keeps_its_identity_and_rule_across_two_deliveries_with_distinct_receipts() {
    let home = tempfile::tempdir().unwrap();
    let record = daily(
        "daily",
        "Morning check",
        "08:00:02",
        "Asia/Shanghai",
        ms(NOW),
    );
    seed(home.path(), &[task(record.clone())]);
    let sessions = FakeSessions::new();
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    advance(1_999).await;
    assert!(sessions.delivered().is_empty());
    advance(1).await;
    let first = receipt(
        "2026-09-16T00:00:02.000Z",
        "2026-09-16T00:00:02.000Z",
        "message-1",
    );
    assert_eq!(
        stored(home.path()),
        json!({ "daily": {
            "sessionId": "original", "status": "active",
            "record": retargeted(&record, "2026-09-17T00:00:02.000Z"),
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": "2026-09-16T00:00:02.000Z", "deliveredAt": "2026-09-16T00:00:02.000Z",
                "messageId": "message-1", "prompt": "Morning check",
            }] },
            "lastDelivery": first,
        } })
    );
    advance(86_400_000).await;
    let delivered = sessions.delivered();
    assert_eq!(delivered.len(), 2);
    assert_eq!(resolved(&sessions), ["original", "original"]);
    assert_ne!(delivered[1].message_id, delivered[0].message_id);
    assert_eq!(
        stored(home.path()),
        json!({ "daily": {
            "sessionId": "original", "status": "active",
            "record": retargeted(&record, "2026-09-18T00:00:02.000Z"),
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": "2026-09-16T00:00:02.000Z", "deliveredAt": "2026-09-16T00:00:02.000Z",
                "messageId": "message-1", "prompt": "Morning check",
            }, {
                "scheduledAt": "2026-09-17T00:00:02.000Z", "deliveredAt": "2026-09-17T00:00:02.000Z",
                "messageId": "message-2", "prompt": "Morning check",
            }] },
            "lastDelivery": receipt("2026-09-17T00:00:02.000Z", "2026-09-17T00:00:02.000Z", "message-2"),
        } })
    );
}

#[tokio::test(start_paused = true)]
async fn a_failed_enqueue_keeps_the_task_without_a_retry_timer() {
    let home = tempfile::tempdir().unwrap();
    seed(
        home.path(),
        &[task(after(
            "failed",
            "Retry on restart",
            1,
            ms(NOW) - 2_000,
        ))],
    );
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    let attempts = failing_deliveries(&sessions, usize::MAX);
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert_eq!(stored(home.path()), before);
    advance(86_400_000).await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_task_is_kept_when_session_durability_fails_after_enqueue() {
    let home = tempfile::tempdir().unwrap();
    seed(
        home.path(),
        &[task(after("uncertain", "Uncertain", 1, ms(NOW) - 2_000))],
    );
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    let attempts = failing_deliveries(&sessions, usize::MAX);
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_eq!(stored(home.path()), before);
}

/// 一个带着上次投递的每日任务（到期）。
fn daily_with_previous_delivery() -> Task {
    let record = daily(
        "daily-failure",
        "Keep previous delivery",
        "08:00:00",
        "Asia/Shanghai",
        ms(NOW) - 1_000,
    );
    Task {
        last_delivery: Some(Receipt {
            scheduled_at: "2026-09-15T00:00:00.000Z".into(),
            delivered_at: "2026-09-15T00:00:01.000Z".into(),
            message_id: "previous-daily-message".into(),
            session_id: None,
        }),
        ..task(record)
    }
}

#[tokio::test(start_paused = true)]
async fn a_failed_session_flush_preserves_the_previous_daily_target_status_and_receipt() {
    let home = tempfile::tempdir().unwrap();
    seed(home.path(), &[daily_with_previous_delivery()]);
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    let attempts = failing_deliveries(&sessions, 1);
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_eq!(stored(home.path()), before);
    // 失败的任务不自动重试
    advance(86_400_000).await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_eq!(stored(home.path()), before);
}

#[tokio::test(start_paused = true)]
async fn a_failed_task_write_preserves_the_previous_daily_target_status_and_receipt() {
    let home = tempfile::tempdir().unwrap();
    let original = daily_with_previous_delivery();
    seed(home.path(), &[original.clone()]);
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    let saved = break_store(home.path());
    settle().await;
    repair_store(home.path(), &saved);
    assert_eq!(sessions.delivered().len(), 1);
    // 写失败之后内存里也回到写之前
    let entry = {
        let mut entry = original.record.to_json();
        entry.insert("sessionId".into(), "original".into());
        entry.insert("status".into(), "active".into());
        entry.insert(
            "lastDelivery".into(),
            receipt(
                "2026-09-15T00:00:00.000Z",
                "2026-09-15T00:00:01.000Z",
                "previous-daily-message",
            ),
        );
        Value::Object(entry)
    };
    assert_eq!(catalog_json(&schedule), [entry.clone()]);
    advance(86_400_000).await;
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(catalog_json(&schedule), [entry]);
    assert_eq!(stored(home.path()), before);
}

#[tokio::test(start_paused = true)]
async fn a_daily_advance_is_written_only_after_the_session_flush_completes() {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(NOW);
    let record = daily(
        "daily-flush",
        "Await persistence",
        "08:00:00",
        "Asia/Shanghai",
        ms(NOW) - 1_000,
    );
    seed(home.path(), &[task(record.clone())]);
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    // 会话落盘的期间：记下当时的存储，墙钟走到 00:00:03 才确认
    let during = Arc::new(Mutex::new(Value::Null));
    let (seen, path, later) = (during.clone(), home.path().to_owned(), clock.clone());
    sessions.on_deliver(once(move || {
        *seen.lock().unwrap() = stored(&path);
        later.jump(3_000);
        Ok(())
    }));
    let _schedule = open(home.path(), clock, sessions.clone());
    settle().await;
    assert_eq!(*during.lock().unwrap(), before);
    assert_eq!(
        stored(home.path()),
        json!({ "daily-flush": {
            "sessionId": "original", "status": "active",
            "record": retargeted(&record, "2026-09-17T00:00:00.000Z"),
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": "2026-09-16T00:00:00.000Z", "deliveredAt": "2026-09-16T00:00:03.000Z",
                "messageId": "message-1", "prompt": "Await persistence",
            }] },
            "lastDelivery": receipt("2026-09-16T00:00:00.000Z", "2026-09-16T00:00:03.000Z", "message-1"),
        } })
    );
}

#[tokio::test(start_paused = true)]
async fn stopping_during_session_resolution_drains_without_enqueueing() {
    let home = tempfile::tempdir().unwrap();
    seed(
        home.path(),
        &[task(after("stop", "Stopped", 1, ms(NOW) - 2_000))],
    );
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    // 取会话的期间停下（0.12 在 resolveAgent 还没返回时 dispose）
    let stopping = Arc::downgrade(&schedule);
    sessions.on_resolve(once(move || {
        stopping.upgrade().unwrap().stop();
        Ok(())
    }));
    settle().await;
    assert_eq!(resolved(&sessions).len(), 1);
    assert!(sessions.delivered().is_empty());
}

#[tokio::test(start_paused = true)]
async fn long_waits_do_not_deliver_early_and_stopping_cancels_the_wait() {
    let home = tempfile::tempdir().unwrap();
    seed(
        home.path(),
        &[task(after("long", "Long", 3_000_000, ms(NOW)))],
    );
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    // 每分钟醒一次重新对墙钟，到点之前一直不投递
    advance(10 * ftai_plugin_schedule::runtime::WAKE_CHECK_INTERVAL_MS as u64).await;
    assert!(resolved(&sessions).is_empty());
    schedule.stop();
    advance(3_000_000_000).await;
    assert!(resolved(&sessions).is_empty());
}

// ── Schedule dispatch failures and concurrent changes ───────────────────────

#[tokio::test(start_paused = true)]
async fn same_session_recurring_tasks_share_one_reminder_while_other_sessions_get_their_own() {
    let home = tempfile::tempdir().unwrap();
    let now = ms(NOW);
    seed(
        home.path(),
        &[
            task(every("a", "First", 300, now - 900_000)),
            task(every("b", "Second", 600, now - 1_860_000)),
            Task {
                session_id: "other".into(),
                ..task(every("c", "Third", 300, now - 900_000))
            },
            task(after("future-a", "Later A", 10, now)),
            task(after("future-b", "Later B", 20, now)),
        ],
    );
    let sessions = FakeSessions::new();
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    let delivered = sessions.delivered();
    assert_eq!(delivered.len(), 2);
    assert_eq!(resolved(&sessions), ["original", "other"]);
    assert!(delivered[0].text.contains("First"));
    assert!(delivered[0].text.contains("Second"));
    let tasks = stored(home.path());
    let last: Vec<&Value> = ["a", "b", "c"]
        .iter()
        .map(|id| &tasks[id]["lastDelivery"])
        .collect();
    assert_eq!(
        last,
        [
            &receipt(
                "2026-09-16T00:00:00.000Z",
                "2026-09-16T00:00:00.000Z",
                &delivered[0].message_id
            ),
            &receipt(
                "2026-09-15T23:59:00.000Z",
                "2026-09-16T00:00:00.000Z",
                &delivered[0].message_id
            ),
            &receipt(
                "2026-09-16T00:00:00.000Z",
                "2026-09-16T00:00:00.000Z",
                &delivered[1].message_id
            ),
        ]
    );
    assert_ne!(delivered[1].message_id, delivered[0].message_id);
    let targets: Vec<&Value> = tasks
        .as_object()
        .unwrap()
        .values()
        .map(|task| &task["record"]["scheduledAt"])
        .collect();
    assert!(targets.contains(&&json!("2026-09-16T00:00:10.000Z")));
}

#[tokio::test(start_paused = true)]
async fn daily_and_fixed_rate_occurrences_in_one_session_share_one_reminder_after_downtime() {
    let home = tempfile::tempdir().unwrap();
    let daily = daily(
        "daily-batch",
        "Daily check",
        "07:59:00",
        "Asia/Shanghai",
        ms("2026-09-13T00:00:00.000Z"),
    );
    let every = every("every-batch", "Interval check", 300, ms(NOW) - 900_000);
    seed(home.path(), &[task(daily.clone()), task(every.clone())]);
    let sessions = FakeSessions::new();
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert_eq!(resolved(&sessions).len(), 1);
    let delivered = sessions.delivered();
    assert_eq!(delivered.len(), 1);
    assert!(delivered[0].text.contains("Daily check"));
    assert!(delivered[0].text.contains("Interval check"));
    assert_eq!(
        stored(home.path()),
        json!({
            "daily-batch": {
                "sessionId": "original", "status": "active",
                "record": retargeted(&daily, "2026-09-16T23:59:00.000Z"),
                "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                    "scheduledAt": "2026-09-15T23:59:00.000Z", "deliveredAt": "2026-09-16T00:00:00.000Z",
                    "messageId": "message-1", "prompt": "Daily check",
                }] },
                "lastDelivery": receipt("2026-09-15T23:59:00.000Z", "2026-09-16T00:00:00.000Z", "message-1"),
            },
            "every-batch": {
                "sessionId": "original", "status": "active",
                "record": retargeted(&every, "2026-09-16T00:05:00.000Z"),
                "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                    "scheduledAt": "2026-09-16T00:00:00.000Z", "deliveredAt": "2026-09-16T00:00:00.000Z",
                    "messageId": "message-1", "prompt": "Interval check",
                }] },
                "lastDelivery": receipt("2026-09-16T00:00:00.000Z", "2026-09-16T00:00:00.000Z", "message-1"),
            },
        })
    );
}

/// 取会话的期间墙钟回拨一秒，任务又不到期：这一轮不投递，到点再投。
async fn rearms_after_rollback_during_resolution(record: ScheduleRecord) {
    let target = "2026-09-16T00:00:00.000Z";
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(NOW);
    seed(home.path(), &[task(record.clone())]);
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    let rollback = clock.clone();
    sessions.on_resolve(once(move || {
        rollback.jump(-1_000);
        Ok(())
    }));
    let _schedule = open(home.path(), clock, sessions.clone());
    settle().await;
    assert!(sessions.delivered().is_empty());
    assert_eq!(stored(home.path()), before);
    advance(999).await;
    assert_eq!(resolved(&sessions).len(), 1);
    advance(1).await;
    assert_eq!(resolved(&sessions).len(), 2);
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(
        stored(home.path())["rollback-once"],
        json!({
            "sessionId": "original", "status": "inactive", "record": record,
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": target, "deliveredAt": target, "messageId": "message-1", "prompt": "Wait for target",
            }] },
            "lastDelivery": receipt(target, target, "message-1"),
        })
    );
}

#[tokio::test(start_paused = true)]
async fn an_after_task_is_rearmed_when_the_clock_rolls_back_during_session_resolution() {
    rearms_after_rollback_during_resolution(after(
        "rollback-once",
        "Wait for target",
        1,
        ms(NOW) - 1_000,
    ))
    .await;
}

#[tokio::test(start_paused = true)]
async fn an_at_task_is_rearmed_when_the_clock_rolls_back_during_session_resolution() {
    let record = at(
        "rollback-once",
        "Wait for target",
        "2026-09-16T00:00:00.000Z",
        ms(NOW) - 1_000,
    );
    rearms_after_rollback_during_resolution(record).await;
}

#[tokio::test(start_paused = true)]
async fn only_still_due_members_of_a_mixed_batch_are_delivered_and_the_future_member_is_rearmed_after_a_rollback()
 {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(NOW);
    let every = every("rollback-every", "Future interval", 300, ms(NOW) - 300_000);
    let daily = daily(
        "rollback-daily",
        "Due daily",
        "07:59:30",
        "Asia/Shanghai",
        ms("2026-09-15T23:59:00.000Z"),
    );
    seed(home.path(), &[task(every.clone()), task(daily.clone())]);
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    // 取会话的期间墙钟回拨到 23:59:45：每日的仍到期，间隔的不到期了
    let rollback = clock.clone();
    sessions.on_resolve(once(move || {
        rollback.jump(-15_000);
        Ok(())
    }));
    let _schedule = open(home.path(), clock, sessions.clone());
    settle().await;
    assert_eq!(resolved(&sessions).len(), 1);
    let delivered = sessions.delivered();
    assert_eq!(delivered.len(), 1);
    assert!(delivered[0].text.contains("Due daily"));
    assert!(!delivered[0].text.contains("Future interval"));
    let tasks = stored(home.path());
    assert_eq!(tasks["rollback-every"], before["rollback-every"]);
    assert_eq!(
        tasks["rollback-daily"],
        json!({
            "sessionId": "original", "status": "active",
            "record": retargeted(&daily, "2026-09-16T23:59:30.000Z"),
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": "2026-09-15T23:59:30.000Z", "deliveredAt": "2026-09-15T23:59:45.000Z",
                "messageId": "message-1", "prompt": "Due daily",
            }] },
            "lastDelivery": receipt("2026-09-15T23:59:30.000Z", "2026-09-15T23:59:45.000Z", "message-1"),
        })
    );
    advance(14_999).await;
    assert_eq!(sessions.delivered().len(), 1);
    advance(1).await;
    let delivered = sessions.delivered();
    assert_eq!(delivered.len(), 2);
    assert!(delivered[1].text.contains("Future interval"));
    assert!(!delivered[1].text.contains("Due daily"));
    assert_eq!(
        stored(home.path())["rollback-every"],
        json!({
            "sessionId": "original", "status": "active",
            "record": retargeted(&every, "2026-09-16T00:05:00.000Z"),
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": "2026-09-16T00:00:00.000Z", "deliveredAt": "2026-09-16T00:00:00.000Z",
                "messageId": "message-2", "prompt": "Future interval",
            }] },
            "lastDelivery": receipt("2026-09-16T00:00:00.000Z", "2026-09-16T00:00:00.000Z", "message-2"),
        })
    );
}

#[tokio::test(start_paused = true)]
async fn a_mixed_batch_that_becomes_entirely_future_during_resolution_is_rearmed_without_delivery()
{
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(NOW);
    seed(
        home.path(),
        &[
            task(daily(
                "future-daily",
                "Daily later",
                "08:00:00",
                "Asia/Shanghai",
                ms(NOW) - 1_000,
            )),
            task(every(
                "future-every",
                "Interval later",
                300,
                ms(NOW) - 300_000,
            )),
        ],
    );
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    let rollback = clock.clone();
    sessions.on_resolve(once(move || {
        rollback.jump(-1_000);
        Ok(())
    }));
    let _schedule = open(home.path(), clock, sessions.clone());
    settle().await;
    assert!(sessions.delivered().is_empty());
    assert_eq!(stored(home.path()), before);
    advance(999).await;
    assert_eq!(resolved(&sessions).len(), 1);
    advance(1).await;
    assert_eq!(resolved(&sessions).len(), 2);
    let delivered = sessions.delivered();
    assert_eq!(delivered.len(), 1);
    assert!(delivered[0].text.contains("Daily later"));
    assert!(delivered[0].text.contains("Interval later"));
    let tasks = stored(home.path());
    assert_eq!(
        [
            &tasks["future-daily"]["record"]["scheduledAt"],
            &tasks["future-every"]["record"]["scheduledAt"]
        ],
        ["2026-09-17T00:00:00.000Z", "2026-09-16T00:05:00.000Z"]
    );
    let last = receipt(
        "2026-09-16T00:00:00.000Z",
        "2026-09-16T00:00:00.000Z",
        "message-1",
    );
    assert_eq!(
        [
            &tasks["future-daily"]["lastDelivery"],
            &tasks["future-every"]["lastDelivery"]
        ],
        [&last, &last]
    );
}

#[tokio::test(start_paused = true)]
async fn a_failed_run_chat_is_a_failed_delivery_and_never_falls_back_to_the_main_chat() {
    let home = tempfile::tempdir().unwrap();
    let mut record = every("fresh", "Fresh", 60, ms(NOW) - 60_000);
    record.run = record.run.with(RunChange {
        new_chat_per_run: Some(true),
        archive_successful_runs: Some(true),
    });
    seed(home.path(), &[task(record)]);
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    sessions
        .fail_runs
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert!(sessions.delivered().is_empty());
    assert_eq!(stored(home.path()), before);
}

#[tokio::test(start_paused = true)]
async fn a_task_is_kept_when_its_session_cannot_be_resolved() {
    let home = tempfile::tempdir().unwrap();
    seed(
        home.path(),
        &[task(after("missing", "Missing", 1, ms(NOW) - 2_000))],
    );
    let before = stored(home.path());
    let sessions = FakeSessions::new();
    sessions.set_missing("original");
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert_eq!(resolved(&sessions).len(), 1);
    assert!(sessions.delivered().is_empty());
    assert_eq!(stored(home.path()), before);
}

#[tokio::test(start_paused = true)]
async fn an_enqueued_task_is_kept_when_the_session_does_not_acknowledge_durability() {
    let home = tempfile::tempdir().unwrap();
    seed(
        home.path(),
        &[task(after("unacknowledged", "Keep", 1, ms(NOW) - 2_000))],
    );
    let sessions = FakeSessions::new();
    let attempts = failing_deliveries(&sessions, usize::MAX);
    let _schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    settle().await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    let row = &stored(home.path())["unacknowledged"];
    assert_eq!(row["status"], "active");
    assert!(row.get("lastDelivery").is_none());
}

#[tokio::test(start_paused = true)]
async fn a_recurring_task_ends_after_the_final_representable_occurrence() {
    let home = tempfile::tempdir().unwrap();
    let record = every("last", "Last", 300, ms("9999-12-31T23:49:59.999Z"));
    seed(home.path(), &[task(record.clone())]);
    let sessions = FakeSessions::new();
    let _schedule = open(
        home.path(),
        TestClock::at("9999-12-31T23:59:59.999Z"),
        sessions.clone(),
    );
    settle().await;
    assert_eq!(
        stored(home.path()),
        json!({ "last": {
            "sessionId": "original", "status": "inactive",
            "record": retargeted(&record, "9999-12-31T23:59:59.999Z"),
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": "9999-12-31T23:59:59.999Z", "deliveredAt": "9999-12-31T23:59:59.999Z",
                "messageId": "message-1", "prompt": "Last",
            }] },
            "lastDelivery": receipt("9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z", "message-1"),
        } })
    );
}

#[tokio::test(start_paused = true)]
async fn the_final_daily_occurrence_is_kept_as_the_ended_target_without_rearming() {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at("9999-12-31T23:59:59.999Z");
    let record = daily(
        "daily-last",
        "Last daily",
        "23:59:59.999",
        "UTC",
        ms("9999-12-29T00:00:00.000Z"),
    );
    seed(home.path(), &[task(record.clone())]);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), clock.clone(), sessions.clone());
    settle().await;
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(
        stored(home.path()),
        json!({ "daily-last": {
            "sessionId": "original", "status": "inactive",
            "record": retargeted(&record, "9999-12-31T23:59:59.999Z"),
            "deliveryHistory": { "earlierRecordsUnavailable": true, "earlierRecordsPruned": false, "records": [{
                "scheduledAt": "9999-12-31T23:59:59.999Z", "deliveredAt": "9999-12-31T23:59:59.999Z",
                "messageId": "message-1", "prompt": "Last daily",
            }] },
            "lastDelivery": receipt("9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z", "message-1"),
        } })
    );
    // 再投一轮：9999 年末建不了任务，管理改动唤醒不了，改为重开服务（打开时投一轮）
    schedule.stop();
    drop(schedule);
    let _reopened = open(home.path(), clock, sessions.clone());
    settle().await;
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(resolved(&sessions).len(), 1);
}

#[tokio::test(start_paused = true)]
async fn management_wakes_while_a_delivery_waits_for_session_resolution_deliver_once() {
    let home = tempfile::tempdir().unwrap();
    seed(
        home.path(),
        &[task(after("waiting", "Wait", 1, ms(NOW) - 2_000))],
    );
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    let wakes = Wakes::default();
    let (weak, queued) = (Arc::downgrade(&schedule), wakes.clone());
    sessions.on_resolve(once(move || {
        wake_twice(&weak, &queued);
        Ok(())
    }));
    settle().await;
    join(&wakes).await;
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(stored(home.path())["waiting"]["status"], "inactive");
    // 停下之后管理改动不再受理，也就不再唤醒投递
    schedule.stop();
    let request = json!({ "prompt": "Wake", "title": "Wake", "after_seconds": 60 });
    assert!(matches!(
        schedule.create("wake", &request).await,
        Err(Failure::Stopping)
    ));
    advance(0).await;
    assert_eq!(sessions.delivered().len(), 1);
}

#[derive(Clone, Copy)]
enum Stage {
    Resolution,
    Flush,
}

/// 投递的某一步期间来了两次管理改动：只投一次、任务照常前进；停下之后不再投递。
async fn wakes_during_delivery(record: ScheduleRecord, stage: Stage) {
    let home = tempfile::tempdir().unwrap();
    seed(home.path(), &[task(record)]);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    let wakes = Wakes::default();
    let (weak, queued) = (Arc::downgrade(&schedule), wakes.clone());
    let hook = once(move || {
        wake_twice(&weak, &queued);
        Ok(())
    });
    match stage {
        Stage::Resolution => sessions.on_resolve(hook),
        Stage::Flush => sessions.on_deliver(hook),
    }
    settle().await;
    join(&wakes).await;
    assert_eq!(sessions.delivered().len(), 1);
    let row = &stored(home.path())["recurring-wake"];
    assert_eq!(row["status"], "active");
    assert_eq!(row["lastDelivery"]["messageId"], "message-1");
    schedule.stop();
    advance(86_400_000).await;
    assert_eq!(sessions.delivered().len(), 1);
}

fn every_wake() -> ScheduleRecord {
    every("recurring-wake", "Repeat", 300, ms(NOW) - 300_000)
}

fn daily_wake() -> ScheduleRecord {
    daily(
        "recurring-wake",
        "Repeat",
        "00:00:00",
        "UTC",
        ms("2026-09-15T00:00:00.000Z"),
    )
}

#[tokio::test(start_paused = true)]
async fn an_every_task_keeps_one_delivery_after_wakes_during_resolution_and_none_after_stopping() {
    wakes_during_delivery(every_wake(), Stage::Resolution).await;
}

#[tokio::test(start_paused = true)]
async fn an_every_task_keeps_one_delivery_after_wakes_during_flush_and_none_after_stopping() {
    wakes_during_delivery(every_wake(), Stage::Flush).await;
}

#[tokio::test(start_paused = true)]
async fn a_daily_task_keeps_one_delivery_after_wakes_during_resolution_and_none_after_stopping() {
    wakes_during_delivery(daily_wake(), Stage::Resolution).await;
}

#[tokio::test(start_paused = true)]
async fn a_daily_task_keeps_one_delivery_after_wakes_during_flush_and_none_after_stopping() {
    wakes_during_delivery(daily_wake(), Stage::Flush).await;
}

/// `count` 个一起到期的一次性任务，第一个投递的期间停下（0.12 在第一次 commit 里 dispose）：投了的照常写下，后面的不再开始，
/// 也不再等定时器。
async fn stops_between_committed_tasks(count: usize) {
    let home = tempfile::tempdir().unwrap();
    let tasks: Vec<Task> = (0..count)
        .map(|index| task(after(&format!("stop-{index}"), "Stop", 1, ms(NOW) - 2_000)))
        .collect();
    seed(home.path(), &tasks);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(NOW), sessions.clone());
    let stopping = Arc::downgrade(&schedule);
    sessions.on_deliver(once(move || {
        stopping.upgrade().unwrap().stop();
        Ok(())
    }));
    settle().await;
    assert_eq!(resolved(&sessions).len(), 1);
    assert_eq!(sessions.delivered().len(), 1);
    let tasks = stored(home.path());
    let statuses: Vec<&Value> = tasks
        .as_object()
        .unwrap()
        .values()
        .map(|task| &task["status"])
        .collect();
    assert_eq!(statuses.len(), count);
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == "active")
            .count(),
        count - 1
    );
    assert_eq!(tasks["stop-0"]["status"], "inactive");
    advance(86_400_000).await;
    assert_eq!(sessions.delivered().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn stopping_after_the_only_due_task_commits_arms_no_new_timer() {
    stops_between_committed_tasks(1).await;
}

#[tokio::test(start_paused = true)]
async fn stopping_between_two_due_tasks_commits_the_first_and_starts_no_more() {
    stops_between_committed_tasks(2).await;
}

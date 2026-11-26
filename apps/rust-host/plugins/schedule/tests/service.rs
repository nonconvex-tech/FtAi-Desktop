//! 由 0.12 的 `packages/plugins/schedule/tests/plugin.test.ts` 翻译：服务层的建、列、目录、删与发送记录，到点投递留下的
//! 回执与重启后的保留，归档时的未结束任务与停下。服务直接在临时目录上打开
//! （`support::open`），0.12 的 `sessionController.resolveAgent`、`agent.followup` 与 `sessions.flush` 换成假会话的
//! `resolve` 与 `deliver`；`schedule/changed` 的次数数 `watch()` 收到的条数（订阅时先推的那条不算）。期望值、错误码与
//! 英文说明照抄 0.12。
//!
//! 与 0.12 写法不同的地方：
//! - `vi.advanceTimersByTimeAsync` 换成让暂停的 tokio 时间自己走（[`elapse`]），途中的定时器按各自的时刻触发。
//! - 「stops a Session whose create write is still in flight」：Rust 的改动在队列里不让出线程、存储也没有写入钩子，改在
//!   多线程运行时里让一次立即运行停在假会话的投递里占住队列（[`QueueGate`]），新建排在它后面、停下再排在新建后面。
//! - 「reports a Session its active reminders and deletes them on a stop request」只翻服务层的 `unfinished` 与
//!   `stop_session_tasks`：`workspace/session-activity` 瀑布的拼接与插件停用时撤销监听是 lib.rs 的接线，不在服务层。
//!
//! 没翻的：
//! - 存储写入的失败注入（`failNextWrites`、`gatedScheduleBackend` 的删除失败），Rust 的存储没有注入点：
//!   「notifies observers when a stop removes part of the set before a delete fails」、「reports a stop failure whose
//!   rejection reason is not an Error」（另外不是 Error 的拒绝原因是 JS 特有的）、「attempts every row and notifies
//!   nothing when the first stop delete fails」、「notifies only successful durable changes and retains state after a
//!   failed delete」，以及「keeps an active task without a receipt or change notification after %s failure」的 write 一例。
//! - 「contains a throwing change listener but still persists the task and arms the timer」：订阅者是通道、不会抛，
//!   断言的是 `logger.warn` 的内容与 vitest 的定时器个数。
//! - 「keeps the key mismatch diagnostic when closing the mismatched domain fails」：存储域关闭的失败注入与 `logger.warn`。
//! - 「registers no tools for existing roots or their owned children」与「registers no tools for a new root and rejects
//!   management after service teardown」的前一半：0.12 的工具在另一个插件里、服务不注册；Rust 的插件自己注册四个工具
//!   （lib.rs），不是服务层的事。后一半（停下之后拒绝）翻了。
//! - 「warns for loaded active legacy reminders but not completed history」、「warns that a readable legacy stream must be
//!   recreated」：旧版会话事件 Rust 不移植，断言的也是 `logger.warn` 的内容。
mod support;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ftai_plugin_schedule::rules::{self, ScheduleRecord};
use ftai_plugin_schedule::service::{Failure, Outcome, Schedule};
use ftai_plugin_schedule::store::Store;
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::types::ScheduleTriggerResult;
use serde_json::{Map, Value, json};
use support::{FakeSessions, TestClock, catalog_json, open, settle, storages, stored};
use tokio::sync::mpsc::UnboundedReceiver;

const START: &str = "2026-09-16T00:00:00.000Z";

/// `Date.parse`：规范的 UTC 时刻，毫秒可以省略。
fn ms(text: &str) -> i64 {
    let canonical = if text.len() == 20 {
        format!("{}.000Z", &text[..19])
    } else {
        text.to_owned()
    };
    parse_canonical_instant(&canonical).unwrap_or_else(|| panic!("not a canonical instant: {text}"))
}

/// 0.12 的 `vi.advanceTimersByTimeAsync(ms)`：让暂停的 tokio 时间自己走到 `ms` 之后，途中的定时器按各自的时刻依次触发
/// （`support::advance` 一步跳过去，中间到期的会在终点一起投递），再让投递跑完。
async fn elapse(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
    settle().await;
}

/// 订阅改动，吃掉订阅时先推的那一条（之后收到的才对应 0.12 的 `schedule/changed`）。
fn watch(schedule: &Schedule) -> UnboundedReceiver<()> {
    let mut changes = schedule.watch();
    changes
        .try_recv()
        .expect("watch pushes once on subscription");
    changes
}

/// 订阅之后到现在的改动条数。
fn changes(receiver: &mut UnboundedReceiver<()>) -> usize {
    std::iter::from_fn(|| receiver.try_recv().ok()).count()
}

/// 两个 JSON 对象合在一起（0.12 的 `{ ...base, ...extra }`）。
fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

/// 目录里的一项：0.12 的 `{ ...record, sessionId, status }`，有最后一次投递时再加上 `lastDelivery`。
fn entry(
    record: &ScheduleRecord,
    session_id: &str,
    status: &str,
    last_delivery: Option<Value>,
) -> Value {
    let mut entry = record.to_json();
    entry.insert("sessionId".into(), session_id.into());
    entry.insert("status".into(), status.into());
    if let Some(receipt) = last_delivery {
        entry.insert("lastDelivery".into(), receipt);
    }
    Value::Object(entry)
}

/// 新建的任务在存储里的样子：空的已知发送记录。
fn fresh_task(record: &ScheduleRecord, session_id: &str) -> Value {
    json!({
        "record": record,
        "sessionId": session_id,
        "status": "active",
        "deliveryHistory": { "records": [], "earlierRecordsUnavailable": false },
    })
}

/// 照 0.12 写下的格式直接写存储文件，表按给出的键与顺序。
fn write_table(home: &Path, tasks: Value) {
    let dir = storages(home);
    std::fs::create_dir_all(&dir).unwrap();
    let document = json!({
        "unit": { "name": "schedule", "version": 1 },
        "global": null,
        "tables": { "tasks": tasks },
    });
    let text = format!("{}\n", serde_json::to_string_pretty(&document).unwrap());
    std::fs::write(dir.join("schedule.json"), text).unwrap();
}

/// 写一组任务，键是各自的记录 id（0.12 测试在服务装载前经存储域写进去的）。
fn write_tasks(home: &Path, tasks: &[Value]) {
    let table: Map<String, Value> = tasks
        .iter()
        .map(|task| {
            (
                task["record"]["id"].as_str().unwrap().to_owned(),
                task.clone(),
            )
        })
        .collect();
    write_table(home, Value::Object(table));
}

/// 输入错误的码与说明（0.12 的 `ScheduleInputError`）。
#[track_caller]
fn input<T: std::fmt::Debug>(outcome: Outcome<T>) -> (&'static str, String) {
    match outcome {
        Err(Failure::Input { code, message }) => (code, message),
        other => panic!("expected an input failure, got {other:?}"),
    }
}

/// 占住任务队列（0.12 测试里卡住存储写入的 `gatedScheduleBackend`）：Rust 的改动与投递在队列里不让出线程，只能在
/// 多线程运行时里让一次「立即运行」停在假会话的投递里——它拿着队列，之后交出去的操作在队列里依次排着，直到放行。
/// 拦的是 `session_id` 上一个一小时后的任务。
struct QueueGate {
    release: std::sync::mpsc::Sender<()>,
    holder: tokio::task::JoinHandle<Outcome<ScheduleTriggerResult>>,
}

impl QueueGate {
    async fn hold(
        schedule: &Arc<Schedule>,
        sessions: &FakeSessions,
        session_id: &'static str,
    ) -> QueueGate {
        let blocker = schedule
            .create(
                session_id,
                &json!({ "prompt": "Blocks queue", "after_seconds": 3_600, "title": "Blocks queue" }),
            )
            .await
            .unwrap();
        let (entered, on_entered) = tokio::sync::oneshot::channel();
        let (release, on_release) = std::sync::mpsc::channel::<()>();
        let mut pending = Some((entered, on_release));
        sessions.on_deliver(move |_| {
            if let Some((entered, on_release)) = pending.take() {
                let _ = entered.send(());
                // 阻塞这个工作线程，队列一直拿在手里；测试中途失败时发送端随之丢掉，这里随即返回
                let _ = on_release.recv();
            }
            Ok(())
        });
        let holder = tokio::spawn({
            let schedule = schedule.clone();
            async move { schedule.trigger(session_id, &blocker.id).await }
        });
        on_entered.await.unwrap();
        QueueGate { release, holder }
    }

    async fn release(self) {
        self.release.send(()).unwrap();
        self.holder.await.unwrap().unwrap();
    }
}

/// 等刚交出去的操作在另一个工作线程上跑到排队的地方。
async fn queued() {
    tokio::time::sleep(Duration::from_millis(50)).await;
}

// ── shared Schedule management ──────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn initializes_a_new_task_with_empty_known_delivery_history() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    let record = schedule
        .create(
            "new-history",
            &json!({ "prompt": "Later", "after_seconds": 60, "title": "Later" }),
        )
        .await
        .unwrap();
    assert_eq!(
        stored(home.path())[&record.id],
        fresh_task(&record, "new-history")
    );
}

#[tokio::test(start_paused = true)]
async fn returns_an_empty_catalog_when_the_host_has_no_active_reminders() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    assert_eq!(catalog_json(&schedule), Vec::<Value>::new());
}

#[tokio::test(start_paused = true)]
async fn reports_a_session_its_active_reminders_and_deletes_them_on_a_stop_request() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    let session = "archive-admission";
    // 没有任务的会话没有自己的活动
    assert_eq!(schedule.unfinished(session).unwrap(), vec![]);
    let created = schedule
        .create(
            session,
            &json!({ "prompt": "check the build", "after_seconds": 3_600, "title": "Check the build" }),
        )
        .await
        .unwrap();
    // 进行中的任务是拒绝归档的理由，并且说出要停下的是哪个
    let unfinished = schedule.unfinished(session).unwrap();
    assert_eq!(unfinished, vec![created.clone()]);
    assert_eq!(unfinished[0].title, "Check the build");
    assert_eq!(schedule.unfinished("archive-cold").unwrap(), vec![]);
    // 停下删掉进行中的任务，第二次就没有可停的了
    schedule.stop_session_tasks(session).await.unwrap();
    assert_eq!(catalog_json(&schedule), Vec::<Value>::new());
    schedule.stop_session_tasks(session).await.unwrap();
    assert_eq!(catalog_json(&schedule), Vec::<Value>::new());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stops_a_session_whose_create_is_still_waiting_in_the_queue() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    let session = "stop-while-creating";
    // 占住队列的任务也在这个会话上，停下时一起删
    let gate = QueueGate::hold(&schedule, &sessions, session).await;
    let creating = tokio::spawn({
        let schedule = schedule.clone();
        async move {
            schedule
                .create(
                    session,
                    &json!({ "prompt": "check the build", "after_seconds": 60, "title": "Check the build" }),
                )
                .await
        }
    });
    queued().await;
    let stopping = tokio::spawn({
        let schedule = schedule.clone();
        async move { schedule.stop_session_tasks(session).await }
    });
    queued().await;
    // 在队列外读表的停下这时已经返回了，读到的表里还没有它该删的那一行
    assert!(!stopping.is_finished());
    gate.release().await;
    creating.await.unwrap().unwrap();
    stopping.await.unwrap().unwrap();
    // 停下排在新建之后，看得到写下的那一行并删掉：取消归档之后不会有到点的提醒
    assert_eq!(schedule.list(session).unwrap(), vec![]);
    assert_eq!(catalog_json(&schedule), Vec::<Value>::new());
}

#[tokio::test(start_paused = true)]
async fn catalogs_persisted_reminders_across_cold_sessions_in_target_and_identity_order() {
    let home = tempfile::tempdir().unwrap();
    let now = ms(START);
    let first_session = "cold-first";
    let second_session = "cold-second";
    let recurring = rules::create_every("schedule-z", "Repeat", 300.0, now, "Repeat").unwrap();
    let delayed = rules::create_after("schedule-first", "Soon", 60.0, now, "Soon").unwrap();
    let absolute = rules::create_at(
        "schedule-a",
        "At target",
        &json!("2026-09-16T00:05:00Z"),
        now,
        "At target",
    )
    .unwrap();
    write_tasks(
        home.path(),
        &[
            json!({ "sessionId": first_session, "record": recurring, "status": "active" }),
            json!({ "sessionId": second_session, "record": delayed, "status": "active" }),
            json!({ "sessionId": second_session, "record": absolute, "status": "active" }),
        ],
    );
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    let expected = vec![
        entry(&delayed, second_session, "active", None),
        entry(&absolute, second_session, "active", None),
        entry(&recurring, first_session, "active", None),
    ];
    assert_eq!(catalog_json(&schedule), expected);
    assert_eq!(catalog_json(&schedule), expected);
    // 读目录不取会话、不投递
    settle().await;
    assert!(sessions.resolved.lock().unwrap().is_empty());
    assert!(sessions.delivered().is_empty());
}

#[tokio::test(start_paused = true)]
async fn lists_and_deletes_a_cold_session_task_without_resolving_an_agent() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    let session = "cold";
    let record = schedule
        .create(
            session,
            &json!({ "prompt": "Later", "after_seconds": 60, "title": "Later" }),
        )
        .await
        .unwrap();
    assert_eq!(schedule.list(session).unwrap(), vec![record.clone()]);
    assert_eq!(
        catalog_json(&schedule),
        vec![entry(&record, session, "active", None)]
    );
    assert!(sessions.resolved.lock().unwrap().is_empty());
    assert_eq!(
        json!(schedule.delete(session, &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": true })
    );
    assert_eq!(schedule.list(session).unwrap(), vec![]);
    assert_eq!(catalog_json(&schedule), Vec::<Value>::new());
    assert!(sessions.resolved.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn does_not_delete_a_task_bound_to_another_session() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    let owner = "owner";
    let record = schedule
        .create(
            owner,
            &json!({ "prompt": "Private", "every_seconds": 300, "title": "Private" }),
        )
        .await
        .unwrap();
    assert_eq!(
        json!(schedule.delete("other", &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": false, "code": "schedule_not_found" })
    );
    assert_eq!(schedule.list(owner).unwrap(), vec![record.clone()]);
    assert_eq!(
        catalog_json(&schedule),
        vec![entry(&record, owner, "active", None)]
    );
}

#[tokio::test(start_paused = true)]
async fn allocates_different_identities_across_sessions_and_rejects_conflicting_selectors() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    let a = schedule
        .create(
            "a",
            &json!({ "prompt": "A", "after_seconds": 1, "title": "A" }),
        )
        .await
        .unwrap();
    let b = schedule
        .create(
            "b",
            &json!({ "prompt": "B", "at": "2026-09-17T00:00:00Z", "title": "B" }),
        )
        .await
        .unwrap();
    assert_ne!(a.id, b.id);
    let (_, message) = input(
        schedule
            .create(
                "a",
                &json!({ "prompt": "invalid", "at": "2026-09-17T00:00:00Z", "after_seconds": 1, "title": "invalid" }),
            )
            .await,
    );
    assert!(message.contains("Exactly one"), "{message}");
    assert_eq!(
        schedule.delete("a", "missing").await.unwrap().deleted,
        false
    );
}

#[tokio::test(start_paused = true)]
async fn rejects_daily_combined_with_another_selector_at_the_shared_service() {
    for selector in [
        json!({ "after_seconds": 60 }),
        json!({ "at": "2026-09-17T00:00:00Z" }),
        json!({ "every_seconds": 300 }),
    ] {
        let home = tempfile::tempdir().unwrap();
        let sessions = FakeSessions::new();
        let schedule = open(home.path(), TestClock::at(START), sessions.clone());
        let request = with(
            json!({
                "prompt": "Conflicting rule", "title": "Conflicting rule",
                "daily": { "time": "23:00:00", "time_zone": "Asia/Shanghai" },
            }),
            selector.clone(),
        );
        let (_, message) = input(schedule.create("daily-conflict", &request).await);
        assert!(message.contains("Exactly one"), "{selector}: {message}");
        assert_eq!(catalog_json(&schedule), Vec::<Value>::new(), "{selector}");
        assert!(sessions.resolved.lock().unwrap().is_empty(), "{selector}");
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_weekly_combined_with_another_selector_at_the_shared_service() {
    for selector in [
        json!({ "after_seconds": 60 }),
        json!({ "at": "2026-09-17T00:00:00Z" }),
        json!({ "every_seconds": 300 }),
        json!({ "daily": { "time": "23:00:00", "time_zone": "Asia/Shanghai" } }),
    ] {
        let home = tempfile::tempdir().unwrap();
        let sessions = FakeSessions::new();
        let schedule = open(home.path(), TestClock::at(START), sessions.clone());
        let request = with(
            json!({
                "prompt": "Conflicting rule", "title": "Conflicting rule",
                "weekly": { "time": "09:00:00", "time_zone": "Asia/Shanghai", "weekdays": [1, 3] },
            }),
            selector.clone(),
        );
        let (_, message) = input(schedule.create("weekly-conflict", &request).await);
        assert!(message.contains("Exactly one"), "{selector}: {message}");
        assert_eq!(catalog_json(&schedule), Vec::<Value>::new(), "{selector}");
        assert!(sessions.resolved.lock().unwrap().is_empty(), "{selector}");
    }
}

// ── retained Schedule delivery ──────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn keeps_ended_tasks_through_restart_without_redelivery_and_deletes_only_within_their_session_binding()
 {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(START);
    let session = "retained";
    let first_sessions = FakeSessions::new();
    let first = open(home.path(), clock.clone(), first_sessions.clone());
    let record = first
        .create(
            session,
            &json!({ "prompt": "Retain me", "after_seconds": 1, "title": "Retain me" }),
        )
        .await
        .unwrap();
    elapse(1_000).await;
    let catalog = catalog_json(&first);
    let message_id = first_sessions.delivered()[0].message_id.clone();
    assert_eq!(
        catalog,
        vec![entry(
            &record,
            session,
            "inactive",
            Some(json!({
                "scheduledAt": record.scheduled_at,
                "deliveredAt": "2026-09-16T00:00:01.000Z",
                "messageId": message_id,
            })),
        )]
    );
    assert_eq!(first.list(session).unwrap(), vec![]);

    first.stop();
    let second_sessions = FakeSessions::new();
    let second = open(home.path(), clock.clone(), second_sessions.clone());
    elapse(86_400_000).await;
    assert_eq!(catalog_json(&second), catalog);
    assert_eq!(second.list(session).unwrap(), vec![]);
    assert!(second_sessions.resolved.lock().unwrap().is_empty());
    assert!(second_sessions.delivered().is_empty());
    assert_eq!(
        json!(second.delete("other", &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": false, "code": "schedule_not_found" })
    );
    assert_eq!(catalog_json(&second), catalog);
    let delivered = json!(
        second
            .history(session, &record.id, &json!(100), None)
            .unwrap()
    );
    let records = delivered["records"].as_array().unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["prompt"], "Retain me");
    assert_eq!(
        json!(second.delete(session, &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": true })
    );
    assert_eq!(catalog_json(&second), Vec::<Value>::new());
    assert_eq!(
        json!(
            second
                .history(session, &record.id, &json!(100), None)
                .unwrap()
        ),
        json!({ "id": record.id, "code": "schedule_not_found" })
    );

    second.stop();
    let third_sessions = FakeSessions::new();
    let third = open(home.path(), clock, third_sessions.clone());
    assert_eq!(catalog_json(&third), Vec::<Value>::new());
    assert_eq!(third.list(session).unwrap(), vec![]);
    assert_eq!(
        json!(
            third
                .history(session, &record.id, &json!(100), None)
                .unwrap()
        ),
        json!({ "id": record.id, "code": "schedule_not_found" })
    );
    settle().await;
    assert!(third_sessions.resolved.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn keeps_an_active_task_without_a_receipt_or_change_notification_after_a_flush_failure() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    let session = "failed-delivery";
    // 0.12 的 `flush.mockRejectedValueOnce`：第一次投递没被会话确认
    let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    sessions.on_deliver({
        let attempts = attempts.clone();
        move |_| {
            let attempt = attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            anyhow::ensure!(attempt > 1, "flush failed");
            Ok(())
        }
    });
    let record = schedule
        .create(
            session,
            &json!({ "prompt": "Keep pending", "after_seconds": 1, "title": "Keep pending" }),
        )
        .await
        .unwrap();
    let mut changed = watch(&schedule);
    elapse(1_000).await;
    assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(changes(&mut changed), 0);
    assert_eq!(
        catalog_json(&schedule),
        vec![entry(&record, session, "active", None)]
    );
    assert_eq!(schedule.list(session).unwrap(), vec![record.clone()]);
    assert_eq!(
        stored(home.path())[&record.id],
        fresh_task(&record, session)
    );
    // 投递失败的任务不自动重试
    elapse(86_400_000).await;
    assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1);
}

// ── Schedule activation and shutdown ────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn reads_pre_existing_bindings_and_retains_delivery_receipts_for_one_shot_and_recurring_tasks()
 {
    let home = tempfile::tempdir().unwrap();
    let session = "restored";
    let pending = rules::create_after("persisted", "Restored", 1.0, ms(START), "Restored").unwrap();
    write_tasks(
        home.path(),
        &[json!({ "sessionId": session, "record": pending, "status": "active" })],
    );
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    schedule
        .create(
            session,
            &json!({ "prompt": "Recurring", "every_seconds": 300, "title": "Recurring" }),
        )
        .await
        .unwrap();
    let mut changed = watch(&schedule);
    elapse(300_000).await;
    let delivered = sessions.delivered();
    assert_eq!(delivered.len(), 2);
    let remaining = schedule.list(session).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].kind(), "every");
    assert_eq!(remaining[0].scheduled_at, "2026-09-16T00:10:00.000Z");
    assert_eq!(
        catalog_json(&schedule),
        vec![
            entry(
                &pending,
                session,
                "inactive",
                Some(json!({
                    "scheduledAt": pending.scheduled_at,
                    "deliveredAt": "2026-09-16T00:00:01.000Z",
                    "messageId": delivered[0].message_id,
                })),
            ),
            entry(
                &remaining[0],
                session,
                "active",
                Some(json!({
                    "scheduledAt": "2026-09-16T00:05:00.000Z",
                    "deliveredAt": "2026-09-16T00:05:00.000Z",
                    "messageId": delivered[1].message_id,
                })),
            ),
        ]
    );
    assert_eq!(changes(&mut changed), 2);
}

#[test]
fn rejects_a_persisted_task_whose_table_key_disagrees_with_its_record_identity() {
    let home = tempfile::tempdir().unwrap();
    let record = rules::create_after("actual", "Mismatch", 60.0, ms(START), "Mismatch").unwrap();
    write_table(
        home.path(),
        json!({ "different": { "sessionId": "bound", "record": record, "status": "active" } }),
    );
    let error = Store::open(&storages(home.path()))
        .err()
        .expect("the mismatched store must not open");
    assert!(
        format!("{error:#}").contains("differs from record id"),
        "{error:#}"
    );
}

#[tokio::test(start_paused = true)]
async fn rejects_management_after_the_service_stops() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    schedule.stop();
    // 0.12 的 'Schedule service is stopping'
    assert!(matches!(
        schedule.delete("new-root", "gone").await,
        Err(Failure::Stopping)
    ));
}

#[tokio::test(start_paused = true)]
async fn rejects_a_missing_creation_selector_at_the_shared_service_entry() {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(START);
    let schedule = open(home.path(), clock.clone(), FakeSessions::new());
    let expected = (
        "invalid_selector",
        "Exactly one reminder selector is required.".to_owned(),
    );
    assert_eq!(
        input(
            schedule
                .create(
                    "caller",
                    &json!({ "prompt": "Missing schedule", "title": "Missing schedule" })
                )
                .await
        ),
        expected
    );
    let at = ftai_plugin_schedule::time::iso(ms(START) + 60_000);
    assert_eq!(
        input(
            schedule
                .create(
                    "caller",
                    &json!({
                        "prompt": "Conflicting selectors", "title": "Conflicting selectors",
                        "after_seconds": 60, "at": at,
                    }),
                )
                .await
        ),
        expected
    );
}

//! 由 0.12 的 `packages/plugins/schedule/tests/update-service.test.ts` 翻译：服务层修改任务的名字、指令与时间——一次修改
//! 只写一次任务、保留会话绑定、状态、最后一次投递与发送记录，与投递和其他改动在同一个先进先出的队列里，只有落盘的
//! 修改才通知。结果按 `UpdateOutcome::into_result(id)` 写成的 JSON（0.12 的 `ScheduleUpdateResult`）比对，期望值照抄 0.12。
//!
//! 与 0.12 写法不同的地方：
//! - 「写了几次」（`put` 的 spy）换成数 `watch()` 收到的改动（订阅时先推的那条不算）并比对存储文件；「没碰会话」换成
//!   假会话的 `resolve` 与 `deliver` 都没被调用。
//! - 0.12 直接改运行中的表把任务标成结束；Rust 持有任务的服务只在打开时读文件，改成在装载前写进存储，或停下、改文件、
//!   再打开（[`restart_with_status`]）。
//! - 卡住存储写入的 `gatePut`（「serializes competing saves…」「uses the fresh queue-time clock…」「rejects an absolute
//!   edit that became past…」「observes a deletion ordered before an edit…」）：Rust 的改动在队列里不让出线程、存储也
//!   没有写入钩子，改在多线程运行时里让一次立即运行停在假会话的投递里占住队列（[`QueueGate`]），墙钟换成只在测试拨的
//!   [`FixedClock`]。占队列的立即运行自己也写一次发送记录，改动条数里算上它。
//! - 「waits for %s delivery then observes the advanced target or ended status」：0.12 卡在会话的 flush 上、这时发来修改；
//!   Rust 在假会话的投递钩子里发出修改（投递在队列里不让出线程，修改在投递落盘之后才排上）。
//!
//! 没翻的：
//! - 「honors cancellation %s with no rollback after writing begins」、「checks cancellation after the task domain finishes
//!   opening」：AbortSignal 与存储域打开的等待，Rust 没有。
//! - 「rejects persistence failures without publishing the new rule and permits a later save」的写入失败注入
//!   （`failNextWrites`）；最后「停下之后拒绝」一句翻成 `rejects_an_update_after_the_service_stops`。
//! - 「does not emit until the accepted update write completes」：写入与通知在同一段同步代码里先后执行，中间没有可观察
//!   的点；「通知时表里已是新记录」（第一个用例里监听者的断言）同理。
//! - 「does not append historical Session events and registers no tool」的工具一半：Rust 的插件自己注册定时工具
//!   （lib.rs），不是服务层的事；会话一半翻成 `an_update_does_not_touch_the_session`。
mod support;

use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_plugin_schedule::rules::{self, ScheduleRecord};
use ftai_plugin_schedule::runtime;
use ftai_plugin_schedule::service::{Clock, Failure, Outcome, Schedule};
use ftai_plugin_schedule::store::{Status, Store};
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::types::ScheduleTriggerResult;
use ftai_plugin_schedule::update::Content;
use serde_json::{Map, Value, json};
use support::{FakeSessions, RETENTION, TestClock, open, settle, storages, stored};
use tokio::sync::mpsc::UnboundedReceiver;

const START: &str = "2026-09-16T00:00:00.125Z";
const SESSION: &str = "timing-owner";

/// `Date.parse`：规范的 UTC 时刻，毫秒可以省略。
fn ms(text: &str) -> i64 {
    let canonical = if text.len() == 20 {
        format!("{}.000Z", &text[..19])
    } else {
        text.to_owned()
    };
    parse_canonical_instant(&canonical).unwrap_or_else(|| panic!("not a canonical instant: {text}"))
}

/// 0.12 的 `vi.setSystemTime`：只拨墙钟，定时器不动。
fn set_time(clock: &TestClock, iso: &str) {
    clock.jump(ms(iso) - clock.now());
}

/// 0.12 的 `vi.advanceTimersByTimeAsync(ms)`：让暂停的 tokio 时间自己走，途中的定时器按各自的时刻触发，再让投递跑完。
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

fn changes(receiver: &mut UnboundedReceiver<()>) -> usize {
    std::iter::from_fn(|| receiver.try_recv().ok()).count()
}

/// 0.12 的 `{ ...base, ...extra }`。
fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

/// 服务装载前写进存储的任务（0.12 测试经存储域写），键是各自的记录 id。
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
    let dir = storages(home);
    std::fs::create_dir_all(&dir).unwrap();
    let document = json!({
        "unit": { "name": "schedule", "version": 1 },
        "global": null,
        "tables": { "tasks": table },
    });
    let text = format!("{}\n", serde_json::to_string_pretty(&document).unwrap());
    std::fs::write(dir.join("schedule.json"), text).unwrap();
}

fn file_text(home: &Path) -> String {
    std::fs::read_to_string(storages(home).join("schedule.json")).unwrap()
}

fn resolved(sessions: &FakeSessions) -> Vec<String> {
    sessions.resolved.lock().unwrap().clone()
}

/// 投递过两次的任务：最后一次投递，加上两条发送记录（更早的那条发的是另一份指令），更早的看不到了。
fn retained_task(record: &ScheduleRecord) -> Value {
    let last = json!({
        "scheduledAt": "2026-09-15T09:00:00.125Z",
        "deliveredAt": "2026-09-15T09:00:01.321Z",
        "messageId": "last",
    });
    json!({
        "sessionId": SESSION, "record": record, "status": "active", "lastDelivery": last,
        "deliveryHistory": { "earlierRecordsUnavailable": true, "records": [
            with(last.clone(), json!({ "messageId": "older", "prompt": "Older exact prompt" })),
            with(last.clone(), json!({ "prompt": record.prompt })),
        ] },
    })
}

/// 任务的整份发送记录作为一页（从新到旧）。
fn whole_history(id: &str, task: &Value) -> Value {
    let mut records = task["deliveryHistory"]["records"]
        .as_array()
        .unwrap()
        .clone();
    records.reverse();
    json!({
        "id": id, "records": records, "earlierRecordsUnavailable": true,
        "earlierRecordsPruned": false, "retention": { "days": 30, "records": 200 },
    })
}

/// 0.12 的 `service.update(request)`。
async fn update_with(
    schedule: &Schedule,
    session_id: &str,
    id: &str,
    expected: &Value,
    change: Option<&Value>,
    title: Option<&Value>,
    prompt: Option<&Value>,
) -> Value {
    json!(
        schedule
            .update(
                session_id,
                id,
                expected,
                change,
                Content {
                    title,
                    prompt,
                    ..Content::default()
                }
            )
            .await
            .unwrap()
            .into_result(id)
    )
}

/// 只改时间（0.12 测试的 `request(expected, change)`）。
async fn update(schedule: &Schedule, expected: &ScheduleRecord, change: Value) -> Value {
    update_with(
        schedule,
        SESSION,
        &expected.id,
        &json!(expected),
        Some(&change),
        None,
        None,
    )
    .await
}

/// 0.12 测试 `request` 的默认改动。
fn every_600() -> Value {
    json!({ "kind": "every", "every_seconds": 600 })
}

async fn create(schedule: &Schedule, prompt: &str, selector: Value) -> ScheduleRecord {
    schedule
        .create(
            SESSION,
            &with(json!({ "prompt": prompt, "title": prompt }), selector),
        )
        .await
        .unwrap()
}

/// 把存下的任务改成另一个状态：停下服务、改文件、再打开。
fn restart_with_status(
    home: &Path,
    schedule: &Schedule,
    clock: Arc<TestClock>,
    sessions: Arc<FakeSessions>,
    id: &str,
    status: Status,
) -> Arc<Schedule> {
    schedule.stop();
    let store = Store::open(&storages(home)).unwrap();
    let mut task = store.get(id).unwrap().unwrap();
    task.status = status;
    store.put(&task).unwrap();
    open(home, clock, sessions)
}

/// 多线程运行时里的墙钟：tokio 的时间在多线程运行时里不能暂停，墙钟定住、只在测试拨的时候变（0.12 的
/// `vi.setSystemTime`）。
struct FixedClock(AtomicI64);

impl FixedClock {
    fn at(iso: &str) -> Arc<FixedClock> {
        Arc::new(FixedClock(AtomicI64::new(ms(iso))))
    }

    fn set(&self, iso: &str) {
        self.0.store(ms(iso), Ordering::SeqCst);
    }
}

impl Clock for FixedClock {
    fn now(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// 用定住的墙钟打开持有任务的服务，并起定时投递（同 `support::open`）。
fn open_fixed(home: &Path, clock: Arc<FixedClock>, sessions: Arc<FakeSessions>) -> Arc<Schedule> {
    let store = Store::open(&storages(home)).expect("open the schedule store");
    let schedule = Arc::new(Schedule::new(store, RETENTION, clock, sessions));
    tokio::spawn(runtime::run(
        Arc::downgrade(&schedule),
        ftai_ext::presence::constant(ftai_ext::presence::Tier::Attended),
    ));
    schedule
}

/// 占住任务队列（0.12 的 `gatePut`）：让另一个会话上一个任务的「立即运行」停在假会话的投递里——它拿着队列，之后交出去
/// 的操作在队列里依次排着，直到放行。放行之后这次立即运行写一次发送记录。
struct QueueGate {
    release: std::sync::mpsc::Sender<()>,
    holder: tokio::task::JoinHandle<Outcome<ScheduleTriggerResult>>,
}

impl QueueGate {
    async fn hold(schedule: &Arc<Schedule>, sessions: &FakeSessions) -> QueueGate {
        const BLOCKER: &str = "queue-blocker";
        let blocker = schedule
            .create(
                BLOCKER,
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
            async move { schedule.trigger(BLOCKER, &blocker.id).await }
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

/// 在另一个任务里改时间（多线程用例里交出去排队）。
fn spawn_update(
    schedule: &Arc<Schedule>,
    expected: &ScheduleRecord,
    change: Value,
) -> tokio::task::JoinHandle<Value> {
    let (schedule, expected) = (schedule.clone(), expected.clone());
    tokio::spawn(async move { update(&schedule, &expected, change).await })
}

#[tokio::test(start_paused = true)]
async fn updates_daily_timing_in_one_task_write_while_preserving_session_exact_prompt_and_all_historical_receipts()
 {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(START);
    let record = rules::create_daily(
        "retained-daily",
        "Exact prompt\n\"quoted\"",
        &json!({ "time": "09:00:00.125", "time_zone": "UTC" }),
        ms(START),
        "Exact prompt",
    )
    .unwrap();
    let task = retained_task(&record);
    write_tasks(home.path(), &[task.clone()]);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), clock.clone(), sessions.clone());
    let mut changed = watch(&schedule);
    let result = update(
        &schedule,
        &record,
        json!({ "kind": "daily", "daily": { "time": "10:30:00.321", "time_zone": "Asia/Shanghai" } }),
    )
    .await;
    let updated = with(
        json!(record),
        json!({ "time": "10:30:00.321", "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-16T02:30:00.321Z" }),
    );
    assert_eq!(
        result,
        json!({ "id": record.id, "updated": true, "record": updated })
    );
    assert_eq!(
        stored(home.path())[&record.id],
        with(task.clone(), json!({ "record": updated }))
    );
    assert_eq!(changes(&mut changed), 1);
    assert_eq!(
        json!(
            schedule
                .history(SESSION, &record.id, &json!(100), None)
                .unwrap()
        ),
        whole_history(&record.id, &task)
    );
    settle().await;
    assert!(resolved(&sessions).is_empty());
    assert!(sessions.delivered().is_empty());

    schedule.stop();
    let restarted_sessions = FakeSessions::new();
    let restarted = open(home.path(), clock, restarted_sessions.clone());
    assert_eq!(
        stored(home.path())[&record.id],
        with(task, json!({ "record": updated }))
    );
    assert_eq!(json!(restarted.list(SESSION).unwrap()), json!([updated]));
    settle().await;
    assert!(resolved(&restarted_sessions).is_empty());
}

#[tokio::test(start_paused = true)]
async fn converts_the_retained_recurrence_kind_in_one_task_write_while_preserving_identity_status_receipt_and_history()
 {
    let home = tempfile::tempdir().unwrap();
    let record = rules::create_every(
        "kind-change",
        "Exact prompt\n\"quoted\"",
        300.0,
        ms(START),
        "Exact prompt",
    )
    .unwrap();
    let task = retained_task(&record);
    write_tasks(home.path(), &[task.clone()]);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    let mut changed = watch(&schedule);
    let updated = json!({
        "id": record.id, "kind": "daily", "title": "Exact prompt", "prompt": record.prompt, "time": "10:30:00.321",
        "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-16T02:30:00.321Z",
    });
    assert_eq!(
        update(
            &schedule,
            &record,
            json!({ "kind": "daily", "daily": { "time": "10:30:00.321", "time_zone": "Asia/Shanghai" } }),
        )
        .await,
        json!({ "id": record.id, "updated": true, "record": updated })
    );
    assert_eq!(
        stored(home.path())[&record.id],
        with(task.clone(), json!({ "record": updated }))
    );
    assert_eq!(changes(&mut changed), 1);
    assert_eq!(
        json!(
            schedule
                .history(SESSION, &record.id, &json!(100), None)
                .unwrap()
        ),
        whole_history(&record.id, &task)
    );
    settle().await;
    assert!(resolved(&sessions).is_empty());
    assert!(sessions.delivered().is_empty());
}

#[tokio::test(start_paused = true)]
async fn keeps_unchanged_timing_after_the_clock_moves_without_writes_or_events() {
    for kind in ["after", "every", "daily"] {
        let home = tempfile::tempdir().unwrap();
        let clock = TestClock::at(START);
        let sessions = FakeSessions::new();
        let schedule = open(home.path(), clock.clone(), sessions.clone());
        let selector = match kind {
            "after" => json!({ "after_seconds": 60 }),
            "every" => json!({ "every_seconds": 300 }),
            _ => json!({ "daily": { "time": "12:00:00.125", "time_zone": "US/Eastern" } }),
        };
        let record = create(&schedule, "No-op", selector).await;
        settle().await;
        let before = stored(home.path())[&record.id].clone();
        let text = file_text(home.path());
        let mut changed = watch(&schedule);
        set_time(&clock, "2026-09-17T00:00:00Z");
        let change = match record.kind() {
            "daily" => {
                json!({ "kind": "daily", "daily": { "time": "12:00:00.125", "time_zone": "America/New_York" } })
            }
            "every" => json!({ "kind": "every", "every_seconds": 300 }),
            _ => json!({ "kind": "at", "at": record.scheduled_at }),
        };
        assert_eq!(
            update(&schedule, &record, change).await,
            json!({ "id": record.id, "updated": false, "record": record }),
            "{kind}"
        );
        assert_eq!(stored(home.path())[&record.id], before, "{kind}");
        assert_eq!(file_text(home.path()), text, "{kind}");
        assert_eq!(changes(&mut changed), 0, "{kind}");
        assert!(resolved(&sessions).is_empty(), "{kind}");
    }
}

#[tokio::test(start_paused = true)]
async fn returns_lookup_and_ended_results_without_writes_events_or_session_activation() {
    let home = tempfile::tempdir().unwrap();
    let record = rules::create_every("keep", "Keep", 300.0, ms(START), "Keep").unwrap();
    write_tasks(
        home.path(),
        &[json!({
            "sessionId": SESSION, "record": record, "status": "inactive",
            "deliveryHistory": { "records": [], "earlierRecordsUnavailable": false },
        })],
    );
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    let text = file_text(home.path());
    let mut changed = watch(&schedule);
    let expected = json!(record);
    let change = every_600();
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            "missing",
            &expected,
            Some(&change),
            None,
            None
        )
        .await,
        json!({ "id": "missing", "updated": false, "code": "schedule_not_found" })
    );
    assert_eq!(
        update_with(
            &schedule,
            "other",
            &record.id,
            &expected,
            Some(&change),
            None,
            None
        )
        .await,
        json!({ "id": record.id, "updated": false, "code": "schedule_not_found" })
    );
    assert_eq!(
        update(&schedule, &record, every_600()).await,
        json!({ "id": record.id, "updated": false, "code": "schedule_ended" })
    );
    assert_eq!(file_text(home.path()), text);
    assert_eq!(changes(&mut changed), 0);
    settle().await;
    assert!(resolved(&sessions).is_empty());
}

#[tokio::test(start_paused = true)]
async fn rejects_malformed_expected_and_invalid_timing_at_the_service_without_writes_or_events() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    let record = create(&schedule, "Keep", json!({ "every_seconds": 300 })).await;
    let text = file_text(home.path());
    let mut changed = watch(&schedule);
    let invalid_expected = with(json!(record), json!({ "private": "private detail" }));
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            &record.id,
            &invalid_expected,
            Some(&every_600()),
            None,
            None
        )
        .await,
        json!({ "code": "invalid_rule", "message": "expected must be a complete valid Schedule record." })
    );
    assert_eq!(
        update(
            &schedule,
            &record,
            json!({ "kind": "every", "every_seconds": 59 })
        )
        .await["code"],
        "frequency_too_high"
    );
    assert_eq!(file_text(home.path()), text);
    assert_eq!(changes(&mut changed), 0);
    assert_eq!(schedule.list(SESSION).unwrap(), vec![record]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serializes_competing_saves_and_rejects_repeated_stale_snapshots_without_overwriting_the_accepted_rule()
 {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open_fixed(home.path(), FixedClock::at(START), sessions.clone());
    let record = create(&schedule, "Keep", json!({ "every_seconds": 300 })).await;
    let gate = QueueGate::hold(&schedule, &sessions).await;
    let mut changed = watch(&schedule);
    let first = spawn_update(&schedule, &record, every_600());
    queued().await;
    let second = spawn_update(
        &schedule,
        &record,
        json!({ "kind": "every", "every_seconds": 900 }),
    );
    queued().await;
    assert!(!second.is_finished());
    assert_eq!(stored(home.path())[&record.id]["record"], json!(record));
    gate.release().await;
    let first = first.await.unwrap();
    assert_eq!(first["updated"], true);
    assert_eq!(first["record"]["everySeconds"], 600);
    assert_eq!(
        second.await.unwrap(),
        json!({ "id": record.id, "updated": false, "code": "schedule_conflict" })
    );
    assert_eq!(
        update(&schedule, &record, every_600()).await,
        json!({ "id": record.id, "updated": false, "code": "schedule_conflict" })
    );
    // 占队列的立即运行写一次发送记录，修改只有第一次落了盘
    assert_eq!(changes(&mut changed), 2);
    assert_eq!(
        stored(home.path())[&record.id]["record"]["everySeconds"],
        600
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn uses_the_fresh_queue_time_clock_after_a_blocked_operation_rather_than_the_edit_request_time()
 {
    let home = tempfile::tempdir().unwrap();
    let clock = FixedClock::at(START);
    let sessions = FakeSessions::new();
    let schedule = open_fixed(home.path(), clock.clone(), sessions.clone());
    let record = create(&schedule, "Keep", json!({ "every_seconds": 300 })).await;
    let gate = QueueGate::hold(&schedule, &sessions).await;
    let edit = spawn_update(&schedule, &record, every_600());
    queued().await;
    clock.set("2026-09-16T00:00:45.321Z");
    gate.release().await;
    let result = edit.await.unwrap();
    assert_eq!(result["updated"], true);
    assert_eq!(result["record"]["scheduledAt"], "2026-09-16T00:10:45.321Z");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rejects_an_absolute_edit_that_became_past_while_waiting_behind_a_write() {
    let home = tempfile::tempdir().unwrap();
    let clock = FixedClock::at(START);
    let sessions = FakeSessions::new();
    let schedule = open_fixed(home.path(), clock.clone(), sessions.clone());
    let record = create(&schedule, "Keep", json!({ "after_seconds": 3_600 })).await;
    let gate = QueueGate::hold(&schedule, &sessions).await;
    let mut changed = watch(&schedule);
    let edit = spawn_update(
        &schedule,
        &record,
        json!({ "kind": "at", "at": "2026-09-16T00:01:00Z" }),
    );
    queued().await;
    clock.set("2026-09-16T00:02:00Z");
    gate.release().await;
    assert_eq!(edit.await.unwrap()["code"], "not_future");
    assert_eq!(stored(home.path())[&record.id]["record"], json!(record));
    // 只有占队列的立即运行写过
    assert_eq!(changes(&mut changed), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn observes_a_deletion_ordered_before_an_edit_in_the_same_fifo() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open_fixed(home.path(), FixedClock::at(START), sessions.clone());
    let record = create(&schedule, "Remove", json!({ "every_seconds": 300 })).await;
    let gate = QueueGate::hold(&schedule, &sessions).await;
    let mut changed = watch(&schedule);
    let deletion = tokio::spawn({
        let (schedule, id) = (schedule.clone(), record.id.clone());
        async move { schedule.delete(SESSION, &id).await }
    });
    queued().await;
    let edit = spawn_update(&schedule, &record, every_600());
    queued().await;
    gate.release().await;
    assert_eq!(
        json!(deletion.await.unwrap().unwrap()),
        json!({ "id": record.id, "deleted": true })
    );
    assert_eq!(
        edit.await.unwrap(),
        json!({ "id": record.id, "updated": false, "code": "schedule_not_found" })
    );
    // 立即运行的发送记录与删除；修改没写
    assert_eq!(changes(&mut changed), 2);
    assert!(stored(home.path()).get(&record.id).is_none());
}

#[tokio::test(start_paused = true)]
async fn waits_for_delivery_then_observes_the_advanced_target_or_ended_status() {
    for kind in ["every", "after", "daily"] {
        let home = tempfile::tempdir().unwrap();
        let sessions = FakeSessions::new();
        let schedule = open(home.path(), TestClock::at(START), sessions.clone());
        let selector = match kind {
            "every" => json!({ "every_seconds": 300 }),
            "after" => json!({ "after_seconds": 300 }),
            _ => json!({ "daily": { "time": "00:05:00.125", "time_zone": "UTC" } }),
        };
        let record = create(&schedule, "Deliver first", selector).await;
        settle().await;
        let change = match kind {
            "every" => every_600(),
            "after" => json!({ "kind": "at", "at": "2026-09-17T00:00:00Z" }),
            _ => {
                json!({ "kind": "daily", "daily": { "time": "00:10:00.125", "time_zone": "UTC" } })
            }
        };
        // 提醒写进会话、任务还没落盘的时候，界面发来修改
        let edit: Arc<Mutex<Option<tokio::task::JoinHandle<Value>>>> = Arc::default();
        sessions.on_deliver({
            let (edit, schedule, record) =
                (edit.clone(), Arc::downgrade(&schedule), record.clone());
            move |_| {
                let mut edit = edit.lock().unwrap();
                if edit.is_none()
                    && let Some(schedule) = schedule.upgrade()
                {
                    *edit = Some(spawn_update(&schedule, &record, change.clone()));
                }
                Ok(())
            }
        });
        let mut changed = watch(&schedule);
        elapse(300_000).await;
        let edit = edit
            .lock()
            .unwrap()
            .take()
            .expect("the edit is sent during the delivery");
        let code = if kind == "after" {
            "schedule_ended"
        } else {
            "schedule_conflict"
        };
        assert_eq!(
            edit.await.unwrap(),
            json!({ "id": record.id, "updated": false, "code": code }),
            "{kind}"
        );
        // 只有投递落了盘
        assert_eq!(changes(&mut changed), 1, "{kind}");
        assert_eq!(sessions.delivered().len(), 1, "{kind}");
        assert_eq!(
            stored(home.path())[&record.id]["deliveryHistory"]["records"]
                .as_array()
                .unwrap()
                .len(),
            1,
            "{kind}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_an_update_after_the_service_stops() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    let record = create(&schedule, "Keep", json!({ "every_seconds": 300 })).await;
    schedule.stop();
    // 0.12 的 'Schedule service is stopping'
    let outcome = schedule
        .update(
            SESSION,
            &record.id,
            &json!(record),
            Some(&every_600()),
            Content::default(),
        )
        .await;
    assert!(matches!(outcome, Err(Failure::Stopping)), "{outcome:?}");
}

#[tokio::test(start_paused = true)]
async fn an_update_does_not_touch_the_session() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    let record = create(&schedule, "Keep", json!({ "every_seconds": 300 })).await;
    assert_eq!(
        update(&schedule, &record, every_600()).await["updated"],
        true
    );
    settle().await;
    assert!(sessions.delivered().is_empty());
    assert!(resolved(&sessions).is_empty());
}

#[tokio::test(start_paused = true)]
async fn keeps_the_future_committed_target_on_a_no_op_after_a_smaller_clock_advance() {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(START);
    let schedule = open(home.path(), clock.clone(), FakeSessions::new());
    let record = create(&schedule, "Fixed anchor", json!({ "every_seconds": 300 })).await;
    set_time(&clock, "2026-09-16T00:01:00.999Z");
    assert_eq!(
        update(
            &schedule,
            &record,
            json!({ "kind": "every", "every_seconds": 300 })
        )
        .await,
        json!({ "id": record.id, "updated": false, "record": record })
    );
    assert_eq!(
        stored(home.path())[&record.id]["record"]["scheduledAt"],
        "2026-09-16T00:05:00.125Z"
    );
}

#[tokio::test(start_paused = true)]
async fn applies_a_combined_name_instruction_and_timing_save_in_one_task_write_preserving_binding_status_receipt_and_history()
 {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(START);
    let record = rules::create_every(
        "combined",
        "Exact prompt\n\"quoted\"",
        300.0,
        ms(START),
        "Exact prompt",
    )
    .unwrap();
    let task = retained_task(&record);
    write_tasks(home.path(), &[task.clone()]);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), clock.clone(), sessions.clone());
    let mut changed = watch(&schedule);
    let updated = json!({
        "id": record.id, "kind": "daily", "title": "Renamed task", "prompt": "New instruction", "time": "10:30:00.321",
        "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-16T02:30:00.321Z",
    });
    let change = json!({ "kind": "daily", "daily": { "time": "10:30:00.321", "time_zone": "Asia/Shanghai" } });
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            &record.id,
            &json!(record),
            Some(&change),
            Some(&json!("Renamed task")),
            Some(&json!("New instruction")),
        )
        .await,
        json!({ "id": record.id, "updated": true, "record": updated })
    );
    assert_eq!(
        stored(home.path())[&record.id],
        with(task.clone(), json!({ "record": updated }))
    );
    assert_eq!(changes(&mut changed), 1);
    assert_eq!(
        json!(
            schedule
                .history(SESSION, &record.id, &json!(100), None)
                .unwrap()
        ),
        whole_history(&record.id, &task)
    );
    settle().await;
    assert!(resolved(&sessions).is_empty());
    assert!(sessions.delivered().is_empty());

    schedule.stop();
    let restarted = open(home.path(), clock, FakeSessions::new());
    assert_eq!(
        stored(home.path())[&record.id],
        with(task, json!({ "record": updated }))
    );
    assert_eq!(json!(restarted.list(SESSION).unwrap()), json!([updated]));
}

#[tokio::test(start_paused = true)]
async fn renames_then_reinstructs_a_task_without_resetting_its_target_binding_status_or_saved_deliveries()
 {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), TestClock::at(START), sessions.clone());
    let record = create(&schedule, "Keep prompt", json!({ "every_seconds": 300 })).await;
    let before = stored(home.path())[&record.id].clone();
    let mut changed = watch(&schedule);

    let renamed = with(json!(record), json!({ "title": "Renamed" }));
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            &record.id,
            &json!(record),
            None,
            Some(&json!("Renamed")),
            None
        )
        .await,
        json!({ "id": record.id, "updated": true, "record": renamed })
    );
    let task = stored(home.path())[&record.id].clone();
    assert_eq!(task, with(before.clone(), json!({ "record": renamed })));
    assert_eq!(task["record"]["scheduledAt"], record.scheduled_at);

    let reinstructed = with(renamed.clone(), json!({ "prompt": "New instruction" }));
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            &record.id,
            &renamed,
            None,
            None,
            Some(&json!("New instruction"))
        )
        .await,
        json!({ "id": record.id, "updated": true, "record": reinstructed })
    );
    let task = stored(home.path())[&record.id].clone();
    assert_eq!(
        task,
        with(before.clone(), json!({ "record": reinstructed }))
    );
    assert_eq!(task["record"]["scheduledAt"], record.scheduled_at);
    assert_eq!(task["deliveryHistory"], before["deliveryHistory"]);
    assert_eq!(changes(&mut changed), 2);
    settle().await;
    assert!(resolved(&sessions).is_empty());
}

#[tokio::test(start_paused = true)]
async fn rejects_a_blank_or_over_long_name_and_a_blank_instruction_without_writing_or_notifying() {
    for (label, title, prompt) in [
        ("blank title", Some(json!("   ")), None),
        ("over-long title", Some(json!("x".repeat(121))), None),
        ("blank prompt", None, Some(json!(" \n "))),
    ] {
        let home = tempfile::tempdir().unwrap();
        let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
        let record = create(&schedule, "Keep", json!({ "every_seconds": 300 })).await;
        let text = file_text(home.path());
        let mut changed = watch(&schedule);
        let result = update_with(
            &schedule,
            SESSION,
            &record.id,
            &json!(record),
            None,
            title.as_ref(),
            prompt.as_ref(),
        )
        .await;
        assert_eq!(result["code"], "invalid_prompt", "{label}");
        assert_eq!(file_text(home.path()), text, "{label}");
        assert_eq!(changes(&mut changed), 0, "{label}");
        assert_eq!(
            stored(home.path())[&record.id]["record"],
            json!(record),
            "{label}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn keeps_conflict_ended_and_binding_results_for_a_name_or_instruction_payload() {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at(START);
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), clock.clone(), sessions.clone());
    let record = create(&schedule, "Keep", json!({ "every_seconds": 300 })).await;
    let renamed = json!("Renamed");
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            &record.id,
            &with(json!(record), json!({ "prompt": "Other" })),
            None,
            Some(&renamed),
            None,
        )
        .await,
        json!({ "id": record.id, "updated": false, "code": "schedule_conflict" })
    );
    let schedule = restart_with_status(
        home.path(),
        &schedule,
        clock,
        sessions,
        &record.id,
        Status::Inactive,
    );
    let text = file_text(home.path());
    let mut changed = watch(&schedule);
    let expected = json!(record);
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            &record.id,
            &expected,
            None,
            Some(&renamed),
            None
        )
        .await,
        json!({ "id": record.id, "updated": false, "code": "schedule_ended" })
    );
    assert_eq!(
        update_with(
            &schedule,
            "other",
            &record.id,
            &expected,
            None,
            None,
            Some(&json!("New"))
        )
        .await,
        json!({ "id": record.id, "updated": false, "code": "schedule_not_found" })
    );
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            "missing",
            &expected,
            None,
            Some(&renamed),
            None
        )
        .await,
        json!({ "id": "missing", "updated": false, "code": "schedule_not_found" })
    );
    assert_eq!(file_text(home.path()), text);
    assert_eq!(changes(&mut changed), 0);
}

#[tokio::test(start_paused = true)]
async fn reports_a_deleted_task_as_not_found_for_update_and_repeated_delete() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(home.path(), TestClock::at(START), FakeSessions::new());
    let record = create(&schedule, "Gone", json!({ "every_seconds": 300 })).await;
    assert_eq!(
        json!(schedule.delete(SESSION, &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": true })
    );
    let text = file_text(home.path());
    let mut changed = watch(&schedule);
    assert_eq!(
        update_with(
            &schedule,
            SESSION,
            &record.id,
            &json!(record),
            None,
            Some(&json!("Renamed")),
            None
        )
        .await,
        json!({ "id": record.id, "updated": false, "code": "schedule_not_found" })
    );
    assert_eq!(
        json!(schedule.delete(SESSION, &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": false, "code": "schedule_not_found" })
    );
    assert_eq!(file_text(home.path()), text);
    assert_eq!(changes(&mut changed), 0);
}

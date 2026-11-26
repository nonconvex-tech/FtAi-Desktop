//! 由 0.12 的 `packages/plugins/schedule/tests/subagent-ownership.test.ts` 逐例翻译：子 agent 的会话收不到投递，不能在它上面
//! 建任务、改任务的时间；顶层会话照常建，子 agent 会话上的旧任务照样能列、能删。期望值照抄 0.12。
//!
//! 0.12 按 `delegationDepthOf(agent)` 判断子 agent（委派的上限也读它，冷启动时来自会话头）；Rust 的生产实现
//! `EngineSessions::delegated` 直接读会话头的 `delegationDepth`。所以这里不用假会话，而是在临时目录里写出真的会话头
//! （0.12 用例里给 agent 的 `meta`：`origin`、`parentSession`、`delegationDepth`），判断交给 `EngineSessions`；
//! 投递那一半（`resolve`、`deliver`）只记下调用，断言它没被调到（0.12 的 `resolveAgent` 没被调用）。
//! 0.12 只看已经读进内存的 agent（`ctx.agents.get`，没读进来的会话不拒绝），Rust 不论会话在不在内存都读会话头；0.12 的
//! 用例都先注册了 agent，这一差别不在用例里。
//!
//! 全部 6 个用例都翻了，观测点的换法：
//! - 0.12 直接读存储域的表（`table.entries()`、`table.get`）；这里读存储文件。
//! - `schedule/changed` 的监听换成 `watch()` 的订阅（订阅时先推一次，先取掉）。
//! - 「不写存储」（`vi.spyOn(table, 'put')` 没被调用）换成存储文件前后逐字相同。
//! - 「委派的父 agent 持有的活 agent」（`agents.enter(child, parent)`）：Rust 没有活 agent 的归属关系，子 agent 会话的头里
//!   总带着父会话与委派深度，用这样的会话头表达。
mod support;

use std::path::Path;
use std::sync::{Arc, Mutex, Weak};

use ftai_agent::engine::Engine;
use ftai_plugin_schedule::rules::{self, ScheduleRecord};
use ftai_plugin_schedule::runtime;
use ftai_plugin_schedule::service::{EngineSessions, Failure, Schedule, Sessions};
use ftai_plugin_schedule::store::{Store, Task};
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::update::Content;
use ftai_session::{Event, Header, SessionStore};
use serde_json::{Value, json};
use support::{RETENTION, TestClock, settle, storages, stored};

const CHILD: &str = "subagent-child";
const PARENT: &str = "top-level-parent";

/// 子 agent 的判断用生产实现（读会话头）；投递只记下调用（这些用例里不该有投递）。
struct HeaderSessions {
    inner: EngineSessions,
    resolved: Mutex<Vec<String>>,
}

impl Sessions for HeaderSessions {
    fn create_run<'a>(
        &'a self,
        main_id: &'a str,
        title: &'a str,
    ) -> futures::future::BoxFuture<'a, anyhow::Result<String>> {
        self.inner.create_run(main_id, title)
    }

    fn delegated(&self, session_id: &str) -> bool {
        self.inner.delegated(session_id)
    }

    fn resolve(&self, session_id: &str) -> anyhow::Result<()> {
        self.resolved.lock().unwrap().push(session_id.to_owned());
        anyhow::bail!("missing Session")
    }

    fn deliver(&self, session_id: &str, _text: String) -> anyhow::Result<String> {
        anyhow::bail!("unexpected delivery to {session_id}")
    }
}

/// 会话头：0.12 用例里给 agent 的 `meta`。
struct Meta {
    origin: Option<&'static str>,
    parent_session: Option<&'static str>,
    delegation_depth: u64,
}

const TOP_LEVEL: Meta = Meta {
    origin: None,
    parent_session: None,
    delegation_depth: 0,
};

/// 在 `home` 下写出一个会话（会话头加一条事件，文件在第一次追加时才写出）。
fn write_session(home: &Path, id: &str, meta: Meta) {
    let header = Header {
        origin: meta.origin.map(str::to_owned),
        parent_session: meta.parent_session.map(str::to_owned),
        delegation_depth: meta.delegation_depth,
        ..Header::new(id, 0, None)
    };
    let mut writer = SessionStore::new(home).create_writer(header).unwrap();
    writer
        .append(vec![Event::new("test/created", json!({}))])
        .unwrap();
}

struct Host {
    home: tempfile::TempDir,
    sessions: Arc<HeaderSessions>,
    schedule: Arc<Schedule>,
}

impl Host {
    fn resolved(&self) -> Vec<String> {
        self.sessions.resolved.lock().unwrap().clone()
    }

    /// 存储文件里的任务 id。
    fn stored_ids(&self) -> Vec<String> {
        match stored(self.home.path()) {
            Value::Null => Vec::new(),
            tasks => tasks.as_object().unwrap().keys().cloned().collect(),
        }
    }

    fn file(&self) -> String {
        std::fs::read_to_string(storages(self.home.path()).join("schedule.json")).unwrap()
    }
}

/// 打开宿主（持有任务、起了定时投递）；`task` 是服务起来之前已经存下的任务，`sessions` 是先写出的会话。
async fn setup(task: Option<&Task>, sessions: Vec<(&str, Meta)>) -> Host {
    let home = tempfile::tempdir().unwrap();
    for (id, meta) in sessions {
        write_session(home.path(), id, meta);
    }
    if let Some(task) = task {
        Store::open(&storages(home.path()))
            .unwrap()
            .put(task)
            .unwrap();
    }
    let clock = TestClock::at("2026-09-16T00:00:00.000Z");
    let sessions = Arc::new(HeaderSessions {
        inner: EngineSessions {
            engine: Weak::<Engine>::new(),
            store: SessionStore::new(home.path()),
        },
        resolved: Mutex::new(Vec::new()),
    });
    let store = Store::open(&storages(home.path())).unwrap();
    let schedule = Arc::new(Schedule::new(store, RETENTION, clock, sessions.clone()));
    tokio::spawn(runtime::run(
        Arc::downgrade(&schedule),
        ftai_ext::presence::constant(ftai_ext::presence::Tier::Attended),
    ));
    settle().await;
    Host {
        home,
        sessions,
        schedule,
    }
}

/// 子 agent 会话上的任务（服务起来之前存下的）。
fn child_task(record: ScheduleRecord) -> Task {
    Task::new(CHILD, record)
}

fn create_request() -> Value {
    json!({ "prompt": "Check", "title": "Check", "after_seconds": 60 })
}

#[track_caller]
fn assert_subagent_refusal(outcome: Result<ScheduleRecord, Failure>) {
    match outcome {
        Err(Failure::Input { code, .. }) => assert_eq!(code, "subagent_session"),
        other => panic!("expected subagent_session, got {other:?}"),
    }
}

#[tokio::test(start_paused = true)]
async fn refuses_to_create_a_reminder_for_a_live_subagent_session_and_stores_nothing() {
    let host = setup(
        None,
        vec![(
            CHILD,
            Meta {
                origin: Some("subagent"),
                parent_session: Some(PARENT),
                delegation_depth: 1,
            },
        )],
    )
    .await;
    let mut changes = host.schedule.watch();
    changes.try_recv().unwrap();

    assert_subagent_refusal(host.schedule.create(CHILD, &create_request()).await);

    assert!(host.stored_ids().is_empty());
    settle().await;
    assert!(changes.try_recv().is_err());
    assert!(host.resolved().is_empty());
}

#[tokio::test(start_paused = true)]
async fn refuses_to_create_for_a_session_whose_agent_a_delegating_parent_owns() {
    let host = setup(
        None,
        vec![
            (PARENT, TOP_LEVEL),
            (
                CHILD,
                Meta {
                    origin: None,
                    parent_session: Some(PARENT),
                    delegation_depth: 1,
                },
            ),
        ],
    )
    .await;

    assert_subagent_refusal(host.schedule.create(CHILD, &create_request()).await);

    assert!(host.stored_ids().is_empty());
}

#[tokio::test(start_paused = true)]
async fn refuses_to_update_a_stored_reminder_bound_to_a_delegated_child_session() {
    let now = parse_canonical_instant("2026-09-16T00:00:00.000Z").unwrap();
    let record =
        rules::create_after("subagent-task", "Exact prompt", 60.0, now, "Child task").unwrap();
    let task = child_task(record.clone());
    let host = setup(
        Some(&task),
        vec![(
            CHILD,
            Meta {
                origin: Some("subagent"),
                parent_session: None,
                delegation_depth: 1,
            },
        )],
    )
    .await;
    let before = host.file();
    let mut changes = host.schedule.watch();
    changes.try_recv().unwrap();

    // 拒绝走普通的不改动结果，界面的编辑器显示 `timing.subagentSession`，而不是笼统的调用失败
    let change = json!({ "kind": "every", "every_seconds": 600 });
    let outcome = host
        .schedule
        .update(
            CHILD,
            &record.id,
            &json!(record),
            Some(&change),
            Content::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        json!(outcome.into_result(&record.id)),
        json!({
            "code": "subagent_session",
            "message": "This Session belongs to subagent routing, which never receives reminder delivery.",
        })
    );

    assert_eq!(host.file(), before);
    settle().await;
    assert!(changes.try_recv().is_err());
    assert_eq!(stored(host.home.path())[&record.id], task.to_json());
    assert!(host.resolved().is_empty());
}

#[tokio::test(start_paused = true)]
async fn refuses_a_delegated_child_recorded_only_by_its_delegation_depth() {
    // 没有 `origin` 与父会话：会话头里的委派深度是唯一的记录，委派的上限读的也是它
    let host = setup(
        None,
        vec![(
            CHILD,
            Meta {
                origin: None,
                parent_session: None,
                delegation_depth: 1,
            },
        )],
    )
    .await;

    assert_subagent_refusal(host.schedule.create(CHILD, &create_request()).await);

    assert!(host.stored_ids().is_empty());
}

#[tokio::test(start_paused = true)]
async fn still_creates_a_reminder_for_a_top_level_agent() {
    let host = setup(None, vec![(PARENT, TOP_LEVEL)]).await;

    let record = host
        .schedule
        .create(PARENT, &create_request())
        .await
        .unwrap();

    assert_eq!(record.title, "Check");
    assert_eq!(host.schedule.list(PARENT).unwrap(), vec![record]);
}

#[tokio::test(start_paused = true)]
async fn still_lists_and_deletes_a_stored_reminder_bound_to_a_delegated_child_session() {
    let now = parse_canonical_instant("2026-09-16T00:00:00.000Z").unwrap();
    let record = rules::create_after(
        "legacy-subagent-task",
        "Exact prompt",
        60.0,
        now,
        "Legacy task",
    )
    .unwrap();
    let host = setup(
        Some(&child_task(record.clone())),
        vec![(
            CHILD,
            Meta {
                origin: Some("subagent"),
                parent_session: None,
                delegation_depth: 1,
            },
        )],
    )
    .await;

    assert_eq!(host.schedule.list(CHILD).unwrap(), vec![record.clone()]);
    let catalog: Vec<String> = host
        .schedule
        .catalog()
        .unwrap()
        .into_iter()
        .map(|entry| entry.record.id)
        .collect();
    assert_eq!(catalog, vec![record.id.clone()]);
    assert_eq!(
        json!(host.schedule.delete(CHILD, &record.id).await.unwrap()),
        json!({ "id": record.id, "deleted": true })
    );
    assert!(!host.stored_ids().contains(&record.id));
}

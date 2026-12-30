//! 服务与定时投递的测试共用（对应 0.12 测试的 harness.ts）：记录投递、可以让它失败的假会话，跟着 tokio 的（暂停）时间走、
//! 还能单独拨动的墙钟，以及在临时目录里打开服务。用 `#[tokio::test(start_paused = true)]` 加 `tokio::time::advance` 推进时间
//! （对应 vitest 的假定时器）。
// 各测试只用到其中一部分
#![allow(dead_code)]

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::time::Duration;

use ftai_plugin_schedule::runtime;
use ftai_plugin_schedule::service::{Clock, Schedule, Sessions};
use ftai_plugin_schedule::store::{Retention, Store};
use ftai_plugin_schedule::time::parse_canonical_instant;
use parking_lot::Mutex;
use serde_json::{Value, json};

/// 墙钟：起点加上 tokio 时间走过的，再加上单独拨动的（睡眠醒来、回拨）。
pub struct TestClock {
    base: i64,
    start: tokio::time::Instant,
    shift: AtomicI64,
}

impl TestClock {
    pub fn at(iso: &str) -> Arc<TestClock> {
        Arc::new(TestClock {
            base: parse_canonical_instant(iso).expect("canonical instant"),
            start: tokio::time::Instant::now(),
            shift: AtomicI64::new(0),
        })
    }

    /// 只拨墙钟，不动 tokio 的时间（系统睡眠、墙钟回拨）。
    pub fn jump(&self, ms: i64) {
        self.shift.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Clock for TestClock {
    fn now(&self) -> i64 {
        self.base + self.start.elapsed().as_millis() as i64 + self.shift.load(Ordering::SeqCst)
    }
}

/// 一次投递：会话、提醒文本与给出的消息 id。
#[derive(Debug, Clone, PartialEq)]
pub struct Delivered {
    pub session_id: String,
    pub text: String,
    pub message_id: String,
}

type Hook = Box<dyn FnMut(&str) -> anyhow::Result<()> + Send>;

/// 假会话：所有会话都在，除非列进 `missing`；`delegated` 里的是子 agent 的。投递按顺序给出 `message-1`、`message-2`……
/// `on_resolve`、`on_deliver` 可以在那一刻拨钟或让它失败（对应 0.12 测试里的 resolve 与 flush 的 spy）。
#[derive(Default)]
pub struct FakeSessions {
    pub delivered: Mutex<Vec<Delivered>>,
    pub resolved: Mutex<Vec<String>>,
    pub missing: Mutex<HashSet<String>>,
    pub delegated: Mutex<HashSet<String>>,
    /// 最近一次由定时投递触发的会话；其余的都当作用户刚说过话。
    pub scheduled: Mutex<HashSet<String>>,
    pub unavailable_models: Mutex<HashSet<String>>,
    pub on_resolve: Mutex<Option<Hook>>,
    pub on_deliver: Mutex<Option<Hook>>,
    /// 为真时建运行会话失败。
    pub fail_runs: std::sync::atomic::AtomicBool,
    next: AtomicUsize,
}

impl FakeSessions {
    pub fn new() -> Arc<FakeSessions> {
        Arc::new(FakeSessions::default())
    }

    pub fn delivered(&self) -> Vec<Delivered> {
        self.delivered.lock().clone()
    }

    pub fn texts(&self) -> Vec<String> {
        self.delivered()
            .into_iter()
            .map(|delivered| delivered.text)
            .collect()
    }

    pub fn set_missing(&self, session_id: &str) {
        self.missing.lock().insert(session_id.to_owned());
    }

    pub fn set_delegated(&self, session_id: &str) {
        self.delegated.lock().insert(session_id.to_owned());
    }

    pub fn set_model_available(&self, session_id: &str, available: bool) {
        let mut set = self.unavailable_models.lock();
        if available {
            set.remove(session_id);
        } else {
            set.insert(session_id.to_owned());
        }
    }

    pub fn on_resolve(&self, hook: impl FnMut(&str) -> anyhow::Result<()> + Send + 'static) {
        *self.on_resolve.lock() = Some(Box::new(hook));
    }

    pub fn on_deliver(&self, hook: impl FnMut(&str) -> anyhow::Result<()> + Send + 'static) {
        *self.on_deliver.lock() = Some(Box::new(hook));
    }
}

impl Sessions for FakeSessions {
    fn create_run<'a>(
        &'a self,
        main_id: &'a str,
        _title: &'a str,
    ) -> futures::future::BoxFuture<'a, anyhow::Result<String>> {
        Box::pin(async move {
            anyhow::ensure!(
                !self.fail_runs.load(Ordering::SeqCst),
                "could not create a run"
            );
            Ok(format!(
                "{main_id}-run-{}",
                self.next.load(Ordering::SeqCst) + 1
            ))
        })
    }

    fn delegated(&self, session_id: &str) -> bool {
        self.delegated.lock().contains(session_id)
    }

    fn user_spoke_last(&self, session_id: &str) -> bool {
        !self.scheduled.lock().contains(session_id)
    }

    fn resolve(&self, session_id: &str) -> anyhow::Result<()> {
        self.resolved.lock().push(session_id.to_owned());
        if let Some(hook) = self.on_resolve.lock().as_mut() {
            hook(session_id)?;
        }
        anyhow::ensure!(!self.missing.lock().contains(session_id), "missing Session");
        Ok(())
    }

    fn model_available<'a>(
        &'a self,
        session_id: &'a str,
    ) -> futures::future::BoxFuture<'a, anyhow::Result<bool>> {
        let available = !self.unavailable_models.lock().contains(session_id);
        Box::pin(async move { Ok(available) })
    }

    fn deliver(&self, session_id: &str, text: String) -> anyhow::Result<String> {
        if let Some(hook) = self.on_deliver.lock().as_mut() {
            hook(session_id)?;
        }
        let message_id = format!("message-{}", self.next.fetch_add(1, Ordering::SeqCst) + 1);
        self.delivered.lock().push(Delivered {
            session_id: session_id.to_owned(),
            text,
            message_id: message_id.clone(),
        });
        Ok(message_id)
    }
}

pub const RETENTION: Retention = Retention {
    days: 30,
    records: 200,
};

/// 目录的每一项写成宿主协议上的 JSON（期望值按 0.12 的 JSON 写）。
pub fn catalog_json(schedule: &Schedule) -> Vec<Value> {
    schedule
        .catalog()
        .unwrap()
        .iter()
        .map(|entry| json!(entry))
        .collect()
}

/// 存储目录（`<home>/storages`）。
pub fn storages(home: &Path) -> PathBuf {
    home.join("storages")
}

/// 在 `home` 上打开服务并起定时投递。
pub fn open(home: &Path, clock: Arc<TestClock>, sessions: Arc<FakeSessions>) -> Arc<Schedule> {
    open_with(home, RETENTION, clock, sessions)
}

pub fn open_with(
    home: &Path,
    retention: Retention,
    clock: Arc<TestClock>,
    sessions: Arc<FakeSessions>,
) -> Arc<Schedule> {
    let store = Store::open(&storages(home)).expect("open the schedule store");
    let schedule = Arc::new(Schedule::new(store, retention, clock, sessions));
    tokio::spawn(runtime::run(
        Arc::downgrade(&schedule),
        ftai_ext::presence::constant(ftai_ext::presence::Tier::Attended),
    ));
    schedule
}

/// 让后台的定时投递跑完已经就绪的部分（不推进时间）。
pub async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
}

/// 推进 tokio 的时间（墙钟随之走），再让投递跑完。
pub async fn advance(ms: u64) {
    tokio::time::advance(Duration::from_millis(ms)).await;
    settle().await;
}

/// 存储文件里的任务（按 id）。
pub fn stored(home: &Path) -> Value {
    let text = std::fs::read_to_string(storages(home).join("schedule.json")).unwrap_or_default();
    if text.is_empty() {
        return Value::Null;
    }
    serde_json::from_str::<Value>(&text).unwrap()["tables"]["tasks"].clone()
}

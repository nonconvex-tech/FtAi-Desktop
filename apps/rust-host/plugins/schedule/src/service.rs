//! 已安排任务的服务（0.12 的 index.ts 里的 `ScheduleService`）：建、列、改、删、暂停与恢复、立即运行、转给另一个会话，
//! 归档时的准入与停下。读写都不打开会话；只有投递（到点与立即运行）把提醒写进会话。
//!
//! - 改动与投递在一个先进先出的队列里串行（0.12 的 `serialize`）：归档时删任务排在还没写完的新建之后，不会漏掉刚建的。
//! - 每次改动落盘之后通知订阅者（0.12 的 `schedule/changed` 事件，这里是 `ftaiSchedule.changes` 流）并重算定时器。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

use ftai_agent::engine::Engine;
use ftai_agent::turn;
use ftai_session::{Event, SessionStore};
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};

use crate::rules::{self, RunChange, ScheduleError, ScheduleRecord};
use crate::store::{Retention, Status, Store, Task};
use crate::types::{
    ScheduleCatalogEntry, ScheduleCreateTaskRequest, ScheduleCreateTaskResult,
    ScheduleDeleteResult, ScheduleDeliveryHistoryResult, ScheduleMiss, ScheduleMissCode,
    SchedulePauseResult, ScheduleToolError, ScheduleTransferResult, ScheduleTriggerResult,
    ScheduleUpdateRequest, ScheduleUpdateResult,
};
use crate::update::{Content, UpdateOutcome, resolve_update};

/// 墙钟（毫秒）。生产用系统时间；测试换成可以拨动的钟。
pub trait Clock: Send + Sync + 'static {
    fn now(&self) -> i64;
}

pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis() as i64)
    }
}

/// 任务所属的会话：判断能不能投递、把提醒写进去。生产里是 Agent 核心（[`EngineSessions`]），测试换成记录投递的假实现。
pub trait Sessions: Send + Sync + 'static {
    /// 会话是子 agent 的：投递永远到不了，不能在它上面挂任务，子 agent 也不能用定时工具。
    fn delegated(&self, session_id: &str) -> bool;
    /// 会话最近一次是用户说话触发的，不是定时投递：最后一条来源为 user 或 schedule 的消息是 user。
    fn user_spoke_last(&self, session_id: &str) -> bool;
    /// 投递之前取会话（不在内存里时读进来）；没有这个会话时报错。
    fn resolve(&self, session_id: &str) -> anyhow::Result<()>;
    /// 检查会话选中的模型在当前账号/模型路由下是否可用；不可用时跳过定时投递并拒绝立即运行。
    fn model_available<'a>(&'a self, _session_id: &'a str) -> BoxFuture<'a, anyhow::Result<bool>> {
        Box::pin(async { Ok(true) })
    }
    fn create_run<'a>(
        &'a self,
        main_id: &'a str,
        title: &'a str,
    ) -> BoxFuture<'a, anyhow::Result<String>>;
    /// 把提醒追加进会话（排进下一轮），落盘之后返回消息 id。
    fn deliver(&self, session_id: &str, text: String) -> anyhow::Result<String>;
}

/// Agent 核心上的会话。
pub struct EngineSessions {
    pub engine: Weak<Engine>,
    /// 读会话头判断子 agent，不把会话读进内存。
    pub store: SessionStore,
}

impl EngineSessions {
    fn engine(&self) -> anyhow::Result<Arc<Engine>> {
        self.engine
            .upgrade()
            .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))
    }
}

impl Sessions for EngineSessions {
    fn delegated(&self, session_id: &str) -> bool {
        self.store
            .find(session_id)
            .is_some_and(|listed| listed.header.delegation_depth > 0)
    }

    fn user_spoke_last(&self, session_id: &str) -> bool {
        let session = self.engine().and_then(|engine| engine.session(session_id));
        matches!(session, Ok(Some(session)) if user_spoke_last(&session.viewed_events()))
    }

    fn resolve(&self, session_id: &str) -> anyhow::Result<()> {
        self.engine()?
            .session(session_id)?
            .map(drop)
            .ok_or_else(|| anyhow::anyhow!("session {session_id} does not exist"))
    }

    fn model_available<'a>(&'a self, session_id: &'a str) -> BoxFuture<'a, anyhow::Result<bool>> {
        Box::pin(async move { self.engine()?.session_model_available(session_id).await })
    }

    fn deliver(&self, session_id: &str, text: String) -> anyhow::Result<String> {
        turn::deliver(
            &self.engine()?,
            session_id,
            vec![json!({ "type": "text", "text": text })],
            json!({ "kind": "schedule" }),
        )
    }

    fn create_run<'a>(
        &'a self,
        main_id: &'a str,
        title: &'a str,
    ) -> BoxFuture<'a, anyhow::Result<String>> {
        Box::pin(async move {
            let engine = self.engine()?;
            let run = ftai_agent::fork::create_with_settings(&engine, main_id).await?;
            engine.rename(&run, title)?;
            Ok(run.id.clone())
        })
    }
}

/// 两种来源都没有时（没有用户说过话）为 false。
pub fn user_spoke_last(events: &[Event]) -> bool {
    events
        .iter()
        .rev()
        .filter(|event| event.kind == "user/message")
        .find_map(|event| match event.data["source"]["kind"].as_str() {
            Some("user") => Some(true),
            Some("schedule") => Some(false),
            _ => None,
        })
        .unwrap_or(false)
}

/// 服务的失败：输入不对（同模型工具的错误值）、服务正在停下，或者别的（存储坏了等）。
#[derive(Debug)]
pub enum Failure {
    Input { code: &'static str, message: String },
    Stopping,
    Internal(anyhow::Error),
}

impl From<ScheduleError> for Failure {
    fn from(error: ScheduleError) -> Failure {
        match error {
            ScheduleError::Input { code, message } => Failure::Input { code, message },
            log => Failure::Internal(anyhow::Error::new(log)),
        }
    }
}

impl From<anyhow::Error> for Failure {
    fn from(error: anyhow::Error) -> Failure {
        Failure::Internal(error)
    }
}

impl Failure {
    /// 输入不合规时换成结果里的错误值（界面与模型工具看到的同一套），其余原样报出。
    fn into_tool_error(self) -> Result<ScheduleToolError, Failure> {
        match self {
            Failure::Input { code, message } => Ok(ScheduleToolError { code, message }),
            failure => Err(failure),
        }
    }
}

pub type Outcome<T> = Result<T, Failure>;

const SUBAGENT_TARGET: &str =
    "This Session belongs to subagent routing, which never receives reminder delivery.";

/// 一个选择器给没给（键在就算，值是 null 也算，同 0.12 的 `!== undefined`）。
const SELECTORS: [&str; 6] = [
    "at",
    "after_seconds",
    "every_seconds",
    "daily",
    "weekly",
    "cron",
];

pub struct Schedule {
    pub(crate) store: Store,
    pub(crate) retention: Retention,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) sessions: Arc<dyn Sessions>,
    queue: tokio::sync::Mutex<()>,
    stopping: AtomicBool,
    watchers: Mutex<Vec<mpsc::UnboundedSender<()>>>,
    /// 唤醒定时投递（重算最近的到期）。
    pub(crate) wake: Arc<Notify>,
    /// 等会话标题的任务：会话 → (任务, 占位的名字)。只在内存里维护，宿主在模型起好标题前重启时任务保留占位名。
    title_followers: Mutex<HashMap<String, (String, String)>>,
}

impl Schedule {
    pub fn new(
        store: Store,
        retention: Retention,
        clock: Arc<dyn Clock>,
        sessions: Arc<dyn Sessions>,
    ) -> Schedule {
        Schedule {
            store,
            retention,
            clock,
            sessions,
            queue: tokio::sync::Mutex::new(()),
            stopping: AtomicBool::new(false),
            watchers: Mutex::new(Vec::new()),
            wake: Arc::new(Notify::new()),
            title_followers: Mutex::new(HashMap::new()),
        }
    }

    pub fn retention(&self) -> Retention {
        self.retention
    }

    pub(crate) fn stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    /// 停下：不再接新的改动，定时投递随之退出（插件停用时）。
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.wake.notify_one();
    }

    /// 唤醒定时调度循环（如模型路由或会话模型变化后，重新评估因模型不可用被跳过的到期任务）。
    pub fn wake_scheduler(&self) {
        self.wake.notify_one();
    }

    /// 排进队列（停下之后拒绝）。
    pub(crate) async fn serialize(&self) -> Outcome<tokio::sync::MutexGuard<'_, ()>> {
        if self.stopping() {
            return Err(Failure::Stopping);
        }
        Ok(self.queue.lock().await)
    }

    pub(crate) fn tasks(&self) -> Outcome<Vec<Task>> {
        Ok(self.store.tasks()?)
    }

    /// 通知订阅者（投递写下的状态与发送记录只通知，不重算定时器：投递失败的任务不该被马上重试）。
    pub(crate) fn notify(&self) {
        self.watchers
            .lock()
            .retain(|watcher| watcher.send(()).is_ok());
    }

    /// 改动落盘之后：通知订阅者、重算定时器。
    pub(crate) fn changed(&self) {
        self.notify();
        self.wake.notify_one();
    }

    /// 订阅改动：先推一次（订阅前可能已经变过），之后每次改动推一次。
    pub fn watch(&self) -> mpsc::UnboundedReceiver<()> {
        let (sender, receiver) = mpsc::unbounded_channel();
        let _ = sender.send(());
        self.watchers.lock().push(sender);
        receiver
    }

    /// 投递永远到不了的会话（子 agent 的）不能挂任务（建、改、恢复、转过去都拒绝）。
    fn target_refusal(&self, session_id: &str) -> Option<Failure> {
        self.sessions.delegated(session_id).then(|| Failure::Input {
            code: "subagent_session",
            message: SUBAGENT_TARGET.into(),
        })
    }

    fn miss(id: &str, code: ScheduleMissCode) -> ScheduleMiss {
        ScheduleMiss {
            id: id.to_owned(),
            code,
        }
    }

    // ── 建与读 ──────────────────────────────────────────────────────────────

    /// 建一个绑定到会话的任务，不打开会话。选择器恰好一个、标题必填；目标按排队之前取的时刻算。
    pub async fn create(&self, session_id: &str, request: &Value) -> Outcome<ScheduleRecord> {
        let given: Vec<&str> = SELECTORS
            .into_iter()
            .filter(|key| request.get(key).is_some())
            .collect();
        let selector_error = || Failure::Input {
            code: "invalid_selector",
            message: "Exactly one reminder selector is required.".into(),
        };
        // 同 0.12 的先后：多给了选择器先报，标题其次，一个都没给最后报
        if given.len() > 1 {
            return Err(selector_error());
        }
        let title = rules::schedule_title(request["title"].as_str().unwrap_or_default())?;
        if given.is_empty() {
            return Err(selector_error());
        }
        let prompt = request["prompt"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("prompt must be a string"))?;
        let id = format!("schedule-{}", uuid::Uuid::new_v4());
        let now = self.clock.now();
        let selector = &request[given[0]];
        let seconds = || selector.as_f64().unwrap_or(f64::NAN);
        let mut record = match given[0] {
            "at" => rules::create_at(&id, prompt, selector, now, &title)?,
            "after_seconds" => rules::create_after(&id, prompt, seconds(), now, &title)?,
            "every_seconds" => rules::create_every(&id, prompt, seconds(), now, &title)?,
            "daily" => rules::create_daily(&id, prompt, selector, now, &title)?,
            "weekly" => rules::create_weekly(&id, prompt, selector, now, &title)?,
            _ => rules::create_cron(&id, prompt, selector, now, &title)?,
        };
        record.run = record.run.with(RunChange::of_arguments(request));
        let _queued = self.serialize().await?;
        if let Some(refusal) = self.target_refusal(session_id) {
            return Err(refusal);
        }
        self.store.put(&Task::new(session_id, record.clone()))?;
        self.changed();
        Ok(record)
    }

    /// 会话里进行中的任务，按存储顺序（暂停与结束的不列）。
    pub fn list(&self, session_id: &str) -> Outcome<Vec<ScheduleRecord>> {
        Ok(self
            .tasks()?
            .into_iter()
            .filter(|task| task.session_id == session_id && task.status == Status::Active)
            .map(|task| task.record)
            .collect())
    }

    /// 全部任务（各种状态）连同绑定的会话，按下一次的时刻、再按 id 排序。
    pub fn catalog(&self) -> Outcome<Vec<ScheduleCatalogEntry>> {
        let mut tasks = self.tasks()?;
        tasks.sort_by(|a, b| {
            a.record
                .scheduled_at
                .cmp(&b.record.scheduled_at)
                .then_with(|| a.record.id.cmp(&b.record.id))
        });
        Ok(tasks.iter().map(Task::catalog_entry).collect())
    }

    /// 发送记录的一页（从新到旧）。`limit` 是 1 到 100 的整数。
    pub fn history(
        &self,
        session_id: &str,
        id: &str,
        limit: &Value,
        before: Option<&str>,
    ) -> Outcome<ScheduleDeliveryHistoryResult> {
        let Some(limit) =
            rules::safe_integer_value(Some(limit)).filter(|limit| (1..=100).contains(limit))
        else {
            return Err(Failure::Input {
                code: "invalid_rule",
                message: "Delivery history limit must be a safe integer from 1 through 100.".into(),
            });
        };
        let task = self
            .tasks()?
            .into_iter()
            .find(|task| task.record.id == id && task.session_id == session_id);
        let Some(task) = task else {
            return Ok(ScheduleDeliveryHistoryResult::Miss(Schedule::miss(
                id,
                ScheduleMissCode::ScheduleNotFound,
            )));
        };
        Ok(
            match task.history_page(limit as usize, before, self.retention) {
                Some(page) => ScheduleDeliveryHistoryResult::Page(page),
                None => ScheduleDeliveryHistoryResult::Miss(Schedule::miss(
                    id,
                    ScheduleMissCode::DeliveryCursorNotFound,
                )),
            },
        )
    }

    /// 会话里还没结束的任务（进行中与暂停的），归档准入用。
    pub fn unfinished(&self, session_id: &str) -> Outcome<Vec<ScheduleRecord>> {
        Ok(self
            .tasks()?
            .into_iter()
            .filter(|task| task.session_id == session_id && task.status != Status::Inactive)
            .map(|task| task.record)
            .collect())
    }

    // ── 改动 ────────────────────────────────────────────────────────────────

    /// 在队列里取会话绑定的那个任务。
    fn owned(&self, session_id: &str, id: &str) -> Outcome<Option<Task>> {
        Ok(self
            .store
            .get(id)?
            .filter(|task| task.session_id == session_id))
    }

    /// 删除一个任务（连同发送记录），已经排进会话的消息不动。子 agent 会话上的旧任务照样能删。
    pub async fn delete(&self, session_id: &str, id: &str) -> Outcome<ScheduleDeleteResult> {
        let _queued = self.serialize().await?;
        if self.owned(session_id, id)?.is_none() {
            return Ok(ScheduleDeleteResult {
                id: id.to_owned(),
                deleted: false,
                code: Some(ScheduleMissCode::ScheduleNotFound),
            });
        }
        self.store.delete(id)?;
        {
            let mut followers = self.title_followers.lock();
            if followers
                .get(session_id)
                .is_some_and(|(task_id, _)| task_id == id)
            {
                followers.remove(session_id);
            }
        }
        self.changed();
        Ok(ScheduleDeleteResult {
            id: id.to_owned(),
            deleted: true,
            code: None,
        })
    }

    /// 改名字、指令与时间（`expected` 是调用方看到的整份记录）。结束了的任务不能改。
    pub async fn update(
        &self,
        session_id: &str,
        id: &str,
        expected: &Value,
        change: Option<&Value>,
        content: Content<'_>,
    ) -> Outcome<UpdateOutcome> {
        let _queued = self.serialize().await?;
        if let Some(Failure::Input { code, message }) = self.target_refusal(session_id) {
            return Ok(UpdateOutcome::Invalid { code, message });
        }
        let Some(current) = self.owned(session_id, id)? else {
            return Ok(UpdateOutcome::Miss(ScheduleMissCode::ScheduleNotFound));
        };
        if current.status == Status::Inactive {
            return Ok(UpdateOutcome::Miss(ScheduleMissCode::ScheduleEnded));
        }
        let outcome = resolve_update(&current.record, expected, change, self.clock.now(), content)?;
        if let UpdateOutcome::Record {
            updated: true,
            record,
        } = &outcome
        {
            self.store.put(&Task {
                record: record.clone(),
                ..current
            })?;
            self.changed();
        }
        Ok(outcome)
    }

    /// 界面改任务：同 [`Schedule::update`]，时间与新的名字、指令写回 JSON 交给与模型工具共用的校验。
    pub async fn update_task(
        &self,
        request: &ScheduleUpdateRequest,
    ) -> Outcome<ScheduleUpdateResult> {
        let change = request
            .change
            .as_ref()
            .map(serde_json::to_value)
            .transpose()
            .map_err(anyhow::Error::from)?;
        let title = request.title.clone().map(Value::String);
        let prompt = request.prompt.clone().map(Value::String);
        let content = Content {
            title: title.as_ref(),
            prompt: prompt.as_ref(),
            run: RunChange {
                new_chat_per_run: request.new_chat_per_run,
                archive_successful_runs: request.archive_successful_runs,
            },
        };
        let outcome = self
            .update(
                &request.session_id,
                &request.id,
                &request.expected,
                change.as_ref(),
                content,
            )
            .await?;
        Ok(outcome.into_result(&request.id))
    }

    /// 界面建任务：输入不对时返回与模型工具相同的错误值，不报错。选择器写回 JSON 交给与模型工具共用的校验。
    pub async fn create_task(
        &self,
        request: &ScheduleCreateTaskRequest,
    ) -> Outcome<ScheduleCreateTaskResult> {
        let selectors = serde_json::to_value(&request.request).map_err(anyhow::Error::from)?;
        match self.create(&request.session_id, &selectors).await {
            Ok(record) => {
                if request.title_from_chat == Some(true) {
                    self.title_followers.lock().insert(
                        request.session_id.clone(),
                        (record.id.clone(), record.title.clone()),
                    );
                }
                Ok(ScheduleCreateTaskResult::Created { record })
            }
            Err(failure) => failure
                .into_tool_error()
                .map(ScheduleCreateTaskResult::Invalid),
        }
    }

    /// 会话有了标题（`by_model` 是模型起的）：等这个会话标题的任务改用它，只跟一次。用户改了会话名就不再跟；
    /// 任务名已经不是占位的（用户在编辑里改过）时不动。回退标题不算，继续等。
    pub async fn follow_chat_title(
        &self,
        session_id: &str,
        title: &str,
        by_model: bool,
    ) -> Outcome<()> {
        let follower = {
            let mut followers = self.title_followers.lock();
            if !by_model {
                followers.remove(session_id);
                return Ok(());
            }
            followers.remove(session_id)
        };
        let Some((id, placeholder)) = follower else {
            return Ok(());
        };
        let Ok(title) = rules::schedule_title(title) else {
            return Ok(());
        };
        let _queued = self.serialize().await?;
        let Some(current) = self.owned(session_id, &id)? else {
            return Ok(());
        };
        if current.record.title != placeholder {
            return Ok(());
        }
        self.store.put(&Task {
            record: ScheduleRecord {
                title,
                ..current.record.clone()
            },
            ..current
        })?;
        self.changed();
        Ok(())
    }

    /// 暂停：不再投递、不参与定时，规则与发送记录不变。已暂停时原样返回。
    pub async fn pause(&self, session_id: &str, id: &str) -> Outcome<SchedulePauseResult> {
        let _queued = self.serialize().await?;
        let Some(current) = self.owned(session_id, id)? else {
            return Ok(SchedulePauseResult::Miss(Schedule::miss(
                id,
                ScheduleMissCode::ScheduleNotFound,
            )));
        };
        if current.status == Status::Inactive {
            return Ok(SchedulePauseResult::Miss(Schedule::miss(
                id,
                ScheduleMissCode::ScheduleEnded,
            )));
        }
        let record = current.record.clone();
        if current.status == Status::Active {
            self.store.put(&Task {
                status: Status::Paused,
                ..current
            })?;
            self.changed();
        }
        Ok(SchedulePauseResult::Status {
            id: id.to_owned(),
            status: Status::Paused,
            record,
        })
    }

    /// 恢复：重复任务从现在重新算下次，暂停期间错过的不补投；一次性任务保留原定时间，已经过了就立即投递。
    pub async fn resume(&self, session_id: &str, id: &str) -> Outcome<SchedulePauseResult> {
        let _queued = self.serialize().await?;
        if let Some(refusal) = self.target_refusal(session_id) {
            return refusal.into_tool_error().map(SchedulePauseResult::Invalid);
        }
        let Some(current) = self.owned(session_id, id)? else {
            return Ok(SchedulePauseResult::Miss(Schedule::miss(
                id,
                ScheduleMissCode::ScheduleNotFound,
            )));
        };
        match current.status {
            Status::Inactive => {
                return Ok(SchedulePauseResult::Miss(Schedule::miss(
                    id,
                    ScheduleMissCode::ScheduleEnded,
                )));
            }
            Status::Active => {
                return Ok(SchedulePauseResult::Status {
                    id: id.to_owned(),
                    status: Status::Active,
                    record: current.record,
                });
            }
            Status::Paused => {}
        }
        // 同立即运行：恢复了也会到点跳过，不能报成功
        if !self.sessions.model_available(&current.session_id).await? {
            return Ok(SchedulePauseResult::Miss(Schedule::miss(
                id,
                ScheduleMissCode::ModelUnavailable,
            )));
        }
        let record = match resumed_record(&current.record, self.clock.now()) {
            Ok(record) => record,
            Err(ScheduleError::Input { code, message }) => {
                return Ok(SchedulePauseResult::Invalid(ScheduleToolError {
                    code,
                    message,
                }));
            }
            Err(log) => return Err(log.into()),
        };
        self.store.put(&Task {
            record: record.clone(),
            status: Status::Active,
            ..current
        })?;
        self.changed();
        Ok(SchedulePauseResult::Status {
            id: id.to_owned(),
            status: Status::Active,
            record,
        })
    }

    /// 立即运行：现在就投递，不改下次时间与状态；暂停与结束的任务也可以。会话模型不可用时直接拒绝（`model_unavailable`），
    /// 投递失败时报错、任务不变。
    pub async fn trigger(&self, session_id: &str, id: &str) -> Outcome<ScheduleTriggerResult> {
        let _queued = self.serialize().await?;
        let Some(current) = self.owned(session_id, id)? else {
            return Ok(ScheduleTriggerResult::Miss(Schedule::miss(
                id,
                ScheduleMissCode::ScheduleNotFound,
            )));
        };
        self.sessions.resolve(&current.session_id)?;
        if !self.sessions.model_available(&current.session_id).await? {
            return Ok(ScheduleTriggerResult::Miss(Schedule::miss(
                id,
                ScheduleMissCode::ModelUnavailable,
            )));
        }
        self.deliver_now(current).await?;
        Ok(ScheduleTriggerResult::Delivered {
            id: id.to_owned(),
            delivered: true,
        })
    }

    /// 把一个会话的全部任务（各种状态，连同发送记录）转给另一个会话：编辑重发时新会话接替旧会话，要在旧会话归档前转。
    pub async fn transfer(&self, from: &str, to: &str) -> Outcome<ScheduleTransferResult> {
        let _queued = self.serialize().await?;
        if let Some(refusal) = self.target_refusal(to) {
            return refusal
                .into_tool_error()
                .map(ScheduleTransferResult::Refused);
        }
        let owned: Vec<Task> = self
            .store
            .tasks()?
            .into_iter()
            .filter(|task| task.session_id == from)
            .collect();
        // 逐行写：写到一半失败时已转的保留，调用方收到失败可以重试
        for task in &owned {
            self.store.put(&Task {
                session_id: to.to_owned(),
                ..task.clone()
            })?;
        }
        if !owned.is_empty() {
            let mut followers = self.title_followers.lock();
            if let Some(entry) = followers.remove(from) {
                followers.insert(to.to_owned(), entry);
            }
            drop(followers);
            self.changed();
        }
        Ok(ScheduleTransferResult::Moved { moved: owned.len() })
    }

    /// 归档之后删掉会话里还没结束的任务，在队列里做：排在还没写完的新建之后。每一行都试，第一个失败在最后报出。
    pub async fn stop_session_tasks(&self, session_id: &str) -> Outcome<()> {
        let _queued = self.serialize().await?;
        let ids: Vec<String> = self
            .store
            .tasks()?
            .into_iter()
            .filter(|task| task.session_id == session_id && task.status != Status::Inactive)
            .map(|task| task.record.id)
            .collect();
        let mut removed = false;
        let mut failure = None;
        for id in ids {
            match self.store.delete(&id) {
                Ok(()) => removed = true,
                Err(error) => {
                    failure.get_or_insert(error);
                }
            }
        }
        self.title_followers.lock().remove(session_id);
        if removed {
            self.changed();
        }
        failure.map_or(Ok(()), |error| Err(error.into()))
    }
}

impl Schedule {
    /// 宿主没有客户端期间暂停投递（runtime.rs），有人连上后恢复之前调用：错过的重复任务不补投，同用户恢复暂停的任务一样按
    /// [`resumed_record`] 从现在重新算下次；过点的一次性任务不动，随后的投递里立即投出；没过点的都不动。调用方持有队列。
    pub(crate) fn skip_missed(&self) {
        let now = self.clock.now();
        let tasks = match self.store.tasks() {
            Ok(tasks) => tasks,
            Err(error) => {
                tracing::warn!("schedule: missed runs not skipped: {error:#}");
                return;
            }
        };
        let mut skipped = false;
        for task in tasks {
            if task.status != Status::Active
                || !task.record.is_recurring()
                || task.record.scheduled_ms() > now
            {
                continue;
            }
            let id = task.record.id.clone();
            match resumed_record(&task.record, now)
                .map_err(anyhow::Error::from)
                .and_then(|record| self.store.put(&Task { record, ..task }))
            {
                Ok(()) => skipped = true,
                Err(error) => {
                    tracing::warn!("schedule: missed runs of {id} not skipped: {error:#}")
                }
            }
        }
        if skipped {
            self.changed();
        }
    }
}

/// 恢复暂停的任务时的记录（0.12 的 resume.ts）：重复任务按原规则从 `now` 重新算下次；一次性任务原样（时间已过就会立即投递）。
pub fn resumed_record(record: &ScheduleRecord, now: i64) -> Result<ScheduleRecord, ScheduleError> {
    use rules::Rule;
    let (id, prompt, title) = (&record.id, &record.prompt, &record.title);
    let resumed = match &record.rule {
        Rule::After { .. } | Rule::At => return Ok(record.clone()),
        Rule::Every { every_seconds } => {
            rules::create_every(id, prompt, *every_seconds as f64, now, title)
        }
        Rule::Daily { time, time_zone } => rules::create_daily(
            id,
            prompt,
            &json!({ "time": time, "time_zone": time_zone }),
            now,
            title,
        ),
        Rule::Weekly {
            time,
            time_zone,
            weekdays,
        } => rules::create_weekly(
            id,
            prompt,
            &json!({ "time": time, "time_zone": time_zone, "weekdays": weekdays }),
            now,
            title,
        ),
        Rule::Cron {
            expression,
            time_zone,
        } => rules::create_cron(
            id,
            prompt,
            &json!({ "expression": expression, "time_zone": time_zone }),
            now,
            title,
        ),
    }?;
    // 重建的记录不带两个开关，沿用原来的
    Ok(ScheduleRecord {
        run: record.run,
        ..resumed
    })
}

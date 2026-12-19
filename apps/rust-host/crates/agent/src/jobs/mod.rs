//! 后台任务（0.12 的 `jobs` 与 `jobs-local`，组合同 0.12：全取默认值）。一个进程一份注册表：bash 每次调用都把它的进程登记
//! 成一个任务（crate::shell），后台跑的、前台等不及转到后台的，模型都用 job 工具（[`tools`]）读输出、停下。
//!
//! - id 是 `<kind>-N`，按种类在本进程里计数；任务归属一个会话，只有这个会话看得到、停得了。每个会话同时最多 10 个在跑（插件的
//!   任务按插件名另算）。
//! - 输出：注册表每 150 毫秒从生产方的来源（进程的 stdout、stderr）拉一次，放进最多 256 KB 的环；生产方结束后再拉最后
//!   一次才算结束。模型读是消费式的（只给上次读到之后的）；结束后的环只留 16 KB 与模型还没读的部分。
//! - 结束时通知订阅者（job 工具据此告诉模型任务结束了）；正有人等着它结束的（前台调用），结束算已交付。
//!
//! 事件同 0.12 的 `jobs`：登记、进度、停止中、结束、移除与输出，只在提交之后发。归档会话时停掉它的任务（`workspace/session-stop`，见 [`archive_admission`]）。
//! 有在跑的任务的会话不卸下；卸下也不丢它结束了的任务：`jobs` 的结束记录留到 owner 释放，0.12 的顶层会话在宿主运行期间不释放，
//! 模型之后还能读这些任务。
//!
//! TS 插件的任务工作在插件进程里（[`api`]）：这里只登记、发控制信号，名额按插件名算。

mod api;
pub mod tools;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_ext::{
    JOBS_API, JobOutputInfo, JobsApi, SessionActivity, SessionActivityItem, SessionActivityRequest,
    WorkspaceSessionActivity, WorkspaceSessionStop,
};
pub use ftai_ext::{
    JobAppendOptions, JobChannel as Channel, JobChunk, JobEvent, JobOutcome, JobOutputRead,
    JobRead, JobSettleCause as SettleCause, JobStatus, JobView, KillOutcome,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use futures::future::BoxFuture;
use indexmap::IndexMap;
use tokio::sync::{mpsc, watch};

pub const JOBS: ServiceKey<JobRegistry> = ServiceKey::new("jobs");

/// 每个归属方同时在跑的任务上限（0.12 的 `jobs-local` 的默认值）。
const MAX_CONCURRENT_JOBS_PER_OWNER: usize = 10;
/// 输出环最多留多少字节；结束后留的下限。
const RETAIN_BYTES: u64 = 256 * 1024;
const SETTLED_RETAIN_BYTES: u64 = 16 * 1024;
/// 从来源拉输出的间隔。
const PUMP_POLL: Duration = Duration::from_millis(150);
/// 生产方没给结局就不在了时的状态说明。插件撤销时插件进程自己给结局，走到这里的只有进程退出。
const PRODUCER_GONE: &str = "plugin process exited before the job finished";

/// 注册表的预期失败：稳定的错误码，与给模型和插件看的说明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobError {
    pub code: &'static str,
    pub message: String,
}

impl JobError {
    fn new(code: &'static str, message: impl Into<String>) -> JobError {
        JobError {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for JobError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<JobError> for String {
    fn from(error: JobError) -> String {
        error.message
    }
}

/// 计入上限的归属方。核心工具按会话算（不归属会话的算一份），插件按插件名算：插件的任务不占会话的名额，否则一个插件就能
/// 让这个会话的 bash 起不来。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Quota {
    Session(Option<String>),
    Plugin(Option<String>),
}

/// 从来源读一次：`from` 之后的文本、下次从哪里接着读、`from` 是否已滑出来源留着的窗口、来源现在存着完整输出的文件。
pub struct SourceRead {
    pub text: String,
    pub next_offset: u64,
    pub lossy: bool,
    pub spill_path: Option<String>,
}

/// 注册表定时拉取的输出来源（不消费）。
pub trait JobSource: Send + Sync {
    fn channel(&self) -> Option<Channel>;
    fn read(&self, from: u64) -> SourceRead;
}

/// 生产方起好工作后交给注册表的：请求停下（同步、可重复调用，最终让 `done` 结束），释放完资源后给出结局的 future，
/// 与注册表定时拉取的输出来源。
pub struct JobHooks {
    pub cancel: Box<dyn Fn(Option<&str>) + Send + Sync>,
    pub done: BoxFuture<'static, JobOutcome>,
    pub output: Vec<Arc<dyn JobSource>>,
}

/// 要登记的任务。
pub struct JobSpec {
    /// 种类，也是 id 的前缀（`bash`）。
    pub kind: String,
    /// 给模型看的一行（命令）。
    pub label: String,
    /// 归属的会话。
    pub owner: Option<String>,
    /// 交给模型的一次读取与结束通知的字节上限；不影响环留多少，观察者不受它限制。
    pub output_limit_bytes: Option<u64>,
}

type Listener = Arc<dyn Fn(&JobEvent) + Send + Sync>;

pub struct JobRegistry {
    state: Mutex<State>,
    listeners: Mutex<Vec<(u64, Listener)>>,
    next_listener: AtomicU64,
}

#[derive(Default)]
struct State {
    /// 按登记顺序（列出时同 0.12 的 Map 顺序）。
    jobs: IndexMap<String, Job>,
    /// 插件留下、还没 `commit` 的任务：占名额，别的都看不到。单独放着，读取的路径不用逐个过滤。
    staged: HashMap<String, Job>,
    counters: HashMap<String, u64>,
}

struct Job {
    kind: String,
    label: String,
    owner: Option<String>,
    quota: Quota,
    output_limit_bytes: Option<u64>,
    cancel: Arc<dyn Fn(Option<&str>) + Send + Sync>,
    status: JobStatus,
    ring: Ring,
    model_cursor: u64,
    progress: Option<String>,
    detail: Option<String>,
    /// 生产方的结果，第一次消费式读取时取走。
    result: Option<String>,
    started_at: u64,
    finished_at: Option<u64>,
    kill_reason: Option<String>,
    settle_cause: Option<SettleCause>,
    /// 由用户在桌面界面直接点击停止（而非模型或插件调用）：结算时若父会话空闲，静默留存不自动唤醒。
    user_killed: bool,
    settled: watch::Sender<bool>,
    /// 正在等它结束的调用数（结束时据此判断是否已交付）。
    waiters: usize,
    spill_paths: Vec<Option<String>>,
}

impl Default for JobRegistry {
    fn default() -> Self {
        JobRegistry {
            state: Mutex::new(State::default()),
            listeners: Mutex::new(Vec::new()),
            next_listener: AtomicU64::new(0),
        }
    }
}

impl JobRegistry {
    /// 校验、核对名额并分配 id。一个生产方已经起了工作就不能再失败，这些都在起工作之前。
    fn admit(&self, spec: &JobSpec, quota: &Quota) -> Result<String, JobError> {
        if spec.kind.is_empty() {
            return Err(JobError::new(
                "job/invalid",
                "invalid job kind: expected a non-empty string",
            ));
        }
        if spec.label.is_empty() {
            return Err(JobError::new(
                "job/invalid",
                "invalid job label: expected a non-empty string",
            ));
        }
        if spec.output_limit_bytes == Some(0) {
            return Err(JobError::new(
                "job/invalid",
                "invalid outputLimitBytes: expected a positive safe integer, got 0",
            ));
        }
        let mut state = self.state.lock().unwrap();
        let active = state
            .jobs
            .values()
            .chain(state.staged.values())
            .filter(|job| job.quota == *quota && !job.status.terminal())
            .count();
        if active >= MAX_CONCURRENT_JOBS_PER_OWNER {
            return Err(JobError::new(
                "job/limit-reached",
                format!(
                    "background job limit reached for this owner (limit: {MAX_CONCURRENT_JOBS_PER_OWNER}); use job_kill to stop an unneeded job, wait for it to finish, then retry"
                ),
            ));
        }
        let count = state.counters.entry(spec.kind.clone()).or_default();
        *count += 1;
        Ok(format!("{}-{count}", spec.kind))
    }

    /// 登记一个任务（0.12 的 `start`）：先分配 id，再调 `run` 起工作并拿到它的控制；`run` 返回之后任务才可见。生产方
    /// 结束、最后一次拉完输出后记下结局。
    pub fn start(
        self: &Arc<Self>,
        spec: JobSpec,
        run: impl FnOnce(&str) -> JobHooks,
    ) -> Result<String, JobError> {
        let quota = Quota::Session(spec.owner.clone());
        let id = self.admit(&spec, &quota)?;
        let hooks = run(&id);
        let sources = hooks.output;
        let job = Job::new(spec, quota, Arc::from(hooks.cancel), sources.len());
        let registered = {
            let mut state = self.state.lock().unwrap();
            state.jobs.insert(id.clone(), job);
            JobEvent::Registered {
                job: view(&id, &state.jobs[&id]),
            }
        };
        // 任务的第一个事件总是登记：下面的拉取可能马上就有输出
        self.emit(&registered);
        let registry = self.clone();
        let job_id = id.clone();
        let mut done = hooks.done;
        tokio::spawn(async move {
            let mut cursors = vec![0; sources.len()];
            // 先拉一次，之后每隔一段拉一次，直到生产方结束；结束后再拉最后一次（0.12 的 startPump）
            let outcome = if sources.is_empty() {
                done.await
            } else {
                loop {
                    registry.drain(&job_id, &sources, &mut cursors);
                    tokio::select! {
                        outcome = &mut done => break outcome,
                        () = tokio::time::sleep(PUMP_POLL) => {}
                    }
                }
            };
            registry.drain(&job_id, &sources, &mut cursors);
            registry.settle(&job_id, outcome);
        });
        Ok(id)
    }

    /// 插件登记任务的第一步（协议见 [`api`]）：留下 id 与名额，`commit` 之前不可见。工作在插件进程里，`run` 要拿到 id 才能跑，
    /// 跑失败时什么也不能留下，所以可见要等它跑完。
    fn stage(&self, spec: JobSpec, plugin: Option<String>) -> Result<Staged, JobError> {
        let quota = Quota::Plugin(plugin);
        let id = self.admit(&spec, &quota)?;
        let (cancel, cancels) = mpsc::unbounded_channel();
        let job = Job::new(
            spec,
            quota,
            Arc::new(move |reason: Option<&str>| {
                let _ = cancel.send(reason.map(str::to_owned));
            }),
            0,
        );
        let settled = job.settled.subscribe();
        self.state.lock().unwrap().staged.insert(id.clone(), job);
        Ok(Staged {
            id,
            cancels,
            settled,
        })
    }

    /// 插件登记任务的第二步：从此可见，之前写下的输出与进度随之可见。
    fn commit(&self, id: &str, plugin: Option<&str>) -> Result<(), JobError> {
        let registered = {
            let mut state = self.state.lock().unwrap();
            producing(&mut state, id, plugin)?;
            let Some(mut job) = state.staged.remove(id) else {
                return Err(JobError::new(
                    "job/invalid",
                    format!("job {id} is already committed"),
                ));
            };
            job.started_at = now_millis();
            let registered = JobEvent::Registered {
                job: view(id, &job),
            };
            state.jobs.insert(id.to_owned(), job);
            registered
        };
        self.emit(&registered);
        Ok(())
    }

    /// 生产方追加一段输出（0.12 的 `JobHandle.append`）：空的丢掉；结束之后的丢掉，生产方收尾时的写入不算错。
    fn append(
        &self,
        id: &str,
        plugin: Option<&str>,
        text: String,
        options: JobAppendOptions,
    ) -> Result<(), JobError> {
        let output = {
            let mut state = self.state.lock().unwrap();
            let visible = state.jobs.contains_key(id);
            let job = producing(&mut state, id, plugin)?;
            if job.status.terminal() {
                tracing::warn!(job = id, "append to a settled job dropped");
                return Ok(());
            }
            if text.is_empty() {
                return Ok(());
            }
            job.ring
                .append(text, options.channel, options.gap_before, RETAIN_BYTES);
            visible.then(|| output_event(id, job))
        };
        if let Some(output) = output {
            self.emit(&output);
        }
        Ok(())
    }

    /// 生产方换掉进度行（0.12 的 `JobHandle.updateProgress`）。结束之后的丢掉。
    fn update_progress(
        &self,
        id: &str,
        plugin: Option<&str>,
        line: String,
    ) -> Result<(), JobError> {
        let progress = {
            let mut state = self.state.lock().unwrap();
            let visible = state.jobs.contains_key(id);
            let job = producing(&mut state, id, plugin)?;
            if job.status.terminal() {
                tracing::warn!(job = id, "progress update on a settled job dropped");
                return Ok(());
            }
            job.progress = Some(line);
            visible.then(|| JobEvent::Progress { job: view(id, job) })
        };
        if let Some(progress) = progress {
            self.emit(&progress);
        }
        Ok(())
    }

    /// 生产方的输出来源现在存着完整输出的文件。
    fn report_spill(
        &self,
        id: &str,
        plugin: Option<&str>,
        paths: Vec<Option<String>>,
    ) -> Result<(), JobError> {
        let mut state = self.state.lock().unwrap();
        producing(&mut state, id, plugin)?.spill_paths = paths;
        Ok(())
    }

    /// 生产方给出结局（0.12 的 `hooks.done`）：第一次算数。
    fn finish(&self, id: &str, plugin: Option<&str>, outcome: JobOutcome) -> Result<(), JobError> {
        if !outcome.status.terminal() {
            return Err(JobError::new(
                "invalid_params",
                format!(
                    "job outcome must be terminal, got {}",
                    outcome.status.as_str()
                ),
            ));
        }
        producing(&mut self.state.lock().unwrap(), id, plugin)?;
        self.settle(id, outcome);
        Ok(())
    }

    /// 生产方不在了（`jobs.start` 的流被丢掉）：还没 `commit` 的什么也不留；还在跑的任务按失败结束，不留僵尸。
    fn producer_gone(&self, id: &str) {
        if self.state.lock().unwrap().staged.remove(id).is_some() {
            return;
        }
        self.settle(
            id,
            JobOutcome {
                status: JobStatus::Failed,
                detail: Some(PRODUCER_GONE.to_owned()),
                result: None,
            },
        );
    }

    fn drain(&self, id: &str, sources: &[Arc<dyn JobSource>], cursors: &mut [u64]) {
        let reads: Vec<(Option<Channel>, SourceRead)> = sources
            .iter()
            .zip(cursors.iter_mut())
            .map(|(source, cursor)| {
                let read = source.read(*cursor);
                *cursor = read.next_offset;
                (source.channel(), read)
            })
            .collect();
        let mut outputs = Vec::new();
        {
            let mut state = self.state.lock().unwrap();
            let Some(job) = state.jobs.get_mut(id) else {
                return;
            };
            for (index, (channel, read)) in reads.into_iter().enumerate() {
                job.spill_paths[index] = read.spill_path;
                // 结束后的写入丢掉（同 0.12 的 appendRing）
                if read.text.is_empty() || job.status.terminal() {
                    continue;
                }
                job.ring
                    .append(read.text, channel, read.lossy, RETAIN_BYTES);
                outputs.push(output_event(id, job));
            }
        }
        for output in &outputs {
            self.emit(output);
        }
    }

    fn settle(&self, id: &str, outcome: JobOutcome) {
        let (settled, output) = {
            let mut state = self.state.lock().unwrap();
            let Some(job) = state.jobs.get_mut(id) else {
                return;
            };
            if job.status.terminal() {
                return;
            }
            let cause = job.settle_cause.unwrap_or(SettleCause::Producer);
            job.status = outcome.status;
            job.detail = match (&job.kill_reason, outcome.detail) {
                (Some(reason), detail) if outcome.status == JobStatus::Killed => Some(
                    detail.map_or_else(|| reason.clone(), |detail| format!("{detail}; {reason}")),
                ),
                (_, Some(detail)) => Some(detail),
                (_, None) => job.detail.take(),
            };
            job.progress = None;
            job.result = outcome.result;
            job.finished_at = Some(now_millis());
            let unread = job.ring.total - job.model_cursor;
            job.ring.trim(SETTLED_RETAIN_BYTES.max(unread));
            let awaited = job.waiters > 0;
            job.settled.send_replace(true);
            (
                JobEvent::Settled {
                    job: view(id, job),
                    cause,
                    awaited,
                },
                output_event(id, job),
            )
        };
        self.emit(&settled);
        // 结束也结束了这条流：观察者醒来时读到的是终态（同 0.12）
        self.emit(&output);
    }

    /// 这个会话自己的、还没结束的任务（不归属任何会话的不算它的）。
    /// 这个会话有还没结束的任务（会话据此不卸下）。
    pub(crate) fn has_running(&self, owner: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .jobs
            .values()
            .any(|job| job.owner.as_deref() == Some(owner) && !job.status.terminal())
    }

    pub(crate) fn running_of(&self, owner: &str) -> Vec<JobView> {
        self.list(Some(owner))
            .into_iter()
            .filter(|job| job.owner.as_deref() == Some(owner) && !job.status.terminal())
            .collect()
    }

    /// 该任务是否由用户在界面主动停止。
    pub(crate) fn is_user_killed(&self, id: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .jobs
            .get(id)
            .is_some_and(|job| job.user_killed)
    }

    /// 用户从界面主动停止归属 `owner` 的单条运行中后台任务：严格校验归属，不越权操作无主或他会话任务。
    pub(crate) fn kill_by_user(&self, id: &str, owner: &str) -> Result<KillOutcome, JobError> {
        let (cancel, stopping) = {
            let mut state = self.state.lock().unwrap();
            let job = expect(&mut state, id, Some(owner))?;
            if job.owner.as_deref() != Some(owner) {
                return Err(JobError::new(
                    "job/not-found",
                    format!("job {id} not found"),
                ));
            }
            if job.status.terminal() {
                return Ok(KillOutcome::AlreadyFinished);
            }
            job.status = JobStatus::Stopping;
            job.kill_reason = Some("stopped by user".into());
            job.settle_cause = Some(SettleCause::Kill);
            job.user_killed = true;
            (
                job.cancel.clone(),
                JobEvent::Stopping { job: view(id, job) },
            )
        };
        self.emit(&stopping);
        cancel(Some("stopped by user"));
        Ok(KillOutcome::Requested)
    }

    /// 停止归属 `owner` 的全部非终态后台任务，锁外逐个通知与取消，返回触发停止的条数。
    pub(crate) fn kill_all_for_owner(&self, owner: &str, reason: &str, by_user: bool) -> usize {
        let targets: Vec<(Arc<dyn Fn(Option<&str>) + Send + Sync>, JobEvent)> = {
            let mut state = self.state.lock().unwrap();
            let mut list = Vec::new();
            for (id, job) in state.jobs.iter_mut() {
                if job.owner.as_deref() != Some(owner) || job.status.terminal() {
                    continue;
                }
                job.status = JobStatus::Stopping;
                job.kill_reason = Some(reason.to_owned());
                job.settle_cause = Some(SettleCause::Kill);
                if by_user {
                    job.user_killed = true;
                }
                list.push((
                    job.cancel.clone(),
                    JobEvent::Stopping { job: view(id, job) },
                ));
            }
            list
        };
        let count = targets.len();
        for (cancel, stopping) in targets {
            self.emit(&stopping);
            cancel(Some(reason));
        }
        count
    }

    /// 这个会话看得到的任务（自己的，与不归属任何会话的）。
    pub fn list(&self, caller: Option<&str>) -> Vec<JobView> {
        let state = self.state.lock().unwrap();
        state
            .jobs
            .iter()
            .filter(|(_, job)| job.owner.is_none() || job.owner.as_deref() == caller)
            .map(|(id, job)| view(id, job))
            .collect()
    }

    pub fn get(&self, id: &str, caller: Option<&str>) -> Result<JobView, JobError> {
        let mut state = self.state.lock().unwrap();
        let job = expect(&mut state, id, caller)?;
        Ok(view(id, job))
    }

    /// 消费式读（模型读输出）：给上次读到之后的，结束后第一次读带上结果，结束了的任务读完后环只留 16 KB。
    pub fn read(&self, id: &str, caller: Option<&str>) -> Result<JobRead, JobError> {
        let mut state = self.state.lock().unwrap();
        let job = expect(&mut state, id, caller)?;
        let (chunks, lossy) = job.ring.read_from(job.model_cursor);
        job.model_cursor = job.ring.total;
        let mut result = None;
        if job.status.terminal() {
            result = job.result.take();
            job.ring.trim(SETTLED_RETAIN_BYTES);
        }
        Ok(JobRead {
            chunks,
            lossy,
            result,
            job: view(id, job),
        })
    }

    /// 从字节偏移 `from` 读留着的输出（0.12 的 `readAt`），不动模型读到的位置；落在一段中间时给整段。
    pub fn read_at(
        &self,
        id: &str,
        from: u64,
        caller: Option<&str>,
    ) -> Result<JobOutputRead, JobError> {
        let mut state = self.state.lock().unwrap();
        let job = expect(&mut state, id, caller)?;
        let (chunks, lossy) = job.ring.read_from(from);
        Ok(JobOutputRead {
            chunks,
            next: job.ring.total,
            lossy,
        })
    }

    /// 请求停下：已经结束的不动；否则转入停止中，结束后的原因带上 `reason`。
    pub fn kill(
        &self,
        id: &str,
        caller: Option<&str>,
        reason: Option<&str>,
    ) -> Result<KillOutcome, JobError> {
        let (cancel, stopping) = {
            let mut state = self.state.lock().unwrap();
            let job = expect(&mut state, id, caller)?;
            if job.status.terminal() {
                return Ok(KillOutcome::AlreadyFinished);
            }
            job.status = JobStatus::Stopping;
            if let Some(reason) = reason {
                job.kill_reason = Some(reason.to_owned());
            }
            job.settle_cause = Some(SettleCause::Kill);
            (
                job.cancel.clone(),
                JobEvent::Stopping { job: view(id, job) },
            )
        };
        self.emit(&stopping);
        // 在锁外调：生产方停下时可能同步地回到注册表
        cancel(reason);
        Ok(KillOutcome::Requested)
    }

    /// 等到任务结束或过了 `timeout_ms`（到时任务照常在跑），返回那时的快照。等待被丢掉（调用取消）时不再算在等。
    pub async fn wait(
        &self,
        id: &str,
        timeout_ms: f64,
        caller: Option<&str>,
    ) -> Result<JobView, JobError> {
        if !timeout_ms.is_finite() || timeout_ms <= 0.0 {
            return Err(JobError::new(
                "job/invalid",
                format!(
                    "invalid wait timeout: expected a positive number of milliseconds, got {}",
                    js_number(timeout_ms)
                ),
            ));
        }
        let mut settled = {
            let mut state = self.state.lock().unwrap();
            let job = expect(&mut state, id, caller)?;
            if job.status.terminal() {
                return Ok(view(id, job));
            }
            job.waiters += 1;
            job.settled.subscribe()
        };
        let waiting = Waiting { registry: self, id };
        let _ = tokio::time::timeout(
            Duration::from_secs_f64(timeout_ms / 1000.0),
            settled.wait_for(|done| *done),
        )
        .await;
        drop(waiting);
        self.get(id, caller)
    }

    /// 移除一个已经结束的任务。
    pub fn remove(&self, id: &str, caller: Option<&str>) -> Result<(), JobError> {
        let event = {
            let mut state = self.state.lock().unwrap();
            let job = expect(&mut state, id, caller)?;
            if !job.status.terminal() {
                return Err(JobError::new(
                    "job/still-running",
                    format!(
                        "job {id} is still {}; kill it and wait for settlement before removing it",
                        job.status.as_str()
                    ),
                ));
            }
            let job = state.jobs.shift_remove(id).expect("checked above");
            JobEvent::Removed {
                job: view(id, &job),
            }
        };
        self.emit(&event);
        Ok(())
    }

    /// 订阅任务的事件，返回取消订阅用的编号。监听者在提交之后同步调用，不在注册表的锁里。
    pub fn subscribe(&self, listener: impl Fn(&JobEvent) + Send + Sync + 'static) -> u64 {
        let id = self.next_listener.fetch_add(1, Ordering::Relaxed);
        self.listeners
            .lock()
            .unwrap()
            .push((id, Arc::new(listener)));
        id
    }

    pub fn unsubscribe(&self, id: u64) {
        self.listeners
            .lock()
            .unwrap()
            .retain(|(listener, _)| *listener != id);
    }

    fn emit(&self, event: &JobEvent) {
        let listeners: Vec<Listener> = self
            .listeners
            .lock()
            .unwrap()
            .iter()
            .map(|(_, listener)| listener.clone())
            .collect();
        for listener in listeners {
            listener(event);
        }
    }

    /// 注册表撤销（宿主退出、插件停用）：停下所有还在跑的任务，记作撤销时停下（不再通知模型）。
    fn dispose_all(&self) {
        let stopping: Vec<_> = {
            let mut state = self.state.lock().unwrap();
            state
                .jobs
                .iter_mut()
                .filter(|(_, job)| !job.status.terminal())
                .map(|(id, job)| {
                    job.settle_cause = Some(SettleCause::Teardown);
                    job.status = JobStatus::Stopping;
                    (
                        job.cancel.clone(),
                        JobEvent::Stopping { job: view(id, job) },
                    )
                })
                .collect()
        };
        for (cancel, event) in stopping {
            self.emit(&event);
            cancel(Some("jobs service disposed"));
        }
    }
}

/// 插件留下的任务（[`JobRegistry::stage`]）。
struct Staged {
    id: String,
    /// 有人要它停下时给出原因。
    cancels: mpsc::UnboundedReceiver<Option<String>>,
    /// 任务结束了。
    settled: watch::Receiver<bool>,
}

impl Job {
    fn new(
        spec: JobSpec,
        quota: Quota,
        cancel: Arc<dyn Fn(Option<&str>) + Send + Sync>,
        sources: usize,
    ) -> Job {
        Job {
            kind: spec.kind,
            label: spec.label,
            owner: spec.owner,
            quota,
            output_limit_bytes: spec.output_limit_bytes,
            cancel,
            status: JobStatus::Running,
            ring: Ring::default(),
            model_cursor: 0,
            progress: None,
            detail: None,
            result: None,
            started_at: now_millis(),
            finished_at: None,
            kill_reason: None,
            settle_cause: None,
            user_killed: false,
            settled: watch::channel(false).0,
            waiters: 0,
            spill_paths: vec![None; sources],
        }
    }
}

/// 一次等待：结束前被丢掉时不再算在等的调用里。
struct Waiting<'a> {
    registry: &'a JobRegistry,
    id: &'a str,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        let mut state = self.registry.state.lock().unwrap();
        if let Some(job) = state.jobs.get_mut(self.id)
            && !job.status.terminal()
        {
            job.waiters -= 1;
        }
    }
}

fn expect<'a>(
    state: &'a mut State,
    id: &str,
    caller: Option<&str>,
) -> Result<&'a mut Job, JobError> {
    let job = state
        .jobs
        .get_mut(id)
        .ok_or_else(|| JobError::new("job/not-found", format!("unknown job {id}")))?;
    if job.owner.is_some() && job.owner.as_deref() != caller {
        return Err(JobError::new(
            "job/foreign",
            format!("job {id} belongs to another session"),
        ));
    }
    Ok(job)
}

/// 生产方要写的任务（已提交或还没提交）：只有开始它的插件能写，别的插件不能替它结束或改它的输出。
fn producing<'a>(
    state: &'a mut State,
    id: &str,
    plugin: Option<&str>,
) -> Result<&'a mut Job, JobError> {
    let State { jobs, staged, .. } = state;
    let job = jobs
        .get_mut(id)
        .or_else(|| staged.get_mut(id))
        .ok_or_else(|| JobError::new("job/not-found", format!("unknown job {id}")))?;
    if !matches!(&job.quota, Quota::Plugin(name) if name.as_deref() == plugin) {
        return Err(JobError::new(
            "job/not-producer",
            format!("job {id} was not started by this plugin"),
        ));
    }
    Ok(job)
}

fn output_event(id: &str, job: &Job) -> JobEvent {
    JobEvent::Output {
        id: id.to_owned(),
        owner: job.owner.clone(),
        total: job.ring.total,
    }
}

fn view(id: &str, job: &Job) -> JobView {
    let mut spill_paths: Vec<String> = Vec::new();
    for path in job.spill_paths.iter().flatten() {
        if !spill_paths.contains(path) {
            spill_paths.push(path.clone());
        }
    }
    JobView {
        id: id.to_owned(),
        kind: job.kind.clone(),
        label: job.label.clone(),
        owner: job.owner.clone(),
        output_limit_bytes: job.output_limit_bytes,
        status: job.status,
        progress: job.progress.clone(),
        detail: job.detail.clone(),
        started_at: job.started_at,
        finished_at: job.finished_at,
        output: JobOutputInfo {
            total: job.ring.total,
            earliest: job.ring.earliest,
            spill_paths,
        },
    }
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// 数值按 JS 的写法（`JSON.stringify`）：整数不带小数点，非有限数是 `null`。
pub(crate) fn js_number(value: f64) -> String {
    if !value.is_finite() {
        "null".into()
    } else if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// 任务的输出环（0.12 的 `jobs-local` 的 OutputRing）：按段追加，超出上限从最早的整段丢起；只剩一段且仍超出时截成它的尾部
/// （从字符边界开始），标为之前有缺口。
#[derive(Default)]
struct Ring {
    chunks: Vec<JobChunk>,
    retained: u64,
    total: u64,
    earliest: u64,
}

impl Ring {
    fn append(&mut self, text: String, channel: Option<Channel>, gap_before: bool, cap: u64) {
        let bytes = text.len() as u64;
        self.chunks.push(JobChunk {
            at: self.total,
            text,
            channel,
            gap_before,
        });
        self.total += bytes;
        self.retained += bytes;
        self.trim(cap);
    }

    fn trim(&mut self, cap: u64) {
        while self.retained > cap && self.chunks.len() > 1 {
            let dropped = self.chunks.remove(0);
            self.retained -= dropped.text.len() as u64;
        }
        if let [single] = self.chunks.as_mut_slice()
            && single.text.len() as u64 > cap
        {
            let mut start = single.text.len() - cap as usize;
            while !single.text.is_char_boundary(start) {
                start += 1;
            }
            single.at += start as u64;
            single.text = single.text.split_off(start);
            single.gap_before = true;
            self.retained = single.text.len() as u64;
        }
        self.earliest = self.chunks.first().map_or(self.total, |chunk| chunk.at);
    }

    /// 与 `[from, total)` 有重叠的段；`from` 早于最早留着的字节时为有损。
    fn read_from(&self, from: u64) -> (Vec<JobChunk>, bool) {
        let chunks = self
            .chunks
            .iter()
            .filter(|chunk| chunk.at + chunk.text.len() as u64 > from)
            .cloned()
            .collect();
        (chunks, from < self.earliest)
    }
}

/// 进程里唯一的注册表作为一个核心插件（0.12 的 jobs）；停用时停下所有还在跑的任务。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("jobs", |ctx: Context, (): ()| async move {
        let registry = Arc::new(JobRegistry::default());
        ctx.provide(JOBS, registry.clone())?;
        ctx.provide(
            JOBS_API,
            Arc::new(api::Service {
                registry: registry.clone(),
                ctx: ctx.clone(),
            }) as Arc<dyn JobsApi>,
        )?;
        archive_admission(&ctx, &registry);
        ctx.effect(move || registry.dispose_all());
        Ok(())
    })
}

/// 归档会话时（0.12 的 `jobs` 的 installJobArchiveAdmission）：问工作时回这个会话自己的、还没结束的任务（id 与标签），
/// 停下时把它们都停掉。
fn archive_admission(ctx: &Context, registry: &Arc<JobRegistry>) {
    let jobs = registry.clone();
    ctx.on_waterfall::<WorkspaceSessionActivity, _, _>(
        move |request: SessionActivityRequest, next| {
            let running = jobs.running_of(&request.session_id);
            async move {
                let mut activity = next.run(request).await;
                if !running.is_empty() {
                    let items = running
                        .iter()
                        .map(|job| SessionActivityItem {
                            id: job.id.clone(),
                            label: Some(job.label.clone()),
                        })
                        .collect();
                    activity.insert(
                        0,
                        SessionActivity {
                            kind: "job".into(),
                            items: Some(items),
                        },
                    );
                }
                activity
            }
        },
    );
    let jobs = registry.clone();
    ctx.on::<WorkspaceSessionStop, _, _>(move |request: SessionActivityRequest| {
        let session_id = &request.session_id;
        for job in jobs.running_of(session_id) {
            if let Err(error) = jobs.kill(&job.id, Some(session_id), Some("session archived")) {
                tracing::warn!(
                    "jobs: killing \"{}\" for an archived session failed: {error}",
                    job.id
                );
            }
        }
        async { Ok(()) }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_drops_whole_chunks_then_keeps_a_tail() {
        let mut ring = Ring::default();
        ring.append("aaaa".into(), None, false, 6);
        ring.append("bbbb".into(), None, false, 6);
        // 超出上限：丢掉最早的整段
        assert_eq!(ring.earliest, 4);
        assert_eq!(ring.read_from(0), (ring.chunks.clone(), true));
        // 只剩一段且仍超出：截成尾部，从字符边界开始
        ring.append("ü".repeat(5), Some(Channel::Stderr), false, 6);
        assert_eq!(ring.chunks.len(), 1);
        assert_eq!(ring.chunks[0].text, "üüü");
        assert!(ring.chunks[0].gap_before);
        assert_eq!(ring.chunks[0].at, ring.total - 6);
        let (chunks, lossy) = ring.read_from(ring.total);
        assert!(chunks.is_empty() && !lossy);
    }

    /// 归档会话时：问工作回这个会话自己在跑的任务，停下时只停它的。
    #[tokio::test]
    async fn archiving_reports_and_stops_only_the_sessions_jobs() {
        let app = ftai_framework::App::new();
        app.register(plugin()).unwrap();
        app.compose(&[("jobs", serde_json::Value::Null)]).unwrap();
        app.settled("jobs").await.unwrap();
        let registry = app.context().get(JOBS).unwrap();
        let start = |owner: &str| {
            let stop = Arc::new(tokio::sync::Notify::new());
            let stopped = stop.clone();
            registry
                .start(
                    JobSpec {
                        kind: "bash".into(),
                        label: format!("sleep for {owner}"),
                        owner: Some(owner.into()),
                        output_limit_bytes: None,
                    },
                    move |_| JobHooks {
                        cancel: Box::new(move |_| stop.notify_one()),
                        done: Box::pin(async move {
                            stopped.notified().await;
                            JobOutcome {
                                status: JobStatus::Killed,
                                detail: None,
                                result: None,
                            }
                        }),
                        output: Vec::new(),
                    },
                )
                .unwrap()
        };
        let mine = start("s1");
        let other = start("s2");
        let activity = app
            .context()
            .waterfall::<WorkspaceSessionActivity, _, _>(
                SessionActivityRequest {
                    session_id: "s1".into(),
                },
                |_| async { Vec::new() },
            )
            .await;
        assert_eq!(
            activity,
            [SessionActivity {
                kind: "job".into(),
                items: Some(vec![SessionActivityItem {
                    id: mine.clone(),
                    label: Some("sleep for s1".into()),
                }]),
            }]
        );
        app.context()
            .parallel::<WorkspaceSessionStop, ftai_remote::RemoteError>(SessionActivityRequest {
                session_id: "s1".into(),
            })
            .await;
        assert_ne!(
            registry.get(&mine, Some("s1")).unwrap().status,
            JobStatus::Running
        );
        assert_eq!(
            registry.get(&other, Some("s2")).unwrap().status,
            JobStatus::Running
        );
    }

    fn registry() -> Arc<JobRegistry> {
        Arc::new(JobRegistry::default())
    }

    fn spec(kind: &str, owner: Option<&str>) -> JobSpec {
        JobSpec {
            kind: kind.into(),
            label: "label".into(),
            owner: owner.map(str::to_owned),
            output_limit_bytes: None,
        }
    }

    fn outcome(status: JobStatus) -> JobOutcome {
        JobOutcome {
            status,
            detail: None,
            result: None,
        }
    }

    /// 还没 `commit` 的任务只占名额：读不到、列不出，写下的随 `commit` 可见；丢掉时什么也不留，也不发事件。
    #[tokio::test]
    async fn staged_jobs_are_invisible_until_committed() {
        let jobs = registry();
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        jobs.subscribe(move |event: &JobEvent| seen.lock().unwrap().push(event.clone()));
        let staged = jobs.stage(spec("work", None), Some("p".into())).unwrap();
        jobs.append(
            &staged.id,
            Some("p"),
            "early".into(),
            JobAppendOptions::default(),
        )
        .unwrap();
        jobs.update_progress(&staged.id, Some("p"), "1/2".into())
            .unwrap();
        assert!(jobs.list(None).is_empty());
        assert_eq!(
            jobs.get(&staged.id, None).unwrap_err().code,
            "job/not-found"
        );
        assert!(events.lock().unwrap().is_empty());

        jobs.commit(&staged.id, Some("p")).unwrap();
        let view = jobs.get(&staged.id, None).unwrap();
        assert_eq!(view.progress.as_deref(), Some("1/2"));
        assert_eq!(view.output.total, 5);
        assert!(matches!(
            events.lock().unwrap().as_slice(),
            [JobEvent::Registered { .. }]
        ));
        assert_eq!(
            jobs.commit(&staged.id, Some("p")).unwrap_err().code,
            "job/invalid"
        );

        let dropped = jobs.stage(spec("work", None), Some("p".into())).unwrap();
        jobs.producer_gone(&dropped.id);
        assert_eq!(
            jobs.commit(&dropped.id, Some("p")).unwrap_err().code,
            "job/not-found"
        );
        assert_eq!(events.lock().unwrap().len(), 1);
    }

    /// 只有开始它的插件能写：别的插件不能替它结束或改它的输出，核心工具的任务插件也碰不到。
    #[tokio::test]
    async fn only_the_producer_writes() {
        let jobs = registry();
        let staged = jobs.stage(spec("work", None), Some("mine".into())).unwrap();
        jobs.commit(&staged.id, Some("mine")).unwrap();
        for plugin in [Some("theirs"), None] {
            assert_eq!(
                jobs.finish(&staged.id, plugin, outcome(JobStatus::Completed))
                    .unwrap_err()
                    .code,
                "job/not-producer"
            );
            assert_eq!(
                jobs.append(&staged.id, plugin, "x".into(), JobAppendOptions::default())
                    .unwrap_err()
                    .code,
                "job/not-producer"
            );
        }
        assert_eq!(
            jobs.finish(&staged.id, Some("mine"), outcome(JobStatus::Running))
                .unwrap_err()
                .code,
            "invalid_params"
        );
        let core = jobs
            .start(spec("bash", Some("s1")), |_| JobHooks {
                cancel: Box::new(|_| {}),
                done: Box::pin(futures::future::pending()),
                output: Vec::new(),
            })
            .unwrap();
        assert_eq!(
            jobs.finish(&core, Some("mine"), outcome(JobStatus::Completed))
                .unwrap_err()
                .code,
            "job/not-producer"
        );
        assert_eq!(
            jobs.get(&core, Some("s1")).unwrap().status,
            JobStatus::Running
        );
    }

    /// 上限按归属方算：插件按插件名，核心工具按会话。一个插件占满了，别的插件与这个会话的 bash 照常。
    #[tokio::test]
    async fn plugin_jobs_have_their_own_quota() {
        let jobs = registry();
        let mut held = Vec::new();
        for _ in 0..MAX_CONCURRENT_JOBS_PER_OWNER {
            held.push(
                jobs.stage(spec("work", Some("s1")), Some("a".into()))
                    .unwrap(),
            );
        }
        // 还没 commit 的也占名额
        let refused = jobs.stage(spec("work", Some("s1")), Some("a".into()));
        assert_eq!(refused.err().unwrap().code, "job/limit-reached");
        assert!(
            jobs.stage(spec("work", Some("s1")), Some("b".into()))
                .is_ok()
        );
        let core = jobs.start(spec("bash", Some("s1")), |_| JobHooks {
            cancel: Box::new(|_| {}),
            done: Box::pin(futures::future::pending()),
            output: Vec::new(),
        });
        assert!(core.is_ok());
        // 结束的不占名额
        let first = held.remove(0);
        jobs.commit(&first.id, Some("a")).unwrap();
        jobs.finish(&first.id, Some("a"), outcome(JobStatus::Completed))
            .unwrap();
        assert!(jobs.stage(spec("work", None), Some("a".into())).is_ok());
    }

    /// 生产方不在了：还在跑的任务按失败结束，状态写明原因；已经结束的不动（第一次结局算数）。
    #[tokio::test]
    async fn losing_the_producer_fails_the_job() {
        let jobs = registry();
        let staged = jobs.stage(spec("work", None), Some("p".into())).unwrap();
        jobs.commit(&staged.id, Some("p")).unwrap();
        jobs.producer_gone(&staged.id);
        let view = jobs.get(&staged.id, None).unwrap();
        assert_eq!(view.status, JobStatus::Failed);
        assert_eq!(view.detail.as_deref(), Some(PRODUCER_GONE));

        let finished = jobs.stage(spec("work", None), Some("p".into())).unwrap();
        jobs.commit(&finished.id, Some("p")).unwrap();
        jobs.finish(&finished.id, Some("p"), outcome(JobStatus::Completed))
            .unwrap();
        jobs.producer_gone(&finished.id);
        assert_eq!(
            jobs.get(&finished.id, None).unwrap().status,
            JobStatus::Completed
        );
    }

    /// 取消经控制流到生产方；结果只交一次；readAt 不动消费式读取的位置，结束后环只留上限与没读的部分。
    #[tokio::test]
    async fn kill_and_reads_for_plugin_jobs() {
        let jobs = registry();
        let mut staged = jobs.stage(spec("work", None), Some("p".into())).unwrap();
        jobs.commit(&staged.id, Some("p")).unwrap();
        jobs.append(
            &staged.id,
            Some("p"),
            "abc".into(),
            JobAppendOptions::default(),
        )
        .unwrap();
        assert_eq!(jobs.read_at(&staged.id, 1, None).unwrap().next, 3);
        assert_eq!(jobs.read(&staged.id, None).unwrap().chunks.len(), 1);
        assert_eq!(jobs.read_at(&staged.id, 0, None).unwrap().chunks.len(), 1);

        assert_eq!(
            jobs.kill(&staged.id, None, Some("why")).unwrap(),
            KillOutcome::Requested
        );
        assert_eq!(staged.cancels.recv().await, Some(Some("why".to_owned())));
        assert_eq!(
            jobs.get(&staged.id, None).unwrap().status,
            JobStatus::Stopping
        );
        jobs.finish(
            &staged.id,
            Some("p"),
            JobOutcome {
                status: JobStatus::Killed,
                detail: None,
                result: Some("value".into()),
            },
        )
        .unwrap();
        assert!(*staged.settled.borrow());
        let view = jobs.get(&staged.id, None).unwrap();
        assert_eq!(view.detail.as_deref(), Some("why"));
        assert_eq!(
            jobs.read(&staged.id, None).unwrap().result.as_deref(),
            Some("value")
        );
        assert_eq!(jobs.read(&staged.id, None).unwrap().result, None);
    }

    #[test]
    fn numbers_print_like_javascript() {
        assert_eq!(js_number(60000.0), "60000");
        assert_eq!(js_number(-5.0), "-5");
        assert_eq!(js_number(1.5), "1.5");
        assert_eq!(js_number(f64::NAN), "null");
    }
}

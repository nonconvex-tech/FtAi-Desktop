//! 后台任务（`ctx.jobs`）的类型，形状同 0.12 的 `jobs` 的 `view` 与 `types`。注册表在 Agent 核心（`ftai_agent::jobs`），工具与
//! 插件看到的是同一份。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 任务的状态：`running`，可能经过 `stopping`，最后是三种终态之一。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Running,
    Stopping,
    Completed,
    Killed,
    Failed,
}

impl JobStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            JobStatus::Running => "running",
            JobStatus::Stopping => "stopping",
            JobStatus::Completed => "completed",
            JobStatus::Killed => "killed",
            JobStatus::Failed => "failed",
        }
    }

    pub fn terminal(self) -> bool {
        matches!(
            self,
            JobStatus::Completed | JobStatus::Killed | JobStatus::Failed
        )
    }
}

/// 输出的流。`log` 是生产方的旁白：只给观察者，不交给模型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum JobChannel {
    Stdout,
    Stderr,
    Log,
}

/// 环里的一段输出。`at` 是它在整条输出里的字节偏移；`gapBefore` 表示它之前有字节丢了（来源自己的窗口滑过去了，或环把一段
/// 过长的截成了尾部）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct JobChunk {
    pub at: u64,
    pub text: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<JobChannel>,
    #[ts(as = "Option<bool>", optional)]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub gap_before: bool,
}

/// 生产方给出的结局。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobOutcome {
    /// 只取终态：完成、停下、失败。
    pub status: JobStatus,
    /// 状态行里的原因（`exit code: 3`）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// 结果是一个值而不是一条流的任务（如工作流的结果）：结束后第一次消费式读取时交出，只交一次。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
}

/// 输出环的绝对位置，与来源现在存着完整输出的文件（去重，按来源顺序）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct JobOutputInfo {
    /// 下一段的起始偏移。
    pub total: u64,
    /// 最早留着的字节；大于 0 说明开头被丢过。
    pub earliest: u64,
    #[ts(as = "Option<Vec<String>>", optional)]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub spill_paths: Vec<String>,
}

/// 任务的状态快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    /// 注册表给的 id（`<kind>-N`）。
    pub id: String,
    pub kind: String,
    pub label: String,
    /// 归属的会话；没有时任何调用方都看得到。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// 交给模型的一次读取与结束通知的字节上限。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_limit_bytes: Option<u64>,
    pub status: JobStatus,
    /// 生产方当前的进度行（`3/10`）；结束时清掉。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub started_at: u64,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
    pub output: JobOutputInfo,
}

/// 一次消费式读取（`jobs.read`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobRead {
    pub chunks: Vec<JobChunk>,
    /// 上次读到的位置已滑出环，这些段之前有字节丢了。
    pub lossy: bool,
    /// 生产方的结果，结束后第一次读取时交出。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    pub job: JobView,
}

/// 一次不消费的读取（`jobs.readAt`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobOutputRead {
    pub chunks: Vec<JobChunk>,
    /// 下次从哪里接着读（环当前的 `total`）。
    pub next: u64,
    /// `from` 早于最早留着的字节，这些段之前有字节丢了。
    pub lossy: bool,
}

/// `jobs.kill` 的结论。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum KillOutcome {
    Requested,
    AlreadyFinished,
}

/// 任务为什么结束：生产方自己结束、先被停下、注册表撤销时一并停下。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum JobSettleCause {
    Producer,
    Kill,
    Teardown,
}

/// 任务的事件。生命周期事件带提交之后的快照；`output` 只带 id 与新的 `total`，观察者按自己的位置用 `jobs.readAt` 取。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum JobEvent {
    Registered {
        job: JobView,
    },
    Progress {
        job: JobView,
    },
    Stopping {
        job: JobView,
    },
    Removed {
        job: JobView,
    },
    /// `awaited`：结束时有调用方正等着它（前台的 bash），结局由那次调用交出。
    Settled {
        job: JobView,
        cause: JobSettleCause,
        awaited: bool,
    },
    Output {
        id: String,
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        owner: Option<String>,
        total: u64,
    },
}

impl JobEvent {
    /// 这个事件的任务归属的会话。
    pub fn owner(&self) -> Option<&str> {
        match self {
            JobEvent::Registered { job }
            | JobEvent::Progress { job }
            | JobEvent::Stopping { job }
            | JobEvent::Removed { job }
            | JobEvent::Settled { job, .. } => job.owner.as_deref(),
            JobEvent::Output { owner, .. } => owner.as_deref(),
        }
    }
}

/// `jobs.start` 的声明：0.12 的 `JobSpec` 去掉 `output` 与 `run`，那两项留在插件进程里。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct JobDeclaration {
    pub kind: String,
    pub label: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_limit_bytes: Option<u64>,
}

/// `jobs.start` 逐条给出的控制：先给任务的 id，之后每次有人要它停下给一条 `cancel`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum JobControl {
    Started {
        id: String,
    },
    Cancel {
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

/// `jobs.append` 的选项（0.12 的 `JobAppendOptions`）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct JobAppendOptions {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<JobChannel>,
    #[ts(as = "Option<bool>", optional)]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub gap_before: bool,
}

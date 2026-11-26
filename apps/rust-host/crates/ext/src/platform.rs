//! 平台服务的边界类型：工作区登记、Goal 与压缩（0.12 的 `workspace`、`goal`、`compaction`）。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::FailClosed;

/// 一个工作区（0.12 的 `Workspace` 的数据部分）：`path` 是登记时的真实路径，`sessionIds` 只含按会话头核对过归属的会话，顺序即
/// 显示顺序，时间是 ISO-8601。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub path: String,
    pub title: String,
    pub session_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// `workspace/session-activity` 与 `workspace/session-stop` 的载荷：要归档的会话。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionActivityRequest {
    pub session_id: String,
}

/// 一类工作里的一项（任务、子 agent 等）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SessionActivityItem {
    pub id: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// 会话正在进行的一类工作（0.12 的 `SessionActivity`）：`kind` 是 `turn`（在跑的一轮，含等审批与答复）、`job`（后台任务）、
/// `subagent`（在跑的子 agent）、`schedule`（还没结束的已安排任务）或插件自己的，`items` 列出具体的。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SessionActivity {
    pub kind: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<SessionActivityItem>>,
}

/// 这个点是例外：坏插件不能永远挡住归档，监听者超时、崩溃或答复形状不对时按它没有报工作。它也藏不住别人的工作：
/// 不论它调没调用 `next`、有没有去掉下游的条目，下游报的都算数。
impl FailClosed for Vec<SessionActivity> {
    fn fail_closed(_reason: &str) -> Self {
        Vec::new()
    }

    fn needs_downstream(&self) -> bool {
        true
    }

    /// 查询没有副作用：监听者调了 `next` 没等完（或等的时候崩溃）时，宿主还能重新问一遍下游，藏不住下游的工作。
    fn repeatable_next() -> bool {
        true
    }

    fn tightened(mut self, downstream: Self) -> Self {
        for entry in downstream {
            if !self.contains(&entry) {
                self.push(entry);
            }
        }
        self
    }
}

/// Goal 的阶段（0.12 的 `GoalPhase`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum GoalPhase {
    Active,
    Paused,
    Blocked,
    Complete,
}

impl GoalPhase {
    pub fn parse(text: &str) -> Option<GoalPhase> {
        match text {
            "active" => Some(GoalPhase::Active),
            "paused" => Some(GoalPhase::Paused),
            "blocked" => Some(GoalPhase::Blocked),
            "complete" => Some(GoalPhase::Complete),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            GoalPhase::Active => "active",
            GoalPhase::Paused => "paused",
            GoalPhase::Blocked => "blocked",
            GoalPhase::Complete => "complete",
        }
    }
}

/// 一个 Goal 的一个修订（比较并交换用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GoalRef {
    pub id: String,
    pub revision: u64,
}

/// 受阻的原因：小写短横线的分类码与给人和模型看的说明。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GoalBlockReason {
    pub code: String,
    pub message: String,
}

/// 每次变更（清除除外）记下的完整状态（0.12 的 `GoalSnapshot`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GoalSnapshot {
    pub id: String,
    pub revision: u64,
    pub objective: String,
    pub phase: GoalPhase,
    /// 只在受阻时有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<GoalBlockReason>,
    pub max_goal_rounds: u64,
}

/// 这个宿主进程是否在为 Goal 安排轮次，不落盘（0.12 的 `GoalActivation`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum GoalActivation {
    Armed,
    Disarmed,
}

/// 当前的 Goal（0.12 的 `GoalView`）：状态加上已开始的轮数与激活状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GoalView {
    #[serde(flatten)]
    pub goal: GoalSnapshot,
    pub rounds_started: u64,
    pub created_at: u64,
    pub updated_at: u64,
    pub activation: GoalActivation,
}

/// `goals.create` 的请求（0.12 的 `CreateGoalRequest`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GoalCreateRequest {
    pub objective: String,
    /// 轮数上限，不给时用默认值。不是正的安全整数时报 `GOAL_INVALID_MAX_ROUNDS`。
    #[ts(optional, type = "number")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_goal_rounds: Option<Value>,
}

/// `goals.edit` 的请求（0.12 的 `EditGoalRequest`），至少给一项。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GoalEditRequest {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective: Option<String>,
    #[ts(optional, type = "number")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_goal_rounds: Option<Value>,
}

/// 一次变更（0.12 的 `GoalChanged`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GoalChange {
    #[ts(type = "'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'block' | 'clear'")]
    pub operation: String,
    /// 变更后的修订；清除时是比清除的那个修订大一的标记。
    #[serde(rename = "ref")]
    #[ts(rename = "ref")]
    pub at: GoalRef,
    /// 变更后的 Goal；清除时没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<GoalView>,
}

/// `goal/changed` 的载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GoalChanged {
    pub session_id: String,
    pub change: GoalChange,
}

/// 当前的 Goal 与它的激活状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GoalActivationState {
    pub id: String,
    pub revision: u64,
    pub activation: GoalActivation,
}

/// `goal/activation-changed` 的载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GoalActivationChanged {
    pub session_id: String,
    /// 没有当前的 Goal 时没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<GoalActivationState>,
}

/// 按需压缩的原因（0.12 的 `CompactionTrigger`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum CompactionTrigger {
    /// 按阈值判断。
    Pressure,
    /// 请求被确认超出上下文窗口：不看阈值与保留，压缩一次最大的范围。
    ContextOverflow,
}

/// 被压缩的范围：表层上第一个与最后一个节点的 seq（是位置，不是数值区间）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CompactionRange {
    pub start: u64,
    pub end: u64,
}

/// 一次成功的压缩（0.12 的 `CompactionResult`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompactionResult {
    pub compaction_id: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_command_id: Option<String>,
    pub start_seq: u64,
    pub summary_seq: u64,
    pub end_seq: u64,
    /// 摘要的文本块。
    #[ts(type = "Array<{ type: 'text'; text: string }>")]
    pub summary: Vec<Value>,
    pub shadowed_range: CompactionRange,
    /// 被压缩的节点，按表层的顺序。
    pub shadowed_seqs: Vec<u64>,
    pub shadowed_token_count: u64,
}

/// 摘要请求的失败。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CompactionSummaryFailure {
    pub message: String,
    /// 模型请求失败时的错误码（`LlmError` 的 `code`）；回复不能用（被截断、没有正文）时没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

/// `compaction/summary-error` 的载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompactionSummaryError {
    pub session_id: String,
    /// 被压缩的消息事件，按请求里的顺序。
    pub source_event_seqs: Vec<u64>,
    pub error: CompactionSummaryFailure,
}

/// `compaction/summary-error` 的结论：true 是监听者已经写下改动、再请求一次摘要。超时或崩溃按不重试。
impl FailClosed for bool {
    fn fail_closed(_reason: &str) -> Self {
        false
    }
}

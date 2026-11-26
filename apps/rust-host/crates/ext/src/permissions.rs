//! 审批、权限预设、沙箱、shell 与插件开关的边界类型（0.12 的 `user-approval`、`permission-presets`、`sandbox-policy`、`sandbox`、
//! `shell`）。

use std::collections::BTreeMap;

use ftai_framework::Waterfall;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::service::ApiError;
use crate::{ApprovalOutcome, FailClosed};

/// 调用方或监听者没有插件名（经 agent 的作用域）时留痕用的名字：`plugin` 字段不能空着，空着就读成用户了。
pub const AGENT_SCOPE_CALLER: &str = "agent-scope";

/// 审批策略（0.12 的 `ApprovalPolicy`）：`ask` 交给作答的一方，`never` 不问任何人、直接拒绝。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ApprovalPolicy {
    Ask,
    Never,
}

/// `approval.config()`：部署默认的审批策略。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ApprovalConfig {
    pub policy: ApprovalPolicy,
}

/// `approval/request` 的载荷（0.12 的 `ApprovalRequestEvent`，agent 换成会话 id）。不带参数原文（同 0.12）：`callId` 指向已经记下的调用。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequestEvent {
    pub session_id: String,
    pub tool_name: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// 给界面的多语言说明（`{ en, zh, … }`），不落盘。
    #[ts(
        optional,
        type = "{ readonly en: string; readonly [locale: string]: string }"
    )]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_reason: Option<Value>,
}

/// `approval/request` 的结论：线上就是 [`ApprovalOutcome`] 的字符串，作答的插件只在宿主里（由桥接按注册时的调用方记下，插件不能
/// 自报）。`plugin` 为 None 的结论来自界面卡片。
#[derive(Debug, Clone, PartialEq, Eq, TS)]
#[ts(as = "ApprovalOutcome")]
pub struct ApprovalAnswer {
    pub outcome: ApprovalOutcome,
    pub plugin: Option<String>,
}

impl From<ApprovalOutcome> for ApprovalAnswer {
    fn from(outcome: ApprovalOutcome) -> ApprovalAnswer {
        ApprovalAnswer {
            outcome,
            plugin: None,
        }
    }
}

impl Serialize for ApprovalAnswer {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.outcome.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for ApprovalAnswer {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        ApprovalOutcome::deserialize(deserializer).map(Into::into)
    }
}

impl FailClosed for ApprovalAnswer {
    /// 带 `failClosed` 的监听者抛错、崩溃、超时、非法返回值都是 `unavailable`：不转放行，也不转下一个作答方。
    fn fail_closed(_reason: &str) -> Self {
        ApprovalOutcome::Unavailable.into()
    }

    /// 下游最里层是界面卡片，等用户的时间不算监听者用的。
    fn own_time_only() -> bool {
        true
    }

    fn answerer(&self) -> Option<&str> {
        self.plugin.as_deref()
    }

    fn approves(&self, answerer: &str) -> bool {
        self.outcome == ApprovalOutcome::AllowedOnce && self.plugin.as_deref() == Some(answerer)
    }

    /// 下游（卡片或别的插件）拒绝或取消之后改成允许，就是放宽（偏离 0.12：0.12 的卡片是普通监听者，外层能改判）。
    /// 下游的 `unavailable` 是没有应答方、不是谁的决定，之后照样可以作答：桌面端不在时由手机作答的插件靠这个。
    fn loosens(&self, downstream: &Value) -> bool {
        self.outcome == ApprovalOutcome::AllowedOnce
            && ApprovalOutcome::deserialize(downstream).is_ok_and(|downstream| {
                matches!(
                    downstream,
                    ApprovalOutcome::Rejected | ApprovalOutcome::Cancelled
                )
            })
    }

    /// 原样交回 `next` 的结论算下游作答（中间的监听者只是路过）；改了结论或没有调用 `next` 算这个监听者作答。
    fn attributed(self, listener: &str, downstream: Option<(&Value, Option<&str>)>) -> Self {
        let passed_on = downstream.filter(|(value, _)| {
            serde_json::to_value(self.outcome).is_ok_and(|outcome| &outcome == *value)
        });
        let plugin = match passed_on {
            Some((_, answerer)) => answerer.map(str::to_owned),
            None => Some(listener.to_owned()),
        };
        ApprovalAnswer { plugin, ..self }
    }
}

/// 权限预设的展开（0.12 的 `PresetSpec` 里决定行为的两项）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PresetSpec {
    pub sandbox: SandboxMode,
    pub approval: ApprovalPolicy,
}

/// 目录里的一个预设（0.12 的 `PresetOption`）。宿主不写展示文案：`name` 就是预设名，界面按预设名翻译。`custom` 不是预设，没有后两项。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PresetOption {
    pub value: String,
    pub name: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<SandboxMode>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<ApprovalPolicy>,
}

/// `permissionPresets.catalog()`（0.12 的 `PermissionCatalog`）。预设表是写死的，`options` 与 `defaultOptions` 相同。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PermissionCatalog {
    pub options: Vec<PresetOption>,
    pub default_options: Vec<PresetOption>,
    pub default_preset: String,
}

/// 沙箱模式（0.12 的 `SandboxMode`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxMode {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

/// `sandboxPolicy.resolve` 的入参（0.12 的 `SandboxPolicyRequest`，`session` 换成会话 id）。不收调用方传的模式：多余的字段报 `invalid_params`。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxPolicyRequest {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// 进行中工具调用的 token：读这次调用定下的模式。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<String>,
}

/// 解析出的策略（0.12 的 `SandboxExecutionPolicy`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxExecutionPolicy {
    pub mode: SandboxMode,
    pub workspace_root: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// `sandbox.confine` 的策略（0.12 的 `SandboxPolicy`）：模式只能是受限的两种，完全访问报错。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxPolicy {
    #[ts(type = "'read-only' | 'workspace-write'")]
    pub mode: SandboxMode,
    pub workspace_root: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// 运行器自己失败时 stderr 行里的说法（0.12 的 `RunnerFailureRule`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunnerFailureRule {
    pub fatal_signatures: Vec<String>,
}

/// `sandbox.confine` 的结论（0.12 的 `ConfinedArgv`）。现有的两个运行器都是完整强制（同 0.12）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConfinedArgv {
    pub argv: Vec<String>,
    #[ts(type = "'full' | 'partial'")]
    pub enforcement: String,
    pub denial_signatures: Vec<String>,
    pub runner_failure_rules: Vec<RunnerFailureRule>,
}

/// 到时限时怎么办（0.12 的 `ShellExpiryPolicy`）：只有 `kill`，10 分钟上限不能关。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ShellExpiryPolicy {
    Kill,
}

/// `shell.resolve` 的入参（0.12 的 `ShellExecRequest` 去掉取消信号，信号留在插件进程里）。不收 `sandboxPolicy`、`dshEnv`、`stdoutMaxBytes`：多余的字段报 `invalid_params`，
/// 不静默丢掉（调用方以为只读、实际跟着会话走是放宽）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellCommandRequest {
    pub command: String,
    /// 相对路径接在工作目录后面；不给时用工作目录。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workdir: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_expiry: Option<ShellExpiryPolicy>,
    /// 写给命令的 stdin，写完关上；不给时 stdin 是空的。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stdin: Option<String>,
    /// 加给命令的环境变量，在清洗之后合并；`FTAI_*` 由宿主给，不能覆盖。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    /// 进行中工具调用的 token：按这次调用定下的模式围。不给时是插件自己的命令，按部署默认的模式（同 `sandboxPolicy.resolve()` 不给会话时），断网。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<String>,
}

/// `shell.resolve` 补齐默认值与上限之后的规格（0.12 的 `ShellExecSpec` 去掉取消信号）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellCommandSpec {
    pub command: String,
    pub workdir: String,
    pub timeout_ms: f64,
    pub on_expiry: ShellExpiryPolicy,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stdin: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<String>,
}

/// 一条流的结果（0.12 的 `CollectedOutput`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShellCollectedOutput {
    /// 截断时是尾部。
    pub text: String,
    pub truncated: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spill_path: Option<String>,
}

/// 一次受限执行的沙箱事实（0.12 的 `ShellSandboxInfo`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShellSandboxInfo {
    pub mode: SandboxMode,
    pub denied: bool,
    pub runner_failed: bool,
}

/// 一次增量读取（0.12 的 `ShellProcessRead`）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShellProcessRead {
    /// 上一次读取之后的输出，stderr 在 `[stderr]` 一节里。
    pub delta: String,
    pub lossy: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stdout_spill_path: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stderr_spill_path: Option<String>,
}

/// 进程的状态（0.12 的 `ShellProcessStatus`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ShellProcessStatus {
    Running,
    Completed,
    Killed,
}

/// 命令结束时宿主给的全部事实：进程的记录随之放掉，之后的读取由 SDK 用这份答复。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShellOutcome {
    pub status: ShellProcessStatus,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub timed_out: bool,
    pub timeout_ms: f64,
    pub stdout: ShellCollectedOutput,
    pub stderr: ShellCollectedOutput,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<ShellSandboxInfo>,
    /// 命令没有跑成（起不来、运行器自己失败）：错误码与说明，`result()` 以它拒绝。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<ShellFailure>,
    /// 上一次读取之后到结束的输出。
    pub rest: ShellProcessRead,
}

/// 命令没有跑成的原因。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellFailure {
    pub code: String,
    pub message: String,
}

/// `shell.execute` 的一条：先给 `started`，命令结束时给 `finished`。丢掉流就停下命令。
///
/// 不要给字段包 `Box`：ts-rs 对它的依赖顺序每次编译可能不同，生成的文件就不稳定了。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ShellFrame {
    Started { id: String },
    Finished { outcome: ShellOutcome },
}

/// `loader.list()` 的一行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LoaderEntry {
    pub name: String,
    pub enabled: bool,
    /// 必达通道（更新、公告），不能关。
    pub always_on: bool,
    /// 随应用分发的插件。
    pub first_party: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// `ctx.shell` 要跑的一条命令。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellCommandCheck {
    /// 跑命令的 shell（`bash` 或 `pwsh`）。
    pub shell: String,
    pub command: String,
}

/// `ctx.shell` 的命令跑之前（命令规则的 forbidden，插件进程的命令同样受用户的规则约束）：结论给出错误时不跑，这个错误交回调用方。
/// 默认结论是放行，没有命令规则插件时只有沙箱。只判禁止：要审批的规则已由工具入口审过，不带调用的是插件自己的命令，插件与用户同权。
///
/// 同 `sandbox/unconfined` 只在 Rust 核心插件之间，不在扩展点表里。
pub struct ShellCommandPoint;

impl Waterfall for ShellCommandPoint {
    const NAME: &'static str = "sandbox/shell-command";
    type Input = ShellCommandCheck;
    type Output = Option<ApiError>;
}

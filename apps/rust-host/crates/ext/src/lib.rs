//! 扩展点表。扩展点与宿主服务只定义一次（[`points!`] 与 `services!` 各一处），由它生成：
//!
//! - 插件框架的标记类型（核心插件 `ctx.on::<ToolsPreExecute, _, _>` 等直接用）；
//! - 宿主服务的 trait 与服务键、按名字的分派（[`dispatch`]，见 service.rs）；
//! - [`table`]、[`services`] 与 [`declarations`]：每个扩展点与服务的名字、交互方式与 TS 类型，TS SDK 的类型与运行时的路由
//!   由它们生成（tests/generated.rs 写出并核对一致）。
//!
//! 名字与载荷形状沿用 0.12（docs/architecture.md「与 0.12 写法的关系」）；跨进程做不到的地方载荷换成句柄（`AgentRef`、
//! `ToolExecution` 的 token），字段与会话格式 v4 一致。表里只收录现有插件用到的部分。

pub mod availability;
pub mod browser_page;
mod capabilities;
mod commands;
mod credentials;
mod files;
mod jobs;
mod llm;
mod message_feeds;
pub mod npm;
mod permissions;
mod platform;
pub mod presence;
mod presets;
mod prompt;
mod questions;
mod service;
mod sessions;
mod skills;
pub mod sso;
mod subagents;
pub mod switch;
mod tools;
mod web;

use service::services;

use std::any::TypeId;
use std::collections::{BTreeMap, HashSet};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::{TS, TypeVisitor};

pub use capabilities::*;
pub use commands::*;
pub use credentials::*;
pub use files::*;
pub use ftai_framework::{Event, Waterfall};
pub use jobs::*;
pub use llm::*;
pub use message_feeds::*;
pub use permissions::*;
pub use platform::*;
pub use presets::{AgentPresetDefinition, AgentPresetRoster, AgentPresetRow, BUILTIN_PRESET};
pub use prompt::{
    AssembleDecision, AssembledContext, AssembledSection, PromptAssembly, PromptContextSpec,
    PromptScope, PromptSectionSpec, SystemPromptAssemble, ToolProviderResult,
};
pub use questions::*;
pub use service::{
    ApiError, Callback, Caller, Dispatched, Invocation, MethodKind, MethodMeta, Registration,
    ServiceMeta, StreamCallback,
};
pub use sessions::{
    MessageProjectionCall, PreparedSession, SessionLifecycle, StoredRead, StoredSession,
};
pub use skills::*;
pub use subagents::*;
pub use tools::{
    EXECUTE_HOOK_FAILED, EXECUTE_HOOK_FAILED_CODE, HOOK_FAILURE_NAME, PostExecuteDecision,
    ToolExecuteInput, ToolExecuted, ToolExecutionMode, ToolFailure, ToolModeQuery, ToolReply,
    ToolRequest, ToolResultData, ToolSettled,
};
pub use web::*;

/// agent 的句柄：跨进程只传 id 与不变的快照，TS 侧按 id 驻留成同一个对象。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentRef {
    /// agent 的 id，也是它的会话 id。
    pub id: String,
    /// 会话的工作目录。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

/// 一次工具调用的句柄（0.12 的 `ToolExecution`）。`token` 在一次调用里不变，TS 侧按它驻留成同一个对象。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolExecution {
    pub token: String,
    pub call_id: String,
    /// 所在调用树的根调用：嵌套调用（工具体里经 `tools.execute` 发起并带上的）才有，根调用没有，等于 `callId`。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_call_id: Option<String>,
    pub name: String,
    /// 模型给的参数原文（JSON 字符串）。
    pub arguments: String,
    pub agent: AgentRef,
    /// 发起这次调用的那一步实际用的模型（代替 0.12 插件读的 `agent.session.requestHeader().config`）；子 agent 里是子
    /// agent 自己的。不是模型发起的调用没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelRef>,
}

/// 一个模型：路由名与模型 id。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ModelRef {
    pub provider: String,
    pub model: String,
}

/// 工具失败的错误名与错误码（0.12 的 `ToolErrorInfo`），记在 tool/result 的 `error` 上，不进模型看到的内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ToolErrorInfo {
    pub name: String,
    pub code: String,
}

impl ToolErrorInfo {
    pub fn new(name: &str, code: &str) -> ToolErrorInfo {
        ToolErrorInfo {
            name: name.to_owned(),
            code: code.to_owned(),
        }
    }
}

/// 工具调用执行前的结论（0.12 的 `PreToolDecision`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum PreToolDecision {
    Allow,
    /// 拒绝：模型看到 `Error: <reason>`；`info` 给出时记作这次失败的错误名与错误码，不给时不带（同 0.12 的 `tools`）。
    Deny {
        reason: String,
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        info: Option<ToolErrorInfo>,
    },
    Cancel,
    Ask {
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        /// 给界面的多语言说明（`{ en, zh, … }`，`en` 必有），不落盘。形状不对时当作没给。
        #[ts(
            optional,
            type = "{ readonly en: string; readonly [locale: string]: string }"
        )]
        #[serde(
            default,
            rename = "displayReason",
            skip_serializing_if = "Option::is_none"
        )]
        display_reason: Option<Value>,
        /// 插件可以代答：只有工具本身要求审批时宿主给的默认询问是。命令规则、危险命令等 Rust 规则给的询问不是，插件的
        /// `allow` 盖不过。不过线：插件看不到、也给不了。
        #[ts(skip)]
        #[serde(skip)]
        answerable: bool,
        /// 哪个插件的 `allow` 代答了这次询问（[`FailClosed::tightened_by`] 填）：不弹卡，记为插件代答，仍受审批策略 never 与
        /// 「替我审批」约束。不过线，插件给不了。
        #[ts(skip)]
        #[serde(skip)]
        approved_by: Option<String>,
        /// 想代答、但没有「代答审批」授权的插件（[`FailClosed::suggested_by`] 填）：照常弹卡，卡上写明它建议批准，用户可以在卡上
        /// 给它授权（docs/plugins/capabilities.md）。不过线，插件给不了。
        #[ts(skip)]
        #[serde(skip)]
        suggested_by: Option<String>,
    },
}

/// 审批的结论（0.12 的 `ApprovalOutcome`）：只有 `allowed-once` 算批准，没有「本会话一直允许」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ApprovalOutcome {
    AllowedOnce,
    Rejected,
    Cancelled,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum AgentSource {
    Startup,
    Resume,
}

/// `agent/created` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentCreated {
    pub agent: AgentRef,
    pub source: AgentSource,
}

/// 流式输出的一帧（0.12 的 `AssistantStreamFrame`）：一次模型调用按 start、若干 chunk、end 的顺序发出。chunk 帧比 0.12 多带
/// `turn`、`step`，SDK 2.0 的插件按它们读。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum StreamFrame {
    Start {
        attempt_id: String,
        /// 模型调用的序号：这个宿主进程里单调递增，同一个 agent 后面的调用更大，不连续。
        #[ts(type = "number")]
        revision: u64,
        #[ts(type = "number")]
        turn: u64,
        #[ts(type = "number")]
        step: u64,
    },
    Chunk {
        attempt_id: String,
        #[ts(type = "number")]
        revision: u64,
        /// 这次调用里的第几个 chunk，从 0 数。
        #[ts(type = "number")]
        index: u64,
        /// Unix 毫秒。
        #[ts(type = "number")]
        time: u64,
        #[ts(type = "number")]
        turn: u64,
        #[ts(type = "number")]
        step: u64,
        /// v4 的 `StreamChunk`（`text-delta`、`reasoning-delta`、`block-start` 等）。
        #[ts(type = "Record<string, unknown>")]
        chunk: Value,
    },
    End {
        attempt_id: String,
        #[ts(type = "number")]
        revision: u64,
        /// 这次调用发出的 chunk 帧数。
        #[ts(type = "number")]
        index: u64,
        outcome: StreamOutcome,
    },
}

/// 一次模型调用怎么结束：落盘了哪个事件（在这一帧之前已落盘），或没有落盘就放弃了。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum StreamOutcome {
    Committed {
        /// `assistant/message` 或 `assistant/attempt`。
        event_type: String,
        #[ts(type = "number")]
        seq: u64,
    },
    Abandoned,
}

/// `agent/assistant-stream` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AssistantStream {
    pub agent: AgentRef,
    pub frame: StreamFrame,
}

/// `session/event` 的载荷：一条刚落盘的会话事件（v4 的行，`sourceEventSeqs` 已展开）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionEventNotice {
    pub session_id: String,
    #[ts(type = "Record<string, unknown>")]
    pub event: Value,
}

/// agent 的状态（0.12 的 `AgentStatus`）：有驱动在跑时是 `running`；手动压缩与插件的维护任务不算。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum AgentStatus {
    Idle,
    Running,
}

/// `agent/status` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentStatusChange {
    pub agent: AgentRef,
    pub status: AgentStatus,
}

/// `agent/disposed` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentDisposed {
    pub agent: AgentRef,
}

/// 一步或一轮的失败（`agent/error` 的 `error`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentErrorInfo {
    pub message: String,
    pub code: String,
}

/// `agent/error` 的载荷。没走到第一步就失败时 `step` 是 0。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentFailure {
    pub agent: AgentRef,
    #[ts(type = "number")]
    pub turn: u64,
    #[ts(type = "number")]
    pub step: u64,
    pub error: AgentErrorInfo,
}

/// 用户消息（会话格式 v4 的写法，字段顺序即写进日志的键序）。插件给的消息按它核对形状，其余宿主原样写进收件箱。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct UserMessage {
    pub content: Vec<UserContent>,
    /// 消息来源，`kind` 必须是字符串（`user`、`schedule` 等，插件可以用自己的）。
    #[ts(type = "{ kind: string } & Record<string, unknown>")]
    pub source: Value,
    pub role: UserRole,
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum UserRole {
    User,
}

impl UserMessage {
    /// 类型表达不了的要求：来源的 `kind` 是字符串。
    pub fn check_source(&self) -> Result<(), String> {
        if self.source["kind"].is_string() {
            Ok(())
        } else {
            Err("message source must have a string kind".to_owned())
        }
    }

    /// 按形状核对一条 JSON 消息：块的类型、`role`、`id` 由类型保证，再看来源。
    pub fn parse(value: Value) -> Result<UserMessage, String> {
        let message: UserMessage =
            serde_json::from_value(value).map_err(|error| error.to_string())?;
        message.check_source()?;
        Ok(message)
    }
}

/// 收件箱的一张清单（0.12 的 `InboxTarget`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum InboxTarget {
    NextTurn,
    NextStep,
}

/// 收件箱此刻的两张清单。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InboxState {
    #[ts(as = "Vec<UserMessage>")]
    pub next_turn: Vec<Value>,
    #[ts(as = "Vec<UserMessage>")]
    pub next_step: Vec<Value>,
}

/// `agent/inbox/inserted`、`agent/inbox/discarded` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentInboxChange {
    pub agent: AgentRef,
    #[ts(as = "UserMessage")]
    pub message: Value,
}

/// `agent/inbox/claimed` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentInboxClaimed {
    pub agent: AgentRef,
    #[ts(as = "UserMessage")]
    pub message: Value,
    #[ts(type = "number")]
    pub turn: u64,
}

/// 取消这一轮的原因，记进 `turn/end`（0.12 的 `AgentCancelCause` 里核对过会话写法的三种）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum AgentCancelCause {
    User,
    Parent,
    Hook { reason: String },
}

/// `agent.cancel` 的选项（0.12 的 `CancelOptions`）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CancelOptions {
    /// 留着待处理的输入；不给时一并丢掉。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_inbox: Option<bool>,
}

/// agent 的请求配置（0.12 的 `AgentOptions`）。`maxTokens` 只在这个宿主进程里生效，其余随会话的 `model/selection` 落盘。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentOptions {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
}

/// `agents.create` 的参数。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreateAgent {
    /// 不给时宿主生成。已有的会话 id 报 `agent/session-exists`。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// 持有它的 agent；不给时是顶层 agent。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_agent: Option<String>,
    /// 绝对路径；不给时用宿主的默认目录。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// 建在哪个工作区（界面的项目）里，同 `session.create` 的 `projectId`：目录取工作区的路径，建好即挂到它下面，会话出现在
    /// 侧栏的这个项目里。不能与 `cwd` 同给，同给报 `invalid_params`；工作区不在报 `workspace/not-found`，不建会话。挂接失败
    /// 时会话照常建好返回（留在项目之外），只记日志。要在别的目录里干活（如 worktree），建好后经 `workingDirectory.set`
    /// 换目录：项目归属认的是会话建立时的目录，换目录不影响。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_options: Option<AgentOptions>,
    /// 模型在这个会话（及它的子 agent 的会话）里跑的命令额外加的环境变量，插件放手（`dispose`）或插件进程退出时撤掉。只在
    /// 内存里，不记进会话日志，宿主重启后要重新给。宿主自己设的 `FTAI_*` 以宿主的为准；不按名字过滤（宿主自己的环境里名字带
    /// KEY、TOKEN 等的变量不交给命令，插件给的照给）。名字不能为空、不能含 `=`，名字与值都不能含 NUL，否则报 `invalid_params`。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<AgentCommandEnv>,
    /// 列不列在用户的会话列表里（桌面端的侧栏、搜索与项目，手机上的列表），不给时列出。外部应用（`ftai app`）与一方插件能给
    /// false，第三方插件给 false 报 `invalid_params`。宿主把它连同应用或插件名记进会话，从这个会话分叉出的会话沿用；外部应用的
    /// 在桌面端打开时只读，一方插件的照常能对话（入口由插件自己的页面给）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listed: Option<bool>,
    /// 新会话的 Agent 预设（0.12 的 `meta.agentPreset`），记进会话头；不给时用用户选的默认预设。没有这个预设时报
    /// `agent-preset/not-found`。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_preset: Option<String>,
    /// 新会话的标题，当作用户起的记下：之后不再自动生成，用户照样能改。外部应用（`ftai app`）与一方插件能给，第三方插件给时报
    /// `invalid_params`；规整后没有可见字符时报 `session/title-invalid`。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// 插件给 agent 的命令加的环境变量（`CreateAgent::env`）。
pub type AgentCommandEnv = BTreeMap<String, String>;

/// `agents.resume` 的参数。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ResumeAgent {
    /// 不存在的会话 id 报 `agent/session-not-found`。
    pub resume_session_id: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_agent: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_options: Option<AgentOptions>,
    /// 同 `CreateAgent` 的 `env`：给了就换掉之前给的，不给时沿用之前给的、还没撤掉的。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<AgentCommandEnv>,
}

/// `turn.maintain` 逐条给出的状态：占到了会话，或这次占用被 `agent.cancel` 取消。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum MaintenanceSignal {
    Started,
    Cancelled,
}

/// 新对话的默认模型（`agentDefaultModel`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DefaultModelSelection {
    pub provider: String,
    pub model: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// 模型调用的配置（0.12 的 `LlmCallConfig`）。作为 `agent/request` 的结论时 `temperature`、`stop` 不起作用：Agent 的请求由会话日志
/// 决定，这两项写不进核对过的 `request/header`。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmCallConfig {
    pub provider: String,
    pub model: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<Vec<String>>,
}

/// `agent/request` 的载荷：这一步的模型调用发出之前。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentRequest {
    pub agent: AgentRef,
    #[ts(type = "number")]
    pub turn: u64,
    #[ts(type = "number")]
    pub step: u64,
}

/// `agent/request` 的结论：用这份配置，或插件超时、崩溃时这次请求失败（只在宿主内部出现）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum AgentRequestDecision {
    Use(LlmCallConfig),
    #[serde(skip)]
    #[ts(skip)]
    Failed(String),
}

impl FailClosed for AgentRequestDecision {
    fn fail_closed(reason: &str) -> Self {
        AgentRequestDecision::Failed(reason.to_owned())
    }
}

/// 服务端给出的诊断标识，不包含原始响应体。code 不替代宿主的重试分类。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderErrorDetails {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub param: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

/// 模型请求的失败（0.12 的 `LlmFailure` 里 FtAi 记得的部分）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RequestFailure {
    pub message: String,
    pub code: String,
    /// 服务端的 HTTP 状态码。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_error: Option<ProviderErrorDetails>,
    #[ts(optional, type = "number")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_retry_after_ms: Option<u64>,
}

/// `agent/request-error` 的载荷：一次模型请求失败，内置的重试判断之前。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentRequestError {
    pub agent: AgentRef,
    #[ts(type = "number")]
    pub turn: u64,
    #[ts(type = "number")]
    pub step: u64,
    pub provider: String,
    pub failure: RequestFailure,
}

/// `agent/request-error` 的结论（0.12 的 `RequestErrorAction`）：监听者接手这次失败、再请求一次；不要时返回 undefined。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RequestErrorAction {
    Retry,
}

impl FailClosed for Option<RequestErrorAction> {
    fn fail_closed(_reason: &str) -> Self {
        None
    }
}

/// 模型可调用的工具的声明（schema 部分；执行由注册方负责）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ToolSchema {
    pub name: String,
    pub description: String,
    #[ts(type = "Record<string, unknown>")]
    pub parameters: Value,
}

/// 工具执行的结果：给模型看的内容块，以及是否失败。图片块的引用必须是附件存储里存着的（宿主收到时核对）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolOutcome {
    pub content: Vec<ToolContent>,
    pub is_error: bool,
}

/// 工具结果的一块（0.12 的 `llm` 的 ContentBlock 里工具结果用到的两种），原样写进 tool/result 的 `content`：文本，或已经
/// 存进附件存储的图片。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ToolContent {
    Text { text: String },
    Image { attachment: ImageRef },
}

impl ToolContent {
    pub fn text(text: impl Into<String>) -> ToolContent {
        ToolContent::Text { text: text.into() }
    }
}

/// 版本一接受的图片格式（0.12 的 `ImageMediaType`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ImageMediaType {
    #[serde(rename = "image/png")]
    Png,
    #[serde(rename = "image/jpeg")]
    Jpeg,
    #[serde(rename = "image/webp")]
    Webp,
    #[serde(rename = "image/gif")]
    Gif,
}

impl ImageMediaType {
    pub fn as_str(self) -> &'static str {
        match self {
            ImageMediaType::Png => "image/png",
            ImageMediaType::Jpeg => "image/jpeg",
            ImageMediaType::Webp => "image/webp",
            ImageMediaType::Gif => "image/gif",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Dimensions {
    pub width: u32,
    pub height: u32,
}

/// 附件存储里的一张图片（0.12 的 `ImageAttachmentRef`），已经规范化；字段顺序即 0.12 写进日志的键序。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    pub attachment_id: String,
    pub media_type: ImageMediaType,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// 规范化缩小过时，应用 EXIF 方向之后、缩小之前的尺寸。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_dimensions: Option<Dimensions>,
}

/// 附件存储里原样存下的一个文件（0.12 的 `FileAttachmentRef`），字段顺序即 0.12 写进日志的键序。`name` 是清洗过的
/// 文件名，也是存储对象的叶子名。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileRef {
    pub attachment_id: String,
    pub name: String,
    pub bytes: u64,
}

/// 本机文件的原路径引用：直接指向用户磁盘上的文件，不拷贝进附件存储，所以没有 `attachmentId`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LocalFileRef {
    pub path: String,
    pub name: String,
    pub bytes: u64,
}

/// 用户消息里的一个文件，按有没有 `attachmentId` 区分：附件存储里的副本，或本机文件的原路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum UserFile {
    Stored(FileRef),
    Local(LocalFileRef),
}

/// `attachments.saveImages` 的一张：字节按 base64，`mediaType` 是调用方声明的格式（不认识的由附件存储按
/// `UNSUPPORTED_IMAGE_TYPE` 拒绝）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImageUpload {
    pub data: String,
    pub media_type: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// 系统提示里的一段（静态文本；按 agent 注册即按会话区分）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PromptSection {
    pub name: String,
    pub order: i32,
    pub text: String,
}

/// 按 agent 收起工具（0.12 的 `agent.ctx.tools.restrict`）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
pub struct ToolFilter {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow: Option<Vec<String>>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deny: Option<Vec<String>>,
}

impl ToolFilter {
    /// 这个工具在过滤后还可见。
    pub fn admits(&self, name: &str) -> bool {
        self.allow
            .as_ref()
            .is_none_or(|allow| allow.iter().any(|item| item == name))
            && !self
                .deny
                .as_ref()
                .is_some_and(|deny| deny.iter().any(|item| item == name))
    }
}

/// 模型的请求协议，取值是 pi-ai 的 api 名（会话的重放状态里记的也是它）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ModelApi {
    #[serde(rename = "openai-completions")]
    OpenaiCompletions,
    #[serde(rename = "openai-responses")]
    OpenaiResponses,
    /// Anthropic Messages（`POST {baseUrl}/v1/messages`）。
    #[serde(rename = "anthropic-messages")]
    AnthropicMessages,
    /// Google Gemini API（`POST {baseUrl}/models/{model}:streamGenerateContent?alt=sse`）。
    #[serde(rename = "google-generative-ai")]
    GoogleGenerativeAi,
}

impl ModelApi {
    pub fn as_str(self) -> &'static str {
        match self {
            ModelApi::OpenaiCompletions => "openai-completions",
            ModelApi::OpenaiResponses => "openai-responses",
            ModelApi::AnthropicMessages => "anthropic-messages",
            ModelApi::GoogleGenerativeAi => "google-generative-ai",
        }
    }
}

/// Chat Completions 请求的长度字段。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MaxTokensField {
    MaxTokens,
    MaxCompletionTokens,
}

/// Chat Completions 请求的兼容设置（pi-ai 的 `OpenAICompletionsCompat` 里我们支持的部分）。网关后面挂着多家上游时，
/// 注册方按网关接受的格式显式给出。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompletionsCompat {
    /// 推理模型的系统提示用 developer 角色；不支持时用 system。
    pub supports_developer_role: bool,
    /// 请求体带 `store: false`。
    pub supports_store: bool,
    pub max_tokens_field: MaxTokensField,
    /// 推理强度放在请求体顶层的 `reasoning_effort`。
    pub supports_reasoning_effort: bool,
}

/// Responses 的应用级指令放在顶层，或合并为 input 开头的一条消息。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ResponsesInstructions {
    Instructions,
    Developer,
    System,
}

/// 三种声明都使用本地 function，不启用服务端托管工具。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ResponsesTools {
    Function,
    Namespace,
    AdditionalTools,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ResponsesCompat {
    pub instructions: ResponsesInstructions,
    pub tools: ResponsesTools,
    pub supports_max_output_tokens: bool,
    pub supports_temperature: bool,
}

/// 两种协议的必填字段不重叠。保留原先 compat 的 JSON 形状，已有插件无需添加类型标签。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum ModelCompat {
    Completions(CompletionsCompat),
    Responses(ResponsesCompat),
}

/// 回复长度（OpenAI 的 `verbosity`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum Verbosity {
    Low,
    Medium,
    High,
}

/// 一条路由上的一个模型。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelSpec {
    /// 服务端的模型 id，原样放进请求体，也是会话记录的 model。
    pub id: String,
    /// 模型选择器里的名字。
    pub name: String,
    pub api: ModelApi,
    pub context_window: u32,
    /// 模型的默认输出预算。调用方可以单独指定本次预算，服务端是否接受上限由协议能力决定。
    pub max_output_tokens: u32,
    /// 可选的推理强度（界面的档位 id，原样发给服务端）；空表示不推理，请求不带推理参数。
    pub reasoning_efforts: Vec<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
    /// 接受图片输入。
    #[serde(default)]
    pub images: bool,
    /// 不进模型目录，只供插件按 id 请求（如文档识别用的模型）。
    #[serde(default)]
    pub hidden: bool,
    /// 压缩为输出预留 `max_output_tokens`：只有显式配置了输出上限的模型才预留（0.12 的模型信息此时才带 defaultMaxTokens），
    /// 其余按不预留算触发压缩的阈值。
    #[serde(default)]
    pub reserve_output: bool,
    /// 回复长度，只随两种 OpenAI 协议的请求发送。不写就不发，由服务端按自己的默认处理：不认识这个参数的服务会拒绝请求，
    /// 所以由知道对方支持的注册方声明。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verbosity: Option<Verbosity>,
    /// 只读取当前协议对应的设置；未声明时保留该协议原有的请求格式。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compat: Option<ModelCompat>,
}

/// `llm.resolveModelInfo` 的结论（0.12 的 `LlmResolvedModelInfo` 里我们给出的几项）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmModelInfo {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub input_modalities: Vec<InputModality>,
    pub context: LlmModelContext,
    /// 只在路由给模型显式配了输出上限时有（同 pi-ai 的 configuredMaxTokens）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_max_tokens: Option<u32>,
    /// 路由声明的一句话说明。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// 模型可选的推理档位；不推理的模型没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<LlmModelReasoningInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum InputModality {
    Text,
    Image,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmModelContext {
    pub context_window: u32,
}

/// 插件直接调用模型的请求（0.12 的 `GenerateOptions`）。没有 `toolHistory`：路由都按完整声明发工具，同 0.12 省略它的情形。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GenerateRequest {
    pub provider: String,
    pub model: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    pub messages: Vec<RequestMessage>,
    /// 输出上限；不给时用模型的，按上下文估算往下裁。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    /// 推理档位；不给时用模型的默认档位，不推理的模型不带。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// 会话 id：协议支持时作提示缓存的键。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// 给模型的工具声明。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ToolSchema>>,
    /// 原样发给服务端，上游不接受时由上游报错。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    /// 停止词，不包括在输出里。Chat Completions 发给服务端；Responses 没有这个字段，宿主在流里截断并断开上游。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<Vec<String>>,
    /// 现有路由不据此改请求；交给 `llm/stream` 的监听者与自带流式实现的适配器。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<LlmPurpose>,
}

/// 请求里的一条消息（会话格式 v4 的写法，多给的字段不看）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "role",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum RequestMessage {
    System {
        content: Vec<SystemContent>,
    },
    User {
        content: Vec<UserContent>,
    },
    Assistant {
        content: Vec<AssistantContent>,
        /// 回复的来源（`kind`、`provider`、`model`）与重放状态（`replayState`，`finish` 块给的），原样带回才能原样写回推理与签名。
        #[ts(
            optional,
            type = "{ kind: 'model'; provider: string; model: string; replayState?: unknown }"
        )]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<Value>,
    },
    Tool {
        tool_call_id: String,
        content: Vec<ToolContent>,
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        is_error: Option<bool>,
    },
}

/// 中段 system 消息的一块。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SystemContent {
    Text { text: String },
}

/// 用户消息的一块：图片发请求版本，文件变成带路径的文本（同 Agent 的请求）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum UserContent {
    Text { text: String },
    Image { attachment: ImageRef },
    File { attachment: UserFile },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum AssistantContent {
    Text {
        text: String,
    },
    Reasoning {
        text: String,
    },
    #[serde(rename = "tool-call")]
    ToolCall {
        id: String,
        name: String,
        arguments: String,
    },
}

/// 模型路由（0.12 的 `ctx.llm.registerAdapter`）：一个 provider 名与它的模型清单。provider 名写进会话的模型选择与回复来源，
/// 同名的路由只认先注册的那条。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelRoute {
    pub provider: String,
    pub display_name: String,
    pub models: Vec<ModelSpec>,
}

/// 一次请求用的地址与凭据：每次请求向注册方现取，换账号、重新登录或轮换 key 之后下一次请求即生效。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RouteCredentials {
    /// 协议的根地址，请求发往 `{baseUrl}/chat/completions`、`{baseUrl}/responses`、`{baseUrl}/v1/messages` 或 `{baseUrl}/models/{model}:streamGenerateContent?alt=sse`。
    pub base_url: String,
    /// OpenAI 的两种协议作为 `Authorization: Bearer` 发出，Anthropic Messages 作为 `x-api-key`，Google Gemini API 作为 `x-goog-api-key`；不给就不发。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// 其余请求头。
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
}

/// 插件注册的工具（`tools.register`）。执行时宿主经回调请求插件：载荷是 [`ToolCall`]，结论是 [`ToolOutcome`]。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolRegistration {
    /// 只对这个 agent 生效（0.12 的 `agent.ctx.tools.register`）；不给时为全局。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub schema: ToolSchema,
    /// 默认要用户审批（`tools/pre-execute` 的默认结论为 ask）。
    #[serde(default)]
    pub needs_approval: bool,
    /// 可以为这次调用申请更宽的沙箱模式，同核心的文件工具：宿主给参数表加上 `sandbox_permissions` 与 `justification`，
    /// 执行之前经审批定下这一次的模式，`fs.writeBytes` 带着这次调用写入时按它围住。参数表里不能自带这两个参数。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_escalation: Option<bool>,
    /// 并发安全（0.12 的 `isConcurrencySafe`）：同一条回复里相邻的并发安全调用一起跑。只读、互相不影响的工具才给；
    /// 不给时独占。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub concurrency_safe: Option<bool>,
    /// 插件的 `isConcurrencySafe` 是函数：每次按参数问（`classify`），超时、崩溃或不是 true 都按独占。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classify: Option<bool>,
    /// 单个工具的超时（毫秒，0.12 的 `timeoutMs`）：到时丢掉执行，记作 `TOOL_TIMEOUT`，工具体的 `exec.signal` 随之触发。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    /// 工具定义上有 `finalizeContent`：结果定下之前问一次（`finalize`）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finalize_content: Option<bool>,
    /// 工具定义上有 `presentCall`（`present-call`）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub present_call: Option<bool>,
    /// 工具定义上有 `presentResult`（`present-result`）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub present_result: Option<bool>,
    /// 按需加载：不进每一步的工具表，只在系统提示词的索引表里出现，模型经 `tool_search` 加载之后才拿到完整定义。不给时全局
    /// 工具按需加载、只对某个 agent 生效的工具常驻；`false` 让全局工具常驻，只给模型需要主动想到、多数会话都用得上的工具。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defer_loading: Option<bool>,
}

/// 插件按需加载的工具在索引表里的说明（`tools.describe`），都是给模型看的英文。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolGroupSpec {
    /// 什么时候用这些工具：一行，进索引表，始终可见。
    pub purpose: String,
    /// 这些工具的用法：有工具加载之后才接在索引表后面。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
}

/// 插件后端 remote 命名空间里的一个方法（`TypertRemoteService` 上标了 `@Remote` 的方法）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RemoteMethod {
    /// 界面调用的方法名。
    pub name: String,
    /// 流式方法（`@Remote({ mode: 'stream' })`）：逐条给出结果。
    pub stream: bool,
    /// 按位置的参数（不含宿主代传的最后一个 `signal`），由 `ftai-plugin-remote` 从参数类型生成。宿主调用前按它核对界面给的
    /// 参数（同 0.12 网关的 `gateway/input-invalid`）；没有时不核对（插件的 remote 产物不是这样生成的）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Vec<RemoteParam>>,
}

/// remote 方法的一个参数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RemoteParam {
    /// 参数名，只用于报错。
    pub name: String,
    /// 可选参数：界面不给或给 null 都算没给。
    pub optional: bool,
    /// 参数类型的 JSON Schema（type、oneOf、properties、required、items、enum、const 的子集，同工具参数的校验）。
    pub schema: Value,
}

/// 界面对插件 remote 的一次调用（`pluginRemote.mount` 的回调载荷）。插件的答复与流式的每一条都是
/// `{ ok: true, value }` 或 `{ ok: false, error: { code, message, details } }`，宿主原样转给界面。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RemoteInvocation {
    pub method: String,
    /// 按位置的参数（JSON）。
    pub args: Vec<Value>,
}

/// 一方插件以登录身份向 FTAI 服务端发的请求（内部服务 `ftaiAccount.request`）。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FtaiRequest {
    /// HTTP 方法，缺省为 GET。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// 按 JSON 发送的请求体；与 `form` 二选一。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
    /// 按 `multipart/form-data` 发送的请求体，字段按顺序；与 `body` 二选一。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<Vec<FtaiFormPart>>,
    /// 超时（毫秒），缺省 15 秒。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    /// 不带登录头（公开接口；未登录时本来就不带）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anonymous: Option<bool>,
}

/// multipart 请求体的一个字段：文本，或文件（字节按 base64 传）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum FtaiFormPart {
    Text {
        name: String,
        value: String,
    },
    File {
        name: String,
        file_name: String,
        /// 如 `image/png`。
        content_type: String,
        data_base64: String,
    },
}

/// 本机聊天归档里的一条消息（内部服务 `ftaiMessageArchive.messagesSince`），给一方插件当作事件读。ID 都是字符串，避免 JS
/// 整数精度丢失。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedMessage {
    pub id: String,
    pub conversation_id: String,
    pub conversation: String,
    /// `direct` 或 `group`。
    #[ts(type = "'direct' | 'group'")]
    pub conversation_type: String,
    pub sender_id: String,
    pub sender: String,
    /// 发送时间，Unix 秒。
    #[ts(type = "number")]
    pub sent_at: i64,
    pub text: String,
    pub text_truncated: bool,
    pub recalled: bool,
    /// 与我相关：单聊里别人发的，或群里提到我、提到所有人的。
    pub addressed: bool,
    /// 我自己发的。
    pub own: bool,
}

/// `ftaiMessageArchive.messagesSince` 的结果：按发送时间从早到晚。`truncated` 为真时还有更晚的，调用方从最后一条的时间接着读。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ArchivedMessages {
    pub messages: Vec<ArchivedMessage>,
    pub truncated: bool,
}

/// 本机聊天归档里的一个群（内部服务 `ftaiMessageArchive.conversations`），给一方插件列候选。没起名的群 `name` 是空串。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ArchivedConversation {
    pub id: String,
    pub name: String,
}

/// 建好的托管 worktree（内部服务 `ftaiWorktrees.create`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FtaiWorktree {
    /// worktree 的目录。
    pub path: String,
    pub branch: String,
    /// 新分支的起点（如 `origin/main`）。
    pub base_branch: String,
    /// 仓库根；删除时按它定位。
    pub project_path: String,
    pub head_commit: String,
}

/// 本机隧道代理的一张票（内部服务 `ftaiNetwork.tunnel`）：向 `127.0.0.1:<port>` 发 `CONNECT <target>`，带
/// `Proxy-Authorization: Bearer <token>`，等到 200 后在这条连接上自己做 TLS 握手。票只能用一次，领后半分钟内有效。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FtaiTunnel {
    pub port: u16,
    /// `host:port`，IPv6 带方括号。
    pub target: String,
    pub token: String,
}

/// FTAI 服务端的答复：状态码、响应头与响应体原文，由调用方按各自的接口解析。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FtaiResponse {
    pub status: u16,
    pub body: String,
    /// 响应头，名字小写、按收到的顺序（同名的可以有几条），值不是可见 ASCII 的略去；TS 一侧可直接交给 `new Headers()`。
    pub headers: Vec<(String, String)>,
}

/// 当前用户的 FTShare 短期访问令牌（`ftshare.accessToken`）：以 `Authorization: Bearer <token>` 请求 FTShare 网关，网关按令牌
/// 对应用户（与主体）的套餐放行。令牌只能用于 FTShare，到期作废；插件每次使用前取一次，不要自己保存。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FtshareAccessToken {
    pub token: String,
    /// 到期时刻，Unix 毫秒。
    #[ts(type = "number")]
    pub expires_at: u64,
}

/// 扩展点的交互方式，对应 architecture.md 里事件的几类；声明式注册、会话状态与工具执行是服务方法（`services!`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    /// 拦截与改判：带 `next` 的瀑布。跨进程时监听者失败（抛错、超时、插件进程不在、答复形状不对）当它没表态：用它已经从
    /// `next` 拿到的结论，没调用过 `next` 时照常跑下游；调用了还没拿到时这一次按这个点的拒绝结论。注册时带 `failClosed` 的
    /// 监听者失败一律按拒绝结论，插件进程重启期间它的拦截点照样算数。
    Waterfall,
    /// 等待生命周期：宿主按顺序等监听者返回再继续；监听者可以失败（TS 里抛错），第一个失败的错误交回发起的一方，后面的
    /// 不再调用。
    Wait,
    /// 观察：单向通知，不等答复。
    Observe,
    /// 流式瀑布：监听者包住下游的流，逐块改写。跨进程时按批拉取，超时或崩溃时这次调用以 `error` 的 finish 结束。
    Stream,
}

/// 表里的一行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PointMeta {
    pub name: &'static str,
    pub kind: Kind,
    pub doc: &'static str,
    /// 载荷与结论的 TS 类型名。
    pub input: String,
    pub output: String,
    /// 只给一方插件（内部 SDK）。
    pub internal: bool,
    /// SDK 以 0.12 的写法另包一层（监听者拿到句柄而不是载荷原样，如 `agent` 是 `AgentHandle`）：生成的监听签名只给运行时用。
    pub wrapped: bool,
}

/// 拦截类扩展点在监听者不可用（跨进程超时、插件进程崩溃）时的拒绝结论（[`FailClosed::fail_closed`]）：只给声明了失败即拒绝
/// 的 TS 监听者用，其余的失败当它没表态、走下游（见 [`Kind::Waterfall`]）。
///
/// TS 插件的监听者只能收紧（插件可能是外人写的，放宽只留给 Rust 核心插件）：宿主拿到它的结论后与下游的结论
/// 取更严的那个（[`FailClosed::tightened`]）。例外是 `tools/pre-execute` 的 `allow` 代答工具本身要求的审批（[`FailClosed::tightened_by`]），
/// 仍受审批策略与预设约束。结论已经最严时不再问下游（[`FailClosed::needs_downstream`]）。默认不合并，
/// 照插件的结论。不合并的扩展点里，插件放宽它从 `next` 拿到的结论时照下游的（[`FailClosed::loosens`]，如审批）。
pub trait FailClosed: Sized {
    fn fail_closed(reason: &str) -> Self;

    /// 要不要再看下游的结论才能定下（插件没有调用 `next` 时由宿主补跑下游）。
    fn needs_downstream(&self) -> bool {
        false
    }

    /// 插件的结论与下游的结论合并。
    fn tightened(self, _downstream: Self) -> Self {
        self
    }

    /// 同 [`FailClosed::tightened`]，知道结论是哪个监听者给的（`answerer`）：要记下代答方的扩展点用它（`tools/pre-execute`）。
    fn tightened_by(self, _answerer: &str, downstream: Self) -> Self {
        self.tightened(downstream)
    }

    /// 同 [`FailClosed::tightened_by`]，但 `answerer` 没有「代答审批」的授权：不替用户答，只把它的建议留给审批卡
    /// （docs/plugins/capabilities.md「危险能力的按插件授权」）。
    fn suggested_by(self, _answerer: &str, downstream: Self) -> Self {
        self.tightened(downstream)
    }

    /// 这个结论是 `answerer` 替用户给的批准（`approval/request` 的 `allowed-once`），要用户按插件授权。默认不是。
    fn approves(&self, _answerer: &str) -> bool {
        false
    }

    /// 核对插件给的结论：类型表达不了的要求不满足时给出原因，宿主记日志并换成 fail-closed 的结论。
    fn checked(self) -> Result<Self, String> {
        Ok(self)
    }

    /// 这个结论否决了整步，而且不带原因：宿主据此记下是哪个监听者否决的，否则事后查不出来。默认不是。
    fn vetoes(&self) -> bool {
        false
    }

    /// 等监听者不设上限（默认有）。进程退出时等待照样以失败结束。
    fn unbounded() -> bool {
        false
    }

    /// 监听者可以多次调用 `next`（前一次结束之后）；默认只能一次。
    fn repeatable_next() -> bool {
        false
    }

    /// 上限只算监听者自己用的时间，等 `next` 的时间不算：下游可能在等人（审批卡、提问卡），监听者只是路过时不能把它算超时。
    /// 这个扩展点的结论实现它返回 true 即可，桥接统一处理（plugin-host 的 `listener_clock`）。
    fn own_time_only() -> bool {
        false
    }

    /// 结论是哪个监听者给的（要留痕的扩展点，如审批）；默认不记。
    fn answerer(&self) -> Option<&str> {
        None
    }

    /// 监听者的结论是否放宽了它从 `next` 拿到的下游结论（`downstream` 是那个结论的线上形状）。放宽了时桥接改用下游的结论：
    /// 只看已经拿到的下游结论，所以不调 `next` 的作答不受影响。默认不比。
    fn loosens(&self, _downstream: &Value) -> bool {
        false
    }

    /// 监听者给出结论之后记下来源。`listener` 是它注册时的调用方，`downstream` 是它从 `next` 拿到的结论与那个结论的来源。
    fn attributed(self, _listener: &str, _downstream: Option<(&Value, Option<&str>)>) -> Self {
        self
    }
}

impl PreToolDecision {
    /// 要求审批（规则给的询问，插件的 `allow` 盖不过）。
    pub const fn ask(reason: Option<String>, display_reason: Option<Value>) -> PreToolDecision {
        PreToolDecision::Ask {
            reason,
            display_reason,
            answerable: false,
            approved_by: None,
            suggested_by: None,
        }
    }

    /// 工具本身要求审批时宿主给的默认询问：插件可以用 `allow` 代答。
    pub const fn answerable_ask() -> PreToolDecision {
        PreToolDecision::Ask {
            reason: None,
            display_reason: None,
            answerable: true,
            approved_by: None,
            suggested_by: None,
        }
    }

    /// 严格程度：放行 < 询问 < 拒绝、取消。
    fn strictness(&self) -> u8 {
        match self {
            PreToolDecision::Allow => 0,
            PreToolDecision::Ask { .. } => 1,
            PreToolDecision::Deny { .. } | PreToolDecision::Cancel => 2,
        }
    }
}

/// 给界面的多语言说明的形状：字符串的 `en` 必有，值都是字符串。来自插件，形状不对时当作没给：只影响显示，不值得为此拒绝。
pub fn valid_display_reason(value: &Value) -> bool {
    value["en"].is_string()
        && value
            .as_object()
            .is_some_and(|map| map.values().all(Value::is_string))
}

impl FailClosed for PreToolDecision {
    fn fail_closed(reason: &str) -> Self {
        PreToolDecision::Deny {
            reason: reason.to_owned(),
            info: None,
        }
    }

    fn needs_downstream(&self) -> bool {
        self.strictness() < 2
    }

    /// 取更严的；一样严时用插件的（它可能补了原因）。
    fn tightened(self, downstream: Self) -> Self {
        if downstream.strictness() > self.strictness() {
            downstream
        } else {
            self
        }
    }

    /// 插件的 `allow` 遇上可以代答的默认询问时，在问用户之前替用户答：结论仍是询问，记下是谁代答的，由审批
    /// 照审批策略与预设定夺。别的询问与拒绝照样取更严的。
    fn tightened_by(self, answerer: &str, downstream: Self) -> Self {
        match (&self, downstream) {
            (
                PreToolDecision::Allow,
                PreToolDecision::Ask {
                    reason,
                    display_reason,
                    answerable: true,
                    ..
                },
            ) => PreToolDecision::Ask {
                reason,
                display_reason,
                answerable: true,
                approved_by: Some(answerer.to_owned()),
                suggested_by: None,
            },
            (_, downstream) => self.tightened(downstream),
        }
    }

    /// 没有授权的插件的 `allow` 遇上可以代答的默认询问：仍是这个询问、不记代答方，卡上写明它的建议。
    fn suggested_by(self, answerer: &str, downstream: Self) -> Self {
        match (&self, downstream) {
            (
                PreToolDecision::Allow,
                PreToolDecision::Ask {
                    reason,
                    display_reason,
                    answerable: true,
                    ..
                },
            ) => PreToolDecision::Ask {
                reason,
                display_reason,
                answerable: true,
                approved_by: None,
                suggested_by: Some(answerer.to_owned()),
            },
            (_, downstream) => self.tightened(downstream),
        }
    }

    /// 给界面的说明形状不对时不要它：只影响显示，不值得为此拒绝这次调用。
    fn checked(self) -> Result<Self, String> {
        Ok(match self {
            PreToolDecision::Ask {
                reason,
                display_reason,
                ..
            } => PreToolDecision::ask(reason, display_reason.filter(valid_display_reason)),
            other => other,
        })
    }
}

/// 按扩展点名分派到它的标记类型（[`visit`]）。插件进程桥据此为任意扩展点建转发：表里加一行，跨进程就自动支持。
pub trait PointVisitor {
    fn waterfall<W>(&mut self)
    where
        W: Waterfall,
        W::Input: Serialize + DeserializeOwned + Clone + Send + Sync,
        W::Output: Serialize + DeserializeOwned + FailClosed + Send;
    fn wait<E>(&mut self)
    where
        E: Event<Output = Result<(), ftai_remote::RemoteError>>,
        E::Input: Serialize + DeserializeOwned + Clone + Send + Sync;
    fn observe<E>(&mut self)
    where
        E: Event<Output = ()>,
        E::Input: Serialize + DeserializeOwned + Clone + Send + Sync;
    fn stream<W>(&mut self)
    where
        W: Waterfall<Output = futures::stream::BoxStream<'static, Value>>,
        W::Input: Serialize + DeserializeOwned + Clone + Send + Sync;
}

/// 定义扩展点：每行 `交互方式 #[标记]… "名字" => 标记类型(载荷) -> 结论;`，标记可选：`internal`（只给一方插件）、
/// `wrapped`（SDK 另包一层）。
macro_rules! points {
    ($( $(#[doc = $doc:literal])* $kind:ident $(#[$flag:ident])* $name:literal => $marker:ident ($input:ty) -> $output:ty; )*) => {
        $(
            $(#[doc = $doc])*
            pub struct $marker;
            points!(@impl $kind $marker $name $input, $output);
        )*

        /// 全部扩展点，按定义顺序。
        pub fn table(cfg: &ts_rs::Config) -> Vec<PointMeta> {
            vec![$(
                PointMeta {
                    name: $name,
                    kind: points!(@kind $kind),
                    doc: concat!($($doc, "\n"),*).trim_ascii(),
                    input: <$input as TS>::name(cfg),
                    output: <$output as TS>::name(cfg),
                    internal: points!(@internal $($flag)*),
                    wrapped: points!(@wrapped $($flag)*),
                },
            )*]
        }

        /// 按名字把扩展点交给访问器；表里没有这个名字时返回 false。
        pub fn visit(name: &str, visitor: &mut impl PointVisitor) -> bool {
            match name {
                $( $name => { points!(@visit $kind $marker visitor); true } )*
                _ => false,
            }
        }

        /// 把扩展点的载荷与结论类型交给收集器。
        fn visit_point_types(collect: &mut Collect<'_>, internal: bool) {
            $(
                if points!(@internal $($flag)*) == internal {
                    collect.add::<$input>();
                    collect.add::<$output>();
                }
            )*
        }
    };
    (@impl waterfall $marker:ident $name:literal $input:ty, $output:ty) => {
        impl Waterfall for $marker {
            const NAME: &'static str = $name;
            type Input = $input;
            type Output = $output;
        }
    };
    // 等待生命周期的监听者可以失败：宿主按顺序等（`Context::serial`），第一个失败的错误交回发起的一方。表里写的是
    // 成功时的结论（TS 里是 void，失败就是抛错）
    (@impl wait $marker:ident $name:literal $input:ty, $output:ty) => {
        impl Event for $marker {
            const NAME: &'static str = $name;
            type Input = $input;
            type Output = Result<$output, ftai_remote::RemoteError>;
        }
    };
    // 流式瀑布：表里写的是每一块的类型，监听链上传的是流
    (@impl stream $marker:ident $name:literal $input:ty, $output:ty) => {
        impl Waterfall for $marker {
            const NAME: &'static str = $name;
            type Input = $input;
            type Output = futures::stream::BoxStream<'static, $output>;
        }
    };
    (@impl $other:ident $marker:ident $name:literal $input:ty, $output:ty) => {
        impl Event for $marker {
            const NAME: &'static str = $name;
            type Input = $input;
            type Output = $output;
        }
    };
    (@visit waterfall $marker:ident $visitor:ident) => { $visitor.waterfall::<$marker>() };
    (@visit wait $marker:ident $visitor:ident) => { $visitor.wait::<$marker>() };
    (@visit observe $marker:ident $visitor:ident) => { $visitor.observe::<$marker>() };
    (@visit stream $marker:ident $visitor:ident) => { $visitor.stream::<$marker>() };
    (@kind waterfall) => { Kind::Waterfall };
    (@kind wait) => { Kind::Wait };
    (@kind observe) => { Kind::Observe };
    (@kind stream) => { Kind::Stream };
    (@internal) => { false };
    (@internal internal $($rest:ident)*) => { true };
    (@internal $other:ident $($rest:ident)*) => { points!(@internal $($rest)*) };
    (@wrapped) => { false };
    (@wrapped wrapped $($rest:ident)*) => { true };
    (@wrapped $other:ident $($rest:ident)*) => { points!(@wrapped $($rest)*) };
}

/// TS 类型声明的收集器：沿类型的依赖逐个收集有自己声明的类型（结构体、枚举、`JsonValue`），每个只收一次，按首次出现的顺序。
pub(crate) struct Collect<'a> {
    cfg: &'a ts_rs::Config,
    seen: HashSet<TypeId>,
    out: Vec<Declaration>,
}

/// 一个 TS 类型声明：类型名、声明全文（不带 `export`）与类型自己的说明（JSDoc，没有时为 None）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Declaration {
    pub name: String,
    pub text: String,
    pub docs: Option<String>,
}

impl<'a> Collect<'a> {
    fn new(cfg: &'a ts_rs::Config) -> Self {
        Collect {
            cfg,
            seen: HashSet::new(),
            out: Vec::new(),
        }
    }

    pub(crate) fn add<T: TS + 'static + ?Sized>(&mut self) {
        TypeVisitor::visit::<T>(self);
    }
}

impl TypeVisitor for Collect<'_> {
    fn visit<T: TS + 'static + ?Sized>(&mut self) {
        if !self.seen.insert(TypeId::of::<T>()) {
            return;
        }
        // 影子类型（如 serde_json::Value 与 ts-rs 里代表它的类型）的声明相同，只收一次
        if T::output_path().is_some() {
            let name = T::ident(self.cfg);
            if !self.out.iter().any(|decl| decl.name == name) {
                self.out.push(Declaration {
                    name,
                    text: T::decl(self.cfg),
                    docs: T::docs(),
                });
            }
        }
        // ts-rs 派生出的依赖顺序每次编译可能不同：先记下直接依赖，按类型名排好再逐个展开，生成的文件才稳定
        let mut deps = Deps {
            cfg: self.cfg,
            list: Vec::new(),
        };
        T::visit_dependencies(&mut deps);
        T::visit_generics(&mut deps);
        deps.list.sort_by(|a, b| a.0.cmp(&b.0));
        for (_, visit) in deps.list {
            visit(self);
        }
    }
}

/// 一个类型的直接依赖：类型名与展开它的函数。
struct Deps<'a> {
    cfg: &'a ts_rs::Config,
    list: Vec<(String, fn(&mut Collect<'_>))>,
}

impl TypeVisitor for Deps<'_> {
    fn visit<T: TS + 'static + ?Sized>(&mut self) {
        self.list
            .push((T::name(self.cfg), |collect: &mut Collect<'_>| {
                collect.add::<T>()
            }));
    }
}

/// 生成 TS 时用的配置：64 位整数在 JSON 里是 number。
pub fn ts_config() -> ts_rs::Config {
    ts_rs::Config::default().with_large_int("number")
}

/// 界面用的一组边界类型生成的 TS 模块：核心插件在测试里列出界面引用的类型，连同它们依赖的类型逐个导出，再由
/// [`check_typescript`] 与仓库里的生成文件核对（界面的载荷类型从 Rust 生成，见 docs/architecture.md）。
pub struct TypeModule {
    cfg: ts_rs::Config,
    seen: HashSet<TypeId>,
    out: Vec<Declaration>,
    /// 界面也要用的字符串常量（如插件记录的事件类型）：名字与值。
    constants: Vec<(String, String)>,
}

impl Default for TypeModule {
    fn default() -> Self {
        TypeModule {
            cfg: ts_config(),
            seen: HashSet::new(),
            out: Vec::new(),
            constants: Vec::new(),
        }
    }
}

impl TypeModule {
    /// 加一个界面引用的类型；它依赖的类型随之加上，已有的不重复。
    pub fn add<T: TS + 'static + ?Sized>(mut self) -> Self {
        let mut collect = Collect {
            cfg: &self.cfg,
            seen: std::mem::take(&mut self.seen),
            out: std::mem::take(&mut self.out),
        };
        collect.add::<T>();
        (self.seen, self.out) = (collect.seen, collect.out);
        self
    }

    /// 加一个字符串常量，生成 `export const`：界面直接引用这个值，不再自己抄一份。
    pub fn constant(mut self, name: &str, value: &str) -> Self {
        self.constants.push((name.to_owned(), value.to_owned()));
        self
    }

    fn render(&self, header: &str) -> String {
        let mut out = header.to_owned();
        for (name, value) in &self.constants {
            out.push_str(&format!(
                "\nexport const {name} = {};\n",
                Value::from(value.as_str())
            ));
        }
        for decl in &self.out {
            out.push('\n');
            if let Some(docs) = &decl.docs {
                out.push_str(docs);
            }
            out.push_str("export ");
            out.push_str(decl.text.trim_end());
            out.push('\n');
        }
        out
    }
}

/// 核对 `module` 生成的 TS 与仓库里的 `target`（相对仓库根目录）一致；设了 `UPDATE_GENERATED` 时改为写出。`package` 是
/// 定义这些类型的 crate，写进文件头说明怎么重新生成。
pub fn check_typescript(package: &str, target: &str, module: TypeModule) {
    let root = repo_root();
    let workspace = workspace_manifest(&root);
    let header = format!(
        "// 由 Rust 宿主 {package} 的边界类型生成，不要手改：改了类型之后运行\n\
         // UPDATE_GENERATED=1 cargo test --manifest-path {workspace} -p {package} --test typescript\n"
    );
    let rendered = module.render(&header);
    let path = root.join(target);
    if std::env::var_os("UPDATE_GENERATED").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &rendered).unwrap();
        return;
    }
    let current = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    assert!(
        current == rendered,
        "{} is out of date; rerun with UPDATE_GENERATED=1",
        path.display()
    );
}

/// 仓库根目录：从 cargo 运行测试时给的 `CARGO_MANIFEST_DIR`（调用方 crate 的目录）往上找 `pnpm-workspace.yaml`。不用本 crate
/// 编译期的 `env!("CARGO_MANIFEST_DIR")`：CI 的编译目录在几份检出之间共用，复用别处编出的本 crate 时，编译期的路径指向另一份
/// 检出，读到的是那里的文件。
fn repo_root() -> std::path::PathBuf {
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR").expect("run under cargo test");
    std::path::Path::new(&manifest)
        .ancestors()
        .find(|dir| dir.join("pnpm-workspace.yaml").is_file())
        .unwrap_or_else(|| panic!("no repository root above {}", manifest.to_string_lossy()))
        .to_path_buf()
}

/// 调用方 crate 所在 Cargo 工作区的清单，相对仓库根目录，写进文件头的重新生成命令：下游发行版的 crate 可能在另一个
/// 工作区里，写死本仓库的 apps/rust-host/Cargo.toml 会让那里的命令跑错工作区。
fn workspace_manifest(root: &std::path::Path) -> String {
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR").expect("run under cargo test");
    let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let output = std::process::Command::new(cargo)
        .args(["locate-project", "--workspace", "--message-format", "plain"])
        .current_dir(&manifest)
        .output()
        .expect("run cargo locate-project");
    assert!(output.status.success(), "cargo locate-project failed");
    let path = std::path::PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
    path.strip_prefix(root)
        .unwrap_or(&path)
        .to_string_lossy()
        .replace('\\', "/")
}

/// 表里（扩展点与服务）出现的全部类型的 TS 声明。`internal` 为 false 时只含公开部分用到的类型；为 true 时只含内部部分
/// 另外用到的类型（公开部分已有的不重复），内部 SDK 据此单独生成。
pub fn declarations(cfg: &ts_rs::Config, internal: bool) -> Vec<Declaration> {
    let mut public = Collect::new(cfg);
    visit_point_types(&mut public, false);
    visit_service_types(&mut public, false);
    if !internal {
        return public.out;
    }
    let mut collect = Collect {
        cfg,
        seen: public.seen,
        out: Vec::new(),
    };
    visit_point_types(&mut collect, true);
    visit_service_types(&mut collect, true);
    collect
        .out
        .into_iter()
        .filter(|decl| !public.out.iter().any(|other| other.name == decl.name))
        .collect()
}

points! {
    /// 工具执行前：放行、拒绝、取消，或要求审批。默认放行，工具本身要求审批时询问。监听要声明 `tools.intercept`。TS 插件的 `allow`
    /// 代答这个默认询问：要声明 `approval.answer` 并经用户授权，否则照常弹卡、卡上写明插件的建议；代答不弹卡、记为插件代答，审批
    /// 策略 never 时仍被拒、「替我审批」时仍交审查者；规则给的询问与拒绝盖不过。监听者失败当它没表态，带 `failClosed` 的按拒绝。
    waterfall #[wrapped] "tools/pre-execute" => ToolsPreExecute(ToolExecution) -> PreToolDecision;
    /// 包住工具执行：调用 `next` 得到结果（可以再调用一次重试），可以换 `exec.signal`，改不了参数与调用身份，也去不掉调用方的取消。
    /// 工具可能跑很久，不设超时。监听者失败当它没表态：没调用 `next` 时照常执行工具，拿到过结果时用它；调用了还没拿到（插件进程
    /// 不在时工具随之停下）与带 `failClosed` 的这次调用按失败收。
    waterfall #[wrapped] "tools/execute" => ToolsExecute(ToolExecution) -> ToolResultData;
    /// 工具结果写进会话之前：收下、换内容、拦下或追加上下文。不调用 `next` 时宿主补跑下游，下游拦下则拦下。监听者失败当它没表态，
    /// 结果照下游的；带 `failClosed` 的换成固定的失败文本，不回退到原文。
    waterfall #[wrapped] "tools/post-execute" => ToolsPostExecute(ToolSettled) -> PostExecuteDecision;
    /// 工具结果定下了（按模型给的顺序，紧接着记成 tool/result）。观察点，不等答复。
    observe #[wrapped] "tools/result" => ToolsResult(ToolSettled) -> ();
    /// 工具注册或按 agent 的收起变了：重新读 `ctx.tools.schemas()`。观察点，没有载荷，不按 agent 过滤。
    observe "tools/change" => ToolsChange(()) -> ();
    /// agent 建好：在这里按会话注册工具、提示词段与收起工具，从第一步起生效。新会话（`startup`）在交给调用方之前发：建会话、
    /// 发送新会话的第一条消息时在输入排进队列之前，分叉（含侧聊与编辑重发）时在返回新会话之前；监听者失败时会话不建，
    /// 错误原样交回调用方，输入退回。续上已有的会话（`resume`）与新建的子 agent 在第一步之前发，监听者失败只记日志。
    wait #[wrapped] "agent/created" => AgentCreatedPoint(AgentCreated) -> ();
    /// 模型的流式输出：每次模型调用按 start、若干 chunk、end 的顺序发。
    observe #[wrapped] "agent/assistant-stream" => AssistantStreamPoint(AssistantStream) -> ();
    /// 每条落盘的会话事件；插件的会话投影由它驱动。
    observe #[wrapped] "session/event" => SessionEventPoint(SessionEventNotice) -> ();
    /// 会话进了宿主的内存：新建的、读进来查看或续上的都算。同一个会话之后的 `session/event` 都在它之后。不能否决。
    observe #[wrapped] "session/created" => SessionCreatedPoint(AgentRef) -> ();
    /// 会话从宿主的内存卸下：之后的 `session/event` 不会再有，排在 `agent/disposed` 之前。
    observe #[wrapped] "session/disposed" => SessionDisposedPoint(AgentRef) -> ();
    /// 一批事件写下之后（`ctx.sessions.flush` 时再发一次）：排在这批的 `session/event` 之后，宿主按顺序等监听者。插件据此
    /// 落盘自己缓冲的事件。写入不等它；只有 `ctx.sessions.flush` 能拿到监听者的失败，其余的只记日志。
    wait #[wrapped] "session/flush" => SessionFlushPoint(AgentRef) -> ();
    /// agent 从宿主内存卸下：按它留的注册随之撤销。再用到这个会话时它是一个新的 agent，再发一次 `agent/created`。
    observe #[wrapped] "agent/disposed" => AgentDisposedPoint(AgentDisposed) -> ();
    /// agent 在空闲与运行之间切换。
    observe #[wrapped] "agent/status" => AgentStatusPoint(AgentStatusChange) -> ();
    /// 一步或一轮失败。
    observe #[wrapped] "agent/error" => AgentErrorPoint(AgentFailure) -> ();
    /// 一条消息进了收件箱。
    observe #[wrapped] "agent/inbox/inserted" => AgentInboxInserted(AgentInboxChange) -> ();
    /// 一条消息从收件箱被这一轮认领。
    observe #[wrapped] "agent/inbox/claimed" => AgentInboxClaimedPoint(AgentInboxClaimed) -> ();
    /// 一条消息从收件箱丢弃（撤下、删除、清空）。
    observe #[wrapped] "agent/inbox/discarded" => AgentInboxDiscarded(AgentInboxChange) -> ();
    /// 一步开始之前：内层默认给出认领的输入与有变化时的运行环境快照，监听者在后面追加消息、替换消息或否决这一步（这一轮以
    /// blocked 结束）。消息随之落盘。不调用 `next` 时宿主补跑下游，下游否决则否决。监听者失败当它没表态，带 `failClosed` 的否决。
    waterfall #[wrapped] "agent/pre-step" => PreStepPoint(PreStep) -> PreStepDecision;
    /// 模型调用发出之前：调用 `next` 得到这次的配置，返回替换后的配置可以换路由、推理强度与输出上限。换到没注册的路由时这一轮以错误结束；
    /// 监听者失败当它没表态，用下游的配置，带 `failClosed` 的这一轮以错误结束。
    waterfall #[wrapped] "agent/request" => AgentRequestPoint(AgentRequest) -> AgentRequestDecision;
    /// 一次模型请求失败：返回 `{ kind: 'retry' }` 立即再请求一次（退避由监听者自己等），不计入内置重试；默认不接手，走内置的
    /// 重试判断。超时或崩溃按不接手。
    waterfall #[wrapped] "agent/request-error" => AgentRequestErrorPoint(AgentRequestError) -> Option<RequestErrorAction>;
    /// 每一步组装系统提示之前（`ctx.systemPrompt.assemble` 也经过）：调用 `next` 得到下游的组装，返回值就是这次的组装。可以改身份段（`deployment:persona-prefix`）。
    /// 之后宿主恢复完整段，没有完整段时把回复语言段（`deployment:reply-language`）原样固定回身份段之后，运行环境段按注册的取值刷新、补回不可收起的段（沙箱与审批的说明都是），工具清单只认有执行者的工具。
    /// 监听者失败当它没表态，用下游的组装；带 `failClosed` 的这一轮以错误结束。
    waterfall #[wrapped] "system-prompt/assemble" => SystemPromptAssemblePoint(SystemPromptAssemble) -> AssembleDecision;
    /// 提示词段、运行环境段、变量、工具与工具提供者的注册有变化：不带载荷，监听者看到的已是变化之后的状态。
    observe "system-prompt/change" => SystemPromptChanged(()) -> ();
    /// 模型的流式输出，监听者可以改写：Agent 回路（含子 agent）的每次模型调用与插件的 `ctx.llm.stream` 都经过它，写进会话的是
    /// 改写后的结果。调用 `next()` 得到下游的流，每次调用发起一次下游请求；不调用就是自己给出输出。载荷不能改：Agent 的请求由
    /// 会话日志决定。Guardian（自动审批）、标题、压缩等宿主内部的调用不经过它。超时或崩溃时这次调用以 `error` 的 finish 结束。
    stream #[wrapped] "llm/stream" => LlmStreamPoint(LlmStreamRequest) -> Value;
    /// 模型路由、模型清单或可配置 provider 的目录变了：按 `listProviders`、`listModels`、`listConfigurableProviders` 重新取。
    observe "llm/adapters-updated" => LlmAdaptersUpdated(()) -> ();
    /// 一轮在正常的停止点结束之前：模型不再调用工具、也没有插话时，宿主按顺序等全部监听者返回再记 `turn/end`。监听者在这里
    /// 追加的插件记录落在 `turn/end` 之前；插进来的输入让这一轮再走一步。取消与出错结束的轮次不经过这里（看
    /// `session/event` 里的 `turn/end`）；这一轮被取消时不再等。监听者失败只记日志，这一轮照常结束。
    wait #[wrapped] "agent/turn-stopping" => TurnStoppingPoint(TurnStopping) -> ();
    /// 整份写入之前（0.12 的 `fs/write-intent`）：给出这次写入的条件。只有一个决定者：先返回的监听者说了算，不调用 `next`
    /// （默认是 fs-observation-policy：读过的按读到的版本替换，没读过的只许新建）；要在写入之前做事又不改决定的监听者
    /// prepend，调用 `next` 再原样返回（如本轮改动记录先存下原文件）。内层默认无条件。失败时这次写入以这个错误结束。
    /// TS 插件的监听者只能收紧，一律排在最前：不调用 `next` 时宿主补跑下游，结论取更严的（无条件、带条件、报错）；监听者
    /// 失败当它没表态，带 `failClosed` 的这次写入失败。TS 插件不能发起，写文件用 `fs.writeBytes`，由宿主在写之前跑它。
    waterfall #[wrapped] "fs/write-intent" => FsWriteIntentPoint(FsIntent) -> Result<Option<FsWriteIntent>, FsError>;
    /// 编辑之前（0.12 的 `fs/edit-intent`）：给出这次编辑要核对的版本，或以错误拒绝（没读过的文件 `FS_NOT_OBSERVED`）。
    /// 决定方式与 TS 插件的限制同 `fs/write-intent`；内层默认无条件。TS 插件不能发起，编辑用 `fs.editText`。
    waterfall #[wrapped] "fs/edit-intent" => FsEditIntentPoint(FsIntent) -> Result<Option<String>, FsError>;
    /// 文件工具确定地看到了一个目标在或不在（0.12 的 `fs/observed`）：读到时、确认不在时、写入与编辑之后。观察策略据此决定
    /// 之后的写入条件。TS 插件只能监听：发起不算观察，放宽不了先读后改。
    observe #[wrapped] "fs/observed" => FsObservedPoint(FsObserved) -> ();
    /// 归档之前问会话还有什么在跑（`archiveSession` 不带 `stopActivity` 时）：调用 `next` 得到下游的工作，把自己的加在前面返回。
    /// 非空就拒绝归档，什么都不写。监听者藏不住下游报的工作；超时（60 秒）、崩溃或形状不对时按它没有报（坏插件不能永远挡住归档）。
    /// 登记的写入在排队，监听者里不要调用会改登记的方法，否则等到超时。
    waterfall "workspace/session-activity" => WorkspaceSessionActivity(SessionActivityRequest) -> Vec<SessionActivity>;
    /// 归档之后请各方停下这个会话的工作（`archiveSession` 带 `stopActivity` 时）：归档集已经落盘，停下引起的唤醒都已被挡住。监听者
    /// 同时跑，宿主都等到结束；失败或超时（30 秒）只记日志，不影响别的监听者，也不撤销归档。发出停止请求即可，不要等工作结束。
    wait "workspace/session-stop" => WorkspaceSessionStop(SessionActivityRequest) -> ();
    /// Goal 的一次变更写进了会话：模型的工具、界面、插件与轮次驱动改的都算。
    observe "goal/changed" => GoalChangedPoint(GoalChanged) -> ();
    /// 这个宿主进程是否在为 Goal 安排轮次变了（激活状态不落盘）。
    observe "goal/activation-changed" => GoalActivationChangedPoint(GoalActivationChanged) -> ();
    /// 已安排的任务变了（建、改、删、暂停、恢复、转移、投递）：重新读 `ctx.schedule`。观察点，没有载荷，一批变化可能合成一次。
    observe "schedule/changed" => ScheduleChanged(()) -> ();
    /// 摘要请求失败、图片卸载也救不了时：监听者写下改动（如插件记录加消息投影）后返回 true，宿主重新计量这段范围、再请求一次；
    /// 救不了就调用 `next`，默认不重试。每次压缩最多重试 3 次。超时（60 秒）或崩溃按不重试。
    waterfall "compaction/summary-error" => CompactionSummaryErrorPoint(CompactionSummaryError) -> bool;
    /// 能力包装上、卸下、开关或第一次读完：按 `ftaiPacks.isEnabled` 重新取。只给一方插件。
    observe #[internal] "ftai-packs/changed" => FtaiPacksChanged(()) -> ();
    /// 会话被永久删除：参数是删掉的会话 id（含它派生的子 agent 会话），日志目录与工作区登记都已清理。没有答复，不能否决。只给一方插件。
    observe #[internal] "session/deleted" => SessionDeletedPoint(Vec<String>) -> ();
    /// FtAi 的登录者变了（登录、换成另一位用户、退出）：参数是新的用户 id，退出时为 null。只给一方插件。
    observe #[internal] "ftai-account/user-changed" => FtaiUserChanged(Option<String>) -> ();
    /// FtAi 的登录主体变了（登录、退出、换人、换公司）：按 `currentUserId`、`currentUserInternal` 重新取。只给一方插件。
    observe #[internal] "ftai-account/subject-changed" => FtaiSubjectChanged(()) -> ();
    /// 一段子 agent 的常驻开始了（新建或冷恢复，工具与插件起的都算）。与 `subagent/end` 按 `runId` 成对，同一段先发它。观察点，不等答复。
    observe "subagent/start" => SubagentStartPoint(SubagentRunInfo) -> ();
    /// 一段子 agent 的常驻结算了。观察点，不等答复。
    observe "subagent/end" => SubagentEndPoint(SubagentRunEndInfo) -> ();
    /// 向用户提问之前（`ask_user_question` 与 `ctx.userQuestions.ask` 都经过）：调用 `next` 交给后面的监听者，最后到界面的提问卡片，等待用户的
    /// 时间不计入监听者的上限；不调用就是替用户作答。监听者抛错、超时（60 秒）或进程不在时不算作答，交给下一个。
    waterfall #[wrapped] "user-questions/request" => UserQuestionsRequestPoint(QuestionRequest) -> QuestionDecision;
    /// Skill 可能变了（开关、安装卸载、能力包、插件注册、磁盘上的改动）：不带载荷，按 `ctx.skills` 重新读。
    observe "skills/change" => SkillsChange(()) -> ();
    /// 命令表变了（注册或撤销）：不带载荷，按 `ctx.commands.list` 重新读。不按 agent 过滤。
    observe "commands/change" => CommandsChange(()) -> ();
    /// 工具调用要批准时（0.12 的 `approval/request`）：返回结论作答，调用 `next` 交给下一个，最里层是界面卡片。监听要声明
    /// `approval.observe`。「替我审批」的会话与审批策略 never 的会话不派发。`allowed-once` 等于用户批准这一次，包括提权；要声明
    /// `approval.answer` 并经用户授权，否则当它没表态、交给下一个，卡上写明插件的建议。`next` 给出拒绝或取消之后不能改成 `allowed-once`，
    /// 改了照 `next` 的结论；`next` 是 `unavailable`（没有应答方）时照样可以作答。抛错、崩溃、自身用时超过 60 秒（等 `next` 的时间
    /// 不算）、返回值不是四种之一时当它没表态，交给下一个（最后是界面的卡片），已经拿到 `next` 的结论时用它；带 `failClosed` 的
    /// 是 `unavailable`，不转放行，也不转下一个。这一轮被取消时是 `cancelled`。
    waterfall #[wrapped] "approval/request" => ApprovalRequestPoint(ApprovalRequestEvent) -> ApprovalAnswer;
    /// 权限预设的目录变了（0.12 的 `permission-presets/catalog-changed`）：重新取 `permissionPresets.catalog()`。预设表是写死的，现在不会触发。
    observe "permission-presets/catalog-changed" => PermissionPresetsCatalogChanged(()) -> ();
}

/// `agent/pre-assemble` 的载荷：这一步认领了输入、还没取工具与组装系统提示。
#[derive(Debug, Clone, PartialEq)]
pub struct PreAssemble {
    pub agent: AgentRef,
    pub turn: u64,
    pub step: u64,
}

/// 每一步组装之前（对应 0.12 在 `system-prompt/assemble` 瀑布里先等待的用法）：宿主按顺序等全部监听者返回，再取这一步的
/// 工具、组装系统提示与运行环境。监听者在这里做取值函数做不了的 IO（读记忆索引、等刚启动的 MCP 服务器），结果从这一步
/// 起生效；这一轮被取消时不再等。
///
/// 同 `agent/pre-step`，现在只有 Rust 核心插件监听，不在扩展点表里。
pub struct PreAssemblePoint;

impl Event for PreAssemblePoint {
    const NAME: &'static str = "agent/pre-assemble";
    type Input = PreAssemble;
    type Output = ();
}

/// `agent/turn-stopping` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TurnStopping {
    pub agent: AgentRef,
    #[ts(type = "number")]
    pub turn: u64,
}

/// `agent/pre-step` 的载荷（0.12 的 PreStepInput）：一步开始之前、这一步的输入落盘之前。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PreStep {
    pub agent: AgentRef,
    #[ts(type = "number")]
    pub turn: u64,
    #[ts(type = "number")]
    pub step: u64,
    /// 这一步认领的输入（v4 的 Message）。
    #[serde(rename = "messages")]
    #[ts(as = "Vec<UserMessage>", rename = "messages")]
    pub claimed: Vec<Value>,
}

/// `agent/pre-step` 的结论。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum PreStepDecision {
    /// 进入这一步，交给模型这些消息（按顺序落盘）。
    Enter {
        #[ts(as = "Vec<UserMessage>")]
        messages: Vec<Value>,
    },
    /// 否决：这一步不开始，这一轮以 blocked 结束。
    Reject,
}

impl FailClosed for PreStepDecision {
    fn fail_closed(_reason: &str) -> Self {
        PreStepDecision::Reject
    }

    /// 放行时再看下游：插件不能绕过归档门禁等核心判定。
    fn needs_downstream(&self) -> bool {
        matches!(self, PreStepDecision::Enter { .. })
    }

    fn tightened(self, downstream: Self) -> Self {
        match downstream {
            PreStepDecision::Reject => PreStepDecision::Reject,
            PreStepDecision::Enter { .. } => self,
        }
    }

    /// 消息会落盘并交给模型，形状不对的整步否决。
    fn checked(self) -> Result<Self, String> {
        if let PreStepDecision::Enter { messages } = &self {
            for message in messages {
                UserMessage::parse(message.clone())
                    .map_err(|error| format!("invalid message: {error}"))?;
            }
        }
        Ok(self)
    }

    fn vetoes(&self) -> bool {
        matches!(self, PreStepDecision::Reject)
    }
}

/// `sandbox/unconfined` 的载荷：一条要在沙箱里跑的命令。
#[derive(Debug, Clone, PartialEq)]
pub struct Unconfined {
    /// 发起命令的那次工具调用。
    pub execution: ToolExecution,
    /// 跑命令的 shell（`bash`）。
    pub shell: String,
    pub command: String,
    /// 这次执行生效的沙箱模式（`read-only` 或 `workspace-write`；完全访问本来就不进沙箱，不经过这里）。
    pub mode: String,
}

/// 受限的命令进沙箱之前（0.12 sandbox 插件的命令规则「每一段都命中 allow 就在沙箱外执行」）：结论为 true 时原样执行、
/// 不包任何运行器。默认结论是 false，没有监听者时不放宽。
///
/// 放宽只留给 Rust 核心插件：不在扩展点表里，TS 插件监听不到。
pub struct UnconfinedPoint;

impl Waterfall for UnconfinedPoint {
    const NAME: &'static str = "sandbox/unconfined";
    type Input = Unconfined;
    type Output = bool;
}

/// 会话进了宿主的内存（0.12 的 `session/created`：新建的、读进来查看或续上的都算），参数是它的会话头。同一个会话之后的
/// `session/event` 都在它之后，与 [`SessionDisposed`] 成对；卸下后又读进来时再发一次，排在上一次的释放之后。
///
/// Agent 核心与 Rust 插件之间的约定（工作区登记据此认得还没落盘的会话），不在扩展点表里；TS 插件听的是表里的
/// [`SessionCreatedPoint`]，紧跟在它后面发，载荷只有句柄。
pub struct SessionCreated;

impl Event for SessionCreated {
    const NAME: &'static str = "session/created";
    type Input = ftai_session::Header;
    type Output = ();
}

/// 会话从宿主的内存卸下（0.12 的 `session/disposed`）：写锁已经放掉，之后的 `session/event` 不会再有。参数是会话 id。
/// 插件据此回收按会话留着的缓存；再用到这个会话时它会重新读进来，先发 [`SessionCreated`]。
///
/// 同 [`SessionCreated`]，不在扩展点表里；TS 插件听的是表里的 [`SessionDisposedPoint`]。
pub struct SessionDisposed;

impl Event for SessionDisposed {
    const NAME: &'static str = "session/disposed";
    type Input = String;
    type Output = ();
}

/// 会话被永久删除：日志目录与内存态已清理，参数为被删除的会话 id 列表（含该会话及其派生子 agent 会话）。
/// 监听者（workspace、workspace-changes、sessions 等）据此回收该会话的持久化登记与附属存储；失败只记日志，不影响本次删除结果。
///
/// 只在 Rust 插件之间，不在扩展点表里；一方 TS 插件听的是表里的 [`SessionDeletedPoint`]，紧跟在它后面发。
pub struct SessionDeleted;

impl Event for SessionDeleted {
    const NAME: &'static str = "session/deleted";
    type Input = Vec<String>;
    type Output = ();
}

/// [`FtaiUserChanging`] 的载荷：现在的与新的 FtAi 用户 id，未登录为 None。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FtaiUserChange {
    pub from: Option<String>,
    pub to: Option<String>,
}

/// FtAi 的登录者即将变化（登录、换成另一位用户、退出、启动时恢复登录），同 0.12 的 `ftai-account/user-changing`：
/// ftai-account 在身份队列里、新身份对外可见之前发，按顺序逐个等待监听者；只在 user id 变时发，换公司不发。
///
/// 监听者只用来撤销本进程里属于旧用户的工作，不能否决这次变化，出错自己记日志。监听期间 `current_user_id()` 读到的还是
/// 旧用户；不要调用会排进身份队列的方法（登录、退出、导入），否则会死锁。比启动恢复晚加载的收不到那一次，要在
/// `restored` 之后自己读当前用户，切换途中才加载的由 [`FtaiUserChanged`] 补上。
///
/// 只在 Rust 插件之间，不在扩展点表里。
pub struct FtaiUserChanging;

impl Event for FtaiUserChanging {
    const NAME: &'static str = "ftai-account/user-changing";
    type Input = FtaiUserChange;
    type Output = ();
}

/// 工作区登记给 Agent 核心的接口（workspace 插件提供，核心有就用）：建会话、分叉时把会话挂到工作区，归档的会话不再请求
/// 模型。对应 0.12 会话控制器对 `workspaceRegistry` 的用法（get、list、archivedSessionIds、attachSession）。
pub trait SessionWorkspaces: Send + Sync {
    /// 工作区的路径；没有这个工作区时为 None。
    fn workspace_path(&self, workspace_id: &str) -> Option<String>;
    /// 会话直接所在的工作区（按会话头核对过的归属）。
    fn workspace_of(&self, session_id: &str) -> Option<String>;
    /// 会话在归档集里。
    fn is_archived(&self, session_id: &str) -> bool;
    /// 归档集，按归档的先后（0.12 的 `archivedSessionIds`）。读不到登记时为空。
    fn archived_session_ids(&self) -> Vec<String>;
    /// 把会话挂到工作区，排在最前。`header` 是它的会话头：会话还没落盘时登记据此核对归属。错误码同 0.12
    /// （`workspace/not-found`、`workspace/attach-invalid` 等）。
    fn attach_session<'a>(
        &'a self,
        workspace_id: &'a str,
        header: &'a ftai_session::Header,
    ) -> futures::future::BoxFuture<'a, Result<(), ftai_remote::RemoteError>>;
}

pub const SESSION_WORKSPACES: ftai_framework::ServiceKey<dyn SessionWorkspaces> =
    ftai_framework::ServiceKey::new("sessionWorkspaces");

/// 界面直接提交时，按当前偏好和已有提交说明决定是否补一行署名。仅核心插件间使用，不向 TS 暴露。
pub const GIT_COMMIT_TRAILER: ftai_framework::ServiceKey<
    dyn Fn(&str) -> Option<String> + Send + Sync,
> = ftai_framework::ServiceKey::new("gitCommitTrailer");

/// 文件服务定位出的目标（0.12 的 `fs` 的 `FsTarget`）。`targetKey` 是稳定的身份（本机是解析符号链接之后的绝对路径），只用来
/// 比较与查找，别名指向同一个文件时相同；`displayPath` 是给模型与界面看的写法。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FsTarget {
    pub target_key: String,
    pub display_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum FsFileType {
    File,
    Directory,
    Other,
}

/// 目标的元数据（0.12 的 `fs` 的 `FsInfo`），不含内容。`version` 是不透明的新鲜度标记：文件变了它就变，写入与编辑据此防覆盖。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsInfo {
    pub version: String,
    #[serde(rename = "type")]
    pub kind: FsFileType,
    pub size: u64,
}

/// `fs.resolve` 的结论：目标与子进程打开它用的绝对路径（SDK 据此让 `processPath` 保持同步）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FsResolved {
    pub target: FsTarget,
    pub process_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum FsWriteOperation {
    Create,
    Update,
}

/// `fs.writeBytes` 的结论：新建还是替换，与写入后的版本。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsWritten {
    pub operation: FsWriteOperation,
    pub version: String,
}

/// 整份写入的条件（0.12 的 `fs` 的 `FsWriteIntent`）：`createIfAbsent` 遇到已有文件拒绝（`FS_NOT_OBSERVED`），`replaceIfVersion`
/// 遇到文件不在或版本不同拒绝（`FS_STALE_VERSION`）。没有条件即无条件新建或覆盖。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FsWriteIntent {
    CreateIfAbsent,
    ReplaceIfVersion { version: String },
}

/// 一次确定的观察（0.12 的 `fs` 的 `FsObservation`）：在，带当时的版本；或确认不在（只允许带条件的新建，不允许编辑）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum FsObservation {
    Present { version: String },
    Absent,
}

/// 文件服务的错误码（0.12 的 `fs` 的 `FsErrorCode`），工具失败时记作 `{ name: "FsError", code }`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FsErrorCode {
    #[serde(rename = "FS_NOT_FOUND")]
    NotFound,
    #[serde(rename = "FS_NOT_DIRECTORY")]
    NotDirectory,
    #[serde(rename = "FS_NOT_TEXT")]
    NotText,
    #[serde(rename = "FS_NOT_REGULAR_FILE")]
    NotRegularFile,
    #[serde(rename = "FS_TOO_LARGE")]
    TooLarge,
    #[serde(rename = "FS_PERMISSION_DENIED")]
    PermissionDenied,
    #[serde(rename = "FS_SANDBOX_DENIED")]
    SandboxDenied,
    #[serde(rename = "FS_IO_ERROR")]
    IoError,
    #[serde(rename = "FS_STALE_VERSION")]
    StaleVersion,
    #[serde(rename = "FS_NOT_OBSERVED")]
    NotObserved,
    #[serde(rename = "FS_AMBIGUOUS_EDIT")]
    AmbiguousEdit,
    #[serde(rename = "FS_EDIT_NOT_FOUND")]
    EditNotFound,
    #[serde(rename = "FS_ABORTED")]
    Aborted,
}

impl FsErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            FsErrorCode::NotFound => "FS_NOT_FOUND",
            FsErrorCode::NotDirectory => "FS_NOT_DIRECTORY",
            FsErrorCode::NotText => "FS_NOT_TEXT",
            FsErrorCode::NotRegularFile => "FS_NOT_REGULAR_FILE",
            FsErrorCode::TooLarge => "FS_TOO_LARGE",
            FsErrorCode::PermissionDenied => "FS_PERMISSION_DENIED",
            FsErrorCode::SandboxDenied => "FS_SANDBOX_DENIED",
            FsErrorCode::IoError => "FS_IO_ERROR",
            FsErrorCode::StaleVersion => "FS_STALE_VERSION",
            FsErrorCode::NotObserved => "FS_NOT_OBSERVED",
            FsErrorCode::AmbiguousEdit => "FS_AMBIGUOUS_EDIT",
            FsErrorCode::EditNotFound => "FS_EDIT_NOT_FOUND",
            FsErrorCode::Aborted => "FS_ABORTED",
        }
    }
}

/// 文件服务的失败（0.12 的 `fs` 的 `FsError`）：稳定的错误码与给模型看的说明。TS 里 `FsError` 是 SDK 的错误类，线上的形状另起名字。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "FsFailure")]
pub struct FsError {
    #[ts(type = "string")]
    pub code: FsErrorCode,
    pub message: String,
}

impl FsError {
    pub fn new(code: FsErrorCode, message: impl Into<String>) -> FsError {
        FsError {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for FsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for FsError {}

/// `fs/write-intent` 与 `fs/edit-intent` 的载荷：要改的目标，与发起改动的工具调用（不是工具调用发起的改动没有）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FsIntent {
    pub target: FsTarget,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<ToolExecution>,
}

/// `fs/observed` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FsObserved {
    pub target: FsTarget,
    pub observation: FsObservation,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<ToolExecution>,
}

services! {
    /// 注册模型可调用的工具（0.12 的 `ctx.tools`）。
    "tools" => ToolsApi as TOOLS_API, wrapped {
        /// 注册一个工具，执行时经回调回到插件。
        register "register" fn register(tool: ToolRegistration) => callback(ToolRequest) -> ToolReply;
        /// 按 agent 收起全局工具（多个限制取交集）。
        register "restrict" fn restrict(agent: String, filter: ToolFilter);
        /// 说明这个插件按需加载的工具：`purpose` 进系统提示词的索引表，`instructions` 在有工具加载之后才接在表后面。同一个
        /// 插件以后说明的为准，随这项注册撤销。没有说明时索引表按工具各列一行，取各自描述的第一句。
        register "describe" fn describe(group: ToolGroupSpec);
        /// 只能拒绝的关口：排在全部 `tools/pre-execute` 与审批之后、工具体之前。回调给出理由即拒绝，给 null 不改变结论；抛错、
        /// 超时或插件进程不在时当它没表态，`failClosed` 为 true 时按拒绝。`agent` 给出时只管这个 agent 的调用。要声明
        /// `tools.intercept`。
        register "guard" fn guard(agent: Option<String>, fail_closed: Option<bool>) => callback(ToolExecution) -> Option<String>;
        /// 按名字读工具的 schema，不含执行体；`agent` 给出时按它看到的，不给时按全局的。没有时为 null。
        call "get" fn get(name: String, agent: Option<String>) -> Option<ToolSchema>;
        /// 看得到的工具的 schema，按名字排好；`agent` 给出时按它看到的（不论延迟加载与否），不给时按全局的。
        call "schemas" fn schemas(agent: Option<String>) -> Vec<ToolSchema>;
        /// 按参数判定一次调用能否并发；不认识的工具、超时、崩溃或不是 true 都是 `exclusive`。
        call "executionMode" fn execution_mode(query: ToolModeQuery) -> ToolExecutionMode;
        /// 执行一次工具调用，走模型发起时的同一条路：`tools/pre-execute`、审批、`guard`、沙箱、`tools/execute`、`tools/post-execute`。
        /// 不写 tool/call 与 tool/result；要审批时写 approval/asked 与 approval/decided，所以要审批的调用只能在进行中的一轮里。
        /// 没有这个 agent 时报 `agent/session-not-found`，归档的会话报 `agent/session-archived`。
        call "execute" fn execute(input: ToolExecuteInput) -> ToolExecuted;
    }

    /// 系统提示词的段、运行环境段、变量与工具提供者（0.12 的 `ctx.systemPrompt`）。`agent` 给出时只对这个 agent 生效；经回调取值的
    /// 内容在每一步组装之前取好，失败或超时时这一轮以错误结束。
    "systemPrompt" => SystemPromptApi as SYSTEM_PROMPT_API, wrapped {
        /// 注册一段；同一层里重名时失败。`text` 不给时经回调取值。
        register "section" fn section(agent: Option<String>, section: PromptSectionSpec) => callback(PromptScope) -> String;
        /// 注册一段运行环境；同一层里重名时失败，沙箱与审批说明的名字保留。`text` 不给时经回调取值。
        register "context" fn context(agent: Option<String>, context: PromptContextSpec) => callback(PromptScope) -> String;
        /// 收起可选的运行环境段（不可收起的段不受影响），随这项注册撤销。
        register "suppressRuntimeContext" fn suppress_runtime_context(agent: Option<String>);
        /// 注册工具 schema 的提供者：每一步取值，给出的名字必须是这个 agent 看得到的、有执行者的工具。
        register "tools" fn tools(agent: Option<String>) => callback(PromptScope) -> ToolProviderResult;
        /// 注册提示词变量，经回调取值；同一层里重名时失败。
        register "variable" fn variable(agent: Option<String>, name: String) => callback(PromptScope) -> Option<String>;
        /// 只读地组装一次：取值、跑瀑布，不写会话。
        call "assemble" fn assemble(agent: Option<String>) -> PromptAssembly;
        /// 按已接受的组装刷新运行环境段：注册着的重新取值，只由瀑布加上的保留，缺的不可收起的段补回。
        call "refreshContext" fn refresh_context(assembly: PromptAssembly, agent: Option<String>) -> PromptAssembly;
    }

    /// 插件后端给界面的 remote（0.12 的 `TypertRemoteService`）：SDK 的 `TypertRemoteService` 用它挂载命名空间，
    /// 界面经宿主协议的 `pluginRemote.*` 调用。
    "pluginRemote" => PluginRemoteApi as PLUGIN_REMOTE_API, wrapped {
        /// 挂载一个命名空间，随服务撤销；同名命名空间已挂载时失败。
        register "mount" fn mount(namespace: String, methods: Vec<RemoteMethod>) => callback(RemoteInvocation) -> Value;
    }

    /// 会话日志（0.12 的 `ctx.sessions` 与 `appendPluginRecord`）。
    "sessions" => SessionsApi as SESSIONS_API, wrapped {
        /// 追加一条插件记录（可忽略的会话事件，模型看不到），返回它的 seq。
        call "appendPluginRecord" fn append_plugin_record(session_id: String, record_type: String, data: Value) -> u64;
        /// 会话里已落盘的事件（v4 的行，`sourceEventSeqs` 已展开），按 seq 取 `fromSeq` 到 `toSeq`，两端都含，不给时不限；插件进程
        /// 据此整批折叠会话投影。
        call "events" fn events(session_id: String, from_seq: Option<u64>, to_seq: Option<u64>) -> Vec<Value>;
        /// 完整的会话头（v4 的首行）；没有这个会话时为 null。
        call "header" fn header(session_id: String) -> Option<Value>;
        /// 模型此刻看得到的事件，按顺序（0.12 的 `session.surface`）。
        call "surface" fn surface(session_id: String) -> Vec<Value>;
        /// 下一个事件的 seq，即日志长度（0.12 的 `session.seq`）；没有这个会话时为 0。
        call "seq" fn seq(session_id: String) -> u64;
        /// 校验新会话的 id 与工作目录（绝对路径，不给时用宿主的默认目录）并给出会话头的字段，不进内存。已有这个 id 时报
        /// `session/exists`。
        call "prepare" fn prepare(session_id: Option<String>, cwd: Option<String>) -> PreparedSession;
        /// 把校验过的会话放进内存，发 `session/created`（不发 `agent/created`，要驱动它用 `agents.resume`）。插件拿着它，不按
        /// 空闲卸下，直到 `release` 或插件进程退出。第一次写入时才落盘。
        call "enter" fn enter(session: PreparedSession) -> ();
        /// 等 `session/created` 发到监听者手里。不在内存里时报 `session/not-found`。
        call "announce" fn announce(session_id: String) -> ();
        /// 放开 `enter`、`fork` 拿着的会话：下一次核对时（最长约 1 分钟）卸下，有人在用时留下。
        call "release" fn release(session_id: String) -> ();
        /// 从来源的 `boundary`（含，不给时是最后一个事件）分叉出新会话并拿着它，种子只经这里带入。新会话发 `agent/created`，
        /// 挂到来源所在的工作区。错误码：`session/not-found`、`session/fork-unavailable`、`session/exists`。
        call "fork" fn fork(source: String, boundary: Option<u64>, child_session_id: Option<String>) -> AgentRef;
        /// 等这个会话已发出的 `session/event` 都到了监听者手里，再按顺序等 `session/flush` 的监听者；第一个失败的错误交回。
        /// 宿主记事件时同步落盘，结果总是 true。
        call "flush" fn flush(session_id: String) -> bool;
        /// 会话日志里的几个位置。
        call "lifecycle" fn lifecycle(session_id: String) -> SessionLifecycle;
        /// 追加一条可忽略的事件，返回记下的事件。类型只收插件记录的写法（`plugin:...`），核心事件类型报 `session/event-type-not-allowed`。
        call "append" fn append(session_id: String, event_type: String, data: Value) -> Value;
        /// 最后一个 `request/header` 的 `header`；还没有请求过时为 null。
        call "requestHeader" fn request_header(session_id: String) -> Option<Value>;
        /// 最后一个 `request/context` 的内容；还没有时为 null。
        call "requestContext" fn request_context(session_id: String) -> Option<Value>;
        /// 模型此刻看到的消息（0.12 的 `session.deriveMessages()`）：改写已生效，日志不变。投影失败时报 `session/message-projection-failed`。
        call "deriveMessages" fn derive_messages(session_id: String) -> Vec<Value>;
        /// 一条事件（v4 的行）对应的模型可见消息，改写已生效；不产生消息的事件为 null。投影失败同 `deriveMessages`。
        call "deriveEventMessage" fn derive_event_message(session_id: String, event: Value) -> Option<Value>;
        /// 登记一个事件类型的消息投影（只收 `plugin:...`，`plugin:ftai/` 留给 FtAi 自己）：派生消息时宿主经回调问插件。同一个类型只能有一项，
        /// 撤销后这种事件被忽略，消息回到原文。
        register "registerMessageProjection" fn register_message_projection(event_type: String) => callback(MessageProjectionCall) -> Vec<(u64, Value)>;
    }

    /// Agent 预设（0.12 的 `ctx.agentPresets`，SDK 2.4.0 起）：内置的 `ftai` 加插件注册的。会话建立时
    /// 定下预设（会话头的 `agentPreset`），第一轮之前可以换（记 `agent-preset/selected`），之后锁定。预设不在了的会话能看，不能接着
    /// 对话（发送与开轮报 `agent-preset/not-found`）。默认预设只由用户在设置里改。
    "agentPresets" => AgentPresetsApi as AGENT_PRESETS_API, wrapped {
        /// 名册：内置的在最前，其余按 `order`、id。
        call "list" fn list() -> AgentPresetRoster;
        /// 这个会话此刻的预设（建立时的，或第一轮之前换成的）；不在内存里时从日志读，没有这个会话时为 null。
        call "presetOf" fn preset_of(session_id: String) -> Option<String>;
        /// 第一轮之前换预设，返回换成的。开始过一轮报 `agent-preset/locked`，没有这个预设报 `agent-preset/not-found`，没有这个
        /// 会话报 `session/not-found`。已经是它时什么都不记。
        call "select" fn select(session_id: String, agent_preset: String) -> String;
        /// 注册一个预设，随这项注册撤销（插件停用、卸载时预设随之没了）。id 空、与已有的重名时报 `agent-preset/invalid`。要声明
        /// `presets.register`。
        register "register" fn register(definition: AgentPresetDefinition);
    }

    /// 只读地读用户全部的会话，含不在内存里的（0.12 的 `ctx.sessionPersistence` 的读取部分，插件进程据此另给 `sessionQuery`）。
    /// 要声明 `sessions.history`。只读：不读进内存、不取写锁，写会话照旧经 `sessions`。还没落盘的新会话不在这里。
    "sessionPersistence" => SessionPersistenceApi as SESSION_PERSISTENCE_API, wrapped {
        /// 存着的全部会话，含子 agent 的，不保证顺序；读不出的跳过。只读会话头，不读日志正文。
        call "list" fn list() -> Vec<StoredSession>;
        /// 存着的一个会话；没有时为 null。
        call "stat" fn stat(session_id: String) -> Option<StoredSession>;
        /// 读一段日志：seq 从 `offset`（不给时为 0）起最多 `length` 个（不给时到末尾），超出末尾时为空。没有这个会话时为 null，
        /// 日志读不出来时报 `session/unreadable`。
        call "read" fn read(session_id: String, offset: Option<u64>, length: Option<u64>) -> Option<StoredRead>;
    }

    /// agent 的生命周期（0.12 的 `ctx.agents`）。经这里拿到的 agent 不按空闲卸下，直到 `dispose` 或插件进程退出。`create`、
    /// `resume` 的 `env` 给模型在这个会话里跑的命令加环境变量，随持有一起撤掉。要的模型路由没有时报 `llm/provider-unavailable`，
    /// `details` 是 `{ provider, reason }`（`reason` 如 `signed-out`、`unreachable`，没说明时为 null）。
    "agents" => AgentsApi as AGENTS_API, wrapped {
        /// 建一个 agent，交出之前发 `agent/created`，监听者失败时不建。
        call "create" fn create(options: CreateAgent) -> AgentRef;
        /// 接手一个已有的会话；这个宿主进程里还没发过 `agent/created` 时在这里发，监听者失败时报错。
        call "resume" fn resume(options: ResumeAgent) -> AgentRef;
        /// 放手：停下在跑的一轮（待处理的输入留着）、放手它持有的 agent，等它们停下；没人跟随时会话在下一次核对时（最长约 1 分钟）卸下。
        call "dispose" fn dispose(session_id: String) -> ();
        /// 内存里全部的 agent，按建立的先后。
        call "list" fn list() -> Vec<AgentRef>;
        /// 没有持有者的 agent（子 agent 与插件建的带持有者的除外）。
        call "roots" fn roots() -> Vec<AgentRef>;
        /// `owner` 是这个 agent 的直接持有者。
        call "isOwnedBy" fn is_owned_by(session_id: String, owner: String) -> bool;
    }

    /// 驱动一个 agent（0.12 的 `Agent` 上的方法）：SDK 包在 agent 的句柄上。子 agent 的会话拒绝写入。
    "turn" => TurnApi as TURN_API, wrapped {
        /// 把消息放进收件箱的一张清单，`wakeup` 时唤醒驱动（这一轮已经取消时插话改排队）。
        call "send" fn send(session_id: String, message: UserMessage, target: InboxTarget, wakeup: bool) -> ();
        /// 取消在跑的这一轮或维护任务；不留待处理的输入时先清空它们。没有在跑时只清空。
        call "cancel" fn cancel(session_id: String, cause: AgentCancelCause, options: Option<CancelOptions>) -> ();
        call "status" fn status(session_id: String) -> AgentStatus;
        /// 等到没有驱动与维护任务在跑，也没有接着要跑的。
        call "whenIdle" fn when_idle(session_id: String) -> ();
        /// 这个 agent 此刻的请求配置。
        call "options" fn options(session_id: String) -> AgentOptions;
        call "inbox" fn inbox(session_id: String) -> InboxState;
        /// 同数组的 splice：负的 `start` 从末尾算，返回删掉的消息；删掉的记作丢弃。
        call "spliceInbox" fn splice_inbox(session_id: String, target: InboxTarget, start: i64, delete_count: u32, inserted: Vec<UserMessage>) -> Vec<Value>;
        /// 撤下一条（记作丢弃），返回它是否还在。
        call "removeFromInbox" fn remove_from_inbox(session_id: String, message_id: String) -> bool;
        /// 原地换掉一条，返回它是否还在。
        call "replaceInInbox" fn replace_in_inbox(session_id: String, message_id: String, message: UserMessage) -> bool;
        /// 丢弃全部待处理的输入，先插话后排队。
        call "clearInbox" fn clear_inbox(session_id: String) -> ();
        /// 占住空闲的 agent 做维护（0.12 的 `runMaintenance`）：先给一条 `started`；`agent.cancel` 时再给一条 `cancelled`。丢掉流（插件
        /// 做完、取消或插件进程退出）即放开，期间的发送排进队列，放开后接着跑。不空闲时报 `agent/busy`。
        stream "maintain" fn maintain(session_id: String) -> MaintenanceSignal;
    }

    /// 新对话的默认模型（0.12 的 `ctx.agentDefaultModel`）。
    "agentDefaultModel" => AgentDefaultModelApi as AGENT_DEFAULT_MODEL_API {
        /// 当前的默认模型；没有时为 null。
        call "currentSelection" fn current_selection() -> Option<DefaultModelSelection>;
        /// 改默认模型，新对话从此用它；模型不可用时报错。
        call "saveSelection" fn save_selection(selection: DefaultModelSelection) -> ();
    }

    /// 文件（0.12 的 `ctx.fs`）：与文件工具同一套路径解析与写入。不是权限边界（TS 插件进程本来就能读写本机文件）。
    "fs" => FsApi as FS_API, wrapped {
        /// 解析路径；相对路径按 `cwd`，不给时用宿主的默认目录。不存在的路径也能定位。
        call "resolve" fn resolve(path: String, cwd: Option<String>) -> FsResolved;
        /// 元数据；不存在时为 null。
        call "stat" fn stat(target: FsTarget) -> Option<FsInfo>;
        /// 读出整份文件，字节按 base64；超过 `maxBytes` 报 `FS_TOO_LARGE`。
        call "readBytes" fn read_bytes(target: FsTarget, max_bytes: u64) -> String;
        /// 写入整份二进制（字节按 base64）：`execution`（工具调用的 token）给出时先跑 `fs/write-intent`，本轮改动记录据此
        /// 存下原文件，沙箱按这次调用；调用已经结束或 token 不对时拒绝。不给时是插件自己的写入，按部署默认的模式围住。写入条件只看
        /// `expected`（不给即无条件），不用瀑布的结论。
        /// 在目标目录里原子发布，沿用原文件的权限，缺的父目录一并建。
        call "writeBytes" fn write_bytes(target: FsTarget, data: String, execution: Option<String>, expected: Option<FsWriteIntent>) -> FsWritten;
        /// 路径本身的元数据，不跟随最后一段的符号链接；不存在时为 null。相对路径的规则同 `resolve`。
        call "lstat" fn lstat(path: String, cwd: Option<String>) -> Option<FsPathInfo>;
        /// 读出整份 UTF-8 文本：开头的 BOM 去掉，二进制或不是合法 UTF-8 报 `FS_NOT_TEXT`，超过 10 MiB 报 `FS_TOO_LARGE`。
        call "readText" fn read_text(target: FsTarget) -> String;
        /// 从字节偏移 `offset` 读一块文本，判断规则同 `readText`，没有大小上限：SDK 的 `streamText` 逐块调用，调用方不要下一块时
        /// 宿主不多读。不完整的 UTF-8 留给下一块。
        call "readTextChunk" fn read_text_chunk(target: FsTarget, offset: u64) -> FsTextChunk;
        /// 按偏移读一段原始字节（base64）：文件在这一段里结束时短一些，`offset` 在文件末尾之后时为空。`length` 超过 10 MiB 报 `FS_TOO_LARGE`。
        call "readByteRange" fn read_byte_range(target: FsTarget, offset: u64, length: u64) -> String;
        /// 列目录的直接子项，不读内容，不保证顺序（SDK 按名字排）。超过 10000 项报 `FS_TOO_LARGE`。
        call "listDir" fn list_dir(target: FsTarget) -> Vec<FsDirEntry>;
        /// 按字面替换编辑。`execution`（工具调用的 token）给出时先跑 `fs/edit-intent`、核对它的结论，沙箱按这次调用，改完发
        /// `fs/observed`；调用已经结束或 token 不对时拒绝。不给时是插件自己的改动，不问瀑布，按部署默认的模式围住（同 `sandboxPolicy.resolve()` 不给会话时）。
        /// `expected` 是调用方要求的版本，与瀑布的结论都要满足。
        call "editText" fn edit_text(target: FsTarget, edit: FsEditRequest, execution: Option<String>, expected: Option<String>) -> FsEditOutcome;
    }

    /// 监听文件变化（SDK 的 `ctx.fs.watch`）。不是单独的 `ctx` 服务：实现在文件插件里，不属于 Agent 核心的文件服务。
    "fsWatch" => FsWatchApi as FS_WATCH_API, wrapped {
        /// 监听一个绝对路径：文件只报它自己，目录报直接子项，不存在的路径等它出现。先给一条 `ready`，200ms 内的变化合并成一条
        /// `changed`。丢掉流即停止。
        stream "watch" fn watch(path: String) -> FsWatchFrame;
    }

    /// 附件（0.12 的 `ctx.attachments`）。
    "attachments" => AttachmentsApi as ATTACHMENTS_API, wrapped {
        /// 图片准入的上限。宿主里是常量。
        call "imageLimits" fn image_limits() -> ImageAttachmentLimits;
        /// 只校验一张图片，不存（0.12 的 `validateImage`）：准入与规范化同 `saveImage`。
        call "validateImage" fn validate_image(image: ImageUpload) -> ();
        /// 存一批图片，同 0.12 的 `saveImages`：先整批检查，全部准入、规范化通过才写入；结论与输入同序。
        call "saveImages" fn save_images(images: Vec<ImageUpload>) -> Vec<ImageRef>;
        /// 存一张图片（0.12 的 `saveImage`）：不做整批的检查。
        call "saveImage" fn save_image(image: ImageUpload) -> ImageRef;
        /// 读出一张图片并核对（base64）：摘要、格式、尺寸与字节数都与引用一致。
        call "readImage" fn read_image(image: ImageRef) -> String;
        /// 图片对象在宿主上的绝对路径，不读对象。
        call "imageHostPath" fn image_host_path(image: ImageRef) -> String;
        /// 一张图片按 `target` 的请求版本（0.12 的 `readImageRequest`），与模型请求共用缓存。
        call "readImageRequest" fn read_image_request(image: ImageRef, target: ImageRequestTarget) -> RequestImageVersion;
        /// 原样存下一个文件（0.12 的 `saveFile`、`admitEncodedFile`），不限大小。
        call "saveFile" fn save_file(file: FileUpload) -> FileRef;
        /// 分块上传一个文件（SDK 的 `saveFileStream`）：先给一条 `started` 带上传编号，之后 `appendFile` 逐块追加、`finishFile` 结束，
        /// 存好后给一条 `saved`。流被丢掉（插件中止、插件进程退出）或两块之间超过 5 分钟没有新块时上传失败，暂存文件删除，不留下半个附件。
        stream "uploadFile" fn upload_file(name: Option<String>) -> FileUploadFrame;
        /// 追加一块（base64）。宿主写不过来时等。
        call "appendFile" fn append_file(upload: String, data: String) -> ();
        /// 不再有新块；结果由 `uploadFile` 的流给出。
        call "finishFile" fn finish_file(upload: String) -> ();
        /// 从 `offset` 读一块存下的文件（最多 64 KiB，base64），读完时为空。SDK 的 `readFileStream` 逐块调用并核对摘要。
        call "readFileChunk" fn read_file_chunk(file: FileRef, offset: u64) -> String;
        /// 文件在宿主上的绝对路径（以文件名结尾），不读对象。
        call "fileHostPath" fn file_host_path(file: FileRef) -> String;
    }

    /// 模型（0.12 的 `ctx.llm`）：注册模型路由、按 id 取模型信息、插件直接调用模型。
    "llm" => LlmApi as LLM_API, wrapped {
        /// 注册一条路由（0.12 的 `registerAdapter`）：一个 provider 与它的模型清单，每次请求经回调向插件取地址与凭据，回调的载荷是
        /// provider 名。清单变了就撤销旧的注册、再注册一次。
        register "registerRoute" fn register_route(route: RouteDeclaration) => callback(String) -> RouteCredentials;
        /// 注册自带流式实现的路由（0.12 的 `registerAdapter`）：插件自己发 HTTP，回调逐块给出 v4 的 StreamChunk，宿主核对形状。
        /// `token` 是插件进程生成的，`replaceAdapterRoutes` 据此找到这项注册。
        register "registerAdapter" fn register_adapter(token: String, routes: Vec<RouteDeclaration>) => callback(LlmStreamRequest) -> Value;
        /// 整体替换这项注册的路由，适配器不变：校验不过（`DUPLICATE_ADAPTER`、`INVALID_ADAPTER`）时原样不动，注册已撤销时报
        /// `REGISTRATION_DISPOSED`。
        call "replaceAdapterRoutes" fn replace_adapter_routes(token: String, routes: Vec<RouteDeclaration>) -> ();
        /// 注册了的路由，按模型目录的顺序。后台服务刚启动、账号的模型清单还在第一次加载时先等它，最多 10 秒。
        call "listProviders" fn list_providers() -> Vec<LlmProviderInfo>;
        /// 一条路由的模型，藏起来的不列；没有这个 provider 报 `NO_ADAPTER`。路由还没有、第一次加载还没完时先等，同 `listProviders`。
        call "listModels" fn list_models(provider: String) -> Vec<LlmModelInfo>;
        /// 声明可以经配置启用的 provider，随注册撤销。空的、字段不对报 `INVALID_DIRECTORY`，已被声明报 `DUPLICATE_DIRECTORY`。
        register "registerConfigurableProviders" fn register_configurable_providers(token: String, entries: Vec<LlmConfigurableProvider>);
        /// 整体替换这项声明；校验不过时原样不动，可以换成空的。
        call "replaceConfigurableProviders" fn replace_configurable_providers(token: String, entries: Vec<LlmConfigurableProvider>) -> ();
        /// 声明了的 provider，按声明的顺序。
        call "listConfigurableProviders" fn list_configurable_providers() -> Vec<LlmConfigurableProvider>;
        /// 按设置命名空间注册模型发现，回调问一个端点；同一命名空间已注册报 `DUPLICATE_DISCOVERY`。
        register "registerModelDiscovery" fn register_model_discovery(settings_ns: String) => callback(LlmModelDiscoveryRequest) -> Vec<LlmDiscoveredModel>;
        /// 问一个草稿端点有哪些模型，结果按 id 去重。没有注册报 `NO_DISCOVERY`，`provider` 与 `baseURL` 都没有报 `INVALID_DISCOVERY`。
        call "discoverModels" fn discover_models(settings_ns: String, request: LlmModelDiscoveryRequest) -> Vec<LlmDiscoveredModel>;
        /// 路由的重试策略；没有这个 provider 报 `NO_ADAPTER`。
        call "providerRetryPolicy" fn provider_retry_policy(provider: String) -> ResolvedRetryPolicy;
        /// 路由给这个模型声明的图片定价；没有这条路由或没有声明时为 null。
        call "imageRequestPricing" fn image_request_pricing(provider: String, model: String) -> Option<LlmImageRequestPricing>;
        /// 文件附件进请求时的文本，与派发时用的相同。
        call "fileRequestText" fn file_request_text(file: UserFile) -> String;
        /// 按模型校验配置、补上路由的默认值（输出上限、推理档位），与 `stream` 共用同一份规则。
        call "resolveCallConfig" fn resolve_call_config(config: LlmCallConfig) -> LlmCallConfig;
        /// `prepareCall` 的第一步：钉住路由的注册快照。句柄是一个 id，不带凭据。
        call "bindCall" fn bind_call(provider: String, model: String) -> BoundCall;
        /// `prepareCall` 的第二步：按钉住的快照校验配置、补上默认值。
        call "configureBoundCall" fn configure_bound_call(id: String, config: LlmCallConfig) -> PreparedCallInfo;
        /// 经钉住的快照派发一次，只能一次：凭据这时才向注册方取。配置对不上或句柄失效时唯一的一块是 `INVALID_PREPARED_CALL` 的 finish。
        stream "streamPrepared" fn stream_prepared(id: String, request: GenerateRequest) -> Value;
        /// 按 id 取模型信息：没有这个 provider 报 `NO_ADAPTER`，有 provider 没有这个模型报 `UNKNOWN_MODEL`。
        call "resolveModelInfo" fn resolve_model_info(provider: String, model: String) -> LlmModelInfo;
        /// 直接调用模型：逐条给出会话格式 v4 的 StreamChunk，最后两条是 usage 与 finish；失败也是 finish（`reason.kind` 为
        /// `error`，带 `failure.code`）。不重试。
        stream "stream" fn stream(request: GenerateRequest) -> Value;
    }

    /// FtAi 账号（0.12 写法里的 `ctx.ftaiAccount`）：以登录身份访问 FTAI 服务端的唯一出口，登录令牌不出宿主。只给一方插件。
    "ftaiAccount" => FtaiAccountApi as FTAI_ACCOUNT_API, internal {
        /// 当前登录的 FtAi 用户 id，未登录时为 null。宿主启动时先等保存的登录恢复完，不把「还没恢复」当成未登录。
        call "currentUserId" fn current_user_id() -> Option<String>;
        /// 当前登录主体是不是内部公司（内部员工）；未登录时为否。同 `currentUserId`，先等登录恢复完。
        call "currentUserInternal" fn current_user_internal() -> bool;
        /// 向 FTAI 服务端发一个请求（`path` 以 `/` 开头）：登录时带登录头，未登录或 `anonymous` 时不带。状态码由调用方按各自的
        /// 接口处理；服务端不可达或超时时失败。
        call "request" fn request(path: String, init: FtaiRequest) -> FtaiResponse;
        /// 文档识别（OCR）用的模型；当前账号没有可用的识别模型时为 null。
        call "ocrModel" fn ocr_model() -> Option<ModelRef>;
    }

    /// 出网代理（0.12 写法里的 `ctx.ftaiNetwork`）：插件进程里自己握手的连接按设置页的代理出网。只给一方插件。
    "ftaiNetwork" => FtaiNetworkApi as FTAI_NETWORK_API, internal {
        /// 到 `url`（`ws:`、`wss:`、`http:`、`https:`）按当前设置该走代理时给出本机隧道代理的票，直连时为 null（插件自己连）。
        call "tunnel" fn tunnel(url: String) -> Option<FtaiTunnel>;
    }

    /// 导出会话日志（0.12 的 `session-log-export` 包），换掉自己起的会话标题，与删掉自己建的会话。只给一方插件。
    "sessionLog" => SessionLogApi as SESSION_LOG_API, internal {
        /// 会话日志的规范 JSONL 正文（会话头与事件各一行，同 0.12 的会话导出），从磁盘现读；没有这个会话时为 null。
        call "read" fn read(session_id: String) -> Option<String>;
        /// 会话此刻的标题还是 `expected` 时换成 `title`，返回换了没有：插件给自己建的会话换标题，用户改过的不覆盖。没有这个会话时
        /// 为 false；`title` 规整后没有可见字符时报 `session/title-invalid`。
        call "retitle" fn retitle(session_id: String, expected: String, title: String) -> bool;
        /// 永久删除插件自己建的会话，先停下它的工作（同界面的删除，会发 `session/deleted`）。没有这个会话时直接返回。
        call "delete" fn delete(session_id: String) -> ();
    }

    /// 插件登记的 MCP 服务器（0.12 写法里的 `ctx.ftaiMcp.provideServer`），如经 FtAi 后端转发、要带登录身份的 MCP。
    /// 只给一方插件。登记归属于调用方插件（用户对它的审批按插件名存），只能调自己登记的服务器。
    "ftaiMcp" => FtaiMcpApi as FTAI_MCP_API, internal {
        /// 登记一个服务器，校验同 `mcp.json` 里的服务器；同一插件下名字不能重复。配置只在内存里，请求头里可以放令牌。
        /// 模型看到的工具名是 `mcp__<名字>__<工具>`，开放哪些由配置的 `enabled_tools` / `disabled_tools` 决定。要换配置就
        /// 撤销再登记；撤销登记即停掉服务器。
        register "provideServer" fn provide_server(name: String, config: Value);
        /// 登记一个经 FTAI 服务端转发的服务器：地址是 FTAI 服务端地址接上 `path`（以 `/` 开头），宿主按登记时的登录身份带上
        /// 登录头，令牌不出宿主；配置里不写 `url`。没登录时失败（`ftai-account/signed-out`）。换人或退出
        /// （`ftai-account/user-changed`）后要撤销再登记。其余同 `provideServer`。
        register "provideFtaiServer" fn provide_ftai_server(name: String, path: String, config: Value);
        /// 直接调本插件登记的服务器的工具：不经审批、不进对话，不受开放给模型的工具名单限制；服务器还在首次连接时先等它结束。
        /// 结论是 MCP 的 CallToolResult（`isError` 原样交回）。没有这项登记或没连上时失败（`ftai-mcp/server-unavailable`）。
        call "callProvidedTool" fn call_provided_tool(name: String, tool: String, args: Value) -> Value;
    }

    /// 审批（0.12 的 `ctx.approval`）：读与切换会话的审批策略，工具执行中途申请批准。
    "approval" => ApprovalApi as APPROVAL_API, wrapped {
        /// 部署默认的审批策略。
        call "config" fn config() -> ApprovalConfig;
        /// 会话记下的审批策略，不套默认；没有记录时为 null。没有这个会话报 `agent/session-not-found`。
        call "overrideOf" fn override_of(session_id: String) -> Option<ApprovalPolicy>;
        /// 切换会话的审批策略，给模型一条通知，排进下一步、不唤醒。与生效的策略相同时不写。要声明 `permissions.set`。记下调用方插件；
        /// 子 agent 的会话报 `agent/subagent-session`。
        call "setPolicy" fn set_policy(session_id: String, policy: ApprovalPolicy) -> ();
        /// 为 `execution`（进行中的工具调用的 token）申请一次批准，记下 `approval/asked` 与 `approval/decided`。
        /// `reason` 记在 asked 里，`displayReason` 只给界面（`{en, zh-CN, …}`）。审批策略是 never 或「替我审批」的会话直接拒绝、
        /// 不弹卡；其余经 `approval/request` 作答，没有应答时是 `unavailable`；这一轮被取消时是 `cancelled`。调用已经结束或 token 不对时报错。
        call "request" fn request(execution: String, reason: Option<String>, display_reason: Option<Value>) -> ApprovalOutcome;
    }

    /// 应用托管的 worktree（同界面的 `ftaiWorktree.*`，建在宿主数据目录的 `worktrees` 下）。只给一方插件。
    "ftaiWorktrees" => FtaiWorktreesApi as FTAI_WORKTREES_API, internal {
        /// 在 `projectPath` 所在仓库上建一个托管 worktree 与新分支 `branch`，起点是仓库的默认分支（`origin/HEAD`，没有时依次找
        /// origin/main、origin/master、main、master、trunk；都没有时用当前提交）。不联网。分支已存在报
        /// `ftai-worktree/branch-exists`，分支名不合法报 `ftai-worktree/branch-invalid`，其余失败报 `ftai-worktree/create-failed`。
        call "create" fn create(project_path: String, branch: String) -> FtaiWorktree;
        /// 删掉托管 worktree 与它的分支；`force` 时有未提交改动也删。有改动又没给 `force` 报 `ftai-worktree/dirty`，其余失败报
        /// `ftai-worktree/remove-failed`。
        call "remove" fn remove(project_path: String, worktree_path: String, branch: String, force: bool) -> ();
    }

    /// 服务端配置中心按账号下发的模型，配置值与新会话的默认模型同一写法。只给一方插件。
    "ftaiConfiguredModels" => FtaiConfiguredModelsApi as FTAI_CONFIGURED_MODELS_API, internal {
        /// 配置项 `key` 给当前账号所用路由的模型：FTAI 路由取 `external_model_id`，其余路由由接管该账号的扩展解析。
        /// 没登录、拉取失败、没有这项或留空，或者那个模型不在这条路由当前的清单里时为 null。每次现取，不缓存。
        call "get" fn get(key: String) -> Option<ModelRef>;
    }

    /// 本机聊天归档（只读）。宿主只声明接口：由读本机聊天记录的插件在归档可读时提供，没有提供方时不可用。只给一方插件。
    "ftaiMessageArchive" => FtaiMessageArchiveApi as FTAI_MESSAGE_ARCHIVE_API, internal {
        /// 发送时间不早于 `since`（Unix 秒）的消息：与我相关的、我自己发的，以及 `groups`（会话 id）里的全部消息，按发送时间
        /// 从早到晚，一次最多 200 条。还认不出本人时报 `me-unknown`，没有归档时报 `archive-empty`，无权读时报 `forbidden`，
        /// 其余读不出报 `archive-unreadable`。
        call "messagesSince" fn messages_since(since: i64, groups: Vec<String>) -> ArchivedMessages;
        /// 归档里的群（不含单聊），最近有消息的在前。错误码同 `messagesSince`。
        call "conversations" fn conversations() -> Vec<ArchivedConversation>;
    }

    /// 本机个人聊天归档（只读），方法、类型与错误码都同 `ftaiMessageArchive`。一个服务名同时只能有一个提供方，个人聊天与工作聊天的
    /// 归档可能同时在，所以各用一个名字。没有提供方时不可用。只给一方插件。
    "ftaiPersonalMessageArchive" => FtaiPersonalMessageArchiveApi as FTAI_PERSONAL_MESSAGE_ARCHIVE_API, internal {
        /// 同 `ftaiMessageArchive.messagesSince`。
        call "messagesSince" fn messages_since(since: i64, groups: Vec<String>) -> ArchivedMessages;
        /// 同 `ftaiMessageArchive.conversations`。
        call "conversations" fn conversations() -> Vec<ArchivedConversation>;
    }

    /// 消息来源（SDK 的 `ctx.messageFeeds`）：插件把自己掌握的消息交给收来源的插件（主动助理）。没有插件收时不可用。外部应用的
    /// 进程里不提供。
    "messageFeeds" => MessageFeedsApi as MESSAGE_FEEDS_API, wrapped {
        /// 登记一个来源，随这项注册撤销。id 不合法、已被占用、留给收来源的插件时报 `message-feeds/invalid-id`、
        /// `message-feeds/duplicate`、`message-feeds/reserved`。
        register "register" fn register(feed: MessageFeedDeclaration) => callback(MessageFeedCall) -> Value;
    }

    /// 收消息来源。只给一方插件。
    "messageFeedRegistry" => MessageFeedRegistryApi as MESSAGE_FEED_REGISTRY_API, internal {
        /// 开始收来源：`messageFeeds` 随这项注册提供、撤销，同时只能有一处在收。先收到一次当前的全部来源，之后每次增减再收到一次。
        register "open" fn open(reserved: ReservedFeedIds) => callback(Vec<MessageFeedEntry>) -> ();
        /// 让来源读一轮，结论是来源给的，形状不保证。来源已撤销时报 `message-feeds/gone`，5 分钟没有答复时报 `message-feeds/timeout`。
        call "poll" fn poll(feed: u64, cursor: Value, options: BTreeMap<String, Vec<String>>) -> Value;
        /// 从时间 `at`（毫秒）读起的游标，30 秒没有答复时报 `message-feeds/timeout`。
        call "since" fn since(feed: u64, at: f64) -> Value;
        /// 选项 `key` 的候选，超时同 `since`。
        call "choices" fn choices(feed: u64, key: String) -> Value;
    }

    /// 能力包（0.12 写法里的 `ctx.ftaiPacks`）。只给一方插件。
    "ftaiPacks" => FtaiPacksApi as FTAI_PACKS_API, internal {
        /// 这个能力包开着（同 0.12 只看开关、不看装没装）。还没读过能力包时为否，第一次读完会发 `ftai-packs/changed`。
        call "isEnabled" fn is_enabled(id: String) -> bool;
    }

    /// 会话的工作目录（0.12 的 `ctx.workingDirectory`），与界面切换目录同一条路径。可以操作任意会话。错误码同界面：会话不存在或写不了
    /// 时 `ftai-sessions/not-live`，目录不对时 `ftai-sessions/invalid-directory`。
    "workingDirectory" => WorkingDirectoryApi as WORKING_DIRECTORY_API {
        /// 当前目录，不做 IO。
        call "get" fn get(session_id: String) -> String;
        /// 确认当前目录还在并返回它；不在了时退回会话的项目目录并告诉模型。
        call "ensure" fn ensure(session_id: String) -> String;
        /// 换目录，返回真实路径：相对路径按当前目录解析，必须是已有的目录。写进会话并告诉模型，已经在跑的命令留在原来的目录。
        call "set" fn set(session_id: String, path: String) -> String;
        /// 没有指定目录的会话用的默认目录。
        call "defaultDirectory" fn default_directory() -> String;
    }

    /// 工作区登记（0.12 的 `ctx.workspaceRegistry`），与界面同一份登记、同一条路径。
    "workspaceRegistry" => WorkspaceRegistryApi as WORKSPACE_REGISTRY_API, wrapped {
        /// 为已有的目录登记工作区，或取回已登记的同一目录（按真实路径）。`title` 只在新建时用，不给时取目录名。路径不对时报
        /// `workspace/invalid-path`。
        call "create" fn create(path: String, title: Option<String>) -> Workspace;
        call "get" fn get(id: String) -> Option<Workspace>;
        /// 按显示顺序。
        call "list" fn list() -> Vec<Workspace>;
        /// 撤销登记，目录与会话日志都不动；不认识的 id 返回 false。
        call "delete" fn delete(id: String) -> bool;
        /// 在显示顺序里移动：给了锚点就放到它前面，不给就放到最后。返回整个顺序。没有这个工作区或锚点时报 `workspace/order-invalid`，
        /// 说明就是那个 id。
        call "insertBefore" fn insert_before(id: String, before: Option<String>) -> Vec<String>;
        /// 归档，同时取消置顶：不带 `stopActivity` 时先问 `workspace/session-activity`，有工作就什么都不写、返回这些工作；带上时先写
        /// 归档，再发 `workspace/session-stop`。已归档的直接返回空。没有这个会话时报 `session/not-found`。
        call "archiveSession" fn archive_session(session_id: String, stop_activity: bool) -> Vec<SessionActivity>;
        call "unarchiveSession" fn unarchive_session(session_id: String) -> ();
        /// 置顶，排到最前。已归档的报 `workspace/session-archived`，没有这个会话时报 `session/not-found`。
        call "pinSession" fn pin_session(session_id: String) -> ();
        call "unpinSession" fn unpin_session(session_id: String) -> ();
        /// 按真实路径找工作区；路径不存在时报 `workspace/invalid-path`，目录没有登记时为 null。不写登记。
        call "resolveByPath" fn resolve_by_path(path: String) -> Option<Workspace>;
        /// 归档集，按归档的先后。
        call "archivedSessionIds" fn archived_session_ids() -> Vec<String>;
        /// 置顶集，最近置顶的在前。
        call "pinnedSessionIds" fn pinned_session_ids() -> Vec<String>;
    }

    /// 会话的 Goal（0.12 的 `ctx.goals`），与界面同一条路径。错误码同 0.12 的 `GoalErrorCode`。可以操作任意会话，只有 `create` 拒绝子 agent 的会话。
    "goals" => GoalsApi as GOALS_API, wrapped {
        /// 当前的 Goal；没有 Goal 或没有这个会话时为 null。
        call "get" fn get(session_id: String) -> Option<GoalView>;
        /// 创建并激活，会话空闲时随即开始第一轮（同界面）。已完成的 Goal 可以被取代，其余阶段的报 `GOAL_ALREADY_EXISTS`。
        call "create" fn create(session_id: String, request: GoalCreateRequest) -> GoalView;
        /// 改目标和（或）轮数上限，阶段不变；激活着的 Goal 随即接着排轮次。
        call "edit" fn edit(session_id: String, at: GoalRef, request: GoalEditRequest) -> GoalView;
        /// 暂停并解除激活，停下正在跑的这一轮（不论是不是 Goal 的一轮，同界面）。
        call "pause" fn pause(session_id: String, at: GoalRef) -> GoalView;
        /// 继续暂停或受阻的 Goal，或重新激活进行中但未激活的，会话空闲时随即开始下一轮。
        call "resume" fn resume(session_id: String, at: GoalRef) -> GoalView;
        /// 标记完成并解除激活，不停下正在跑的这一轮。
        call "complete" fn complete(session_id: String, at: GoalRef) -> GoalView;
        /// 标记受阻并解除激活，不停下正在跑的这一轮。
        call "block" fn block(session_id: String, at: GoalRef, reason: GoalBlockReason) -> GoalView;
        /// 清除并解除激活，不停下正在跑的这一轮。返回清除的标记，修订号比清除的那个大一。
        call "clear" fn clear(session_id: String, at: GoalRef) -> GoalRef;
        /// 只解除激活，不改阶段与修订，排着的一轮撤下。没有当前的 Goal 时为 null。
        call "disarm" fn disarm(session_id: String) -> Option<GoalView>;
    }

    /// 已安排的任务（0.12 的 `ctx.schedule`），与界面同一条路径。任务是宿主级的：可以往任意会话排任务，`catalog` 能看全部会话的。
    /// 请求与结果按 JSON 传，类型在 SDK 里，由定时插件的边界类型生成。输入不合规时错误码同 0.12 的 `ScheduleInputError`。
    "schedule" => ScheduleApi as SCHEDULE_API, wrapped {
        /// 建一个绑定到会话的任务，不打开会话。
        call "create" fn create(session_id: String, request: Value) -> Value;
        /// 会话里进行中的任务，按存储顺序。
        call "list" fn list(session_id: String) -> Value;
        /// 全部任务（各种状态）连同绑定的会话。
        call "catalog" fn catalog() -> Value;
        /// 发送记录的一页，从新到旧。
        call "history" fn history(request: Value) -> Value;
        /// 删除一个任务，已经排进会话的消息不动。
        call "delete" fn delete(request: Value) -> Value;
        /// 先核对再修改：给出的名字、指令与时间替换原来的。
        call "update" fn update(request: Value) -> Value;
    }

    /// 上下文压缩（0.12 的 `ctx.compaction`）。调用方中止时压缩收到取消，照常写下带错误的 `compaction/end`。失败的错误码是
    /// `compaction/busy`、`compaction/cancelled`、`compaction/changed`、`compaction/summary`、`compaction/commit`。
    "compaction" => CompactionApi as COMPACTION_API, wrapped {
        /// 会话空闲时压缩一次，阈值以下也压（同手动压缩）：期间的发送排进队列，结束后接着跑。没有可压的历史时为 null。
        /// `sourceCommandId` 记进压缩事件；这里不写命令事件。
        call "compactNow" fn compact_now(session_id: String, source_command_id: Option<String>) -> Option<CompactionResult>;
        /// 按触发原因判断要不要压缩（同每步开始前的压力与超窗恢复），没有压缩时为 null。真的要摘要时要在进行中的一轮里。
        call "compactIfNeeded" fn compact_if_needed(session_id: String, trigger: CompactionTrigger) -> Option<CompactionResult>;
    }

    /// 子 agent（0.12 的 `ctx.subagents`）：与委派工具同一条路径，深度、并发上限、权限与审批都一样。提供者固定为 `spawn`、`fork`。
    "subagents" => SubagentsApi as SUBAGENTS_API, wrapped {
        /// 提供者的名字。
        call "list" fn list() -> Vec<String>;
        /// 在任意父会话下起一个子 agent：先给一条 `started`，子 agent 结算时给 `settled`，之后流结束。丢掉流不影响子 agent。
        /// 失败码：`NO_PROVIDER`、`DUPLICATE_CHILD`、`ACTIVATION_LIMIT_REACHED`、`ACTIVATION_CLOSING`、`SUBAGENT_DEPTH`、
        /// `agent/session-not-found`、`agent/session-archived`。
        stream "startActivation" fn start_activation(spec: SubagentActivationRequest) -> SubagentActivationFrame;
        /// 停下并放开这一段常驻（0.12 的 `activation.dispose`）：`runId` 对不上（已经结算、后来又续上了）时什么也不做。结算之后才答复。
        call "disposeActivation" fn dispose_activation(child_id: String, run_id: String) -> ();
        /// 发消息给直接的子 agent（不常驻时按描述符冷恢复），或常驻的子 agent 发给直接的父 agent。返回消息 id。
        /// 失败码：`UNAUTHORIZED`、`NOT_RESUMABLE`、`PARENT_UNAVAILABLE`、`ACTIVATION_LIMIT_REACHED`、`ACTIVATION_CLOSING`。
        call "sendMessage" fn send_message(sender: String, target: String, content: Vec<UserContent>) -> String;
        /// 打断一个常驻的子 agent 当前的这一轮：队列留着，它的子 agent 继续跑；不常驻时什么也不做。权限不对时报 `UNAUTHORIZED`。
        call "interrupt" fn interrupt(target: String, authority: SubagentInterruptAuthority) -> ();
        /// 这个会话记下的直接的子 agent，按记下的先后，不含分叉继承的。没有这个会话时报 `agent/session-not-found`。
        call "listChildren" fn list_children(parent: String) -> Vec<SubagentCatalogEntry>;
        /// 这个会话下面整棵树，前序。读不出来的分支给一行 `diagnostic`。没有这个会话时报 `agent/session-not-found`。
        call "listDescendants" fn list_descendants(root: String) -> Vec<SubagentDescendantEntry>;
        /// 等这个会话下面在进展的子孙停下，不取消它们；停着等下一次唤醒的不等。结论是有没有等过。
        call "waitForChildren" fn wait_for_children(parent: String) -> bool;
    }

    /// 后台任务（0.12 的 `ctx.jobs`）。工作跑在插件进程里，宿主登记任务、发控制信号；`caller` 是读取方的会话，同 0.12：归属会话的
    /// 任务只有那个会话读得到，不给 `caller` 时只看得到不归属会话的。
    "jobs" => JobsApi as JOBS_API, wrapped {
        /// 留下一个任务：先给一条 `started` 带 id，`commit` 之后才可见；之后每次有人要它停下给一条 `cancel`，任务结束时流结束。
        /// `commit` 之前丢掉流时什么也不留；之后丢掉流（插件进程退出）时任务按失败结束。每个插件同时最多 10 个，超出时报
        /// `job/limit-reached`；归属的会话不存在时报 `agent/session-not-found`。
        stream "start" fn start(declaration: JobDeclaration) -> JobControl;
        /// 任务登记完成，从此可见；之前写下的输出与进度随之可见。只有开始它的插件能调用（`append`、`updateProgress`、`reportSpill`、
        /// `finish` 同样），别的插件报 `job/not-producer`。
        call "commit" fn commit(id: String) -> ();
        /// 追加一段输出（空的丢掉）。结束之后的写入丢掉。到达即生效，不用等答复。
        call "append" fn append(id: String, text: String, options: Option<JobAppendOptions>) -> ();
        /// 换掉进度行。结束之后的写入丢掉。
        call "updateProgress" fn update_progress(id: String, line: String) -> ();
        /// 每个输出来源现在存着完整输出的文件，按来源顺序，没有时为 null。
        call "reportSpill" fn report_spill(id: String, paths: Vec<Option<String>>) -> ();
        /// 给出结局。第一次算数，之后的忽略；不是终态报 `invalid_params`。
        call "finish" fn finish(id: String, outcome: JobOutcome) -> ();
        /// 看得到的任务，按登记的先后。
        call "list" fn list(caller: Option<String>) -> Vec<JobView>;
        /// 没有这个任务报 `job/not-found`，归属别的会话报 `job/foreign`（`read`、`readAt`、`kill`、`wait`、`remove` 同样）。
        call "get" fn get(id: String, caller: Option<String>) -> JobView;
        /// 消费式读取：给上次读到之后的，结束后第一次读取带上结果。
        call "read" fn read(id: String, caller: Option<String>) -> JobRead;
        /// 从字节偏移 `from` 读留着的输出，不影响消费式读取的位置。
        call "readAt" fn read_at(id: String, from: u64, caller: Option<String>) -> JobOutputRead;
        /// 请求停下；结束后的状态说明带上 `reason`。
        call "kill" fn kill(id: String, caller: Option<String>, reason: Option<String>) -> KillOutcome;
        /// 等到结束或过了 `timeoutMs`（到时任务照常在跑），返回那时的快照。
        call "wait" fn wait(id: String, timeout_ms: f64, caller: Option<String>) -> JobView;
        /// 移除一个已经结束的任务；还没结束时报 `job/still-running`。
        call "remove" fn remove(id: String, caller: Option<String>) -> ();
        /// 任务的事件。`owner` 给出时只给这个会话的与不归属会话的任务。丢掉流即退订。
        stream "events" fn events(owner: Option<String>) -> JobEvent;
    }

    /// 向用户提问（0.12 的 `ctx.userQuestions`），与模型的 `ask_user_question` 同一条路：先过 `user-questions/request`，最后到界面的卡片。
    "userQuestions" => UserQuestionsApi as USER_QUESTIONS_API, wrapped {
        /// 提问并等回答，给出一条就结束。丢掉流（插件中止或插件进程退出）时提问撤回。错误码：`EMPTY_QUESTIONS`、`BAD_INTENT`、
        /// `CALLER_NOT_LIVE`、`DELEGATED_CALLER`、`ASK_CANCELLED`（用户关掉了）、`NO_PROVIDER`（没有人应答）。
        stream "ask" fn ask(request: QuestionRequest) -> AnswerBatch;
        /// 回答一个正在等待的提问，界面的卡片撤回。这个提问不在等了时为 false；没有逐个回答每个问题时报 `BAD_ANSWER`。
        call "answer" fn answer(session_id: String, call_id: String, answer: AnswerBatch) -> bool;
    }

    /// 抓取（0.12 的 `ctx.web.fetch`），与 `web_fetch` 工具同一套地址校验与上限；搜索在 `webSearch`。
    "web" => WebApi as WEB_API, wrapped {
        /// 抓一个地址。非 2xx 也是结果；失败的错误码同 `web_fetch`（`WEB_*`）。
        call "fetch" fn fetch(request: WebFetchRequest) -> WebFetchResult;
    }

    /// 搜索（SDK 的 `ctx.web.search`）。不是单独的 `ctx` 服务：实现在搜索插件里，抓取在抓取插件里。
    "webSearch" => WebSearchApi as WEB_SEARCH_API, wrapped {
        /// 用当前登录的 FtAi 账号搜一次，消耗用户的额度，与 `web_search` 工具相同。没有登录时报 `WEB_PROVIDER_CREDENTIAL_MISSING`，其余失败报
        /// `WEB_PROVIDER_ERROR`。
        call "search" fn search(request: WebSearchRequest) -> WebSearchResult;
    }

    /// Skill（0.12 的 `ctx.skills`）：与模型看到的同一份，受用户的开关管。`cwd` 不给时没有项目里的。
    "skills" => SkillsApi as SKILLS_API, wrapped {
        /// 生效的 Skill，按名字排好。
        call "list" fn list(cwd: Option<String>) -> Vec<SkillSummary>;
        /// 同 `list`，另外说明这次是不是全部读到了。
        call "snapshot" fn snapshot(cwd: Option<String>) -> SkillCatalogSnapshot;
        /// 加载生效的那个同名 Skill；没有时为 null。
        call "get" fn get(name: String, cwd: Option<String>) -> Option<SkillDefinition>;
        /// 注册一个 Skill：进模型的 Skill 目录、用户的开关与管理页，随这项注册撤销。优先级在项目的之后、用户的之前。
        /// 错误码：`SKILL_INVALID`、`SKILL_DUPLICATE`（已有插件注册了同名的）。
        register "register" fn register(skill: SkillRegistration);
    }

    /// 命令表（0.12 的 `ctx.commands`）：插件给用户用的斜杠命令，界面并进输入框的斜杠建议。
    "commands" => CommandsApi as COMMANDS_API, wrapped {
        /// 注册一条命令，经回调执行。`agent` 给出时只对这个 agent 生效，盖住同名的全局命令。同一层里重名报 `COMMAND_DUPLICATE`，
        /// 名字或说明不对报 `COMMAND_INVALID`。
        register "register" fn register(agent: Option<String>, definition: CommandRegistration) => callback(CommandRun) -> CommandResult;
        /// 这个会话看得到的命令，按名字排好。
        call "list" fn list(session_id: String) -> Vec<CommandDescriptor>;
        /// 这个会话看得到的一条命令的描述，不含处理函数；没有时为 null。
        call "find" fn find(session_id: String, name: String) -> Option<CommandDescriptor>;
        /// 解析一行斜杠命令并执行，不交给模型；前后记 `command/run` 与 `command/done`。不是命令或没有这条命令时为 null。处理函数失败报
        /// `COMMAND_FAILED`；没有这个会话报 `agent/session-not-found`。
        call "execute" fn execute(session_id: String, line: String) -> Option<CommandExecution>;
    }

    /// 权限预设（0.12 的 `ctx.permissionPresets`）：读预设表与会话当前的预设，切换会话的预设。
    "permissionPresets" => PermissionPresetsApi as PERMISSION_PRESETS_API {
        /// 可以切换到的预设名，按声明顺序。
        call "names" fn names() -> Vec<String>;
        /// 预设目录。
        call "catalog" fn catalog() -> PermissionCatalog;
        /// 新会话的默认预设。
        call "defaultPreset" fn default_preset() -> String;
        /// 会话当前的预设；开关对不上任何预设时是 `custom`。没有这个会话报 `agent/session-not-found`。
        call "current" fn current(session_id: String) -> String;
        /// 预设的沙箱模式与审批策略；未知的预设报 `permission/unknown-preset`。
        call "resolve" fn resolve(name: String) -> PresetSpec;
        /// 目录里的一项，也收 `custom`；未知的预设报 `permission/unknown-preset`。
        call "optionOf" fn option_of(name: String) -> PresetOption;
        /// 切换会话的预设，与界面同一条路径，下一次工具派发起生效；记下调用方插件。要声明 `permissions.set`。任意会话都能收紧或切到别的
        /// 预设；切到完全访问还要声明 `permissions.full-access` 并经用户按插件授权（没授权时问桌面端的用户，最多等 60 秒），用户拒绝、
        /// 超时或桌面端没开时报 `permission/full-access-not-allowed`、会话不动，会话本来就是完全访问时照常。未知的预设报
        /// `permission/unknown-preset`，子 agent 的会话报 `agent/subagent-session`。
        call "set" fn set(session_id: String, name: String) -> ();
    }

    /// 沙箱策略（0.12 的 `ctx.sandboxPolicy`）：只读。写文件用 `ctx.fs`，跑命令用 `ctx.shell`，宿主围住。
    "sandboxPolicy" => SandboxPolicyApi as SANDBOX_POLICY_API, wrapped {
        /// 解析一次调用的策略：带 `execution` 时是这次工具调用定下的模式，带 `sessionId` 时是会话的，都不带时是部署默认。不收调用方传的模式。
        /// `execution` 不是进行中的调用报 `invalid_params`，两者指向不同的会话同样；没有这个会话报 `agent/session-not-found`。
        call "resolve" fn resolve(request: SandboxPolicyRequest) -> SandboxExecutionPolicy;
        /// 会话记下的沙箱模式，不套默认；没有记录时为 null。没有这个会话报 `agent/session-not-found`。
        call "overrideOf" fn override_of(session_id: String) -> Option<SandboxMode>;
        /// 部署默认的沙箱模式。
        call "defaultMode" fn default_mode() -> SandboxMode;
        /// 没有会话目录时的工作区根。
        call "workspaceRoot" fn workspace_root() -> String;
    }

    /// 把命令围进沙箱（0.12 的 `ctx.sandbox`）：只包启动参数，由调用方自己起进程。
    "sandbox" => SandboxApi as SANDBOX_API, wrapped {
        /// 包好的启动参数。完全访问与相对的工作区根报 `invalid_params`；这个平台没有可用的运行器（Windows 现状）报 `SANDBOX_UNAVAILABLE`，绝不回退成不围。
        call "confine" fn confine(argv: Vec<String>, policy: SandboxPolicy) -> ConfinedArgv;
    }

    /// 在沙箱里跑命令（0.12 的 `ctx.shell`）。不收调用方的策略：带 `execution` 时按这次工具调用定下的模式，不带时按部署默认的模式（插件自己的命令），都断网。不弹审批：带调用的在工具入口已经审过。
    /// 环境变量去掉凭据、上限 10 分钟，同核心的 bash。
    "shell" => ShellApi as SHELL_API, wrapped {
        /// 补齐工作目录、时限与到时策略。时限不是正数报 `invalid_params`，超过 10 分钟按 10 分钟。
        call "resolve" fn resolve(request: ShellCommandRequest) -> ShellCommandSpec;
        /// 起命令：先给一条 `started`，结束时给一条 `finished`。丢掉流（插件中止、停用或插件进程退出）即停下。命令规则禁止时报 `COMMAND_FORBIDDEN`，
        /// 读不了规则报 `COMMAND_RULES_UNREADABLE`，没有可用的运行器报 `SANDBOX_UNAVAILABLE`，都不起进程。
        stream "execute" fn execute(spec: ShellCommandSpec) -> ShellFrame;
        /// 读上一次读取之后的输出。命令已经结束时报 `shell/not-running`：剩下的在 `finished` 里。
        call "readOutput" fn read_output(id: String) -> ShellProcessRead;
        /// 停下命令，返回是否这次停下的；已经结束时为否。
        call "kill" fn kill(id: String) -> bool;
    }

    /// FTShare 访问令牌（见 docs/plugins/capabilities.md）。要声明危险能力 `ftshare.token`，还要用户按插件授权：插件第一次调用时问桌面端的
    /// 用户（仅允许本次、始终允许此插件、拒绝），最多等 60 秒；授权按插件与 FtAi 用户记，换用户登录时重新问。没授权、用户拒绝、超时或
    /// 桌面端没开时报 `ftshare/not-allowed`，未登录报 `ftshare/signed-out`，取令牌失败报 `ftshare/unavailable`。一方插件声明即可、不要
    /// 授权；不归属插件的调用（经 `agent.ctx`）一律 `ftshare/not-allowed`。
    "ftshare" => FtshareApi as FTSHARE_API {
        /// 当前用户的令牌，至少还有一半的有效期；同一用户与主体在一枚令牌的前一半有效期内多次调用给同一枚。
        call "accessToken" fn access_token() -> FtshareAccessToken;
    }

    /// 凭据（0.12 的 `ctx.credentials`），按插件隔离：记录与 `set`、`unset` 只在调用方插件自己的空间里；`resolve`、`describe` 先查自己的空间，
    /// 再查插件进程的启动环境，别人保管的（FtAi 里配的、别的插件存的、0.12 留下的）要先声明 `credentials.shared`（没声明时报
    /// `plugin/capability-not-declared`），再经用户在界面上允许才读得到，没允许时按没配置答。一方插件读别人保管的不要允许。隔离只在接口这一层：插件进程里的插件之间没有隔离。不归属插件的调用（经 `agent.ctx`）报 `forbidden`。
    "credentials" => CredentialsApi as CREDENTIALS_API, wrapped {
        /// 解析一个引用；没有配置或没有允许时为 null。引用名不合文法报 `invalid_params`。
        call "resolve" fn resolve(reference: String) -> Option<ResolvedCredential>;
        /// 描述一个引用，不含值；同 `resolve` 的分层与允许。
        call "describe" fn describe(reference: String) -> CredentialInfo;
        /// 存进调用方自己的空间；空值报 `invalid_params`（用 `unset`）。
        call "set" fn set(reference: String, value: String) -> ();
        /// 从调用方自己的空间删掉；本来就没有时什么也不做。
        call "unset" fn unset(reference: String) -> ();
        /// 读调用方自己的一条记录（`<scope>/<id>`）；没有时为 null。
        call "readRecord" fn read_record(key: String) -> Option<Value>;
        call "describeRecord" fn describe_record(key: String) -> CredentialRecordInfo;
        /// 调用方自己的全部记录，按地址排好。
        call "listRecords" fn list_records() -> Vec<CredentialRecordEntry>;
        /// 串行化的读—改—写：先给 `current`，等调用方以 `commitRecord` 交回（上限 30 秒，超时报 `credentials/modify-timeout`），
        /// 写下后给 `settled`。丢掉流时什么也不写。
        stream "modifyRecord" fn modify_record(key: String) -> CredentialModifyFrame;
        /// 交回 `modifyRecord` 的结论：null 表示不改。租约不是调用方的或已经过期报 `credentials/lease-expired`。
        call "commitRecord" fn commit_record(lease: String, record: Option<Value>) -> ();
        /// 删掉调用方自己的一条记录；本来就没有时什么也不做。
        call "deleteRecord" fn delete_record(key: String) -> ();
        /// 调用方读得到的凭据变了：自己空间里的写入，别人保管、它读得到的引用的写入，允许与撤销。丢掉流即退订。
        stream "updates" fn updates() -> CredentialUpdate;
    }

    /// 启停插件（0.12 的 `ctx.loader`，FtAi 没有条目树，只开放开关）。与插件页同一条路径，开关记进 `disabled.json`，重启后保持。
    "loader" => LoaderApi as LOADER_API {
        /// 交给插件进程的插件与只有界面一半的插件（含停用的）。
        call "list" fn list() -> Vec<LoaderEntry>;
        /// 启用或停用一个插件，两半连同绑在这一行上的核心插件一起。先答复再做（插件可以停自己），结果看 `list()`；没有这个插件报 `unknown_plugin`，
        /// 必达通道报 `always_on`，宿主没有插件目录报 `unmanaged`。
        call "setEnabled" fn set_enabled(name: String, enabled: bool) -> ();
    }
}

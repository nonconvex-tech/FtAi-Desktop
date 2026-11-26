//! 子 agent（`ctx.subagents`）的类型，形状同 0.12 的 `subagent`，收 agent 句柄的地方是会话 id。实现在 Agent 核心（`ftai_agent::subagent`）。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::{AgentOptions, AssistantContent, ToolFilter, UserContent};

/// 结局交给谁：`parent` 通知父会话的模型（并且返回给调用方），`caller` 只返回给调用方。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SubagentDelivery {
    Parent,
    Caller,
}

/// 任务与选项（0.12 的 `SubagentStartRequest` 去掉 `label`、`signal`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SubagentStartRequest {
    /// 父会话的 id。
    pub parent: String,
    /// 交给子 agent 的内容。
    pub prompt: Vec<UserContent>,
    /// 子 agent 的起始目录；相对路径按父会话当前的目录解析，不给时沿用父会话当前的目录。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// 盖在父会话路由上的请求配置。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_options: Option<AgentOptions>,
    /// 子 agent 委派深度的上限，只能比宿主的上限更严。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u64>,
    /// 子 agent 看得到的工具，只能在宿主收起的工具之外再收。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_filter: Option<ToolFilter>,
    /// 替换这个子 agent 的身份段。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona: Option<String>,
}

/// `subagents.startActivation` 的参数（0.12 的 `SubagentActivationSpec` 去掉 `signal`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SubagentActivationRequest {
    /// 提供者的名字：`spawn` 或 `fork`。
    pub provider: String,
    /// 显示用的短标签，记在父会话的子 agent 清单里。
    pub label: String,
    /// 指定子会话的 id；不给时生成一个，已有时报 `DUPLICATE_CHILD`。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_id: Option<String>,
    pub request: SubagentStartRequest,
    pub delivery: SubagentDelivery,
}

/// 子 agent 这一段常驻的结局（0.12 的 `SubagentResult`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SubagentResult {
    /// 最后一条内容不为空的助手回复。
    #[ts(as = "Vec<AssistantContent>")]
    pub output: Vec<Value>,
    #[ts(type = "'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'")]
    pub stop_reason: String,
}

/// `subagents.startActivation` 逐条给出的：先给这一段的标识，子 agent 结算时给结局，之后流结束。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SubagentActivationFrame {
    Started {
        #[serde(rename = "childId")]
        child_id: String,
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(rename = "runId")]
        run_id: String,
    },
    Settled {
        result: SubagentResult,
    },
}

/// 打断子 agent 的权限（0.12 的 `SubagentInterruptAuthority`）：`user` 给出直接的父会话，`ancestor` 给出祖先的会话 id。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SubagentInterruptAuthority {
    User {
        #[serde(rename = "parentSessionId")]
        parent_session_id: String,
    },
    Ancestor {
        agent: String,
    },
}

/// 父会话清单里的一个直接的子 agent（0.12 的 `SubagentCatalogEntry`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SubagentCatalogEntry {
    pub id: String,
    pub created_at: u64,
    pub mode: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// 子孙清单的一行（0.12 的 `SubagentDescendantListEntry`）：`diagnostic` 是读不出来或模式不认识的分支。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SubagentDescendantEntry {
    Child {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: String,
        depth: u64,
        mode: String,
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[ts(type = "'running' | 'inactive'")]
        activity: String,
        #[serde(rename = "hasChildren")]
        has_children: bool,
    },
    Diagnostic {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: String,
        depth: u64,
        #[ts(type = "'corrupt' | 'unsupported' | 'unavailable'")]
        reason: String,
    },
}

/// `subagent/start` 的载荷（0.12 的 `SubagentRunInfo`）：一段常驻开始。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRunInfo {
    /// 与成对的 `subagent/end` 相同。
    pub run_id: String,
    pub provider: String,
    /// 子会话的 id。
    pub id: String,
    /// 总是 true：宿主的提供者都在本进程里。
    pub local: bool,
}

/// `subagent/end` 的载荷（0.12 的 `SubagentRunEndInfo`）：这一段常驻结算了。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRunEndInfo {
    pub run_id: String,
    pub provider: String,
    pub id: String,
    pub local: bool,
    #[ts(type = "'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'")]
    pub stop_reason: String,
    /// 子 agent 最后的回复；没有时不给。
    #[ts(as = "Option<Vec<AssistantContent>>", optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_assistant_message: Option<Vec<Value>>,
}

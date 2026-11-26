//! Agent 预设给插件与界面的类型（`services!` 里 `agentPresets` 服务的参数与结论，0.12 的 `ctx.agentPresets`）。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ToolFilter;

/// 内置预设的 id：不换任何东西的 FtAi，会话头默认就写它。
pub const BUILTIN_PRESET: &str = "ftai";

/// 插件注册的一个预设（FtAi 的写法，不认 dsh 的插件行）：身份段与模型能看到哪些工具由宿主套到这个预设的会话上；注册它的插件在
/// 这个预设上做的注册（`ctx.agentPresets.register` 的 `plugins`）只对这个预设的会话生效，在插件进程里套。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentPresetDefinition {
    pub id: String,
    /// 显示的名字；不给时显示 id。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// 一句话说明这个预设做什么。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// 列表里的顺序，小的在前；不给时排在给了的后面，再按 id。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<i32>,
    /// 换掉身份段（顶层会话的；子 agent 照旧按委派给的身份）。回复语言规则不变。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona: Option<String>,
    /// 模型能看到哪些工具（同 `tools.restrict`）：不给时不收。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<ToolFilter>,
}

/// 名册里的一行（0.12 的 `AgentPresetRow`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentPresetRow {
    pub id: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<i32>,
    /// 新会话不指定预设时用它。
    pub is_default: bool,
    /// 内置的 `ftai`：名字与说明由界面按语言给。
    pub builtin: bool,
    /// 注册它的插件；内置的没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
}

/// 名册（0.12 的 `AgentPresetRoster`）：内置的在最前，其余按 `order`、id。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentPresetRoster {
    pub presets: Vec<AgentPresetRow>,
    /// 新会话不指定预设时用的：用户选的；它不在时是 `ftai`。
    pub default_id: String,
    /// 用户选的默认预设，不在名册里时也照样给出（界面据此提示「选的预设不在」）；没选过时没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_default: Option<String>,
}

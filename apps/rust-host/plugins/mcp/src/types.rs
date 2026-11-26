//! 宿主协议 `ftaiMcp.*` 上的类型（设置页与对话里的 MCP），形状同 0.12 的 `@ftai/plugin-mcp/types`。服务器配置的类型在
//! config.rs，MCP App 的在 app.rs。界面的类型由它们生成（tests/typescript.rs）。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::config::{ApprovalMode, McpServerConfigView};
use crate::connection::ServerInfo;

/// 服务器的运行状态。配置无效、连不上、需要登录都是 `failed`，原因在 `error`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum McpServerState {
    Disabled,
    Starting,
    Ready,
    Failed,
}

/// 认证方式（同旧版）：stdio 不涉及；令牌来自环境变量或请求头；已经 OAuth 登录；需要登录。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
pub enum McpAuthStatus {
    #[serde(rename = "unsupported")]
    Unsupported,
    #[serde(rename = "bearerToken")]
    BearerToken,
    #[serde(rename = "oAuth")]
    OAuth,
    #[serde(rename = "notLoggedIn")]
    NotLoggedIn,
}

/// 服务器的一个工具（只列模型能用的）。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    /// 服务器自己的工具名。
    pub name: String,
    /// 模型看到的工具名 `mcp__<服务器>__<工具>`，审批申请里的就是它。
    pub public_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    /// 生效的审批方式：工具自己的设置，其次是服务器的默认值，都没有时是 `auto`。
    pub approval_mode: ApprovalMode,
}

/// 一个服务器：配置与当前的运行情况。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
    pub name: String,
    /// 能力包自带的：所属能力包的 id。配置来自能力包、只读（`config` 是叠加了用户开关与审批之后的），能力包关着时为
    /// `disabled`。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pack: Option<String>,
    /// 插件登记的：登记它的插件 id。配置来自插件、只读，随插件停用撤销；用户只能改工具审批。界面不在 MCP 列表里列出它，
    /// 由登记它的插件自己展示。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider: Option<String>,
    /// 能力包自带或插件登记的服务器被同名的服务器盖住（用户的优先，其次插件的，能力包之间按 id 排序），不启动。只在为真时
    /// 写出（同 0.12）。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub shadowed: bool,
    pub config: McpServerConfigView,
    pub state: McpServerState,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
    pub auth_status: McpAuthStatus,
    /// 服务器在握手时报的信息；停用时不给。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub server_info: Option<ServerInfo>,
    /// 最近一次连上时同步到的工具（已按 `enabled_tools` / `disabled_tools` 过滤）。
    pub tools: Vec<McpToolInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpResource {
    pub uri: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceTemplate {
    pub uri_template: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mime_type: Option<String>,
}

/// 详情页打开时再取的资源与资源模板。
#[derive(Debug, Clone, PartialEq, Default, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceList {
    pub resources: Vec<McpResource>,
    pub resource_templates: Vec<McpResourceTemplate>,
}

/// `login` 的结果：在浏览器里打开这个地址完成授权，结果经 `watch` 的 `oauth` 事件送达。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpLoginStart {
    pub authorization_url: String,
}

/// `watch` 推送的事件。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(tag = "type")]
pub enum McpEvent {
    /// 服务器列表或状态变了：界面重新 `list`。
    #[serde(rename = "changed")]
    Changed,
    /// 某个服务器的 OAuth 登录结束；失败时 `error` 是原因。
    #[serde(rename = "oauth")]
    OAuth {
        name: String,
        success: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<String>,
    },
}

/// 审批卡片上的「本次对话内允许」与「始终允许」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum McpApprovalScope {
    Session,
    Always,
}

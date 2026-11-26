//! MCP 工具调用要不要批准，同 0.12 的 approval.ts（照旧版 `core/src/mcp_tool_call.rs` 的 `maybe_request_mcp_tool_approval`
//! 与 `requires_mcp_tool_approval`）。三种权限模式按会话的沙箱模式区分：请求批准是只读，替我审批是工作区可写（核心交审查者
//! 代答），完全访问不限制。

pub use ftai_agent::permissions::SandboxMode;
use ftai_ext::{PreToolDecision, ToolErrorInfo};
use rmcp::model::ToolAnnotations;

use crate::config::ApprovalMode;

/// 一次调用的情形。
#[derive(Debug, Clone)]
pub struct McpCall<'a> {
    /// 工具生效的审批方式。
    pub approval_mode: ApprovalMode,
    pub sandbox_mode: SandboxMode,
    /// 会话能不能询问（审批策略是 never 的会话不能，如子 Agent）。
    pub can_ask: bool,
    /// 用户已在这个会话里允许过这个工具（「本次对话内允许」）。
    pub allowed_in_session: bool,
    /// 服务器给工具的标注；是服务器自报的，只能用来少问，不能用来放过请求批准模式。
    pub annotations: Option<&'a ToolAnnotations>,
}

/// 只读与破坏性标注下要不要问（同旧版）：标了破坏性的要问；只标只读的不问；其余默认按「可能破坏、可能触及外部」处理，要问。
fn annotations_require_approval(annotations: Option<&ToolAnnotations>) -> bool {
    let destructive = annotations.and_then(|annotations| annotations.destructive_hint);
    let read_only = annotations.and_then(|annotations| annotations.read_only_hint);
    let open_world = annotations.and_then(|annotations| annotations.open_world_hint);
    if destructive == Some(true) {
        return true;
    }
    if read_only == Some(true) {
        return false;
    }
    destructive.unwrap_or(true) || open_world.unwrap_or(true)
}

/// 「问不了」时给模型的说明（同 0.12）。
pub const APPROVAL_UNAVAILABLE: &str = "This MCP tool call needs approval, but approval cannot be requested in the current permission mode, so the tool was not run.";

/// 判断一次 MCP 工具调用：放行时为 None（交给下游）；需要批准时为 ask；需要批准却问不了时为 deny（错误码同 0.12）。
pub fn mcp_approval_decision(call: &McpCall<'_>) -> Option<PreToolDecision> {
    // 用户设成「始终允许」的工具与完全访问都不问（旧版的 mcp_permission_prompt_is_auto_approved）
    if call.approval_mode == ApprovalMode::Approve
        || call.sandbox_mode == SandboxMode::DangerFullAccess
    {
        return None;
    }
    // 「本次对话内允许」只对按默认规则判断的工具记住（同旧版：设成总是询问的工具每次都问）
    if call.allowed_in_session && call.approval_mode == ApprovalMode::Auto {
        return None;
    }
    let required = call.sandbox_mode == SandboxMode::ReadOnly
        || annotations_require_approval(call.annotations);
    if !required && call.approval_mode != ApprovalMode::Prompt {
        return None;
    }
    if !call.can_ask {
        return Some(PreToolDecision::Deny {
            reason: APPROVAL_UNAVAILABLE.into(),
            info: Some(ToolErrorInfo::new("ftai-mcp", "MCP_APPROVAL_UNAVAILABLE")),
        });
    }
    Some(PreToolDecision::ask(None, None))
}

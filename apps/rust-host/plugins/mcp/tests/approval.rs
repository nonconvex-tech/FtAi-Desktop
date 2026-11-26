//! MCP 工具的审批规则，照 0.12 的 tests/approval.test.ts。

use ftai_ext::{PreToolDecision, ToolErrorInfo};
use ftai_plugin_mcp::approval::{
    APPROVAL_UNAVAILABLE, McpCall, SandboxMode, mcp_approval_decision,
};
use ftai_plugin_mcp::config::ApprovalMode;
use rmcp::model::ToolAnnotations;

fn annotations(
    read_only: Option<bool>,
    destructive: Option<bool>,
    open_world: Option<bool>,
) -> ToolAnnotations {
    let mut annotations = ToolAnnotations::default();
    annotations.read_only_hint = read_only;
    annotations.destructive_hint = destructive;
    annotations.open_world_hint = open_world;
    annotations
}

/// 工作区可写（替我审批）下、按默认规则判断、没有标注的一次调用。
fn call(annotations: Option<&ToolAnnotations>) -> McpCall<'_> {
    McpCall {
        approval_mode: ApprovalMode::Auto,
        sandbox_mode: SandboxMode::WorkspaceWrite,
        can_ask: true,
        allowed_in_session: false,
        annotations,
    }
}

const ASK: Option<PreToolDecision> = Some(PreToolDecision::ask(None, None));

#[test]
fn full_access_and_always_allowed_tools_are_not_asked() {
    let full = McpCall {
        sandbox_mode: SandboxMode::DangerFullAccess,
        approval_mode: ApprovalMode::Prompt,
        ..call(None)
    };
    assert_eq!(mcp_approval_decision(&full), None);
    let approved = McpCall {
        sandbox_mode: SandboxMode::ReadOnly,
        approval_mode: ApprovalMode::Approve,
        ..call(None)
    };
    assert_eq!(mcp_approval_decision(&approved), None);
}

#[test]
fn read_only_always_asks_even_with_a_read_only_hint() {
    let hint = annotations(Some(true), None, None);
    let read_only = McpCall {
        sandbox_mode: SandboxMode::ReadOnly,
        ..call(Some(&hint))
    };
    assert_eq!(mcp_approval_decision(&read_only), ASK);
}

#[test]
fn workspace_write_follows_the_hints() {
    let read_only = annotations(Some(true), None, None);
    assert_eq!(mcp_approval_decision(&call(Some(&read_only))), None);
    let destructive = annotations(Some(true), Some(true), None);
    assert_eq!(mcp_approval_decision(&call(Some(&destructive))), ASK);
    assert_eq!(mcp_approval_decision(&call(None)), ASK);
    let closed = annotations(None, Some(false), Some(false));
    assert_eq!(mcp_approval_decision(&call(Some(&closed))), None);
}

#[test]
fn prompt_tools_are_asked_even_when_read_only() {
    let hint = annotations(Some(true), None, None);
    let prompt = McpCall {
        approval_mode: ApprovalMode::Prompt,
        ..call(Some(&hint))
    };
    assert_eq!(mcp_approval_decision(&prompt), ASK);
}

#[test]
fn session_approvals_only_apply_to_tools_on_the_default_rules() {
    let allowed = McpCall {
        allowed_in_session: true,
        sandbox_mode: SandboxMode::ReadOnly,
        ..call(None)
    };
    assert_eq!(mcp_approval_decision(&allowed), None);
    let prompt = McpCall {
        allowed_in_session: true,
        approval_mode: ApprovalMode::Prompt,
        ..call(None)
    };
    assert_eq!(mcp_approval_decision(&prompt), ASK);
}

#[test]
fn calls_that_need_approval_but_cannot_ask_are_denied_with_an_explanation() {
    let cannot = McpCall {
        can_ask: false,
        ..call(None)
    };
    assert_eq!(
        mcp_approval_decision(&cannot),
        Some(PreToolDecision::Deny {
            reason: APPROVAL_UNAVAILABLE.into(),
            info: Some(ToolErrorInfo::new("ftai-mcp", "MCP_APPROVAL_UNAVAILABLE")),
        })
    );
    let hint = annotations(Some(true), None, None);
    let harmless = McpCall {
        can_ask: false,
        ..call(Some(&hint))
    };
    assert_eq!(mcp_approval_decision(&harmless), None);
}

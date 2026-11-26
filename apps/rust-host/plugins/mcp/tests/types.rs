//! 宿主协议上的类型的 JSON 形状，同 0.12 的 `@ftai/plugin-mcp/types`（服务器列表与资源的形状见 service.rs）。

use ftai_plugin_mcp::types::{McpApprovalScope, McpAuthStatus, McpEvent};
use serde_json::{Value, json};

fn shown(value: impl serde::Serialize) -> Value {
    serde_json::to_value(value).unwrap()
}

#[test]
fn events_auth_states_and_approval_scopes_keep_the_legacy_spelling() {
    assert_eq!(shown(McpEvent::Changed), json!({ "type": "changed" }));
    assert_eq!(
        shown(McpEvent::OAuth {
            name: "remote".into(),
            success: false,
            error: Some("denied".into()),
        }),
        json!({ "type": "oauth", "name": "remote", "success": false, "error": "denied" })
    );
    let statuses = [
        McpAuthStatus::Unsupported,
        McpAuthStatus::BearerToken,
        McpAuthStatus::OAuth,
        McpAuthStatus::NotLoggedIn,
    ]
    .map(shown);
    assert_eq!(
        statuses,
        ["unsupported", "bearerToken", "oAuth", "notLoggedIn"]
    );
    assert_eq!(
        serde_json::from_value::<McpApprovalScope>(json!("always")).unwrap(),
        McpApprovalScope::Always
    );
    // 认不出的范围拒绝，不当成「始终允许」写进配置
    assert!(serde_json::from_value::<McpApprovalScope>(json!("forever")).is_err());
}

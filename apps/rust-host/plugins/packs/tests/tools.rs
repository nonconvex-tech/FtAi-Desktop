//! 模型管理能力的工具：写工具按权限模式要批准。

mod support;

use ftai_ext::PreToolDecision;
use serde_json::json;
use support::{Options, harness};

#[tokio::test]
async fn write_tools_ask_unless_the_session_has_full_access() {
    let h = harness(Options::default()).await;
    h.session("guardian");
    let args = json!({ "source_type": "url", "url": "https://example.com/p.zip" });
    assert!(matches!(
        h.decide("install_plugin", args.clone()).await,
        PreToolDecision::Ask { .. }
    ));
    assert_eq!(
        h.decide("list_installed", json!({})).await,
        PreToolDecision::Allow
    );
    let full = harness(Options::default()).await;
    full.session("danger-full-access");
    assert_eq!(
        full.decide("install_plugin", args).await,
        PreToolDecision::Allow
    );
}

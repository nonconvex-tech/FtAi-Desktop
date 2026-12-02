//! OAuth：交互登录（本机回调、动态注册、PKCE）、令牌被拒后刷新（轮换写回、单飞、刷新令牌被拒、调用方走开照样写回）、
//! 旧版本导入的令牌、资源指示与回调服务的边界。授权服务器是测试用的（tests/support/oauth.rs），令牌记录照 0.12 的格式。

mod support;

use ftai_plugin_mcp::oauth::{OAuthServer, OAuthStore, RecordCredentials, stored_credentials};
use rmcp::transport::auth::CredentialStore;
use serde_json::json;
use support::oauth::{read_grant, store_grant};
use support::{Options, harness};

fn oauth_server(name: &str, url: &str) -> OAuthServer {
    OAuthServer {
        name: name.to_owned(),
        url: url.to_owned(),
        scopes: None,
        client_id: None,
        resource: None,
    }
}

// ── 刷新令牌 ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_rejected_refresh_token_only_drops_tokens_that_were_not_replaced_since() {
    let h = harness(Options::default()).await;
    let url = "https://mcp.example/mcp";
    let tokens = |access: &str, refresh: &str| json!({ "access_token": access, "token_type": "Bearer", "refresh_token": refresh });
    store_grant(
        &h,
        "remote",
        url,
        json!({ "url": url, "clientInformation": { "client_id": "c" }, "tokens": tokens("a2", "r2") }),
    )
    .await;
    let store = RecordCredentials::new(
        OAuthStore::new(h.credentials.clone()),
        oauth_server("remote", url),
    );
    // 别的连接已经换上了 r2：用掉的 r1 被拒不影响它
    let stale = stored_credentials(
        &json!({ "clientInformation": { "client_id": "c" }, "tokens": tokens("a1", "r1") }),
        None,
    )
    .unwrap();
    store.on_refresh_token_rejected(&stale).await.unwrap();
    assert_eq!(
        read_grant(&h, "remote", url).await.unwrap()["tokens"],
        tokens("a2", "r2")
    );
    let current = store.load().await.unwrap().unwrap();
    assert_eq!(current.client_id, "c");
    store.on_refresh_token_rejected(&current).await.unwrap();
    assert_eq!(
        read_grant(&h, "remote", url).await.unwrap(),
        json!({ "url": url, "clientInformation": { "client_id": "c" } })
    );
}

//! OAuth：交互登录（本机回调、动态注册、PKCE）、令牌被拒后刷新（轮换写回、单飞、刷新令牌被拒、调用方走开照样写回）、
//! 旧版本导入的令牌、资源指示与回调服务的边界。授权服务器是测试用的（tests/support/oauth.rs），令牌记录照 0.12 的格式。

mod support;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use ftai_plugin_mcp::authorized::{AuthorizedHttp, TokenSource};
use ftai_plugin_mcp::http::{ClientSource, NetworkHttp};
use ftai_plugin_mcp::login::{CallbackSettings, OAuthLogin, start_login};
use ftai_plugin_mcp::oauth::{
    LegacyOAuthGrant, LegacyOAuthImport, OAuthServer, OAuthStore, RecordCredentials,
    stored_credentials,
};
use ftai_plugin_mcp::oauth_http::NetworkOAuthHttp;
use rmcp::transport::auth::CredentialStore;
use rmcp::transport::streamable_http_client::StreamableHttpClient;
use serde_json::{Value, json};
use support::oauth::{OAuthFixture, get, oauth_fixture, open_in_browser, read_grant, store_grant};
use support::{Harness, Options, fixture_tools, harness};

fn code(error: &Value) -> &str {
    error["code"].as_str().unwrap_or_default()
}

fn direct() -> ClientSource {
    Arc::new(|| reqwest::Client::builder().no_proxy().build().unwrap())
}

fn oauth_http(resource: Option<&str>) -> Arc<NetworkOAuthHttp> {
    let stop: ClientSource = Arc::new(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    });
    Arc::new(NetworkOAuthHttp::new(
        direct(),
        stop,
        resource.map(str::to_owned),
    ))
}

fn oauth_server(name: &str, url: &str) -> OAuthServer {
    OAuthServer {
        name: name.to_owned(),
        url: url.to_owned(),
        scopes: None,
        client_id: None,
        resource: None,
    }
}

/// 停着的 HTTP 服务器（先存好令牌再启用）。
async fn stopped(server: &OAuthFixture, extra: Value) -> Harness {
    let mut config = json!({ "url": server.url, "enabled": false });
    for (key, value) in extra.as_object().unwrap() {
        config[key] = value.clone();
    }
    harness(Options {
        file: Some(json!({ "mcpServers": { "remote": config } })),
        ..Options::default()
    })
    .await
}

/// 当作之前登录过：存一条 0.12 格式的记录。
async fn signed_in(h: &Harness, server: &OAuthFixture, tokens: &Value) {
    store_grant(
        h,
        "remote",
        &server.url,
        json!({
            "url": server.url,
            "redirectUrl": "http://127.0.0.1/callback/earlier",
            "clientInformation": { "client_id": "client-earlier" },
            "tokens": tokens,
        }),
    )
    .await;
}

async fn enable(h: &mut Harness) {
    h.call("setEnabled", json!({ "name": "remote", "enabled": true }))
        .await
        .unwrap();
}

/// 回调地址（动态注册时登记的）。
fn redirect_of(server: &OAuthFixture) -> String {
    server.registrations()[0]["redirect_uris"][0]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn login(server: &OAuthFixture, h: &Harness, timeout: Duration) -> Arc<OAuthLogin> {
    start_login(
        OAuthStore::new(h.credentials.clone()),
        oauth_server("remote", &server.url),
        CallbackSettings {
            port: None,
            url: None,
            timeout,
        },
        oauth_http(None),
    )
    .await
    .unwrap()
}

// ── 交互登录 ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn logging_in_registers_exchanges_the_code_with_pkce_and_reconnects() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "remote": { "url": server.url } } })),
        ..Options::default()
    })
    .await;
    let entry = h.wait_state("remote", "failed").await;
    assert_eq!(entry["authStatus"], "notLoggedIn");

    let mut watch = h.watch();
    let started = h.call("login", json!({ "name": "remote" })).await.unwrap();
    let (status, page) = open_in_browser(started["authorizationUrl"].as_str().unwrap()).await;
    assert_eq!(status, 200);
    assert!(page.contains("Authentication complete"), "{page}");
    assert_eq!(
        watch.next("oauth").await,
        json!({ "type": "oauth", "name": "remote", "success": true })
    );
    let entry = h.ready("remote").await;
    assert_eq!(entry["authStatus"], "oAuth");

    // 动态注册：公开客户端，回调地址是回环地址上的 /callback/<服务器地址摘要>（同旧版）
    let registrations = server.registrations();
    assert_eq!(registrations.len(), 1);
    assert_eq!(registrations[0]["client_name"], "FtAi");
    assert_eq!(registrations[0]["token_endpoint_auth_method"], "none");
    let redirect = redirect_of(&server);
    assert!(
        redirect.starts_with("http://127.0.0.1:") && redirect.contains("/callback/"),
        "{redirect}"
    );

    // 记录同 0.12 的格式：键与顺序、注册得到的客户端、这次的回调地址
    let grant = read_grant(&h, "remote", &server.url).await.unwrap();
    let keys: Vec<&str> = grant
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys, ["url", "redirectUrl", "clientInformation", "tokens"]);
    assert_eq!(grant["url"], server.url);
    assert_eq!(grant["redirectUrl"], redirect);
    let client_id = grant["clientInformation"]["client_id"].as_str().unwrap();
    assert!(client_id.starts_with("client-"), "{client_id}");
    assert!(grant["tokens"]["refresh_token"].is_string());
    let exchange = server.token_requests().pop().unwrap();
    assert_eq!(exchange["grant_type"], "authorization_code");
    assert_eq!(exchange["client_id"], client_id);
    assert_eq!(exchange["redirect_uri"], redirect);

    let result = h
        .execute("mcp__remote__greet", json!({ "name": "OAuth" }))
        .await;
    assert_eq!(result.text(), "Hello, OAuth!");
}

#[tokio::test]
async fn logging_in_to_a_stdio_or_provided_server_is_unsupported_and_failures_have_a_reason() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": {
            "local": { "command": "ftai-missing-binary", "enabled": false },
            "nowhere": { "url": "http://127.0.0.1:9/mcp", "enabled": false }
        } })),
        ..Options::default()
    })
    .await;
    let error = h
        .call("login", json!({ "name": "local" }))
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/oauth-unsupported");
    // 发现授权服务器失败：带上服务器名与原因
    let error = h
        .call("login", json!({ "name": "nowhere" }))
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/oauth-failed");
    assert_eq!(error["details"]["name"], "nowhere");
    assert!(error["details"]["reason"].is_string());
}

// ── 刷新令牌 ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_rejected_token_is_refreshed_once_and_the_rotated_tokens_are_written_back() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let mut h = stopped(&server, json!({})).await;
    let tokens = server.issue();
    server.expire_access_tokens();
    signed_in(&h, &server, &tokens).await;
    enable(&mut h).await;
    let entry = h.ready("remote").await;
    assert_eq!(entry["authStatus"], "oAuth");
    assert_eq!(server.refreshes(), 1);
    let refresh = server.token_requests().pop().unwrap();
    assert_eq!(refresh["client_id"], "client-earlier");
    assert_eq!(refresh["refresh_token"], tokens["refresh_token"]);

    // 只换了令牌，注册结果与回调地址照旧
    let grant = read_grant(&h, "remote", &server.url).await.unwrap();
    assert_eq!(grant["redirectUrl"], "http://127.0.0.1/callback/earlier");
    assert_eq!(
        grant["clientInformation"],
        json!({ "client_id": "client-earlier" })
    );
    assert_ne!(grant["tokens"]["access_token"], tokens["access_token"]);
    assert_ne!(grant["tokens"]["refresh_token"], tokens["refresh_token"]);

    // 又过期：两个调用同时被拒，只刷新一次
    server.expire_access_tokens();
    let (first, second) = tokio::join!(
        h.execute("mcp__remote__greet", json!({ "name": "A" })),
        h.execute("mcp__remote__greet", json!({ "name": "B" })),
    );
    assert_eq!(first.text(), "Hello, A!");
    assert_eq!(second.text(), "Hello, B!");
    assert_eq!(server.refreshes(), 2);
}

#[tokio::test]
async fn a_rejected_refresh_token_drops_the_tokens_and_stops_at_login_required() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let mut h = stopped(&server, json!({})).await;
    let tokens = server.issue();
    server.expire_access_tokens();
    server.revoke_refresh_tokens();
    signed_in(&h, &server, &tokens).await;
    enable(&mut h).await;
    let entry = h.wait_state("remote", "failed").await;
    assert_eq!(entry["authStatus"], "notLoggedIn");
    assert_eq!(server.refreshes(), 1);
    let grant = read_grant(&h, "remote", &server.url).await.unwrap();
    assert_eq!(
        grant,
        json!({
            "url": server.url,
            "redirectUrl": "http://127.0.0.1/callback/earlier",
            "clientInformation": { "client_id": "client-earlier" },
        })
    );
}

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

#[tokio::test]
async fn a_refresh_is_written_back_even_when_the_caller_goes_away() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let h = harness(Options::default()).await;
    let tokens = server.issue();
    server.expire_access_tokens();
    signed_in(&h, &server, &tokens).await;
    *server.state.token_delay.lock().unwrap() = Duration::from_millis(500);
    let source = Arc::new(TokenSource::new(
        OAuthStore::new(h.credentials.clone()),
        oauth_server("remote", &server.url),
        oauth_http(None),
        tokens["access_token"].as_str().unwrap().to_owned(),
    ));
    let client = AuthorizedHttp::new(NetworkHttp::new(direct()), Some(source));
    // 刷新还在等令牌端点时调用方就走了
    let gave_up = tokio::time::timeout(
        Duration::from_millis(100),
        client.get_stream(server.url.as_str().into(), None, None, None, HashMap::new()),
    )
    .await;
    assert!(gave_up.is_err());
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let grant = read_grant(&h, "remote", &server.url).await.unwrap();
        if grant["tokens"]["refresh_token"] != tokens["refresh_token"] {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the refresh was not written back"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn tokens_imported_from_the_old_version_are_refreshed_after_a_401() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let mut h = stopped(&server, json!({})).await;
    let tokens = server.issue();
    server.expire_access_tokens();
    let imported = h
        .mcp
        .import_legacy_oauth(
            "remote",
            &LegacyOAuthGrant {
                url: server.url.clone(),
                client_id: "legacy-client".into(),
                access_token: tokens["access_token"].as_str().unwrap().into(),
                refresh_token: tokens["refresh_token"].as_str().map(str::to_owned),
                scopes: vec![],
            },
        )
        .await
        .unwrap();
    assert_eq!(imported, LegacyOAuthImport::Imported);
    enable(&mut h).await;
    h.ready("remote").await;
    assert_eq!(server.refreshes(), 1);
    let grant = read_grant(&h, "remote", &server.url).await.unwrap();
    assert_eq!(
        grant["clientInformation"],
        json!({ "client_id": "legacy-client" })
    );
    assert!(
        grant["redirectUrl"]
            .as_str()
            .unwrap()
            .contains("/callback/")
    );
}

#[tokio::test]
async fn a_configured_resource_indicator_replaces_the_discovered_one() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let resource = "https://resource.example/";
    let mut h = harness(Options {
        file: Some(
            json!({ "mcpServers": { "remote": { "url": server.url, "oauth_resource": resource } } }),
        ),
        ..Options::default()
    })
    .await;
    h.wait_state("remote", "failed").await;
    let mut watch = h.watch();
    let started = h.call("login", json!({ "name": "remote" })).await.unwrap();
    let authorization_url = url::Url::parse(started["authorizationUrl"].as_str().unwrap()).unwrap();
    let pairs: HashMap<String, String> = authorization_url.query_pairs().into_owned().collect();
    assert_eq!(pairs["resource"], resource);
    assert_eq!(pairs["code_challenge_method"], "S256");
    open_in_browser(authorization_url.as_str()).await;
    assert_eq!(watch.next("oauth").await["success"], true);
    h.ready("remote").await;
    server.expire_access_tokens();
    let result = h
        .execute("mcp__remote__greet", json!({ "name": "R" }))
        .await;
    assert_eq!(result.text(), "Hello, R!");
    let requests = server.token_requests();
    assert_eq!(
        requests
            .iter()
            .map(|form| (form["grant_type"].as_str(), form["resource"].as_str()))
            .collect::<Vec<_>>(),
        [
            ("authorization_code", resource),
            ("refresh_token", resource)
        ]
    );
}

// ── 回调服务 ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn the_callback_ignores_other_paths_and_fails_on_a_mismatched_state() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let h = harness(Options::default()).await;
    let login = login(&server, &h, Duration::from_secs(20)).await;
    let redirect = url::Url::parse(&redirect_of(&server)).unwrap();
    // 浏览器顺带请求的 favicon 不算回调，继续等
    let (status, _) = get(redirect.join("/favicon.ico").unwrap().as_str()).await;
    assert_eq!(status, 400);
    let (status, _) = get(&format!("{redirect}?code=c&state=wrong")).await;
    assert_eq!(status, 400);
    assert_eq!(
        login.completion().await.unwrap_err(),
        "OAuth callback is missing the code or has a mismatched state"
    );
    assert!(read_grant(&h, "remote", &server.url).await.is_none());
}

#[tokio::test]
async fn an_authorization_error_ends_the_login_with_its_description() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let h = harness(Options::default()).await;
    let login = login(&server, &h, Duration::from_secs(20)).await;
    let redirect = redirect_of(&server);
    let (status, body) = get(&format!(
        "{redirect}?error=access_denied&error_description=User%20said%20no"
    ))
    .await;
    assert_eq!(status, 400);
    assert_eq!(body, "access_denied: User said no");
    assert_eq!(
        login.completion().await.unwrap_err(),
        "OAuth authorization failed: access_denied: User said no"
    );
}

#[tokio::test]
async fn a_login_gives_up_after_the_timeout_or_when_cancelled() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let h = harness(Options::default()).await;
    let waiting = login(&server, &h, Duration::from_millis(200)).await;
    assert_eq!(
        waiting.completion().await.unwrap_err(),
        "OAuth login timed out"
    );
    let cancelled = login(&server, &h, Duration::from_secs(20)).await;
    cancelled.cancel();
    assert_eq!(
        cancelled.completion().await.unwrap_err(),
        "OAuth login cancelled"
    );
}

#[tokio::test]
async fn a_fixed_callback_port_is_used_for_the_redirect_address() {
    let server = oauth_fixture(json!({ "tools": fixture_tools() })).await;
    let h = harness(Options::default()).await;
    let port = {
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        probe.local_addr().unwrap().port()
    };
    let login = start_login(
        OAuthStore::new(h.credentials.clone()),
        oauth_server("remote", &server.url),
        CallbackSettings {
            port: Some(port),
            url: None,
            timeout: Duration::from_secs(20),
        },
        oauth_http(None),
    )
    .await
    .unwrap();
    assert!(
        redirect_of(&server).starts_with(&format!("http://127.0.0.1:{port}/callback/")),
        "{}",
        redirect_of(&server)
    );
    let (status, _) = open_in_browser(&login.authorization_url).await;
    assert_eq!(status, 200);
    login.completion().await.unwrap();
    assert!(read_grant(&h, "remote", &server.url).await.unwrap()["tokens"].is_object());
}

//! 插件登记的服务器（扩展点表的 `ftaiMcp.provideServer`），照 0.12 的 tests/provided.test.ts：配置只在内存里、同名遮蔽、登记随
//! 登记方的作用域撤销、直接调工具不受工具名单限制、用户只能改审批（存 `providedServers`）。

mod support;

use std::time::Duration;

use ftai_ext::ApiError;
use serde_json::{Value, json};
use support::{Harness, Options, fixture, harness};

fn with(config: Value, extra: Value) -> Value {
    let mut config = config;
    for (key, value) in extra.as_object().unwrap() {
        config[key] = value.clone();
    }
    config
}

async fn provided_entry(h: &mut Harness, provider: &str, name: &str) -> Option<Value> {
    h.list()
        .await
        .into_iter()
        .find(|entry| entry["provider"] == provider && entry["name"] == name)
}

async fn provided_ready(h: &mut Harness, provider: &str, name: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(entry) = provided_entry(h, provider, name).await
            && entry["state"] == "ready"
        {
            return entry;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{provider}/{name} never became ready"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn code(error: &anyhow::Error) -> &'static str {
    error
        .downcast_ref::<ApiError>()
        .map_or("", |error| error.code)
}

fn tool_names(entry: &Value) -> Vec<String> {
    entry["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn provided_configs_stay_in_memory_secrets_are_hidden_and_direct_calls_ignore_the_tool_list()
{
    let mut h = harness(Options::default()).await;
    let scope = h.app.context().child("provider");
    h.mcp
        .provide_server(
            &scope,
            "demo",
            "provided",
            &with(
                fixture(),
                json!({ "env": { "SECRET": "value" }, "enabled_tools": ["add"] }),
            ),
        )
        .unwrap();
    // 刚登记就调：等首次连接结束
    let result = h
        .mcp
        .call_provided_tool("demo", "provided", "greet", json!({ "name": "FtAi" }))
        .await
        .unwrap();
    assert_eq!(
        result["content"],
        json!([{ "type": "text", "text": "Hello, FtAi!" }])
    );

    let entry = provided_ready(&mut h, "demo", "provided").await;
    assert_eq!(entry["provider"], "demo");
    assert_eq!(entry["config"]["env"], json!({ "SECRET": null }));
    assert_eq!(tool_names(&entry), ["add"]);
    assert!(h.has_tool("mcp__provided__add"));
    assert!(!h.has_tool("mcp__provided__greet"));
    assert!(!h.path.exists());
    // 不能当用户的服务器改、开关或登录
    let error = h
        .call(
            "setEnabled",
            json!({ "name": "provided", "enabled": false }),
        )
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-mcp/server-not-found");
    let error = h
        .call("login", json!({ "name": "provided" }))
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-mcp/oauth-unsupported");
}

#[tokio::test]
async fn duplicates_are_refused_and_user_servers_shadow_provided_ones() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    let scope = h.app.context().child("provider");
    h.mcp
        .provide_server(&scope, "demo", "other", &fixture())
        .unwrap();
    let error = h
        .mcp
        .provide_server(&scope, "demo", "other", &fixture())
        .unwrap_err();
    assert!(
        error.to_string().contains("already provided by demo"),
        "{error}"
    );
    assert_eq!(code(&error), "ftai-mcp/invalid-config");
    assert!(
        h.mcp
            .provide_server(&scope, "demo", "bad name", &fixture())
            .is_err()
    );

    h.mcp
        .provide_server(&scope, "demo", "fixture", &fixture())
        .unwrap();
    h.ready("fixture").await;
    provided_ready(&mut h, "demo", "other").await;
    let shadowed = provided_entry(&mut h, "demo", "fixture").await.unwrap();
    assert_eq!(shadowed["state"], "disabled");
    assert_eq!(shadowed["shadowed"], true);
    let error = h
        .mcp
        .call_provided_tool("demo", "fixture", "add", json!({ "a": 1, "b": 2 }))
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/server-unavailable");
}

#[tokio::test]
async fn registrations_are_revoked_with_the_providers_scope() {
    let mut h = harness(Options::default()).await;
    let scope = h.app.context().child("provider");
    h.mcp
        .provide_server(&scope, "demo", "provided", &fixture())
        .unwrap();
    provided_ready(&mut h, "demo", "provided").await;
    assert!(h.has_tool("mcp__provided__add"));

    scope.dispose();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !h.list().await.is_empty() {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!h.has_tool("mcp__provided__add"));
    let error = h
        .mcp
        .call_provided_tool("demo", "provided", "add", json!({ "a": 1, "b": 2 }))
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/server-unavailable");
}

#[tokio::test]
async fn always_allow_goes_to_provided_servers_and_their_switches_and_lists_are_ignored() {
    let mut h = harness(Options {
        file: Some(json!({ "providedServers": { "demo": { "provided": { "enabled": false, "enabled_tools": ["greet"] } } } })),
        ..Options::default()
    })
    .await;
    let scope = h.app.context().child("provider");
    h.mcp
        .provide_server(
            &scope,
            "demo",
            "provided",
            &with(fixture(), json!({ "enabled_tools": ["add"] })),
        )
        .unwrap();
    let entry = provided_ready(&mut h, "demo", "provided").await;
    assert_eq!(tool_names(&entry), ["add"]);

    h.call(
        "rememberApproval",
        json!({ "sessionId": "s1", "toolName": "mcp__provided__add", "scope": "always" }),
    )
    .await
    .unwrap();
    assert_eq!(
        h.file(),
        json!({ "providedServers": { "demo": { "provided": { "enabled": false, "enabled_tools": ["greet"], "tools": { "add": { "approval_mode": "approve" } } } } } })
    );
    let updated = provided_ready(&mut h, "demo", "provided").await;
    assert_eq!(updated["tools"][0]["approvalMode"], "approve");

    // 撤销登记不删用户的审批：同一插件再登记时照样生效
    scope.dispose();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !h.list().await.is_empty() {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        h.file()["providedServers"]["demo"]["provided"]["tools"]["add"]["approval_mode"],
        "approve"
    );
}

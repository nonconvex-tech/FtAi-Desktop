//! 服务层，照 0.12 的 tests/service.test.ts：配置文件、服务器的启动与重建、审批、重连失败的状态、MCP App。服务器是测试用的
//! stdio 服务器（真实起进程）。

mod support;

use serde_json::{Value, json};
use support::{Options, fixture, harness};

fn code(error: &Value) -> &str {
    error["code"].as_str().unwrap_or_default()
}

fn with(config: Value, extra: Value) -> Value {
    let mut config = config;
    for (key, value) in extra.as_object().unwrap() {
        config[key] = value.clone();
    }
    config
}

#[tokio::test]
async fn secrets_are_write_only_and_null_keeps_the_stored_value() {
    let local = json!({ "command": "ftai-missing-binary", "env": { "API_KEY": "secret-1", "REGION": "cn" }, "enabled": false });
    let remote = json!({ "url": "https://mcp.example/mcp", "http_headers": { "X-Api-Key": "secret-2" }, "enabled": false });
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "local": local, "remote": remote } })),
        ..Options::default()
    })
    .await;
    let listed = h.list().await;
    let config =
        |name: &str| listed.iter().find(|entry| entry["name"] == name).unwrap()["config"].clone();
    assert_eq!(
        config("local"),
        with(
            local.clone(),
            json!({ "env": { "API_KEY": null, "REGION": null } })
        )
    );
    assert_eq!(
        config("remote"),
        with(
            remote.clone(),
            json!({ "http_headers": { "X-Api-Key": null } })
        )
    );
    assert!(!Value::from(listed.clone()).to_string().contains("secret"));

    h.call("update", json!({ "name": "local", "config": { "command": "ftai-missing-binary", "env": { "API_KEY": null, "NEW": "v" }, "enabled": false } }))
        .await
        .unwrap();
    h.call("update", json!({ "name": "remote", "config": { "url": "https://mcp.example/mcp", "http_headers": { "X-Api-Key": "secret-3" }, "enabled": false } }))
        .await
        .unwrap();
    let file = h.file();
    assert_eq!(
        file["mcpServers"]["local"]["env"],
        json!({ "API_KEY": "secret-1", "NEW": "v" })
    );
    assert_eq!(
        file["mcpServers"]["remote"]["http_headers"],
        json!({ "X-Api-Key": "secret-3" })
    );

    // 没有已存的值可保留：新加的名字、添加服务器时
    let error = h
        .call("update", json!({ "name": "local", "config": { "command": "ftai-missing-binary", "env": { "OTHER": null } } }))
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/invalid-config");
    let error = h
        .call("add", json!({ "name": "fresh", "config": { "command": "ftai-missing-binary", "env": { "API_KEY": null } } }))
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/invalid-config");
}

#[tokio::test]
async fn invalid_configs_duplicates_and_missing_servers_have_error_codes() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    let cases = [
        (
            "add",
            json!({ "name": "x", "config": { "command": "a", "url": "https://e" } }),
            "ftai-mcp/invalid-config",
        ),
        (
            "add",
            json!({ "name": "bad name", "config": { "command": "a" } }),
            "ftai-mcp/invalid-config",
        ),
        (
            "add",
            json!({ "name": "fixture", "config": fixture() }),
            "ftai-mcp/server-exists",
        ),
        (
            "update",
            json!({ "name": "missing", "config": fixture() }),
            "ftai-mcp/server-not-found",
        ),
    ];
    for (method, params, expected) in cases {
        let error = h.call(method, params.clone()).await.unwrap_err();
        assert_eq!(code(&error), expected, "{method} {params}");
    }
}

#[tokio::test]
async fn deleting_a_starting_server_with_a_missing_command_is_harmless() {
    let mut h = harness(Options::default()).await;
    h.call(
        "add",
        json!({ "name": "missing", "config": { "command": "ftai-missing-binary" } }),
    )
    .await
    .unwrap();
    h.call("delete", json!({ "name": "missing" }))
        .await
        .unwrap();
    assert_eq!(h.list().await, Vec::<Value>::new());
}

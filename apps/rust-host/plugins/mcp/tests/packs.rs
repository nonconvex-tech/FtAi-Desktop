//! 能力包自带的服务器，照 0.12 的 tests/packs.test.ts：配置的整理（又翻译自旧版 `plugin_config.rs` 的用例）、覆盖项的叠加，
//! 以及服务层的登记、同名遮蔽、开关与审批的存放、卸载。

mod support;

use std::path::Path;
use std::time::Duration;

use ftai_plugin_mcp::pack::{
    PackServers, apply_pack_override, pack_server_config, parse_pack_override,
};
use serde_json::{Map, Value, json};
use support::{Harness, Options, fixture, fixture_bin, fixture_tools, harness};

fn object(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap()
}

#[test]
fn pack_configs_drop_type_resolve_relative_cwd_and_rename_oauth_client_id() {
    let root = Path::new("/packs/demo");
    assert_eq!(
        Value::Object(
            pack_server_config(
                &json!({ "type": "stdio", "command": "node", "args": ["server.mjs"], "cwd": "./servers/a" }),
                root
            )
            .unwrap()
        ),
        json!({ "command": "node", "args": ["server.mjs"], "cwd": root.join("servers/a") })
    );
    assert_eq!(
        Value::Object(
            pack_server_config(
                &json!({ "type": "http", "url": "https://example.com/mcp", "oauth": { "clientId": "id", "callbackPort": 9000 } }),
                Path::new("/p")
            )
            .unwrap()
        ),
        json!({ "url": "https://example.com/mcp", "oauth": { "client_id": "id" } })
    );
    assert_eq!(
        Value::Object(
            pack_server_config(
                &json!({ "url": "https://example.com/mcp", "oauth": { "callbackPort": 9000 } }),
                Path::new("/p")
            )
            .unwrap()
        ),
        json!({ "url": "https://example.com/mcp" })
    );
}

#[test]
fn unknown_pack_fields_are_dropped_but_plain_tokens_and_mixed_transports_stay_invalid() {
    let root = Path::new("/p");
    assert_eq!(
        Value::Object(
            pack_server_config(
                &json!({ "command": "x", "headers": { "a": "b" }, "environment_id": "local" }),
                root
            )
            .unwrap()
        ),
        json!({ "command": "x" })
    );
    let error = |value: Value| pack_server_config(&value, root).unwrap_err().0;
    assert!(
        error(json!({ "url": "https://e", "bearer_token": "secret" }))
            .contains("bearer_token is not supported")
    );
    assert!(error(json!({ "command": "x", "url": "https://e" })).contains("url is not supported"));
    assert!(error(json!("x")).contains("must be an object"));
}

#[test]
fn overrides_replace_switches_and_lists_and_merge_per_tool_approvals() {
    let config = object(json!({
        "command": "x",
        "enabled_tools": ["a", "b"],
        "tools": { "a": { "approval_mode": "prompt" }, "b": { "approval_mode": "prompt" } }
    }));
    let override_ = parse_pack_override(Some(&json!({
        "enabled": false,
        "enabled_tools": ["a"],
        "tools": { "a": { "approval_mode": "approve" } }
    })))
    .unwrap();
    assert_eq!(
        Value::Object(apply_pack_override(&config, &override_)),
        json!({
            "command": "x",
            "enabled": false,
            "enabled_tools": ["a"],
            "tools": { "a": { "approval_mode": "approve" }, "b": { "approval_mode": "prompt" } }
        })
    );
    assert!(parse_pack_override(None).unwrap().is_empty());
    assert!(
        parse_pack_override(Some(&json!({ "command": "y" })))
            .unwrap_err()
            .0
            .contains("unknown field `command`")
    );
    assert!(
        parse_pack_override(Some(&json!({ "enabled": "no" })))
            .unwrap_err()
            .0
            .contains("enabled must be true or false")
    );
}

/// 能力包里的测试服务器：cwd 写成相对能力包根目录的 `.`。
fn packed() -> Value {
    json!({
        "type": "stdio",
        "command": fixture_bin(),
        "args": [json!({ "tools": fixture_tools() }).to_string()],
        "cwd": "."
    })
}

fn pack(id: &str, root: &Path, servers: Value, enabled: bool) -> PackServers {
    PackServers {
        pack: id.into(),
        root: root.into(),
        servers: object(servers),
        enabled,
    }
}

async fn pack_entry(h: &mut Harness, pack: &str, name: &str) -> Option<Value> {
    h.list()
        .await
        .into_iter()
        .find(|entry| entry["pack"] == pack && entry["name"] == name)
}

async fn pack_ready(h: &mut Harness, pack: &str, name: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(entry) = pack_entry(h, pack, name).await
            && entry["state"] == "ready"
        {
            return entry;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{pack}/{name} never became ready"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn registered_pack_servers_connect_and_are_listed_with_their_pack() {
    let mut h = harness(Options::default()).await;
    let root = h.dir.path().to_path_buf();
    h.mcp
        .set_packs(vec![pack(
            "demo@manual-1",
            &root,
            json!({ "packed": packed() }),
            true,
        )])
        .await;
    let entry = pack_ready(&mut h, "demo@manual-1", "packed").await;
    assert_eq!(entry["config"]["cwd"], root.to_string_lossy().as_ref());
    assert!(h.has_tool("mcp__packed__add"));
    assert!(h.has_tool("list_mcp_resources"));
}

#[tokio::test]
async fn user_servers_win_then_the_first_pack_by_id_and_disabled_packs_claim_no_names() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    let root = h.dir.path().to_path_buf();
    h.mcp
        .set_packs(vec![
            pack(
                "b@manual-1",
                &root,
                json!({ "fixture": packed(), "other": packed() }),
                true,
            ),
            pack("a@manual-1", &root, json!({ "other": packed() }), false),
        ])
        .await;
    h.ready("fixture").await;
    pack_ready(&mut h, "b@manual-1", "other").await;
    let summary: Vec<Value> = h
        .list()
        .await
        .into_iter()
        .map(|entry| {
            json!([
                entry["name"],
                entry["pack"],
                entry["state"],
                entry["shadowed"]
            ])
        })
        .collect();
    assert_eq!(
        summary,
        [
            json!(["fixture", null, "ready", null]),
            json!(["fixture", "b@manual-1", "disabled", true]),
            json!(["other", "a@manual-1", "disabled", null]),
            json!(["other", "b@manual-1", "ready", null]),
        ]
    );
    // 改、删只对用户的服务器
    let error = h
        .call("update", json!({ "name": "other", "config": fixture() }))
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-mcp/server-not-found");
}

#[tokio::test]
async fn switches_and_always_allow_go_to_pack_overrides_and_removing_the_pack_cleans_up() {
    let mut h = harness(Options::default()).await;
    let root = h.dir.path().to_path_buf();
    h.mcp
        .set_packs(vec![pack(
            "demo@manual-1",
            &root,
            json!({ "packed": packed() }),
            true,
        )])
        .await;
    h.ready("packed").await;
    h.call(
        "rememberApproval",
        json!({ "sessionId": "s1", "toolName": "mcp__packed__add", "scope": "always" }),
    )
    .await
    .unwrap();
    h.call(
        "setEnabled",
        json!({ "name": "packed", "enabled": false, "pack": "demo@manual-1" }),
    )
    .await
    .unwrap();
    assert_eq!(
        h.file(),
        json!({ "packServers": { "demo@manual-1": { "packed": { "enabled": false, "tools": { "add": { "approval_mode": "approve" } } } } } })
    );
    let entry = pack_entry(&mut h, "demo@manual-1", "packed").await.unwrap();
    assert_eq!(entry["state"], "disabled");
    assert_eq!(entry["config"]["enabled"], false);
    assert!(!h.has_tool("mcp__packed__add"));

    h.call(
        "setEnabled",
        json!({ "name": "packed", "enabled": true, "pack": "demo@manual-1" }),
    )
    .await
    .unwrap();
    let entry = pack_ready(&mut h, "demo@manual-1", "packed").await;
    let add = entry["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "add")
        .unwrap();
    assert_eq!(add["approvalMode"], "approve");

    h.mcp.remove_pack("demo@manual-1").await;
    assert_eq!(h.list().await, Vec::<Value>::new());
    assert_eq!(h.file(), json!({ "packServers": {} }));
    assert!(!h.has_tool("mcp__packed__add"));
}

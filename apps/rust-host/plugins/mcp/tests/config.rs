//! 服务器配置与 mcp.json，照 0.12 的 tests/config.test.ts。

use ftai_plugin_mcp::config::{
    ApprovalMode, DEFAULT_STARTUP_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS, HttpTransport,
    McpConfigError, McpServerConfigInput, StdioTransport, Transport, config_view,
    parse_server_config, resolve_server, tool_approval_mode, tool_included, with_kept_values,
};
use ftai_plugin_mcp::file::{FileServer, McpFile, McpFileError, read_mcp_file, write_mcp_server};
use serde_json::{Value, json};

fn parse(value: Value) -> Result<serde_json::Map<String, Value>, McpConfigError> {
    parse_server_config(&value)
}

fn error(value: Value) -> String {
    parse(value).unwrap_err().0
}

#[test]
fn command_is_stdio_and_url_is_streamable_http() {
    let stdio = resolve_server(
        "a",
        &parse(json!({ "command": "npx", "args": ["-y", "x"] })).unwrap(),
    );
    assert_eq!(
        stdio.transport,
        Transport::Stdio(StdioTransport {
            command: "npx".into(),
            args: vec!["-y".into(), "x".into()],
            env: vec![],
            env_vars: vec![],
            cwd: None,
        })
    );
    let http = resolve_server(
        "b",
        &parse(json!({ "url": "https://example.com/mcp", "bearer_token_env_var": "TOKEN" }))
            .unwrap(),
    );
    assert_eq!(
        http.transport,
        Transport::Http(HttpTransport {
            url: "https://example.com/mcp".into(),
            bearer_token_env_var: Some("TOKEN".into()),
            http_headers: vec![],
            env_http_headers: vec![],
            scopes: None,
            oauth_client_id: None,
            oauth_resource: None,
        })
    );
}

#[test]
fn mixed_transports_plain_tokens_and_unknown_fields_are_invalid() {
    let cases = [
        (
            json!({ "command": "x", "url": "https://example.com" }),
            "url is not supported for stdio servers",
        ),
        (
            json!({ "url": "https://example.com", "cwd": "/tmp" }),
            "cwd is not supported for streamable HTTP servers",
        ),
        (
            json!({ "url": "https://example.com", "bearer_token": "secret" }),
            "bearer_token is not supported",
        ),
        (
            json!({ "command": "x", "environment_id": "local" }),
            "unknown field `environment_id`",
        ),
        (json!({}), "set either command"),
        (
            json!({ "url": "ftp://example.com" }),
            "url must use http or https",
        ),
    ];
    for (value, expected) in cases {
        let message = error(value.clone());
        assert!(message.contains(expected), "{value}: {message}");
    }
}

#[test]
fn env_vars_only_accept_the_local_source_and_the_legacy_name_field_is_dropped() {
    assert!(
        error(json!({ "command": "x", "env_vars": [{ "name": "A", "source": "remote" }] }))
            .contains("source `remote`")
    );
    assert_eq!(
        Value::Object(
            parse(json!({
                "command": "x",
                "name": "legacy",
                "env_vars": ["A", { "name": "B", "source": "local" }]
            }))
            .unwrap()
        ),
        json!({ "command": "x", "env_vars": ["A", { "name": "B", "source": "local" }] })
    );
}

#[test]
fn seconds_win_over_milliseconds_and_defaults_are_the_legacy_ones() {
    let server = resolve_server("a", &parse(json!({ "command": "x" })).unwrap());
    assert_eq!(server.startup_timeout_ms, DEFAULT_STARTUP_TIMEOUT_MS);
    assert_eq!(server.tool_timeout_ms, DEFAULT_TOOL_TIMEOUT_MS);
    let server = resolve_server(
        "a",
        &parse(json!({
            "command": "x",
            "startup_timeout_sec": 1.5,
            "startup_timeout_ms": 9,
            "tool_timeout_sec": 2
        }))
        .unwrap(),
    );
    assert_eq!(server.startup_timeout_ms, 1500.0);
    assert_eq!(server.tool_timeout_ms, 2000.0);
    let server = resolve_server(
        "a",
        &parse(json!({ "command": "x", "startup_timeout_ms": 700 })).unwrap(),
    );
    assert_eq!(server.startup_timeout_ms, 700.0);
}

#[test]
fn tool_filters_and_approval_modes() {
    let server = resolve_server(
        "a",
        &parse(json!({
            "command": "x",
            "enabled_tools": ["read", "write"],
            "disabled_tools": ["write"],
            "default_tools_approval_mode": "prompt",
            "tools": { "read": { "approval_mode": "approve" } }
        }))
        .unwrap(),
    );
    let included: Vec<&str> = ["read", "write", "other"]
        .into_iter()
        .filter(|tool| tool_included(&server, tool))
        .collect();
    assert_eq!(included, ["read"]);
    assert_eq!(tool_approval_mode(&server, "read"), ApprovalMode::Approve);
    assert_eq!(tool_approval_mode(&server, "other"), ApprovalMode::Prompt);
    let plain = resolve_server("b", &parse(json!({ "command": "x" })).unwrap());
    assert_eq!(tool_approval_mode(&plain, "any"), ApprovalMode::Auto);
}

#[test]
fn the_view_keeps_the_field_order_and_numbers_and_shows_only_secret_names() {
    // 期望值就是规范化的配置把机密值换成 null（按原文比，键序与数字的写法也算）
    let stdio = parse(json!({
        "command": "npx",
        "args": ["-y", "x"],
        "env": { "B": "secret-b", "A": "secret-a" },
        "env_vars": ["HOME", { "name": "PATH" }, { "name": "LANG", "source": "local" }],
        "cwd": "/tmp",
        "enabled": false,
        "startup_timeout_sec": 30,
        "tool_timeout_sec": 2.5,
        "default_tools_approval_mode": "prompt",
        "enabled_tools": ["a", "z"],
        "disabled_tools": ["b"],
        "tools": { "z": { "approval_mode": "approve" }, "a": {} },
        "scopes": ["s"]
    }))
    .unwrap();
    assert_eq!(
        serde_json::to_string(&config_view(&stdio)).unwrap(),
        r#"{"command":"npx","args":["-y","x"],"env":{"B":null,"A":null},"env_vars":["HOME",{"name":"PATH"},{"name":"LANG","source":"local"}],"cwd":"/tmp","enabled":false,"startup_timeout_sec":30,"tool_timeout_sec":2.5,"default_tools_approval_mode":"prompt","enabled_tools":["a","z"],"disabled_tools":["b"],"tools":{"z":{"approval_mode":"approve"},"a":{}},"scopes":["s"]}"#
    );
    let http = parse(json!({
        "url": "https://example.com/mcp",
        "bearer_token_env_var": "TOKEN",
        "http_headers": { "X-Key": "secret" },
        "env_http_headers": { "X-Env": "VAR" },
        "oauth": { "client_id": "id" },
        "oauth_resource": "https://example.com",
        "startup_timeout_ms": 700
    }))
    .unwrap();
    assert_eq!(
        serde_json::to_string(&config_view(&http)).unwrap(),
        r#"{"url":"https://example.com/mcp","bearer_token_env_var":"TOKEN","http_headers":{"X-Key":null},"env_http_headers":{"X-Env":"VAR"},"oauth":{"client_id":"id"},"oauth_resource":"https://example.com","startup_timeout_ms":700}"#
    );
    assert_eq!(
        serde_json::to_string(&config_view(&Default::default())).unwrap(),
        "{}"
    );
}

#[test]
fn submitted_configs_keep_their_order_and_numbers_and_unknown_fields_are_rejected() {
    let input: McpServerConfigInput = serde_json::from_value(json!({
        "command": "x",
        "env": { "NEW": "v", "KEPT": null },
        "startup_timeout_sec": 30
    }))
    .unwrap();
    let stored = parse(json!({ "command": "x", "env": { "KEPT": "secret" } })).unwrap();
    let submitted = serde_json::to_value(&input).unwrap();
    let config = parse(with_kept_values(&submitted, Some(&stored)).unwrap()).unwrap();
    assert_eq!(
        Value::Object(config).to_string(),
        r#"{"command":"x","env":{"NEW":"v","KEPT":"secret"},"startup_timeout_sec":30}"#
    );
    assert!(
        serde_json::from_value::<McpServerConfigInput>(
            json!({ "command": "x", "bearer_token": "t" })
        )
        .is_err()
    );
}

#[test]
fn a_missing_file_has_no_servers_and_one_bad_server_does_not_spoil_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mcp.json");
    assert_eq!(read_mcp_file(&path).unwrap(), McpFile::default());
    std::fs::write(
        &path,
        json!({
            "mcpServers": {
                "good": { "command": "x" },
                "bad": { "command": "x", "url": "https://e" },
                "bad name": { "command": "x" }
            },
            "mcp_oauth_callback_port": 8765
        })
        .to_string(),
    )
    .unwrap();
    let file = read_mcp_file(&path).unwrap();
    assert_eq!(
        file.servers,
        [
            FileServer::Valid {
                name: "good".into(),
                config: parse(json!({ "command": "x" })).unwrap(),
            },
            FileServer::Invalid {
                name: "bad".into(),
                error: "url is not supported for stdio servers".into(),
            },
            FileServer::Invalid {
                name: "bad name".into(),
                error: "server name \"bad name\" may only contain letters, digits, \"_\" and \"-\""
                    .into(),
            },
        ]
    );
    assert_eq!(file.oauth_callback_port, Some(8765));
}

#[test]
fn writing_one_server_keeps_the_rest_with_mode_0600_and_deleting_removes_only_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mcp.json");
    std::fs::write(
        &path,
        json!({ "mcpServers": { "a": { "command": "x", "extra": true } }, "comment": "kept" })
            .to_string(),
    )
    .unwrap();
    let config = parse(json!({ "url": "https://example.com/mcp" })).unwrap();
    write_mcp_server(&path, "b", Some(&config)).unwrap();
    write_mcp_server(&path, "a", None).unwrap();
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(
        written,
        json!({ "mcpServers": { "b": { "url": "https://example.com/mcp" } }, "comment": "kept" })
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[test]
fn a_broken_file_fails_both_reading_and_writing_and_is_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mcp.json");
    std::fs::write(&path, "{ broken").unwrap();
    assert!(read_mcp_file(&path).is_err());
    let config = parse(json!({ "command": "x" })).unwrap();
    let error = write_mcp_server(&path, "a", Some(&config)).unwrap_err();
    assert!(error.downcast_ref::<McpFileError>().is_some());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ broken");
}

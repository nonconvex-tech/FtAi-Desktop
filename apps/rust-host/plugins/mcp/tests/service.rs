//! 服务层，照 0.12 的 tests/service.test.ts：配置文件、服务器的启动与重建、审批、重连失败的状态、MCP App。服务器是测试用的
//! stdio 服务器（真实起进程）。

mod support;

use std::time::Duration;

use ftai_agent::registry::ToolContent;
use ftai_ext::PreToolDecision;
use serde_json::{Value, json};
use support::{Options, UI, app_fixture, fixture, fixture_tools, harness, stdio};

fn code(error: &Value) -> &str {
    error["code"].as_str().unwrap_or_default()
}

fn names(entry: &Value, key: &str) -> Vec<String> {
    entry["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool[key].as_str().unwrap().to_owned())
        .collect()
}

fn with(config: Value, extra: Value) -> Value {
    let mut config = config;
    for (key, value) in extra.as_object().unwrap() {
        config[key] = value.clone();
    }
    config
}

#[tokio::test]
async fn adding_writes_mcp_json_connects_and_registers_qualified_tools() {
    let mut h = harness(Options::default()).await;
    h.call("add", json!({ "name": "fixture", "config": fixture() }))
        .await
        .unwrap();
    assert_eq!(h.file(), json!({ "mcpServers": { "fixture": fixture() } }));
    let entry = h.ready("fixture").await;
    assert_eq!(entry["authStatus"], "unsupported");
    assert_eq!(
        entry["serverInfo"],
        json!({ "name": "fixture", "version": "1.0.0", "title": "Fixture" })
    );
    assert!(names(&entry, "publicName").contains(&"mcp__fixture__add".to_owned()));
    let add = entry["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "add")
        .unwrap();
    assert_eq!(add["title"], "Add Tool");
    assert_eq!(add["approvalMode"], "auto");
    assert!(h.has_tool("mcp__fixture__add"));
}

#[tokio::test]
async fn a_user_server_entry_carries_only_the_fields_that_apply() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    let entry = h.ready("fixture").await;
    // 用户的服务器不带 pack、provider、shadowed，连上了没有 error；字段顺序同 0.12
    let keys: Vec<&str> = entry
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "name",
            "config",
            "state",
            "authStatus",
            "serverInfo",
            "tools"
        ]
    );
    assert_eq!(entry["config"], fixture());
}

#[tokio::test]
async fn disabling_withdraws_tools_reenabling_reconnects_and_deleting_removes_from_the_file() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;
    h.call("setEnabled", json!({ "name": "fixture", "enabled": false }))
        .await
        .unwrap();
    let entry = h.server("fixture").await.unwrap();
    assert_eq!(entry["state"], "disabled");
    assert_eq!(entry["tools"], json!([]));
    assert!(!h.has_tool("mcp__fixture__add"));
    h.call("setEnabled", json!({ "name": "fixture", "enabled": true }))
        .await
        .unwrap();
    h.ready("fixture").await;
    h.call("delete", json!({ "name": "fixture" }))
        .await
        .unwrap();
    assert_eq!(h.list().await, Vec::<Value>::new());
    assert_eq!(h.file(), json!({ "mcpServers": {} }));
    assert!(!h.has_tool("mcp__fixture__add"));
}

#[tokio::test]
async fn enabled_and_disabled_tools_filter_what_the_model_gets() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": with(fixture(), json!({ "disabled_tools": ["crash", "fail"] })) } })),
        ..Options::default()
    })
    .await;
    let entry = h.ready("fixture").await;
    assert!(!names(&entry, "name").contains(&"crash".to_owned()));
    assert!(!h.has_tool("mcp__fixture__fail"));
    assert!(h.has_tool("mcp__fixture__add"));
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
async fn reload_applies_hand_edits_and_a_broken_file_blocks_listing_and_writing() {
    let mut h = harness(Options::default()).await;
    h.write_file(&json!({ "mcpServers": { "fixture": fixture(), "broken": { "command": "x", "url": "https://e" } } }));
    h.call("reload", Value::Null).await.unwrap();
    h.ready("fixture").await;
    let broken = h.server("broken").await.unwrap();
    assert_eq!(broken["state"], "failed");
    assert_eq!(broken["error"], "url is not supported for stdio servers");

    std::fs::write(&h.path, "{ broken").unwrap();
    h.call("reload", Value::Null).await.unwrap();
    let error = h.call("list", Value::Null).await.unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/config-unreadable");
    let error = h
        .call("add", json!({ "name": "other", "config": fixture() }))
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/config-unreadable");
    assert_eq!(std::fs::read_to_string(&h.path).unwrap(), "{ broken");
    assert!(h.has_tool("mcp__fixture__add"));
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

#[tokio::test]
async fn a_stdio_server_that_exits_at_once_reports_its_stderr() {
    let crash =
        stdio(json!({ "stderr": "gateway unreachable: ECONNREFUSED 127.0.0.1:18080", "exit": 1 }));
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "crash": crash } })),
        ..Options::default()
    })
    .await;
    let entry = h.wait_state("crash", "failed").await;
    assert!(
        entry["error"]
            .as_str()
            .unwrap()
            .contains("gateway unreachable: ECONNREFUSED 127.0.0.1:18080"),
        "{entry}"
    );
}

#[tokio::test]
async fn an_unreachable_server_shows_failed_with_a_reason() {
    let missing = std::env::temp_dir().join("ftai-no-such-binary");
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "missing": { "command": missing } } })),
        ..Options::default()
    })
    .await;
    let entry = h.wait_state("missing", "failed").await;
    assert!(
        entry["error"].as_str().unwrap().contains("was not found"),
        "{entry}"
    );
}

#[tokio::test]
async fn failed_servers_stay_failed_while_retrying() {
    let broken = stdio(json!({ "exit": 1 }));
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "broken": broken } })),
        ..Options::default()
    })
    .await;
    h.wait_state("broken", "failed").await;
    // 第一次重试在 0.5 秒后、第二次再过 1 秒
    let mut states = std::collections::BTreeSet::new();
    let until = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < until {
        let entry = h.server("broken").await.unwrap();
        states.insert(format!(
            "{}:{}",
            entry["state"],
            entry.get("error").is_some()
        ));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(states.into_iter().collect::<Vec<_>>(), ["\"failed\":true"]);
}

// ── 审批 ─────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn unannotated_tools_need_approval_until_allowed_in_the_session() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;
    h.session("s1", "guardian");
    assert_eq!(
        h.decide("s1", "mcp__fixture__add").await,
        PreToolDecision::ask(None, None)
    );
    h.call(
        "rememberApproval",
        json!({ "sessionId": "s1", "toolName": "mcp__fixture__add", "scope": "session" }),
    )
    .await
    .unwrap();
    assert_eq!(
        h.decide("s1", "mcp__fixture__add").await,
        PreToolDecision::Allow
    );
    // 别的会话照问
    h.session("s2", "guardian");
    assert_eq!(
        h.decide("s2", "mcp__fixture__add").await,
        PreToolDecision::ask(None, None)
    );
}

#[tokio::test]
async fn always_allow_writes_the_approval_mode_and_full_access_never_asks() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;
    h.session("s1", "read-only");
    h.call(
        "rememberApproval",
        json!({ "sessionId": "s1", "toolName": "mcp__fixture__greet", "scope": "always" }),
    )
    .await
    .unwrap();
    assert_eq!(
        h.file()["mcpServers"]["fixture"]["tools"],
        json!({ "greet": { "approval_mode": "approve" } })
    );
    h.ready("fixture").await;
    assert_eq!(
        h.decide("s1", "mcp__fixture__greet").await,
        PreToolDecision::Allow
    );
    h.session("full", "danger-full-access");
    assert_eq!(
        h.decide("full", "mcp__fixture__add").await,
        PreToolDecision::Allow
    );
    // 不是 MCP 的工具不管
    assert_eq!(h.decide("s1", "read_file").await, PreToolDecision::Allow);
}

#[tokio::test]
async fn sessions_without_a_preset_are_treated_as_read_only() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;
    assert_eq!(
        h.decide("unknown", "mcp__fixture__add").await,
        PreToolDecision::ask(None, None)
    );
}

// ── 工具的执行 ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn tools_run_with_their_raw_names_and_return_text() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    let entry = h.ready("fixture").await;
    let result = h
        .execute("mcp__fixture__add", json!({ "a": 2, "b": 3 }))
        .await;
    assert_eq!((result.text().as_str(), result.error), ("5", None));
    let result = h
        .execute("mcp__fixture__greet", json!({ "name": "World" }))
        .await;
    assert_eq!(result.text(), "Hello, World!");
    // 不是对象的参数交空对象
    let result = h.execute("mcp__fixture__echo", json!("text")).await;
    assert_eq!(result.text(), "{}");
    // MCP 的 isError 记成失败
    let result = h.execute("mcp__fixture__fail", json!({})).await;
    assert_eq!(result.text(), "Error: it failed");
    assert!(result.is_error);
    assert_eq!(result.error, None);
    // 名字里有不允许的字符时按规范化后的名字注册，调用时发原名
    let dotted = names(&entry, "publicName")
        .into_iter()
        .find(|name| name.starts_with("mcp__fixture__dotted_name_"))
        .unwrap();
    let result = h.execute(&dotted, json!({})).await;
    assert_eq!(result.text(), "dotted.name ok");
}

#[tokio::test]
async fn image_results_go_through_image_admission() {
    // 结果带图片时走图片的核对（规则见 tests/images.rs）：这个宿主没有附件服务，图片换成说明，文字照旧
    let spec =
        stdio(json!({ "tools": [{ "name": "image", "inputSchema": { "type": "object" } }] }));
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "img": spec } })),
        ..Options::default()
    })
    .await;
    h.ready("img").await;
    let result = h.execute("mcp__img__image", json!({})).await;
    assert!(!result.is_error);
    assert_eq!(
        result.content,
        [
            ToolContent::text("chart"),
            ToolContent::text(
                "[image unavailable: image/png; no attachment store is mounted; raw image data remains available to programmatic callers]"
            ),
        ]
    );
}

#[tokio::test]
async fn server_instructions_go_into_the_system_prompt_and_leave_with_the_server() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;
    let prompt = h.system_prompt();
    assert!(
        prompt.contains("### MCP server: fixture\n\nUse add to add numbers."),
        "{prompt}"
    );
    assert!(
        prompt.contains("## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: `fixture`.")
    );
    for tool in [
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
    ] {
        assert!(h.has_tool(tool), "{tool}");
    }
    h.call("setEnabled", json!({ "name": "fixture", "enabled": false }))
        .await
        .unwrap();
    let prompt = h.system_prompt();
    assert!(!prompt.contains("MCP server: fixture"));
    assert!(!prompt.contains("MCP resource servers"));
    assert!(!h.has_tool("list_mcp_resources"));
}

#[tokio::test]
async fn tool_list_changes_are_synced() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;
    assert!(!h.has_tool("mcp__fixture__added"));
    h.execute("mcp__fixture__change", json!({})).await;
    support::wait_until("the added tool", || h.has_tool("mcp__fixture__added")).await;
    assert!(h.has_tool("mcp__fixture__add"));
}

#[tokio::test]
async fn a_crashed_stdio_server_reconnects_and_serves_calls_again() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;
    let result = h.execute("mcp__fixture__crash", json!({})).await;
    assert!(result.is_error);
    h.wait_state("fixture", "failed").await;
    h.ready("fixture").await;
    let result = h
        .execute("mcp__fixture__add", json!({ "a": 1, "b": 1 }))
        .await;
    assert_eq!(result.text(), "2");
}

// ── 资源 ─────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn resources_are_listed_with_cursors_and_read_through_the_tools() {
    let server = stdio(json!({
        "noTools": true,
        "resources": [
            { "uri": "file:///a.txt", "name": "a", "mimeType": "text/plain" },
            { "uri": "file:///b.bin", "name": "b" }
        ],
        "templates": [{ "uriTemplate": "file:///{path}", "name": "files" }],
        "contents": {
            "file:///a.txt": [{ "uri": "file:///a.txt", "text": "hello" }],
            "file:///b.bin": [{ "uri": "file:///b.bin", "blob": "AAEC" }]
        }
    }));
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "files": server } })),
        ..Options::default()
    })
    .await;
    let entry = h.ready("files").await;
    assert_eq!(entry["tools"], json!([]));
    // 界面：两页合起来，只挑认识的字段
    let listed = h
        .call("resources", json!({ "name": "files" }))
        .await
        .unwrap();
    assert_eq!(
        listed,
        json!({
            "resources": [
                { "uri": "file:///a.txt", "name": "a", "mimeType": "text/plain" },
                { "uri": "file:///b.bin", "name": "b" }
            ],
            "resourceTemplates": [{ "uriTemplate": "file:///{path}", "name": "files" }]
        })
    );
    // 模型：游标原样交给服务器
    let first = h
        .execute("list_mcp_resources", json!({ "server": "files" }))
        .await;
    assert!(
        first.text().starts_with("MCP server: files\n"),
        "{}",
        first.text()
    );
    assert!(
        first.text().contains("\"nextCursor\":\"next\""),
        "{}",
        first.text()
    );
    let second = h
        .execute(
            "list_mcp_resources",
            json!({ "server": "files", "cursor": "next" }),
        )
        .await;
    assert!(second.text().contains("file:///b.bin") && !second.text().contains("file:///a.txt"));
    let read = h
        .execute(
            "read_mcp_resource",
            json!({ "server": "files", "uri": "file:///b.bin" }),
        )
        .await;
    assert!(
        read.text()
            .contains("[binary resource omitted (4 base64 chars); cannot be read inline]"),
        "{}",
        read.text()
    );
    let missing = h
        .execute(
            "read_mcp_resource",
            json!({ "server": "other", "uri": "file:///a.txt" }),
        )
        .await;
    assert_eq!(
        missing.text(),
        "Error: MCP resource server \"other\" is unavailable in this agent's scope"
    );
}

// ── MCP App ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn app_only_and_malformed_tools_are_not_given_to_the_model() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "app": app_fixture() } })),
        ..Options::default()
    })
    .await;
    let entry = h.ready("app").await;
    let mut listed = names(&entry, "name");
    listed.sort();
    assert_eq!(
        listed,
        [
            "bad-ui",
            "client-capabilities",
            "model-only",
            "show-weather"
        ]
    );
    assert!(h.has_tool("mcp__app__show-weather"));
    assert!(!h.has_tool("mcp__app__refresh-weather"));
    assert!(!h.has_tool("mcp__app__broken-ui"));
}

#[tokio::test]
async fn the_handshake_declares_the_mcp_apps_extension() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "app": app_fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("app").await;
    let result = h.execute("mcp__app__client-capabilities", json!({})).await;
    let capabilities: Value = serde_json::from_str(&result.text()).unwrap();
    assert_eq!(
        capabilities["extensions"]["io.modelcontextprotocol/ui"],
        json!({ "mimeTypes": ["text/html;profile=mcp-app"] })
    );
}

#[tokio::test]
async fn app_resources_are_validated_before_the_ui_gets_them() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "app": app_fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("app").await;
    let resource = h
        .call("readAppResource", json!({ "server": "app", "uri": UI }))
        .await
        .unwrap();
    assert_eq!(resource["uri"], UI);
    assert_eq!(
        resource["csp"],
        json!({ "connectDomains": ["https://api.example.com"], "resourceDomains": [], "frameDomains": [], "baseUriDomains": [] })
    );
    assert_eq!(resource["prefersBorder"], true);
    assert!(resource["html"].as_str().unwrap().contains("ui/initialize"));
    let cases = [
        (
            json!({ "server": "app", "uri": "ui://fixture/bad.html" }),
            "ftai-mcp/app-resource-invalid",
        ),
        (
            json!({ "server": "app", "uri": "https://example.com/" }),
            "ftai-mcp/app-resource-invalid",
        ),
        (
            json!({ "server": "missing", "uri": UI }),
            "ftai-mcp/server-not-found",
        ),
    ];
    for (params, expected) in cases {
        let error = h.call("readAppResource", params.clone()).await.unwrap_err();
        assert_eq!(code(&error), expected, "{params}");
    }
    h.call("setEnabled", json!({ "name": "app", "enabled": false }))
        .await
        .unwrap();
    let error = h
        .call("readAppResource", json!({ "server": "app", "uri": UI }))
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/server-unavailable");
}

#[tokio::test]
async fn apps_may_call_tools_open_to_them_and_get_the_raw_result() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "app": app_fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("app").await;
    let result = h
        .call(
            "callAppTool",
            json!({ "server": "app", "tool": "refresh-weather", "args": { "city": "北京" } }),
        )
        .await
        .unwrap();
    assert_eq!(
        result["content"],
        json!([{ "type": "text", "text": "北京: 25°C" }])
    );
    assert_eq!(
        result["structuredContent"],
        json!({ "city": "北京", "temperature": 25 })
    );
    assert_eq!(
        result["_meta"]["fixture/viewOnly"],
        "北京 的详细预报只给界面"
    );
    let result = h
        .call(
            "callAppTool",
            json!({ "server": "app", "tool": "show-weather", "args": { "city": "北京" } }),
        )
        .await
        .unwrap();
    assert_eq!(result["structuredContent"]["temperature"], 23);
    for tool in ["model-only", "broken-ui", "no-such-tool"] {
        let error = h
            .call(
                "callAppTool",
                json!({ "server": "app", "tool": tool, "args": {} }),
            )
            .await
            .unwrap_err();
        assert_eq!(code(&error), "ftai-mcp/app-tool-denied", "{tool}");
    }
}

#[tokio::test]
async fn tools_excluded_by_disabled_tools_are_closed_to_apps_too() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "app": with(app_fixture(), json!({ "disabled_tools": ["refresh-weather"] })) } })),
        ..Options::default()
    })
    .await;
    h.ready("app").await;
    let error = h
        .call(
            "callAppTool",
            json!({ "server": "app", "tool": "refresh-weather", "args": { "city": "北京" } }),
        )
        .await
        .unwrap_err();
    assert_eq!(code(&error), "ftai-mcp/app-tool-denied");
}

// ── streamable HTTP ──────────────────────────────────────────────────────────

#[tokio::test]
async fn http_servers_connect_through_the_network_client_with_their_headers() {
    let server = support::http_fixture(json!({ "tools": fixture_tools() }), None).await;
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "remote": { "url": server.url, "http_headers": { "X-Fixture": "yes" } } } })),
        ..Options::default()
    })
    .await;
    let entry = h.ready("remote").await;
    assert_eq!(entry["authStatus"], "unsupported");
    let result = h
        .execute("mcp__remote__greet", json!({ "name": "HTTP" }))
        .await;
    assert_eq!(result.text(), "Hello, HTTP!");
    let headers = server.headers();
    assert!(!headers.is_empty());
    assert!(headers.iter().all(|headers| headers["x-fixture"] == "yes"));
}

#[tokio::test]
async fn a_401_stops_at_login_required_and_stored_oauth_tokens_are_sent() {
    let server =
        support::http_fixture(json!({ "tools": fixture_tools() }), Some("oauth-token")).await;
    let url = server.url.clone();
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "remote": { "url": url } } })),
        ..Options::default()
    })
    .await;
    let entry = h.wait_state("remote", "failed").await;
    assert_eq!(entry["authStatus"], "notLoggedIn");
    // 不再自动重连：401 之后请求数不再增加
    let count = server.headers().len();
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(server.headers().len(), count);

    // 登录后存下的令牌：重新加载后带上它连上
    support::store_oauth_tokens(&h, "remote", &url, "oauth-token").await;
    h.call("reload", Value::Null).await.unwrap();
    let entry = h.ready("remote").await;
    assert_eq!(entry["authStatus"], "oAuth");
}

#[tokio::test]
async fn servers_do_not_start_when_start_servers_is_off() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        start_servers: false,
        ..Options::default()
    })
    .await;
    let entry = h.server("fixture").await.unwrap();
    assert_eq!(entry["state"], "starting");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!h.has_tool("mcp__fixture__add"));
    assert!(!h.has_tool("list_mcp_resources"));
}

#[tokio::test]
async fn servers_without_resources_capability_omit_resource_tools_and_markdown_lists_only_capable_ones()
 {
    let tools_only = stdio(json!({ "tools": fixture_tools(), "noResources": true }));
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "tools_only": tools_only } })),
        ..Options::default()
    })
    .await;
    h.ready("tools_only").await;
    assert!(h.has_tool("mcp__tools_only__add"));
    for tool in [
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
    ] {
        assert!(!h.has_tool(tool), "{tool}");
    }
    let prompt = h.system_prompt();
    assert!(!prompt.contains("MCP resource servers"), "{prompt}");

    // 再加一台带 resources 能力的服务器：只列这台，并用反引号排版而不是 JSON 数组
    h.call("add", json!({ "name": "with_res", "config": fixture() }))
        .await
        .unwrap();
    h.ready("with_res").await;
    assert!(h.has_tool("list_mcp_resources"));
    for name in [
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
    ] {
        let schema = h
            .registry
            .view("s")
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap()
            .schema;
        assert_eq!(
            schema.parameters["properties"]["server"]["description"],
            "Running MCP server name from MCP resource servers."
        );
        if name != "read_mcp_resource" {
            let cursor_desc = schema.parameters["properties"]["cursor"]["description"]
                .as_str()
                .unwrap();
            assert!(cursor_desc.contains("nextCursor"), "{cursor_desc}");
        }
    }
    let prompt = h.system_prompt();
    assert!(
        prompt.contains(
            "## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: `with_res`."
        ),
        "{prompt}"
    );
    assert!(
        !prompt.contains("with_res\",") && !prompt.contains("tools_only"),
        "{prompt}"
    );
    // 直接点名不支持 resources 的服务器也会被明确拒绝
    let unsupported = h
        .execute("list_mcp_resources", json!({ "server": "tools_only" }))
        .await;
    assert!(unsupported.is_error);
    assert!(
        unsupported.text().contains("does not support resources"),
        "{}",
        unsupported.text()
    );
}

#[tokio::test]
async fn mcp_resource_tools_and_remote_tools_reject_invalid_json_and_schema_violations() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;

    for (name, raw, snippet) in [
        ("list_mcp_resources", "{}", "server"),
        ("list_mcp_resources", "not json", "arguments"),
        ("read_mcp_resource", r#"{"server":"fixture"}"#, "uri"),
        (
            "read_mcp_resource",
            r#"{"server":123,"uri":"file:///a"}"#,
            "server",
        ),
        ("mcp__fixture__echo", "{bad", "invalid JSON"),
    ] {
        let result = h.execute_raw(name, raw).await;
        assert!(result.is_error, "{name} {raw}");
        assert_eq!(
            result
                .error
                .as_ref()
                .map(|e| (e.name.as_str(), e.code.as_str())),
            Some(("ToolArgsError", "INVALID_ARGS")),
            "{name} {raw}"
        );
        assert!(result.text().contains(snippet), "{}", result.text());
    }

    // 合法的非对象 JSON 仍按原约定转发 `{}` 给远端工具
    let passed = h.execute_raw("mcp__fixture__echo", "null").await;
    assert!(!passed.is_error, "{}", passed.text());
    assert_eq!(passed.text(), "{}");
}

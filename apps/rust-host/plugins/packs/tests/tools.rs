//! 模型管理能力的工具，照 0.12 的 tests/capability-tools.test.ts：写工具按权限模式要批准，来源只收 git 与 https 的 zip，
//! MCP 配置按参数拼出，同名时交回冲突而不覆盖。0.12 用替身，这里用真的 skills、mcp 两个插件（不联网的部分）。

mod support;

use ftai_ext::PreToolDecision;
use ftai_plugin_packs::tools::{
    format_pack_install_result, install_approval_decision, install_approval_reason, remote_source,
};
use ftai_plugin_packs::types::{
    ConflictAction, PackEntry, PackInstallOptions, PackInstallResult, PackInstallSource,
};
use serde_json::{Value, json};
use support::{Options, harness, temp, text, write_pack};

#[test]
fn full_access_runs_and_everything_else_asks_with_what_will_be_installed() {
    let skill = json!({ "source_type": "git", "url": "https://example.com/skill.git" });
    assert_eq!(
        install_approval_decision("install_skill", &skill, true, false),
        None
    );
    assert_eq!(
        install_approval_decision("install_skill", &skill, false, true),
        Some(PreToolDecision::ask(
            Some("The model wants to install a skill from https://example.com/skill.git".into()),
            None
        ))
    );
    // 要批准却问不了（子 agent）时拒绝，什么都不装，且提示不含内部模式名
    match install_approval_decision("install_skill", &skill, false, false) {
        Some(PreToolDecision::Deny { reason, .. }) => {
            assert!(!reason.contains("permission mode"), "{reason}");
            assert!(reason.contains("approval"), "{reason}");
        }
        other => panic!("expected Deny, got {other:?}"),
    }
    // 参数不合法时不生成不完整审批文案，交由工具执行期直接返回参数错误
    for (tool, invalid) in [
        ("install_plugin", json!({})),
        (
            "install_plugin",
            json!({ "source_type": "url", "url": "http://example.com/p.zip" }),
        ),
        (
            "install_plugin",
            json!({ "source_type": "git", "url": "https://example.com/p.git", "target_plugin_id": "demo@manual-1" }),
        ),
        (
            "add_mcp_server",
            json!({ "name": "docs", "transport": "stdio" }),
        ),
    ] {
        assert_eq!(
            install_approval_decision(tool, &invalid, false, true),
            None,
            "{tool}: {invalid}"
        );
    }
}

#[test]
fn approval_reasons_name_the_server_and_its_command_or_address() {
    assert_eq!(
        install_approval_reason(
            "add_mcp_server",
            &json!({ "name": "docs", "transport": "stdio", "command": "npx" })
        ),
        "The model wants to add MCP server docs (command npx)"
    );
    assert_eq!(
        install_approval_reason(
            "add_mcp_server",
            &json!({ "name": "web", "url": "https://mcp.example.com" })
        ),
        "The model wants to add MCP server web (https://mcp.example.com)"
    );
    assert_eq!(
        install_approval_reason(
            "install_plugin",
            &json!({ "url": "https://example.com/p.zip" })
        ),
        "The model wants to install a plugin from https://example.com/p.zip"
    );
}

#[test]
fn remote_sources_are_git_with_an_optional_ref_or_credential_free_https_zips() {
    assert_eq!(
        remote_source("git", " https://example.com/a.git ", Some("v1")).unwrap(),
        PackInstallSource::Git {
            url: "https://example.com/a.git".into(),
            reference: Some("v1".into()),
            subpath: None
        }
    );
    assert_eq!(
        remote_source("git", "git@example.com:a.git", Some(" ")).unwrap(),
        PackInstallSource::Git {
            url: "git@example.com:a.git".into(),
            reference: None,
            subpath: None
        }
    );
    assert_eq!(
        remote_source("url", "https://example.com/a.zip", None).unwrap(),
        PackInstallSource::Url {
            url: "https://example.com/a.zip".into()
        }
    );
    for (source_type, url, reference, message) in [
        ("url", "http://example.com/a.zip", None, "https"),
        (
            "url",
            "https://user:pw@example.com/a.zip",
            None,
            "credentials",
        ),
        (
            "url",
            "https://example.com/a.zip",
            Some("main"),
            "only valid for a git source",
        ),
        ("git", "  ", None, "url is required"),
    ] {
        let error = remote_source(source_type, url, reference).unwrap_err();
        assert!(error.contains(message), "{url}: {error}");
    }
}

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

fn output(result: ftai_agent::registry::ToolResult) -> Value {
    assert!(!result.is_error, "{}", result.text());
    serde_json::from_str(&result.text()).unwrap()
}

fn failure(result: ftai_agent::registry::ToolResult) -> String {
    assert!(result.is_error);
    assert_eq!(result.error, None);
    result.text()
}

#[tokio::test]
async fn list_installed_lists_the_three_kinds_without_secrets() {
    let mut h = harness(Options::default()).await;
    let (_src_dir, src) = temp();
    let pack = match h
        .packs
        .add(
            PackInstallSource::Local {
                path: text(&write_pack(&src, "github", "1.0.0", None)),
            },
            PackInstallOptions::default(),
        )
        .await
        .unwrap()
    {
        ftai_plugin_packs::types::PackInstallResult::Pack(pack) => pack,
        conflict => panic!("{conflict:?}"),
    };
    h.call(
        "ftaiMcp.add",
        json!({ "name": "local", "config": { "command": "node", "env": { "SECRET": "x" } } }),
    )
    .await
    .unwrap();
    let listed = output(h.execute("list_installed", json!({})).await);
    assert_eq!(
        listed,
        json!({
            "plugins": [{ "id": pack.id, "name": "github", "version": "1.0.0", "enabled": true, "source": text(&src) }],
            "skills": [{
                "name": "github-skill",
                "path": text(&pack_path(&pack.path).join("skills/github-skill/SKILL.md")),
                "enabled": true,
                "plugin": pack.id,
            }],
            "mcp_servers": [
                { "name": "github-server", "enabled": true, "transport": "stdio", "endpoint": "ftai-missing-binary", "plugin": pack.id },
                { "name": "local", "enabled": true, "transport": "stdio", "endpoint": "node" },
            ],
        })
    );
    assert!(!listed.to_string().contains("SECRET"));
}

fn pack_path(path: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(path)
}

#[tokio::test]
async fn install_plugin_checks_the_source_and_the_update_target_before_installing() {
    let h = harness(Options::default()).await;
    assert_eq!(
        failure(h.execute("install_plugin", json!({ "source_type": "git", "url": "https://example.com/demo.git", "conflict_action": "updateExisting" })).await),
        "Error: target_plugin_id is required to update an existing plugin"
    );
    for conflict_action in [None, Some("installCopy")] {
        let mut args = json!({
            "source_type": "git",
            "url": "https://example.com/demo.git",
            "target_plugin_id": "demo@manual-1",
        });
        if let Some(action) = conflict_action {
            args["conflict_action"] = json!(action);
        }
        assert_eq!(
            failure(h.execute("install_plugin", args).await),
            "Error: target_plugin_id is only valid with conflict_action \"updateExisting\""
        );
    }
    let updated = format_pack_install_result(
        Some(ConflictAction::UpdateExisting),
        PackInstallResult::Pack(Box::new(PackEntry {
            id: "demo@manual-1".into(),
            name: "demo".into(),
            namespace: "manual-1".into(),
            version: "2.0.0".into(),
            display_name: "Demo".into(),
            description: None,
            developer_name: None,
            locales: None,
            icon: None,
            builtin: false,
            enabled: true,
            error: None,
            path: "/tmp/demo".into(),
            installed_from: None,
            apps: Vec::new(),
            hooks: Vec::new(),
        })),
    );
    assert_eq!(updated["status"], "updated");
    assert_eq!(
        failure(
            h.execute(
                "install_plugin",
                json!({ "source_type": "url", "url": "http://example.com/demo.zip" })
            )
            .await
        ),
        "Error: a zip url must use https and carry no credentials"
    );
    assert_eq!(
        failure(
            h.execute(
                "install_skill",
                json!({ "source_type": "url", "url": "https://example.com/a.zip", "ref": "main" })
            )
            .await
        ),
        "Error: ref is only valid for a git source"
    );
}

#[tokio::test]
async fn add_mcp_server_conflicts_with_user_servers_unless_told_to_replace() {
    let mut h = harness(Options::default()).await;
    let (_src_dir, src) = temp();
    h.packs
        .add(
            PackInstallSource::Local {
                path: text(&write_pack(&src, "github", "1.0.0", None)),
            },
            PackInstallOptions::default(),
        )
        .await
        .unwrap();
    h.call(
        "ftaiMcp.add",
        json!({ "name": "docs", "config": { "command": "node" } }),
    )
    .await
    .unwrap();
    let args = json!({ "name": "docs", "transport": "streamableHttp", "url": "https://docs.example.com/mcp" });
    let conflict = output(h.execute("add_mcp_server", args.clone()).await);
    assert_eq!(conflict["status"], "conflict");
    assert_eq!(conflict["existing"]["endpoint"], "node");

    let mut replace = args.clone();
    replace["replace_existing"] = json!(true);
    assert_eq!(
        output(h.execute("add_mcp_server", replace).await)["status"],
        "updated"
    );
    // 能力包带的同名服务器不阻塞覆盖，但结果带非阻塞 warning 提示已覆盖能力包自带服务器
    let added = output(h.execute("add_mcp_server", json!({ "name": "github-server", "transport": "stdio", "command": " gh-mcp ", "args": ["-y", " ", "pkg"], "env": { " A ": "1", " ": "x" }, "env_vars": [" "], "cwd": "" })).await);
    assert_eq!(added["status"], "installed");
    let warning = added["warning"].as_str().unwrap_or_default();
    assert!(
        warning.contains("github-server") && warning.contains("already provided by plugin"),
        "{added}"
    );
    let file: Value = serde_json::from_str(&std::fs::read_to_string(&h.mcp_path).unwrap()).unwrap();
    assert_eq!(
        file["mcpServers"]["docs"],
        json!({ "url": "https://docs.example.com/mcp" })
    );
    assert_eq!(
        file["mcpServers"]["github-server"],
        json!({ "command": "gh-mcp", "args": ["-y", "pkg"], "env": { "A": "1" } })
    );
}

#[tokio::test]
async fn add_mcp_server_checks_names_object_values_and_addresses() {
    let h = harness(Options::default()).await;
    for (args, message) in [
        (
            json!({ "name": "a b", "transport": "stdio", "command": "x" }),
            "letters, digits",
        ),
        (
            json!({ "name": "a", "transport": "stdio", "command": "x", "env": { "A": 1 } }),
            "env values must be strings",
        ),
        (
            json!({ "name": "a", "transport": "streamableHttp", "url": "ftp://x" }),
            "http or https",
        ),
        (
            json!({ "name": "a", "transport": "stdio" }),
            "command is required",
        ),
    ] {
        let text = failure(h.execute("add_mcp_server", args.clone()).await);
        assert!(text.contains(message), "{args}: {text}");
    }
    assert!(!h.mcp_path.exists());
}

#[tokio::test]
async fn add_mcp_server_rejects_mixed_transport_fields_and_invalid_schema_args() {
    let h = harness(Options::default()).await;
    for (args, message) in [
        (
            json!({ "name": "a", "transport": "stdio", "command": "npx", "url": "https://x.com/mcp" }),
            "url is not supported for stdio servers",
        ),
        (
            json!({ "name": "a", "transport": "stdio", "command": "npx", "http_headers": { "X": "1" } }),
            "http_headers is not supported for stdio servers",
        ),
        (
            json!({ "name": "a", "transport": "streamableHttp", "url": "https://x.com/mcp", "command": "npx" }),
            "command is not supported for streamableHttp servers",
        ),
        (
            json!({ "name": "a", "transport": "streamableHttp", "url": "https://x.com/mcp", "env_vars": ["TOKEN"] }),
            "env_vars is not supported for streamableHttp servers",
        ),
    ] {
        let text = failure(h.execute("add_mcp_server", args.clone()).await);
        assert!(text.contains(message), "{args}: {text}");
    }

    for (name, raw, snippet) in [
        ("list_installed", "not json", "arguments"),
        ("install_plugin", r#"{"source_type":"git"}"#, "url"),
        (
            "install_skill",
            r#"{"source_type":"bad","url":"https://x.com/s.zip"}"#,
            "source_type",
        ),
        (
            "add_mcp_server",
            r#"{"name":"a","transport":"ws","url":"https://x.com"}"#,
            "transport",
        ),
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
    assert!(!h.mcp_path.exists());
}

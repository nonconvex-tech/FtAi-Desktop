//! 清单、版本与内容的读法，@ 提到能力包，照 0.12 的 tests/manifest.test.ts（用例翻译自旧版 `core-plugins` 的 `manifest.rs`、
//! `store_tests.rs` 与 `loader_tests.rs`）。

use std::cmp::Ordering;
use std::path::{Path, PathBuf};

use ftai_plugin_packs::contents::{pack_apps, pack_hooks, pack_servers, pack_skill_paths};
use ftai_plugin_packs::manifest::{
    ManifestHooks, ManifestServers, active_version, compare_versions, install_version,
    parse_manifest, read_manifest, resolve_manifest_path,
};
use ftai_plugin_packs::mention::{mentioned_packs, render_mention_hint};
use ftai_plugin_packs::types::{PackApp, PackHook};
use serde_json::{Value, json};

fn temp() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    (dir, root)
}

fn write(root: &Path, path: &str, content: &Value) {
    let target = root.join(path);
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    let text = match content {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    std::fs::write(target, text).unwrap();
}

fn parse(root: &str, value: Value) -> ftai_plugin_packs::manifest::Manifest {
    parse_manifest(Path::new(root), &value.to_string()).unwrap()
}

#[test]
fn manifests_are_found_in_order_with_trimmed_versions_and_display_names() {
    let (_dir, root) = temp();
    write(
        &root,
        ".codex-plugin/plugin.json",
        &json!({ "name": "demo", "version": " 1.2.0 ", "interface": { "displayName": "Demo", "developerName": "Dev" } }),
    );
    let manifest = read_manifest(&root).unwrap().unwrap();
    assert_eq!(manifest.name, "demo");
    assert_eq!(manifest.version.as_deref(), Some("1.2.0"));
    assert_eq!(manifest.display_name, "Demo");
    assert_eq!(manifest.developer_name.as_deref(), Some("Dev"));
    write(
        &root,
        ".ftai-plugin/plugin.json",
        &json!({ "name": "first" }),
    );
    let manifest = read_manifest(&root).unwrap().unwrap();
    assert_eq!(
        (manifest.name.as_str(), manifest.display_name.as_str()),
        ("first", "first")
    );
}

#[test]
fn top_level_display_name_locales_and_icon_are_read_with_interface_first() {
    let manifest = parse(
        "/p",
        json!({
            "name": "code-review",
            "displayName": "Code Review",
            "icon": "https://cdn.example.com/icon.svg",
            "locales": { "zh-CN": { "displayName": "代码审查", "tags": ["审查", 1] }, "broken": "x" },
        }),
    );
    assert_eq!(manifest.display_name, "Code Review");
    assert_eq!(
        manifest.icon.as_deref(),
        Some("https://cdn.example.com/icon.svg")
    );
    assert_eq!(
        json!(manifest.locales.unwrap()),
        json!({ "zh-CN": { "displayName": "代码审查", "tags": ["审查"] } })
    );
    let manifest = parse(
        "/p",
        json!({ "name": "a", "displayName": "Top", "interface": { "displayName": "Ui" } }),
    );
    assert_eq!(manifest.display_name, "Ui");
}

#[test]
fn blank_names_take_the_root_name_and_broken_manifests_fail() {
    let (_dir, root) = temp();
    assert_eq!(read_manifest(&root).unwrap(), None);
    write(&root, ".ftai-plugin/plugin.json", &json!({ "name": " " }));
    assert_eq!(
        read_manifest(&root).unwrap().unwrap().name,
        root.file_name().unwrap().to_string_lossy()
    );
    write(&root, ".ftai-plugin/plugin.json", &json!("{ broken"));
    assert!(
        read_manifest(&root)
            .unwrap_err()
            .0
            .contains("not valid JSON")
    );
}

#[test]
fn manifest_paths_start_with_dot_slash_and_stay_inside() {
    assert_eq!(
        resolve_manifest_path(Path::new("/p"), &json!("./skills/a")),
        Some(Path::new("/p").join("skills").join("a"))
    );
    for bad in [
        json!("skills"),
        json!("./"),
        json!("../x"),
        json!("./a/../../x"),
        json!("/abs"),
        json!("./C:/x"),
        json!("C:\\x"),
        json!(1),
    ] {
        assert_eq!(resolve_manifest_path(Path::new("/p"), &bad), None, "{bad}");
    }
}

#[test]
fn path_fields_take_strings_arrays_paths_or_inline_values() {
    let p = Path::new("/p");
    let manifest = parse(
        "/p",
        json!({
            "skills": ["./a", "b", "./c"],
            "mcpServers": { "github": { "command": "npx" } },
            "apps": "./apps.json",
            "hooks": ["./h1.json", "./h2.json"],
        }),
    );
    assert_eq!(manifest.skills, [p.join("a"), p.join("c")]);
    assert_eq!(
        manifest.mcp_servers,
        Some(ManifestServers::Inline(
            json!({ "github": { "command": "npx" } })
                .as_object()
                .cloned()
                .unwrap()
        ))
    );
    assert_eq!(manifest.apps, Some(p.join("apps.json")));
    assert_eq!(
        manifest.hooks,
        Some(ManifestHooks::Paths(vec![
            p.join("h1.json"),
            p.join("h2.json")
        ]))
    );
    let manifest = parse(
        "/p",
        json!({ "mcpServers": "./servers.json", "hooks": { "hooks": {} } }),
    );
    assert_eq!(
        manifest.mcp_servers,
        Some(ManifestServers::Path(p.join("servers.json")))
    );
    assert_eq!(
        manifest.hooks,
        Some(ManifestHooks::Inline(vec![json!({ "hooks": {} })]))
    );
}

#[test]
fn install_versions_default_to_local_and_reject_bad_values() {
    assert_eq!(install_version("{}").unwrap(), "local");
    assert_eq!(
        install_version(r#"{"version":" 2.0.0 "}"#).unwrap(),
        "2.0.0"
    );
    for (text, message) in [
        (r#"{"version":1}"#, "expected string"),
        (r#"{"version":"  "}"#, "must not be blank"),
        (r#"{"version":"1/2"}"#, "only ASCII"),
        (r#"{"version":".."}"#, "only ASCII"),
    ] {
        assert!(
            install_version(text).unwrap_err().0.contains(message),
            "{text}"
        );
    }
}

#[test]
fn the_active_version_is_local_or_the_highest_semver() {
    let versions = |items: &[&str]| {
        items
            .iter()
            .map(|item| (*item).to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        active_version(&versions(&["1.0.0", "local", "9.0.0"])).as_deref(),
        Some("local")
    );
    assert_eq!(
        active_version(&versions(&["1.9.0", "1.10.0", "1.2.0"])).as_deref(),
        Some("1.10.0")
    );
    assert_eq!(active_version(&[]), None);
    assert_eq!(compare_versions("1.0.0-alpha", "1.0.0"), Ordering::Less);
    assert_eq!(
        compare_versions("1.0.0-alpha.2", "1.0.0-alpha.10"),
        Ordering::Less
    );
    assert_eq!(
        compare_versions("1.0.0-alpha", "1.0.0-1"),
        Ordering::Greater
    );
    assert_eq!(compare_versions("beta", "alpha"), Ordering::Greater);
}

#[test]
fn skill_directories_come_from_the_manifest_or_an_existing_skills_folder() {
    let (_dir, root) = temp();
    let empty = parse_manifest(&root, "{}").unwrap();
    assert!(pack_skill_paths(&root, &empty).is_empty());
    std::fs::create_dir(root.join("skills")).unwrap();
    assert_eq!(pack_skill_paths(&root, &empty), [root.join("skills")]);
    let direct = parse_manifest(&root, r#"{"skills":"./direct"}"#).unwrap();
    assert_eq!(pack_skill_paths(&root, &direct), [root.join("direct")]);
}

#[test]
fn servers_come_from_either_file_shape_or_inline_and_broken_files_are_empty() {
    let (_dir, root) = temp();
    let manifest = parse_manifest(&root, "{}").unwrap();
    let servers = |manifest| Value::Object(pack_servers(&root, manifest));
    assert_eq!(servers(&manifest), json!({}));
    write(
        &root,
        ".mcp.json",
        &json!({ "mcpServers": { "a": { "command": "x" } } }),
    );
    assert_eq!(servers(&manifest), json!({ "a": { "command": "x" } }));
    write(&root, ".mcp.json", &json!({ "b": { "url": "https://e" } }));
    assert_eq!(servers(&manifest), json!({ "b": { "url": "https://e" } }));
    write(&root, ".mcp.json", &json!("{ broken"));
    assert_eq!(servers(&manifest), json!({}));
    let inline = parse_manifest(&root, r#"{"mcpServers":{"c":{"command":"y"}}}"#).unwrap();
    assert_eq!(servers(&inline), json!({ "c": { "command": "y" } }));
}

#[test]
fn apps_and_hooks_are_listed_with_the_root_hooks_file_first() {
    let (_dir, root) = temp();
    let manifest = parse_manifest(&root, "{}").unwrap();
    write(
        &root,
        ".app.json",
        &json!({ "apps": { "mail": { "id": "connector-1" }, "docs": {} } }),
    );
    assert_eq!(
        pack_apps(&root, &manifest),
        [
            PackApp {
                name: "docs".into(),
                id: None
            },
            PackApp {
                name: "mail".into(),
                id: Some("connector-1".into())
            },
        ]
    );
    let hooks = |command: &str| {
        json!({
            "hooks": {
                "PreToolUse": [
                    { "matcher": "Bash", "hooks": [{ "type": "command", "command": command }] },
                    { "hooks": [{ "type": "command", "command": command }] },
                ],
                "Stop": [],
            }
        })
    };
    write(&root, "hooks/hooks.json", &hooks("nested.sh"));
    assert_eq!(
        pack_hooks(&root, &manifest),
        [PackHook {
            event: "PreToolUse".into(),
            matchers: vec!["Bash".into()],
            types: vec!["command".into()],
            commands: vec!["nested.sh".into()],
        }]
    );
    write(&root, "hooks.json", &hooks("root.sh"));
    assert_eq!(pack_hooks(&root, &manifest)[0].commands, ["root.sh"]);
}

fn user(text: &str) -> Value {
    json!({ "source": { "kind": "user" }, "content": [{ "type": "text", "text": text }] })
}

#[test]
fn only_menu_links_in_user_messages_count_once_each() {
    assert_eq!(
        mentioned_packs(&[
            user(
                "用 [@GitHub](plugin://github@manual-1) 和 [@Docs](plugin://docs@builtin)，再 [@GitHub](plugin://github@manual-1)"
            ),
            json!({ "source": { "kind": "working-directory" }, "content": [{ "type": "text", "text": "[@X](plugin://x@y)" }] }),
            user("plugin://bare@id 不算"),
        ]),
        ["github@manual-1", "docs@builtin"]
    );
}

#[test]
fn mention_hints_list_live_skills_and_servers_or_nothing() {
    assert_eq!(
        render_mention_hint("GitHub", &["github-workflows".into()], &["github".into()]).unwrap(),
        [
            "Capabilities from the `GitHub` plugin:",
            "- Skills from this plugin: `github-workflows`.",
            "- MCP servers from this plugin available in this session: `github`.",
            "Use these plugin-associated capabilities to help solve the task.",
        ]
        .join("\n")
    );
    assert_eq!(render_mention_hint("Empty", &[], &[]), None);
}

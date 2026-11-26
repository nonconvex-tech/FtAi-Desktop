//! `config.toml`，由 0.12 的 `import-config.test.ts` 翻译：Skill 路径换成新 id；记忆、能力包、Skill 与 MCP 服务器按旧版的规则导入、
//! 重跑不再写；读不了时每一类都记为读不了；新版不导入的几样各记一项跳过。

mod common;

use std::path::Path;
use std::sync::Arc;

use common::targets::{FakeHost, run_round};
use ftai_plugin_importer::import_config::{ConfigTarget, config_steps, skill_id_of};
use ftai_plugin_importer::ledger::Ledger;
use ftai_plugin_importer::legacy_files::LegacyFiles;
use ftai_plugin_importer::runner::ImportStep;
use serde_json::json;

/// `root/.ftai/config.toml`，内容由 `FTAI_HOME` 的路径生成。
fn home(root: &Path, toml: impl FnOnce(&str) -> String) -> (Arc<LegacyFiles>, String) {
    let ftai_home = root.join(".ftai");
    std::fs::create_dir_all(&ftai_home).unwrap();
    let ftai_home_text = ftai_home.to_string_lossy().into_owned();
    std::fs::write(ftai_home.join("config.toml"), toml(&ftai_home_text)).unwrap();
    (Arc::new(LegacyFiles::new(&ftai_home, None)), ftai_home_text)
}

fn steps(host: &FakeHost, legacy: &Arc<LegacyFiles>, ftai_home: &str) -> Vec<ImportStep> {
    config_steps(
        legacy.clone(),
        ConfigTarget {
            memory: host.config.clone(),
            packs: host.config.clone(),
            skills: host.config.clone(),
            mcp: host.config.clone(),
            ftai_home: ftai_home.to_owned(),
        },
    )
}

fn ledger(root: &Path) -> Arc<Ledger> {
    Arc::new(Ledger::open(&root.join("host/storages")).unwrap())
}

#[test]
fn legacy_skill_paths_become_new_ids() {
    // 内置的、能力包里的，其余是路径本身
    assert_eq!(
        skill_id_of(
            "/h/.ftai/",
            "/h/.ftai/skills/.system/skill-creator/SKILL.md"
        ),
        "builtin:skill-creator"
    );
    assert_eq!(
        skill_id_of(
            "/h/.ftai",
            "/h/.ftai/plugins/cache/manual-1/github/1.2.0/skills/review/SKILL.md"
        ),
        "pack:github@manual-1/skills/review"
    );
    assert_eq!(
        skill_id_of(
            "/h/.ftai",
            "/h/.ftai/plugins/cache/manual-1/github/1.2.0/SKILL.md"
        ),
        "pack:github@manual-1/."
    );
    assert_eq!(
        skill_id_of("/h/.ftai", "/h/.ftai/skills/mine/SKILL.md"),
        "/h/.ftai/skills/mine/SKILL.md"
    );
    // Windows 的旧路径
    assert_eq!(
        skill_id_of(
            "C:\\Users\\me\\.ftai",
            "C:\\Users\\me\\.ftai\\skills\\.system\\pdf\\SKILL.md"
        ),
        "builtin:pdf"
    );
}

#[tokio::test]
async fn memory_packs_skills_and_mcp_servers_follow_the_legacy_rules_once() {
    let root = tempfile::tempdir().unwrap();
    let (legacy, ftai_home) = home(root.path(), |ftai_home| {
        format!(
            r#"
[features]
memories = false

[plugins."stock-card@builtin"]
enabled = true
[plugins."off@builtin"]
enabled = false
[plugins."github@manual-1"]
enabled = true
[plugins."ftshare@manual-2"]
enabled = false

[[skills.config]]
name = "dup"
enabled = false
[[skills.config]]
path = "{ftai_home}/skills/.system/skill-creator/SKILL.md"
enabled = false
[[skills.config]]
path = "{ftai_home}/skills/kept/SKILL.md"
enabled = false
[[skills.config]]
path = "{ftai_home}/skills/kept/SKILL.md"
enabled = true

[mcp_servers.map]
command = "npx"
args = ["-y", "map"]
environment_id = "e"
required = true
[mcp_servers.secret]
url = "https://mcp.example"
bearer_token = "t"
[mcp_servers.remote]
command = "x"
env_vars = [{{ name = "K", source = "remote" }}]
[mcp_servers."bad.name"]
command = "x"
[mcp_servers.mine]
command = "other"
"#
        )
    });
    let host = FakeHost::default();
    let plugins = &host.config;
    for (id, namespace) in [
        ("stock-card@builtin", "builtin"),
        ("documents@builtin", "builtin"),
        ("off@builtin", "builtin"),
        ("github@manual-1", "manual-1"),
        ("ftshare@manual-2", "manual-2"),
        ("loose@manual-3", "manual-3"),
    ] {
        plugins.add_pack(id, namespace);
    }
    plugins.add_skill("/a/dup/SKILL.md", "dup");
    plugins.add_skill("/b/dup/SKILL.md", "dup");
    plugins.add_skill("builtin:skill-creator", "skill-creator");
    plugins.add_skill(&format!("{ftai_home}/skills/kept/SKILL.md"), "kept");
    plugins
        .servers
        .lock()
        .unwrap()
        .insert("mine".into(), json!({ "command": "mine" }));

    let ledger = ledger(root.path());
    let round = run_round(&steps(&host, &legacy, &ftai_home), &ledger).await;
    assert_eq!(round.failures, Vec::<String>::new());
    let counts: Vec<(&str, u64, u64)> = round
        .status
        .steps
        .iter()
        .map(|step| (step.kind.as_str(), step.done, step.skipped))
        .collect();
    assert_eq!(
        counts,
        [
            ("memory", 1, 0),
            ("pack", 1, 0),
            ("skill", 1, 0),
            ("mcp-server", 1, 4),
            ("config", 0, 0)
        ]
    );
    assert!(!*plugins.memory_enabled.lock().unwrap());
    // 内置的没写这一节照样开着；其余没有这一节或没开的关掉
    assert_eq!(
        plugins
            .disabled_packs
            .lock()
            .unwrap()
            .iter()
            .collect::<Vec<_>>(),
        ["ftshare@manual-2", "loose@manual-3", "off@builtin"]
    );
    assert_eq!(
        plugins
            .disabled_skills
            .lock()
            .unwrap()
            .iter()
            .collect::<Vec<_>>(),
        [
            "/a/dup/SKILL.md",
            "/b/dup/SKILL.md",
            "builtin:skill-creator"
        ]
    );
    assert_eq!(
        plugins
            .servers
            .lock()
            .unwrap()
            .clone()
            .into_iter()
            .collect::<Vec<_>>(),
        [
            ("mine".to_owned(), json!({ "command": "mine" })),
            (
                "map".to_owned(),
                json!({ "command": "npx", "args": ["-y", "map"] })
            )
        ]
    );

    // 用户之后在新版里装的、重新打开的都不再被动
    plugins.add_pack("later@manual-4", "manual-4");
    plugins
        .disabled_skills
        .lock()
        .unwrap()
        .remove("builtin:skill-creator");
    plugins.servers.lock().unwrap().shift_remove("map");
    assert_eq!(
        run_round(&steps(&host, &legacy, &ftai_home), &ledger)
            .await
            .failures,
        Vec::<String>::new()
    );
    assert!(
        !plugins
            .disabled_packs
            .lock()
            .unwrap()
            .contains("later@manual-4")
    );
    assert!(
        !plugins
            .disabled_skills
            .lock()
            .unwrap()
            .contains("builtin:skill-creator")
    );
    assert!(!plugins.servers.lock().unwrap().contains_key("map"));
}

#[tokio::test]
async fn invalid_toml_fails_every_kind() {
    let root = tempfile::tempdir().unwrap();
    let (legacy, ftai_home) = home(root.path(), |_| "[broken".into());
    let host = FakeHost::default();
    let round = run_round(&steps(&host, &legacy, &ftai_home), &ledger(root.path())).await;
    let codes: Vec<Option<&str>> = round
        .status
        .steps
        .iter()
        .map(|step| step.error.as_ref().map(|error| error.code.as_str()))
        .collect();
    assert_eq!(codes, [Some("legacy-malformed"); 5]);
}

#[tokio::test]
async fn hooks_profiles_pack_mcp_settings_and_project_configs_are_listed_once_each() {
    let root = tempfile::tempdir().unwrap();
    let (legacy, ftai_home) = home(root.path(), |_| {
        r#"
[hooks]
x = 1
[plugins."github@manual-1"]
enabled = true
[plugins."github@manual-1".mcp_servers.gh]
enabled = false
[plugins."ftshare@manual-2".mcp_servers]
"#
        .into()
    });
    let ftai_home_path = Path::new(&ftai_home);
    std::fs::write(ftai_home_path.join("work.config.toml"), "").unwrap();
    std::fs::write(ftai_home_path.join(".config.toml"), "").unwrap();
    let with_config = root.path().join("with-config");
    std::fs::create_dir_all(with_config.join(".ftai")).unwrap();
    std::fs::write(with_config.join(".ftai/config.toml"), "").unwrap();
    std::fs::create_dir_all(root.path().join("plain")).unwrap();
    std::fs::create_dir_all(ftai_home_path.join("desktop")).unwrap();
    std::fs::write(
        ftai_home_path.join("desktop/projects.json"),
        json!([
            { "id": "p1", "name": "有配置", "folderPath": with_config },
            { "id": "p2", "name": "没有", "folderPath": root.path().join("plain") },
            { "id": "p3", "name": "目录不在", "folderPath": root.path().join("gone") },
        ])
        .to_string(),
    )
    .unwrap();
    let host = FakeHost::default();
    let last = steps(&host, &legacy, &ftai_home).pop().unwrap();
    let round = run_round(&[last], &ledger(root.path())).await;
    let skipped: Vec<(&str, Option<&str>, Option<&str>)> = round
        .results
        .iter()
        .map(|(_, key, label, record)| (key.as_str(), label.as_deref(), record.reason.as_deref()))
        .collect();
    assert_eq!(
        skipped,
        [
            ("hooks", None, Some("hooks-unsupported")),
            (
                "profile:work",
                Some("work.config.toml"),
                Some("profile-unsupported")
            ),
            (
                "pack-mcp:github@manual-1",
                Some("github@manual-1"),
                Some("pack-mcp-unsupported")
            ),
            (
                "project-config:p1",
                Some("有配置"),
                Some("project-config-unsupported")
            ),
        ]
    );
}

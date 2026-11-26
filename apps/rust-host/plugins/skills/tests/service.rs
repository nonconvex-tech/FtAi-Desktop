//! 服务层，照 0.12 的 tests/service.test.ts：模型与 `/<name>` 看到的（0.12 注册表的 `list` / `get`）、管理页的列表、开关、
//! 能力包、安装卸载与变化推送；监听的用例改写自 0.12 的 `skill-filesystem` 的单测。

mod support;

use std::path::PathBuf;
use std::time::Duration;

use ftai_plugin_skills::discovery::PackSkills as PackSkillDirs;
use ftai_plugin_skills::types::SkillScope;
use serde_json::{Value, json};
use support::{Options, harness, repo, skill, text, wait_until, write_skill};

fn skills_of(list: &Value) -> Vec<Value> {
    list["skills"].as_array().cloned().unwrap()
}

fn field(list: &Value, key: &str) -> Vec<Value> {
    skills_of(list)
        .iter()
        .map(|entry| entry[key].clone())
        .collect()
}

#[tokio::test]
async fn project_user_and_builtin_skills_are_visible_and_bodies_load_on_demand() {
    let h = harness(Options::default()).await;
    let repo = repo(&h.home, "repo");
    skill(&repo.join(".ftai/skills"), "project-skill");
    write_skill(&h.user, "user-skill", "user", "User body.");
    skill(&h.builtin, "builtin-skill");
    assert_eq!(
        h.names(Some(&repo)).await,
        ["builtin-skill", "project-skill", "user-skill"]
    );
    assert_eq!(h.names(None).await, ["builtin-skill", "user-skill"]);
    let loaded = h.skills.get("user-skill", None).await.unwrap();
    assert_eq!(loaded.content, "User body.");
    assert_eq!(loaded.summary.scope, SkillScope::User);
    assert_eq!(
        loaded.summary.resource_base,
        Some(ftai_ext::SkillResourceBase::Directory {
            path: text(&h.user.join("user-skill"))
        })
    );
}

fn copy_dir(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &to.join(entry.file_name()));
        } else {
            std::fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

#[tokio::test]
async fn the_composer_menu_lists_effective_user_invocable_skills_with_their_source() {
    let mut h = harness(Options::default()).await;
    let repo = repo(&h.home, "repo");
    let project = skill(&repo.join(".ftai/skills"), "project-skill");
    let user = skill(&h.user, "user-skill");
    // 关掉 user-invocable 的只给模型用；关掉开关的不生效：菜单里都没有
    std::fs::create_dir_all(h.user.join("model-only")).unwrap();
    std::fs::write(
        h.user.join("model-only/SKILL.md"),
        "---\nname: model-only\ndescription: d\nuser-invocable: false\n---\n\nBody.\n",
    )
    .unwrap();
    let off = text(&skill(&h.user, "switched-off"));
    h.call("setEnabled", json!({ "id": off, "enabled": false }))
        .await
        .unwrap();
    let real = |path: PathBuf| text(&std::fs::canonicalize(path).unwrap());
    assert_eq!(
        h.call("invocable", json!({ "cwd": repo })).await.unwrap(),
        json!([
            {
                "name": "project-skill",
                "description": "project-skill description",
                "path": real(project),
                "source": "repo",
            },
            {
                "name": "user-skill",
                "description": "user-skill description",
                "path": real(user),
                "source": "user",
            },
        ])
    );
    // 不给工作目录时没有项目里的
    let listed = h.call("invocable", json!({})).await.unwrap();
    assert_eq!(listed[0]["name"], "user-skill");
    assert_eq!(listed.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn the_bundled_skill_creator_reads_like_in_the_skills_package() {
    // 内置 Skill 是随宿主分发的那一份；没给内置目录时没有内置的
    let without = harness(Options {
        builtin: false,
        ..Options::default()
    })
    .await;
    assert!(without.names(None).await.is_empty());
    let mut h = harness(Options::default()).await;
    let bundled: PathBuf = [env!("CARGO_MANIFEST_DIR"), "../../builtin/skills"]
        .iter()
        .collect();
    copy_dir(&bundled, &h.builtin);
    let list = h.list(None).await;
    let entry = &skills_of(&list)[0];
    assert_eq!(entry["id"], "builtin:skill-creator");
    assert_eq!(entry["scope"], "system");
    assert_eq!(entry["displayName"], "Skill Creator");
    let loaded = h.skills.get("skill-creator", None).await.unwrap();
    assert!(loaded.content.contains("# Skill Creator"));
}

#[tokio::test]
async fn bad_entries_do_not_hide_other_skills_and_are_listed_as_issues() {
    let mut h = harness(Options::default()).await;
    skill(&h.user, "good");
    std::fs::create_dir_all(h.user.join("broken")).unwrap();
    std::fs::write(h.user.join("broken/SKILL.md"), "---\nname: broken\n---\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(h.user.join("loop"), h.user.join("loop")).unwrap();
    assert_eq!(h.names(None).await, ["good"]);
    let list = h.list(None).await;
    let codes: Vec<Value> = list["issues"]
        .as_array()
        .unwrap()
        .iter()
        .map(|issue| issue["code"].clone())
        .collect();
    let expected: &[&str] = if cfg!(unix) {
        &["description-missing", "unreadable"]
    } else {
        &["description-missing"]
    };
    assert_eq!(
        codes,
        expected.iter().map(|code| json!(code)).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn disabled_skills_leave_the_model_but_stay_listed() {
    let mut h = harness(Options::default()).await;
    let path = text(&skill(&h.user, "demo"));
    h.call("setEnabled", json!({ "id": path, "enabled": false }))
        .await
        .unwrap();
    assert!(h.names(None).await.is_empty());
    let list = h.list(None).await;
    assert_eq!(field(&list, "id"), [json!(path)]);
    assert_eq!(field(&list, "enabled"), [json!(false)]);
    assert_eq!(h.state(), json!({ "disabled": [path] }));
    h.call("setEnabled", json!({ "id": path, "enabled": true }))
        .await
        .unwrap();
    assert_eq!(h.names(None).await, ["demo"]);
    assert_eq!(h.state(), json!({ "disabled": [] }));
}

#[tokio::test]
async fn project_skills_shadow_user_ones_and_disabling_lets_the_next_take_over() {
    let mut h = harness(Options::default()).await;
    let repo = repo(&h.home, "repo");
    let project = text(&write_skill(
        &repo.join(".agents/skills"),
        "same",
        "project",
        "Body.",
    ));
    let user = text(&write_skill(&h.user, "same", "user", "Body."));
    let loaded = h.skills.get("same", Some(&repo)).await.unwrap();
    assert_eq!(loaded.summary.description, "project");
    let list = h.list(Some(&repo)).await;
    assert_eq!(field(&list, "path"), [json!(project), json!(user)]);
    assert_eq!(field(&list, "scope"), [json!("repo"), json!("user")]);
    assert_eq!(field(&list, "shadowedBy"), [Value::Null, json!(project)]);
    h.call("setEnabled", json!({ "id": project, "enabled": false }))
        .await
        .unwrap();
    assert_eq!(
        h.skills
            .get("same", Some(&repo))
            .await
            .unwrap()
            .summary
            .description,
        "user"
    );
    assert_eq!(
        field(&h.list(Some(&repo)).await, "shadowedBy"),
        [Value::Null, Value::Null]
    );
}

#[tokio::test]
async fn builtin_switches_are_keyed_by_name() {
    let mut h = harness(Options::default()).await;
    skill(&h.builtin, "helper");
    h.call(
        "setEnabled",
        json!({ "id": "builtin:helper", "enabled": false }),
    )
    .await
    .unwrap();
    assert!(h.names(None).await.is_empty());
    assert_eq!(h.state(), json!({ "disabled": ["builtin:helper"] }));
}

#[tokio::test]
async fn an_unreadable_state_file_keeps_everything_on_and_refuses_writes() {
    let mut h = harness(Options::default()).await;
    skill(&h.user, "demo");
    std::fs::create_dir_all(h.state_path.parent().unwrap()).unwrap();
    std::fs::write(&h.state_path, "{ broken").unwrap();
    assert_eq!(h.names(None).await, ["demo"]);
    let list = h.list(None).await;
    assert_eq!(list["issues"][0]["path"], json!(text(&h.state_path)));
    assert_eq!(list["issues"][0]["code"], "unreadable");
    let error = h
        .call("setEnabled", json!({ "id": "x", "enabled": false }))
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-skills/state-unreadable");
    assert_eq!(std::fs::read_to_string(&h.state_path).unwrap(), "{ broken");
}

#[tokio::test]
async fn other_keys_in_the_state_file_are_kept_in_place() {
    let mut h = harness(Options::default()).await;
    std::fs::create_dir_all(h.state_path.parent().unwrap()).unwrap();
    std::fs::write(&h.state_path, r#"{"disabled":["b"],"note":"kept"}"#).unwrap();
    h.call("setEnabled", json!({ "id": "a", "enabled": false }))
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(&h.state_path).unwrap(),
        "{\n  \"disabled\": [\n    \"a\",\n    \"b\"\n  ],\n  \"note\": \"kept\"\n}\n"
    );
}

/// 一个能力包：`skills/` 下的 Skill，加一个清单直接指到 Skill 目录的。
fn pack(home: &std::path::Path, name: &str) -> PathBuf {
    let root = home.join(format!(".ftai/plugins/cache/manual-1/{name}/1.0.0"));
    skill(&root.join("skills"), &format!("{name}-skill"));
    skill(&root, "direct");
    root
}

fn pack_dirs(root: &std::path::Path, paths: &[&str], enabled: bool) -> PackSkillDirs {
    PackSkillDirs {
        pack: "demo@manual-1".into(),
        root: root.to_path_buf(),
        paths: paths.iter().map(|path| root.join(path)).collect(),
        enabled,
    }
}

#[tokio::test]
async fn pack_skills_are_registered_per_pack_with_stable_switch_ids() {
    let mut h = harness(Options::default()).await;
    let root = pack(&h.home, "demo");
    h.skills
        .set_packs(vec![pack_dirs(&root, &["skills", "direct"], true)]);
    assert_eq!(h.names(None).await, ["demo-skill", "direct"]);
    let direct = h.skills.get("direct", None).await.unwrap();
    assert_eq!(direct.summary.scope, SkillScope::Pack);
    let list = h.list(None).await;
    assert_eq!(
        field(&list, "id"),
        [
            json!("pack:demo@manual-1/skills/demo-skill"),
            json!("pack:demo@manual-1/direct")
        ]
    );
    assert_eq!(
        field(&list, "pack"),
        [json!("demo@manual-1"), json!("demo@manual-1")]
    );
    assert_eq!(field(&list, "uninstallable"), [json!(false), json!(false)]);
}

#[tokio::test]
async fn disabled_packs_are_only_listed_and_users_beat_packs_which_beat_builtins() {
    let mut h = harness(Options::default()).await;
    let root = pack(&h.home, "demo");
    skill(&h.user, "direct");
    skill(&h.builtin, "demo-skill");
    let scopes = async |h: &support::Harness| -> Vec<String> {
        h.skills
            .summaries(None)
            .await
            .into_iter()
            .map(|summary| format!("{}:{}", summary.name, summary.scope.as_str()))
            .collect()
    };
    h.skills
        .set_packs(vec![pack_dirs(&root, &["skills", "direct"], true)]);
    assert_eq!(scopes(&h).await, ["demo-skill:pack", "direct:user"]);
    h.skills
        .set_packs(vec![pack_dirs(&root, &["skills", "direct"], false)]);
    assert_eq!(scopes(&h).await, ["demo-skill:system", "direct:user"]);
    let list = h.list(None).await;
    let shadowed: Vec<Value> = skills_of(&list)
        .iter()
        .filter(|entry| entry.get("pack").is_some())
        .map(|entry| entry.get("shadowedBy").cloned().unwrap_or(Value::Null))
        .collect();
    assert_eq!(shadowed, [Value::Null, Value::Null]);
}

#[tokio::test]
async fn removing_a_pack_forgets_its_switches_only() {
    let mut h = harness(Options::default()).await;
    let root = pack(&h.home, "demo");
    let other = text(&skill(&h.user, "other"));
    h.skills
        .set_packs(vec![pack_dirs(&root, &["skills"], true)]);
    h.call(
        "setEnabled",
        json!({ "id": "pack:demo@manual-1/skills/demo-skill", "enabled": false }),
    )
    .await
    .unwrap();
    h.call("setEnabled", json!({ "id": other, "enabled": false }))
        .await
        .unwrap();
    assert!(h.names(None).await.is_empty());
    h.skills.remove_pack("demo@manual-1").await.unwrap();
    assert_eq!(h.state(), json!({ "disabled": [other] }));
    assert_eq!(field(&h.list(None).await, "name"), [json!("other")]);
}

#[tokio::test]
async fn installing_from_a_local_directory_and_uninstalling_with_the_switch() {
    let mut h = harness(Options::default()).await;
    let source = h.home.join("source");
    skill(&source, "installed");
    let path = h
        .call(
            "add",
            json!({ "source": { "type": "local", "path": text(&source) } }),
        )
        .await
        .unwrap();
    assert_eq!(path, json!(text(&h.user.join("installed/SKILL.md"))));
    assert_eq!(h.names(None).await, ["installed"]);
    let list = h.list(None).await;
    assert_eq!(field(&list, "uninstallable"), [json!(true)]);
    assert_eq!(
        field(&list, "installedFrom"),
        [json!({ "sourceType": "local", "source": text(&source) })]
    );

    h.call("setEnabled", json!({ "id": path, "enabled": false }))
        .await
        .unwrap();
    h.call("delete", json!({ "path": path })).await.unwrap();
    assert!(skills_of(&h.list(None).await).is_empty());
    assert_eq!(h.state(), json!({ "disabled": [] }));
}

#[tokio::test]
async fn project_and_builtin_skills_cannot_be_uninstalled() {
    let mut h = harness(Options::default()).await;
    let repo = repo(&h.home, "repo");
    let project = text(&skill(&repo.join(".ftai/skills"), "project-skill"));
    let builtin = text(&skill(&h.builtin, "builtin-skill"));
    assert_eq!(
        field(&h.list(Some(&repo)).await, "uninstallable"),
        [json!(false), json!(false)]
    );
    for path in [project, builtin] {
        let error = h.call("delete", json!({ "path": path })).await.unwrap_err();
        assert_eq!(error["code"], "ftai-skills/not-uninstallable");
    }
}

#[tokio::test]
async fn the_change_feed_starts_with_changed_and_follows_switches() {
    let mut h = harness(Options::default()).await;
    let path = text(&skill(&h.user, "demo"));
    h.client.subscribe("ftaiSkills.watch");
    assert_eq!(h.client.item().await, json!({ "type": "changed" }));
    h.skills.set_enabled(&path, false).await.unwrap();
    assert_eq!(h.client.item().await, json!({ "type": "changed" }));
}

/// 反复做一处改动，直到推来 changed（60 秒截止）：机器忙时系统的文件事件会晚到，刚挂上监听时的那一次还可能丢掉
/// （同 files 插件的监听用例）。
async fn pushed_after(h: &mut support::Harness, change: impl Fn(usize)) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    for attempt in 0.. {
        change(attempt);
        if let Ok(item) = tokio::time::timeout(Duration::from_secs(1), h.client.item()).await {
            assert_eq!(item, json!({ "type": "changed" }));
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no change was pushed"
        );
    }
}

#[tokio::test]
async fn new_skills_in_the_user_directory_are_pushed() {
    let mut h = harness(Options::default()).await;
    h.client.subscribe("ftaiSkills.watch");
    assert_eq!(h.client.item().await, json!({ "type": "changed" }));
    // 用户目录还不存在：监听它最近的上级，建出来时推。每次重试都删掉再建，建目录的那次事件丢了也还有下一次
    let (user, ftai) = (h.user.clone(), h.home.join(".ftai"));
    pushed_after(&mut h, |attempt| {
        let _ = std::fs::remove_dir_all(&ftai);
        write_skill(
            &user,
            "watched-skill",
            &format!("version {attempt}"),
            "Body.",
        );
    })
    .await;
}

#[tokio::test]
async fn skills_in_listed_project_directories_are_pushed() {
    let mut h = harness(Options::default()).await;
    let repo = repo(&h.home, "repo");
    h.list(Some(&repo)).await;
    h.client.subscribe("ftaiSkills.watch");
    assert_eq!(h.client.item().await, json!({ "type": "changed" }));
    let (skills, ftai) = (repo.join(".ftai/skills"), repo.join(".ftai"));
    pushed_after(&mut h, |attempt| {
        let _ = std::fs::remove_dir_all(&ftai);
        write_skill(
            &skills,
            "project-skill",
            &format!("version {attempt}"),
            "Body.",
        );
    })
    .await;
}

#[tokio::test]
async fn disk_changes_apply_to_the_model_without_waiting_for_a_watcher() {
    let h = harness(Options::default()).await;
    assert!(h.names(None).await.is_empty());
    write_skill(&h.user, "watched-skill", "First description", "First body.");
    assert_eq!(h.names(None).await, ["watched-skill"]);
    write_skill(
        &h.user,
        "watched-skill",
        "Second description",
        "Second body.",
    );
    let loaded = h.skills.get("watched-skill", None).await.unwrap();
    assert_eq!(
        (loaded.summary.description.as_str(), loaded.content.as_str()),
        ("Second description", "Second body.")
    );
    std::fs::rename(h.user.join("watched-skill"), h.user.join("renamed-skill")).unwrap();
    write_skill(&h.user, "renamed-skill", "Renamed", "Body.");
    assert_eq!(h.names(None).await, ["renamed-skill"]);
    std::fs::remove_dir_all(h.home.join(".ftai")).unwrap();
    assert!(h.names(None).await.is_empty());
    let user = h.user.clone();
    wait_until("recreated", async || {
        skill(&user, "recreated-skill");
        h.names(None).await == ["recreated-skill"]
    })
    .await;
}

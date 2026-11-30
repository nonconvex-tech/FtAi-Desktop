//! 服务层，照 0.12 的 tests/service.test.ts：真的 skills、mcp 两个插件加本插件。能力包里的 Skill 进模型看得到的列表、服务器进
//! MCP 的列表，开关、安装（冲突、另装一份、更新）与卸载；另加 `ftai-packs/changed`、@ 提到能力包与官方市场取不到配置。

mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use ftai_ext::FtaiPacksChanged;
use ftai_plugin_packs::types::{
    ConflictAction, PackInstallOptions, PackInstallResult, PackInstallSource,
};
use serde_json::{Value, json};
use support::{Options, harness, temp, text, write_pack};

fn local(path: &std::path::Path) -> PackInstallSource {
    PackInstallSource::Local { path: text(path) }
}

fn installed(result: PackInstallResult) -> ftai_plugin_packs::types::PackEntry {
    match result {
        PackInstallResult::Pack(pack) => *pack,
        PackInstallResult::Conflict(conflict) => panic!("unexpected conflict: {conflict:?}"),
    }
}

fn code<T: std::fmt::Debug>(result: Result<T, ftai_remote::RemoteError>) -> String {
    result.unwrap_err().code
}

#[tokio::test]
async fn bundled_packs_register_skills_and_switches_reach_other_plugins() {
    let h = harness(Options {
        builtin: true,
        ..Options::default()
    })
    .await;
    let changes = Arc::new(AtomicUsize::new(0));
    let counted = changes.clone();
    h.app.context().on::<FtaiPacksChanged, _, _>(move |()| {
        counted.fetch_add(1, Ordering::SeqCst);
        async {}
    });
    let list = h.packs.list().await.unwrap();
    let rows: Vec<(&str, bool, bool, &str)> = list
        .iter()
        .map(|pack| {
            (
                pack.id.as_str(),
                pack.builtin,
                pack.enabled,
                pack.display_name.as_str(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        [
            ("documents@builtin", true, true, "Documents"),
            ("stock-card@builtin", true, true, "Stock Card"),
        ]
    );
    assert_eq!(h.skill_names().await, ["documents:pack", "stock-card:pack"]);
    assert!(h.packs.is_enabled("documents@builtin"));
    h.packs
        .set_enabled("documents@builtin", false)
        .await
        .unwrap();
    assert!(changes.load(Ordering::SeqCst) > 0);
    assert!(!h.packs.is_enabled("documents@builtin"));
    h.packs
        .set_enabled("stock-card@builtin", false)
        .await
        .unwrap();
    assert!(h.skill_names().await.is_empty());
    assert_eq!(
        h.packs_json(),
        json!({ "disabled": ["documents@builtin", "stock-card@builtin"] })
    );
    assert_eq!(
        code(h.packs.uninstall("stock-card@builtin").await),
        "ftai-packs/builtin-reserved"
    );
}

#[tokio::test]
async fn local_installs_register_skills_and_servers_that_switches_withdraw() {
    let mut h = harness(Options::default()).await;
    let (_src_dir, src) = temp();
    let pack = installed(
        h.packs
            .add(
                local(&write_pack(&src, "demo", "1.0.0", None)),
                PackInstallOptions::default(),
            )
            .await
            .unwrap(),
    );
    assert_eq!(
        (pack.name.as_str(), pack.version.as_str(), pack.enabled),
        ("demo", "1.0.0", true)
    );
    assert_eq!(pack.installed_from.as_ref().unwrap().source_type, "local");
    let id = pack.id.clone();
    let namespace = id.strip_prefix("demo@manual-").unwrap();
    assert!(
        namespace.len() == 12 && namespace.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "{id}"
    );
    assert_eq!(h.skill_names().await, ["demo-skill:pack"]);
    assert_eq!(h.servers().await, [format!("demo-server@{id}:on")]);
    h.packs.set_enabled(&id, false).await.unwrap();
    assert!(h.skill_names().await.is_empty());
    assert_eq!(h.servers().await, [format!("demo-server@{id}:off")]);
}

#[tokio::test]
async fn same_names_conflict_until_a_copy_or_an_update_is_chosen() {
    let h = harness(Options::default()).await;
    let (_v1_dir, v1) = temp();
    let first = installed(
        h.packs
            .add(
                local(&write_pack(&v1, "demo", "1.0.0", None)),
                PackInstallOptions::default(),
            )
            .await
            .unwrap(),
    );
    let id = first.id.clone();
    let (_v2_dir, v2) = temp();
    let v2 = write_pack(&v2, "demo", "2.0.0", Some("demo-skill-v2"));
    let conflict = h
        .packs
        .add(local(&v2), PackInstallOptions::default())
        .await
        .unwrap();
    let PackInstallResult::Conflict(conflict) = conflict else {
        panic!("expected a conflict");
    };
    assert_eq!(conflict.candidates.len(), 1);
    assert_eq!(
        (
            conflict.candidates[0].id.as_str(),
            conflict.candidates[0].display_name.as_str()
        ),
        (id.as_str(), "demo pack")
    );
    assert_eq!(h.packs.list().await.unwrap().len(), 1);

    let options = |action, target: Option<&str>| PackInstallOptions {
        conflict_action: Some(action),
        target: target.map(str::to_owned),
    };
    let copy = installed(
        h.packs
            .add(local(&v2), options(ConflictAction::InstallCopy, None))
            .await
            .unwrap(),
    );
    assert_ne!(copy.id, id);
    h.packs.uninstall(&copy.id).await.unwrap();

    let updated = installed(
        h.packs
            .add(
                local(&v2),
                options(ConflictAction::UpdateExisting, Some(&id)),
            )
            .await
            .unwrap(),
    );
    assert_eq!(
        (updated.id.as_str(), updated.version.as_str()),
        (id.as_str(), "2.0.0")
    );
    let namespace = id.split('@').nth(1).unwrap();
    let versions: Vec<String> = std::fs::read_dir(
        h.ftai_home
            .join("plugins/cache")
            .join(namespace)
            .join("demo"),
    )
    .unwrap()
    .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
    .collect();
    assert_eq!(versions, ["2.0.0"]);
    assert_eq!(h.skill_names().await, ["demo-skill-v2:pack"]);

    let (_other_dir, other) = temp();
    let other = write_pack(&other, "other", "1.0.0", None);
    for (target, expected) in [
        (id.as_str(), "ftai-packs/update-mismatch"),
        ("gone@manual-1", "ftai-packs/not-found"),
        ("stock-card@builtin", "ftai-packs/builtin-reserved"),
    ] {
        let result = h
            .packs
            .add(
                local(&other),
                options(ConflictAction::UpdateExisting, Some(target)),
            )
            .await;
        assert_eq!(code(result), expected, "{target}");
    }
}

#[tokio::test]
async fn uninstalling_removes_switches_server_settings_and_data() {
    let mut h = harness(Options::default()).await;
    let (_src_dir, src) = temp();
    let id = installed(
        h.packs
            .add(
                local(&write_pack(&src, "demo", "1.0.0", None)),
                PackInstallOptions::default(),
            )
            .await
            .unwrap(),
    )
    .id;
    h.packs.set_enabled(&id, false).await.unwrap();
    h.call(
        "ftaiMcp.setEnabled",
        json!({ "name": "demo-server", "enabled": false, "pack": id }),
    )
    .await
    .unwrap();
    std::fs::create_dir_all(h.ftai_home.join("plugins/data").join(&id)).unwrap();
    h.packs.uninstall(&id).await.unwrap();
    assert!(h.packs.list().await.unwrap().is_empty());
    assert!(h.servers().await.is_empty());
    assert_eq!(h.packs_json(), json!({ "disabled": [] }));
    let mcp: Value = serde_json::from_str(&std::fs::read_to_string(&h.mcp_path).unwrap()).unwrap();
    assert_eq!(mcp, json!({ "packServers": {} }));
    assert_eq!(
        std::fs::read_dir(h.ftai_home.join("plugins/data"))
            .unwrap()
            .count(),
        0
    );
    assert_eq!(code(h.packs.uninstall(&id).await), "ftai-packs/not-found");
}

#[tokio::test]
async fn an_unreadable_state_file_enables_nothing_and_refuses_writes() {
    let h = harness(Options {
        packs_json: Some("{ broken".into()),
        builtin: true,
        ..Options::default()
    })
    .await;
    assert_eq!(code(h.packs.list().await), "ftai-packs/state-unreadable");
    assert!(h.skill_names().await.is_empty());
    assert!(!h.packs.is_enabled("documents@builtin"));
    assert_eq!(
        code(h.packs.set_enabled("stock-card@builtin", true).await),
        "ftai-packs/state-unreadable"
    );
    assert_eq!(std::fs::read_to_string(&h.packs_path).unwrap(), "{ broken");
}

#[tokio::test]
async fn mentions_add_a_hint_with_the_packs_live_skills() {
    let h = harness(Options::default()).await;
    let (_src_dir, src) = temp();
    let pack = installed(
        h.packs
            .add(
                local(&write_pack(&src, "demo", "1.0.0", None)),
                PackInstallOptions::default(),
            )
            .await
            .unwrap(),
    );
    h.session("read-only");
    let user = |text: String| ftai_agent::prompt::user_message(&text, json!({ "kind": "user" }));
    let messages = h
        .pre_step(vec![user(format!(
            "用 [@demo pack](plugin://{}) 看看",
            pack.id
        ))])
        .await;
    let hint = messages
        .iter()
        .find(|message| message["source"]["kind"] == "pack-mention")
        .expect("a mention hint");
    assert_eq!(
        hint["source"],
        json!({ "kind": "pack-mention", "form": "instructions", "packs": [pack.id] })
    );
    assert_eq!(
        hint["content"][0]["text"],
        "Capabilities from the `demo pack` plugin:\n- Skills from this plugin: `demo-skill`.\nUse these plugin-associated capabilities to help solve the task."
    );
    // 关掉的能力包不补
    h.packs.set_enabled(&pack.id, false).await.unwrap();
    let messages = h
        .pre_step(vec![user(format!("[@demo pack](plugin://{})", pack.id))])
        .await;
    assert!(
        messages
            .iter()
            .all(|message| message["source"]["kind"] != "pack-mention")
    );
}

#[tokio::test]
async fn the_market_is_unavailable_without_the_account_plugin() {
    let h = harness(Options::default()).await;
    assert_eq!(
        code(h.packs.market(false).await),
        "ftai-packs/market-unavailable"
    );
}

#[tokio::test]
async fn manual_update_target_cannot_point_to_market_namespace() {
    let h = harness(Options::default()).await;
    let (_src_dir, src) = temp();
    let result = h
        .packs
        .add(
            local(&write_pack(&src, "demo", "1.0.0", None)),
            PackInstallOptions {
                conflict_action: Some(ConflictAction::UpdateExisting),
                target: Some("demo@market".into()),
            },
        )
        .await;
    assert_eq!(code(result), "ftai-packs/market-reserved");
}

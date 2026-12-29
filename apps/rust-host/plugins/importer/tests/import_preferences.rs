//! 偏好与项目：关掉的功能（由 0.12 `import-config.test.ts` 的「偏好」几项翻译；main 的 `7231e066` 删掉了远程控制开关这一项）、
//! 默认模型（由 `import-providers.test.ts` 里默认模型的部分翻译，提供方的对应直接写进台账）与项目建成工作区。
//!
//! 与 0.12 的不同：Rust 宿主的远程控制是核心插件，没有「功能」开关，`features:disabled` 里的 `remote-control` 不建停用插件的
//! 一项。

mod common;

use std::path::Path;
use std::sync::Arc;

use common::targets::{FakeHost, MemoryPlugins, legacy_home, run_round};
use ftai_plugin_importer::import_preferences::{
    DEFAULT_MODEL_ROW, PreferenceTarget, preference_step,
};
use ftai_plugin_importer::import_projects::project_step;
use ftai_plugin_importer::ledger::{Ledger, UnitRecord};
use ftai_plugin_importer::legacy_files::LegacyFiles;
use ftai_plugin_importer::providers::{self, route_of};
use ftai_plugin_importer::targets::Plugins;
use ftai_plugin_importer::types::UnitStatus;
use ftai_profile::ProfilePatch;
use serde_json::{Value, json};

struct Prefs {
    legacy: Arc<LegacyFiles>,
    ledger: Arc<Ledger>,
    profile: ProfilePatch,
}

fn prefs(root: &Path, prefs: Value) -> Prefs {
    let (ftai_home, preferences) = legacy_home(root, &[], Some(prefs));
    Prefs {
        legacy: Arc::new(LegacyFiles::new(&ftai_home, preferences.as_deref())),
        ledger: Arc::new(Ledger::open(&root.join("host/storages")).unwrap()),
        profile: ProfilePatch::new(&root.join("host")),
    }
}

impl Prefs {
    fn step(
        &self,
        plugins: Option<Arc<MemoryPlugins>>,
    ) -> ftai_plugin_importer::runner::ImportStep {
        let ledger = self.ledger.clone();
        preference_step(
            self.legacy.clone(),
            PreferenceTarget {
                profile: self.profile.clone(),
                route_of: Arc::new(move |name, model| route_of(&ledger, name, model)),
                plugins: Arc::new(move || {
                    plugins.clone().map(|plugins| plugins as Arc<dyn Plugins>)
                }),
            },
        )
    }

    /// 台账里提供方这一项的结果（直接写进台账，不跑提供方那一步）。
    fn provider(&self, name: &str, status: UnitStatus, route: Option<&str>) {
        if let Some(route) = route {
            self.ledger.map_id("provider", name, route).unwrap();
        }
        self.ledger
            .record(&UnitRecord {
                kind: "provider".into(),
                key: name.into(),
                status,
                importer: 2,
                at: 1,
                reason: None,
                error: None,
                legacy: None,
                notes: None,
            })
            .unwrap();
    }

    fn default_model(&self) -> Option<Value> {
        self.profile.config(DEFAULT_MODEL_ROW.0).unwrap()
    }
}

fn plugins(known: &[&str]) -> Arc<MemoryPlugins> {
    Arc::new(MemoryPlugins {
        known: known.iter().map(|name| (*name).to_owned()).collect(),
        ..Default::default()
    })
}

#[tokio::test]
async fn disabled_features_turn_off_their_plugins() {
    // 关掉的功能经插件管理停用对应的插件，不能关、不迁移的忽略；插件清单里没有的（没随应用分发）跳过
    let root = tempfile::tempdir().unwrap();
    let prefs = prefs(
        root.path(),
        json!({
            "features:disabled": ["feedback", "terminal", "update", "aiqa", "feedback", 3],
            "remote-control:enabled": true,
        }),
    );
    let plugins = plugins(&["@ftai/plugin-feedback", "@ftai/plugin-watchlist"]);
    let round = run_round(&[prefs.step(Some(plugins.clone()))], &prefs.ledger).await;
    assert_eq!(round.failures, Vec::<String>::new());
    assert_eq!(
        round.outcomes(),
        [
            json!(["feature:feedback", { "status": "done" }]),
            json!(["feature:terminal", { "status": "skipped", "reason": "plugin-unavailable" }]),
        ]
    );
    assert_eq!(*plugins.disabled.lock(), ["@ftai/plugin-feedback"]);

    // 做完记台账：用户之后在新版里重新打开的不会再被关掉
    run_round(&[prefs.step(Some(plugins.clone()))], &prefs.ledger).await;
    assert_eq!(plugins.disabled.lock().len(), 1);
}

#[tokio::test]
async fn remote_control_preferences_are_not_imported() {
    // 远程控制没有开关要导：插件启用即开启（main 的 7231e066）；Rust 宿主的远程控制也没有「功能」开关，关过的同样不建
    let root = tempfile::tempdir().unwrap();
    let prefs = prefs(
        root.path(),
        json!({ "features:disabled": ["remote-control"], "remote-control:enabled": true }),
    );
    let plugins = plugins(&["@ftai/plugin-feedback"]);
    let round = run_round(&[prefs.step(Some(plugins.clone()))], &prefs.ledger).await;
    assert_eq!(round.failures, Vec::<String>::new());
    assert_eq!(round.outcomes(), Vec::<Value>::new());
    assert!(plugins.disabled.lock().is_empty());
}

#[tokio::test]
async fn features_wait_for_the_plugin_manager() {
    let root = tempfile::tempdir().unwrap();
    let prefs = prefs(root.path(), json!({ "features:disabled": ["terminal"] }));
    let round = run_round(&[prefs.step(None)], &prefs.ledger).await;
    assert_eq!(
        round.outcomes(),
        [
            json!(["feature:terminal", { "status": "skipped", "reason": "plugin-manager-unavailable" }])
        ]
    );
    // 插件管理起来后的下一轮补上
    let plugins = plugins(&["@ftai/plugin-terminal-controller"]);
    run_round(&[prefs.step(Some(plugins.clone()))], &prefs.ledger).await;
    assert_eq!(
        *plugins.disabled.lock(),
        ["@ftai/plugin-terminal-controller"]
    );
}

#[tokio::test]
async fn the_default_model_becomes_a_route_selection_once() {
    // 内置路由带强度；第三方的不带；重跑不再写
    let root = tempfile::tempdir().unwrap();
    let builtin = prefs(
        &root.path().join("builtin"),
        json!({ "provider:selected-provider": "FTAI", "provider:selected-model": " deepseek/v4 ", "session:reasoning-effort": "high" }),
    );
    let round = run_round(&[builtin.step(None)], &builtin.ledger).await;
    assert_eq!(
        round.outcomes(),
        [json!(["default-model", { "status": "done" }])]
    );
    assert_eq!(
        builtin.default_model(),
        Some(json!({ "provider": "ftai", "model": "deepseek/v4", "reasoningEffort": "high" }))
    );

    let custom = prefs(
        &root.path().join("custom"),
        json!({ "provider:selected-provider": "GW", "provider:selected-model": "resp", "session:reasoning-effort": "high" }),
    );
    custom.provider("GW", UnitStatus::Done, Some("custom-11111111"));
    custom
        .ledger
        .map_id(
            "provider-model",
            &providers::provider_model_key("GW", "resp"),
            "custom-22222222",
        )
        .unwrap();
    run_round(&[custom.step(None)], &custom.ledger).await;
    assert_eq!(
        custom.default_model(),
        Some(json!({ "provider": "custom-22222222", "model": "resp" }))
    );
    let before = std::fs::read_to_string(custom.profile.path()).unwrap();
    assert_eq!(
        run_round(&[custom.step(None)], &custom.ledger)
            .await
            .failures,
        Vec::<String>::new()
    );
    assert_eq!(
        std::fs::read_to_string(custom.profile.path()).unwrap(),
        before
    );
}

#[tokio::test]
async fn a_chosen_default_model_is_kept() {
    let root = tempfile::tempdir().unwrap();
    let prefs = prefs(
        root.path(),
        json!({ "provider:selected-provider": "FTAI", "provider:selected-model": "m1" }),
    );
    let (row, package) = DEFAULT_MODEL_ROW;
    prefs
        .profile
        .edit(row, package, |_| {
            Ok(Some(json!({ "provider": "ftai", "model": "deepseek/v4" })))
        })
        .await
        .unwrap();
    let round = run_round(&[prefs.step(None)], &prefs.ledger).await;
    assert_eq!(
        round.outcomes(),
        [json!(["default-model", { "status": "skipped", "reason": "default-model-set" }])]
    );
    assert_eq!(
        prefs.default_model(),
        Some(json!({ "provider": "ftai", "model": "deepseek/v4" }))
    );

    // 之后不再指定默认模型，旧版的也不补进来
    prefs
        .profile
        .edit(row, package, |_| Ok(Some(json!({}))))
        .await
        .unwrap();
    let round = run_round(&[prefs.step(None)], &prefs.ledger).await;
    assert_eq!(
        round.outcomes(),
        [json!(["default-model", { "status": "skipped", "reason": "default-model-set" }])]
    );
    assert_eq!(prefs.default_model(), Some(json!({})));
}

#[tokio::test]
async fn the_default_model_follows_its_provider() {
    // 提供方没导入（删了、按规则不导）时跳过；提供方失败时跟着失败，下次随提供方一起导
    let root = tempfile::tempdir().unwrap();
    let prefs = prefs(
        root.path(),
        json!({ "provider:selected-provider": "My GW", "provider:selected-model": "m1" }),
    );
    let round = run_round(&[prefs.step(None)], &prefs.ledger).await;
    assert_eq!(
        round.outcomes(),
        [json!(["default-model", { "status": "skipped", "reason": "provider-unavailable" }])]
    );

    prefs.provider("My GW", UnitStatus::Failed, None);
    let round = run_round(&[prefs.step(None)], &prefs.ledger).await;
    assert_eq!(
        round.failures,
        ["preference default-model: provider-not-imported"]
    );

    prefs.provider("My GW", UnitStatus::Done, Some("custom-33333333"));
    let round = run_round(&[prefs.step(None)], &prefs.ledger).await;
    assert_eq!(round.failures, Vec::<String>::new());
    assert_eq!(
        prefs.default_model(),
        Some(json!({ "provider": "custom-33333333", "model": "m1" }))
    );
}

#[tokio::test]
async fn without_a_selection_or_preferences_there_is_nothing_to_import() {
    let root = tempfile::tempdir().unwrap();
    let blank = prefs(
        &root.path().join("blank"),
        json!({ "provider:selected-provider": " ", "provider:selected-model": "m" }),
    );
    assert!(
        run_round(&[blank.step(None)], &blank.ledger)
            .await
            .results
            .is_empty()
    );
    let (ftai_home, _) = legacy_home(&root.path().join("none"), &[], None);
    let legacy = Arc::new(LegacyFiles::new(
        &ftai_home,
        Some(&root.path().join("none/preferences.json")),
    ));
    let step = preference_step(
        legacy,
        PreferenceTarget {
            profile: blank.profile.clone(),
            route_of: Arc::new(|_, _| Ok(None)),
            plugins: Arc::new(|| None),
        },
    );
    assert!(run_round(&[step], &blank.ledger).await.results.is_empty());
}

#[tokio::test]
async fn local_projects_become_workspaces_oldest_first() {
    // 新建的工作区排在最前，所以按 updatedAt 从旧到新建；目录不在的跳过、远程项目不迁移；同一目录重跑不重复建
    let root = tempfile::tempdir().unwrap();
    for name in ["new", "old", "unnamed"] {
        std::fs::create_dir_all(root.path().join(name)).unwrap();
    }
    let dir = |name: &str| root.path().join(name).to_string_lossy().into_owned();
    let (ftai_home, _) = legacy_home(
        root.path(),
        &[(
            "desktop/projects.json",
            json!([
                { "id": "p-new", "name": "新", "folderPath": dir("new"), "updatedAt": 300 },
                { "id": "p-old", "name": "旧", "folderPath": dir("old"), "updatedAt": 100 },
                { "id": "p-unnamed", "folderPath": dir("unnamed") },
                { "id": "p-gone", "name": "不在", "folderPath": dir("gone"), "updatedAt": 200 },
                { "id": "p-remote", "name": "远程", "folderPath": "/srv/x", "remote": { "host": "h" }, "updatedAt": 400 },
            ]),
        )],
        None,
    );
    let legacy = Arc::new(LegacyFiles::new(&ftai_home, None));
    let host = FakeHost::default();
    let ledger = Arc::new(Ledger::open(&root.path().join("host/storages")).unwrap());
    let round = run_round(
        &[project_step(legacy.clone(), host.workspaces.clone())],
        &ledger,
    )
    .await;
    assert_eq!(round.failures, Vec::<String>::new());
    assert_eq!(
        round.outcomes(),
        [
            json!(["p-unnamed", { "status": "done" }]),
            json!(["p-old", { "status": "done" }]),
            json!(["p-gone", { "status": "skipped", "reason": "project-directory-missing" }]),
            json!(["p-new", { "status": "done" }]),
            json!(["p-remote", { "status": "skipped", "reason": "remote-project" }]),
        ]
    );
    let labels: Vec<Option<&str>> = round
        .results
        .iter()
        .map(|(_, _, label, _)| label.as_deref())
        .collect();
    assert_eq!(
        labels,
        [
            Some(dir("unnamed").as_str()),
            Some("旧"),
            Some("不在"),
            Some("新"),
            Some("远程")
        ]
    );
    let created = host.workspaces.created.lock().clone();
    assert_eq!(
        created,
        [
            (dir("unnamed"), None, "ws-1".to_owned()),
            (dir("old"), Some("旧".to_owned()), "ws-2".to_owned()),
            (dir("new"), Some("新".to_owned()), "ws-3".to_owned()),
        ]
    );
    assert_eq!(
        ledger.new_id("project", "p-old").unwrap().as_deref(),
        Some("ws-2")
    );

    // 外接盘重新接上后下一轮导入；已建的不再建
    std::fs::create_dir_all(root.path().join("gone")).unwrap();
    let round = run_round(&[project_step(legacy, host.workspaces.clone())], &ledger).await;
    assert_eq!(round.done(), 4);
    assert_eq!(host.workspaces.created.lock().len(), 4);
}

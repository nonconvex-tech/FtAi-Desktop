//! 提供方、默认模型与会话的模型选择，由 0.12 `import-providers.test.ts` 的同名部分翻译：第三方提供方建成路由、key 存进凭据，
//! 默认模型与会话的选择换成路由 id；已有同名的沿用、选过默认模型的不覆盖；路由被拒时提供方与引用它的都记为失败、下次一起导。
//! providers 插件用内存实现（它按注册规则的校验由 providers 插件的单测覆盖）。

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use common::targets::{FakeHost, Round, run_round};
use ftai_plugin_importer::import_preferences::{
    DEFAULT_MODEL_ROW, PreferenceTarget, preference_step,
};
use ftai_plugin_importer::import_providers::provider_step_with_managed_presets;
use ftai_plugin_importer::import_sessions::{
    SessionStepOptions, SessionTarget, imported_session_id, session_step,
};
use ftai_plugin_importer::ledger::Ledger;
use ftai_plugin_importer::legacy_files::LegacyFiles;
use ftai_plugin_importer::providers::{PiAiApi, custom_route_id, route_of};
use ftai_plugin_importer::runner::ImportStep;
use ftai_plugin_importer::types::UnitStatus;
use ftai_plugin_providers::profile::Profile;
use ftai_profile::ProfilePatch;
use serde_json::{Value, json};

fn provider(fields: Value) -> Value {
    let mut provider = json!({
        "name": "My GW", "baseUrl": "https://gw.example/v1", "keyType": "chat_completions", "supportsWebsockets": false,
        "apiKey": "sk-test", "models": [{ "id": "m1", "name": "M1", "contextWindow": 128000, "maxTokens": 8192 }],
    });
    for (key, value) in fields.as_object().unwrap() {
        provider[key] = value.clone();
    }
    provider
}

/// 旧数据：models.json、偏好与引用提供方的会话。
fn legacy_home(root: &Path, prefs: Value) -> (PathBuf, PathBuf) {
    let ftai_home = root.join(".ftai");
    std::fs::create_dir_all(ftai_home.join("desktop/session-messages")).unwrap();
    let providers = json!({
        "providers": [
            provider(json!({})),
            provider(json!({ "name": "GW", "apiKey": "", "models": [{ "id": "chat" }, { "id": "resp", "wireApi": "responses" }] })),
            provider(json!({ "name": "Managed Alt", "presetId": "managed-preset" })),
            provider(json!({ "name": "Broken", "keyType": "anthropic" })),
            provider(json!({ "name": "My GW", "baseUrl": "https://other.example" })),
        ],
    });
    std::fs::write(ftai_home.join("models.json"), providers.to_string()).unwrap();
    let sessions: Vec<Value> = [("s-custom", "My GW", "m1"), ("s-split", "GW", "resp"), ("s-deleted", "Gone", "x"), ("s-builtin", "FTAI", "deepseek/v4")]
        .into_iter()
        .map(|(id, name, model)| {
            json!({ "id": id, "title": id, "createdAt": 100, "updatedAt": 200, "projectId": null, "selectedProviderName": name, "selectedModel": model, "reasoningEffort": "high" })
        })
        .collect();
    std::fs::write(
        ftai_home.join("desktop/sessions.json"),
        Value::Array(sessions.clone()).to_string(),
    )
    .unwrap();
    for session in &sessions {
        let id = session["id"].as_str().unwrap();
        let messages = json!([{ "id": format!("{id}-u"), "sessionId": id, "role": "user", "content": "问", "createdAt": 110, "status": "done" }]);
        std::fs::write(
            ftai_home.join(format!("desktop/session-messages/{id}.json")),
            messages.to_string(),
        )
        .unwrap();
    }
    let preferences = root.join("preferences.json");
    std::fs::write(&preferences, prefs.to_string()).unwrap();
    (ftai_home, preferences)
}

fn steps(
    host: &FakeHost,
    ftai_home: &Path,
    preferences: &Path,
    ledger: &Arc<Ledger>,
) -> Vec<ImportStep> {
    let legacy = Arc::new(LegacyFiles::new(ftai_home, Some(preferences)));
    let routes = ledger.clone();
    let route_of: ftai_plugin_importer::import_preferences::RouteOf =
        Arc::new(move |name, model| route_of(&routes, name, model));
    vec![
        provider_step_with_managed_presets(
            legacy.clone(),
            host.providers.clone(),
            vec!["managed-preset".into()],
        ),
        preference_step(
            legacy.clone(),
            PreferenceTarget {
                profile: ProfilePatch::new(&host.home()),
                route_of: route_of.clone(),
                plugins: Arc::new(|| None),
            },
        ),
        session_step(
            legacy,
            SessionTarget {
                store: host.sessions.clone(),
                workspaces: host.workspaces.clone(),
                attachments: host.attachments.clone(),
                changes: host.changes.clone(),
                default_directory: host.default_directory.clone(),
                catalog_changed: host.targets().catalog_changed,
            },
            SessionStepOptions {
                importer: 1,
                route_of,
            },
        ),
    ]
}

async fn run(host: &FakeHost, ftai_home: &Path, preferences: &Path) -> (Round, Arc<Ledger>) {
    let ledger = Arc::new(Ledger::open(&host.home().join("storages")).unwrap());
    (
        run_round(&steps(host, ftai_home, preferences, &ledger), &ledger).await,
        ledger,
    )
}

fn selection(host: &FakeHost, id: &str) -> Option<Value> {
    let loaded = host
        .sessions
        .read(&imported_session_id(id))
        .unwrap()
        .unwrap();
    loaded
        .events
        .into_iter()
        .find(|event| event.kind == "model/selection")
        .map(|event| event.data)
}

fn default_model(host: &FakeHost) -> Option<Value> {
    ProfilePatch::new(&host.home())
        .config(DEFAULT_MODEL_ROW.0)
        .unwrap()
}

#[tokio::test]
async fn third_party_providers_become_routes_and_selections_follow_them() {
    // key 存进凭据；默认模型与会话的选择换成路由 id，第三方的不带强度；重跑不再写
    let root = tempfile::tempdir().unwrap();
    let (ftai_home, preferences) = legacy_home(
        root.path(),
        json!({ "provider:selected-provider": "GW", "provider:selected-model": "resp", "session:reasoning-effort": "high" }),
    );
    let host = FakeHost::default();
    let (round, ledger) = run(&host, &ftai_home, &preferences).await;
    assert_eq!(round.failures, Vec::<String>::new());
    // 托管模型预设条目不算；同名的第二个 My GW 只认第一个
    let counts: Vec<(&str, u64, u64, u64, u64)> = round.status.steps[..2]
        .iter()
        .map(|step| {
            (
                step.kind.as_str(),
                step.total,
                step.done,
                step.imported,
                step.skipped,
            )
        })
        .collect();
    assert_eq!(
        counts,
        [("provider", 3, 2, 2, 1), ("preference", 1, 1, 1, 0)]
    );
    let broken = ledger.unit("provider", "Broken").unwrap().unwrap();
    assert_eq!(
        (broken.status, broken.reason.as_deref()),
        (UnitStatus::Skipped, Some("provider-protocol-unsupported"))
    );

    let custom = custom_route_id("My GW", PiAiApi::Completions);
    let chat = custom_route_id("GW", PiAiApi::Completions);
    let responses = custom_route_id("GW", PiAiApi::Responses);
    let routes: Vec<(String, Option<String>, Option<String>)> = host
        .providers
        .routes
        .lock()
        .unwrap()
        .iter()
        .map(|(id, profile): (&String, &Profile)| {
            (
                id.clone(),
                profile.display_name.clone(),
                profile.base_url.clone(),
            )
        })
        .collect();
    let gw = Some("https://gw.example/v1".to_owned());
    assert_eq!(
        routes,
        [
            (custom.clone(), Some("My GW".into()), gw.clone()),
            (chat, Some("GW".into()), gw.clone()),
            (responses.clone(), Some("GW (Responses)".into()), gw),
        ]
    );
    // 旧版没填 key 的不存，路由照样引用凭据名，用户在设置页补上
    let key_ref = host.providers.routes.lock().unwrap()[&custom]
        .api_key_env
        .clone()
        .unwrap();
    assert_eq!(
        host.providers
            .keys
            .lock()
            .unwrap()
            .clone()
            .into_iter()
            .collect::<Vec<_>>(),
        [(key_ref, "sk-test".to_owned())]
    );

    assert_eq!(
        default_model(&host),
        Some(json!({ "provider": responses, "model": "resp" }))
    );
    assert_eq!(
        selection(&host, "s-custom"),
        Some(json!({ "provider": custom, "model": "m1" }))
    );
    assert_eq!(
        selection(&host, "s-split"),
        Some(json!({ "provider": responses, "model": "resp" }))
    );
    assert_eq!(selection(&host, "s-deleted"), None);
    assert_eq!(
        selection(&host, "s-builtin"),
        Some(json!({ "provider": "ftai", "model": "deepseek/v4", "reasoningEffort": "high" }))
    );

    let before = (
        host.providers.routes.lock().unwrap().len(),
        std::fs::read_to_string(ProfilePatch::new(&host.home()).path()).unwrap(),
    );
    let (again, _) = run(&host, &ftai_home, &preferences).await;
    assert_eq!(again.failures, Vec::<String>::new());
    let after = (
        host.providers.routes.lock().unwrap().len(),
        std::fs::read_to_string(ProfilePatch::new(&host.home()).path()).unwrap(),
    );
    assert_eq!(after, before);
}

#[tokio::test]
async fn an_existing_provider_with_the_same_name_and_a_chosen_default_model_are_kept() {
    let root = tempfile::tempdir().unwrap();
    let (ftai_home, preferences) = legacy_home(
        root.path(),
        json!({ "provider:selected-provider": "My GW", "provider:selected-model": "m1" }),
    );
    let host = FakeHost::default();
    let mine: Profile = serde_json::from_value(json!({
        "displayName": "My GW", "api": "openai-completions", "baseURL": "https://mine", "apiKeyEnv": "CUSTOM_MINE0000_API_KEY", "models": [],
    }))
    .unwrap();
    host.providers
        .routes
        .lock()
        .unwrap()
        .insert("custom-mine0000".into(), mine);
    let (row, package) = DEFAULT_MODEL_ROW;
    ProfilePatch::new(&host.home())
        .edit(row, package, |_| {
            Ok(Some(json!({ "provider": "ftai", "model": "deepseek/v4" })))
        })
        .await
        .unwrap();
    let (round, ledger) = run(&host, &ftai_home, &preferences).await;
    assert_eq!(round.failures, Vec::<String>::new());
    assert!(
        !host
            .providers
            .routes
            .lock()
            .unwrap()
            .contains_key(&custom_route_id("My GW", PiAiApi::Completions))
    );
    assert!(
        !host
            .providers
            .keys
            .lock()
            .unwrap()
            .contains_key("CUSTOM_MINE0000_API_KEY")
    );
    assert_eq!(
        selection(&host, "s-custom"),
        Some(json!({ "provider": "custom-mine0000", "model": "m1" }))
    );
    let unit = ledger.unit("preference", "default-model").unwrap().unwrap();
    assert_eq!(
        (unit.status, unit.reason.as_deref()),
        (UnitStatus::Skipped, Some("default-model-set"))
    );
    assert_eq!(
        default_model(&host),
        Some(json!({ "provider": "ftai", "model": "deepseek/v4" }))
    );
}

#[tokio::test]
async fn a_rejected_route_fails_the_provider_and_what_refers_to_it_until_the_next_round() {
    // 被拒时什么都不存；提供方与引用它的会话、默认模型都记为失败，下次一起导
    let root = tempfile::tempdir().unwrap();
    let (ftai_home, preferences) = legacy_home(
        root.path(),
        json!({ "provider:selected-provider": "My GW", "provider:selected-model": "m1" }),
    );
    let host = FakeHost::default();
    *host.providers.reject.lock().unwrap() =
        Some("model \"m1\" contextWindow must be a positive integer".into());
    let (first, _) = run(&host, &ftai_home, &preferences).await;
    assert_eq!(
        first.failures,
        [
            "provider My GW: provider-rejected",
            "preference default-model: provider-not-imported",
            "session s-custom: provider-not-imported",
        ]
    );
    assert!(host.providers.keys.lock().unwrap().is_empty());

    let (second, _) = run(&host, &ftai_home, &preferences).await;
    assert_eq!(second.failures, Vec::<String>::new());
    let custom = custom_route_id("My GW", PiAiApi::Completions);
    assert_eq!(
        selection(&host, "s-custom"),
        Some(json!({ "provider": custom, "model": "m1" }))
    );
    assert_eq!(
        default_model(&host),
        Some(json!({ "provider": custom, "model": "m1" }))
    );
}

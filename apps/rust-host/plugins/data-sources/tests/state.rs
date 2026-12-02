//! 启用状态的设置文件（第一次从旧偏好导入、坏条目丢弃、读改写串行）、凭据的合并保存与记录键（由
//! 0.12 的 `state.test.ts` 翻译；凭据用真的文件提供方）。

use std::collections::BTreeMap;
use std::sync::Arc;

use ftai_framework::App;
use ftai_plugin_credentials_keyring::CredentialProvider;
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_data_sources::credentials::{
    DataSourceCredentials, credential_key_of, credential_requirement,
};
use ftai_plugin_data_sources::protocol::DataSourceAuth;
use ftai_plugin_data_sources::settings::{
    LEGACY_ENABLEMENT_KEY, LEGACY_PROVISIONED_KEY, SettingsStore,
};
use serde_json::{Value, json};

struct State {
    _dir: tempfile::TempDir,
    path: std::path::PathBuf,
    legacy: std::path::PathBuf,
}

fn state(preferences: Option<&str>) -> State {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("host").join("data-sources.json");
    let legacy = dir.path().join("preferences.json");
    if let Some(text) = preferences {
        std::fs::write(&legacy, text).unwrap();
    }
    State {
        _dir: dir,
        path,
        legacy,
    }
}

fn file(path: &std::path::Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[tokio::test]
async fn a_missing_file_imports_legacy_preferences_once_and_then_only_the_file_counts() {
    let s = state(Some(
        &json!({
            LEGACY_ENABLEMENT_KEY: {
                "ftshare": { "enabled": false, "disabledCategoryIds": ["stock", "stock", 3] },
                "broken": { "enabled": "yes" },
                "finpowers": { "enabled": true, "disabledCategoryIds": [] },
            }
        })
        .to_string(),
    ));
    let store = SettingsStore::new(s.path.clone(), Some(s.legacy.clone()));
    let expected = json!({
        "ftshare": { "enabled": false, "disabledCategoryIds": ["stock"] },
        "finpowers": { "enabled": true, "disabledCategoryIds": [] },
    });
    assert_eq!(Value::Object(store.all().await), expected);
    assert_eq!(file(&s.path)["enablement"], expected);
    std::fs::write(
        &s.legacy,
        json!({ LEGACY_ENABLEMENT_KEY: { "other": { "enabled": false, "disabledCategoryIds": [] } } }).to_string(),
    )
    .unwrap();
    let again = SettingsStore::new(s.path.clone(), Some(s.legacy.clone()));
    assert!(!again.all().await.contains_key("other"));
}

#[tokio::test]
async fn without_legacy_preferences_everything_is_enabled_and_concurrent_writes_all_land() {
    let s = state(None);
    let store = Arc::new(SettingsStore::new(s.path.clone(), Some(s.legacy.clone())));
    assert!(store.all().await.is_empty());
    let (a, b, c) = (store.clone(), store.clone(), store.clone());
    let _ = tokio::join!(
        a.set_source_enabled("a", false),
        b.set_category_enabled("b", "x", false),
        c.set_category_enabled("b", "y", false),
    );
    store.set_category_enabled("b", "x", true).await.unwrap();
    let expected = json!({
        "a": { "enabled": false, "disabledCategoryIds": [] },
        "b": { "enabled": true, "disabledCategoryIds": ["y"] },
    });
    assert_eq!(Value::Object(store.all().await), expected);
    assert_eq!(file(&s.path)["enablement"], expected);
}

/// 预装过的源：旧版写的文件里还没有这一项时，只从旧偏好导入这一项（启用状态以文件为准），之后只认文件。
#[tokio::test]
async fn preinstalled_sources_are_imported_once_into_a_file_written_by_an_older_version() {
    let s = state(Some(
        &json!({
            LEGACY_ENABLEMENT_KEY: { "ftshare": { "enabled": true, "disabledCategoryIds": [] } },
            LEGACY_PROVISIONED_KEY: ["ftshare", "ftshare", "../bad", 3],
        })
        .to_string(),
    ));
    std::fs::create_dir_all(s.path.parent().unwrap()).unwrap();
    let older = json!({ "ftshare": { "enabled": false, "disabledCategoryIds": [] } });
    std::fs::write(&s.path, json!({ "enablement": older }).to_string()).unwrap();

    let store = SettingsStore::new(s.path.clone(), Some(s.legacy.clone()));
    assert_eq!(store.preinstalled().await, ["ftshare"]);
    assert_eq!(Value::Object(store.all().await), older);
    assert_eq!(file(&s.path)["preinstalled"], json!(["ftshare"]));

    std::fs::write(
        &s.legacy,
        json!({ LEGACY_PROVISIONED_KEY: ["other"] }).to_string(),
    )
    .unwrap();
    let again = SettingsStore::new(s.path.clone(), Some(s.legacy.clone()));
    assert_eq!(again.preinstalled().await, ["ftshare"]);
}

/// 记预装过的源与改启用状态在同一个文件里，并发时两边都不丢。
#[tokio::test]
async fn recording_preinstalled_sources_keeps_the_enablement_and_skips_duplicates() {
    let s = state(None);
    let store = Arc::new(SettingsStore::new(s.path.clone(), Some(s.legacy.clone())));
    assert!(store.preinstalled().await.is_empty());
    let (a, b) = (store.clone(), store.clone());
    let marked = ["ftshare".to_owned(), "demo".to_owned()];
    let _ = tokio::join!(
        a.set_source_enabled("ftshare", false),
        b.mark_preinstalled(&marked),
    );
    store
        .mark_preinstalled(&["demo".to_owned(), "more".to_owned()])
        .await
        .unwrap();
    assert_eq!(store.preinstalled().await, ["ftshare", "demo", "more"]);
    assert_eq!(
        file(&s.path)["enablement"]["ftshare"],
        json!({ "enabled": false, "disabledCategoryIds": [] })
    );
}

#[tokio::test]
async fn broken_legacy_preferences_mean_everything_is_enabled() {
    let s = state(Some("{not json"));
    let store = SettingsStore::new(s.path.clone(), Some(s.legacy.clone()));
    assert!(store.all().await.is_empty());
}

fn credentials() -> (tempfile::TempDir, App, DataSourceCredentials) {
    let dir = tempfile::tempdir().unwrap();
    let app = App::new();
    let provider: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: dir.path().into(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    (dir, app, DataSourceCredentials { provider })
}

fn values(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect()
}

#[test]
fn record_keys_are_the_hex_encoded_source_id() {
    assert_eq!(
        credential_key_of("ftshare").unwrap().as_str(),
        "ftai-data-source/x66747368617265"
    );
    let key = credential_key_of("Fin_powers-2").unwrap();
    let id = key.as_str().strip_prefix("ftai-data-source/x").unwrap();
    assert!(
        id.bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    );
}

#[tokio::test]
async fn saves_merge_fields_delete_empty_ones_and_clear_when_nothing_is_left() {
    let (_dir, _app, credentials) = credentials();
    credentials
        .save("demo", values(&[("X-B", "b"), ("X-A", "a")]))
        .await
        .unwrap();
    credentials
        .save("demo", values(&[("X-B", ""), ("X-C", "c")]))
        .await
        .unwrap();
    assert_eq!(
        credentials.load("demo").await.unwrap(),
        values(&[("X-A", "a"), ("X-C", "c")])
    );
    assert_eq!(
        credentials.configured_fields("demo").await.unwrap(),
        ["X-A", "X-C"]
    );
    credentials
        .save("demo", values(&[("X-A", ""), ("X-C", "")]))
        .await
        .unwrap();
    assert!(
        credentials
            .provider
            .list_records()
            .await
            .unwrap()
            .is_empty()
    );
    credentials
        .save("demo", values(&[("token", "t")]))
        .await
        .unwrap();
    credentials.clear("demo").await.unwrap();
    assert!(
        credentials
            .configured_fields("demo")
            .await
            .unwrap()
            .is_empty()
    );
}

#[test]
fn auth_shapes_name_the_fields_the_user_fills_in() {
    assert_eq!(
        credential_requirement(&DataSourceAuth::BearerToken { optional: true }),
        Some((vec!["token".to_owned()], true))
    );
    assert_eq!(
        credential_requirement(&DataSourceAuth::Headers {
            names: vec!["X-Api-Key".into()],
            optional: false
        }),
        Some((vec!["X-Api-Key".to_owned()], false))
    );
    assert_eq!(
        credential_requirement(&DataSourceAuth::EnterpriseSso),
        Some((Vec::new(), false))
    );
    assert_eq!(
        credential_requirement(&DataSourceAuth::Unsupported(Value::Null)),
        None
    );
}

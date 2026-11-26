//! 「总是允许的网站」名单（由 0.12 的 `site-permissions.test.ts` 翻译）：存在宿主的设置文件里，第一次读时从旧版主进程偏好导入
//! 一次；坏条目忽略；并发写不丢。

use std::sync::Arc;

use ftai_plugin_browser::permissions::Kind;
use ftai_plugin_browser::sites::{LEGACY_PREFERENCE_KEY, SitePermissionStore};
use serde_json::{Value, json};

/// 设置页读到的列表（线上的 JSON）。
async fn listed(store: &SitePermissionStore) -> Value {
    serde_json::to_value(store.list().await.unwrap()).unwrap()
}

fn store(
    preferences: Option<&str>,
) -> (
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
    SitePermissionStore,
) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir
        .path()
        .join("host")
        .join("browser-site-permissions.json");
    let legacy = dir.path().join("preferences.json");
    if let Some(text) = preferences {
        std::fs::write(&legacy, text).unwrap();
    }
    let store = SitePermissionStore::new(path.clone(), Some(legacy.clone()));
    (dir, path, legacy, store)
}

#[tokio::test]
async fn a_missing_file_imports_legacy_preferences_once_and_then_only_the_file_counts() {
    let (_dir, path, legacy, store) = store(Some(
        &json!({
            LEGACY_PREFERENCE_KEY: { "access": ["https://A.example:443", "https://a.example", "https://a.example/path", 42], "upload": ["https://b.example"] },
            "other": true,
        })
        .to_string(),
    ));
    assert_eq!(
        listed(&store).await,
        json!([
            { "origin": "https://a.example", "access": true, "upload": false },
            { "origin": "https://b.example", "access": false, "upload": true },
        ])
    );
    assert_eq!(
        serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap(),
        json!({ "access": ["https://a.example"], "upload": ["https://b.example"] })
    );
    // 旧偏好之后再变也不会再导入
    std::fs::write(
        &legacy,
        json!({ LEGACY_PREFERENCE_KEY: { "access": ["https://c.example"], "upload": [] } })
            .to_string(),
    )
    .unwrap();
    assert!(
        !store
            .allows(Kind::Access, "https://c.example")
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn missing_or_broken_legacy_preferences_start_empty() {
    let (_dir, _, _, empty) = store(None);
    assert!(empty.list().await.unwrap().is_empty());
    let (_dir, _, _, broken) = store(Some("{not json"));
    assert!(broken.list().await.unwrap().is_empty());
}

#[tokio::test]
async fn revoking_a_site_removes_access_and_upload_and_nothing_else() {
    let (_dir, _, _, store) = store(None);
    store
        .grant(Kind::Access, "https://a.example")
        .await
        .unwrap();
    store
        .grant(Kind::Upload, "https://a.example")
        .await
        .unwrap();
    store
        .grant(Kind::Access, "https://b.example")
        .await
        .unwrap();
    store.remove("https://a.example").await.unwrap();
    assert_eq!(
        listed(&store).await,
        json!([{ "origin": "https://b.example", "access": true, "upload": false }])
    );
}

#[tokio::test]
async fn concurrent_grants_all_land() {
    let (_dir, _, _, store) = store(None);
    let store = Arc::new(store);
    let (a, b, c) = (store.clone(), store.clone(), store.clone());
    let _ = tokio::join!(
        a.grant(Kind::Access, "https://a.example"),
        b.grant(Kind::Access, "https://b.example"),
        c.grant(Kind::Upload, "https://c.example"),
    );
    assert_eq!(
        store
            .list()
            .await
            .unwrap()
            .iter()
            .map(|entry| entry.origin.clone())
            .collect::<Vec<_>>(),
        [
            "https://a.example",
            "https://b.example",
            "https://c.example"
        ]
    );
}

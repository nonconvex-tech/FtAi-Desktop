//! 「总是允许的应用」名单：存在宿主的设置文件里，每次判定重读；
//! 坏条目按空名单处理；并发写不丢。

use std::path::PathBuf;

use ftai_plugin_computer_use::grants::AppPermissionStore;
use serde_json::{Value, json};

fn store() -> (tempfile::TempDir, PathBuf, AppPermissionStore) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("host").join("computer-use-apps.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let store = AppPermissionStore::new(path.clone());
    (dir, path, store)
}

fn file(path: &PathBuf) -> Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[tokio::test]
async fn 没有文件时名单为空() {
    let (_dir, _path, store) = store();
    assert!(store.list().await.unwrap().is_empty());
    assert!(!store.allows("com.apple.TextEdit").await.unwrap());
}

#[tokio::test]
async fn 授权之后读到列表并放行() {
    let (_dir, path, store) = store();
    store.grant("com.apple.TextEdit", "文本编辑").await.unwrap();
    assert!(store.allows("com.apple.TextEdit").await.unwrap());
    assert_eq!(
        file(&path),
        json!({
            "apps": [{ "bundle_id": "com.apple.TextEdit", "name": "文本编辑" }]
        })
    );
    let listed = store.list().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].bundle_id, "com.apple.TextEdit");
    assert_eq!(listed[0].name, "文本编辑");
}

#[tokio::test]
async fn 同一包名再授权更新名字且不重复() {
    let (_dir, _path, store) = store();
    store.grant("com.apple.TextEdit", "文本编辑").await.unwrap();
    store.grant("com.apple.TextEdit", "TextEdit").await.unwrap();
    let listed = store.list().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].name, "TextEdit");
}

#[tokio::test]
async fn 移除之后不再放行() {
    let (_dir, path, store) = store();
    store.grant("com.apple.TextEdit", "文本编辑").await.unwrap();
    store.grant("com.example.Notes", "笔记").await.unwrap();
    store.remove("com.apple.TextEdit").await.unwrap();
    assert!(!store.allows("com.apple.TextEdit").await.unwrap());
    assert!(store.allows("com.example.Notes").await.unwrap());
    assert_eq!(
        file(&path),
        json!({ "apps": [{ "bundle_id": "com.example.Notes", "name": "笔记" }] })
    );
    // 移除不在名单里的不报错，也不改文件。
    store.remove("com.example.Nothing").await.unwrap();
}

#[tokio::test]
async fn 坏文件按空名单处理() {
    let (_dir, path, store) = store();
    std::fs::write(&path, "{not json").unwrap();
    assert!(store.list().await.unwrap().is_empty());
    assert!(!store.allows("com.apple.TextEdit").await.unwrap());
}

#[tokio::test]
async fn 并发授权都不丢() {
    let (_dir, _path, store) = store();
    let store = std::sync::Arc::new(store);
    let (a, b, c) = (store.clone(), store.clone(), store.clone());
    let _ = tokio::join!(
        a.grant("com.apple.TextEdit", "文本编辑"),
        b.grant("com.example.Notes", "笔记"),
        c.grant("com.apple.Safari", "Safari"),
    );
    let mut ids: Vec<String> = store
        .list()
        .await
        .unwrap()
        .into_iter()
        .map(|entry| entry.bundle_id)
        .collect();
    ids.sort();
    assert_eq!(
        ids,
        [
            "com.apple.Safari",
            "com.apple.TextEdit",
            "com.example.Notes"
        ]
    );
}

#[cfg(unix)]
#[tokio::test]
async fn 文件只有本人可读写() {
    use std::os::unix::fs::PermissionsExt;

    let (_dir, path, store) = store();
    store.grant("com.apple.TextEdit", "文本编辑").await.unwrap();
    let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "名单是用户自己的设置，别人不该读");
}

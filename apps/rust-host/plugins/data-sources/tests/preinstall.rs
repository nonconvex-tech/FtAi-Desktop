//! 预装与自动更新这一次检查要做的事（preinstall.rs）：只看标了预装的源；没装、没预装过的装上，装着的记为预装过，
//! 预装过又被卸载的不装回；可更新的更新，新版本要用没授权的服务地址时停下。

use std::path::Path;

use ftai_plugin_data_sources::market::{parse, with_local_state};
use ftai_plugin_data_sources::packages::PackageStore;
use ftai_plugin_data_sources::preinstall::{Plan, plan};
use serde_json::{Value, json};

fn write_package(root: &Path, id: &str, extra: Value) {
    let dir = root.join(id);
    std::fs::create_dir_all(dir.join("docs")).unwrap();
    let mut manifest = json!({ "protocolVersion": 1, "id": id, "version": "1.0.0", "locales": { "zh-CN": { "name": id, "description": "说明" } } });
    for (key, value) in extra.as_object().unwrap() {
        manifest[key] = value.clone();
    }
    std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
    let catalog = json!({
        "formatVersion": 1,
        "roots": [{ "kind": "item", "id": "kline", "title": "K线", "itemKind": "interface", "docPath": "docs/kline.md" }],
    });
    std::fs::write(dir.join("catalog.json"), catalog.to_string()).unwrap();
    std::fs::write(dir.join("docs/kline.md"), "# K").unwrap();
}

/// 一个 enterpriseSso 源的 manifest 附加项：服务地址取 http provider 的 `baseUrl`。
fn sso(base_url: &str) -> Value {
    json!({ "auth": { "type": "enterpriseSso" }, "query": { "provider": { "type": "http", "baseUrl": base_url } } })
}

fn version(version: &str, extra: Value) -> Value {
    let mut entry = json!({
        "version": version,
        "integrity": "sha512-placeholder",
        "protocolVersion": 1,
        "visibility": "public",
        "locales": { "zh-CN": { "name": "演示", "description": "说明" } },
    });
    for (key, value) in extra.as_object().unwrap() {
        entry[key] = value.clone();
    }
    entry
}

fn source(id: &str, preinstalled: bool, versions: Vec<Value>) -> Value {
    let mut entry =
        json!({ "id": id, "package": format!("@ftai-data-sources/{id}"), "versions": versions });
    if preinstalled {
        entry["preinstalled"] = json!(true);
    }
    entry
}

#[tokio::test]
async fn a_check_installs_updates_records_and_holds_only_preinstalled_sources() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("data-sources");
    for id in ["kept", "seen", "manual"] {
        write_package(&root, id, json!({}));
    }
    write_package(&root, "moved", sso("https://a.example/api"));
    write_package(&root, "allowed", sso("https://a.example/api"));
    write_package(&root, "same", sso("https://a.example/api"));
    let installed = PackageStore::new(root).list().await;

    let market = parse(json!({ "sources": [
        // 装着、有更新、没预装过：记下并更新
        source("kept", true, vec![version("1.0.0", json!({})), version("1.1.0", json!({}))]),
        // 装着、没有更新：只记下
        source("seen", true, vec![version("1.0.0", json!({}))]),
        // 没标预装：有更新也不动
        source("manual", false, vec![version("1.1.0", json!({}))]),
        // 没装、没预装过：装上
        source("fresh", true, vec![version("1.0.0", json!({}))]),
        // 没装、预装过（用户卸载了）：不装回
        source("gone", true, vec![version("1.0.0", json!({}))]),
        // 没装、没有能装的版本：不动
        source("future", true, vec![version("1.0.0", json!({ "protocolVersion": 99 }))]),
        // 新版本换了服务地址且没授权：停下
        source("moved", true, vec![version("1.1.0", json!({ "ssoOrigin": "https://b.example" }))]),
        // 换了服务地址但已授权：更新
        source("allowed", true, vec![version("1.1.0", json!({ "ssoOrigin": "https://ok.example" }))]),
        // 服务地址没变（装着的也没授权）：更新
        source("same", true, vec![version("1.1.0", json!({ "ssoOrigin": "https://a.example" }))]),
    ] }))
    .unwrap();
    let market = with_local_state(market, &installed, Some("0.14.13"), false);
    let preinstalled = ["gone", "moved", "allowed", "same"].map(str::to_owned);
    let authorized = |origin: &str| origin == "https://ok.example";

    let owned = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
    assert_eq!(
        plan(&market, &installed, &preinstalled, &authorized),
        Plan {
            install: owned(&["fresh"]),
            update: owned(&["kept", "allowed", "same"]),
            mark: owned(&["kept", "seen"]),
            held: owned(&["moved"]),
        }
    );
}

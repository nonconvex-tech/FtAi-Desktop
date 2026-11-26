//! 已安装的包（由 0.12 的 `packages.test.ts` 翻译，那份照搬旧版 Rust 的 store.rs、package_tests.rs 与
//! data_sources_processor_tests.rs）：安全的源 id、包内路径、协议版本、安装校验、摘要的规范化、勾选裁剪与启用状态的交集、从 npm
//! 下载源安装的往返与失败不碰旧安装。

mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use common::{Reply, Server, integrity, npm_tarball};
use ftai_plugin_data_sources::packages::{
    DataSourceEnablement, DataSourceInstallRequest, Effective, PackageErrorKind, PackageStore,
    SelectionPolicy, effective_categories, is_install_temp_dir, is_npm_package_name,
    package_relative_segments, read_installed, read_manifest, sso_origin, validate_package,
};
use ftai_plugin_data_sources::protocol::{
    DataSourceAuth, DataSourceSelection, DataSourceVisibility, count_items, is_safe_source_id,
    parse_manifest,
};
use serde_json::{Value, json};

fn manifest(id: &str, extra: &Value) -> Value {
    let mut manifest = json!({
        "protocolVersion": 1, "id": id, "version": "1.0.0",
        "locales": { "zh-CN": { "name": "测试源", "description": "测试用数据源" } },
    });
    for (key, value) in extra.as_object().unwrap() {
        manifest[key] = value.clone();
    }
    manifest
}

fn catalog() -> Value {
    json!({
        "formatVersion": 1,
        "roots": [
            {
                "kind": "category", "id": "stock", "title": "股票数据", "description": "行情", "children": [
                    { "kind": "item", "id": "stock/kline", "title": "K线", "itemKind": "interface", "docPath": "docs/kline.md", "requestSchemaPath": "./docs/kline.request.json" },
                    { "kind": "category", "id": "stock/more", "title": "更多", "children": [{ "kind": "item", "id": "stock/tick", "title": "分笔", "itemKind": "interface", "docPath": "docs/kline.md" }] },
                ],
            },
            { "kind": "category", "id": "macro", "title": "宏观", "children": [{ "kind": "item", "id": "macro/gdp", "title": "GDP", "itemKind": "interface", "docPath": "docs/kline.md" }] },
            { "kind": "item", "id": "notice", "title": "公告", "itemKind": "interface", "docPath": "docs/kline.md" },
        ],
    })
}

fn write_package(root: &Path, id: &str, extra: Value, catalog_text: Option<String>) -> PathBuf {
    let dir = root.join(id);
    std::fs::create_dir_all(dir.join("docs")).unwrap();
    std::fs::write(dir.join("manifest.json"), manifest(id, &extra).to_string()).unwrap();
    std::fs::write(
        dir.join("catalog.json"),
        catalog_text.unwrap_or_else(|| catalog().to_string()),
    )
    .unwrap();
    std::fs::write(dir.join("docs/kline.md"), "# K线").unwrap();
    std::fs::write(dir.join("docs/kline.request.json"), "{}").unwrap();
    dir
}

fn allow() -> SelectionPolicy {
    SelectionPolicy {
        enablement: HashMap::new(),
        allow_internal: true,
    }
}

fn select(id: &str, categories: Option<&[&str]>) -> DataSourceSelection {
    DataSourceSelection {
        source_id: id.into(),
        category_ids: categories.map(|ids| ids.iter().map(|id| (*id).to_owned()).collect()),
    }
}

// ── 协议与包内路径 ───────────────────────────────────────────────────────────

#[test]
fn source_ids_are_single_safe_segments() {
    for valid in ["ftshare", "Fin_powers-2", "9a"] {
        assert!(is_safe_source_id(valid), "{valid}");
    }
    for invalid in ["", "-lead", "_lead", "a/b", "..", "a.b", "a b", "中文"] {
        assert!(!is_safe_source_id(invalid), "{invalid}");
    }
}

#[test]
fn package_paths_reject_absolute_parent_and_drive_paths_and_ignore_dots() {
    assert_eq!(
        package_relative_segments("./docs/a.md"),
        Some(vec!["docs".into(), "a.md".into()])
    );
    assert_eq!(
        package_relative_segments("docs\\a.md"),
        Some(vec!["docs".into(), "a.md".into()])
    );
    for escape in [
        "../outside.md",
        "/etc/passwd",
        "C:\\x",
        "C:x",
        "docs/../../x",
    ] {
        assert_eq!(package_relative_segments(escape), None, "{escape}");
    }
}

#[test]
fn manifests_tolerate_unknown_fields_and_auth_shapes() {
    let parsed = parse_manifest(&manifest(
        "ftshare",
        &json!({ "auth": { "type": "oauth", "flow": "device" }, "search": { "future": true } }),
    ))
    .unwrap();
    assert_eq!(
        parsed.auth,
        DataSourceAuth::Unsupported(json!({ "type": "oauth", "flow": "device" }))
    );
    assert!(parsed.query.is_none());
    assert_eq!(parsed.visibility, DataSourceVisibility::Public);
    let with = |extra: Value| parse_manifest(&manifest("a", &extra)).unwrap();
    assert_eq!(
        with(json!({ "visibility": "internal" })).visibility,
        DataSourceVisibility::Internal
    );
    assert_eq!(
        with(json!({ "visibility": "beta" })).visibility,
        DataSourceVisibility::Unknown
    );
    assert_eq!(
        with(json!({ "auth": { "type": "bearerToken" } })).auth,
        DataSourceAuth::BearerToken { optional: false }
    );
    assert_eq!(
        with(json!({ "auth": { "type": "headers", "names": ["X-Api-Key"], "optional": true } }))
            .auth,
        DataSourceAuth::Headers {
            names: vec!["X-Api-Key".into()],
            optional: true
        }
    );
    assert!(matches!(
        with(json!({ "query": { "provider": { "type": "quic" } } })).query,
        Some(ftai_plugin_data_sources::protocol::DataSourceQueryProvider::Unsupported(_))
    ));
    assert!(matches!(
        with(json!({ "query": { "provider": { "type": "http", "baseUrl": "https://e.com" } } }))
            .query,
        Some(ftai_plugin_data_sources::protocol::DataSourceQueryProvider::Http(_))
    ));
}

// ── 读取与安装校验 ─────────────────────────────────────────────────────────────

#[test]
fn installed_manifest_ids_must_match_the_directory() {
    let root = tempfile::tempdir().unwrap();
    let dir = write_package(root.path(), "demo", json!({}), None);
    let (read, catalog) = read_installed(&dir, "demo").unwrap();
    assert_eq!(read.id, "demo");
    assert_eq!(count_items(&catalog.unwrap().roots), 4);
    assert_eq!(
        read_installed(&dir, "other").unwrap_err().kind,
        PackageErrorKind::ManifestInvalid
    );
}

#[test]
fn newer_protocols_read_only_the_manifest_and_fail_validation() {
    let root = tempfile::tempdir().unwrap();
    let dir = write_package(
        root.path(),
        "demo",
        json!({ "protocolVersion": 2 }),
        Some("not json".into()),
    );
    let (read, catalog) = read_installed(&dir, "demo").unwrap();
    assert_eq!(read.protocol_version, 2);
    assert!(catalog.is_none());
    assert_eq!(
        validate_package(&dir, "demo", "1.0.0").unwrap_err().kind,
        PackageErrorKind::UnsupportedProtocol(2)
    );
}

#[test]
fn packages_must_match_the_market_entry() {
    let root = tempfile::tempdir().unwrap();
    let dir = write_package(root.path(), "demo", json!({}), None);
    assert!(validate_package(&dir, "demo", "1.0.0").is_ok());
    assert!(
        validate_package(&dir, "other", "1.0.0")
            .unwrap_err()
            .message
            .contains("market entry `other`")
    );
    assert!(
        validate_package(&dir, "demo", "2.0.0")
            .unwrap_err()
            .message
            .contains("version `1.0.0`")
    );
}

#[test]
fn referenced_files_must_be_regular_files_inside_the_package() {
    for (doc_path, expected) in [
        ("docs/missing.md", "is missing from the package"),
        ("../outside.md", "escapes the package"),
        ("docs", "is not a regular file"),
    ] {
        let root = tempfile::tempdir().unwrap();
        let text = catalog().to_string().replace("docs/kline.md", doc_path);
        let dir = write_package(root.path(), "demo", json!({}), Some(text));
        let error = validate_package(&dir, "demo", "1.0.0").unwrap_err();
        assert!(
            error.message.contains(expected),
            "{doc_path}: {}",
            error.message
        );
    }
    #[cfg(unix)]
    {
        let root = tempfile::tempdir().unwrap();
        let text = catalog()
            .to_string()
            .replace("docs/kline.md", "docs/link.md");
        let dir = write_package(root.path(), "demo", json!({}), Some(text));
        std::os::unix::fs::symlink(dir.join("docs/kline.md"), dir.join("docs/link.md")).unwrap();
        assert!(
            validate_package(&dir, "demo", "1.0.0")
                .unwrap_err()
                .message
                .contains("is not a regular file")
        );
    }
}

#[test]
fn malformed_catalogs_are_catalog_errors() {
    let root = tempfile::tempdir().unwrap();
    let dir = write_package(
        root.path(),
        "demo",
        json!({}),
        Some(r#"{"formatVersion":1}"#.into()),
    );
    assert_eq!(
        read_installed(&dir, "demo").unwrap_err().kind,
        PackageErrorKind::CatalogInvalid
    );
}

#[test]
fn the_sso_origin_comes_from_the_http_provider_base_url() {
    let root = tempfile::tempdir().unwrap();
    let sso = write_package(
        root.path(),
        "sso",
        json!({ "auth": { "type": "enterpriseSso" }, "query": { "provider": { "type": "http", "baseUrl": "HTTP://INTRANET.EXAMPLE:80/api" } } }),
        None,
    );
    let plain = write_package(root.path(), "plain", json!({}), None);
    assert_eq!(
        sso_origin(&read_manifest(&sso).unwrap()).as_deref(),
        Some("http://intranet.example")
    );
    assert_eq!(sso_origin(&read_manifest(&plain).unwrap()), None);
}

#[tokio::test]
async fn package_store_recognizes_sso_auth_type_aliases_from_host_extension() {
    let root = tempfile::tempdir().unwrap();
    let empty = Some(r#"{"formatVersion":1,"roots":[]}"#.to_owned());
    write_package(
        root.path(),
        "legacy-sso",
        json!({ "auth": { "type": "legacyVendorSso" }, "query": { "provider": { "type": "http", "baseUrl": "https://intranet.example/v1" } } }),
        empty,
    );
    // 默认无别名时按未知 auth 类型处理，保持前向兼容
    let plain_store = PackageStore::new(root.path().into());
    let plain_listed = plain_store.list().await;
    assert_eq!(
        serde_json::to_value(&plain_listed[0].auth).unwrap(),
        json!({ "type": "unsupported" })
    );
    // 注册别名后归入标准 enterpriseSso
    let aliased_store = PackageStore::with_sso_aliases(
        root.path().into(),
        std::sync::Arc::new(|| &["legacyVendorSso"]),
    );
    let aliased_listed = aliased_store.list().await;
    assert_eq!(
        serde_json::to_value(&aliased_listed[0].auth).unwrap(),
        json!({ "type": "enterpriseSso", "origin": "https://intranet.example" })
    );
}

// ── 列表与摘要 ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn listing_normalizes_auth_and_visibility_and_skips_broken_packages() {
    let root = tempfile::tempdir().unwrap();
    let empty = Some(r#"{"formatVersion":1,"roots":[]}"#.to_owned());
    write_package(
        root.path(),
        "b-sso",
        json!({ "auth": { "type": "enterpriseSso" }, "query": { "provider": { "type": "http", "baseUrl": "https://Data.Example:443/v1" } }, "visibility": "beta" }),
        empty.clone(),
    );
    write_package(
        root.path(),
        "a-headers",
        json!({ "auth": { "type": "headers", "names": [""], "optional": true } }),
        empty.clone(),
    );
    write_package(
        root.path(),
        "c-future",
        json!({ "protocolVersion": 9 }),
        Some("not json".into()),
    );
    let broken = write_package(root.path(), "d-broken", json!({}), empty);
    std::fs::write(
        broken.join("manifest.json"),
        manifest("other", &json!({})).to_string(),
    )
    .unwrap();
    let store = PackageStore::new(root.path().into());
    let listed: Vec<Value> = store
        .list()
        .await
        .into_iter()
        .map(|source| json!([source.id, source.auth, source.visibility, source.supported]))
        .collect();
    assert_eq!(
        listed,
        [
            json!(["a-headers", { "type": "unsupported" }, "public", true]),
            json!(["b-sso", { "type": "enterpriseSso", "origin": "https://data.example" }, "internal", true]),
            json!(["c-future", { "type": "none" }, "public", false]),
        ]
    );
    assert_eq!(
        store.catalog("c-future").await.unwrap_err().kind,
        PackageErrorKind::UnsupportedProtocol(9)
    );
    assert_eq!(
        store.catalog("d-broken").await.unwrap_err().kind,
        PackageErrorKind::ManifestInvalid
    );
    assert_eq!(
        store.catalog("missing").await.unwrap_err().kind,
        PackageErrorKind::NotFound
    );
    assert_eq!(
        store.catalog("../x").await.unwrap_err().kind,
        PackageErrorKind::InvalidArgument
    );
}

/// 界面拿到的摘要与目录：按文本比较，键序也同 0.12。
#[tokio::test]
async fn summaries_count_top_level_categories_and_items() {
    let root = tempfile::tempdir().unwrap();
    write_package(root.path(), "demo", json!({}), None);
    let store = PackageStore::new(root.path().into());
    let summary = json!({
        "id": "demo", "version": "1.0.0", "protocolVersion": 1, "supported": true,
        "locales": { "zh-CN": { "name": "测试源", "description": "测试用数据源" } },
        "auth": { "type": "none" }, "visibility": "public",
        "categories": [{ "id": "stock", "title": "股票数据", "description": "行情", "itemCount": 2 }, { "id": "macro", "title": "宏观", "itemCount": 1 }],
        "topLevelItemCount": 1, "totalItemCount": 4,
    });
    let listed = store.list().await;
    assert_eq!(
        serde_json::to_string(&listed[0]).unwrap(),
        summary.to_string()
    );
    assert_eq!(
        serde_json::to_string(&store.catalog("demo").await.unwrap()).unwrap(),
        json!({ "source": summary, "catalog": catalog() }).to_string()
    );
}

#[tokio::test]
async fn summary_locales_keep_the_manifest_order() {
    let root = tempfile::tempdir().unwrap();
    let locale = json!({ "name": "源", "description": "" });
    write_package(
        root.path(),
        "demo",
        json!({ "locales": { "ja": locale, "en-US": locale, "de": locale } }),
        None,
    );
    let listed = serde_json::to_value(PackageStore::new(root.path().into()).list().await).unwrap();
    let tags: Vec<&String> = listed[0]["locales"].as_object().unwrap().keys().collect();
    assert_eq!(tags, ["ja", "en-US", "de"]);
}

// ── 按勾选加载 ─────────────────────────────────────────────────────────────────

fn node_ids(nodes: &[ftai_plugin_data_sources::protocol::DataSourceCatalogNode]) -> Vec<String> {
    nodes
        .iter()
        .map(|node| match node {
            ftai_plugin_data_sources::protocol::DataSourceCatalogNode::Category(category) => {
                category.id.clone()
            }
            ftai_plugin_data_sources::protocol::DataSourceCatalogNode::Item(item) => {
                item.id.clone()
            }
        })
        .collect()
}

#[test]
fn whole_sources_keep_all_roots_and_partial_ones_only_the_chosen_categories() {
    let root = tempfile::tempdir().unwrap();
    write_package(root.path(), "demo", json!({}), None);
    let store = PackageStore::new(root.path().into());
    let (whole, warnings) = store.load_selected(&[select("demo", None)], &allow());
    assert!(warnings.is_empty());
    assert_eq!(
        node_ids(&whole[0].visible_roots),
        ["stock", "macro", "notice"]
    );
    let (part, _) = store.load_selected(&[select("demo", Some(&["stock"]))], &allow());
    assert!(part[0].find_item("notice").is_none());
    assert_eq!(part[0].find_item("stock/tick").unwrap().title, "分笔");
    assert_eq!(
        node_ids(part[0].find_category_children("stock/more").unwrap()),
        ["stock/tick"]
    );
}

#[test]
fn missing_and_malicious_ids_warn_and_newer_protocols_are_skipped_silently() {
    let root = tempfile::tempdir().unwrap();
    write_package(
        root.path(),
        "future",
        json!({ "protocolVersion": 99 }),
        None,
    );
    let (sources, warnings) = PackageStore::new(root.path().into()).load_selected(
        &[
            select("future", None),
            select("missing", None),
            select("../escape", None),
        ],
        &allow(),
    );
    assert!(sources.is_empty());
    assert_eq!(warnings.len(), 2);
}

#[test]
fn package_files_stay_inside_and_are_cut_at_a_character_boundary_past_64_kib() {
    let root = tempfile::tempdir().unwrap();
    let dir = write_package(root.path(), "demo", json!({}), None);
    std::fs::write(
        dir.join("docs/big.md"),
        format!("{}中文", "a".repeat(64 * 1024 - 1)),
    )
    .unwrap();
    let (sources, _) =
        PackageStore::new(root.path().into()).load_selected(&[select("demo", None)], &allow());
    let source = &sources[0];
    assert_eq!(
        source.read_package_file("docs/kline.md").unwrap(),
        ("# K线".into(), false)
    );
    assert_eq!(
        source.read_package_file("docs/big.md").unwrap(),
        ("a".repeat(64 * 1024 - 1), true)
    );
    assert!(
        source
            .read_package_file("../outside.md")
            .unwrap_err()
            .contains("escapes the package")
    );
    assert!(
        source
            .read_package_file("/etc/passwd")
            .unwrap_err()
            .contains("escapes the package")
    );
}

#[test]
fn selections_intersect_with_the_settings_page() {
    let roots: Vec<_> = serde_json::from_value(catalog()["roots"].clone()).unwrap();
    let on = |disabled: &[&str]| DataSourceEnablement {
        enabled: true,
        disabled_category_ids: disabled.iter().map(|id| (*id).to_owned()).collect(),
    };
    let categories =
        |ids: &[&str]| Effective::Categories(ids.iter().map(|id| (*id).to_owned()).collect());
    assert_eq!(
        effective_categories(&select("demo", None), &roots, &on(&[])),
        Effective::Whole
    );
    assert_eq!(
        effective_categories(&select("demo", None), &roots, &on(&["macro", "gone"])),
        categories(&["stock"])
    );
    assert_eq!(
        effective_categories(
            &select("demo", Some(&["stock", "macro"])),
            &roots,
            &on(&["macro"])
        ),
        categories(&["stock"])
    );
    assert_eq!(
        effective_categories(&select("demo", Some(&["macro"])), &roots, &on(&["macro"])),
        Effective::Hidden
    );
    assert_eq!(
        effective_categories(&select("demo", None), &roots, &on(&["stock", "macro"])),
        Effective::Hidden
    );
    // 只是残留的旧分类 id：仍是整源
    assert_eq!(
        effective_categories(&select("demo", None), &roots, &on(&["gone"])),
        Effective::Whole
    );
}

#[test]
fn disabled_sources_and_sources_the_user_cannot_see_are_skipped_silently() {
    let root = tempfile::tempdir().unwrap();
    write_package(root.path(), "off", json!({}), None);
    write_package(
        root.path(),
        "secret",
        json!({ "visibility": "internal" }),
        None,
    );
    write_package(root.path(), "odd", json!({ "visibility": "beta" }), None);
    let store = PackageStore::new(root.path().into());
    let policy = SelectionPolicy {
        enablement: HashMap::from([(
            "off".to_owned(),
            DataSourceEnablement {
                enabled: false,
                disabled_category_ids: Vec::new(),
            },
        )]),
        allow_internal: false,
    };
    let (sources, warnings) = store.load_selected(
        &[
            select("off", None),
            select("secret", None),
            select("odd", None),
        ],
        &policy,
    );
    assert!(sources.is_empty() && warnings.is_empty());
    let (internal, _) = store.load_selected(
        &[select("secret", None)],
        &SelectionPolicy {
            allow_internal: true,
            ..policy
        },
    );
    assert_eq!(internal[0].manifest.id, "secret");
}

// ── 市场安装 ─────────────────────────────────────────────────────────────────

const PACKAGE: &str = "@ftai-data-sources/demo";

/// 打一个 npm 包形式的数据源包（带 `package.json`）；`symlinked` 时多放一个符号链接。
fn package_tgz(id: &str, version: &str, symlinked: bool) -> Vec<u8> {
    let mut manifest = manifest(id, &json!({}));
    manifest["version"] = version.into();
    let files = [
        (
            "package.json",
            json!({ "name": PACKAGE, "version": version }).to_string(),
        ),
        ("manifest.json", manifest.to_string()),
        ("catalog.json", catalog().to_string()),
        ("docs/kline.md", "# K".to_owned()),
        ("docs/kline.request.json", "{}".to_owned()),
    ];
    let links: &[(&str, &str)] = if symlinked {
        &[("docs/link.md", "kline.md")]
    } else {
        &[]
    };
    npm_tarball(&files, links)
}

/// 假的 npm 源：按标准布局给出各版本的包。返回源地址（不带结尾的 `/`，安装时补上）。
async fn registry(packages: Vec<(&str, Vec<u8>)>) -> (Server, String) {
    let packages: Vec<(String, Vec<u8>)> = packages
        .into_iter()
        .map(|(version, bytes)| (format!("/{PACKAGE}/-/demo-{version}.tgz"), bytes))
        .collect();
    let server = Server::start(move |request| {
        match packages.iter().find(|(path, _)| *path == request.target) {
            Some((_, bytes)) => Reply::new(200).body(bytes),
            None => Reply::new(404),
        }
    })
    .await;
    let url = server.url.clone();
    (server, url)
}

fn request(id: &str, package: &str, version: &str, integrity: &str) -> DataSourceInstallRequest {
    DataSourceInstallRequest {
        source_id: id.into(),
        package: package.into(),
        version: version.into(),
        integrity: integrity.into(),
    }
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn installs_list_read_and_uninstall_and_leftover_temp_dirs_are_cleaned() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("data-sources");
    let store = PackageStore::new(root.clone());
    let client = reqwest::Client::new();
    let archive = package_tgz("demo", "1.0.0", false);
    let (_server, url) = registry(vec![("1.0.0", archive.clone())]).await;
    std::fs::create_dir_all(root.join("old.tmp-42")).unwrap();
    let installed = store
        .install(
            &client,
            &url,
            &request("demo", PACKAGE, "1.0.0", &integrity(&archive)),
        )
        .await
        .unwrap();
    assert_eq!(
        (
            installed.id.as_str(),
            installed.top_level_item_count,
            installed.total_item_count
        ),
        ("demo", 1, 4)
    );
    assert_eq!(names(&root), ["demo"]);
    assert!(root.join("demo/manifest.json").is_file());
    assert_eq!(store.list().await, [installed]);
    assert_eq!(store.catalog("demo").await.unwrap().catalog.roots.len(), 3);
    store.uninstall("demo").await.unwrap();
    assert!(store.list().await.is_empty());
    assert_eq!(
        store.uninstall("demo").await.unwrap_err().kind,
        PackageErrorKind::NotFound
    );
}

#[tokio::test]
async fn failed_installs_leave_the_existing_install_alone() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("data-sources");
    let store = PackageStore::new(root.clone());
    let client = reqwest::Client::new();
    let good = package_tgz("demo", "1.0.0", false);
    let linked = package_tgz("demo", "3.0.0", true);
    // 2.0.0 的位置放着 1.0.0 的包：manifest 的版本对不上
    let (_server, url) = registry(vec![
        ("1.0.0", good.clone()),
        ("2.0.0", good.clone()),
        ("3.0.0", linked.clone()),
    ])
    .await;
    store
        .install(
            &client,
            &url,
            &request("demo", PACKAGE, "1.0.0", &integrity(&good)),
        )
        .await
        .unwrap();
    let other = integrity(b"other");
    for (bad, kind) in [
        (
            request("demo", PACKAGE, "1.0.0", &other),
            PackageErrorKind::IntegrityMismatch,
        ),
        (
            request("demo", PACKAGE, "2.0.0", &integrity(&good)),
            PackageErrorKind::PackageInvalid,
        ),
        (
            request("other", PACKAGE, "1.0.0", &integrity(&good)),
            PackageErrorKind::PackageInvalid,
        ),
    ] {
        assert_eq!(
            store.install(&client, &url, &bad).await.unwrap_err().kind,
            kind
        );
    }
    let error = store
        .install(
            &client,
            &url,
            &request("demo", PACKAGE, "3.0.0", &integrity(&linked)),
        )
        .await
        .unwrap_err();
    assert!(error.message.contains("link"), "{}", error.message);
    assert_eq!(names(&root), ["demo"]);
    assert_eq!(store.list().await[0].version, "1.0.0");
}

#[tokio::test]
async fn bad_requests_and_registries_are_refused_before_downloading() {
    let home = tempfile::tempdir().unwrap();
    let store = PackageStore::new(home.path().join("data-sources"));
    let client = reqwest::Client::new();
    let (server, url) = registry(Vec::new()).await;
    let ok = integrity(b"x");
    for (registry, bad) in [
        (url.as_str(), request("../demo", PACKAGE, "1.0.0", &ok)),
        (url.as_str(), request("demo", "../demo", "1.0.0", &ok)),
        (url.as_str(), request("demo", "@FtAi/Demo", "1.0.0", &ok)),
        (url.as_str(), request("demo", PACKAGE, " ", &ok)),
        (url.as_str(), request("demo", PACKAGE, "1.0.0/../../x", &ok)),
        (
            url.as_str(),
            request("demo", PACKAGE, "1.0.0", "sha256-abc"),
        ),
        (
            url.as_str(),
            request("demo", PACKAGE, "1.0.0", "sha512-c2hvcnQ="),
        ),
        ("ftp://example.com/", request("demo", PACKAGE, "1.0.0", &ok)),
        (
            "https://user:secret@example.com/",
            request("demo", PACKAGE, "1.0.0", &ok),
        ),
    ] {
        assert_eq!(
            store
                .install(&client, registry, &bad)
                .await
                .unwrap_err()
                .kind,
            PackageErrorKind::InvalidArgument,
            "{registry} {bad:?}"
        );
    }
    assert!(server.targets().is_empty());
    assert_eq!(
        store
            .install(&client, &url, &request("demo", PACKAGE, "1.0.0", &ok))
            .await
            .unwrap_err()
            .kind,
        PackageErrorKind::DownloadFailed
    );
}

#[test]
fn npm_package_names_follow_the_npm_rules() {
    for name in ["ftshare", "@ftai-data-sources/ftshare", "a.b_c~d-e"] {
        assert!(is_npm_package_name(name), "{name}");
    }
    for name in [
        "", "Upper", "@ftai", "@ftai/", "@/x", ".hidden", "_private", "a/b", "@a/b/c", "a b",
    ] {
        assert!(!is_npm_package_name(name), "{name}");
    }
    assert!(!is_npm_package_name(&"a".repeat(215)));
}

#[test]
fn temp_dirs_are_named_id_tmp_pid() {
    assert!(is_install_temp_dir("demo.tmp-123"));
    assert!(!is_install_temp_dir("demo.tmp-"));
    assert!(!is_install_temp_dir("demo.tmp-12a"));
    assert!(!is_install_temp_dir("demo"));
}

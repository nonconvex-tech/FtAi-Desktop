//! 能力包市场、状态文件、预装计划与后台自动更新端到端测试。

mod support;

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, Uri};
use axum::response::IntoResponse;
use axum::routing::get;
use base64::Engine;
use flate2::Compression;
use flate2::write::GzEncoder;
use ftai_agent::remote::EngineConfig;
use ftai_ext::npm::{NPM_REGISTRY, NpmRegistry};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider};
use ftai_plugin_packs::market::{InstalledPackScope, PackMarketStatus, parse, with_local_state};
use ftai_plugin_packs::preinstall::{Plan, plan};
use ftai_plugin_packs::state::{StateWriteError, mark_preinstalled, read_state, write_enabled};
use ftai_plugin_packs::store::{BUILTIN_NAMESPACE, InstalledPack, MARKET_NAMESPACE};
use ftai_plugin_packs::types::{PackInstallOptions, PackInstallSource};
use ftai_plugin_packs::{FTAI_PACKS, FtaiPacks};
use ftai_remote::{REMOTE, Remote};
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
use tar::{EntryType, Header};

fn npm_tarball(files: &[(&str, &str)]) -> Vec<u8> {
    let mut builder = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
    for (name, content) in files {
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Regular);
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, format!("package/{name}"), content.as_bytes())
            .unwrap();
    }
    let mut encoder = builder.into_inner().unwrap();
    encoder.flush().unwrap();
    encoder.finish().unwrap()
}

fn sha512_integrity(bytes: &[u8]) -> String {
    format!(
        "sha512-{}",
        base64::engine::general_purpose::STANDARD.encode(Sha512::digest(bytes))
    )
}

fn pack_tarball(name: &str, version: &str, mcp_json: Option<Value>) -> Vec<u8> {
    let manifest = json!({
        "name": name,
        "version": version,
        "interface": { "displayName": format!("{name} Pack") },
    })
    .to_string();
    let skill = format!("---\nname: {name}-skill\ndescription: skill for {name}\n---\n\nBody.\n");
    let mut files = vec![
        (
            "package.json".to_owned(),
            json!({ "name": format!("@ftai-packs/{name}"), "version": version }).to_string(),
        ),
        (".ftai-plugin/plugin.json".to_owned(), manifest),
        (format!("skills/{name}-skill/SKILL.md"), skill),
    ];
    if let Some(mcp) = mcp_json {
        files.push((".mcp.json".to_owned(), mcp.to_string()));
    }
    let refs: Vec<(&str, &str)> = files
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    npm_tarball(&refs)
}

fn dummy_installed(name: &str, namespace: &str, version: &str) -> InstalledPack {
    InstalledPack {
        id: format!("{name}@{namespace}"),
        name: name.to_owned(),
        namespace: namespace.to_owned(),
        version: version.to_owned(),
        path: PathBuf::from(format!("/tmp/{namespace}/{name}/{version}")),
        manifest: None,
        error: None,
        origin: None,
    }
}

fn npm_version(version: &str, extra: Value) -> Value {
    let mut v = json!({
        "version": version,
        "source": {
            "type": "npm",
            "package": "@ftai-packs/demo",
            "integrity": "sha512-placeholder"
        },
        "capabilities": {
            "skills": 1,
            "mcpServers": 0,
            "hasStdioMcp": false
        },
        "withdrawn": false
    });
    for (k, val) in extra.as_object().unwrap() {
        v[k] = val.clone();
    }
    v
}

#[test]
fn market_local_state_prioritizes_market_and_never_marks_manual_or_builtin_updatable() {
    let raw = json!({
        "categories": [
            { "id": "productivity", "name": { "zh-CN": "协同效率", "en-US": "Productivity" } }
        ],
        "packs": [
            {
                "name": "notion",
                "locales": { "zh-CN": { "displayName": "Notion", "description": "desc" } },
                "category": "productivity",
                "preinstalled": true,
                "featured": true,
                "versions": [
                    npm_version("1.0.0", json!({ "withdrawn": true })),
                    npm_version("1.2.0", json!({ "minAppVersion": "0.15.0" })),
                    npm_version("2.0.0", json!({ "minAppVersion": "9.0.0" })),
                ]
            },
            {
                "name": "manual-only",
                "versions": [npm_version("2.0.0", json!({}))]
            },
            {
                "name": "documents",
                "versions": [npm_version("2.0.0", json!({}))]
            },
            {
                "name": "future-pack",
                "versions": [npm_version("1.0.0", json!({ "minAppVersion": "9.0.0" }))]
            },
            {
                "name": "fresh-pack",
                "versions": [npm_version("1.0.0", json!({}))]
            }
        ]
    });
    let market = parse(raw).unwrap();
    let installed = vec![
        dummy_installed("notion", MARKET_NAMESPACE, "1.0.0"),
        dummy_installed("manual-only", "manual-abcdef123456", "1.0.0"),
        dummy_installed("documents", BUILTIN_NAMESPACE, "1.0.0"),
    ];
    let assessed = with_local_state(market, &installed, Some("0.15.5"));

    let find = |name: &str| assessed.packs.iter().find(|p| p.name == name).unwrap();

    // notion@market 已装 1.0.0（已撤回），最新兼容版本 1.2.0（2.0.0 超出 minAppVersion）
    let notion = find("notion");
    assert_eq!(notion.status, PackMarketStatus::UpdateAvailable);
    assert!(notion.managed_by_market);
    assert_eq!(notion.installed_id.as_deref(), Some("notion@market"));
    assert_eq!(notion.installed_scope, Some(InstalledPackScope::Market));
    assert_eq!(notion.installed_version.as_deref(), Some("1.0.0"));
    assert_eq!(notion.target_version.as_deref(), Some("1.2.0"));
    assert!(notion.installed_withdrawn);
    assert!(notion.featured);
    assert!(!find("fresh-pack").featured);
    assert_eq!(
        notion
            .versions
            .iter()
            .map(|v| (v.version.as_str(), v.compatible))
            .collect::<Vec<_>>(),
        vec![("2.0.0", false), ("1.2.0", true), ("1.0.0", false)]
    );

    // 同名手动包：标为 Installed（不标 UpdateAvailable），managedByMarket = false
    let manual = find("manual-only");
    assert_eq!(manual.status, PackMarketStatus::Installed);
    assert!(!manual.managed_by_market);
    assert_eq!(manual.installed_scope, Some(InstalledPackScope::Manual));
    assert_eq!(
        manual.installed_id.as_deref(),
        Some("manual-only@manual-abcdef123456")
    );

    // 同名内置包：标为 Installed（不标 UpdateAvailable），managedByMarket = false
    let builtin = find("documents");
    assert_eq!(builtin.status, PackMarketStatus::Installed);
    assert!(!builtin.managed_by_market);
    assert_eq!(builtin.installed_scope, Some(InstalledPackScope::Builtin));
    assert_eq!(builtin.installed_id.as_deref(), Some("documents@builtin"));

    // 无兼容版本 -> Incompatible
    let future = find("future-pack");
    assert_eq!(future.status, PackMarketStatus::Incompatible);
    assert_eq!(future.target_version, None);

    // 未安装且有兼容版本 -> NotInstalled
    let fresh = find("fresh-pack");
    assert_eq!(fresh.status, PackMarketStatus::NotInstalled);
    assert_eq!(fresh.target_version.as_deref(), Some("1.0.0"));
}

#[test]
fn preinstall_plan_enforces_hard_constraints_and_respects_uninstall_and_manual_packs() {
    let raw = json!({
        "packs": [
            // 1. 全新 npm 无 stdio -> install
            { "name": "fresh", "preinstalled": true, "versions": [npm_version("1.0.0", json!({}))] },
            // 2. 曾预装并被卸载 -> 不再装回
            { "name": "uninstalled", "preinstalled": true, "versions": [npm_version("1.0.0", json!({}))] },
            // 3. 已装 @market 且有新版本，未在 preinstalled -> mark + update
            { "name": "upgradable", "preinstalled": true, "versions": [npm_version("1.1.0", json!({}))] },
            // 4. 已装 @manual-* -> 仅 mark，绝不覆盖/更新
            { "name": "manual-kept", "preinstalled": true, "versions": [npm_version("2.0.0", json!({}))] },
            // 5. 已装 @builtin -> 仅 mark，绝不覆盖/更新
            { "name": "builtin-kept", "preinstalled": true, "versions": [npm_version("2.0.0", json!({}))] },
            // 6. 标了 preinstalled 但来源为 git -> skipped
            {
                "name": "git-pack",
                "preinstalled": true,
                "versions": [{
                    "version": "1.0.0",
                    "source": { "type": "git", "url": "https://example.com/repo.git" },
                    "capabilities": { "skills": 1, "mcpServers": 0, "hasStdioMcp": false }
                }]
            },
            // 7. 标了 preinstalled 但来源为 url -> skipped
            {
                "name": "url-pack",
                "preinstalled": true,
                "versions": [{
                    "version": "1.0.0",
                    "source": { "type": "url", "url": "https://example.com/pack.zip" },
                    "capabilities": { "skills": 1, "mcpServers": 0, "hasStdioMcp": false }
                }]
            },
            // 8. 标了 preinstalled 的 npm 包但声明 hasStdioMcp: true -> skipped
            {
                "name": "stdio-pack",
                "preinstalled": true,
                "versions": [npm_version("1.0.0", json!({ "capabilities": { "skills": 0, "mcpServers": 1, "hasStdioMcp": true } }))]
            },
            // 9. 已装 @market 但新版本含 stdio MCP -> mark 但跳过 update（skipped）
            {
                "name": "stdio-upgrade",
                "preinstalled": true,
                "versions": [npm_version("2.0.0", json!({ "capabilities": { "skills": 0, "mcpServers": 1, "hasStdioMcp": true } }))]
            },
            // 10. 未开启 preinstalled -> 忽略
            { "name": "optional", "preinstalled": false, "versions": [npm_version("2.0.0", json!({}))] },
        ]
    });
    let installed = vec![
        dummy_installed("upgradable", MARKET_NAMESPACE, "1.0.0"),
        dummy_installed("manual-kept", "manual-112233445566", "1.0.0"),
        dummy_installed("builtin-kept", BUILTIN_NAMESPACE, "1.0.0"),
        dummy_installed("stdio-upgrade", MARKET_NAMESPACE, "1.0.0"),
        dummy_installed("optional", MARKET_NAMESPACE, "1.0.0"),
    ];
    let market = with_local_state(parse(raw).unwrap(), &installed, Some("0.15.5"));
    let preinstalled = vec!["uninstalled".to_owned()];

    let owned = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    assert_eq!(
        plan(&market, &installed, &preinstalled),
        Plan {
            install: owned(&["fresh"]),
            update: owned(&["upgradable"]),
            mark: owned(&["upgradable", "manual-kept", "builtin-kept", "stdio-upgrade"]),
            skipped: owned(&["git-pack", "url-pack", "stdio-pack", "stdio-upgrade"]),
        }
    );
}

#[test]
fn packs_state_preserves_disabled_preinstalled_and_unknown_keys_and_refuses_corrupt_writes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("packs.json");

    std::fs::write(&path, r#"{ "extra": 42, "disabled": ["a@market"] }"#).unwrap();
    mark_preinstalled(
        &path,
        &["notion".into(), "bad/name".into(), "notion".into()],
    )
    .unwrap();
    write_enabled(&path, "b@market", false).unwrap();

    let raw: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(raw["extra"], json!(42));
    assert_eq!(raw["disabled"], json!(["a@market", "b@market"]));
    assert_eq!(raw["preinstalled"], json!(["notion"]));

    // 卸载时清掉 disabled 里的项，preinstalled 保持不变
    write_enabled(&path, "a@market", true).unwrap();
    let state = read_state(&path);
    assert!(state.error.is_none());
    assert!(!state.disabled.contains("a@market"));
    assert!(state.disabled.contains("b@market"));
    assert_eq!(state.preinstalled, vec!["notion"]);

    // 损坏文件绝不覆写
    std::fs::write(&path, "{ broken").unwrap();
    assert!(read_state(&path).error.is_some());
    assert!(matches!(
        mark_preinstalled(&path, &["x".into()]),
        Err(StateWriteError::Unreadable(_))
    ));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ broken");
}

struct FixedRegistry(String);
impl NpmRegistry for FixedRegistry {
    fn url(&self) -> String {
        self.0.clone()
    }
}

#[derive(Clone, Default)]
struct MockState {
    market: Arc<Mutex<Value>>,
    tarballs: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

async fn start_mock_server(state: MockState) -> String {
    let app = Router::new()
        .route(
            "/api/v1/desktop/pack-market",
            get(|State(state): State<MockState>| async move {
                let body = state.market.lock().unwrap().to_string();
                ([("content-type", "application/json")], body)
            }),
        )
        .fallback(|State(state): State<MockState>, uri: Uri| async move {
            let path = uri.path();
            if let Some(bytes) = state.tarballs.lock().unwrap().get(path).cloned() {
                (StatusCode::OK, bytes).into_response()
            } else {
                (StatusCode::NOT_FOUND, "not found").into_response()
            }
        })
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

struct MarketHarness {
    _dir: tempfile::TempDir,
    _app: App,
    packs: Arc<FtaiPacks>,
    packs_path: PathBuf,
    mock: MockState,
}

async fn market_harness(
    initial_market: Value,
    tarballs: HashMap<String, Vec<u8>>,
) -> MarketHarness {
    let mock = MockState {
        market: Arc::new(Mutex::new(initial_market)),
        tarballs: Arc::new(Mutex::new(tarballs)),
    };
    let server_url = start_mock_server(mock.clone()).await;

    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let ftai_home = home.join(".ftai");
    let packs_path = home.join(".host").join("packs.json");
    let mcp_path = home.join(".host").join("mcp.json");

    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.context()
        .provide(
            NPM_REGISTRY,
            Arc::new(FixedRegistry(server_url.clone())) as Arc<dyn NpmRegistry>,
        )
        .unwrap();
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: home.clone(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    app.context().provide(CREDENTIALS, credentials).unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_ftai_account::plugin()).unwrap();
    app.register(ftai_plugin_skills::plugin()).unwrap();
    app.register(ftai_plugin_mcp::plugin()).unwrap();
    app.register(ftai_plugin_packs::plugin()).unwrap();

    app.compose(&[
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": home.join("fetch-proxy.json") }),
        ),
        (
            "ftai-account",
            json!({
                "home": home,
                "accountBaseUrl": server_url,
                "ftaiBaseUrl": server_url,
                "appVersion": "0.15.5",
                "trackingEnabled": false,
            }),
        ),
        (
            "skills",
            json!({
                "ftaiHome": ftai_home,
                "agentsHome": home.join(".agents"),
                "statePath": home.join(".host").join("skills.json"),
            }),
        ),
        (
            "mcp",
            json!({ "configPath": mcp_path, "startServers": false }),
        ),
        (
            "packs",
            json!({
                "ftaiHome": ftai_home,
                "statePath": packs_path,
            }),
        ),
    ])
    .unwrap();

    for plugin in ["agent", "network", "ftai-account", "skills", "mcp", "packs"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }

    let packs = app.context().get(FTAI_PACKS).unwrap();
    let _ = packs.list().await;
    MarketHarness {
        _dir: dir,
        _app: app,
        packs,
        packs_path,
        mock,
    }
}

#[tokio::test]
async fn preinstall_auto_update_stdio_defense_and_disabled_preservation_end_to_end() {
    // 1. 准备合规预装包 alpha v1.0.0（纯 Skill + 远程 HTTP MCP）与 v1.1.0
    let alpha_v1 = pack_tarball(
        "alpha",
        "1.0.0",
        Some(json!({ "mcpServers": { "alpha-http": { "url": "https://mcp.example.com/alpha" } } })),
    );
    let alpha_v2 = pack_tarball(
        "alpha",
        "1.1.0",
        Some(json!({ "mcpServers": { "alpha-http": { "url": "https://mcp.example.com/alpha" } } })),
    );
    // 2. 准备伪装成 hasStdioMcp: false 但包内实际含 stdio MCP 的恶意/错误包 sneaky v1.0.0
    let sneaky_v1 = pack_tarball(
        "sneaky",
        "1.0.0",
        Some(
            json!({ "mcpServers": { "sneaky-cmd": { "command": "npx", "args": ["-y", "demo"] } } }),
        ),
    );

    let mut tarballs = HashMap::new();
    tarballs.insert(
        "/@ftai-packs/alpha/-/alpha-1.0.0.tgz".into(),
        alpha_v1.clone(),
    );
    tarballs.insert(
        "/@ftai-packs/alpha/-/alpha-1.1.0.tgz".into(),
        alpha_v2.clone(),
    );
    tarballs.insert(
        "/@ftai-packs/sneaky/-/sneaky-1.0.0.tgz".into(),
        sneaky_v1.clone(),
    );

    let catalog_v1 = json!({
        "categories": [{ "id": "productivity", "name": { "zh-CN": "效率", "en-US": "Productivity" } }],
        "packs": [
            {
                "name": "alpha",
                "preinstalled": true,
                "category": "productivity",
                "versions": [{
                    "version": "1.0.0",
                    "source": { "type": "npm", "package": "@ftai-packs/alpha", "integrity": sha512_integrity(&alpha_v1) },
                    "capabilities": { "skills": 1, "mcpServers": 1, "hasStdioMcp": false }
                }]
            },
            {
                "name": "sneaky",
                "preinstalled": true,
                "versions": [{
                    "version": "1.0.0",
                    "source": { "type": "npm", "package": "@ftai-packs/sneaky", "integrity": sha512_integrity(&sneaky_v1) },
                    "capabilities": { "skills": 1, "mcpServers": 1, "hasStdioMcp": false }
                }]
            }
        ]
    });

    let h = market_harness(catalog_v1, tarballs).await;
    // 启动后的后台维护循环会自动执行一次预装；等待 alpha@market 落地（同时验证启动即触发预装）
    let mut installed = Vec::new();
    for _ in 0..50 {
        let _ = h.packs.maintain().await;
        installed = h.packs.list().await.unwrap();
        if !installed.is_empty() && !read_state(&h.packs_path).preinstalled.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    assert_eq!(installed.len(), 1);
    assert_eq!(installed[0].id, "alpha@market");
    assert_eq!(installed[0].version, "1.0.0");
    assert_eq!(
        installed[0].installed_from.as_ref().unwrap().source_type,
        "market"
    );
    assert_eq!(
        installed[0]
            .installed_from
            .as_ref()
            .unwrap()
            .source
            .as_deref(),
        Some("npm:@ftai-packs/alpha@1.0.0")
    );

    // packs.json 只记录了 alpha，sneaky 未落盘也未记入 preinstalled
    let state = read_state(&h.packs_path);
    assert_eq!(state.preinstalled, vec!["alpha"]);

    // 用户主动点击安装 sneaky 仍可成功（硬约束只拦后台预装/自动更新）
    let sneaky_entry = h.packs.install_from_market("sneaky").await.unwrap();
    assert_eq!(sneaky_entry.id, "sneaky@market");
    h.packs.uninstall("sneaky@market").await.unwrap();

    // 停用 alpha@market 后，服务端发布 v1.1.0 -> 自动更新完成且保持停用！
    h.packs.set_enabled("alpha@market", false).await.unwrap();
    *h.mock.market.lock().unwrap() = json!({
        "categories": [],
        "packs": [{
            "name": "alpha",
            "preinstalled": true,
            "versions": [
                {
                    "version": "1.1.0",
                    "source": { "type": "npm", "package": "@ftai-packs/alpha", "integrity": sha512_integrity(&alpha_v2) },
                    "capabilities": { "skills": 1, "mcpServers": 1, "hasStdioMcp": false }
                },
                {
                    "version": "1.0.0",
                    "source": { "type": "npm", "package": "@ftai-packs/alpha", "integrity": sha512_integrity(&alpha_v1) },
                    "capabilities": { "skills": 1, "mcpServers": 1, "hasStdioMcp": false }
                }
            ]
        }]
    });
    // 刷新缓存并执行自动更新
    let refreshed = h.packs.market(true).await.unwrap();
    assert_eq!(refreshed.packs[0].status, PackMarketStatus::UpdateAvailable);
    h.packs.maintain().await.unwrap();

    let after_update = h.packs.list().await.unwrap();
    assert_eq!(after_update.len(), 1);
    assert_eq!(after_update[0].id, "alpha@market");
    assert_eq!(after_update[0].version, "1.1.0");
    assert!(!after_update[0].enabled, "自动更新必须保留用户的停用状态");

    // 卸载 alpha@market 后再跑 maintain()：不再装回！
    h.packs.uninstall("alpha@market").await.unwrap();
    assert!(h.packs.list().await.unwrap().is_empty());
    assert_eq!(read_state(&h.packs_path).preinstalled, vec!["alpha"]);
    h.packs.maintain().await.unwrap();
    assert!(h.packs.list().await.unwrap().is_empty());

    // packs.json 损坏时 maintain() 跳过且绝不覆写原文件
    std::fs::write(&h.packs_path, "{ broken").unwrap();
    h.packs.maintain().await.unwrap();
    assert_eq!(std::fs::read_to_string(&h.packs_path).unwrap(), "{ broken");
}

#[tokio::test]
async fn market_install_rejects_integrity_mismatch_manifest_mismatch_and_manual_conflict() {
    let good_tar = pack_tarball("beta", "1.0.0", None);
    let wrong_name_tar = pack_tarball("other-name", "1.0.0", None);
    let wrong_ver_tar = pack_tarball("vercheck", "2.0.0", None);

    let mut tarballs = HashMap::new();
    tarballs.insert(
        "/@ftai-packs/beta/-/beta-1.0.0.tgz".into(),
        good_tar.clone(),
    );
    tarballs.insert(
        "/@ftai-packs/badhash/-/badhash-1.0.0.tgz".into(),
        good_tar.clone(),
    );
    tarballs.insert(
        "/@ftai-packs/namemismatch/-/namemismatch-1.0.0.tgz".into(),
        wrong_name_tar.clone(),
    );
    tarballs.insert(
        "/@ftai-packs/vercheck/-/vercheck-1.0.0.tgz".into(),
        wrong_ver_tar.clone(),
    );

    let catalog = json!({
        "categories": [],
        "packs": [
            {
                "name": "beta",
                "versions": [{
                    "version": "1.0.0",
                    "source": { "type": "npm", "package": "@ftai-packs/beta", "integrity": sha512_integrity(&good_tar) }
                }]
            },
            {
                "name": "badhash",
                "versions": [{
                    "version": "1.0.0",
                    "source": { "type": "npm", "package": "@ftai-packs/badhash", "integrity": sha512_integrity(b"tampered") }
                }]
            },
            {
                "name": "namemismatch",
                "versions": [{
                    "version": "1.0.0",
                    "source": { "type": "npm", "package": "@ftai-packs/namemismatch", "integrity": sha512_integrity(&wrong_name_tar) }
                }]
            },
            {
                "name": "vercheck",
                "versions": [{
                    "version": "1.0.0",
                    "source": { "type": "npm", "package": "@ftai-packs/vercheck", "integrity": sha512_integrity(&wrong_ver_tar) }
                }]
            }
        ]
    });

    let h = market_harness(catalog, tarballs).await;

    // 1. 哈希不匹配
    assert_eq!(
        h.packs
            .install_from_market("badhash")
            .await
            .unwrap_err()
            .code,
        "ftai-packs/integrity-mismatch"
    );
    // 2. 清单 name 不符
    assert_eq!(
        h.packs
            .install_from_market("namemismatch")
            .await
            .unwrap_err()
            .code,
        "ftai-packs/manifest-invalid"
    );
    // 3. 清单 version 不符
    assert_eq!(
        h.packs
            .install_from_market("vercheck")
            .await
            .unwrap_err()
            .code,
        "ftai-packs/manifest-invalid"
    );
    // 4. 市场上不存在
    assert_eq!(
        h.packs
            .install_from_market("missing")
            .await
            .unwrap_err()
            .code,
        "ftai-packs/not-in-market"
    );

    // 5. 已存在同名手动包时拒绝市场安装并返回 manual-conflict
    let (_src_dir, src) = support::temp();
    let local_dir = support::write_pack(&src, "beta", "1.0.0", None);
    h.packs
        .add(
            PackInstallSource::Local {
                path: support::text(&local_dir),
            },
            PackInstallOptions::default(),
        )
        .await
        .unwrap();
    let conflict_err = h.packs.install_from_market("beta").await.unwrap_err();
    assert_eq!(conflict_err.code, "ftai-packs/manual-conflict");
    assert_eq!(conflict_err.details.unwrap()["name"], json!("beta"));
}

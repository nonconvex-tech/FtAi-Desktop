//! 功能的远程开关（docs/features/feature-availability.md）：受管控的行照服务端下发的可用性停用、启用，与用户的开关记录分开。
//!
//! 用宿主的真实插件（出网、账号、TS 插件进程的监管者）与一个假的 FTAI 服务端；受管控的行只有界面一半、绑一个探针核心插件，
//! 只看探针启没启用。不起插件进程，CI 的 Rust 检查也跑得了。

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use ftai_agent::remote::EngineConfig;
use ftai_ext::FtaiSubjectChanged;
use ftai_framework::{App, Context, PLUGINS, PluginSpec, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider};
use ftai_plugin_host::TS_PLUGINS;
use ftai_remote::{REMOTE, Remote};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const ROW: &str = "@ftai/gated-row";

/// 假的服务端答的功能可用性；None 时答 500（拉取失败）。
type Served = Arc<Mutex<Option<Value>>>;

fn features(available: bool) -> Option<Value> {
    Some(json!({ "features": { ROW: { "available": available, "internal_only": true } } }))
}

async fn start_server(served: Served) -> String {
    let app = Router::new()
        .route(
            "/api/v1/desktop/features",
            get(|State(served): State<Served>| async move {
                match served.lock().unwrap().clone() {
                    Some(body) => (StatusCode::OK, axum::Json(body)),
                    None => (StatusCode::INTERNAL_SERVER_ERROR, axum::Json(Value::Null)),
                }
            }),
        )
        .with_state(served);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// 只有界面一半的受管控行，绑探针核心插件。
fn put_row(home: &Path) -> std::path::PathBuf {
    let dir = home.join("bundled").join("gated-row");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("package.json"),
        json!({
            "name": ROW,
            "ftai": { "client": { "entry": "./client.js", "external": ["@ftai/client-app"] } },
        })
        .to_string(),
    )
    .unwrap();
    dir
}

/// 起宿主：探针按 `disabled_core` 一开始不启用（同宿主按缓存组合核心插件）。
async fn start(home: &Path, url: &str, disabled_core: &[&str]) -> (App, Arc<Remote>) {
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: home.to_path_buf(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    app.context().provide(CREDENTIALS, credentials).unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: home.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_ftai_account::plugin()).unwrap();
    app.register(PluginSpec::new("probe", |_: Context, (): ()| async move {
        Ok(())
    }))
    .unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();
    let rows = [
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": home.join("fetch-proxy.json") }),
        ),
        (
            "ftai-account",
            json!({ "home": home, "accountBaseUrl": url, "ftaiBaseUrl": url }),
        ),
        ("probe", Value::Null),
        (
            "ts-plugins",
            json!({
                // 行只有界面一半，插件进程拉不起来也不要紧
                "node": home.join("no-node"),
                "runner": home.join("no-runner.js"),
                "bundled": [{ "dir": put_row(home), "core": ["probe"], "gated": true }],
                "packages": {
                    "dir": home.join("plugins"), "pnpm": "unused", "shims": "unused",
                    "registry": "https://registry.npmjs.org/", "appRows": ["@ftai/client-app"],
                },
            }),
        ),
    ];
    app.compose_except(&rows, disabled_core).unwrap();
    // 依赖异步提供的服务（ftai-account 等 network 绑好端口）的行刚激活时可能还报 Waiting，随后才启动
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let status = app.settled("ts-plugins").await.unwrap();
        if status == PluginStatus::Active {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "ts-plugins is {status:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    (app, remote)
}

fn probe(app: &App) -> PluginStatus {
    app.context().get(PLUGINS).unwrap().status("probe").unwrap()
}

/// 等探针到 `expected`（启用时还要等它 apply 完）。
async fn probe_becomes(app: &App, expected: PluginStatus) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while probe(app) != expected {
        assert!(
            tokio::time::Instant::now() < deadline,
            "probe stayed {:?}, expected {expected:?}",
            probe(app)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn user_disabled(home: &Path) -> String {
    std::fs::read_to_string(home.join("plugins").join("disabled.json")).unwrap_or_default()
}

/// 经宿主协议订阅 `tsPlugins.availability`（同渲染进程）。
struct Watch {
    frames: mpsc::UnboundedReceiver<String>,
    _send: mpsc::UnboundedSender<String>,
}

impl Watch {
    fn start(remote: Arc<Remote>) -> Watch {
        let (send, incoming) = mpsc::unbounded_channel::<String>();
        let (outgoing, frames) = mpsc::unbounded_channel::<String>();
        let incoming = Box::pin(futures::stream::unfold(
            incoming,
            |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
        ));
        tokio::spawn(ftai_remote::serve_connection(remote, incoming, outgoing));
        send.send(
            json!({ "id": 1, "method": "tsPlugins.availability", "params": null }).to_string(),
        )
        .unwrap();
        Watch {
            frames,
            _send: send,
        }
    }

    /// 等到推来的可用性里这一行是 `available`。
    async fn until(&mut self, available: bool) -> Value {
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(10), self.frames.recv())
                .await
                .expect("no availability pushed")
                .unwrap();
            let frame: Value = serde_json::from_str(&frame).unwrap();
            let item = &frame["item"];
            if item[ROW]["available"] == available {
                return item.clone();
            }
        }
    }
}

/// 有插件目录时，下载源经 `NPM_REGISTRY` 给数据源从市场安装用（docs/features/data-source-market.md）：组合给了开发用的源
/// （这里是 npm 官方源）时以它为准。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_download_source_is_provided_for_data_sources() {
    let home = tempfile::tempdir().unwrap();
    let url = start_server(Arc::new(Mutex::new(features(true)))).await;
    let (app, _remote) = start(home.path(), &url, &[]).await;
    let registry = app.context().get(ftai_ext::npm::NPM_REGISTRY).unwrap();
    assert_eq!(registry.url(), "https://registry.npmjs.org/");
}

/// 没拉到过时不可用；拉到可用就启用，远程停用时停掉、用户的开关记录不动；远程停用期间用户关掉的，远程恢复后仍是关的。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gated_rows_follow_the_served_availability_apart_from_the_user_toggle() {
    let home = tempfile::tempdir().unwrap();
    let served: Served = Arc::new(Mutex::new(features(true)));
    let url = start_server(served.clone()).await;
    // 没有缓存：宿主按不可用组合，探针不启用
    let (app, remote) = start(home.path(), &url, &["probe"]).await;
    let mut watch = Watch::start(remote);

    // 恢复登录（未登录）之后拉到可用：当场启用，结果连同主体缓存下来
    assert_eq!(
        watch.until(true).await,
        json!({ ROW: { "available": true, "internalOnly": true } })
    );
    probe_becomes(&app, PluginStatus::Active).await;
    let cached: Value = serde_json::from_slice(
        &std::fs::read(home.path().join("plugins").join("availability.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(cached["subject"], Value::Null);
    assert_eq!(cached["features"][ROW]["available"], true);

    // 远程停用：当场停掉，用户的开关记录不动
    *served.lock().unwrap() = features(false);
    app.context().emit::<FtaiSubjectChanged>(()).await;
    watch.until(false).await;
    probe_becomes(&app, PluginStatus::Disabled).await;
    assert!(!user_disabled(home.path()).contains(ROW));

    // 远程停用期间用户关掉：只记下选择；远程恢复后照用户的选择仍是关的，用户再打开才启用
    let plugins = app.context().get(TS_PLUGINS).unwrap();
    plugins.set_enabled(ROW, false).await.unwrap();
    assert!(user_disabled(home.path()).contains(ROW));
    *served.lock().unwrap() = features(true);
    app.context().emit::<FtaiSubjectChanged>(()).await;
    watch.until(true).await;
    assert_eq!(probe(&app), PluginStatus::Disabled);
    plugins.set_enabled(ROW, true).await.unwrap();
    probe_becomes(&app, PluginStatus::Active).await;

    // 拉取失败：沿用上次的结果
    *served.lock().unwrap() = None;
    app.context().emit::<FtaiSubjectChanged>(()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(probe(&app), PluginStatus::Active);
    app.shutdown();
}

/// 缓存属于另一个账号：宿主照缓存启用了，账号恢复后发现不是同一个人，先按不可用；拉取失败时一直不可用。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn another_accounts_cache_is_unavailable_until_this_account_is_fetched() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join("plugins");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("availability.json"),
        json!({
            "subject": ["someone-else", null],
            "features": { ROW: { "available": true, "internalOnly": false } },
        })
        .to_string(),
    )
    .unwrap();
    let served: Served = Arc::new(Mutex::new(None));
    let url = start_server(served).await;
    let (app, remote) = start(home.path(), &url, &[]).await;
    let mut watch = Watch::start(remote);
    watch.until(false).await;
    probe_becomes(&app, PluginStatus::Disabled).await;
    app.shutdown();
}

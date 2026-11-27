//! 能力键 `@ftai/browser-extension` 的可用性由宿主层提供：宿主组合提供 `ftai_ext::availability` 的服务，安装说明的强制
//! 开关在宿主层直接生效；有 TS 插件进程时，插件宿主拉到远程结果后写进同一份服务，并经 `tsPlugins.availability` 推给界面。
//!
//! 用宿主真实的组合（`register_plugins` + `composition`，同模型可见文本守卫；要 TS 插件进程时照 src/runtime.rs 在最后追加
//! `ts-plugins` 一行）。可用性服务照 src/runtime.rs 在插件启动之前由 `ftai_host::provide_capability_availability` 提供
//! （不是组合里的核心插件，见 tests/support/composed.rs）。FTAI 服务端换成本机的假服务端，不起插件进程。三处一起看：
//! - 核心插件看到的：服务里这一键的值；
//! - 最终效果：browser 插件注册的是 Chrome 套还是内置套；
//! - 界面看到的：`tsPlugins.availability` 流里这一键（有 TS 插件进程时）。
//!
//! 给插件宿主的配置怎么写不在这里锁，只看上面三处的结果。

#[path = "support/composed.rs"]
mod composed;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use composed::compose_with;
use ftai_agent::remote::ENGINE;
use ftai_ext::FtaiSubjectChanged;
use ftai_ext::availability::CAPABILITY_AVAILABILITY;
use ftai_framework::{App, PluginStatus};
use ftai_plugin_browser::result::definitions;
use ftai_remote::Remote;
use serde_json::{Value, json};
use tokio::sync::mpsc;

/// 能力键：Chrome 扩展自己的包名（渲染进程读的也是这份，见 tests/browser-extension-availability-contract.test.ts）。
fn key() -> String {
    let manifest =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../browser-extension/package.json");
    let manifest: Value = serde_json::from_slice(&std::fs::read(manifest).unwrap()).unwrap();
    manifest["name"].as_str().unwrap().to_owned()
}

/// 假的 FTAI 服务端：答 `/api/v1/desktop/features`（None 时答 500 = 拉取失败），并记下被拉了几次。
#[derive(Clone, Default)]
struct Served {
    answer: Arc<Mutex<Option<Value>>>,
    hits: Arc<AtomicUsize>,
}

impl Served {
    fn new(answer: Option<Value>) -> Served {
        let served = Served::default();
        *served.answer.lock().unwrap() = answer;
        served
    }

    fn set(&self, answer: Option<Value>) {
        *self.answer.lock().unwrap() = answer;
    }
}

/// 服务端下发这一键（`None` = 配置里没有这一键）。
fn features(item: Option<(bool, bool)>) -> Option<Value> {
    let mut features = serde_json::Map::new();
    if let Some((available, internal_only)) = item {
        features.insert(
            key(),
            json!({ "available": available, "internal_only": internal_only }),
        );
    }
    Some(json!({ "features": features }))
}

async fn start_server(served: Served) -> String {
    let app = Router::new()
        .route(
            "/api/v1/desktop/features",
            get(|State(served): State<Served>| async move {
                served.hits.fetch_add(1, Ordering::SeqCst);
                match served.answer.lock().unwrap().clone() {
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

struct Host {
    _root: tempfile::TempDir,
    data_home: PathBuf,
    app: App,
    remote: Arc<Remote>,
}

/// 起一份宿主。`forced` 是安装说明的强制开关；`server` 给了时追加 TS 插件进程那一行（拉远程结果），否则组合里没有它
/// （模型可见文本守卫、命令行宿主那种组合）。`cache` 是事先写好的上次结果。
async fn start(forced: Option<bool>, server: Option<&str>, cache: Option<Value>) -> Host {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().to_path_buf();
    let workspace = base.join("workspace");
    let paths = ftai_host::Paths {
        data_home: base.join("host"),
        ftai_home: base.join("ftai"),
        agents_home: base.join("agents"),
        install: ftai_host::install::Install {
            browser_extension: forced,
            ftai_base_url: server.map(str::to_owned),
            account_base_url: server.map(str::to_owned),
            // 只有给了插件运行时与 Node 时组合才有 TS 插件进程那一行；路径不存在，插件进程拉不起来也不要紧
            plugin_runtime: server.map(|_| base.join("no-runtime")),
            plugin_node: server.map(|_| base.join("no-node")),
            ..Default::default()
        },
    };
    for dir in [&paths.data_home, &paths.agents_home, &workspace] {
        std::fs::create_dir_all(dir).unwrap();
    }
    if let Some(cache) = cache {
        let dir = paths.data_home.join("plugins");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("availability.json"), cache.to_string()).unwrap();
    }
    let extra = match server {
        Some(_) => vec![(
            "ts-plugins",
            ftai_host::ts_plugins(&paths)
                .unwrap()
                .expect("ts-plugins row"),
        )],
        None => Vec::new(),
    };
    let watched: Vec<&'static str> = if server.is_some() {
        vec!["browser", "ts-plugins"]
    } else {
        vec!["browser"]
    };
    let (app, remote, _names) = compose_with(&paths, &workspace, extra).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    for name in watched {
        loop {
            let status = app.settled(name).await.unwrap();
            if status == PluginStatus::Active {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{name} is {status:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    Host {
        _root: root,
        data_home: paths.data_home,
        app,
        remote,
    }
}

fn names_of(set: &[Value]) -> Vec<String> {
    let mut names: Vec<String> = set
        .iter()
        .map(|schema| schema["name"].as_str().unwrap().to_owned())
        .collect();
    names.sort();
    names
}

impl Host {
    /// 宿主层服务里这一键此刻的值；服务不在时为 None。
    fn service(&self) -> Option<bool> {
        self.app
            .context()
            .get(CAPABILITY_AVAILABILITY)
            .map(|service| *service.subscribe(&key()).borrow())
    }

    fn browser_tools(&self) -> Vec<String> {
        let registry = self.app.context().get(ENGINE).unwrap().registry().clone();
        let mut names: Vec<String> = registry
            .view("not-assembled")
            .iter()
            .map(|tool| tool.schema.name.clone())
            .filter(|name| name.starts_with("browser_"))
            .collect();
        names.sort();
        names
    }

    /// 等服务与 browser 插件都到 `available`：服务里是这个值，注册的是对应那一套工具。
    async fn becomes(&self, available: bool) {
        let expected = if available {
            names_of(&definitions().tools.chrome)
        } else {
            names_of(&definitions().tools.builtin)
        };
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if self.service() == Some(available) && self.browser_tools() == expected {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "expected {} = {available}: service = {:?}, browser tools = {:?}",
                key(),
                self.service(),
                self.browser_tools()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn cache(&self) -> Value {
        serde_json::from_slice(
            &std::fs::read(self.data_home.join("plugins").join("availability.json")).unwrap(),
        )
        .unwrap()
    }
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

    /// 等到推来的可用性里这一键是 `expected`（`{ available, internalOnly }`）。
    async fn until(&mut self, expected: Value) {
        let mut last = Value::Null;
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(10), self.frames.recv())
                .await
                .unwrap_or_else(|_| panic!("{} never became {expected}; last pushed {last}", key()))
                .unwrap();
            let frame: Value = serde_json::from_str(&frame).unwrap();
            let item = frame["item"].clone();
            if item[key()] == expected {
                return;
            }
            last = item;
        }
    }
}

/// 等假服务端被拉过（远程结果已落地），再留一点时间让结果生效。
async fn fetched(served: &Served, at_least: usize) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while served.hits.load(Ordering::SeqCst) < at_least {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the features were never fetched"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
}

fn cached(subject: Value, available: bool) -> Value {
    json!({
        "subject": subject,
        "features": { key(): { "available": available, "internalOnly": false } },
    })
}

// ── 没有 TS 插件进程的组合（模型可见文本守卫、命令行宿主）──────────────────────────────────────────────

/// 强制开：没有 TS 插件进程也是可用的，browser 插件注册 Chrome 套。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forced_on_works_without_the_plugin_process() {
    let host = start(Some(true), None, None).await;
    host.becomes(true).await;
    host.app.shutdown();
}

/// 强制关：没有 TS 插件进程时是内置套，服务里是不可用。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forced_off_works_without_the_plugin_process() {
    let host = start(Some(false), None, None).await;
    host.becomes(false).await;
    host.app.shutdown();
}

/// 不强制、也没有 TS 插件进程（没人拉远程结果）：服务照样在，按不可用（fail-closed），内置套。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn following_without_the_plugin_process_is_unavailable() {
    let host = start(None, None, None).await;
    host.becomes(false).await;
    host.app.shutdown();
}

// ── 有 TS 插件进程：远程结果写进宿主层的服务 ──────────────────────────────────────

/// 拉到可用（受众内部）就推给界面、写进宿主层服务、browser 换成 Chrome 套、连同主体写进缓存；运行中关掉、再打开都
/// 当场跟上，不用重启。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_results_follow_while_running() {
    let served = Served::new(features(Some((true, true))));
    let url = start_server(served.clone()).await;
    let host = start(None, Some(&url), None).await;
    let mut watch = Watch::start(host.remote.clone());

    watch
        .until(json!({ "available": true, "internalOnly": true }))
        .await;
    host.becomes(true).await;
    assert_eq!(host.cache()["features"][key()]["available"], true);

    served.set(features(Some((false, true))));
    host.app.context().emit::<FtaiSubjectChanged>(()).await;
    watch
        .until(json!({ "available": false, "internalOnly": true }))
        .await;
    host.becomes(false).await;

    served.set(features(Some((true, false))));
    host.app.context().emit::<FtaiSubjectChanged>(()).await;
    watch
        .until(json!({ "available": true, "internalOnly": false }))
        .await;
    host.becomes(true).await;
    host.app.shutdown();
}

/// 配置里没有这一键 → 流里仍有它、按不可用，宿主层服务也是不可用。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_key_missing_from_the_config_is_unavailable() {
    let served = Served::new(features(None));
    let url = start_server(served.clone()).await;
    let host = start(None, Some(&url), None).await;
    let mut watch = Watch::start(host.remote.clone());
    watch
        .until(json!({ "available": false, "internalOnly": false }))
        .await;
    fetched(&served, 1).await;
    host.becomes(false).await;
    host.app.shutdown();
}

/// 离线（拉取失败）启动，沿用同主体（未登录）上次的结果。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn offline_starts_keep_the_cached_result_of_the_same_subject() {
    let served = Served::new(None);
    let url = start_server(served.clone()).await;
    let host = start(None, Some(&url), Some(cached(Value::Null, true))).await;
    let mut watch = Watch::start(host.remote.clone());
    watch
        .until(json!({ "available": true, "internalOnly": false }))
        .await;
    fetched(&served, 1).await;
    host.becomes(true).await;
    host.app.shutdown();
}

/// 缓存属于另一个账号、还没拉到这个账号的结果 → 不可用；全新数据目录也不可用。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn another_subject_or_no_cache_is_unavailable_until_fetched() {
    for cache in [Some(cached(json!(["someone-else", null]), true)), None] {
        let served = Served::new(None);
        let url = start_server(served.clone()).await;
        let host = start(None, Some(&url), cache).await;
        let mut watch = Watch::start(host.remote.clone());
        watch
            .until(json!({ "available": false, "internalOnly": false }))
            .await;
        fetched(&served, 1).await;
        host.becomes(false).await;
        host.app.shutdown();
    }
}

/// 强制开时不看服务端——服务端说不可用（受众内部）也固定可用，界面看到的 `internalOnly` 为 false；拉取之后仍是固定值。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forced_on_ignores_the_remote_result() {
    let served = Served::new(features(Some((false, true))));
    let url = start_server(served.clone()).await;
    let host = start(Some(true), Some(&url), None).await;
    let mut watch = Watch::start(host.remote.clone());
    watch
        .until(json!({ "available": true, "internalOnly": false }))
        .await;
    fetched(&served, 1).await;
    host.becomes(true).await;
    host.app.context().emit::<FtaiSubjectChanged>(()).await;
    fetched(&served, 2).await;
    host.becomes(true).await;
    host.app.shutdown();
}

/// 强制关时服务端说可用（含内部受众）、缓存里也是可用，仍固定不可用。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forced_off_ignores_the_remote_result() {
    let served = Served::new(features(Some((true, true))));
    let url = start_server(served.clone()).await;
    let host = start(Some(false), Some(&url), Some(cached(Value::Null, true))).await;
    let mut watch = Watch::start(host.remote.clone());
    watch
        .until(json!({ "available": false, "internalOnly": false }))
        .await;
    fetched(&served, 1).await;
    host.becomes(false).await;
    host.app.shutdown();
}

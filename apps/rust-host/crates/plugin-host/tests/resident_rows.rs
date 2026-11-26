//! 常驻行（docs/features/feature-pages.md 的「功能开关」）：「功能与插件」里的一方功能插件常驻，用户的开关只停它的工作部分。
//!
//! 核对：
//!
//! - 用户关掉常驻行：界面一半还在启动图里，绑定的核心插件照常启用、跟随开关（`ftai_ext::switch`），宿主一半（有的话）停用；
//! - 别处改的开关（命令行、插件自己的入口经 `ftai_ext::switch::set`）同样记进 `disabled.json`，插件宿主随之对齐；
//! - 非常驻的行照旧：关掉时两半连同绑定的核心插件一起停用。
//!
//! 不依赖 node 与插件运行时的构建产物：插件进程起不来也不要紧，这里只看清单、启动图与核心插件的状态。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::remote::EngineConfig;
use ftai_ext::switch::{FEATURE_SWITCHES, FeatureSwitches};
use ftai_framework::{App, PluginSpec, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_host::{CLIENT_PLUGINS, ClientPlugins, SWITCHES, Switches, TS_PLUGINS, TsPlugins};
use ftai_remote::REMOTE;
use serde_json::{Value, json};

const RESIDENT: &str = "@ftai/plugin-resident";
const PLAIN: &str = "@ftai/plugin-plain";

struct Host {
    app: App,
    plugins: Arc<TsPlugins>,
    client: Arc<ClientPlugins>,
    switches: Arc<Switches>,
}

fn write_bundled(home: &Path, name: &str) -> PathBuf {
    let dir = home.join("bundled").join(name.trim_start_matches("@ftai/"));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("package.json"),
        json!({ "name": name, "ftai": { "client": { "entry": "./client.js" } } }).to_string(),
    )
    .unwrap();
    std::fs::write(dir.join("client.js"), "").unwrap();
    dir
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// 什么都不做的核心插件，只看它启没启用。
fn core(name: &'static str) -> PluginSpec {
    PluginSpec::new(name, |_ctx, (): ()| async { Ok(()) })
}

async fn eventually(mut check: impl FnMut() -> bool) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    check()
}

/// 一个常驻行（绑 `resident-core`）与一个非常驻的行（绑 `plain-core`），带用户插件目录与宿主提供的开关。
async fn host(home: &Path) -> Host {
    let runner = home.join("dummy-runner.js");
    std::fs::write(&runner, "process.exit(0)\n").unwrap();
    let workspace = home.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let packages = home.join("plugins");
    std::fs::create_dir_all(&packages).unwrap();
    let engine = EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: workspace,
        http: ftai_llm::http_client().unwrap(),
    };
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(ftai_remote::Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    let client = Arc::new(ClientPlugins::default());
    app.context()
        .provide(CLIENT_PLUGINS, client.clone())
        .unwrap();
    let switches = Switches::open(
        &packages,
        &[(RESIDENT.to_owned(), vec!["resident-core".to_owned()])],
    );
    app.context()
        .provide(
            FEATURE_SWITCHES,
            switches.clone() as Arc<dyn FeatureSwitches>,
        )
        .unwrap();
    app.context().provide(SWITCHES, switches.clone()).unwrap();
    app.register(ftai_agent::remote::plugin(engine)).unwrap();
    app.register(ftai_agent::jobs::plugin()).unwrap();
    app.register(ftai_agent::jobs::tools::plugin()).unwrap();
    app.register(ftai_agent::shell::plugin()).unwrap();
    app.register(core("resident-core")).unwrap();
    app.register(core("plain-core")).unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();
    let config = json!({
        "node": "node",
        "runner": path_text(&runner),
        "plugins": [],
        "bundled": [
            { "dir": path_text(&write_bundled(home, RESIDENT)), "core": ["resident-core"], "resident": true },
            { "dir": path_text(&write_bundled(home, PLAIN)), "core": ["plain-core"] },
        ],
        "packages": {
            "dir": path_text(&packages),
            "pnpm": path_text(&home.join("pnpm.mjs")),
            "shims": path_text(&home.join("shims")),
            "registry": "https://registry.npmjs.org/",
            "appRows": ["@ftai/client-app"],
        },
    });
    let rows = [
        ("agent", Value::Null),
        ("jobs", Value::Null),
        ("tool-jobs", Value::Null),
        ("tool-bash", Value::Null),
        ("resident-core", Value::Null),
        ("plain-core", Value::Null),
        ("ts-plugins", config),
    ];
    app.compose(&rows).unwrap();
    // 依赖前面几行异步提供的服务，刚组合时可能还报 Waiting
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while app.settled("ts-plugins").await.unwrap() == PluginStatus::Waiting
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(app.status("ts-plugins"), Some(PluginStatus::Active));
    let plugins = app.context().get(TS_PLUGINS).unwrap();
    Host {
        app,
        plugins,
        client,
        switches,
    }
}

impl Host {
    fn in_graph(&self, name: &str) -> bool {
        self.client
            .graph()
            .is_some_and(|graph| graph.rows.iter().any(|row| row.id == name))
    }

    fn disabled(&self, name: &str) -> bool {
        self.plugins
            .plugins()
            .iter()
            .find(|plugin| plugin.name == name)
            .unwrap()
            .disabled
    }

    fn core_active(&self, name: &str) -> bool {
        self.app.status(name) == Some(PluginStatus::Active)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn 关掉常驻行只停工作部分_界面一半与核心插件照常() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path()).await;
    let follower = host.switches.subscribe("resident-core").unwrap();
    assert!(*follower.borrow());
    assert!(host.in_graph(RESIDENT));

    host.plugins.set_enabled(RESIDENT, false).await.unwrap();
    assert!(host.disabled(RESIDENT), "宿主一半随开关停用");
    assert!(
        host.in_graph(RESIDENT),
        "界面一半还在：入口与关闭页由它的注册画"
    );
    assert!(
        host.core_active("resident-core"),
        "核心插件常驻，自己跟随开关"
    );
    assert!(!*follower.borrow());
    let saved = std::fs::read_to_string(home.path().join("plugins/disabled.json")).unwrap();
    assert!(saved.contains(RESIDENT), "{saved}");

    host.plugins.set_enabled(RESIDENT, true).await.unwrap();
    assert!(!host.disabled(RESIDENT));
    assert!(*follower.borrow());
    drop(host.app);
}

#[tokio::test(flavor = "multi_thread")]
async fn 别处改的开关同样记下_插件宿主随之对齐() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path()).await;
    // 命令行或插件自己的入口（远程控制的 turnOn / turnOff）经扩展点改
    host.switches.set("resident-core", false).unwrap();
    assert!(eventually(|| host.disabled(RESIDENT)).await);
    assert!(host.in_graph(RESIDENT));
    host.switches.set("resident-core", true).unwrap();
    assert!(eventually(|| !host.disabled(RESIDENT)).await);
    drop(host.app);
}

#[tokio::test(flavor = "multi_thread")]
async fn 非常驻的行照旧整行停用() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path()).await;
    assert!(host.in_graph(PLAIN) && host.core_active("plain-core"));
    host.plugins.set_enabled(PLAIN, false).await.unwrap();
    assert!(host.disabled(PLAIN));
    assert!(!host.in_graph(PLAIN));
    assert!(!host.core_active("plain-core"));
    host.plugins.set_enabled(PLAIN, true).await.unwrap();
    assert!(host.in_graph(PLAIN) && host.core_active("plain-core"));
    drop(host.app);
}

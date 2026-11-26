//! 随应用分发的一方插件可以声明「默认停用」（`BundledPlugin::defaultDisabled`）。
//!
//! 电脑操控这类插件装好之后默认是关的：功能在「功能与插件」页里，用户自己打开。
//! 这里核对三件事：
//!
//! - 声明了 `defaultDisabled` 的包，交到插件进程的清单里就是 `disabled`；
//! - 没声明时照常启用，别把所有一方插件都关了；
//! - `alwaysOn` 的必达通道压过 `defaultDisabled`，用户也不能关；
//! - 用户装过插件（插件目录存在）时，`disabled.json` 的覆盖逻辑不能把默认停用抹掉。
//!
//! 不依赖 node 与插件运行时的构建产物：这里只看交给插件进程的清单，进程起不来也不要紧，
//! 所以没有「找不到 node 就跳过」的分支——跳过就等于没测。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::remote::EngineConfig;
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_host::{TS_PLUGINS, TsPlugin, TsPlugins};
use ftai_remote::REMOTE;
use serde_json::{Value, json};

/// 被默认停用的那个包（电脑操控）。
const NAME: &str = "@ftai/plugin-computer-use";

struct Host {
    app: App,
    plugins: Arc<TsPlugins>,
}

/// 写一个只有界面一半的插件包：主机一半不存在，但仍是一条合法的随应用分发记录。
fn write_bundled(home: &Path, name: &str) -> PathBuf {
    let slug: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let dir = home.join("bundled").join(slug);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("package.json"),
        json!({
            "name": name,
            "ftai": { "client": { "entry": "./client.js" } },
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(dir.join("client.js"), "").unwrap();
    dir
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn provide_routes(app: &App) {
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
}

/// 等一行插件的状态稳定下来（依赖前面某行异步提供的服务的，刚激活时可能还报 Waiting）。
async fn active(app: &App, name: &str) -> PluginStatus {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let status = app.settled(name).await.unwrap();
        if status != PluginStatus::Waiting || tokio::time::Instant::now() >= deadline {
            return status;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// 组合一个宿主：真的 Agent 核心与 TS 插件通道，`bundled` 是随应用分发的插件记录，
/// `packages` 给出时带上用户插件目录。
async fn host(home: &Path, bundled: Value, packages: Option<Value>) -> Host {
    let runner = home.join("dummy-runner.js");
    std::fs::write(&runner, "process.exit(0)\n").unwrap();
    let workspace = home.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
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
    provide_routes(&app);
    app.register(ftai_agent::remote::plugin(engine)).unwrap();
    app.register(ftai_agent::jobs::plugin()).unwrap();
    app.register(ftai_agent::jobs::tools::plugin()).unwrap();
    app.register(ftai_agent::shell::plugin()).unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();

    let mut config = json!({
        "node": "node",
        "runner": path_text(&runner),
        "plugins": [],
        "bundled": bundled,
    });
    if let Some(packages) = packages {
        config
            .as_object_mut()
            .unwrap()
            .insert("packages".into(), packages);
    }
    let rows = [
        ("agent", Value::Null),
        ("jobs", Value::Null),
        ("tool-jobs", Value::Null),
        ("tool-bash", Value::Null),
        ("ts-plugins", config),
    ];
    app.compose(&rows).unwrap();
    assert_eq!(active(&app, "ts-plugins").await, PluginStatus::Active);
    let plugins = app.context().get(TS_PLUGINS).unwrap();
    Host { app, plugins }
}

fn find<'a>(plugins: &'a [TsPlugin], name: &str) -> &'a TsPlugin {
    plugins
        .iter()
        .find(|plugin| plugin.name == name)
        .unwrap_or_else(|| panic!("清单里没有 {name}：{plugins:?}"))
}

#[tokio::test(flavor = "multi_thread")]
async fn 声明了默认停用的插件交到插件进程时就是停用的() {
    let home = tempfile::tempdir().unwrap();
    let dir = write_bundled(home.path(), NAME);
    let host = host(
        home.path(),
        json!([{ "dir": path_text(&dir), "defaultDisabled": true }]),
        None,
    )
    .await;
    assert!(
        find(&host.plugins.plugins(), NAME).disabled,
        "装好就应该关着，等用户自己打开"
    );
    drop(host.app);
}

#[tokio::test(flavor = "multi_thread")]
async fn 没声明默认停用的插件照常启用() {
    let home = tempfile::tempdir().unwrap();
    let plain = write_bundled(home.path(), NAME);
    let quiet = write_bundled(home.path(), "@ftai/plugin-quiet");
    // 放一个声明了默认停用的进来做对照：否则「照常启用」在什么都没实现时也成立。
    let host = host(
        home.path(),
        json!([
            { "dir": path_text(&plain) },
            { "dir": path_text(&quiet), "defaultDisabled": true },
        ]),
        None,
    )
    .await;
    let plugins = host.plugins.plugins();
    assert!(!find(&plugins, NAME).disabled);
    assert!(
        find(&plugins, "@ftai/plugin-quiet").disabled,
        "同一次组合里声明了默认停用的要停用，没声明的照常启用"
    );
    drop(host.app);
}

#[tokio::test(flavor = "multi_thread")]
async fn 必达通道压过默认停用() {
    let home = tempfile::tempdir().unwrap();
    let always = write_bundled(home.path(), NAME);
    let ordinary = write_bundled(home.path(), "@ftai/plugin-quiet");
    let host = host(
        home.path(),
        json!([
            {
                "dir": path_text(&always),
                "defaultDisabled": true,
                "alwaysOn": true,
            },
            // 对照：同样声明了默认停用，但没有必达通道。
            { "dir": path_text(&ordinary), "defaultDisabled": true },
        ]),
        None,
    )
    .await;
    let plugins = host.plugins.plugins();
    assert!(
        !find(&plugins, NAME).disabled,
        "必达通道不允许关闭，默认停用也不能关它"
    );
    assert!(
        find(&plugins, "@ftai/plugin-quiet").disabled,
        "没有必达通道的照旧按默认停用处理"
    );
    drop(host.app);
}

/// 用户装过插件时，清单按插件目录重新过一遍（`disabled.json` 的覆盖在这一步）。
/// 默认停用是「出厂状态」，不是用户开关：用户没在 `disabled.json` 里写过，就等于没打开过。
#[tokio::test(flavor = "multi_thread")]
async fn 用户插件目录存在时默认停用仍然生效() {
    let home = tempfile::tempdir().unwrap();
    let dir = write_bundled(home.path(), NAME);
    let packages = home.path().join("packages");
    std::fs::create_dir_all(&packages).unwrap();
    let host = host(
        home.path(),
        json!([{ "dir": path_text(&dir), "defaultDisabled": true }]),
        Some(json!({
            "dir": path_text(&packages),
            "pnpm": path_text(&home.path().join("pnpm.mjs")),
            "shims": path_text(&home.path().join("shims")),
            "registry": "https://registry.npmjs.org/",
            "appRows": ["@ftai/client-app"],
        })),
    )
    .await;
    assert!(
        find(&host.plugins.plugins(), NAME).disabled,
        "插件目录的停用清单是空的，不能把出厂默认的停用抹掉"
    );
    drop(host.app);
}

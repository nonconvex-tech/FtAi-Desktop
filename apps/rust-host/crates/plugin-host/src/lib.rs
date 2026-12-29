//! TS 插件进程（docs/architecture.md 的「TS 插件进程」与「跨进程的扩展点」）。
//!
//! 桌面端主进程替宿主起 `@ftai/plugin-runtime` 的进程（[`runtime`]），一方插件与用户装的插件各一个（[`worker`]），外部应用另有自己的
//! （[`apps`]）。宿主让它们加载 TS 插件，再把插件的注册与监听接进插件框架：
//!
//! - 宿主服务（扩展点表的 `services!`）：插件进程的 `service.call` 经表生成的分派交给提供方；声明式注册（工具、提示词段、
//!   按 agent 收起工具）就地生效，插件工具的执行与插件 remote 的调用经注册时留下的回调（`callback`，流式的逐条经
//!   `callback.item` 回来，宿主不再等时发 `callback.cancel`）回到插件进程；流式方法（`stream`）由插件发起，宿主逐条以
//!   `service.item` 送回、送完后答复，插件不再要时发 `service.cancel`，宿主丢掉它（进程退出时也是）；服务的提供方出现、撤销时
//!   通知插件进程（`service.state`），插件进程里的同名服务随之提供、撤销；
//! - 监听宿主的扩展点：瀑布是带嵌套 `next` 的请求/应答，超时或进程不在时按拒绝；等待类是请求/应答；观察类是单向通知。
//!
//! 每个插件进程是一个作用域，它的每项注册是其中的子作用域：进程退出时整棵撤销，正在等待的拦截按拒绝回到 Agent 循环，
//! 随后按退避重启进程、重新激活插件，进行中的会话与别的插件进程照常继续。

mod api;
mod apps;
mod availability;
mod capability_keys;
pub mod client;
pub mod credentials;
mod data_dir;
mod dev;
mod ftshare;
mod listener_clock;
mod loader;
mod market;
mod message_feeds;
mod packages;
pub mod peer;
mod profiles;
mod pull;
mod registry;
pub mod runtime;
mod storage;
mod switches;
mod trust;
mod web;
mod worker;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::task::Poll;
use std::time::Duration;

pub use availability::{FeatureAvailability, cached_unavailable};
pub use capability_keys::{CAPABILITY_KEYS, CapabilityKeys};
pub use client::{CLIENT_PLUGINS, ClientGraph, ClientPlugins, ClientRow, PluginUi};
use ftai_agent::projection::PluginProcess;
use ftai_agent::registry::{HeldHooks, TOOLS};
use ftai_agent::remote::ENGINE;
use ftai_ext::{
    ApiError, CAPABILITY_NOT_DECLARED, Callback, Caller, Capabilities, Capability, Dispatched,
    Event, FS_WATCH_API, FTAI_ACCOUNT_API, FTAI_MCP_API, FTAI_NETWORK_API, FTAI_PACKS_API,
    FTSHARE_API, FailClosed, FsWatchApi, FtaiAccountApi, FtaiMcpApi, FtaiNetworkApi, FtaiPacksApi,
    FtshareApi, Invocation, LLM_API, LlmAdaptersUpdated, LlmApi, MESSAGE_FEED_REGISTRY_API,
    MessageFeedRegistryApi, MethodKind, PLUGIN_REMOTE_API, PluginRemoteApi, PointVisitor,
    Registration, SESSION_LOG_API, SESSION_PERSISTENCE_API, SESSIONS_API, SYSTEM_PROMPT_API,
    SessionLogApi, SessionPersistenceApi, SessionsApi, StreamCallback, SystemPromptApi, TOOLS_API,
    ToolsApi, Waterfall,
};
use ftai_framework::{
    Context, PLUGINS, PluginSpec, PluginStatus, Plugins, ServiceKey, SessionFilter,
};
use ftai_llm::routes::LLM;
use ftai_plugin_credentials_keyring::{CREDENTIALS, PLUGIN_CREDENTIALS, process_environment};
use ftai_plugin_ftai_account::FTAI_ACCOUNT;
use ftai_plugin_mcp::FTAI_MCP;
use ftai_plugin_network::FTAI_NETWORK;
use ftai_plugin_packages::HostRow;
use ftai_plugin_packs::FTAI_PACKS;
use ftai_remote::{ErrorCategory, REMOTE, RemoteError};
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use futures::{FutureExt, Stream, StreamExt};
pub use market::{
    MarketCategory, MarketLocalized, MarketOrigin, MarketPlugin, MarketStatus, MarketVersion,
    PluginMarket, PublishedPlugin,
};
pub use packages::{
    BatchInstallFailure, BatchInstallResult, PackagesConfig, SetEnabledError, disabled_rows,
    disabled_rows_with_defaults,
};
use parking_lot::Mutex;
use peer::{Handling, Peer, PeerError};
pub use registry::PluginRegistry;
use runtime::Role;
pub use runtime::{RUNTIME_PROCESSES, RuntimeProcesses};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
pub use storage::{PluginStorage, StorageOwner};
pub use switches::{SWITCHES, Switches};
use tokio::sync::{Notify, mpsc, oneshot, watch};
pub use trust::{GrantAnswer, GrantRequest, PluginGrant, PluginTrust};
pub use web::{HostPattern, PLUGIN_WEB, PluginWeb, Upstream, is_loopback_host, split_authority};
use worker::Worker;

/// 拦截类调用等 TS 监听者的上限，超时按拒绝。
const WATERFALL_TIMEOUT: Duration = Duration::from_secs(60);
/// 等待类调用的上限，超时视为监听者已返回。
const WAIT_TIMEOUT: Duration = Duration::from_secs(30);
/// 激活全部插件的上限。
const ACTIVATE_TIMEOUT: Duration = Duration::from_secs(60);
/// 停用一个插件时等它收尾（撤销作用域、停掉自己起的进程）最多多久；到时宿主照常往下走，插件的收尾在插件进程里接着跑。
/// 卸载在这之后才删包、删目录（packages.rs 的 `tsPlugins.uninstall`）。产品约束，见 docs/plugins/index.md。
const STOP_TIMEOUT: Duration = Duration::from_secs(20);
/// 一个 TS 插件：包的后端入口与它的配置（配置在 TS 进程里按插件自己的 schema 校验），以及界面一半。
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TsPlugin {
    pub name: String,
    /// 后端入口模块的绝对路径；只有界面一半的插件没有，不交给插件进程。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(default)]
    pub config: Value,
    /// 同一个包里再加载的插件（`ftai.plugins`）：身份都算这个插件，一起加载、一起撤销。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rows: Vec<HostRow>,
    /// 一方插件（随应用分发的非核心插件）：只有它能调用扩展点表里标为内部的服务。
    #[serde(default)]
    pub first_party: bool,
    /// 插件声明的能力（`ftai.capabilities`，docs/plugins/capabilities.md）：宿主按它放行接口；也交给插件进程，注册时
    /// 据此提前报错。契约早于 2.3.0 的插件不用声明，为 None，当作全部能力。
    #[serde(default)]
    pub capabilities: Option<Capabilities>,
    /// 停用的插件：插件进程知道它、不加载它的宿主一半，启用时再加载。常驻行（[`TsPlugin::resident`]）用户关掉或远程停用时都是，
    /// 其余行停用时连界面一半与绑定的核心插件一起停（[`TsPlugin::present`]）。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
    /// 装在插件目录里的插件的版本，插件页显示。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// 界面一半与「功能」页的显示信息（[`client`]），不交给插件进程。
    #[serde(skip)]
    pub ui: PluginUi,
    /// 绑在这一行上的核心插件（组合名）：这一行在时启用、不在时停用（[`TsPlugin::present`]，[`BundledPlugin::core`]）。
    #[serde(skip)]
    pub core: Vec<String>,
    /// 必达通道（更新、公告），不允许关闭。
    #[serde(skip)]
    pub always_on: bool,
    /// 受远程开关管控的行（[`BundledPlugin::gated`]）。
    #[serde(skip)]
    pub gated: bool,
    /// 受管控行要求已登录 FtAi 账号（[`BundledPlugin::requires_account`]）。
    #[serde(skip)]
    pub requires_account: bool,
    /// 常驻的一方功能（[`BundledPlugin::resident`]）：用户的开关只停它的工作部分，界面一半与核心插件照常。
    #[serde(skip)]
    pub resident: bool,
    /// 远程停用着：整行撤下，与用户的开关无关。
    #[serde(skip)]
    pub withdrawn: bool,
}

impl TsPlugin {
    /// 这一行在不在：在时界面一半进启动图、绑定的核心插件启用。常驻行只在远程停用时不在；其余行停用就不在。
    pub fn present(&self) -> bool {
        if self.resident {
            !self.withdrawn
        } else {
            !self.disabled && !self.withdrawn
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 宿主旁边的命令行 `ftai`：交给插件进程，插件经 `ctx.localInstall.cli` 拿到。
    #[serde(default)]
    pub cli: Option<String>,
    /// 直接给出入口的插件（测试用）。
    #[serde(default)]
    pub plugins: Vec<TsPlugin>,
    /// 随应用分发的一方插件，后端入口照包里的 `ftai.host`。
    #[serde(default)]
    pub bundled: Vec<BundledPlugin>,
    /// 用户安装插件的插件目录；给出时宿主按它加载装着的插件，并在宿主协议上提供插件管理（[`packages`]）。
    #[serde(default)]
    pub packages: Option<PackagesConfig>,
    /// 定时重算界面插件的启动图（开发版：界面一半重建后页面就地换上）；打包版的产物不会变，不必。
    #[serde(default)]
    pub watch_client: bool,
}

/// 开发版重算启动图的间隔（同 0.12 的 `client-hmr` 的轮询间隔）。
const CLIENT_WATCH_INTERVAL: Duration = Duration::from_millis(500);

/// 随应用分发的一方插件：包目录（打包后在插件运行时目录的 `node_modules/` 下）与它的配置。
#[derive(Debug, Clone, Deserialize)]
pub struct BundledPlugin {
    pub dir: PathBuf,
    #[serde(default)]
    pub config: Value,
    /// 0.12 组合包里这个插件的行 id：沿用用户在 0.12「功能」页的开关（[`PackagesConfig::profile_home`]）。
    #[serde(default, rename = "legacyRow")]
    pub legacy_row: Option<String>,
    /// 后端是核心插件的功能（如远程控制）：它们的组合名。「功能」页关掉这一行时一起停用，宿主启动时这一行是停用的就不启用
    /// 它们；插件自己不用处理开关。
    #[serde(default)]
    pub core: Vec<String>,
    /// 必达通道：宿主拒绝关闭，`disabled.json` 里记着也不算。
    #[serde(default, rename = "alwaysOn")]
    pub always_on: bool,
    /// 受远程开关管控（[`availability`]）：服务端说不可用时整行停用，与用户的开关记录分开。
    #[serde(default)]
    pub gated: bool,
    /// 受管控行仅在已登录 FtAi 账号时可用，未登录时整行按不可用撤下。
    #[serde(default, rename = "requiresAccount")]
    pub requires_account: bool,
    /// 出厂默认停用：装好之后先关着，等用户在「功能与插件」页自己打开。`alwaysOn` 压过它。
    #[serde(default, rename = "defaultDisabled")]
    pub default_disabled: bool,
    /// 常驻的一方功能：开关只停工作部分——宿主一半（有的话）与核心插件里跟随开关的
    /// 部分（[`ftai_ext::switch`]），界面一半与 `core` 照常，只在远程停用时撤下。
    #[serde(default)]
    pub resident: bool,
}

impl BundledPlugin {
    /// 读包里的 package.json，得出插件；读不到、两半都没有或写错时记为加载失败（名字取目录名），不连累其余插件。
    fn resolve(&self) -> Result<TsPlugin, LoadFailure> {
        // 读不出 package.json 时按包目录还原包名：`node_modules/@scope/<名>` 带上 scope，一方插件的名字照样保留
        // （插件目录与 profile 里同名的包不装、不加载，[`packages`]）
        let file_name = |path: &std::path::Path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        };
        let fallback = match (
            self.dir
                .parent()
                .and_then(file_name)
                .filter(|scope| scope.starts_with('@')),
            file_name(&self.dir),
        ) {
            (Some(scope), Some(name)) => Some(format!("{scope}/{name}")),
            (_, name) => name,
        };
        let manifest = std::fs::read(self.dir.join("package.json"))
            .map_err(anyhow::Error::from)
            .and_then(|bytes| Ok(serde_json::from_slice::<Value>(&bytes)?));
        let resolved = manifest.and_then(|manifest| {
            let entry = ftai_plugin_packages::host_entry(&self.dir, &manifest)?;
            let rows = ftai_plugin_packages::host_rows(&self.dir, &manifest)?;
            let ui = PluginUi::read(&self.dir, &manifest)?;
            let capabilities = ftai_plugin_packages::declared_capabilities(&manifest)
                .map_err(|reason| anyhow::anyhow!("{reason}"))?;
            anyhow::ensure!(
                entry.is_some() || ui.client.is_some(),
                "package.json has neither ftai.host nor ftai.client"
            );
            let name = manifest
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("package.json has no name"))?;
            Ok((name.to_owned(), entry, rows, ui, capabilities))
        });
        match resolved {
            Ok((name, entry, rows, ui, capabilities)) => Ok(TsPlugin {
                name,
                entry: entry.map(|entry| entry.to_string_lossy().into_owned()),
                config: self.config.clone(),
                rows,
                first_party: true,
                capabilities,
                // 出厂默认停用：装好之后先关着。必达通道压过它。
                disabled: self.default_disabled && !self.always_on,
                version: None,
                ui,
                core: self.core.clone(),
                always_on: self.always_on,
                gated: self.gated,
                requires_account: self.requires_account,
                resident: self.resident,
                withdrawn: false,
            }),
            Err(error) => Err(LoadFailure {
                name: fallback.unwrap_or_default(),
                code: "load_failed".into(),
                message: format!("{}: {error:#}", self.dir.display()),
                service: None,
                replacement: None,
                rows: None,
            }),
        }
    }
}

/// 一个插件加载失败（插件进程报告）：稳定的错误码与参数，插件页据此翻译。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoadFailure {
    pub name: String,
    /// `service_unavailable`：依赖了 SDK 不提供的服务；`load_failed`：其余加载错误；再核对没通过的同安装门禁的拒绝
    /// （`plugin_unsupported`、`plugin_incompatible`、`plugin_client_unavailable` 等）。
    pub code: String,
    /// 给日志看的说明。
    pub message: String,
    /// `service_unavailable` 时缺的服务。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    /// 对照表里的替代或由谁提供。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement: Option<String>,
    /// `plugin_client_unavailable` 时界面一半引用、本产品组合不提供的行（如 `@ftai/client-vue`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Activated {
    #[serde(default)]
    failed: Vec<LoadFailure>,
}

/// `activate` 里的一个插件：清单加上它的数据目录与缓存目录（[`data_dir`]）。目录在这里定，插件进程不自己拼路径。
#[derive(Serialize)]
struct Activating<'a> {
    #[serde(flatten)]
    plugin: &'a TsPlugin,
    #[serde(rename = "dataDir")]
    data_dir: PathBuf,
    #[serde(rename = "cacheDir")]
    cache_dir: PathBuf,
}

/// 插件进程自己发起的重新加载（配置改了）的结果：宿主不是发起方，要它告诉才知道，插件页才显示得了失败。
#[derive(Deserialize)]
struct PluginLoaded {
    name: String,
    #[serde(default)]
    failure: Option<LoadFailure>,
}

/// `ctx.appExit` 的退出码。
#[derive(Deserialize)]
struct AppExit {
    code: i32,
}

/// `subprocess.started`、`subprocess.ended`：插件经 `ctx.subprocess` 起的进程树，与整棵树都退出了。
#[derive(Deserialize)]
struct Subprocess {
    pid: u32,
}

/// `web.listening`：插件进程里那台 `node:http` 开始监听（见 [`web`]）。
#[derive(Deserialize)]
struct WebListening {
    port: u16,
    secret: String,
}

pub const TS_PLUGINS: ServiceKey<TsPlugins> = ServiceKey::new("tsPlugins");

/// 应用进程（[`apps`]）的入口：插件的启动结果与退出请求报给它。别的插件进程没有入口，插件要退出时只记日志，不关用户的应用。
pub trait AppEntry: Send + Sync {
    /// 插件全部激活完了；`failed` 是没加载起来的插件。
    fn started(&self, failed: &[LoadFailure]);
    /// 插件调了 `ctx.appExit`。
    fn exit(&self, code: i32);
}

/// 全部 TS 插件与跑它们的两个进程。
pub struct TsPlugins {
    /// 一方插件的进程。
    first: Arc<Worker>,
    /// 用户装的插件的进程：有启用着的才起。
    third: Arc<Worker>,
    /// 装着的插件；每次（重新）拉起进程时按它激活。
    plugins: Mutex<Vec<TsPlugin>>,
    /// 宿主启动或装卸时再核对没通过、没交给插件进程的已装插件。
    skipped: Mutex<Vec<LoadFailure>>,
    /// 界面插件的启动图；宿主没提供时（测试）不给出。
    client: Option<Arc<ClientPlugins>>,
    /// 正在卸载的插件：界面一半已撤出启动图，包可能已删、清单还没更新（[`TsPlugins::withdraw_client`]）。
    leaving: Mutex<HashSet<String>>,
    /// 正在安装或升级：已装插件的行沿用已给出的（[`TsPlugins::hold_client`]）。
    holding: AtomicBool,
    /// 插件目录（用户安装的插件与开关记录）；宿主没给插件目录时为 None，不能开关插件。
    packages: Option<Arc<packages::Packages>>,
    /// 启停绑在行上的核心插件（框架在根上下文上提供）。
    core: Option<Arc<Plugins>>,
    /// 受管控行与宿主登记的能力键的远程可用性（[`availability`]），每项一个；没有插件目录时为空。强制开关已盖在上面。
    availability: watch::Sender<availability::Availability>,
    /// 宿主登记的能力键（[`capability_keys`]）：远程结果写进这一份给核心插件跟随。宿主没提供时（测试）为 None。
    capability_keys: Option<Arc<CapabilityKeys>>,
    /// 「插件权限」：插件进程桥合并代答审批的结论时查授权。应用进程不用它：命令行装的插件声明了就算授权。
    trust: Option<Arc<trust::Trust>>,
    /// 开发插件目录（[`dev`]）：接在清单后面。没有插件目录时没有。
    dev: Option<Arc<dev::DevPlugins>>,
    /// 插件清单换了就加一（装卸、开发插件进出、隔离、行的状态变了）：插件页据此重读列表，Agent 在对话里装的插件也及时出现。
    list_revision: watch::Sender<u64>,
}

impl TsPlugins {
    /// 这个插件的宿主一半跑在哪个进程里；没有后端的没有。
    fn worker_of(&self, name: &str) -> Option<&Arc<Worker>> {
        let plugins = self.plugins.lock();
        let plugin = plugins
            .iter()
            .find(|plugin| plugin.name == name && plugin.entry.is_some())?;
        Some(if plugin.first_party {
            &self.first
        } else {
            &self.third
        })
    }

    /// 交给这个角色的进程的插件（含停用的）；只有界面一半的不交。
    fn hosted_by(&self, role: Role) -> Vec<TsPlugin> {
        self.plugins
            .lock()
            .iter()
            .filter(|plugin| plugin.entry.is_some())
            .filter(|plugin| plugin.first_party == (role == Role::FirstParty))
            .cloned()
            .collect()
    }

    /// 清单或开关变了：两个进程各自还有没有插件要跑。
    fn refresh_wanted(&self) {
        for worker in [&self.first, &self.third] {
            let hosted = self.hosted_by(worker.role);
            worker.set_wanted(hosted.iter().any(|plugin| !plugin.disabled));
        }
    }

    /// 这一代插件进程失败了（激活失败或崩溃）：带着开发插件时隔离它们、从清单里拿掉，下一代不带（[`dev`] 的隔离）。
    fn quarantine_dev(&self, error: &anyhow::Error) {
        let Some(dev) = &self.dev else { return };
        let Some((names, reason)) = dev.quarantine_loaded(&format!("{error:#}")) else {
            return;
        };
        tracing::warn!(
            plugins = ?names,
            "ts plugin process failed while plugins under development were loaded; they are quarantined"
        );
        self.plugins
            .lock()
            .retain(|plugin| !names.contains(&plugin.name));
        self.skipped.lock().extend(
            names
                .iter()
                .map(|name| dev::failure(name, dev::QUARANTINED, reason.clone())),
        );
        self.refresh_wanted();
        self.publish_client();
        self.list_changed();
    }

    /// 清单里有东西变了（多了少了、开没开、加载失败没有），请界面重读。
    pub(crate) fn list_changed(&self) {
        self.list_revision.send_modify(|revision| *revision += 1);
    }

    /// 插件清单变化的修订号，订阅时先给当前的。
    pub(crate) fn list_changes(&self) -> watch::Receiver<u64> {
        self.list_revision.subscribe()
    }

    /// 加载失败的插件：再核对没通过的、当前进程里加载失败的，以及绑定的核心插件没起来的（启用着的行）。
    pub fn failures(&self) -> Vec<LoadFailure> {
        let mut failures = self.skipped.lock().clone();
        for worker in [&self.first, &self.third] {
            failures.extend(worker.failures.lock().iter().cloned());
        }
        if let Some(core) = &self.core {
            for plugin in self.plugins.lock().iter() {
                // 绑定的核心插件在这一行在的时候启用（常驻行用户关上时也在）
                if !plugin.present() {
                    continue;
                }
                let failed = plugin.core.iter().find_map(|name| match core.status(name) {
                    Some(PluginStatus::Failed(message)) => Some((name, message)),
                    _ => None,
                });
                if let Some((name, message)) = failed {
                    failures.push(LoadFailure {
                        name: plugin.name.clone(),
                        code: "core_failed".into(),
                        message: format!("core plugin `{name}`: {message}"),
                        service: None,
                        replacement: None,
                        rows: None,
                    });
                }
            }
        }
        failures
    }

    /// 交给插件进程的插件（含停用的）。
    pub fn plugins(&self) -> Vec<TsPlugin> {
        self.plugins.lock().clone()
    }

    /// 应用退出：请两个插件进程收尾，随后撤销作用域时结束它们。
    pub async fn exit(&self) {
        tokio::join!(self.first.exit(), self.third.exit());
    }

    /// 按插件清单重算界面插件的启动图，正在卸载的不算。
    fn publish_client(&self) {
        if let Some(client) = &self.client {
            // 两把锁拿到给出图为止：撤出一行（`withdraw_client`）返回之后，不会再有按撤出之前算的图晚到
            let leaving = self.leaving.lock();
            let plugins = self.plugins.lock();
            let rows = plugins
                .iter()
                .filter(|plugin| !leaving.contains(&plugin.name));
            if self.holding.load(Ordering::Acquire) {
                client.publish_keeping_installed(rows);
            } else {
                client.publish_plugins(rows);
            }
        }
    }

    /// 安装或升级期间留住已装插件在启动图里的行：pnpm 替换文件时重算的图（开发版的定时重算、别的插件开关）都沿用已给出的
    /// 版本，正在运行的界面一半不动，页面不会按 `rev=missing` 去取。不撤出：撤出的话升级期间插件的界面会消失。按旧版本来取
    /// 的拿不到新内容（[`ClientPlugins::file`]）。守卫放下时（换完插件进程、失败或调用被取消）图照清单与文件重算：产物真的
    /// 缺了仍是 `missing`。
    fn hold_client(&self) -> ClientHeld<'_> {
        self.holding.store(true, Ordering::Release);
        ClientHeld { service: self }
    }

    /// 卸载前把插件的界面一半撤出启动图：包删掉之后、清单更新之前重算的图（开发版的定时重算、别的插件开关）都不带它，
    /// 页面不会去取已删掉的产物，晚到的开关也不会把它放回来。守卫放下时（卸载完成、失败或调用被取消）图照清单重算：
    /// 卸掉了就没有这一行；没卸掉就照包的实际状态回来，产物真的缺了仍是 `missing`。
    fn withdraw_client(&self, name: &str) -> ClientWithdrawn<'_> {
        self.leaving.lock().insert(name.to_owned());
        self.publish_client();
        ClientWithdrawn {
            service: self,
            name: name.to_owned(),
        }
    }

    /// 改一行的状态（[`TsPlugin::disabled`]、[`TsPlugin::withdrawn`]）。不重算启动图：撤下时界面先走，出现时界面最后来。
    fn set_row_state(&self, name: &str, disabled: bool, withdrawn: bool) {
        let mut plugins = self.plugins.lock();
        let Some(plugin) = plugins.iter_mut().find(|plugin| plugin.name == name) else {
            return;
        };
        plugin.disabled = disabled;
        plugin.withdrawn = withdrawn;
        drop(plugins);
        self.refresh_wanted();
    }

    /// 在插件进程里停掉一个插件的宿主一半（撤销它的作用域，注册随之撤销）；进程里还有别的插件时进程不停。等插件收尾最多
    /// [`STOP_TIMEOUT`]：插件在收尾里停掉自己起的进程（如外部应用），卸载要等它停下才删文件。没有后端的不用停。
    async fn stop_host(&self, name: &str) {
        let Some(worker) = self.worker_of(name).cloned() else {
            return;
        };
        worker
            .failures
            .lock()
            .retain(|failure| failure.name != name);
        let stopping = worker.request("plugins.disable", json!({ "name": name }));
        match tokio::time::timeout(STOP_TIMEOUT, stopping).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                tracing::warn!(plugin = name, "ts plugin failed to unload: {error:#}")
            }
            Err(_) => tracing::warn!(plugin = name, "ts plugin did not wind down in time"),
        }
        if self
            .hosted_by(worker.role)
            .iter()
            .all(|plugin| plugin.disabled)
        {
            worker.retire().await;
        }
    }

    /// 在插件进程里重新加载一个插件的宿主一半，没有进程时先等它起来。加载失败时记进加载失败，插件保持启用（下次启动再试）。
    async fn start_host(&self, name: &str) -> anyhow::Result<()> {
        let Some(worker) = self.worker_of(name).cloned() else {
            return Ok(());
        };
        worker.started().await;
        // 刚起来的进程激活时已经带上它了，这里再请求一次只是取结果
        let started = worker
            .request("plugins.enable", json!({ "name": name }))
            .await;
        let mut failures = worker.failures.lock();
        failures.retain(|failure| failure.name != name);
        if let Err(error) = &started {
            failures.push(LoadFailure {
                name: name.to_owned(),
                code: "load_failed".into(),
                message: format!("{error:#}"),
                service: None,
                replacement: None,
                rows: None,
            });
        }
        drop(failures);
        started
    }

    /// 停用一个插件（卸载前，不记开关）：界面一半先从启动图里去掉（启动壳随后撤下它），再停宿主一半。
    pub async fn disable(&self, name: &str) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.plugins().iter().any(|plugin| plugin.name == name),
            "plugin {name} is not installed"
        );
        self.set_row_state(name, true, false);
        self.publish_client();
        self.stop_host(name).await;
        Ok(())
    }

    /// 桌面端装着且启用着的插件（在插件进程里跑着的）。
    fn running(&self, name: &str) -> bool {
        self.plugins
            .lock()
            .iter()
            .any(|plugin| plugin.name == name && !plugin.disabled)
    }

    /// 启用一个停用的插件（卸载失败、包还在时放回去，不记开关）：后端在插件进程里重新加载，界面一半再回到启动图。
    pub async fn enable(&self, name: &str) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.plugins().iter().any(|plugin| plugin.name == name),
            "plugin {name} is not installed"
        );
        self.set_row_state(name, false, false);
        let started = self.start_host(name).await;
        self.publish_client();
        started
    }

    /// 换一组插件（装卸、升级之后）：换一个用户插件的进程，宿主与一方插件的进程不动。`skipped` 是再核对没通过、不交给插件进程的。
    /// 新进程激活完毕后兑现。
    pub async fn set_plugins(
        &self,
        plugins: Vec<TsPlugin>,
        skipped: Vec<LoadFailure>,
    ) -> anyhow::Result<()> {
        *self.plugins.lock() = plugins;
        *self.skipped.lock() = skipped;
        self.refresh_wanted();
        self.publish_client();
        let replaced = self.third.replace().await;
        // 换完进程再通知：界面重读时加载失败已经记下了
        self.list_changed();
        replaced
    }
}

/// 卸载中撤出启动图的一个插件（[`TsPlugins::withdraw_client`]）。
struct ClientWithdrawn<'a> {
    service: &'a TsPlugins,
    name: String,
}

impl Drop for ClientWithdrawn<'_> {
    fn drop(&mut self) {
        self.service.leaving.lock().remove(&self.name);
        self.service.publish_client();
    }
}

/// 安装或升级中留住的启动图（[`TsPlugins::hold_client`]）。
struct ClientHeld<'a> {
    service: &'a TsPlugins,
}

impl Drop for ClientHeld<'_> {
    fn drop(&mut self) {
        self.service.holding.store(false, Ordering::Release);
        self.service.publish_client();
    }
}

/// TS 插件进程作为一个核心插件：依赖工具注册表、Agent 核心、模型路由与宿主协议，把它们给 TS 插件的那一层（[`api`]）
/// 提供为宿主服务，并在宿主协议上登记插件 remote 的调用。
/// 给数据源的下载源：读插件目录里的设置。只持弱引用，插件撤销后回到默认值。
struct NpmRegistrySetting(std::sync::Weak<packages::Packages>);

impl ftai_ext::npm::NpmRegistry for NpmRegistrySetting {
    fn url(&self) -> String {
        self.0.upgrade().map_or_else(
            || ftai_ext::npm::DEFAULT_NPM_REGISTRY.to_owned(),
            |packages| packages.registry_url(),
        )
    }
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("ts-plugins", |ctx: Context, config: Config| async move {
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent core is gone"))?;
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("host protocol is gone"))?;
        let processes = ctx.get(RUNTIME_PROCESSES);
        let pnpm = runtime::pnpm(processes.clone());
        // 随应用分发的插件按包解析出入口；插件目录里装着的插件先再核对一遍，再拉起插件进程
        let mut shipped = config.plugins.clone();
        let mut unresolved = Vec::new();
        let mut legacy_rows = Vec::new();
        let mut default_disabled = Vec::new();
        for bundled in &config.bundled {
            match bundled.resolve() {
                Ok(plugin) => {
                    if let Some(row) = &bundled.legacy_row {
                        legacy_rows.push((plugin.name.clone(), row.clone()));
                    }
                    if bundled.default_disabled && !bundled.always_on {
                        default_disabled.push(plugin.name.clone());
                    }
                    shipped.push(plugin);
                }
                Err(failure) => unresolved.push(failure),
            }
        }
        // 一方插件的名字：profile 里同名的包同样不装、不加载（[`profiles`]）
        let reserved: HashSet<String> = shipped
            .iter()
            .map(|plugin| plugin.name.clone())
            .chain(unresolved.iter().map(|failure| failure.name.clone()))
            .chain(
                config
                    .packages
                    .iter()
                    .flat_map(|packages| packages.app_rows.clone()),
            )
            .collect();
        let packages = match &config.packages {
            Some(packages) => Some(Arc::new(
                packages::Packages::new(
                    pnpm.clone(),
                    packages,
                    shipped.clone(),
                    unresolved.clone(),
                    &legacy_rows,
                    &default_disabled,
                )?
                .with_switches(ctx.get(SWITCHES)),
            )),
            None => None,
        };
        // 下载源也给数据源从市场安装用；没有插件目录就没有这项设置
        if let Some(packages) = &packages {
            ctx.provide(
                ftai_ext::npm::NPM_REGISTRY,
                Arc::new(NpmRegistrySetting(Arc::downgrade(packages)))
                    as Arc<dyn ftai_ext::npm::NpmRegistry>,
            )?;
        }
        // 远程可用性先照缓存：拉到结果之前，受管控的行与能力键按上次的结果（没有时按不可用），强制开关盖在上面
        let capability_keys = ctx.get(CAPABILITY_KEYS);
        let gated: Vec<String> = shipped
            .iter()
            .filter(|plugin| plugin.gated && !plugin.always_on)
            .map(|plugin| plugin.name.clone())
            .chain(capability_keys.iter().flat_map(|keys| keys.names()))
            .collect();
        let mut initial = match &packages {
            Some(packages) => availability::initial(packages.dir(), &gated),
            None => availability::Availability::new(),
        };
        if let Some(keys) = &capability_keys {
            keys.overlay(&mut initial);
            keys.publish(&initial);
            // 插件宿主撤销（宿主退出）之后没人再拉远程结果：没强制的能力键回到不可用（fail-closed）
            let resetting = keys.clone();
            ctx.effect(move || resetting.reset());
        }
        // 开发插件目录（[`dev`]）：同 profile，与一方插件同名的不装、不加载
        let dev = match &config.packages {
            Some(packages) => Some(Arc::new(dev::DevPlugins::new(
                &engine.data_home(),
                pnpm.clone(),
                packages,
                reserved.clone(),
            )?)),
            None => None,
        };
        let (plugins, skipped) = match &packages {
            Some(packages) => {
                let unavailable = initial
                    .iter()
                    .filter(|(_, availability)| !availability.available)
                    .map(|(name, _)| name.clone())
                    .collect();
                packages::compose(packages, dev.as_deref(), &unavailable).await
            }
            None => (shipped, unresolved),
        };
        // 「插件权限」：授权交给 Agent 核心与插件进程桥，可信 Host 交给插件 HTTP 的去处；插件撤销时收回
        let trust = trust::Trust::load(&ctx, engine.clone(), ctx.get(PLUGIN_WEB));
        trust::register_host_methods(&ctx, &remote, &trust)?;
        let worker = |role| Arc::new(Worker::new(role, engine.clone(), registry.clone()));
        let service = Arc::new(TsPlugins {
            first: worker(Role::FirstParty),
            third: worker(Role::ThirdParty),
            plugins: Mutex::new(plugins),
            skipped: Mutex::new(skipped),
            client: ctx.get(CLIENT_PLUGINS),
            leaving: Mutex::new(HashSet::new()),
            holding: AtomicBool::new(false),
            packages: packages.clone(),
            core: ctx.get(PLUGINS),
            availability: watch::Sender::new(initial),
            capability_keys,
            trust: Some(trust.clone()),
            dev: dev.clone(),
            list_revision: watch::Sender::new(0),
        });
        service.refresh_wanted();
        // 界面一半不等插件进程：清单定了就给出启动图
        service.publish_client();
        if config.watch_client && service.client.is_some() {
            let watched = service.clone();
            ctx.spawn(async move {
                loop {
                    tokio::time::sleep(CLIENT_WATCH_INTERVAL).await;
                    watched.publish_client();
                }
            });
        }
        ctx.provide(TS_PLUGINS, service.clone())?;
        // 消息投影：第一次激活完之前登记表不可信（见 ftai_agent::projection）；这个插件撤销之后再也不会有插件进程
        let projections = engine.message_projections().clone();
        projections.set_process(PluginProcess::Starting);
        ctx.effect(move || projections.set_process(PluginProcess::Ready));
        // 插件的凭据（`ctx.credentials`）：设置页的允许与撤销一直在；服务等两份存储都在时才提供，存储撤销时随之撤销
        let credentials = credentials::CredentialAccess::new(
            ctx.clone(),
            engine.data_home(),
            process_environment(),
        );
        credentials::register_host_methods(&ctx, &remote, &credentials)?;
        let providing = credentials.clone();
        ctx.inject(
            &[CREDENTIALS.name(), PLUGIN_CREDENTIALS.name()],
            move |scope| credentials::provide(&providing, &scope),
        );
        // 外部应用的应用进程（`ftai app --profile`）：起法与主进程相同，插件换成 profile 里的；profile 的插件由
        // `ftai plugin --profile` 装卸
        let profiles = config.packages.as_ref().map(|packages| {
            Arc::new(profiles::Profiles::new(
                &engine.data_home(),
                pnpm.clone(),
                packages,
                reserved,
            ))
        });
        // 插件的缓存与数据目录：上次卸载没删完的先在后台删掉
        let files = Arc::new(storage::PluginFiles::new(&engine.data_home()));
        files.sweep();
        if let Some(packages) = packages {
            let managed = Arc::new(packages::Managed {
                service: service.clone(),
                packages: packages.clone(),
                credentials: credentials.clone(),
                trust: trust.clone(),
                files,
                profiles: profiles.clone(),
                dev: dev.clone(),
            });
            packages::register_host_methods(&ctx, &remote, &managed)?;
            // 开发工具（[`dev`]）
            if let Some(dev) = &dev {
                dev::register_tools(&ctx, &registry, dev, &managed, &engine)?;
            }
            availability::register_host_methods(&ctx, &remote, &service)?;
            market::register_host_methods(&ctx, &remote, &packages)?;
            // 远程可用性跟着账号拉取；没有账号插件时一直照缓存
            let following = service.clone();
            ctx.inject(&[FTAI_ACCOUNT.name()], move |scope| {
                if let Some(account) = scope.get(FTAI_ACCOUNT) {
                    availability::follow(&scope, following.clone(), account);
                }
            });
        }
        if let Some(profiles) = &profiles {
            profiles::register_host_methods(&ctx, &remote, profiles)?;
        }
        apps::register_host_methods(
            &remote,
            apps::Launcher {
                ctx: ctx.clone(),
                config: config.clone(),
                engine: engine.clone(),
                registry: registry.clone(),
                core: ctx.get(PLUGINS),
                processes: processes.clone(),
                apps: Arc::default(),
                profiles,
            },
        )?;
        ctx.provide(
            TOOLS_API,
            Arc::new(api::Tools {
                registry,
                engine: engine.clone(),
            }) as Arc<dyn ToolsApi>,
        )?;
        ctx.provide(
            SYSTEM_PROMPT_API,
            Arc::new(api::SystemPrompt(engine.clone())) as Arc<dyn SystemPromptApi>,
        )?;
        ctx.provide(
            SESSIONS_API,
            Arc::new(api::Sessions(engine.clone())) as Arc<dyn SessionsApi>,
        )?;
        ctx.provide(
            SESSION_LOG_API,
            Arc::new(api::SessionLog(engine.clone())) as Arc<dyn SessionLogApi>,
        )?;
        ctx.provide(
            SESSION_PERSISTENCE_API,
            Arc::new(api::SessionPersistence(engine.clone())) as Arc<dyn SessionPersistenceApi>,
        )?;
        let plugin_remote = Arc::new(api::PluginRemote::default());
        api::register_host_methods(&ctx, &remote, &plugin_remote)?;
        ctx.provide(PLUGIN_REMOTE_API, plugin_remote as Arc<dyn PluginRemoteApi>)?;
        ctx.provide(
            LLM_API,
            Arc::new(api::Llm::new(engine.generator())) as Arc<dyn LlmApi>,
        )?;
        ctx.provide(
            MESSAGE_FEED_REGISTRY_API,
            Arc::<message_feeds::MessageFeedRegistry>::default() as Arc<dyn MessageFeedRegistryApi>,
        )?;
        ctx.provide(
            FS_WATCH_API,
            Arc::new(api::FsWatch(ctx.clone())) as Arc<dyn FsWatchApi>,
        )?;
        loader::provide(&ctx, &service)?;
        // 路由、清单或目录变了就通知插件。没有 TS 监听者时只是在宿主里过一遍空的监听表
        if let Some(routes) = ctx.get(LLM) {
            let mut changes = routes.watch();
            let notifying = ctx.clone();
            ctx.spawn(async move {
                while changes.recv().await.is_some() {
                    // 一批变化只通知一次：载荷是空的，监听者都是重新取
                    while changes.try_recv().is_ok() {}
                    notifying.emit::<LlmAdaptersUpdated>(()).await;
                }
            });
        }
        // 账号插件不是 TS 插件进程的前提：它在时才提供 `ftaiAccount`，撤销时随之撤销，依赖它的插件随之停用
        ctx.inject(&[FTAI_ACCOUNT.name()], |scope| {
            let Some(account) = scope.get(FTAI_ACCOUNT) else {
                return;
            };
            if let Err(error) = scope.provide(
                FTAI_ACCOUNT_API,
                Arc::new(api::Account(account)) as Arc<dyn FtaiAccountApi>,
            ) {
                tracing::error!("cannot provide ftaiAccount to ts plugins: {error:#}");
            }
        });
        // `ftshare` 同样随账号插件提供：令牌由它换，授权在「插件权限」里（ftshare.rs）
        let granting = trust.clone();
        ctx.inject(&[FTAI_ACCOUNT.name()], move |scope| {
            let Some(account) = scope.get(FTAI_ACCOUNT) else {
                return;
            };
            let api = ftshare::Ftshare {
                account,
                trust: granting.clone(),
            };
            if let Err(error) = scope.provide(FTSHARE_API, Arc::new(api) as Arc<dyn FtshareApi>) {
                tracing::error!("cannot provide ftshare to ts plugins: {error:#}");
            }
        });
        // 出网插件同样不是前提：它在时才提供 `ftaiNetwork`
        ctx.inject(&[FTAI_NETWORK.name()], |scope| {
            let Some(network) = scope.get(FTAI_NETWORK) else {
                return;
            };
            if let Err(error) = scope.provide(
                FTAI_NETWORK_API,
                Arc::new(api::Network(network)) as Arc<dyn FtaiNetworkApi>,
            ) {
                tracing::error!("cannot provide ftaiNetwork to ts plugins: {error:#}");
            }
        });
        // MCP 插件同样不是前提：它在时才提供 `ftaiMcp`；经 FTAI 转发的服务器登记时再取账号插件
        ctx.inject(&[FTAI_MCP.name()], |scope| {
            let Some(mcp) = scope.get(FTAI_MCP) else {
                return;
            };
            let api = api::Mcp {
                mcp,
                ctx: scope.clone(),
            };
            if let Err(error) = scope.provide(FTAI_MCP_API, Arc::new(api) as Arc<dyn FtaiMcpApi>) {
                tracing::error!("cannot provide ftaiMcp to ts plugins: {error:#}");
            }
        });
        // 能力包插件同样不是前提：它在时才提供 `ftaiPacks`；`ftai-packs/changed` 照扩展点表转给监听它的插件
        ctx.inject(&[FTAI_PACKS.name()], |scope| {
            let Some(packs) = scope.get(FTAI_PACKS) else {
                return;
            };
            if let Err(error) = scope.provide(
                FTAI_PACKS_API,
                Arc::new(api::Packs(packs)) as Arc<dyn FtaiPacksApi>,
            ) {
                tracing::error!("cannot provide ftaiPacks to ts plugins: {error:#}");
            }
        });
        let processes = processes
            .ok_or_else(|| anyhow::anyhow!("ts plugins need the desktop app to run them"))?;
        for worker in [service.first.clone(), service.third.clone()] {
            ctx.spawn(worker::supervise(
                ctx.clone(),
                config.clone(),
                processes.clone(),
                service.clone(),
                worker,
            ));
        }
        Ok(())
    })
    .inject(&[TOOLS.name(), ENGINE.name(), LLM.name(), REMOTE.name()])
}

/// 瀑布这一环的 `next`：这一环结束或被丢掉时摘掉（[`ChainGuard`]）。能调用几次由扩展点定（`FailClosed::repeatable_next`）。
type Chain = Arc<dyn Fn(Value) -> BoxFuture<'static, Result<Value, PeerError>> + Send + Sync>;

/// 一个插件进程与宿主之间的映射：TS 侧的每项注册对应一个子作用域，瀑布的 `next` 按 token 暂存。
struct Bridge {
    process: Context,
    peer: OnceLock<Arc<Peer>>,
    registrations: Mutex<HashMap<u64, Context>>,
    chains: Mutex<HashMap<u64, Chain>>,
    next_chain: AtomicU64,
    /// 宿主经注册回调发出的调用的编号，插件进程据此对应取消与流式的逐条结果。
    calls: Arc<AtomicU64>,
    /// 进行中的流式回调 → 逐条结果的去处。
    streams: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<anyhow::Result<Value>>>>>,
    /// 插件发起的、宿主正在送的流式调用（插件进程分配编号）→ 取消它的信号。
    served: Arc<Mutex<HashMap<u64, oneshot::Sender<()>>>>,
    /// 插件发起的、可以取消的普通调用（插件进程分配编号）→ 取消它的信号。
    aborts: Arc<Mutex<HashMap<u64, oneshot::Sender<()>>>>,
    /// 进行中的流式瀑布这一环（[`pull`]）：监听者的 `next()` 据此回到宿主的监听链。
    stream_chains: pull::StreamChains,
    /// 插件经 `ctx.subprocess` 起的进程树。
    subprocesses: Subprocesses,
    /// 这个进程注册着的工具拦截点（[`Worker`] 里的那一份）。
    hooks: Arc<Mutex<HashMap<u64, HeldHooks>>>,
    /// 加载失败的插件（同上）。
    failures: Arc<Mutex<Vec<LoadFailure>>>,
    /// 应用进程（[`apps`]）的启动结果与退出请求报给它；别的进程为 None，插件要退出时只记日志。
    app: Option<Arc<dyn AppEntry>>,
    /// 应用进程的会话（它建的、续上的）：按会话的扩展点只在这些会话上调它的监听者；别的进程为 None，对全部会话。
    owned: Option<Arc<apps::Owned>>,
    /// 扩展点表里每个服务方法的交互方式。
    methods: HashMap<(String, String), MethodKind>,
    /// 这个进程的编号（[`runtime`]），随每次调用交给提供方（`Caller::process`）。
    id: u64,
    /// 宿主起它时定下的角色：是不是一方插件只看它，进程自己报的不算。
    role: Role,
    /// 交给这个进程的插件与各自声明的能力（[`TsPlugin::capabilities`]）：它只能以这些名字调用宿主。
    capabilities: HashMap<String, Capabilities>,
    /// 它用了不归它的插件名：监管的一方随之结束它。
    violated: Notify,
    /// 「插件权限」（[`TsPlugins::trust`]）。
    trust: Option<Arc<trust::Trust>>,
    /// Agent 预设：做在预设上的注册与监听据此只对这个预设的会话生效。
    presets: Arc<ftai_agent::presets::Presets>,
}

/// 建 [`Bridge`] 要的。
struct BridgeSetup<'a> {
    process: Context,
    id: u64,
    role: Role,
    plugins: &'a [TsPlugin],
    services: &'a [ftai_ext::ServiceMeta],
    hooks: Arc<Mutex<HashMap<u64, HeldHooks>>>,
    failures: Arc<Mutex<Vec<LoadFailure>>>,
    app: Option<Arc<dyn AppEntry>>,
    owned: Option<Arc<apps::Owned>>,
    trust: Option<Arc<trust::Trust>>,
    presets: Arc<ftai_agent::presets::Presets>,
}

/// 插件经 `ctx.subprocess` 起的进程树：各自成组，由插件进程负责结束。插件进程不在了（崩溃、被停掉）就没人管了，这里强行结束。
#[derive(Default)]
struct Subprocesses(Mutex<HashMap<u32, ftai_process_guard::Tracked>>);

impl Drop for Subprocesses {
    fn drop(&mut self) {
        for (_, tracked) in self.0.get_mut().drain() {
            tracked.kill();
        }
    }
}

/// 插件能不能替用户批准（代答审批，docs/plugins/capabilities.md）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Answering {
    /// 一方插件、应用进程里的插件与用户授权过的：照常代答。
    Granted,
    /// 声明了、还没授权：不替用户答，审批卡上写明它的建议。
    Askable,
    /// 没声明，或不归属插件（经 `agent.ctx`）：不替用户答，也不留建议。
    Undeclared,
}

fn params<T: DeserializeOwned>(value: Value) -> Result<T, PeerError> {
    serde_json::from_value(value)
        .map_err(|error| PeerError::new("invalid_params", error.to_string()))
}

fn failed(error: impl std::fmt::Display) -> PeerError {
    PeerError::new("failed", error.to_string())
}

/// 没声明就用要声明的接口（`what` 是扩展点名或「服务.方法」）。
fn not_declared(plugin: Option<&str>, what: &str, capability: Capability) -> PeerError {
    PeerError::new(
        CAPABILITY_NOT_DECLARED,
        format!(
            "`{}` uses `{what}` without declaring `{}` in ftai.capabilities",
            plugin.unwrap_or_default(),
            capability.name()
        ),
    )
}

/// 宿主服务的失败原样交给插件：错误码、说明与 `details`。
fn api_failure(error: ApiError) -> PeerError {
    PeerError {
        details: error.details,
        ..PeerError::new(error.code, error.message)
    }
}

/// 应用进程建出、续上会话的调用成功之后，把会话切到入口给的预设（[`apps::Owned::apply_preset`]）；切不了时这次调用以它的
/// 错误答复（错误码同 `permissionPresets.set`）。
fn with_entry_preset(
    entry: Option<(Arc<apps::Owned>, String)>,
    result: Result<Value, PeerError>,
) -> Result<Value, PeerError> {
    let value = result?;
    if let Some((owned, session)) = entry {
        owned
            .apply_preset(&session)
            .map_err(|error| match error.downcast::<ApiError>() {
                Ok(error) => api_failure(error),
                Err(error) => failed(format!("{error:#}")),
            })?;
    }
    Ok(value)
}

#[derive(Deserialize)]
struct Listen {
    listener: u64,
    point: String,
    #[serde(default)]
    prepend: bool,
    /// 注册它的插件；经 agent 的作用域注册时没有。要留痕的扩展点据此记下是谁给的结论。
    #[serde(default)]
    plugin: Option<String>,
    /// 失败即拒绝（`ctx.on(点, 监听者, { failClosed: true })`）：失败时按这个点的拒绝结论，插件进程重启期间拦截点照样算数。
    /// 不带时失败当它没表态。
    #[serde(default, rename = "failClosed")]
    fail_closed: bool,
    /// 注册在插件的 Agent 预设上（`ctx.agentPresets.register` 的 `plugins`）：只在这个预设的会话上调。
    #[serde(default)]
    preset: Option<String>,
}

#[derive(Deserialize)]
struct ServiceCall {
    service: String,
    method: String,
    /// 按位置的参数。
    #[serde(default)]
    args: Value,
    /// 发起调用的插件。
    #[serde(default)]
    plugin: Option<String>,
    /// 声明式注册的 id（插件进程分配，撤销时以 `unregister` 带回）。
    #[serde(default)]
    registration: Option<u64>,
    /// 流式调用的编号（插件进程分配，逐条结果与取消据此对应）。
    #[serde(default)]
    stream: Option<u64>,
    /// 可以取消的普通调用的编号（插件进程分配，以 `service.abort` 带回）。
    #[serde(default)]
    abort: Option<u64>,
    /// 声明式注册做在插件的 Agent 预设上：按会话生效的注册（工具、提示词段等）只对这个预设的会话生效。
    #[serde(default)]
    preset: Option<String>,
}

#[derive(Deserialize)]
struct AbortId {
    abort: u64,
}

#[derive(Deserialize)]
struct StreamId {
    stream: u64,
}

#[derive(Deserialize)]
struct StreamItem {
    call: u64,
    item: Value,
}

#[derive(Deserialize)]
struct Next {
    chain: u64,
    input: Value,
    /// 可以取消的 `next`（插件进程分配编号，以 `service.abort` 带回）：`tools/execute` 的包装者换了 `exec.signal` 时用。
    #[serde(default)]
    abort: Option<u64>,
}

#[derive(Deserialize)]
struct Id {
    id: u64,
}

impl Bridge {
    fn new(setup: BridgeSetup<'_>) -> Bridge {
        Bridge {
            process: setup.process,
            peer: OnceLock::new(),
            registrations: Mutex::default(),
            chains: Mutex::default(),
            next_chain: AtomicU64::new(1),
            calls: Arc::default(),
            streams: Arc::default(),
            served: Arc::default(),
            aborts: Arc::default(),
            stream_chains: Arc::default(),
            subprocesses: Subprocesses::default(),
            hooks: setup.hooks,
            failures: setup.failures,
            app: setup.app,
            owned: setup.owned,
            methods: setup
                .services
                .iter()
                .flat_map(|service| {
                    service.methods.iter().map(|method| {
                        (
                            (service.name.to_owned(), method.name.to_owned()),
                            method.kind,
                        )
                    })
                })
                .collect(),
            id: setup.id,
            role: setup.role,
            capabilities: setup
                .plugins
                .iter()
                .map(|plugin| {
                    (
                        plugin.name.clone(),
                        plugin.capabilities.unwrap_or(Capabilities::ALL),
                    )
                })
                .collect(),
            violated: Notify::new(),
            trust: setup.trust,
            presets: setup.presets,
        }
    }

    /// 这个插件名归不归这个进程。不归它的（冒充一方插件或别的进程里的插件）拒绝这次调用，并结束这个进程。
    fn owns(&self, plugin: Option<&str>) -> Result<(), PeerError> {
        let Some(plugin) = plugin.filter(|plugin| !self.capabilities.contains_key(*plugin)) else {
            return Ok(());
        };
        let refused = RemoteError::new(
            "plugins/not-hosted",
            format!(
                "a {} process called the host as `{plugin}`, which it does not host",
                self.role.name()
            ),
        )
        .classified(ErrorCategory::SecurityViolation, &[])
        .at_boundary("plugins.link");
        self.violated.notify_one();
        Err(PeerError::new(&refused.code, refused.message))
    }

    fn peer(&self) -> Arc<Peer> {
        self.peer
            .get()
            .expect("peer is set before any message arrives")
            .clone()
    }

    /// TS 侧一项注册的作用域：撤销注册即撤销它。做在 Agent 预设上的带会话过滤，按会话生效的注册只对这个预设的会话生效。
    fn registration(&self, id: u64, preset: Option<&str>) -> Context {
        let name = format!("ts-registration#{id}");
        let scope = match preset {
            Some(preset) => {
                let (presets, preset) = (self.presets.clone(), preset.to_owned());
                self.process.filtered(
                    &name,
                    SessionFilter::new(move |session| presets.admits(&preset, session)),
                )
            }
            None => self.process.child(&name),
        };
        self.registrations.lock().insert(id, scope.clone());
        scope
    }

    /// 要不要在这次触发上调这个监听者：先按进程（[`Bridge::admits`]）；做在预设上的，按会话的点只在这个预设的会话上调，
    /// 找不到会话的不调，全宿主的点照常调。
    fn admits_in<T: Serialize>(&self, point: &str, input: &T, preset: Option<&str>) -> bool {
        if !self.admits(point, input) {
            return false;
        }
        let Some(preset) = preset else {
            return true;
        };
        match apps::session_of(point, input) {
            None => true,
            Some(session) => session.is_some_and(|session| self.presets.admits(preset, &session)),
        }
    }

    fn handle(self: &Arc<Self>, method: &str, value: Value) -> Handling {
        match method {
            // 等待类：回到宿主的监听链，链里可能又有 TS 监听者，另起任务
            "next" => {
                let next: Next = match params(value) {
                    Ok(next) => next,
                    Err(error) => return Handling::Done(Err(error)),
                };
                let (bridge, abort) = (self.clone(), next.abort);
                let answer = async move { bridge.next(next).await };
                Handling::Later(match abort {
                    Some(id) => self.abortable(id, answer),
                    None => answer.boxed(),
                })
            }
            "next.pull" => {
                let chains = self.stream_chains.clone();
                Handling::Later(
                    async move { pull::next_pull(chains, params(value)?).await }.boxed(),
                )
            }
            "service.call" => match params(value) {
                Ok(call) => self.call(call),
                Err(error) => Handling::Done(Err(error)),
            },
            _ => Handling::Done(self.handle_now(method, value)),
        }
    }

    /// 要不要在这次触发上调这个进程的监听者：别的进程一律调；应用进程只在它自己的会话上调（[`apps::session_of`]），全宿主的
    /// 扩展点照常调。
    fn admits<T: Serialize>(&self, point: &str, input: &T) -> bool {
        let Some(owned) = &self.owned else {
            return true;
        };
        match apps::session_of(point, input) {
            None => true,
            Some(session) => session.is_some_and(|session| owned.admits(&session)),
        }
    }

    /// 宿主服务的调用。声明式注册就地生效并挂在这项注册的作用域上，注册失败时撤销作用域；其余调用另起任务。
    fn call(self: &Arc<Self>, call: ServiceCall) -> Handling {
        let ServiceCall {
            service,
            method,
            mut args,
            plugin,
            registration,
            stream,
            abort,
            preset,
        } = call;
        if let Err(refused) = self.owns(plugin.as_deref()) {
            return Handling::Done(Err(refused));
        }
        // 应用进程：登记它建的、续上的会话；入口给了预设时，调用成功之后、答复之前把会话切过去
        let entry_preset = self.owned.as_ref().and_then(|owned| {
            owned
                .claim_from(&service, &method, &mut args)
                .map(|session| (owned.clone(), session))
        });
        let kind = self
            .methods
            .get(&(service.clone(), method.clone()))
            .copied();
        if kind == Some(MethodKind::Register) && registration.is_none() {
            return Handling::Done(Err(PeerError::new(
                "invalid_params",
                format!("`{service}.{method}` is a registration and needs a registration id"),
            )));
        }
        if kind == Some(MethodKind::Stream) && stream.is_none() {
            return Handling::Done(Err(PeerError::new(
                "invalid_params",
                format!("`{service}.{method}` is a stream and needs a stream id"),
            )));
        }
        // 同一个编号还在送（插件写错了）：拒绝，不顶掉旧流的取消，也不开提供方的流
        if let Some(id) = stream
            && self.served.lock().contains_key(&id)
        {
            return Handling::Done(Err(PeerError::new(
                "invalid_params",
                format!("stream id {id} is already in use"),
            )));
        }
        let first_party = self.role == Role::FirstParty && plugin.is_some();
        // 声明了失败即拒绝的关口（`tools.guard` 的第二个参数）：插件进程重启期间照样算数
        let fail_closed_guard = (service.as_str(), method.as_str()) == ("tools", "guard")
            && args.get(1).and_then(Value::as_bool) == Some(true);
        let caller = Caller {
            capabilities: self.declared(plugin.as_deref()),
            plugin,
            first_party,
            // 应用进程里的调用带上它的 profile：建会话、分叉时据此记下来源
            app: self.owned.as_ref().map(|owned| owned.profile().to_owned()),
            process: self.id,
        };
        // 要声明的服务方法：没声明就拒绝（docs/plugins/capabilities.md）。注册类的连同这项注册一起撤销
        if let Some(capability) = Capability::for_method(&service, &method)
            && !caller.capabilities.has(capability)
        {
            if let Some(id) = registration {
                self.unregister(id);
            }
            return Handling::Done(Err(not_declared(
                caller.plugin.as_deref(),
                &format!("{service}.{method}"),
                capability,
            )));
        }
        let register = || {
            let id = registration.expect("checked above");
            Registration {
                scope: self.registration(id, preset.as_deref()),
                caller: caller.clone(),
                callback: self.callback(id),
                stream: self.stream_callback(id),
                pull: self.pull_callback(id),
            }
        };
        let dispatched = ftai_ext::dispatch(
            &self.process,
            &service,
            &method,
            args,
            Invocation {
                caller: caller.clone(),
                register: &register,
            },
        );
        if fail_closed_guard && let Some(id) = registration {
            self.note_hook(id, true, false);
        }
        match dispatched {
            Dispatched::Now(result) => {
                if result.is_err()
                    && let Some(id) = registration
                {
                    self.unregister(id);
                }
                let result = result.map_err(api_failure);
                Handling::Done(with_entry_preset(entry_preset, result))
            }
            Dispatched::Later(future) => {
                let answer = async move {
                    let result = future.await.map_err(api_failure);
                    with_entry_preset(entry_preset, result)
                };
                Handling::Later(match abort {
                    Some(id) => self.abortable(id, answer),
                    None => answer.boxed(),
                })
            }
            Dispatched::Stream(items) => {
                Handling::Later(self.serve(stream.expect("checked above"), items))
            }
        }
    }

    /// 插件可以取消的普通调用：插件发 `service.abort` 时丢掉提供方的 future（0.12 的 `signal`），调用以 `cancelled` 答复。
    fn abortable(
        &self,
        id: u64,
        answer: impl Future<Output = Result<Value, PeerError>> + Send + 'static,
    ) -> BoxFuture<'static, Result<Value, PeerError>> {
        let (abort, aborted) = oneshot::channel();
        // 在读下一条消息之前登记：插件随后发来的 `service.abort` 一定找得到它
        self.aborts.lock().insert(id, abort);
        let aborts = self.aborts.clone();
        async move {
            let result = tokio::select! {
                biased;
                _ = aborted => Err(PeerError::new("cancelled", "the plugin cancelled the call")),
                result = answer => result,
            };
            aborts.lock().remove(&id);
            result
        }
        .boxed()
    }

    /// 插件发起的流式调用：逐条以 `service.item` 送回，送完后答复这次请求，提供方给出错误时以它答复。逐条结果与答复在
    /// 同一条连接上按发出顺序到达。插件发 `service.cancel`（提前结束或中止）或插件进程退出时丢掉流，提供方随之停下
    /// （如断开模型请求）：模型出第一个字之前可能很久没有输出，不能等到下一条结果才发现。
    fn serve(
        &self,
        stream: u64,
        mut items: BoxStream<'static, Result<Value, ApiError>>,
    ) -> BoxFuture<'static, Result<Value, PeerError>> {
        let (cancel, mut cancelled) = oneshot::channel();
        // 在读下一条消息之前登记：插件随后发来的 `service.cancel` 一定找得到它
        self.served.lock().insert(stream, cancel);
        let (peer, served) = (self.peer(), self.served.clone());
        let closed = peer.closed();
        async move {
            tokio::pin!(closed);
            let result = loop {
                tokio::select! {
                    biased;
                    _ = &mut cancelled => {
                        break Err(PeerError::new("cancelled", "the plugin cancelled the stream"));
                    }
                    () = &mut closed => {
                        break Err(PeerError::new("disconnected", "plugin process exited"));
                    }
                    item = items.next() => match item {
                        Some(Ok(item)) => {
                            peer.notify("service.item", json!({ "stream": stream, "item": item }));
                        }
                        Some(Err(error)) => break Err(api_failure(error)),
                        None => break Ok(Value::Null),
                    },
                }
            };
            served.lock().remove(&stream);
            result
        }
        .boxed()
    }

    /// 一项注册的回调：请求插件进程里为这项注册留下的处理函数。丢掉返回的 future 时通知插件取消这次调用。
    fn callback(&self, registration: u64) -> Callback {
        let (peer, calls) = (self.peer(), self.calls.clone());
        Arc::new(move |input| {
            let (peer, call) = (peer.clone(), calls.fetch_add(1, Ordering::Relaxed));
            async move {
                let mut cancel = CancelOnDrop::new(peer.clone(), call);
                let reply = peer
                    .request(
                        "callback",
                        json!({ "registration": registration, "call": call, "input": input }),
                    )
                    .await;
                cancel.finished = true;
                reply.map_err(|error| anyhow::anyhow!("{error}"))
            }
            .boxed()
        })
    }

    /// 同一项注册的流式回调：插件逐条以 `callback.item` 送回，答复这次请求时结束（出错时最后一条是错误）。
    /// 丢掉流时通知插件取消。逐条结果与答复在同一条连接上按发出顺序到达，答复到时逐条结果都已进了通道。
    fn stream_callback(&self, registration: u64) -> StreamCallback {
        let (peer, calls, streams) = (self.peer(), self.calls.clone(), self.streams.clone());
        Arc::new(move |input| {
            let call = calls.fetch_add(1, Ordering::Relaxed);
            let (items, received) = mpsc::unbounded_channel();
            streams.lock().insert(call, items.clone());
            let (request_peer, streams) = (peer.clone(), streams.clone());
            tokio::spawn(async move {
                let reply = request_peer
                    .request(
                        "callback",
                        json!({ "registration": registration, "call": call, "stream": true, "input": input }),
                    )
                    .await;
                streams.lock().remove(&call);
                if let Err(error) = reply {
                    let _ = items.send(Err(anyhow::anyhow!("{error}")));
                }
            });
            Box::pin(CallStream {
                received,
                cancel: CancelOnDrop::new(peer.clone(), call),
            })
        })
    }

    fn handle_now(self: &Arc<Self>, method: &str, value: Value) -> Result<Value, PeerError> {
        match method {
            "listen" => {
                let Listen {
                    listener,
                    point,
                    prepend,
                    plugin,
                    fail_closed,
                    preset,
                } = params(value)?;
                self.owns(plugin.as_deref())?;
                // 要声明的扩展点：没声明就拒绝，不登记（插件进程按同一份声明在注册时已经报错）
                if let Some(capability) = Capability::for_point(&point)
                    && !self.declared(plugin.as_deref()).has(capability)
                {
                    return Err(not_declared(plugin.as_deref(), &point, capability));
                }
                let scope = self.registration(listener, preset.as_deref());
                let mut visitor = Listener {
                    bridge: self.clone(),
                    scope,
                    listener,
                    point: point.clone(),
                    prepend,
                    plugin,
                    fail_closed,
                    preset,
                };
                if !ftai_ext::visit(&point, &mut visitor) {
                    self.unregister(listener);
                    return Err(PeerError::new(
                        "unknown_point",
                        format!("unknown extension point `{point}`"),
                    ));
                }
                // 进程重启期间只有声明了失败即拒绝的拦截点还算数：别的失败当没表态，进程不在时也一样
                match point.as_str() {
                    "tools/pre-execute" | "tools/execute" if fail_closed => {
                        self.note_hook(listener, true, false)
                    }
                    "tools/post-execute" if fail_closed => self.note_hook(listener, false, true),
                    _ => {}
                }
                Ok(Value::Null)
            }
            "unregister" => {
                let Id { id } = params(value)?;
                self.unregister(id);
                Ok(Value::Null)
            }
            "callback.item" => {
                let StreamItem { call, item } = params(value)?;
                if let Some(items) = self.streams.lock().get(&call) {
                    let _ = items.send(Ok(item));
                }
                Ok(Value::Null)
            }
            "next.close" => {
                pull::next_close(&self.stream_chains, params(value)?);
                Ok(Value::Null)
            }
            "service.abort" => {
                let AbortId { abort } = params(value)?;
                if let Some(cancel) = self.aborts.lock().remove(&abort) {
                    let _ = cancel.send(());
                }
                Ok(Value::Null)
            }
            "service.cancel" => {
                let StreamId { stream } = params(value)?;
                if let Some(cancel) = self.served.lock().remove(&stream) {
                    let _ = cancel.send(());
                }
                Ok(Value::Null)
            }
            "subprocess.started" => {
                let Subprocess { pid } = params(value)?;
                let tracked = ftai_process_guard::track(pid, ftai_process_guard::Scope::Group);
                self.subprocesses.0.lock().insert(pid, tracked);
                Ok(Value::Null)
            }
            "subprocess.ended" => {
                let Subprocess { pid } = params(value)?;
                self.subprocesses.0.lock().remove(&pid);
                Ok(Value::Null)
            }
            "app.exit" => {
                let AppExit { code } = params(value)?;
                match &self.app {
                    Some(entry) => entry.exit(code),
                    None => tracing::warn!(
                        code,
                        "ignored ctx.appExit: the plugin is not running in an app process"
                    ),
                }
                Ok(Value::Null)
            }
            "web.listening" => {
                let WebListening { port, secret } = params(value)?;
                // 对外的 Web 端口只有一个，归用户装的插件的进程；别的进程没给端口，这里只防万一
                if self.role != Role::ThirdParty {
                    tracing::warn!(role = self.role.name(), "ignored web.listening");
                    return Ok(Value::Null);
                }
                if let Some(web) = self.process.get(PLUGIN_WEB) {
                    web.set(Some(Upstream {
                        addr: std::net::SocketAddr::from(([127, 0, 0, 1], port)),
                        secret: secret.into(),
                    }));
                }
                Ok(Value::Null)
            }
            "plugin.loaded" => {
                let PluginLoaded { name, failure } = params(value)?;
                self.owns(Some(&name))?;
                let mut failures = self.failures.lock();
                failures.retain(|existing| existing.name != name);
                if let Some(failure) = failure {
                    tracing::warn!(
                        plugin = failure.name,
                        code = failure.code,
                        "ts plugin failed to reload: {}",
                        failure.message
                    );
                    failures.push(failure);
                }
                Ok(Value::Null)
            }
            other => Err(PeerError::new(
                "unknown_method",
                format!("unknown method `{other}`"),
            )),
        }
    }

    /// 这个插件能不能替用户批准（[`Answering`]）。
    fn answering(&self, plugin: Option<&str>) -> Answering {
        let Some(plugin) = plugin else {
            return Answering::Undeclared;
        };
        if !self.declared(Some(plugin)).has(Capability::ApprovalAnswer) {
            return Answering::Undeclared;
        }
        let granted = self.role != Role::ThirdParty
            || self
                .trust
                .as_ref()
                .is_some_and(|trust| trust.granted(plugin, Capability::ApprovalAnswer, None));
        if granted {
            Answering::Granted
        } else {
            Answering::Askable
        }
    }

    /// 经 `approval/request` 想代答、还没授权的插件：记下它的建议，这次调用弹卡时写明。别的扩展点不用。
    fn suggest<T: Serialize>(&self, point: &str, input: &T, plugin: &str) {
        if point != "approval/request" {
            return;
        }
        let Some(trust) = &self.trust else { return };
        let Ok(input) = serde_json::to_value(input) else {
            return;
        };
        if let (Some(session), Some(call)) = (input["sessionId"].as_str(), input["callId"].as_str())
        {
            trust.suggest(session, call, plugin);
        }
    }

    /// 调用方插件声明的能力。不归属插件的调用（经 `agent.ctx`）没有声明可查，是全部能力；不在这个进程里的插件名是空的。
    fn declared(&self, plugin: Option<&str>) -> Capabilities {
        match plugin {
            None => Capabilities::ALL,
            Some(plugin) => self.capabilities.get(plugin).copied().unwrap_or_default(),
        }
    }

    fn note_hook(&self, id: u64, dispatch: bool, results: bool) {
        self.hooks
            .lock()
            .insert(id, HeldHooks { dispatch, results });
    }

    fn unregister(&self, id: u64) {
        self.hooks.lock().remove(&id);
        let scope = self.registrations.lock().remove(&id);
        if let Some(scope) = scope {
            scope.dispose();
        }
    }

    async fn next(&self, Next { chain, input, .. }: Next) -> Result<Value, PeerError> {
        let next = self.chains.lock().get(&chain).cloned().ok_or_else(|| {
            PeerError::new("invalid_chain", "next() called after the hook returned")
        })?;
        next(input).await
    }
}

/// 为 TS 的一个监听者在宿主的监听链里登记一个转发者。
struct Listener {
    bridge: Arc<Bridge>,
    scope: Context,
    listener: u64,
    point: String,
    prepend: bool,
    plugin: Option<String>,
    /// 见 [`Listen::fail_closed`]。
    fail_closed: bool,
    /// 见 [`Listen::preset`]。
    preset: Option<String>,
}

impl PointVisitor for Listener {
    fn waterfall<W>(&mut self)
    where
        W: Waterfall,
        W::Input: Serialize + DeserializeOwned + Clone + Send + Sync,
        W::Output: Serialize + DeserializeOwned + FailClosed + Send,
    {
        let (bridge, listener, point) = (self.bridge.clone(), self.listener, self.point.clone());
        let (plugin, fail_closed) = (self.plugin.clone(), self.fail_closed);
        let preset = self.preset.clone();
        let forward = move |input: W::Input, next: ftai_framework::Next<W>| {
            let (bridge, point, plugin) = (bridge.clone(), point.clone(), plugin.clone());
            let preset = preset.clone();
            async move {
                // 应用进程只管自己的会话、做在预设上的只管这个预设的：别的会话上当这一环不在，原样交给下游
                if !bridge.admits_in(&point, &input, preset.as_deref()) {
                    return next.run(input).await;
                }
                let chain = bridge.next_chain.fetch_add(1, Ordering::Relaxed);
                // 下游：插件调用 `next` 时由它跑，记下结论；插件没有调用而它的结论还要看下游时由宿主补跑（TS 插件只能收紧）
                let next = Arc::new(Mutex::new(Some(next)));
                // 下游的结论：线上的样子、它的来源（要留痕的扩展点才有来源）与原样的一份（不过线的字段还在，如可代答的询问）
                let seen: Arc<Mutex<Option<(Value, Option<String>, W::Output)>>> = Arc::default();
                // 插件调用过 `next`：失败时据此分清「没调用过，照常跑下游」与「调用了还没拿到」
                let called = Arc::new(AtomicBool::new(false));
                let (abandon, abandoned) = watch::channel(false);
                let clock = listener_clock::ListenerClock::new();
                let resume: Chain = Arc::new({
                    let (next, seen, clock, called) =
                        (next.clone(), seen.clone(), clock.clone(), called.clone());
                    move |value| {
                        let (next, seen, mut abandoned, clock, called) = (
                            next.clone(),
                            seen.clone(),
                            abandoned.clone(),
                            clock.clone(),
                            called.clone(),
                        );
                        async move {
                            let input: W::Input = params(value)?;
                            let next = {
                                let mut slot = next.lock();
                                if W::Output::repeatable_next() {
                                    slot.clone()
                                } else {
                                    slot.take()
                                }
                            };
                            let next = next.ok_or_else(|| {
                                PeerError::new("invalid_chain", "next() called twice")
                            })?;
                            called.store(true, Ordering::Release);
                            let _waiting = clock.downstream();
                            // 这一环被丢掉时（这一轮取消、监听者已经返回）下游跟着停，工具体不能比包着它的调用活得久
                            let output = tokio::select! {
                                output = next.run(input) => output,
                                _ = abandoned.wait_for(|abandoned| *abandoned) => {
                                    return Err(PeerError::new("cancelled", "the hook is gone"));
                                }
                            };
                            let answerer = output.answerer().map(str::to_owned);
                            let value = serde_json::to_value(&output).map_err(failed)?;
                            *seen.lock() = Some((value.clone(), answerer, output));
                            Ok(value)
                        }
                        .boxed()
                    }
                });
                bridge.chains.lock().insert(chain, resume);
                // 这一轮取消时上游丢掉这个 future：之后插件再调 `next` 报 invalid_chain，下游不在已取消的这一步上跑
                let held = ChainGuard {
                    bridge: bridge.clone(),
                    chain,
                    abandon,
                };
                let payload = serde_json::to_value(&input).expect("payload serializes");
                let session = apps::session_of(&point, &input).flatten();
                // 宿主不再等（这一轮取消，上游丢掉 future；或超时）时通知插件，监听者的 signal 随之触发
                let peer = bridge.peer();
                let call = bridge.calls.fetch_add(1, Ordering::Relaxed);
                let mut cancel = CancelOnDrop::new(peer.clone(), call);
                let request = peer.request("invoke", json!({ "listener": listener, "point": point, "input": payload, "chain": chain, "call": call }));
                // None 是超时。只算自身用时的点（下游在等人）不把等 `next` 的时间算进上限
                let reply = if W::Output::unbounded() {
                    Some(request.await)
                } else if W::Output::own_time_only() {
                    clock.limit(WATERFALL_TIMEOUT, request).await
                } else {
                    tokio::time::timeout(WATERFALL_TIMEOUT, request).await.ok()
                };
                cancel.finished = reply.is_some();
                drop(cancel);
                drop(held);
                let replied = match reply {
                    Some(Ok(value)) => serde_json::from_value::<W::Output>(value)
                        .map_err(|error| format!("invalid plugin reply: {error}")),
                    Some(Err(error)) => Err(format!("plugin hook failed: {error}")),
                    None => Err("plugin hook timed out".to_owned()),
                };
                let (seen, downstream) = match seen.lock().take() {
                    Some((value, answerer, output)) => (Some((value, answerer)), Some(output)),
                    None => (None, None),
                };
                let decided = match replied {
                    Ok(decided) => match decided.checked() {
                        Ok(decided) => {
                            // 下游先否决的（归档门禁等）只是照样转回来，不算这个监听者的
                            if decided.vetoes()
                                && !downstream.as_ref().is_some_and(FailClosed::vetoes)
                            {
                                tracing::warn!(
                                    point,
                                    plugin = plugin.as_deref(),
                                    session = session.as_deref(),
                                    "plugin hook rejected the step"
                                );
                            }
                            decided
                        }
                        Err(reason) => {
                            tracing::warn!(
                                point,
                                plugin = plugin.as_deref(),
                                session = session.as_deref(),
                                "plugin reply refused: {reason}"
                            );
                            W::Output::fail_closed(&reason)
                        }
                    },
                    Err(failure) => {
                        tracing::warn!(point, plugin = plugin.as_deref(), fail_closed, "{failure}");
                        if fail_closed {
                            W::Output::fail_closed(&failure)
                        } else {
                            // 当它没表态：已经拿到下游的结论就用它，没调用过 `next` 就照常跑下游。调用了还没拿到时下游
                            // 已随这一环停下（不能再跑一遍：工具可能已经开始执行），这一次只能按失败
                            return match downstream {
                                Some(downstream) => downstream,
                                None if !called.load(Ordering::Acquire) => {
                                    let pending = next.lock().take();
                                    match pending {
                                        Some(next) => next.run(input).await,
                                        None => W::Output::fail_closed(&failure),
                                    }
                                }
                                None => W::Output::fail_closed(&failure),
                            };
                        }
                    }
                };
                // 放宽了它从 `next` 拿到的结论（如审批卡片上的拒绝改成允许）时照下游的：TS 插件只能收紧。改用的结论原样等于下游的，
                // 下面按下游的作答方留痕
                let decided = match &seen {
                    Some((downstream, _)) if decided.loosens(downstream) => {
                        tracing::warn!(
                            point,
                            plugin = plugin.as_deref(),
                            "plugin hook loosened the downstream decision; keeping the downstream one"
                        );
                        serde_json::from_value(downstream.clone()).unwrap_or_else(|error| {
                            W::Output::fail_closed(&format!("invalid downstream decision: {error}"))
                        })
                    }
                    _ => decided,
                };
                // 失败即拒绝的结论同样记在这个监听者名下：留痕要能查到是谁让这次审批失败的
                let answerer = plugin.as_deref().unwrap_or(ftai_ext::AGENT_SCOPE_CALLER);
                let decided = decided.attributed(
                    answerer,
                    seen.as_ref()
                        .map(|(value, answerer)| (value, answerer.as_deref())),
                );
                // 代答审批要用户按插件授权（docs/plugins/capabilities.md）：没授权的批准当它没表态，同失败；声明了的
                // 把建议留给审批卡
                let answering = bridge.answering(plugin.as_deref());
                if answering != Answering::Granted && decided.approves(answerer) {
                    if answering == Answering::Askable {
                        bridge.suggest(&point, &input, answerer);
                    }
                    return match downstream {
                        Some(downstream) => downstream,
                        None if !called.load(Ordering::Acquire) => {
                            let pending = next.lock().take();
                            match pending {
                                Some(next) => next.run(input).await,
                                None => {
                                    W::Output::fail_closed("the downstream decision is unavailable")
                                }
                            }
                        }
                        None => W::Output::fail_closed("the downstream decision is unavailable"),
                    };
                }
                if !decided.needs_downstream() {
                    return decided;
                }
                let downstream = match downstream {
                    Some(downstream) => downstream,
                    None => {
                        let pending = next.lock().take();
                        match pending {
                            Some(next) => next.run(input).await,
                            None => {
                                W::Output::fail_closed("the downstream decision is unavailable")
                            }
                        }
                    }
                };
                match answering {
                    Answering::Granted => decided.tightened_by(answerer, downstream),
                    Answering::Askable => decided.suggested_by(answerer, downstream),
                    Answering::Undeclared => decided.tightened(downstream),
                }
            }
        };
        if self.prepend {
            self.scope.on_waterfall_prepend::<W, _, _>(forward);
        } else {
            self.scope.on_waterfall::<W, _, _>(forward);
        }
    }

    fn wait<E>(&mut self)
    where
        E: Event<Output = Result<(), RemoteError>>,
        E::Input: Serialize + DeserializeOwned + Clone + Send + Sync,
    {
        let (bridge, listener, point) = (self.bridge.clone(), self.listener, self.point.clone());
        let preset = self.preset.clone();
        // 插件抛错（连同插件进程不在了）与超时都算这个监听者失败：宿主不再往后问，把错误交回发起的一方
        let forward = move |input: E::Input| {
            let (bridge, point, preset) = (bridge.clone(), point.clone(), preset.clone());
            async move {
                if !bridge.admits_in(&point, &input, preset.as_deref()) {
                    return Ok(());
                }
                let input = serde_json::to_value(&input).expect("payload serializes");
                let peer = bridge.peer();
                // 宿主不再等（这一轮取消，上游丢掉 future；或超时）时通知插件，监听者的 signal 随之触发
                let call = bridge.calls.fetch_add(1, Ordering::Relaxed);
                let mut cancel = CancelOnDrop::new(peer.clone(), call);
                let request = peer.request(
                    "invoke",
                    json!({ "listener": listener, "point": point, "input": input, "call": call }),
                );
                let reply = tokio::time::timeout(WAIT_TIMEOUT, request).await;
                cancel.finished = reply.is_ok();
                drop(cancel);
                match reply {
                    Ok(Ok(_)) => Ok(()),
                    Ok(Err(error)) => {
                        tracing::warn!(point, "plugin listener failed: {error}");
                        Err(RemoteError::new(error.code, error.message))
                    }
                    Err(_) => {
                        tracing::warn!(point, "plugin listener timed out");
                        Err(RemoteError::new(
                            "timeout",
                            format!("plugin listener of {point} timed out"),
                        ))
                    }
                }
            }
        };
        if self.prepend {
            self.scope.on_prepend::<E, _, _>(forward);
        } else {
            self.scope.on::<E, _, _>(forward);
        }
    }

    fn observe<E>(&mut self)
    where
        E: Event<Output = ()>,
        E::Input: Serialize + DeserializeOwned + Clone + Send + Sync,
    {
        let (bridge, listener, point) = (self.bridge.clone(), self.listener, self.point.clone());
        let preset = self.preset.clone();
        // 单向通知，不等答复；同一连接上按发出顺序到达
        let forward = move |input: E::Input| {
            if bridge.admits_in(&point, &input, preset.as_deref()) {
                let input = serde_json::to_value(&input).expect("payload serializes");
                bridge.peer().notify(
                    "emit",
                    json!({ "listener": listener, "point": point, "input": input }),
                );
            }
            std::future::ready(())
        };
        if self.prepend {
            self.scope.on_prepend::<E, _, _>(forward);
        } else {
            self.scope.on::<E, _, _>(forward);
        }
    }

    fn stream<W>(&mut self)
    where
        W: Waterfall<Output = BoxStream<'static, Value>>,
        W::Input: Serialize + DeserializeOwned + Clone + Send + Sync,
    {
        let (bridge, listener, point) = (self.bridge.clone(), self.listener, self.point.clone());
        let preset = self.preset.clone();
        let forward = move |input: W::Input, next: ftai_framework::Next<W>| {
            if !bridge.admits_in(&point, &input, preset.as_deref()) {
                return async move { next.run(input).await }.boxed();
            }
            let stream = bridge.listener_stream::<W>(listener, &point, input, next);
            async move { stream }.boxed()
        };
        if self.prepend {
            self.scope.on_waterfall_prepend::<W, _, _>(forward);
        } else {
            self.scope.on_waterfall::<W, _, _>(forward);
        }
    }
}

/// 瀑布这一环的 `next`：这一环结束或被丢掉时摘掉，还在跑的下游随之停下。
struct ChainGuard {
    bridge: Arc<Bridge>,
    chain: u64,
    abandon: watch::Sender<bool>,
}

impl Drop for ChainGuard {
    fn drop(&mut self) {
        self.bridge.chains.lock().remove(&self.chain);
        self.abandon.send_replace(true);
    }
}

/// 宿主不再等一次回调（调用方取消、流被丢掉）时通知插件进程，插件那边的处理收到取消信号。
struct CancelOnDrop {
    peer: Arc<Peer>,
    call: u64,
    finished: bool,
}

impl CancelOnDrop {
    fn new(peer: Arc<Peer>, call: u64) -> Self {
        CancelOnDrop {
            peer,
            call,
            finished: false,
        }
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if !self.finished {
            self.peer
                .notify("callback.cancel", json!({ "call": self.call }));
        }
    }
}

/// 流式回调的结果：通道关闭即结束。
struct CallStream {
    received: mpsc::UnboundedReceiver<anyhow::Result<Value>>,
    cancel: CancelOnDrop,
}

impl Stream for CallStream {
    type Item = anyhow::Result<Value>;

    fn poll_next(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> Poll<Option<Self::Item>> {
        let polled = self.received.poll_recv(cx);
        if let Poll::Ready(None) = polled {
            self.cancel.finished = true;
        }
        polled
    }
}

/// 插件发起的流式调用的转发：扩展点表里还没有流式方法（第一个是插件直接调用模型），把提供方的流直接交给 `serve`，
/// 在插件那一头读出逐条结果、发来取消。
#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use ftai_agent::engine::Engine;
    use ftai_framework::App;

    use crate::peer::Handler;

    use super::*;

    /// 插件进程那一头：读宿主发来的帧，写给宿主的帧。
    struct Plugin {
        received: mpsc::UnboundedReceiver<String>,
        write: mpsc::UnboundedSender<String>,
    }

    impl Plugin {
        async fn read(&mut self) -> Value {
            serde_json::from_str(&self.received.recv().await.unwrap()).unwrap()
        }

        async fn send(&mut self, message: Value) {
            self.write.send(message.to_string()).unwrap();
        }
    }

    fn connect(app: &App) -> (Arc<Bridge>, Plugin) {
        // 测试里作答的插件按一方插件算：代答不要授权（docs/plugins/capabilities.md），这里只测合并规则
        connect_as(app, Role::FirstParty, None)
    }

    /// 同 [`connect`]，扮演这个角色的进程，里面只有插件 `answering`；`owned` 是应用进程的会话。
    fn connect_as(app: &App, role: Role, owned: Option<Arc<apps::Owned>>) -> (Arc<Bridge>, Plugin) {
        let (outgoing, received) = mpsc::unbounded_channel();
        let (write, mut written) = mpsc::unbounded_channel();
        let bridge = Arc::new(Bridge {
            methods: HashMap::from([(("demo".to_owned(), "count".to_owned()), MethodKind::Stream)]),
            capabilities: HashMap::from([("answering".to_owned(), Capabilities::ALL)]),
            ..Bridge::new(BridgeSetup {
                process: app.context().clone(),
                id: 1,
                role,
                plugins: &[],
                services: &[],
                hooks: Arc::default(),
                failures: Arc::default(),
                app: None,
                owned,
                trust: None,
                presets: Arc::new(ftai_agent::presets::Presets::new(&std::env::temp_dir())),
            })
        });
        let handling = bridge.clone();
        let handler: Handler = Arc::new(move |method, params| handling.handle(method, params));
        let link = runtime::Link {
            incoming: futures::stream::poll_fn(move |cx| written.poll_recv(cx)).boxed(),
            outgoing,
        };
        let (peer, _reader) = Peer::start(link, handler);
        let _ = bridge.peer.set(peer);
        (bridge, Plugin { received, write })
    }

    /// 以不归它的插件名调用宿主：拒绝，并请监管的一方结束这个进程。
    #[tokio::test]
    async fn a_process_cannot_speak_for_plugins_it_does_not_host() {
        let app = App::new();
        for (method, params) in [
            (
                "service.call",
                json!({ "service": "demo", "method": "count", "args": [], "stream": 1, "plugin": "@ftai/plugin-superagent" }),
            ),
            (
                "listen",
                json!({ "listener": 1, "point": "tools/change", "plugin": "@ftai/plugin-superagent" }),
            ),
        ] {
            let (bridge, mut plugin) = connect_as(&app, Role::ThirdParty, None);
            plugin
                .send(json!({ "id": 1, "method": method, "params": params }))
                .await;
            assert_eq!(plugin.read().await["error"]["code"], "plugins/not-hosted");
            bridge.violated.notified().await;
        }
    }

    /// 应用退出后，其他会话的消息投影不应等待这个应用的下一代。
    #[tokio::test(start_paused = true)]
    async fn app_exit_preserves_other_session_projection() {
        let app = App::new();
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let engine = Arc::new(Engine::new(
            app.context().clone(),
            home,
            home,
            home.to_owned(),
            ftai_llm::http_client().unwrap(),
            Default::default(),
        ));
        let other = engine.create("other", None).await.unwrap();
        let worker = Worker::new(Role::ExternalApp, engine.clone(), engine.registry().clone());
        let (bridge, mut plugin) = connect(&app);
        worker.attach(bridge.peer());
        tokio::join!(worker.exit(), async {
            let req = plugin.read().await;
            assert_eq!(req["method"], "exit");
            plugin.send(json!({"id": req["id"], "result": null})).await;
        });

        engine
            .append_plugin_record("other", "plugin:tool-view/call", json!({}))
            .unwrap();
        engine.project_messages(&other).await.unwrap();
    }

    /// 应用进程只管自己的会话：它在 `session/event` 上的监听者只收到它的会话的事件；全宿主的扩展点照常收到。
    #[tokio::test]
    async fn an_app_process_hears_only_its_own_sessions() {
        let app = App::new();
        let (bridge, mut plugin) = connect_as(
            &app,
            Role::ExternalApp,
            Some(Arc::new(apps::Owned::of(&["mine"]))),
        );
        for (listener, point) in [(1, "session/event"), (2, "tools/change")] {
            assert!(
                bridge
                    .handle_now("listen", json!({ "listener": listener, "point": point }))
                    .is_ok()
            );
        }
        let notice = |session: &str| ftai_ext::SessionEventNotice {
            session_id: session.to_owned(),
            event: json!({ "type": "user/message" }),
        };
        app.context()
            .emit::<ftai_ext::SessionEventPoint>(notice("other"))
            .await;
        app.context()
            .emit::<ftai_ext::SessionEventPoint>(notice("mine"))
            .await;
        app.context().emit::<ftai_ext::ToolsChange>(()).await;
        let first = plugin.read().await;
        assert_eq!(first["params"]["listener"], 1);
        assert_eq!(first["params"]["input"]["sessionId"], "mine");
        let second = plugin.read().await;
        assert_eq!(second["params"]["listener"], 2);
    }

    /// 先给出一条、之后一直没有输出的流（如还在推理的模型）；返回的标记在流被丢掉时置上。
    fn stalled() -> (BoxStream<'static, Result<Value, ApiError>>, Arc<AtomicBool>) {
        struct Guard(Arc<AtomicBool>);
        impl Drop for Guard {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let dropped = Arc::new(AtomicBool::new(false));
        let guard = Guard(dropped.clone());
        let items = futures::stream::iter([Ok(json!("first"))])
            .chain(futures::stream::pending())
            .map(move |item| {
                let _held = &guard;
                item
            })
            .boxed();
        (items, dropped)
    }

    #[tokio::test]
    async fn a_stream_id_in_use_is_refused_and_keeps_the_running_stream() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let (items, dropped) = stalled();
        let serving = tokio::spawn(bridge.serve(5, items));
        assert_eq!(plugin.read().await["params"]["item"], "first");

        plugin
            .send(json!({
                "id": 1,
                "method": "service.call",
                "params": { "service": "demo", "method": "count", "args": [3], "stream": 5 },
            }))
            .await;
        let reply = plugin.read().await;
        assert_eq!(reply["error"]["code"], "invalid_params");
        assert!(!dropped.load(Ordering::SeqCst));

        // 原来的流照常可以取消
        plugin
            .send(json!({ "method": "service.cancel", "params": { "stream": 5 } }))
            .await;
        assert_eq!(serving.await.unwrap().unwrap_err().code, "cancelled");
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn stream_methods_need_a_stream_id() {
        let app = App::new();
        let (_bridge, mut plugin) = connect(&app);
        plugin
            .send(json!({
                "id": 1,
                "method": "service.call",
                "params": { "service": "demo", "method": "count", "args": [3] },
            }))
            .await;
        let reply = plugin.read().await;
        assert_eq!(reply["id"], 1);
        assert_eq!(reply["error"]["code"], "invalid_params");
    }

    /// `system-prompt/assemble` 的组装器（[`Listener`] 已经挂上），最里层给出原样的组装。
    fn assemble(ctx: Context) -> tokio::task::JoinHandle<ftai_ext::AssembleDecision> {
        tokio::spawn(async move {
            ctx.waterfall::<ftai_ext::SystemPromptAssemblePoint, _, _>(
                ftai_ext::SystemPromptAssemble {
                    agent: None,
                    assembly: ftai_ext::PromptAssembly {
                        sections: Vec::new(),
                        contexts: Vec::new(),
                        tools: Vec::new(),
                        variables: Default::default(),
                    },
                },
                |input| async move { ftai_ext::AssembleDecision::Use(input.assembly) },
            )
            .await
        })
    }

    /// 不带 `failClosed` 的监听者卡住：到时当它没表态，用下游的组装。
    #[tokio::test(start_paused = true)]
    async fn a_stalled_assemble_listener_has_no_say() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let mut listener = Listener {
            bridge,
            scope: app.context().clone(),
            listener: 1,
            point: "system-prompt/assemble".into(),
            prepend: false,
            plugin: None,
            fail_closed: false,
            preset: None,
        };
        assert!(ftai_ext::visit("system-prompt/assemble", &mut listener));
        let decided = assemble(app.context().clone());
        assert_eq!(plugin.read().await["method"], "invoke");
        let started = tokio::time::Instant::now();
        let decided = decided.await.unwrap();
        assert_eq!(started.elapsed(), WATERFALL_TIMEOUT);
        assert!(matches!(decided, ftai_ext::AssembleDecision::Use(_)));
    }

    /// 带 `failClosed` 的 `system-prompt/assemble` 卡住：到时这次组装失败，不回退到瀑布之前的组装。
    #[tokio::test(start_paused = true)]
    async fn a_stalled_fail_closed_assemble_listener_fails_the_assembly() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let mut listener = Listener {
            bridge,
            scope: app.context().clone(),
            listener: 1,
            point: "system-prompt/assemble".into(),
            prepend: false,
            plugin: None,
            fail_closed: true,
            preset: None,
        };
        assert!(ftai_ext::visit("system-prompt/assemble", &mut listener));
        let decided = assemble(app.context().clone());
        let invoke = plugin.read().await;
        assert_eq!(invoke["method"], "invoke");
        assert_eq!(invoke["params"]["point"], "system-prompt/assemble");
        let started = tokio::time::Instant::now();
        let decided = decided.await.unwrap();
        assert_eq!(started.elapsed(), WATERFALL_TIMEOUT);
        assert!(matches!(decided, ftai_ext::AssembleDecision::Failed(_)));
        // 宿主不再等：插件那边的监听者收到取消
        let cancel = plugin.read().await;
        assert_eq!(cancel["method"], "callback.cancel");
        assert_eq!(cancel["params"]["call"], invoke["params"]["call"]);
        // 下游失败时上游的 next 带着原因拒绝，不会交出一份假的组装
        assert_eq!(
            serde_json::to_value(ftai_ext::AssembleDecision::Failed("boom".into()))
                .unwrap_err()
                .to_string(),
            "boom"
        );
    }

    fn question_input() -> ftai_ext::QuestionRequest {
        ftai_ext::QuestionRequest {
            questions: Vec::new(),
            session_id: Some("s".into()),
            wait: None,
        }
    }

    /// `next` 的内层：等 `gate` 放行才给出结论（代替在等用户的卡片）。
    async fn asked_through(
        ctx: Context,
        gate: Arc<tokio::sync::Notify>,
    ) -> ftai_ext::QuestionDecision {
        ctx.waterfall::<ftai_ext::UserQuestionsRequestPoint, _, _>(question_input(), move |_| {
            let gate = gate.clone();
            async move {
                gate.notified().await;
                ftai_ext::QuestionDecision::Dismissed
            }
        })
        .await
    }

    /// 提问的监听者 60 秒不答复：不算作答，交给下一个，最后到卡片。
    #[tokio::test(start_paused = true)]
    async fn a_stalled_question_listener_hands_over_to_the_card() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let mut listener = Listener {
            bridge,
            scope: app.context().clone(),
            listener: 1,
            point: "user-questions/request".into(),
            prepend: false,
            plugin: None,
            fail_closed: false,
            preset: None,
        };
        assert!(ftai_ext::visit("user-questions/request", &mut listener));
        let gate = Arc::new(tokio::sync::Notify::new());
        gate.notify_one();
        let asked = tokio::spawn(asked_through(app.context().clone(), gate));
        assert_eq!(plugin.read().await["method"], "invoke");
        let started = tokio::time::Instant::now();
        assert_eq!(
            asked.await.unwrap(),
            ftai_ext::QuestionDecision::Dismissed,
            "the card's decision, not a made-up answer"
        );
        assert_eq!(started.elapsed(), WATERFALL_TIMEOUT);
    }

    /// 提问的监听者调用了 `next`：等用户的时间不算它的，用户多久没答都不超时；答完之后的时间才接着算。
    #[tokio::test(start_paused = true)]
    async fn waiting_for_the_user_stops_the_listeners_clock() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let mut listener = Listener {
            bridge,
            scope: app.context().clone(),
            listener: 1,
            point: "user-questions/request".into(),
            prepend: false,
            plugin: None,
            fail_closed: false,
            preset: None,
        };
        assert!(ftai_ext::visit("user-questions/request", &mut listener));
        let gate = Arc::new(tokio::sync::Notify::new());
        let asked = tokio::spawn(asked_through(app.context().clone(), gate.clone()));
        let invoke = plugin.read().await;
        plugin
            .send(json!({ "id": 7, "method": "next", "params": { "chain": invoke["params"]["chain"], "input": invoke["params"]["input"] } }))
            .await;
        // 用户想了十分钟：监听者没有超时
        tokio::time::sleep(Duration::from_secs(600)).await;
        assert!(!asked.is_finished());
        gate.notify_one();
        let reply = plugin.read().await;
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"], json!({ "kind": "dismissed" }));
        // 监听者据此给出回答
        plugin
            .send(json!({ "id": invoke["id"], "result": { "kind": "answered", "answers": [{ "id": "q", "selected": ["A"] }] } }))
            .await;
        assert_eq!(
            asked.await.unwrap(),
            ftai_ext::QuestionDecision::Answered {
                answers: vec![ftai_ext::Answer {
                    id: "q".into(),
                    selected: vec!["A".into()],
                    custom: None,
                }],
            }
        );
    }

    /// TS 插件监听 `agent/created`：抛错时宿主收到它的错误码与说明，不再往后问；正常返回时放行。
    /// 一个 `approval/request` 的监听者（插件 `answering`）与等着 `answer` 的最里层；返回发起的任务与收到的 `invoke`。
    async fn approval_waterfall(
        app: &App,
        bridge: Arc<Bridge>,
        plugin: &mut Plugin,
        answer: oneshot::Receiver<ftai_ext::ApprovalOutcome>,
        fail_closed: bool,
    ) -> (tokio::task::JoinHandle<ftai_ext::ApprovalAnswer>, Value) {
        let mut listener = Listener {
            bridge,
            scope: app.context().clone(),
            listener: 1,
            point: "approval/request".into(),
            prepend: false,
            plugin: Some("answering".into()),
            fail_closed,
            preset: None,
        };
        assert!(ftai_ext::visit("approval/request", &mut listener));
        let ctx = app.context().clone();
        let answer = Arc::new(Mutex::new(Some(answer)));
        let decided = tokio::spawn(async move {
            ctx.waterfall::<ftai_ext::ApprovalRequestPoint, _, _>(
                ftai_ext::ApprovalRequestEvent {
                    session_id: "s".into(),
                    tool_name: "bash".into(),
                    call_id: None,
                    reason: None,
                    display_reason: None,
                },
                move |_| {
                    let answer = answer.lock().take();
                    async move { answer.unwrap().await.unwrap().into() }
                },
            )
            .await
        });
        let invoke = plugin.read().await;
        assert_eq!(invoke["params"]["point"], "approval/request");
        (decided, invoke)
    }

    /// 不带 `failClosed` 的监听者不答复：只算它自己的 60 秒，到时当它没表态，交给卡片，用户的结论算用户的。
    #[tokio::test(start_paused = true)]
    async fn a_stalled_approval_listener_hands_over_to_the_card() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let (answer, card) = oneshot::channel();
        let (decided, _) = approval_waterfall(&app, bridge, &mut plugin, card, false).await;
        tokio::time::sleep(WATERFALL_TIMEOUT).await;
        assert!(
            !decided.is_finished(),
            "the card is asked after the listener's time"
        );
        answer.send(ftai_ext::ApprovalOutcome::AllowedOnce).unwrap();
        let decided = decided.await.unwrap();
        assert_eq!(decided.outcome, ftai_ext::ApprovalOutcome::AllowedOnce);
        assert_eq!(decided.plugin, None);
    }

    /// 带 `failClosed` 的监听者不答复：只算它自己的 60 秒，结论是 `unavailable`，记在它名下。
    #[tokio::test(start_paused = true)]
    async fn a_stalled_fail_closed_approval_listener_is_unavailable_after_its_own_time() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let (_answer, card) = oneshot::channel();
        let (decided, _) = approval_waterfall(&app, bridge, &mut plugin, card, true).await;
        let started = tokio::time::Instant::now();
        let decided = decided.await.unwrap();
        assert_eq!(started.elapsed(), WATERFALL_TIMEOUT);
        assert_eq!(decided.outcome, ftai_ext::ApprovalOutcome::Unavailable);
        assert_eq!(decided.plugin.as_deref(), Some("answering"));
    }

    /// 监听者调用 `next` 后用户看了 10 分钟卡片：不算超时；原样交回用户的结论时算用户的，不记插件。
    #[tokio::test(start_paused = true)]
    async fn waiting_for_the_user_does_not_count_against_an_approval_listener() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let (answer, card) = oneshot::channel();
        let (decided, invoke) = approval_waterfall(&app, bridge, &mut plugin, card, false).await;
        plugin
            .send(json!({ "id": 7, "method": "next", "params": { "chain": invoke["params"]["chain"], "input": invoke["params"]["input"] } }))
            .await;
        tokio::time::sleep(Duration::from_secs(600)).await;
        assert!(!decided.is_finished());
        answer.send(ftai_ext::ApprovalOutcome::Rejected).unwrap();
        let next = plugin.read().await;
        assert_eq!(next["id"], 7);
        assert_eq!(next["result"], "rejected");
        plugin
            .send(json!({ "id": invoke["id"], "result": "rejected" }))
            .await;
        let decided = decided.await.unwrap();
        assert_eq!(decided.outcome, ftai_ext::ApprovalOutcome::Rejected);
        assert_eq!(decided.plugin, None);
    }

    /// 下游答完之后监听者还在用时：接着计时，到 60 秒算它失败。不带 `failClosed` 时当它没表态，用它拿到的用户结论；带的是
    /// `unavailable`，用户的结论不算数。
    #[tokio::test(start_paused = true)]
    async fn an_approval_listener_stalling_after_next_still_times_out() {
        use ftai_ext::ApprovalOutcome::{AllowedOnce, Unavailable};
        for (fail_closed, outcome, answerer) in [
            (false, AllowedOnce, None),
            (true, Unavailable, Some("answering")),
        ] {
            let app = App::new();
            let (bridge, mut plugin) = connect(&app);
            let (answer, card) = oneshot::channel();
            let (decided, invoke) =
                approval_waterfall(&app, bridge, &mut plugin, card, fail_closed).await;
            plugin
                .send(json!({ "id": 7, "method": "next", "params": { "chain": invoke["params"]["chain"], "input": invoke["params"]["input"] } }))
                .await;
            tokio::time::sleep(Duration::from_secs(600)).await;
            answer.send(AllowedOnce).unwrap();
            assert_eq!(plugin.read().await["result"], "allowed-once");
            let started = tokio::time::Instant::now();
            let decided = decided.await.unwrap();
            assert_eq!(started.elapsed(), WATERFALL_TIMEOUT);
            assert_eq!(decided.outcome, outcome, "fail_closed={fail_closed}");
            assert_eq!(decided.plugin.as_deref(), answerer);
        }
    }

    /// 不是四种之一：带 `failClosed` 的是 `unavailable`，不转放行；不带的当它没表态，交给卡片。改了用户的结论：算插件的。
    #[tokio::test(start_paused = true)]
    async fn approval_answers_are_checked_and_attributed() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let (answer, card) = oneshot::channel();
        answer.send(ftai_ext::ApprovalOutcome::Rejected).unwrap();
        let (decided, invoke) = approval_waterfall(&app, bridge, &mut plugin, card, false).await;
        plugin
            .send(json!({ "id": invoke["id"], "result": "yes please" }))
            .await;
        let decided = decided.await.unwrap();
        assert_eq!(decided.outcome, ftai_ext::ApprovalOutcome::Rejected);
        assert_eq!(decided.plugin, None);

        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let (_answer, card) = oneshot::channel();
        let (decided, invoke) = approval_waterfall(&app, bridge, &mut plugin, card, true).await;
        plugin
            .send(json!({ "id": invoke["id"], "result": "yes please" }))
            .await;
        let decided = decided.await.unwrap();
        assert_eq!(decided.outcome, ftai_ext::ApprovalOutcome::Unavailable);
        assert_eq!(decided.plugin.as_deref(), Some("answering"));

        // 另一个宿主：上面的监听者还挂在那个的作用域上
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let (answer, card) = oneshot::channel();
        answer.send(ftai_ext::ApprovalOutcome::AllowedOnce).unwrap();
        let (decided, invoke) = approval_waterfall(&app, bridge, &mut plugin, card, false).await;
        plugin
            .send(json!({ "id": 7, "method": "next", "params": { "chain": invoke["params"]["chain"], "input": invoke["params"]["input"] } }))
            .await;
        assert_eq!(plugin.read().await["result"], "allowed-once");
        plugin
            .send(json!({ "id": invoke["id"], "result": "rejected" }))
            .await;
        let decided = decided.await.unwrap();
        assert_eq!(decided.outcome, ftai_ext::ApprovalOutcome::Rejected);
        assert_eq!(decided.plugin.as_deref(), Some("answering"));
    }

    /// 拿到卡片的拒绝或取消之后改成允许：照卡片的，算用户的。卡片 `unavailable`（没有界面）之后作答：算插件的。
    #[tokio::test(start_paused = true)]
    async fn an_approval_listener_cannot_loosen_what_it_got_from_next() {
        use ftai_ext::ApprovalOutcome::{AllowedOnce, Cancelled, Rejected, Unavailable};
        for (card, outcome, answerer) in [
            (Rejected, Rejected, None),
            (Cancelled, Cancelled, None),
            (Unavailable, AllowedOnce, Some("answering")),
        ] {
            // 每轮一个新宿主：监听者挂在宿主的作用域上
            let app = App::new();
            let (bridge, mut plugin) = connect(&app);
            let (answer, waiting) = oneshot::channel();
            answer.send(card).unwrap();
            let (decided, invoke) =
                approval_waterfall(&app, bridge, &mut plugin, waiting, false).await;
            plugin
                .send(json!({ "id": 7, "method": "next", "params": { "chain": invoke["params"]["chain"], "input": invoke["params"]["input"] } }))
                .await;
            assert_eq!(plugin.read().await["result"], json!(card));
            plugin
                .send(json!({ "id": invoke["id"], "result": "allowed-once" }))
                .await;
            let decided = decided.await.unwrap();
            assert_eq!(decided.outcome, outcome);
            assert_eq!(decided.plugin.as_deref(), answerer);
        }
    }

    #[tokio::test]
    async fn a_throwing_agent_created_listener_refuses() {
        let app = App::new();
        let (bridge, mut plugin) = connect(&app);
        let mut listener = Listener {
            bridge,
            scope: app.context().clone(),
            listener: 1,
            point: "agent/created".into(),
            prepend: false,
            plugin: None,
            fail_closed: false,
            preset: None,
        };
        assert!(ftai_ext::visit("agent/created", &mut listener));
        let later = Arc::new(AtomicBool::new(false));
        let asked = later.clone();
        app.context()
            .on::<ftai_ext::AgentCreatedPoint, _, _>(move |_: ftai_ext::AgentCreated| {
                asked.store(true, Ordering::SeqCst);
                async { Ok(()) }
            });
        let created = || ftai_ext::AgentCreated {
            agent: ftai_ext::AgentRef {
                id: "session-a".into(),
                cwd: None,
            },
            source: ftai_ext::AgentSource::Startup,
        };

        let ctx = app.context().clone();
        let refused = tokio::spawn(async move {
            ctx.serial::<ftai_ext::AgentCreatedPoint, RemoteError>(created())
                .await
        });
        let invoke = plugin.read().await;
        assert_eq!(invoke["method"], "invoke");
        assert_eq!(invoke["params"]["point"], "agent/created");
        plugin
            .send(json!({ "id": invoke["id"], "error": { "code": "failed", "message": "draft not ready" } }))
            .await;
        assert_eq!(
            refused.await.unwrap(),
            Err(RemoteError::new("failed", "draft not ready"))
        );
        assert!(
            !later.load(Ordering::SeqCst),
            "later listeners are not asked"
        );

        let ctx = app.context().clone();
        let passed = tokio::spawn(async move {
            ctx.serial::<ftai_ext::AgentCreatedPoint, RemoteError>(created())
                .await
        });
        let invoke = plugin.read().await;
        plugin
            .send(json!({ "id": invoke["id"], "result": null }))
            .await;
        assert_eq!(passed.await.unwrap(), Ok(()));
        assert!(later.load(Ordering::SeqCst));
    }
}

//! 宿主的组合：登记哪些核心插件、各自的配置与随应用分发的 TS 插件清单。可执行文件（main.rs）照它组装插件树，
//! 测试照它组装同一棵（tests/core_toggles.rs）。数据目录可由环境变量指定，应用其余部分的位置、版本与构建开关来自本机的安装
//! （[`install`]），见各项的说明。

mod credentials;
mod daemon;
pub mod extensions;
mod importer;
pub mod install;
mod launch;
mod lifecycle;
mod log;
mod runtime;
mod server;
mod shell_env;
mod tier;

pub use extensions::HostExtensions;
pub use runtime::run_cli;

/// 默认宿主扩展（为空；下游发行版的宿主可传入自定义 [`HostExtensions`]）。
pub const fn default_extensions() -> HostExtensions {
    HostExtensions::empty()
}

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use ftai_agent::remote::EngineConfig;
use ftai_framework::App;
use ftai_llm::routes::LLM;
use serde_json::{Value, json};

use crate::install::{Channel, Install};

/// 宿主把自己的 pid 写进这个环境变量（main.rs 启动时写），随后起的子进程都继承它：agent 的命令、应用内终端、
/// 插件进程与它们再起的子孙。桌面端据此认出「本应用启动的进程」，包括父进程已经退出、被 launchd 收养的孤儿进程
/// （进程树上看不出归属，只能看环境）。值不是这个宿主 pid 的进程不算。
pub const HOST_PID_ENV: &str = "FTAI_HOST_PID";

/// 宿主读写的三个目录，与宿主所在的安装。
#[derive(Debug, Clone)]
pub struct Paths {
    /// 宿主数据目录（`FTAI_HOST_HOME`）。
    pub data_home: PathBuf,
    /// 旧版与主进程共用的数据目录（`FTAI_HOME`）。
    pub ftai_home: PathBuf,
    /// 共享的 agents 目录（`FTAI_AGENTS_HOME`）。
    pub agents_home: PathBuf,
    pub install: Install,
}

impl Paths {
    pub fn from_env() -> anyhow::Result<Paths> {
        let data_home = data_home()?;
        let mut install = Install::load()?;
        // 命令行安装包没有桌面端的日志目录：日志写在数据目录里
        if install.channel == Some(Channel::Cli) && install.log_dir.is_none() {
            install.log_dir = Some(data_home.join("logs"));
        }
        Ok(Paths {
            data_home,
            ftai_home: ftai_home()?,
            agents_home: agents_home()?,
            install,
        })
    }
}

/// 宿主数据目录：启动时给出的 `FTAI_HOST_HOME`（开发版由 `pnpm dev:electron` 给出 `~/.ftai/harness-dev`），没有时 `~/.ftai/harness`。
fn data_home() -> anyhow::Result<PathBuf> {
    match std::env::var_os("FTAI_HOST_HOME").filter(|home| !home.is_empty()) {
        Some(home) => Ok(PathBuf::from(home)),
        None => {
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .ok_or_else(|| anyhow::anyhow!("cannot locate the home directory"))?;
            Ok(PathBuf::from(home).join(".ftai").join("harness"))
        }
    }
}

/// 旧版与主进程共用的数据目录：启动时给出的 `FTAI_HOME`，没有时同主进程的默认值 `~/.ftai`。
fn ftai_home() -> anyhow::Result<PathBuf> {
    match std::env::var_os("FTAI_HOME").filter(|home| !home.is_empty()) {
        Some(home) => Ok(PathBuf::from(home)),
        None => {
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .ok_or_else(|| anyhow::anyhow!("cannot locate the home directory"))?;
            Ok(PathBuf::from(home).join(".ftai"))
        }
    }
}

/// 共享的 agents 目录：`FTAI_AGENTS_HOME`，没有时 `~/.agents`。工作区说明从这里读用户全局的 AGENTS.md，与 0.12 读
/// 同一个文件。0.12 的变量名是 `DSH_AGENTS_HOME`：新名没设时照旧读它，让按 0.12 配过的启动环境照常生效；等更新说明
/// 提示改用新名后的版本再删。
fn agents_home() -> anyhow::Result<PathBuf> {
    let home = || {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .ok_or_else(|| anyhow::anyhow!("cannot locate the home directory"))
    };
    let configured = ["FTAI_AGENTS_HOME", "DSH_AGENTS_HOME"]
        .into_iter()
        .find_map(|name| {
            std::env::var(name)
                .ok()
                .filter(|path| !path.trim().is_empty())
        });
    match configured {
        Some(path) => match path.strip_prefix('~') {
            Some("") => home(),
            Some(rest) if rest.starts_with(['/', '\\']) => Ok(home()?.join(&rest[1..])),
            _ => Ok(PathBuf::from(path)),
        },
        None => Ok(home()?.join(".agents")),
    }
}

/// 应用自己的行（包名）：迁移期共享的 Vue、React 与应用本身（提供挂载界面的 uiRenderer），只有界面一半，排在随应用分发的插件的
/// 最前面。插件的界面一半只能引用这些行（`ftai.client.external`），插件门禁据此拒绝引用别的行的插件
/// （`plugin_client_unavailable`）：组合撤掉一行（如删掉 client-vue）时，引用它的已装插件在执行界面之前就被拒绝、插件页
/// 提示升级，不等加载时缺模块。门禁只认这里写明的一组，不从清单里的其他字段推断。
pub const APP_ROWS: &[&str] = &["@ftai/client-react", "@ftai/client-app"];

/// 随应用分发的一方 TS 插件：插件运行时（`@ftai/plugin-runtime`）的依赖，装在它的 `node_modules/` 下，界面一半也由本宿主
/// 组合进启动图（docs/architecture.md 第 4 步）。应用自己的行（[`APP_ROWS`]）也在这里，排在最前面。
pub struct Bundled {
    /// 包名。
    pub name: &'static str,
    /// 0.12 组合包里的行 id：沿用 0.12「功能」页的开关；0.12 没有的插件为 None。
    pub legacy_row: Option<&'static str>,
    /// 后端是核心插件的功能：绑在这一行上的核心插件（组合名）。非常驻的行随「功能」页的开关一起停用、启用，插件自己不用
    /// 处理开关；常驻行（[`Bundled::resident`]）只在远程停用时停用，开关由核心插件自己跟随（[`ftai_ext::switch`]）。
    pub core: &'static [&'static str],
    /// 不能关的行：应用的两行、必达通道（更新、公告）与内置功能（自选、问题反馈、终端、对话来源）。「功能」页不列，宿主也拒绝关，
    /// 停用记录里有它们也不算。
    pub always_on: bool,
    /// 受远程开关管控的行：服务端说不可用时整行停用，「功能」页不列。只给「FtAi 功能」里的
    /// 一方功能；新的一方功能标上之后，要先在服务端的配置里加上才会出现。
    pub gated: bool,
    /// 受管控行仅在已登录 FtAi 账号时可用：未登录（`subject == None`）时即便服务端公共配置下发了可用，也按不可用整行撤下。
    pub requires_account: bool,
    /// 出厂默认停用：装好之后先关着，用户在「功能与插件」页自己打开。
    pub default_disabled: bool,
    /// 默认停用的行里，这一版才改成默认停用、这台机器上升级前已经在用的：第一次采纳默认值时不关（由插件按自己的数据判断）。
    pub kept_on: bool,
    /// 常驻的一方功能：插件常驻，开关只停工作部分——宿主一半（有的话）与核心插件里
    /// 跟随开关的部分。关着时入口、功能页与设置照常，功能页由应用画关闭的样子。桌面端与只有命令行的宿主共用这份开关
    /// （[`feature_switches`]）。
    pub resident: bool,
    pub config: Value,
}

impl Bundled {
    pub fn new(name: &'static str, legacy_row: Option<&'static str>, config: Value) -> Self {
        Bundled {
            name,
            legacy_row,
            core: &[],
            always_on: false,
            gated: false,
            requires_account: false,
            default_disabled: false,
            kept_on: false,
            resident: false,
            config,
        }
    }
}

pub fn bundled_ts_plugins(paths: &Paths) -> anyhow::Result<Vec<Bundled>> {
    bundled_ts_plugins_with_extensions(paths, &default_extensions())
}

pub fn bundled_ts_plugins_with_extensions(
    paths: &Paths,
    extensions: &HostExtensions,
) -> anyhow::Result<Vec<Bundled>> {
    // 反馈包带上应用版本与近 3 天的应用日志；Guardian 审批记录与 ftai-guardian 写的是同一个文件
    let install = &paths.install;
    let feedback = json!({
        "appVersion": install.version.clone().unwrap_or_default(),
        "logDir": install.log_dir,
        "auditFile": paths.ftai_home.join("audit").join("guardian-approvals.jsonl"),
    });
    // 应用的行：其余插件的界面一半都引用它们，所以排在启动图的最前面；包里没有显示信息，「功能」页不列，也不能关
    let mut rows: Vec<Bundled> = APP_ROWS
        .iter()
        .map(|name| Bundled {
            always_on: true,
            ..Bundled::new(name, None, Value::Null)
        })
        .collect();
    // 内置功能：常开、「功能」页不列。0.12 与 0.14 里关掉过的用户升级后它们重新出现，所以也不沿用 0.12 的开关
    let built_in = |name, config| Bundled {
        always_on: true,
        ..Bundled::new(name, None, config)
    };
    rows.extend([
        built_in("@ftai/plugin-watchlist", Value::Null),
        Bundled::new("@ftai/plugin-market", Some("ftai-market"), Value::Null),
        built_in("@ftai/plugin-feedback", feedback),
        // Office 文档：模型的 documents 工具与右栏的 pptx 预览。officecli 随包分发，没有时预览与 Office 的操作不可用。
        // 0.12 的「功能」页里没有这一行，不沿用开关
        Bundled::new(
            "@ftai/plugin-documents",
            None,
            json!({ "officecli": install.officecli }),
        ),
        // 文档产物框架（Slides 等交互式产物）：托管存储于数据目录下的 artifacts/，内置常开
        built_in(
            "@ftai/plugin-artifacts",
            json!({ "artifactsDir": paths.data_home.join("artifacts") }),
        ),
        // 只有界面一半（后端是核心插件，或没有后端）：不交给插件进程，只进界面插件的启动图。
        // 更新与公告是必达通道，「功能」页里不能关，不沿用 0.12 的开关
        Bundled {
            always_on: true,
            ..Bundled::new("@ftai/plugin-update", None, Value::Null)
        },
        Bundled {
            core: &["announcement"],
            always_on: true,
            ..Bundled::new("@ftai/plugin-announcement", None, Value::Null)
        },
        // 终端的后端是核心插件，作用域撤销时结束全部终端
        Bundled {
            core: &["terminal-controller"],
            ..built_in("@ftai/plugin-terminal-controller", Value::Null)
        },
        // 远程控制的后端同样是核心插件，「功能」页的开关沿用 0.12 组合包的那一行。常驻：这一行的开关就是「允许远程控制
        // 这台电脑」，命令行的 `ftai remote-control on | off` 改的也是它；关着时不连服务端，设置与已配对的设备照常。以前插件
        // 里另有本机开关，升级时这一行照它定一次（开着的照常开着，其余关着），新装的关着
        Bundled {
            core: &["remote-control"],
            gated: true,
            resident: true,
            default_disabled: true,
            kept_on: ftai_plugin_remote_control::switch::in_use_before_upgrade(&paths.data_home),
            ..Bundled::new(
                "@ftai/plugin-remote-control",
                Some("ftai-remote-control"),
                Value::Null,
            )
        },
    ]);
    // 电脑操控：只在能用的系统上（macOS 14 及以上）装这一行，别的系统不装，设置侧栏的入口与它的核心插件一起没有
    // （组合里同样只在这时才有 `computer-use`，见 `composition`）。装好默认关着，用户在设置侧栏的「电脑操控」页打开；
    // 两半一起开关（后端是核心插件）。默认停用会写进 `disabled.json`，所以宿主组合核心插件时一开始就不启用
    // （`disabled_core_plugins`）；系统升到 14 以后这一行第一次出现，同样先关着（默认停用按插件各采纳一次）。
    if ftai_plugin_computer_use::supported() {
        rows.push(Bundled {
            core: &["computer-use"],
            default_disabled: true,
            ..Bundled::new("@ftai/plugin-computer-use", None, Value::Null)
        });
    }
    // 对话来源：只有界面一半，从应用已有的会话消息算出；删掉这一行，卡片里的「来源」与右栏列表一起消失
    rows.push(built_in("@ftai/plugin-sources", Value::Null));
    // 主动助理：后端是 TS 插件的宿主一半，给谁用由远程开关决定。常驻：关着时宿主一半不加载，不读来源、不调模型、不跑会话，
    // 导航入口、功能页与设置页还在。出厂默认关
    rows.push(Bundled {
        gated: true,
        resident: true,
        default_disabled: true,
        ..Bundled::new("@ftai/plugin-superagent", None, Value::Null)
    });
    if let Some(extra) = extensions.bundled_ts_plugins {
        rows.extend(extra(paths)?);
    }
    Ok(rows)
}

/// 0.13 与 0.14.1 的清单里没有、需要补采纳一次 0.12 开关的 0.12 行（原 `@ftai/plugin-acn` 已移出应用，当前为空）。
const LATE_LEGACY_ROWS: &[&str] = &[];

/// 停用的「功能」行绑的核心插件：组合时只记下配置、不启用，在「功能」页打开或远程恢复时再启用。按缓存远程停用的
/// 都算；用户关掉的只算非常驻的行，常驻行的核心插件照常启用、自己跟随开关
/// （[`feature_switches`]）。必达通道的不算。
pub fn disabled_core_plugins(paths: &Paths) -> anyhow::Result<Vec<&'static str>> {
    disabled_core_plugins_with_extensions(paths, &default_extensions())
}

pub fn disabled_core_plugins_with_extensions(
    paths: &Paths,
    extensions: &HostExtensions,
) -> anyhow::Result<Vec<&'static str>> {
    let data_home = &paths.data_home;
    let bundled = bundled_ts_plugins_with_extensions(paths, extensions)?;
    let gated: Vec<&str> = bundled
        .iter()
        .filter(|plugin| plugin.gated && !plugin.always_on)
        .map(|plugin| plugin.name)
        .collect();
    let unavailable = ftai_plugin_host::cached_unavailable(&data_home.join("plugins"), &gated);
    let disabled = user_disabled_rows(paths, &bundled);
    Ok(bundled
        .iter()
        .filter(|plugin| {
            !plugin.always_on
                && (unavailable.contains(plugin.name)
                    || (!plugin.resident && disabled.contains(plugin.name)))
        })
        .flat_map(|plugin| plugin.core.iter().copied())
        .collect())
}

/// 用户关掉的行：先采纳 0.12 的开关与出厂默认停用（各采纳一次），再读 `disabled.json`。
fn user_disabled_rows(paths: &Paths, bundled: &[Bundled]) -> HashSet<String> {
    let data_home = &paths.data_home;
    let legacy_rows: Vec<(String, String)> = bundled
        .iter()
        .filter_map(|plugin| Some((plugin.name.to_owned(), plugin.legacy_row?.to_owned())))
        .collect();
    let default_disabled: Vec<String> = bundled
        .iter()
        .filter(|plugin| plugin.default_disabled && !plugin.always_on)
        .map(|plugin| plugin.name.to_owned())
        .collect();
    let kept_on: Vec<String> = bundled
        .iter()
        .filter(|plugin| plugin.kept_on)
        .map(|plugin| plugin.name.to_owned())
        .collect();
    ftai_plugin_host::disabled_rows_with_defaults(
        &data_home.join("plugins"),
        Some(data_home),
        &legacy_rows,
        LATE_LEGACY_ROWS,
        &default_disabled,
        &kept_on,
    )
}

/// 一方功能的开关（[`ftai_ext::switch`]）：常驻行与绑在上面的核心插件，记在插件目录的 `disabled.json`。桌面端与只有命令行的
/// 宿主都在组合之前打开、提供给核心插件与插件宿主，命令行的 `ftai remote-control on | off` 与「功能与插件」页改的是同一份。
pub fn feature_switches(paths: &Paths) -> anyhow::Result<Arc<ftai_plugin_host::Switches>> {
    feature_switches_with_extensions(paths, &default_extensions())
}

pub fn feature_switches_with_extensions(
    paths: &Paths,
    extensions: &HostExtensions,
) -> anyhow::Result<Arc<ftai_plugin_host::Switches>> {
    let bundled = bundled_ts_plugins_with_extensions(paths, extensions)?;
    // 先采纳默认值：新装的常驻行一开始就关着
    user_disabled_rows(paths, &bundled);
    let resident: Vec<(String, Vec<String>)> = bundled
        .iter()
        .filter(|plugin| plugin.resident && !plugin.always_on)
        .map(|plugin| {
            let cores = plugin.core.iter().map(|core| core.to_string()).collect();
            (plugin.name.to_owned(), cores)
        })
        .collect();
    Ok(ftai_plugin_host::Switches::open(
        &paths.data_home.join("plugins"),
        &resident,
    ))
}

/// 受管控能力键（如 Chrome 扩展的 `@ftai/browser-extension`）的可用性（[`ftai_ext::availability`]）：照 [`feature_switches`]
/// 的做法，宿主在插件启动之前把服务提供到 `ctx` 上（src/runtime.rs；测试支撑 tests/support/composed.rs 照同样的顺序）。
/// 核心插件经 `CAPABILITY_AVAILABILITY` 读；有 TS 插件进程时，插件宿主把拉到的远程结果写进同一份。安装说明给了强制开关
/// （[`Install::browser_extension`] 为 `Some`）时这一键固定开 / 关，不看远程结果，推给界面的也是这个值（`internalOnly` 为 false）；
/// 不强制、又没有 TS 插件进程（命令行宿主）时按不可用。
///
/// 做成「提供到上下文上」而不是只返回读的那一侧：同一份对象既是核心插件读的 `CAPABILITY_AVAILABILITY`，也是插件宿主写入远程
/// 结果的 [`ftai_plugin_host::CAPABILITY_KEYS`]，调用方只调这一行。能力键只有开源宿主登记的 Chrome 扩展这一个，装配层不追加。
pub fn provide_capability_availability(
    ctx: &ftai_framework::Context,
    paths: &Paths,
) -> anyhow::Result<()> {
    let keys = ftai_plugin_host::CapabilityKeys::new(&[(
        ftai_plugin_browser::AVAILABILITY_KEY.to_owned(),
        paths.install.browser_extension,
    )]);
    ctx.provide(
        ftai_ext::availability::CAPABILITY_AVAILABILITY,
        keys.clone() as Arc<dyn ftai_ext::availability::AvailabilityService>,
    )?;
    ctx.provide(ftai_plugin_host::CAPABILITY_KEYS, keys)?;
    Ok(())
}

/// TS 插件进程：安装里有插件运行时目录（`@ftai/plugin-runtime`）与以 Node 方式运行它的可执行文件（应用自带的 Electron）
/// 时启用，没有安装说明的宿主没有。runner、安装插件用的 pnpm 与 node 垫片在运行时目录里的固定位置；用户安装的插件
/// 在数据目录的 `plugins/`，源与白名单同组合包的 package-policy 行（只认 npm 官方源，不核对白名单）。
/// `FTAI_PLUGIN_REGISTRY` 换掉这个源，是本地联调固定插件源的逃生口（走查在签名构建上装本机源里的样例插件），同更新源的
/// `FTAI_UPDATE_FEED_URL`：打包版同样生效，宿主不让登录 shell 的 rc 里的 `FTAI_*` 带进来，只有启动时给出才算。
pub fn ts_plugins(paths: &Paths) -> anyhow::Result<Option<Value>> {
    ts_plugins_with_extensions(paths, &default_extensions())
}

pub fn ts_plugins_with_extensions(
    paths: &Paths,
    extensions: &HostExtensions,
) -> anyhow::Result<Option<Value>> {
    let data_home = &paths.data_home;
    let (Some(runtime), Some(node)) = (&paths.install.plugin_runtime, &paths.install.plugin_node)
    else {
        return Ok(None);
    };
    // 开发用的源（本机 npm 源）：给了时以它为准；不给时用设置页选的插件下载源（默认 npmmirror，见 plugin-host 的 registry）
    let registry = std::env::var("FTAI_PLUGIN_REGISTRY")
        .ok()
        .filter(|value| !value.is_empty());
    Ok(Some(json!({
        // 开发版定时重算界面插件的启动图：界面一半重建后页面就地换上
        "watchClient": paths.install.dev(),
        "node": node,
        "runner": runtime.join("lib").join("runner.js"),
        "cli": paths.install.cli,
        "bundled": bundled_ts_plugins_with_extensions(paths, extensions)?
            .into_iter()
            .map(|plugin| json!({
                "dir": runtime.join("node_modules").join(plugin.name),
                "legacyRow": plugin.legacy_row,
                "core": plugin.core,
                "alwaysOn": plugin.always_on,
                "gated": plugin.gated,
                "requiresAccount": plugin.requires_account,
                "defaultDisabled": plugin.default_disabled,
                "resident": plugin.resident,
                "config": plugin.config,
            }))
            .collect::<Vec<_>>(),
        "packages": {
            "dir": data_home.join("plugins"),
            "pnpm": runtime.join("node_modules").join("pnpm").join("bin").join("pnpm.mjs"),
            "shims": runtime.join("bin"),
            "registry": registry,
            "profileHome": data_home,
            "appRows": APP_ROWS,
        },
    })))
}

/// 模型请求走出网代理：网络服务在时，模型路由每次请求从它取客户端（同 0.12 全部出网走代理）。
fn model_network() -> ftai_framework::PluginSpec {
    use ftai_plugin_network::FTAI_NETWORK;
    ftai_framework::PluginSpec::new(
        "model-network",
        |ctx: ftai_framework::Context, (): ()| async move {
            let routes = ctx
                .get(LLM)
                .ok_or_else(|| anyhow::anyhow!("model route service is gone"))?;
            let network = ctx
                .get(FTAI_NETWORK)
                .ok_or_else(|| anyhow::anyhow!("network service is gone"))?;
            routes.use_client(&ctx, Arc::new(move || network.client()));
            Ok(())
        },
    )
    .inject(&[LLM.name(), FTAI_NETWORK.name()])
}

/// 操作系统网络变化时，自动重试 12 小时内因网络错误失败且用户未后续操作过的顶层对话（每场失败最多 1 次）。
fn network_auto_retry() -> ftai_framework::PluginSpec {
    use ftai_agent::remote::ENGINE;
    use ftai_plugin_network::FTAI_NETWORK;
    ftai_framework::PluginSpec::new(
        "network-auto-retry",
        |ctx: ftai_framework::Context, (): ()| async move {
            let engine = ctx
                .get(ENGINE)
                .ok_or_else(|| anyhow::anyhow!("agent engine service is gone"))?;
            let network = ctx
                .get(FTAI_NETWORK)
                .ok_or_else(|| anyhow::anyhow!("network service is gone"))?;
            let mut changes = network.subscribe_network_change();
            ctx.spawn(async move {
                loop {
                    match changes.recv().await {
                        Ok(()) => {
                            ftai_agent::network_retry::retry_network_failed_sessions(&engine).await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            tracing::debug!(
                                skipped,
                                "network-auto-retry coalesced lagged network change events"
                            );
                            ftai_agent::network_retry::retry_network_failed_sessions(&engine).await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
            Ok(())
        },
    )
    .inject(&[ENGINE.name(), FTAI_NETWORK.name()])
}

/// 登记全部核心插件（不启用）。`config` 是 Agent 核心的配置。
pub fn register_plugins(app: &App, config: EngineConfig) -> anyhow::Result<()> {
    register_plugins_with_extensions(app, config, &default_extensions())
}

pub fn register_plugins_with_extensions(
    app: &App,
    config: EngineConfig,
    extensions: &HostExtensions,
) -> anyhow::Result<()> {
    app.register(ftai_agent::remote::plugin(config))?;
    app.register(ftai_agent::jobs::plugin())?;
    app.register(ftai_agent::jobs::tools::plugin())?;
    app.register(ftai_agent::shell::plugin())?;
    app.register(ftai_agent::shell::pwsh_plugin())?;
    app.register(ftai_agent::fs::plugin())?;
    app.register(ftai_agent::fs::observation::plugin())?;
    app.register(ftai_agent::fs::tools::plugin())?;
    app.register(ftai_agent::search::plugin())?;
    app.register(ftai_agent::present::plugin())?;
    app.register(ftai_agent::spill::plugin())?;
    app.register(ftai_agent::attachments::plugin())?;
    app.register(ftai_agent::ask_user::plugin())?;
    app.register(ftai_agent::todo::plugin())?;
    app.register(ftai_agent::goal::plugin())?;
    app.register(ftai_agent::goal::tools::plugin())?;
    app.register(ftai_agent::orchestrator::plugin())?;
    app.register(ftai_agent::title::plugin())?;
    app.register(ftai_agent::subagent::plugin())?;
    app.register(ftai_agent::working_directory::plugin())?;
    app.register(ftai_plugin_sandbox::plugin())?;
    app.register(ftai_plugin_guardian::plugin())?;
    app.register(ftai_plugin_host::plugin())?;
    app.register(ftai_plugin_credentials_keyring::keyring_plugin())?;
    app.register(ftai_plugin_credentials_keyring::file_plugin())?;
    app.register(ftai_plugin_network::plugin())?;
    app.register(ftai_plugin_web::plugin())?;
    app.register(ftai_plugin_files::plugin())?;
    app.register(ftai_plugin_git::plugin())?;
    app.register(ftai_plugin_workspace::plugin())?;
    app.register(ftai_plugin_terminal_controller::plugin())?;
    app.register(ftai_plugin_sessions::plugin())?;
    app.register(ftai_plugin_schedule::plugin())?;
    app.register(ftai_plugin_remote_control::plugin())?;
    app.register(ftai_plugin_workspace_changes::plugin())?;
    app.register(ftai_plugin_memory::plugin())?;
    app.register(ftai_plugin_personalization::plugin())?;
    app.register(ftai_plugin_mcp::plugin())?;
    app.register(ftai_plugin_visualize::plugin())?;
    app.register(ftai_plugin_skills::plugin())?;
    app.register(ftai_plugin_packs::plugin())?;
    app.register(ftai_plugin_ftai_account::plugin())?;
    app.register(ftai_plugin_data_sources::plugin())?;
    app.register(ftai_plugin_providers::plugin())?;
    app.register(ftai_plugin_announcement::plugin())?;
    app.register(ftai_plugin_web_search::plugin())?;
    app.register(ftai_plugin_browser::plugin())?;
    app.register(ftai_plugin_storage_usage::plugin())?;
    app.register(ftai_plugin_computer_use::plugin())?;
    app.register(model_network())?;
    app.register(network_auto_retry())?;
    app.register(ftai_plugin_importer::plugin())?;
    if let Some(register) = extensions.register_plugins {
        register(app)?;
    }
    Ok(())
}

/// 设置页「存储空间」的各类与位置。一个文件归到包含它的最深那一类：数据目录与 userData 整个登记成
/// 「其他」「应用缓存」，里面登记过的子目录各归各类。子目录名与拥有它的插件里的一致，改了那边要一起改这里。
fn storage_usage(paths: &Paths, extensions: &HostExtensions) -> Value {
    let (data_home, ftai_home, install) = (&paths.data_home, &paths.ftai_home, &paths.install);
    let core = |id: &str, paths: Vec<PathBuf>| json!({ "kind": "core", "id": id, "paths": paths });
    let user_data = install.user_data.as_ref();
    let mut categories = vec![
        // 每轮改动的两侧全文（workspace-changes 插件）也是对话的一部分
        core(
            "sessions",
            vec![
                data_home.join("sessions"),
                data_home.join("workspace-changes"),
            ],
        ),
        core("attachments", vec![data_home.join("attachments")]),
        // git 插件托管的 worktree
        core("worktrees", vec![data_home.join("worktrees")]),
        // 装的第三方插件与 TS 插件的数据、缓存（plugin-host）
        core(
            "plugins",
            vec![
                data_home.join("plugins"),
                data_home.join("plugin-data"),
                data_home.join("plugin-cache"),
            ],
        ),
        // 与旧版共用、现版本在用的用户 Skill、能力包与数据源包；0.12 独有的旧数据不统计
        core(
            "capabilities",
            vec![
                ftai_home.join("skills"),
                ftai_plugin_packs::store::cache_root(ftai_home),
            ],
        ),
        core("dataSources", vec![ftai_home.join("data-sources")]),
    ];
    if let Some(extra) = extensions.storage_categories {
        categories.extend(extra(paths));
    }
    categories.extend([
        // 内置浏览器的 persist: 分区与它的登记（主进程的 browser-storage.ts）
        core(
            "browser",
            user_data
                .map(|dir| vec![dir.join("Partitions"), dir.join("browser")])
                .unwrap_or_default(),
        ),
        core("cache", user_data.into_iter().cloned().collect()),
        // Windows 上在 userData 里，归到这一类
        core("logs", install.log_dir.iter().cloned().collect()),
        // 数据目录里余下的，以及旧版目录下现版本在用的项目记忆、命令规则与审批审计
        core(
            "other",
            vec![
                data_home.clone(),
                ftai_home.join("memories"),
                ftai_home.join("rules"),
                ftai_home.join("audit"),
            ],
        ),
    ]);
    json!({ "categories": categories })
}

/// 核心插件的组合：插件名与配置，按启用顺序。不含 TS 插件进程与导入器两行（由可执行文件按环境加上）。
pub fn composition(paths: &Paths) -> anyhow::Result<Vec<(&'static str, Value)>> {
    composition_with_extensions(paths, &default_extensions())
}

pub fn composition_with_extensions(
    paths: &Paths,
    extensions: &HostExtensions,
) -> anyhow::Result<Vec<(&'static str, Value)>> {
    let data_home = &paths.data_home;
    // 出网代理的设置文件与旧版共用；开发版用旧版开发构建的那一份，同组合包
    let install = &paths.install;
    let desktop = paths.ftai_home.join("desktop");
    let proxy_file = if install.dev() {
        "fetch-proxy-dev.json"
    } else {
        "fetch-proxy.json"
    };
    let mut rows = vec![
        ("agent", Value::Null),
        ("jobs", Value::Null),
        ("tool-jobs", Value::Null),
        ("tool-bash", Value::Null),
        // Windows 上是 pwsh、别处是 bash，各自只在自己的平台注册工具
        ("tool-pwsh", Value::Null),
        ("fs", Value::Null),
        ("fs-observation-policy", Value::Null),
        ("tool-fs", Value::Null),
        ("tool-fs-search", Value::Null),
        ("present", Value::Null),
        ("spill", Value::Null),
        // 附件在数据目录的 attachments/v1，与 0.12 共用
        ("attachments", json!({ "home": data_home })),
        ("tool-ask-user", Value::Null),
        ("tool-todo", Value::Null),
        ("goal", Value::Null),
        ("tool-goal", Value::Null),
        ("orchestrator", Value::Null),
        ("session-title", Value::Null),
        ("subagent", Value::Null),
        ("tool-working-directory", Value::Null),
        // 命令规则：规则文件在 FTAI_HOME/rules（与旧版共用），两个宿主都读，「始终允许」只追加一行
        ("sandbox", json!({ "ftaiHome": paths.ftai_home.clone() })),
        // 「替我审批」：审计与旧版、反馈插件读写同一个文件
        (
            "guardian",
            json!({
                "auditFile": paths.ftai_home.join("audit").join("guardian-approvals.jsonl"),
            }),
        ),
        credentials(paths, extensions),
        ("network", json!({ "configPath": desktop.join(proxy_file) })),
        // 模型的 web_fetch：经不经代理按上面出网插件的设置，限制用默认值（同组合包）
        ("web", json!({})),
        ("files", Value::Null),
        // 托管的 worktree 与交接的事务记录在数据目录下（同 0.12 的 dshHomePath）
        ("git", json!({ "home": data_home })),
        ("workspace", json!({ "home": data_home })),
        (
            "ftai-account",
            json!({
                "home": data_home,
                // 构建时的 VITE_FTAI_BASE_URL、VITE_ACCOUNT_BASE_URL 与应用版本，记在安装说明里
                "ftaiBaseUrl": install.ftai_base_url,
                "accountBaseUrl": install.account_base_url,
                "appVersion": install.version,
            }),
        ),
        // 数据源：包在 FTAI_HOME/data-sources（与旧版共用），启用状态在数据目录，第一次从旧版偏好导入（同组合包）
        (
            "data-sources",
            json!({
                "ftaiHome": paths.ftai_home.clone(),
                "statePath": data_home.join("data-sources.json"),
                "legacyPreferencesPath": install.preferences_file(),
            }),
        ),
        (
            "terminal-controller",
            json!({
                // 同组合包：TUI 按 COLORTERM 用真彩色，TERM_PROGRAM 标出终端程序与应用版本
                "env": {
                    "COLORTERM": "truecolor",
                    "TERM_PROGRAM": "FtAi",
                    "TERM_PROGRAM_VERSION": install.version.clone().unwrap_or_default(),
                },
                // 旧版界面保留 5000 行回滚区；单次输入上限放宽到 1MiB（大段粘贴）
                "scrollback": 5000,
                "maxInputBytes": 1_048_576,
            }),
        ),
        // 模型的 send_file 与 chat_create、侧聊（记录在数据目录的 storages/ftai_sessions.json，与 0.12 共用）
        ("sessions", json!({ "home": data_home })),
        // 已安排的任务（数据目录的 storages/schedule.json，与 0.12 共用），由这里写任务、到点投递
        ("schedule", json!({ "home": data_home })),
        // 每轮改动的两侧全文；快照与副本在数据目录的 workspace-changes 下
        ("workspace-changes", json!({ "home": data_home })),
        // 项目记忆：记忆文件与旧版共用（FTAI_HOME/memories），开关在数据目录（同组合包）
        (
            "memory",
            json!({
                "ftaiHome": paths.ftai_home.clone(),
                "statePath": data_home.join("memories.json"),
            }),
        ),
        // 个性化：回复风格在数据目录的 personalization.json；设置页编辑的个人说明是数据目录的 AGENTS.md
        (
            "personalization",
            json!({
                "hostHome": data_home,
                "agentsHome": paths.agents_home.clone(),
            }),
        ),
        // MCP 服务器：配置在数据目录的 mcp.json（同组合包）
        ("mcp", json!({ "configPath": data_home.join("mcp.json") })),
        // 内置内联可视化：把 widget.html 挂进 ftaiMcp 的内存资源表，注册 visualize_read_guide 与 show_widget
        ("visualize", Value::Null),
        // Skill：用户的在 FTAI_HOME/skills（与旧版共用），开关在数据目录（同组合包）
        (
            "skills",
            json!({
                "ftaiHome": paths.ftai_home.clone(),
                "statePath": data_home.join("skills.json"),
                "agentsHome": paths.agents_home.clone(),
                // 应用自带的 Skill：随本宿主分发的 builtin/skills（apps/rust-host/builtin）；没有安装说明时没有内置的
                "builtinDir": install.skills_dir,
            }),
        ),
        // 能力包：装在 FTAI_HOME/plugins/cache（与旧版共用），开关在数据目录（同组合包）；排在 skills、mcp 之后，登记给它们
        (
            "packs",
            json!({
                "ftaiHome": paths.ftai_home.clone(),
                "statePath": data_home.join("packs.json"),
                // 应用自带的能力包：随本宿主分发的 builtin/packs，同上
                "builtinDir": install.packs_dir,
            }),
        ),
        // 用户添加的第三方模型提供方（profile 补丁里的 llm-pi-ai 行）
        ("providers", json!({ "home": data_home })),
        // 模型的 web_search：经账号插件的 FTAI 联网搜索，已登录且会话开关开着时可见（与模型路由无关）；条数与时限同组合包（10 条、60 秒）
        ("web-search", json!({})),
        // 浏览器工具：「总是允许的网站」在数据目录，第一次从旧版偏好导入。Chrome 扩展开不开放跟随能力键
        // `@ftai/browser-extension` 的可用性（[`provide_capability_availability`]），不在配置里
        (
            "browser",
            json!({
                "sitePermissionsPath": data_home.join("browser-site-permissions.json"),
                "legacyPreferencesPath": install.preferences_file(),
            }),
        ),
        // 远程控制：绑在清单里 @ftai/plugin-remote-control 那一行上。常驻，跟随这一行的开关（命令行的 on | off 改的也是它），
        // 关着就不连服务端。手机建的会话在数据目录的 storages/ftai_remote_control.json，已配对的手机在
        // storages/ftai_remote_control_devices.json（都与 0.12 共用），配对方式在 storages/ftai_remote_control_switch.json，安装
        // 标识与旧版共用。命令行安装的宿主无人值守：开关开着就连，不要求有客户端连着
        (
            "remote-control",
            json!({
                "home": data_home,
                "installationIdPath": paths.ftai_home.join("installation_id"),
                "appVersion": install.version,
                "unattended": install.channel == Some(Channel::Cli),
            }),
        ),
        // 系统公告：定向用的应用版本（同组合包）
        ("announcement", json!({ "appVersion": install.version })),
    ];
    if let Some(extra) = extensions.composition {
        rows.extend(extra(paths)?);
    }
    rows.push(("storage-usage", storage_usage(paths, extensions)));
    // 电脑操控：绑在清单里 @ftai/plugin-computer-use 那一行上，默认停用，用户在设置侧栏的「电脑操控」页打开后两半一起启用。
    // 与那一行同进退，只在能用的系统上组合：不支持时没有那一行也就没有开关，再组合进来就是一个关不掉、常开的后台插件。
    // 「总是允许的应用」名单在数据目录；小程序的位置来自安装说明（开发版是用户目录里的那份，
    // 打包版在 binaries 里），socket 只有开发版才与正式版不同名。
    if ftai_plugin_computer_use::supported() {
        rows.push((
            "computer-use",
            json!({
                "appPermissionsPath": data_home.join("computer-use-apps.json"),
                "appPath": install.computer_use,
                "socketPath": install.computer_use_socket(),
            }),
        ));
    }
    rows.push(("model-network", Value::Null));
    rows.push(("network-auto-retry", Value::Null));
    Ok(rows)
}

/// 组合里的凭据一行（对应 0.12 组合包的凭据两行）：打包版用 `credentials-keyring`，钥匙串经
/// 钥匙串小助手代办（keyring_helper.rs）；开发版与走查设 `FTAI_DEV_FILE_CREDENTIALS=1`，用 FTAI_HOST_HOME 下的文件凭据
/// `credentials-file`。这个变量由开发脚本给出，宿主不会从用户的 rc 文件里带进来（shell_env.rs）。命令行安装包装在没有桌面
/// 会话的机器上，没有钥匙串可用，同样用文件凭据。
fn credentials(paths: &Paths, extensions: &HostExtensions) -> (&'static str, Value) {
    let home = &paths.data_home;
    if paths.install.channel == Some(Channel::Cli)
        || std::env::var("FTAI_DEV_FILE_CREDENTIALS").as_deref() == Ok("1")
    {
        return ("credentials-file", json!({ "home": home }));
    }
    // 开发版用旧版开发构建的那几条，同组合包
    let dev = paths.install.dev();
    let suffix = if dev { "-dev" } else { "" };
    let mut legacy_refs = serde_json::Map::new();
    // 出网代理的密码（network 插件）
    legacy_refs.insert(
        "FTAI_FETCH_PROXY_PASSWORD".to_owned(),
        json!({ "service": "ftai-desktop-fetch-proxy", "account": format!("proxy-password{suffix}") }),
    );
    if let Some(extra) = extensions.legacy_credential_refs {
        legacy_refs.extend(extra(paths));
    }
    (
        "credentials-keyring",
        json!({
            "home": home,
            // 旧版本写在钥匙串里的条目原样共用，新旧版本读写同一条目
            "legacyRefs": legacy_refs,
            // 数据源凭据：旧版每个源一条「Ftai Data Source Credentials / 源 id」，记录 id 是源 id 的十六进制编码
            "legacyRecordScopes": {
                "ftai-data-source": { "service": "Ftai Data Source Credentials" },
            },
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn paths(root: &Path) -> Paths {
        Paths {
            data_home: root.join("host"),
            ftai_home: root.join("ftai"),
            agents_home: root.join("agents"),
            install: Install::default(),
        }
    }

    /// Chrome 扩展的能力键：就是扩展自己的包名。渲染进程读的也是这份
    /// `apps/browser-extension/package.json` 的 `name`（契约：tests/browser-extension-availability-contract.test.ts），两侧同一来源。
    fn browser_extension_key() -> String {
        let manifest =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../browser-extension/package.json");
        let manifest: Value = serde_json::from_slice(&std::fs::read(manifest).unwrap()).unwrap();
        manifest["name"].as_str().unwrap().to_owned()
    }

    /// 有插件运行时的安装（TS 插件进程的配置只在这时才有）。
    fn with_runtime(root: &Path, browser_extension: Option<bool>) -> Paths {
        let mut paths = paths(root);
        paths.install.plugin_runtime = Some(root.join("runtime"));
        paths.install.plugin_node = Some(root.join("node"));
        paths.install.browser_extension = browser_extension;
        paths
    }

    /// 能力键不是插件行：清单里没有这一行（不进「功能与插件」页），也不绑核心插件。
    #[test]
    fn the_capability_key_is_not_a_bundled_row() {
        let root = tempfile::tempdir().unwrap();
        let bundled = bundled_ts_plugins(&with_runtime(root.path(), None)).unwrap();
        let key = browser_extension_key();
        assert_eq!(key, "@ftai/browser-extension");
        assert!(bundled.iter().all(|row| row.name != key));
    }

    /// browser 核心插件的配置里不再有 `chromeEnabled`：它改为按能力键的可用性切换工具。
    #[test]
    fn the_browser_plugin_config_has_no_build_switch() {
        for switch in [None, Some(true), Some(false)] {
            let root = tempfile::tempdir().unwrap();
            let mut paths = paths(root.path());
            paths.install.browser_extension = switch;
            let (_, config) = composition(&paths)
                .unwrap()
                .into_iter()
                .find(|(name, _)| *name == "browser")
                .expect("browser is composed");
            assert!(
                config.get("chromeEnabled").is_none(),
                "browser config still carries chromeEnabled: {config}"
            );
        }
    }

    /// 命令行安装包的凭据存在数据目录的文件里。
    #[test]
    fn the_cli_install_keeps_credentials_in_a_file() {
        let root = tempfile::tempdir().unwrap();
        let mut paths = paths(root.path());
        paths.install.channel = Some(Channel::Cli);
        let (plugin, config) = credentials(&paths, &default_extensions());
        assert_eq!(plugin, "credentials-file");
        assert_eq!(config, json!({ "home": paths.data_home }));
    }

    /// 应用与唯一 React 共享运行时排在最前面、不能关：其余插件的界面一半都引用它们，「功能」页的开关也碰不到它们。
    #[test]
    fn the_application_rows_come_first_and_stay_on() {
        let root = tempfile::tempdir().unwrap();
        let bundled = bundled_ts_plugins(&paths(root.path())).unwrap();
        let first: Vec<(&str, bool)> = bundled
            .iter()
            .take(2)
            .map(|plugin| (plugin.name, plugin.always_on))
            .collect();
        assert_eq!(
            first,
            [("@ftai/client-react", true), ("@ftai/client-app", true)]
        );
    }

    /// 随应用分发的插件（含应用的行自己）的界面一半只引用应用的行：组合撤掉一行（如删掉 client-vue）而漏改了引用它的一方
    /// 插件时，这里当场失败，不等装进用户机器后被门禁拒绝。插件包按包名在仓库的 packages/client/ 与 packages/plugins/ 里找。
    #[test]
    fn bundled_client_halves_reference_only_the_application_rows() {
        let root = tempfile::tempdir().unwrap();
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let mut manifests = std::collections::HashMap::new();
        for parent in ["packages/client", "packages/plugins"] {
            for entry in std::fs::read_dir(repo.join(parent)).unwrap() {
                let Ok(bytes) = std::fs::read(entry.unwrap().path().join("package.json")) else {
                    continue;
                };
                let manifest: Value = serde_json::from_slice(&bytes).unwrap();
                let name = manifest["name"].as_str().unwrap().to_owned();
                manifests.insert(name, manifest);
            }
        }
        let app_rows: Vec<String> = APP_ROWS.iter().map(|row| (*row).to_owned()).collect();
        for row in bundled_ts_plugins(&paths(root.path())).unwrap() {
            let manifest = manifests
                .get(row.name)
                .unwrap_or_else(|| panic!("{} is not in the repository", row.name));
            assert_eq!(
                ftai_plugin_packages::unavailable_rows(manifest, &app_rows),
                Vec::<String>::new(),
                "{} references rows the composition does not provide",
                row.name
            );
        }
    }

    /// 清单里绑的核心插件都在组合里、各只绑一行：启动时停用的行按组合名不启用，名字写错会让宿主起不来。
    #[test]
    fn bound_core_plugins_are_composed_and_bound_once() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let composed: Vec<&str> = composition(&paths)
            .unwrap()
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        let mut bound = Vec::new();
        for row in bundled_ts_plugins(&paths).unwrap() {
            for core in row.core {
                assert!(composed.contains(core), "{} binds {core}", row.name);
                assert!(!bound.contains(core), "{core} is bound twice");
                bound.push(*core);
            }
        }
    }

    /// 电脑操控那一行只在能用的系统上才有（`bundled_ts_plugins`）：不支持时期望里去掉它，其余照旧。
    fn on_this_system(expected: &[&'static str]) -> Vec<&'static str> {
        expected
            .iter()
            .copied()
            .filter(|name| *name != "computer-use" || ftai_plugin_computer_use::supported())
            .collect()
    }

    /// 电脑操控的行与它的核心插件同进退：只在能用的系统上进清单与组合。不支持时两样都没有，
    /// 不会剩下一个没有开关、常开的后台插件，也不会有一个点进去用不了的设置入口。
    #[test]
    fn computer_use_is_bundled_and_composed_only_where_it_runs() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let bundled = bundled_ts_plugins(&paths)
            .unwrap()
            .iter()
            .any(|row| row.name == "@ftai/plugin-computer-use");
        let composed = composition(&paths)
            .unwrap()
            .iter()
            .any(|(name, _)| *name == "computer-use");
        let supported = ftai_plugin_computer_use::supported();
        assert_eq!((bundled, composed), (supported, supported));
    }

    /// 上次拉到的远程可用性：受管控的行除了 `unavailable` 都可用。
    fn cache_availability(paths: &Paths, unavailable: &[&str]) {
        let features: serde_json::Map<String, Value> = bundled_ts_plugins(paths)
            .unwrap()
            .iter()
            .filter(|plugin| plugin.gated)
            .map(|plugin| {
                let available = !unavailable.contains(&plugin.name);
                let value = json!({ "available": available, "internalOnly": false });
                (plugin.name.to_owned(), value)
            })
            .collect();
        let dir = paths.data_home.join("plugins");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("availability.json"),
            json!({ "subject": null, "features": features }).to_string(),
        )
        .unwrap();
    }

    /// 远程开关管控的行：没拉到过可用性时它们绑的核心插件不启用，之后照上次的结果。常驻行（远程控制）的核心插件
    /// 不看用户的开关，自己跟随（[`feature_switches`]）；非常驻的行（电脑操控）照常按出厂默认停用。
    #[test]
    fn gated_rows_follow_the_cached_availability_and_are_off_without_one() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        assert_eq!(
            disabled_core_plugins(&paths).unwrap(),
            on_this_system(&["remote-control", "computer-use"])
        );
        cache_availability(&paths, &[]);
        assert_eq!(
            disabled_core_plugins(&paths).unwrap(),
            on_this_system(&["computer-use"])
        );
    }

    /// 出厂默认关的常驻行开着就读用户的数据或让手机连上：包里要写好开启说明，关着时功能页与开关旁边照它说明开启后会做什么。
    #[test]
    fn resident_rows_that_start_off_explain_what_turning_them_on_does() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let rows: Vec<_> = bundled_ts_plugins(&paths)
            .unwrap()
            .into_iter()
            .filter(|row| row.resident && row.default_disabled)
            .collect();
        // 远程控制与主动助理
        assert_eq!(rows.len(), 2);
        for row in rows {
            let dir = repo
                .join("packages/plugins")
                .join(row.name.trim_start_matches("@ftai/plugin-"));
            for locale in ["en", "zh-CN"] {
                let bytes =
                    std::fs::read(dir.join("locale").join(format!("{locale}.json"))).unwrap();
                let meta: Value = serde_json::from_slice(&bytes).unwrap();
                let notice = meta["meta"]["enableNotice"].as_array();
                assert!(
                    notice.is_some_and(
                        |points| !points.is_empty() && points.iter().all(Value::is_string)
                    ),
                    "{} has no enable notice in {locale}",
                    row.name
                );
            }
        }
    }

    /// 在 0.12 的 profile 补丁里关掉一行。
    fn turn_off_in_0_12(paths: &Paths, id: &str, name: &str) {
        let profile = paths.data_home.join("profiles").join("ftai");
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::write(
            profile.join("cordis.patch.yml"),
            format!("- id: {id}\n  name: '{name}'\n  disabled: true\n"),
        )
        .unwrap();
    }

    /// 从 0.12 直接升上来：随 0.12 开关的行沿用 0.12 的开关，关掉过的记成用户关掉的，没关过的照常（远程控制是常驻行，
    /// 它的核心插件照常启用、自己跟随开关）。
    #[test]
    fn legacy_row_stays_off_when_it_was_turned_off_in_0_12() {
        let untouched = tempfile::tempdir().unwrap();
        let untouched = paths(untouched.path());
        cache_availability(&untouched, &[]);
        assert_eq!(
            disabled_core_plugins(&untouched).unwrap(),
            on_this_system(&["computer-use"])
        );
        let bundled = bundled_ts_plugins(&untouched).unwrap();
        assert!(!user_disabled_rows(&untouched, &bundled).contains("@ftai/plugin-market"));
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        cache_availability(&paths, &[]);
        turn_off_in_0_12(&paths, "ftai-market", "@ftai/plugin-market");
        assert!(user_disabled_rows(&paths, &bundled).contains("@ftai/plugin-market"));
    }

    /// 已经有 `disabled.json` 时：正常 0.12 行不再覆盖用户的选择（`LATE_LEGACY_ROWS` 为空），而处于 `late_rows` 的行会补采纳一次，
    /// 之后在「功能」页重新打开不被补丁盖掉。
    #[test]
    fn the_0_12_toggle_is_adopted_once_after_a_version_without_the_row() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        cache_availability(&paths, &[]);
        turn_off_in_0_12(&paths, "ftai-remote-control", "@ftai/plugin-remote-control");
        let dir = paths.data_home.join("plugins");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("disabled.json"), r#"["@ftai/plugin-watchlist"]"#).unwrap();
        // `LATE_LEGACY_ROWS` 为空时，已有 disabled.json 不再补采纳 0.12 开关，仅首次采纳默认停用项
        assert_eq!(
            disabled_core_plugins(&paths).unwrap(),
            on_this_system(&["computer-use"])
        );

        let bundled = bundled_ts_plugins(&paths).unwrap();
        let legacy_rows: Vec<(String, String)> = bundled
            .iter()
            .filter_map(|plugin| Some((plugin.name.to_owned(), plugin.legacy_row?.to_owned())))
            .collect();
        let default_disabled: Vec<String> = bundled
            .iter()
            .filter(|plugin| plugin.default_disabled && !plugin.always_on)
            .map(|plugin| plugin.name.to_owned())
            .collect();
        let kept_on: Vec<String> = bundled
            .iter()
            .filter(|plugin| plugin.kept_on)
            .map(|plugin| plugin.name.to_owned())
            .collect();
        let adopted = ftai_plugin_host::disabled_rows_with_defaults(
            &dir,
            Some(&paths.data_home),
            &legacy_rows,
            &["ftai-remote-control"],
            &default_disabled,
            &kept_on,
        );
        assert!(
            adopted.contains("@ftai/plugin-remote-control"),
            "{adopted:?}"
        );
        assert!(adopted.contains("@ftai/plugin-watchlist"), "{adopted:?}");

        std::fs::write(dir.join("disabled.json"), r#"["@ftai/plugin-watchlist"]"#).unwrap();
        let second = ftai_plugin_host::disabled_rows_with_defaults(
            &dir,
            Some(&paths.data_home),
            &legacy_rows,
            &["ftai-remote-control"],
            &default_disabled,
            &kept_on,
        );
        assert_eq!(
            second,
            std::collections::HashSet::from(["@ftai/plugin-watchlist".to_owned()])
        );
    }

    /// 停用的行绑的核心插件启动时不启用；必达通道与内置功能记在停用里也不算，常驻行（远程控制）的核心插件照常启用、
    /// 自己跟随开关。
    #[test]
    fn disabled_rows_keep_their_core_plugins_off_except_always_on() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        cache_availability(&paths, &[]);
        let dir = paths.data_home.join("plugins");
        std::fs::write(
            dir.join("disabled.json"),
            r#"["@ftai/plugin-announcement", "@ftai/plugin-terminal-controller", "@ftai/plugin-remote-control", "@ftai/plugin-computer-use"]"#,
        )
        .unwrap();
        assert_eq!(
            disabled_core_plugins(&paths).unwrap(),
            on_this_system(&["computer-use"])
        );
    }
}

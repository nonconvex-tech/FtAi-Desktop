//! 用户安装的 TS 插件：插件目录（`FTAI_HOST_HOME/plugins/`，安装与门禁见 `ftai-plugin-packages`）接进插件进程。
//!
//! - 宿主启动时按插件目录再核对一遍，核对通过的与随应用分发的插件一起交给插件进程，没通过的记为加载失败；
//! - 插件页经宿主协议的 `tsPlugins.*` 列出、安装（含升级）、卸载、停用与启用插件。装卸之后按插件目录重新得出插件清单，
//!   换一个插件进程；停用与启用在同一个进程里生效。插件市场的「全部更新」（`tsPlugins.installBatch`）整批装完只换一次插件进程。
//! - 停用状态记在插件目录的 `disabled.json`（插件名的列表），随应用分发的插件也记在这里，重启后保持。还没有这个文件时
//!   （第一次运行 0.13），随应用分发的插件沿用 0.12 在「功能」页的开关：0.12 由插件管理写在 profile 补丁里它那一行上。
//!   宿主在组合核心插件之前就读（[`disabled_rows`]），停用的行绑的核心插件一开始就不启用。
//! - 开关一个插件（[`TsPlugins::set_enabled`]，宿主协议的 `tsPlugins.setEnabled` 与导入器共用）：记进 `disabled.json`、连同
//!   绑在这一行上的核心插件当场生效。必达通道不能关。
//! - 插件的界面一半随插件清单进出界面插件的启动图（[`crate::client`]）：停用、卸载即去掉，启用、安装即加上，升级后换代。
//! - 卸载（`tsPlugins.uninstall { name, removeData? }`）先在插件进程里停用它、等它收尾（[`TsPlugins::disable`]），再删包、
//!   换插件进程，最后删掉它的缓存目录；`removeData` 为真时连数据目录一起（[`crate::storage`]）。插件同时装在某个 profile 里时
//!   两个目录都不动：目录按包名共用。开发中的插件（[`crate::dev`]）也列在插件页、从这里卸载，删的是开发插件目录里的包。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use ftai_atomic_write::{Loaded, ReadOnly, Rejected, WriteOptions, load, write_file_atomic};
use ftai_framework::Context;
use ftai_plugin_packages::{InstallError, Installer, Rechecked, RunPnpm, VerifiedInstallItem};
use ftai_remote::{Remote, RemoteError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::credentials::CredentialAccess;
use crate::dev::DevPlugins;
use crate::profiles::Profiles;
use crate::storage::{Owners, PluginFiles};
use crate::switches::Switches;
use crate::{LoadFailure, PluginUi, TsPlugin, TsPlugins};

/// [`TsPlugins::set_enabled`] 的失败。
#[derive(Debug)]
pub enum SetEnabledError {
    /// 插件不在插件清单里（没装，或随应用分发的没解析出来）。
    UnknownPlugin(String),
    /// 必达通道（更新、公告）不允许关闭。
    AlwaysOn(String),
    /// 开发中的插件没有开关（[`crate::dev`]），不要了就卸载。
    Developing(String),
    /// 宿主没给插件目录（配置里没有 `packages`），开关记不下来。
    Unmanaged,
    /// 写 `disabled.json` 失败，开关没有生效。
    Save(anyhow::Error),
}

impl std::fmt::Display for SetEnabledError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SetEnabledError::UnknownPlugin(name) => write!(f, "plugin {name} is not loaded"),
            SetEnabledError::AlwaysOn(name) => write!(f, "plugin {name} cannot be turned off"),
            SetEnabledError::Developing(name) => {
                write!(
                    f,
                    "plugin {name} is under development; uninstall it instead"
                )
            }
            SetEnabledError::Unmanaged => f.write_str("the host has no plugin directory"),
            SetEnabledError::Save(error) => write!(f, "saving the plugin toggle failed: {error:#}"),
        }
    }
}

impl std::error::Error for SetEnabledError {}

impl From<SetEnabledError> for RemoteError {
    fn from(error: SetEnabledError) -> RemoteError {
        match error {
            SetEnabledError::UnknownPlugin(_) => {
                RemoteError::new("unknown_plugin", error.to_string())
            }
            SetEnabledError::AlwaysOn(_) => RemoteError::new("always_on", error.to_string()),
            SetEnabledError::Developing(_) => {
                RemoteError::new("plugin_developing", error.to_string())
            }
            _ => RemoteError::internal(error),
        }
    }
}

impl TsPlugins {
    /// 这次开关能不能做：查插件目录与插件清单，不改任何东西。
    pub(crate) fn check_switch(
        &self,
        name: &str,
        enabled: bool,
    ) -> Result<TsPlugin, SetEnabledError> {
        if self.packages.is_none() {
            return Err(SetEnabledError::Unmanaged);
        }
        if self.dev.as_ref().is_some_and(|dev| dev.owns(name)) {
            return Err(SetEnabledError::Developing(name.to_owned()));
        }
        let plugin = self
            .plugins()
            .into_iter()
            .find(|plugin| plugin.name == name)
            .ok_or_else(|| SetEnabledError::UnknownPlugin(name.to_owned()))?;
        if plugin.always_on && !enabled {
            return Err(SetEnabledError::AlwaysOn(name.to_owned()));
        }
        Ok(plugin)
    }

    /// 用户打开或关上一行：记进 `disabled.json`（重启后保持），当场生效（[`TsPlugins::reconcile`]）。常驻的一方功能只停工作
    /// 部分，其余插件两半连同绑定的核心插件一起停用。启用时加载失败不算失败：插件保持启用，失败显示在插件页。与装卸互斥。
    /// 远程停用着的行（[`crate::availability`]）只记下用户的选择，远程恢复时照它生效。
    pub async fn set_enabled(&self, name: &str, enabled: bool) -> Result<(), SetEnabledError> {
        let packages = self.packages.as_ref().ok_or(SetEnabledError::Unmanaged)?;
        let _busy = packages.busy.lock().await;
        // 排队期间清单可能换了，拿到锁之后再查
        self.check_switch(name, enabled)?;
        packages
            .save_disabled(name, !enabled)
            .map_err(SetEnabledError::Save)?;
        self.reconcile(packages).await;
        Ok(())
    }

    /// 让每一行照用户的开关（`disabled.json`）与远程可用性生效：变了的行当场换过去（[`TsPlugins::transition`]）。调用方持有
    /// `busy`。用户的开关、远程可用性与别处改的开关（命令行、插件自己的入口，[`crate::switches`]）都经这里，只有这一条路。
    pub(crate) async fn reconcile(&self, packages: &Packages) {
        let user_disabled = packages.disabled();
        let unavailable = self.remotely_unavailable();
        for plugin in self.plugins() {
            if plugin.always_on {
                continue;
            }
            let withdrawn = plugin.gated && unavailable.contains(&plugin.name);
            let disabled = withdrawn || user_disabled.contains(&plugin.name);
            if (disabled, withdrawn) != (plugin.disabled, plugin.withdrawn) {
                tracing::info!(plugin = %plugin.name, disabled, withdrawn, "plugin row changed");
                self.transition(&plugin, disabled, withdrawn).await;
            }
        }
    }

    /// 把一行换到给定的状态，不记开关。界面一半与绑定的核心插件跟这一行在不在（[`TsPlugin::present`]），宿主一半跟 `disabled`。
    ///
    /// 顺序：撤下时先把界面一半移出启动图（启动壳收到后异步撤下它，宿主不等），再停插件进程里的宿主一半，最后按组合的逆序停
    /// 核心插件；出现时倒过来，核心插件就绪之后宿主一半才加载，界面一半最后出现，第一次调用就找得到方法。常驻行用户关上、
    /// 打开时只有宿主一半动。
    pub(crate) async fn transition(&self, plugin: &TsPlugin, disabled: bool, withdrawn: bool) {
        let name = plugin.name.as_str();
        let next = TsPlugin {
            disabled,
            withdrawn,
            ..plugin.clone()
        };
        let leaving = plugin.present() && !next.present();
        let arriving = !plugin.present() && next.present();
        if arriving {
            self.set_core(&plugin.core, true).await;
        }
        self.set_row_state(name, disabled, withdrawn);
        // 远程可用性变了不经用户的开关，没有别的通知；界面一半出现之前就要读到新状态，否则刚开放的功能显示成未开启
        self.list_changed();
        if leaving {
            self.publish_client();
        }
        if !plugin.disabled && disabled {
            self.stop_host(name).await;
        }
        if leaving {
            self.set_core(&plugin.core, false).await;
        }
        if plugin.disabled
            && !disabled
            && let Err(error) = self.start_host(name).await
        {
            tracing::warn!(plugin = name, "ts plugin failed to load: {error:#}");
        }
        if !leaving {
            self.publish_client();
        }
        // 加载失败没有，到这里才知道
        self.list_changed();
    }

    /// 启停绑定的核心插件：启用按组合顺序、等各自 apply 结束（失败的显示在插件页，见 [`TsPlugins::failures`]），停用按逆序。
    async fn set_core(&self, names: &[String], enabled: bool) {
        let Some(core) = &self.core else { return };
        let ordered: Vec<&String> = if enabled {
            names.iter().collect()
        } else {
            names.iter().rev().collect()
        };
        for name in ordered {
            // 组合名由宿主的清单给出，启动时已核对在组合里；这里失败只可能是宿主正在退出
            if let Err(error) = core.set_enabled(name, enabled) {
                tracing::warn!(plugin = %name, "core plugin was not switched: {error:#}");
                continue;
            }
            if enabled && let Err(error) = core.settled(name).await {
                tracing::warn!(plugin = %name, "core plugin did not settle: {error:#}");
            }
        }
    }
}

/// 插件目录里停用的行（插件名），宿主在组合核心插件之前读：停用的行绑的核心插件不启用。还没有 `disabled.json` 时先采纳
/// 0.12 的开关（`legacy_rows` 是插件名与 0.12 组合包里的行 id，`profile_home` 是 profile 补丁所在的数据目录），与插件目录
/// 第一次运行时的做法是同一个。`late_rows` 是 `disabled.json` 可能已经写下之后才进清单的行（0.12 的行 id），各补采纳一次。
pub fn disabled_rows(
    dir: &std::path::Path,
    profile_home: Option<&std::path::Path>,
    legacy_rows: &[(String, String)],
    late_rows: &[&str],
) -> HashSet<String> {
    disabled_rows_with_defaults(dir, profile_home, legacy_rows, late_rows, &[], &[])
}

/// 同 [`disabled_rows`]，另外采纳「出厂默认停用」的行（`default_disabled` 是插件名）。宿主组合核心插件之前用它，
/// 默认停用的行绑的核心插件一开始就不启用。`kept_on` 是其中这台机器上已经在用的行：只记下已采纳，不停用
/// （见 [`adopt_default_disabled`]）。
pub fn disabled_rows_with_defaults(
    dir: &std::path::Path,
    profile_home: Option<&std::path::Path>,
    legacy_rows: &[(String, String)],
    late_rows: &[&str],
    default_disabled: &[String],
    kept_on: &[String],
) -> HashSet<String> {
    let file = dir.join(DISABLED_FILE);
    let marker = dir.join(ADOPTED_FILE);
    match load(&file, parse_names) {
        // 用户的开关还在里面，只是这会儿读不了：什么都不采纳、不改写
        Loaded::ReadOnly(_) => return HashSet::new(),
        // 开关全丢了，按第一次运行重来：不然采纳过的出厂默认停用的功能会全部变成开着
        Loaded::Recovered { .. } => {
            if let Err(error) = std::fs::remove_file(&marker)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                tracing::warn!("resetting the adopted feature toggles failed: {error}");
            }
        }
        Loaded::Missing | Loaded::Ok(_) => {}
    }
    if let Some(home) = profile_home {
        adopt_legacy_toggles(&file, home, legacy_rows);
        adopt_late_legacy_toggles(&file, &marker, home, legacy_rows, late_rows);
    }
    adopt_default_disabled(&file, &marker, default_disabled, kept_on);
    read_disabled(&file)
}

/// 把「出厂默认停用」写进 `disabled.json`，每个插件只采纳一次，记在 marker 里（`default:<插件名>`）。
///
/// 默认停用是出厂状态，不是用户的开关：不写进文件的话，`disabled.json` 一存在就会被它抹掉（见 [`Packages::current`]）。
/// 采纳之后它就是普通的一条停用记录——用户在「功能」页打开它时这条被删掉，之后不再被重新写回。
///
/// `kept_on`：本来默认开着、这一版才改成默认停用的行，这台机器上升级前已经在用的（由宿主按插件自己的数据判断）。它们同样
/// 记下已采纳、以后不再采纳，但不写进停用记录：升级不该把正在用的功能关掉。
fn adopt_default_disabled(
    file: &std::path::Path,
    marker: &std::path::Path,
    default_disabled: &[String],
    kept_on: &[String],
) {
    if default_disabled.is_empty() {
        return;
    }
    let mut adopted = read_disabled(marker);
    let pending: Vec<&String> = default_disabled
        .iter()
        .filter(|name| !adopted.contains(&default_marker(name)))
        .collect();
    if pending.is_empty() {
        return;
    }
    let mut disabled = read_disabled(file);
    for name in pending {
        if !kept_on.contains(name) {
            disabled.insert(name.clone());
        }
        adopted.insert(default_marker(name));
    }
    if let Err(error) = write_disabled(file, disabled.into_iter().collect())
        .and_then(|()| write_disabled(marker, adopted.into_iter().collect()))
    {
        tracing::warn!("saving the default-disabled plugins failed: {error:#}");
    }
}

fn default_marker(name: &str) -> String {
    format!("default:{name}")
}

/// 插件目录还没有 `disabled.json` 时，把 0.12 profile 补丁里关掉的行记进去。补丁读不懂时不记、下次启动再试；读懂了就写下
/// 文件（哪怕是空的），之后只认它，用户在 0.13 里的开关不被补丁盖掉。
fn adopt_legacy_toggles(
    file: &std::path::Path,
    home: &std::path::Path,
    legacy_rows: &[(String, String)],
) {
    if file.exists() {
        return;
    }
    let patch = ftai_profile::ProfilePatch::new(home);
    let mut disabled = Vec::new();
    for (name, row) in legacy_rows {
        match patch.disabled(row) {
            Ok(Some(true)) => disabled.push(name.clone()),
            Ok(_) => {}
            Err(error) => {
                tracing::warn!("reading the 0.12 feature toggles failed: {error:#}");
                return;
            }
        }
    }
    if let Err(error) = write_disabled(file, disabled) {
        tracing::warn!("saving the 0.12 feature toggles failed: {error:#}");
    }
}

/// 补采纳后来才进清单的行：升过没有这一行的版本的用户已经有 `disabled.json`，第一次的采纳不会再读补丁，他们在 0.12 里关掉的
/// 功能升级后不该被打开。每行只采纳一次，记在 `marker` 里，之后只认 `disabled.json`，用户在「功能」页重新打开的不被补丁盖掉。
/// 补丁读不懂时不记，下次启动再试。
fn adopt_late_legacy_toggles(
    file: &std::path::Path,
    marker: &std::path::Path,
    home: &std::path::Path,
    legacy_rows: &[(String, String)],
    late_rows: &[&str],
) {
    let mut adopted = read_disabled(marker);
    let pending: Vec<&(String, String)> = legacy_rows
        .iter()
        .filter(|(_, row)| late_rows.contains(&row.as_str()) && !adopted.contains(row))
        .collect();
    if pending.is_empty() {
        return;
    }
    let patch = ftai_profile::ProfilePatch::new(home);
    let mut disabled = read_disabled(file);
    for (name, row) in pending {
        match patch.disabled(row) {
            Ok(Some(true)) => {
                disabled.insert(name.clone());
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!("reading the 0.12 feature toggles failed: {error:#}");
                return;
            }
        }
        adopted.insert(row.clone());
    }
    if let Err(error) = write_disabled(file, disabled.into_iter().collect())
        .and_then(|()| write_disabled(marker, adopted.into_iter().collect()))
    {
        tracing::warn!("saving the 0.12 feature toggles failed: {error:#}");
    }
}

/// 停用的插件名，只用来看。文件不在、坏了或读不了时都当作没有停用的（停用不是安全边界）。
pub(crate) fn read_disabled(file: &std::path::Path) -> HashSet<String> {
    disabled_for_update(file).unwrap_or_default()
}

/// 停用的插件名，要在它上面改时用：读不了时报错，不拿空的去盖用户原来的开关。
pub(crate) fn disabled_for_update(file: &std::path::Path) -> Result<HashSet<String>, ReadOnly> {
    Ok(load(file, parse_names).for_update()?.unwrap_or_default())
}

fn parse_names(bytes: &[u8]) -> Result<HashSet<String>, Rejected> {
    serde_json::from_slice(bytes).map_err(|error| Rejected::Corrupt(error.to_string()))
}

pub(crate) fn write_disabled(file: &std::path::Path, mut names: Vec<String>) -> anyhow::Result<()> {
    names.sort();
    let text = serde_json::to_vec_pretty(&names)?;
    write_file_atomic(
        file,
        &text,
        WriteOptions {
            mode: 0o644,
            dir_mode: None,
        },
    )?;
    Ok(())
}

pub(crate) const DISABLED_FILE: &str = "disabled.json";
/// 已经补采纳过 0.12 开关的行（[`adopt_late_legacy_toggles`]）。
const ADOPTED_FILE: &str = "legacy-toggles-adopted.json";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackagesConfig {
    /// 插件目录。
    pub dir: PathBuf,
    /// 开发用的 npm 源（http(s) 地址，`FTAI_PLUGIN_REGISTRY`）：给了时以它为准；不给时用设置页选的下载源
    /// （[`crate::registry`]）。
    #[serde(default)]
    pub registry: Option<String>,
    /// 服务端白名单地址；不给时不核对白名单。
    #[serde(default)]
    pub allowlist_url: Option<String>,
    /// 宿主数据目录（`FTAI_HOST_HOME`）：插件目录还没有 `disabled.json` 时，从这里的 profile 补丁读 0.12 的开关；不给时不读。
    #[serde(default)]
    pub profile_home: Option<PathBuf>,
    /// 宿主组合里应用自己的行（包名）：已装插件的界面一半只能引用这些行，引用别的行的不装、不加载
    /// （`plugin_client_unavailable`）。由组合写明、必须给出，不从随应用分发的插件里推断。
    pub app_rows: Vec<String>,
}

/// 按配置管理插件目录的安装器，用随应用分发的 pnpm，从 `registry` 安装。
fn installer(pnpm: RunPnpm, config: &PackagesConfig, registry: &str) -> anyhow::Result<Installer> {
    Installer::new(
        config.dir.clone(),
        pnpm,
        registry,
        config.allowlist_url.clone(),
        config.app_rows.clone(),
    )
}

pub(crate) struct Packages {
    pub(crate) installer: Installer,
    /// 随应用分发的插件，与其中解析不出来的。
    bundled: Vec<TsPlugin>,
    unresolved: Vec<LoadFailure>,
    /// 一方插件与应用自己的名字（含解析不出来的）：插件目录里同名的包拿得到一方身份，不装、不加载。
    reserved: HashSet<String>,
    /// 同一时间只做一项管理操作：两次装卸各自换插件进程会互相打断。
    pub(crate) busy: tokio::sync::Mutex<()>,
    /// 开发用的源（[`PackagesConfig::registry`]）：给了时设置页的下载源只记下、不生效。
    registry_override: Option<String>,
    /// 宿主提供的开关（[`Switches`]）：用户插件目录的 `disabled.json` 只经它读写，核心插件与别处改的开关才看得到；
    /// profile 的插件目录与测试没有，直接读写文件。
    switches: Option<Arc<Switches>>,
}

impl Packages {
    pub(crate) fn new(
        pnpm: RunPnpm,
        config: &PackagesConfig,
        bundled: Vec<TsPlugin>,
        unresolved: Vec<LoadFailure>,
        legacy_rows: &[(String, String)],
        default_disabled: &[String],
    ) -> anyhow::Result<Packages> {
        let registry = crate::registry::effective(config.registry.as_deref(), &config.dir);
        let installer = installer(pnpm, config, &registry)?;
        let reserved = bundled
            .iter()
            .map(|plugin| plugin.name.clone())
            .chain(unresolved.iter().map(|failure| failure.name.clone()))
            .chain(config.app_rows.iter().cloned())
            .collect();
        let packages = Packages {
            installer,
            bundled,
            unresolved,
            reserved,
            busy: tokio::sync::Mutex::new(()),
            registry_override: config.registry.clone(),
            switches: None,
        };
        if let Some(home) = &config.profile_home {
            adopt_legacy_toggles(&packages.disabled_file(), home, legacy_rows);
        }
        // 出厂默认停用不看 `profile_home`：有没有 0.12 的数据都要记下来，否则 `current()` 会用
        // `disabled.json` 的覆盖逻辑把它抹掉。
        adopt_default_disabled(
            &packages.disabled_file(),
            &packages.installer.dir().join(ADOPTED_FILE),
            default_disabled,
            // 宿主组合核心插件时（`disabled_rows_with_defaults`）已经按已在用的行采纳过，这里只补那时还没有的行
            &[],
        );
        Ok(packages)
    }

    /// 一个 profile 的插件目录（[`crate::profiles`]）：没有随应用分发的插件，也没有 0.12 的开关可采纳；直接安装的插件
    /// 可以是本地包文件。`reserved` 是一方插件的名字，同名的同样不装、不加载。`registry` 是用户插件目录实际用的源。
    pub(crate) fn profile(
        pnpm: RunPnpm,
        config: &PackagesConfig,
        reserved: HashSet<String>,
        registry: &str,
    ) -> anyhow::Result<Packages> {
        let installer = installer(pnpm, config, registry)?.allow_local_tarballs();
        Ok(Packages {
            installer,
            bundled: Vec::new(),
            unresolved: Vec::new(),
            reserved,
            busy: tokio::sync::Mutex::new(()),
            registry_override: config.registry.clone(),
            switches: None,
        })
    }

    /// 设置页选的下载源。
    pub(crate) fn registry_choice(&self) -> crate::registry::PluginRegistry {
        crate::registry::read(self.dir())
    }

    /// 现在用的下载源地址：开发用的源优先，否则是设置页选的（同安装器）。
    pub(crate) fn registry_url(&self) -> String {
        crate::registry::effective(self.registry_override.as_deref(), self.dir())
    }

    /// 换下载源：记进插件目录，之后的安装就用它；开发用的源给了时只记下、不生效。等进行中的装卸结束再换。
    pub(crate) async fn set_registry(
        &self,
        choice: crate::registry::PluginRegistry,
    ) -> anyhow::Result<()> {
        let _busy = self.busy.lock().await;
        crate::registry::write(self.dir(), choice)?;
        if self.registry_override.is_none() {
            self.installer.set_registry(choice.url()).await?;
        }
        Ok(())
    }

    /// 插件目录。
    pub(crate) fn dir(&self) -> &std::path::Path {
        self.installer.dir()
    }

    fn disabled_file(&self) -> PathBuf {
        self.installer.dir().join(DISABLED_FILE)
    }

    /// 交给宿主的开关读写 `disabled.json`（同一个插件目录时）。
    pub(crate) fn with_switches(mut self, switches: Option<Arc<Switches>>) -> Packages {
        self.switches = switches.filter(|switches| switches.dir() == self.dir());
        self
    }

    pub(crate) fn switches(&self) -> Option<&Arc<Switches>> {
        self.switches.as_ref()
    }

    pub(crate) fn disabled(&self) -> HashSet<String> {
        match &self.switches {
            Some(switches) => switches.disabled(),
            None => read_disabled(&self.disabled_file()),
        }
    }

    fn save_disabled(&self, name: &str, disabled: bool) -> anyhow::Result<()> {
        if let Some(switches) = &self.switches {
            return switches.save(name, disabled);
        }
        let mut names = disabled_for_update(&self.disabled_file())?;
        if disabled {
            names.insert(name.to_owned());
        } else {
            names.remove(name);
        }
        write_disabled(&self.disabled_file(), names.into_iter().collect())
    }

    pub(crate) fn is_bundled_name(&self, name: &str) -> bool {
        self.reserved.contains(name)
    }

    /// 该交给插件进程的插件：随应用分发的，加上插件目录里再核对通过的；停用状态照 `disabled.json`，受管控的行另外照远程停用
    /// （`remotely_unavailable`，[`crate::availability`]）。
    /// 没通过的作为加载失败（错误码与参数同安装门禁的拒绝），插件页据此标出；它们两半都不加载（界面一半不进启动图，
    /// 宿主一半不交给插件进程），包与停用记录不动，升级或卸载后恢复。插件目录读不懂时只加载随应用分发的，不连累它们。
    pub(crate) async fn current(
        &self,
        remotely_unavailable: &HashSet<String>,
    ) -> (Vec<TsPlugin>, Vec<LoadFailure>) {
        let disabled = self.disabled();
        let rechecked = self.installer.recheck().await.unwrap_or_else(|error| {
            tracing::error!(
                "plugin directory unreadable, installed plugins are not loaded: {error:#}"
            );
            Rechecked::default()
        });
        let mut plugins = self.bundled.clone();
        let mut skipped = self.unresolved.clone();
        // 目录里已有与一方插件同名的包（装门禁之前装下的）：不加载，免得拿到一方身份
        let (reserved, verified): (Vec<_>, Vec<_>) = rechecked
            .verified
            .into_iter()
            .partition(|plugin| self.is_bundled_name(&plugin.name));
        for plugin in reserved {
            tracing::warn!(plugin = %plugin.name, "installed plugin shares a first-party name, not loaded");
            skipped.push(LoadFailure {
                name: plugin.name.clone(),
                code: RESERVED_NAME.into(),
                message: reserved_name_error(&plugin.name).message,
                service: None,
                replacement: None,
                rows: None,
            });
        }
        skipped.extend(rechecked.rejected.into_iter().map(|(name, rejection)| {
            tracing::warn!(plugin = %name, "installed plugin is not loaded: {rejection}");
            LoadFailure {
                name,
                code: rejection.code().into(),
                message: rejection.to_string(),
                service: None,
                replacement: None,
                rows: rejection.rows(),
            }
        }));
        for plugin in verified {
            let dir = self.installer.package_dir(&plugin);
            let resolved =
                ftai_plugin_packages::host_entry(&dir, &plugin.manifest).and_then(|entry| {
                    Ok((
                        entry,
                        ftai_plugin_packages::host_rows(&dir, &plugin.manifest)?,
                        PluginUi::read(&dir, &plugin.manifest)?,
                        // 门禁已经核对过写法
                        ftai_plugin_packages::declared_capabilities(&plugin.manifest)
                            .map_err(|reason| anyhow::anyhow!("{reason}"))?,
                    ))
                });
            match resolved {
                Ok((entry, rows, ui, capabilities)) => plugins.push(TsPlugin {
                    name: plugin.name,
                    entry: entry.map(|entry| entry.to_string_lossy().into_owned()),
                    config: Value::Null,
                    rows,
                    first_party: false,
                    capabilities,
                    disabled: false,
                    version: Some(plugin.version),
                    ui,
                    core: Vec::new(),
                    always_on: false,
                    gated: false,
                    requires_account: false,
                    resident: false,
                    withdrawn: false,
                }),
                Err(error) => skipped.push(LoadFailure {
                    name: plugin.name,
                    code: "plugin_unsupported".into(),
                    message: format!("{error:#}"),
                    service: None,
                    replacement: None,
                    rows: None,
                }),
            }
        }
        for plugin in &mut plugins {
            // 必达通道记在停用里也不算（宿主不会写进去，文件是手改的）
            plugin.withdrawn =
                !plugin.always_on && plugin.gated && remotely_unavailable.contains(&plugin.name);
            plugin.disabled =
                !plugin.always_on && (plugin.withdrawn || disabled.contains(&plugin.name));
        }
        (plugins, skipped)
    }
}

/// 交给插件进程的清单：用户插件目录的（含随应用分发的），后面接上开发插件（[`DevPlugins::extend`]）。
pub(crate) async fn compose(
    packages: &Packages,
    dev: Option<&DevPlugins>,
    remotely_unavailable: &HashSet<String>,
) -> (Vec<TsPlugin>, Vec<LoadFailure>) {
    let (mut plugins, mut skipped) = packages.current(remotely_unavailable).await;
    if let Some(dev) = dev {
        dev.extend(&mut plugins, &mut skipped).await;
    }
    (plugins, skipped)
}

impl TsPlugins {
    /// 按插件目录与开发插件目录重新得出插件清单，换插件进程。调用方持有用户插件目录的 `busy`。
    pub(crate) async fn reload(&self) -> anyhow::Result<()> {
        let Some(packages) = &self.packages else {
            return Ok(());
        };
        let (plugins, skipped) =
            compose(packages, self.dev.as_deref(), &self.remotely_unavailable()).await;
        self.set_plugins(plugins, skipped).await
    }
}

/// 插件页的一项。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginItem {
    name: String,
    /// 装在插件目录里的插件的版本；随应用分发的为 None。
    version: Option<String>,
    first_party: bool,
    enabled: bool,
    /// 再核对没通过或加载失败。
    failure: Option<LoadFailure>,
    /// 「功能」页的名称与说明（包里 `locale/*.json` 的 `meta`），按小写的语言 id；包里没有时不给。
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<std::collections::BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<std::collections::BTreeMap<String, String>>,
    /// 插件说明自己的数据是什么（`meta.data`），卸载确认里用；包里没有时不给。
    #[serde(skip_serializing_if = "Option::is_none")]
    data_label: Option<std::collections::BTreeMap<String, String>>,
    /// 开启前要用户确认的说明（`meta.enableNotice`），按小写的语言 id；包里没有时不给。
    #[serde(skip_serializing_if = "Option::is_none")]
    enable_notice: Option<std::collections::BTreeMap<String, Vec<String>>>,
    /// 停用前确认框的正文（`meta.disableNotice`），按小写的语言 id；包里没有时不给，停用照旧是开关。
    #[serde(skip_serializing_if = "Option::is_none")]
    disable_notice: Option<std::collections::BTreeMap<String, String>>,
    /// 插件声明的能力，详情页列出；契约早于 2.3.0、不用声明的插件不给（详情页标「未声明能力」）。
    #[serde(skip_serializing_if = "Option::is_none")]
    capabilities: Option<ftai_ext::Capabilities>,
    /// 开发中的插件（[`crate::dev`]）：插件页标出，没有开关。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    dev: bool,
}

fn list(service: &TsPlugins, packages: &Packages) -> Vec<PluginItem> {
    let failures = service.failures();
    let developing = service
        .dev
        .as_ref()
        .map(|dev| dev.listed())
        .unwrap_or_default();
    let failure = |name: &str| {
        failures
            .iter()
            .find(|failure| failure.name == name)
            .cloned()
    };
    let mut items: Vec<PluginItem> = service
        .plugins()
        .into_iter()
        .map(|plugin| PluginItem {
            failure: failure(&plugin.name),
            dev: developing.contains(&plugin.name),
            enabled: !plugin.disabled,
            version: plugin.version,
            first_party: plugin.first_party,
            name: plugin.name,
            title: plugin.ui.title,
            description: plugin.ui.description,
            data_label: plugin.ui.data_label,
            enable_notice: plugin.ui.enable_notice,
            disable_notice: plugin.ui.disable_notice,
            capabilities: plugin.capabilities,
        })
        .collect();
    // 再核对没通过的插件不在插件进程里，照样列出，便于卸载
    let disabled = packages.disabled();
    for skipped in service.skipped.lock().iter() {
        if !items.iter().any(|item| item.name == skipped.name) {
            items.push(PluginItem {
                name: skipped.name.clone(),
                version: None,
                first_party: false,
                enabled: !disabled.contains(&skipped.name),
                failure: Some(skipped.clone()),
                title: None,
                description: None,
                data_label: None,
                enable_notice: None,
                disable_notice: None,
                capabilities: None,
                dev: developing.contains(&skipped.name),
            });
        }
    }
    items
}

/// 安装的失败：门禁拒绝时 `details.packages` 是列出的包，插件页照错误码翻译、列出它们；组合不提供界面一半所引用的行时
/// 另有 `details.rows`（那些行）。已装插件查不到时 `details.packages` 是造成它的插件。
const RESERVED_NAME: &str = "reserved_plugin_name";

/// 安装说明里的包名：`name`、`name@版本`、`@scope/name@版本` 都取出 name。
pub(crate) fn spec_name(spec: &str) -> &str {
    let at = spec.strip_prefix('@').map_or(0, |_| 1);
    match spec[at..].find('@') {
        Some(end) => &spec[..at + end],
        None => spec,
    }
}

/// 与随应用分发的插件同名：`details.packages` 带上这个包名，插件页按错误码翻译。
pub(crate) fn reserved_name_error(name: &str) -> RemoteError {
    RemoteError::new(
        RESERVED_NAME,
        format!("{name} is the name of a bundled plugin"),
    )
    .with_details(serde_json::json!({ "packages": [name] }))
}

pub(crate) fn install_error(error: InstallError) -> RemoteError {
    let remote = RemoteError::new(error.code(), error.to_string());
    match &error {
        InstallError::Rejected(rejection) => {
            let mut details = serde_json::json!({ "packages": rejection.packages() });
            if let Some(rows) = rejection.rows() {
                details["rows"] = serde_json::json!(rows);
            }
            remote.with_details(details)
        }
        InstallError::InstalledUnavailable { plugins } => {
            remote.with_details(serde_json::json!({ "packages": plugins }))
        }
        InstallError::IntegrityMismatch(package) => {
            remote.with_details(serde_json::json!({ "packages": [package] }))
        }
        InstallError::PackageNotFound { package } => {
            remote.with_details(serde_json::json!({ "packages": [package] }))
        }
        InstallError::VersionNotFound { spec, latest } => {
            let mut details = serde_json::json!({ "packages": [spec] });
            if let Some(latest) = latest {
                details["latest"] = serde_json::json!(latest);
            }
            remote.with_details(details)
        }
        InstallError::DependencyUnavailable { package } => match package {
            Some(package) => remote.with_details(serde_json::json!({ "packages": [package] })),
            None => remote,
        },
        InstallError::ReleaseCooldown { packages } if !packages.is_empty() => {
            remote.with_details(serde_json::json!({ "packages": packages }))
        }
        InstallError::RegistryAuthRequired {
            package: Some(package),
        } => remote.with_details(serde_json::json!({ "packages": [package] })),
        _ => remote,
    }
}

#[derive(Deserialize)]
struct Install {
    spec: String,
    /// 插件市场安装：要求的完整性哈希，`spec` 这时必须是精确的「包名@版本」（[`Installer::install_verified`]）。
    #[serde(default)]
    integrity: Option<String>,
}

/// `tsPlugins.installBatch` 的参数：插件市场给的精确版本与完整性哈希（每项同 `tsPlugins.install` 带 `integrity` 时）。
#[derive(Deserialize)]
struct InstallBatch {
    items: Vec<VerifiedInstallItem>,
}

/// 批量安装里没装上的一项：错误码与说明同 `tsPlugins.install` 的失败，`details` 里的结构化字段摊开。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BatchInstallFailure {
    pub name: String,
    pub code: String,
    /// 给日志看的说明，不翻译。
    pub message: String,
    /// 被拒的包，或造成失败的已装插件/版本（同 `details.packages`）。
    pub packages: Vec<String>,
    /// `plugin_client_unavailable` 时组合不提供的行（同 `details.rows`）。
    pub rows: Vec<String>,
    /// `version_not_found` 时当前源上的最新版本（同 `details.latest`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest: Option<String>,
}

impl BatchInstallFailure {
    fn new(name: String, error: RemoteError) -> BatchInstallFailure {
        let list = |key: &str| -> Vec<String> {
            error
                .details
                .as_ref()
                .and_then(|details| details.get(key))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        };
        let latest = error
            .details
            .as_ref()
            .and_then(|details| details.get("latest"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let (packages, rows) = (list("packages"), list("rows"));
        BatchInstallFailure {
            name,
            code: error.code,
            message: error.message,
            packages,
            rows,
            latest,
        }
    }
}

/// `tsPlugins.installBatch` 的结果：装上的与没装上的，各按请求的顺序。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
pub struct BatchInstallResult {
    pub succeeded: Vec<String>,
    pub failed: Vec<BatchInstallFailure>,
}

#[derive(Deserialize)]
struct SetRegistry {
    registry: crate::registry::PluginRegistry,
}

#[derive(Deserialize)]
struct Named {
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Uninstall {
    name: String,
    /// 连数据目录一起删（用户在卸载确认里勾选的）；缓存目录总是删。
    #[serde(default)]
    remove_data: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Uninstalled {
    plugins: Vec<PluginItem>,
    /// 要删的目录里有挪不走的（Windows 上文件正被占用），原样留在磁盘上，存储空间页能稍后再删。
    left_behind: bool,
}

#[derive(Deserialize)]
struct StorageQuery {
    #[serde(default)]
    name: Option<String>,
}

/// 插件管理的宿主协议方法共用的状态。
pub(crate) struct Managed {
    pub service: Arc<TsPlugins>,
    pub packages: Arc<Packages>,
    pub credentials: Arc<CredentialAccess>,
    /// 「插件权限」：卸载时去掉插件的授权。
    pub trust: Arc<crate::trust::Trust>,
    pub files: Arc<PluginFiles>,
    /// 没有插件目录时没有 profile；有插件目录时总有。
    pub profiles: Option<Arc<Profiles>>,
    /// 开发插件目录（[`crate::dev`]），同 profile。
    pub dev: Option<Arc<DevPlugins>>,
}

impl Managed {
    /// 磁盘上的插件归谁：桌面端的（含再核对没通过的、插件目录里装着的）与各 profile 里的。
    async fn owners(&self) -> Owners {
        let plugins = self.service.plugins();
        let mut owners = Owners {
            bundled: plugins
                .iter()
                .filter(|plugin| plugin.first_party)
                .map(|plugin| plugin.name.clone())
                .collect(),
            installed: plugins
                .iter()
                .filter(|plugin| !plugin.first_party)
                .map(|plugin| plugin.name.clone())
                .collect(),
            profile: self
                .profiles
                .as_ref()
                .map(|profiles| profiles.installed_names())
                .unwrap_or_default(),
            titles: plugins
                .into_iter()
                .filter_map(|plugin| Some((plugin.name, plugin.ui.title?)))
                .collect(),
        };
        owners.installed.extend(
            self.service
                .skipped
                .lock()
                .iter()
                .map(|failure| failure.name.clone()),
        );
        if let Ok(installed) = self.packages.installer.installed_versions().await {
            owners
                .installed
                .extend(installed.into_iter().map(|(name, _)| name));
        }
        // 开发插件目录里装着的都算装着（没加载的也算）：数据不当作卸载后的残留
        if let Some(dev) = &self.dev {
            owners.installed.extend(dev.installed().await);
        }
        owners
    }

    /// 这个名字装在用户的插件目录里（含再核对没通过的）：开发插件不能与它同名。
    pub(crate) async fn installed_regularly(&self, name: &str) -> bool {
        let developing = self
            .dev
            .as_ref()
            .map(|dev| dev.listed())
            .unwrap_or_default();
        let listed = self
            .service
            .plugins()
            .iter()
            .any(|plugin| plugin.name == name && !developing.contains(name))
            || self
                .service
                .skipped
                .lock()
                .iter()
                .any(|failure| failure.name == name && !developing.contains(name));
        listed
            || self
                .packages
                .installer
                .installed_versions()
                .await
                .is_ok_and(|installed| installed.iter().any(|(installed, _)| installed == name))
    }

    /// 从 `from`（用户的或开发插件的目录）卸载一个插件：先在插件进程里停用、等它收尾，再删包、换插件进程，最后删目录、清掉凭据
    /// 与授权（见模块说明）。返回有没有挪不走的目录留在磁盘上。调用方持有用户插件目录的 `busy`。
    pub(crate) async fn uninstall_from(
        &self,
        from: &Packages,
        name: &str,
        remove_data: bool,
    ) -> Result<bool, RemoteError> {
        let Managed {
            service,
            credentials,
            files,
            ..
        } = self;
        // 界面一半先离开启动图，再删包；换完插件进程（清单已更新）之后才放下
        let _withdrawn = service.withdraw_client(name);
        // 先在插件进程里停用：插件在收尾里停掉自己起的进程，删目录时不再有人用里面的文件。停用失败不挡卸载
        let running = service.running(name);
        if running && let Err(error) = service.disable(name).await {
            tracing::warn!(
                plugin = name,
                "cannot disable before uninstalling: {error:#}"
            );
        }
        if let Err(error) = from.installer.uninstall(name).await {
            // 包没删：插件照原样回来
            if running && let Err(error) = service.enable(name).await {
                tracing::warn!(plugin = name, "cannot enable again: {error:#}");
            }
            return Err(RemoteError::new("uninstall_failed", format!("{error:#}")));
        }
        // 卸掉的插件不再留停用记录，重装时是启用的
        from.save_disabled(name, false)?;
        let reloaded = service.reload().await;
        // 包已删，换插件进程失败也照样删目录、清凭据。同时装在 profile 里的插件目录共用，不动
        let shared = self
            .profiles
            .as_ref()
            .is_some_and(|profiles| profiles.installed_names().contains(name));
        let left_behind = !shared && files.discard(name, remove_data).await;
        // 插件的凭据空间、用户给它的允许与「插件权限」里的授权随卸载清掉
        self.trust.forget(name);
        credentials.forget_after(name, reloaded).await?;
        Ok(left_behind)
    }
}

#[derive(Deserialize)]
struct SetEnabled {
    name: String,
    enabled: bool,
}

pub(crate) fn register_host_methods(
    ctx: &Context,
    remote: &Remote,
    managed: &Arc<Managed>,
) -> anyhow::Result<()> {
    let (service, packages) = (&managed.service, &managed.packages);
    if let Some(switches) = packages.switches() {
        // 别处改的开关（命令行、插件自己的入口，如远程控制的 `turnOn`）：照它对齐各行（宿主一半就是工作部分的 TS 插件随之停、起）
        let (current, owned, mut changes) = (service.clone(), packages.clone(), switches.changes());
        ctx.spawn(async move {
            while changes.changed().await.is_ok() {
                let _busy = owned.busy.lock().await;
                current.reconcile(&owned).await;
            }
        });
        // 界面据此重读列表：「功能与插件」页的开关与功能页的开没开，不管在哪里改的都一致。订阅时先给一次当前的：断线重订
        // 期间变过的也重读到
        let switches = switches.clone();
        remote.stream(ctx, "tsPlugins.watchSwitches", move |_: Value| {
            let changes = switches.changes();
            futures::stream::unfold((changes, true), |(mut changes, first)| async move {
                if !first {
                    changes.changed().await.ok()?;
                }
                let revision = *changes.borrow_and_update();
                Some((Ok::<_, RemoteError>(revision), (changes, false)))
            })
        })?;
    }
    // 插件清单换了（装卸、开发插件进出、隔离、行的状态变了）：界面据此重读列表，同 `watchSwitches` 先给一次当前的
    let watched = service.clone();
    remote.stream(ctx, "tsPlugins.watchList", move |_: Value| {
        let changes = watched.list_changes();
        futures::stream::unfold((changes, true), |(mut changes, first)| async move {
            if !first {
                changes.changed().await.ok()?;
            }
            let revision = *changes.borrow_and_update();
            Some((Ok::<_, RemoteError>(revision), (changes, false)))
        })
    })?;
    let (current, owned) = (service.clone(), packages.clone());
    remote.call(ctx, "tsPlugins.list", move |_: Value| {
        let items = list(&current, &owned);
        async move { Ok::<_, RemoteError>(items) }
    })?;

    let (current, owned) = (service.clone(), packages.clone());
    remote.call(ctx, "tsPlugins.install", move |params: Install| {
        let (service, packages) = (current.clone(), owned.clone());
        async move {
            let _busy = packages.busy.lock().await;
            // 升级时 pnpm 要替换已装插件的文件；换完插件进程（清单已更新）之后才放下，界面一半最后换
            let _held = service.hold_client();
            // 与随应用分发的一方插件同名的包拿得到一方身份，装之前就拒绝
            if packages.is_bundled_name(spec_name(&params.spec)) {
                return Err(reserved_name_error(spec_name(&params.spec)));
            }
            let installed = match &params.integrity {
                Some(integrity) => {
                    let name = spec_name(&params.spec);
                    let version = params.spec[name.len()..].strip_prefix('@').unwrap_or("");
                    packages
                        .installer
                        .install_verified(name, version, integrity)
                        .await
                }
                None => packages.installer.install(&params.spec).await,
            };
            installed.map_err(install_error)?;
            service.reload().await?;
            Ok::<_, RemoteError>(list(&service, &packages))
        }
    })?;

    // 插件市场的「全部更新」：同一个包只装一次（先出现的为准），与一方插件同名的照单个安装拒绝、不连累其余的。整批装完，
    // 有装上的才换一次插件进程；整批期间界面一半留在启动图里（同单个升级），一个也没装上时插件进程不动
    let (current, owned) = (service.clone(), packages.clone());
    remote.call(
        ctx,
        "tsPlugins.installBatch",
        move |params: InstallBatch| {
            let (service, packages) = (current.clone(), owned.clone());
            async move {
                let mut seen = HashSet::new();
                let mut items = params.items;
                items.retain(|item| seen.insert(item.name.clone()));
                if items.is_empty() {
                    return Ok::<_, RemoteError>(BatchInstallResult::default());
                }
                let _busy = packages.busy.lock().await;
                let _held = service.hold_client();
                let (reserved, targets): (Vec<_>, Vec<_>) = items
                    .iter()
                    .cloned()
                    .partition(|item| packages.is_bundled_name(&item.name));
                let mut failures: HashMap<String, RemoteError> = reserved
                    .into_iter()
                    .map(|item| {
                        let error = reserved_name_error(&item.name);
                        (item.name, error)
                    })
                    .collect();
                let outcome = packages.installer.install_verified_batch(&targets).await;
                if !outcome.succeeded.is_empty() {
                    service.reload().await?;
                }
                let succeeded: HashSet<String> = outcome.succeeded.into_iter().collect();
                failures.extend(
                    outcome
                        .failed
                        .into_iter()
                        .map(|(name, error)| (name, install_error(error))),
                );
                let mut result = BatchInstallResult::default();
                for item in items {
                    if succeeded.contains(&item.name) {
                        result.succeeded.push(item.name);
                    } else if let Some(error) = failures.remove(&item.name) {
                        result
                            .failed
                            .push(BatchInstallFailure::new(item.name, error));
                    }
                }
                Ok(result)
            }
        },
    )?;

    let owned = managed.clone();
    remote.call(ctx, "tsPlugins.uninstall", move |params: Uninstall| {
        let managed = owned.clone();
        async move {
            let _busy = managed.packages.busy.lock().await;
            // 插件页上的开发插件删的是开发插件目录里的包
            let from = match &managed.dev {
                Some(dev) if dev.owns(&params.name) => &dev.packages,
                _ => &*managed.packages,
            };
            let left_behind = managed
                .uninstall_from(from, &params.name, params.remove_data)
                .await?;
            Ok::<_, RemoteError>(Uninstalled {
                plugins: list(&managed.service, &managed.packages),
                left_behind,
            })
        }
    })?;

    let owned = managed.clone();
    remote.call(ctx, "tsPlugins.storage", move |params: StorageQuery| {
        let managed = owned.clone();
        async move {
            let owners = managed.owners().await;
            let files = managed.files.clone();
            // 遍历运行包这样的大目录要几秒，放到阻塞线程上
            tokio::task::spawn_blocking(move || files.measure(params.name.as_deref(), &owners))
                .await
                .map_err(RemoteError::internal)
        }
    })?;

    let owned = managed.clone();
    remote.call(ctx, "tsPlugins.removeData", move |params: Named| {
        let managed = owned.clone();
        async move {
            // 与装卸互斥：删的同时装回同名插件，会删到它刚开始用的目录
            let _busy = managed.packages.busy.lock().await;
            let owner = managed.owners().await.of(&params.name);
            if owner != crate::StorageOwner::Uninstalled {
                return Err(RemoteError::new(
                    "plugin_installed",
                    format!("{} is installed", params.name),
                ));
            }
            if managed.files.discard(&params.name, true).await {
                return Err(RemoteError::new(
                    "plugin_files_in_use",
                    format!("some files of {} are in use", params.name),
                )
                .with_details(serde_json::json!({ "packages": [params.name] })));
            }
            Ok::<_, RemoteError>(Value::Null)
        }
    })?;

    let owned = packages.clone();
    remote.call(ctx, "tsPlugins.registry", move |_: Value| {
        let choice = owned.registry_choice();
        async move { Ok::<_, RemoteError>(choice) }
    })?;

    let owned = packages.clone();
    remote.call(ctx, "tsPlugins.setRegistry", move |params: SetRegistry| {
        let packages = owned.clone();
        async move {
            packages
                .set_registry(params.registry)
                .await
                .map_err(RemoteError::internal)?;
            Ok::<_, RemoteError>(packages.registry_choice())
        }
    })?;

    let (current, owned) = (service.clone(), packages.clone());
    remote.call(ctx, "tsPlugins.setEnabled", move |params: SetEnabled| {
        let (service, packages) = (current.clone(), owned.clone());
        async move {
            service.set_enabled(&params.name, params.enabled).await?;
            Ok::<_, RemoteError>(list(&service, &packages))
        }
    })?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn packages(home: &std::path::Path, legacy_rows: &[(String, String)]) -> Packages {
        packages_with(home, legacy_rows, Vec::new())
    }

    /// 同 [`packages`]，随应用分发的是 `bundled`。
    pub(crate) fn packages_with(
        home: &std::path::Path,
        legacy_rows: &[(String, String)],
        bundled: Vec<TsPlugin>,
    ) -> Packages {
        let config: PackagesConfig = serde_json::from_value(serde_json::json!({
            "dir": home.join("plugins"),
            "registry": "https://registry.npmjs.org/",
            "profileHome": home,
            "appRows": ["@ftai/client-vue", "@ftai/client-app"],
        }))
        .unwrap();
        Packages::new(
            crate::runtime::pnpm(None),
            &config,
            bundled,
            Vec::new(),
            legacy_rows,
            &[],
        )
        .unwrap()
    }

    /// 开关文件坏了：原件留底，出厂默认停用的重新停用；读不了时不动它，也存不进新的开关。
    #[test]
    fn damaged_toggles_start_over_and_unreadable_ones_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(DISABLED_FILE);
        let defaults = ["@ftai/off".to_owned()];
        let rows = || disabled_rows_with_defaults(dir.path(), None, &[], &[], &defaults, &[]);
        assert_eq!(rows(), HashSet::from(defaults.clone()));
        std::fs::write(&file, "[\"@ftai/o").unwrap();
        assert_eq!(rows(), HashSet::from(defaults.clone()));

        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(rows().is_empty());
        let switches = Switches::open(dir.path(), &[]);
        let error = switches.save("@x/third", true).unwrap_err();
        assert!(error.is::<ReadOnly>());
    }

    #[test]
    fn spec_names_drop_the_version() {
        assert_eq!(spec_name("left-pad"), "left-pad");
        assert_eq!(spec_name("left-pad@1.2.0"), "left-pad");
        assert_eq!(spec_name("@ftai/plugin-x"), "@ftai/plugin-x");
        assert_eq!(spec_name("@ftai/plugin-x@^2"), "@ftai/plugin-x");
    }

    #[test]
    fn bundled_names_are_reserved() {
        let home = tempfile::tempdir().unwrap();
        let feedback = TsPlugin {
            name: "@ftai/plugin-feedback".into(),
            entry: None,
            config: Value::Null,
            rows: Vec::new(),
            first_party: true,
            capabilities: None,
            disabled: false,
            version: None,
            ui: PluginUi::default(),
            core: Vec::new(),
            always_on: false,
            gated: false,
            requires_account: false,
            resident: false,
            withdrawn: false,
        };
        let packages = packages_with(home.path(), &[], vec![feedback]);
        assert!(packages.is_bundled_name(spec_name("@ftai/plugin-feedback@1.0.0")));
        assert!(!packages.is_bundled_name("@acme/plugin-notes"));
        assert_eq!(
            reserved_name_error("@ftai/plugin-feedback").code,
            "reserved_plugin_name"
        );
    }

    #[test]
    fn unavailable_installed_plugins_are_listed_for_the_page() {
        let remote = install_error(InstallError::InstalledUnavailable {
            plugins: vec!["gone".to_owned(), "also-gone".to_owned()],
        });
        assert_eq!(remote.code, "installed_plugin_unavailable");
        assert_eq!(
            remote.details,
            Some(serde_json::json!({ "packages": ["gone", "also-gone"] }))
        );
        let missing = install_error(InstallError::VersionNotFound {
            spec: "demo@0.1.4".to_owned(),
            latest: Some("0.1.2".to_owned()),
        });
        assert_eq!(missing.code, "version_not_found");
        assert_eq!(
            missing.details,
            Some(serde_json::json!({ "packages": ["demo@0.1.4"], "latest": "0.1.2" }))
        );
        let batch = BatchInstallFailure::new("demo".to_owned(), missing);
        assert_eq!(batch.latest.as_deref(), Some("0.1.2"));
        assert_eq!(batch.packages, vec!["demo@0.1.4"]);
    }

    #[test]
    fn first_run_adopts_the_0_12_feature_toggles_once() {
        let home = tempfile::tempdir().unwrap();
        let patch = ftai_profile::ProfilePatch::new(home.path());
        std::fs::create_dir_all(patch.path().parent().unwrap()).unwrap();
        std::fs::write(
            patch.path(),
            "[\n  { id: ftai-watchlist, disabled: true },\n  { id: ftai-watchlist-alerts, disabled: false }\n]\n",
        )
        .unwrap();
        let rows = [
            (
                "@ftai/plugin-watchlist".to_owned(),
                "ftai-watchlist".to_owned(),
            ),
            (
                "@ftai/plugin-watchlist".to_owned(),
                "ftai-watchlist-alerts".to_owned(),
            ),
            (
                "@ftai/plugin-feedback".to_owned(),
                "ftai-feedback".to_owned(),
            ),
        ];
        let first = packages(home.path(), &rows);
        assert_eq!(
            first.disabled(),
            HashSet::from(["@ftai/plugin-watchlist".to_owned()])
        );

        // 之后只认 disabled.json：补丁再变（或用户在 0.13 里打开了它）都不再读补丁
        first
            .save_disabled("@ftai/plugin-watchlist", false)
            .unwrap();
        std::fs::write(
            patch.path(),
            "[\n  { id: ftai-feedback, disabled: true }\n]\n",
        )
        .unwrap();
        assert_eq!(packages(home.path(), &rows).disabled(), HashSet::new());
    }

    #[test]
    fn the_host_reads_the_rows_before_composing() {
        let home = tempfile::tempdir().unwrap();
        let patch = ftai_profile::ProfilePatch::new(home.path());
        std::fs::create_dir_all(patch.path().parent().unwrap()).unwrap();
        std::fs::write(
            patch.path(),
            "[\n  { id: ftai-watchlist, disabled: true }\n]\n",
        )
        .unwrap();
        let dir = home.path().join("plugins");
        let rows = [(
            "@ftai/plugin-watchlist".to_owned(),
            "ftai-watchlist".to_owned(),
        )];
        // 第一次运行：先采纳 0.12 的开关、写下文件，与插件目录之后读到的是同一份
        let disabled = disabled_rows(&dir, Some(home.path()), &rows, &[]);
        assert_eq!(
            disabled,
            HashSet::from(["@ftai/plugin-watchlist".to_owned()])
        );
        assert_eq!(packages(home.path(), &rows).disabled(), disabled);
        // 没给 profile 所在目录时只读文件
        assert_eq!(disabled_rows(&dir, None, &rows, &[]), disabled);
    }

    /// 0.12 由插件管理装进 profile 目录（`profiles/ftai/` 的 package.json 与 node_modules）的 0.12 写法插件，0.13 不迁：
    /// 插件目录是另一处，宿主不加载、插件页不列出（清单与加载失败都没有它），它在补丁里的行也不当作开关采纳。
    #[tokio::test]
    async fn plugins_installed_by_0_12_into_the_profile_are_neither_loaded_nor_listed() {
        let home = tempfile::tempdir().unwrap();
        let profile = home
            .path()
            .join("profiles")
            .join(ftai_profile::PROFILE_NAME);
        let package = profile.join("node_modules").join("third-party");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(
            profile.join("package.json"),
            serde_json::json!({
                "name": "dsh-profile-ftai",
                "private": true,
                "dependencies": { "third-party": "1.0.0" },
                "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@ftai/bundle"] } },
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            profile.join("pnpm-lock.yaml"),
            "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      third-party:\n        specifier: 1.0.0\n        version: 1.0.0\npackages:\n  third-party@1.0.0:\n    resolution: {integrity: sha512-test}\n",
        )
        .unwrap();
        std::fs::write(
            package.join("package.json"),
            serde_json::json!({
                "name": "third-party",
                "version": "1.0.0",
                "dsh": { "bundle": "./cordis.patch.yml" },
                "ftai": { "contract": "^1.1.0" },
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            profile.join("cordis.patch.yml"),
            "- id: third-party\n  disabled: true\n",
        )
        .unwrap();

        let rows = [(
            "@ftai/plugin-watchlist".to_owned(),
            "ftai-watchlist".to_owned(),
        )];
        let packages = packages(home.path(), &rows);
        let (plugins, skipped) = packages.current(&HashSet::new()).await;
        assert!(
            plugins.is_empty(),
            "{:?}",
            plugins
                .iter()
                .map(|plugin| &plugin.name)
                .collect::<Vec<_>>()
        );
        assert!(skipped.is_empty(), "{skipped:?}");
        assert_eq!(packages.disabled(), HashSet::new());
    }

    /// 门禁拒绝转成宿主协议的错误：参数在 `details` 里，组合不提供界面一半所引用的行时另带 `rows`（几个包被拒时取并集、
    /// 去重、排序），界面不用拆说明文字。
    #[test]
    fn rejected_installs_carry_structured_details() {
        use ftai_plugin_packages::Rejection;
        let rejected = |rejection| install_error(InstallError::Rejected(rejection));
        let unavailable = rejected(Rejection::ClientUnavailable {
            packages: vec![
                (
                    "vue-plugin@1.0.0".to_owned(),
                    vec![
                        "@ftai/client-vue".to_owned(),
                        "@ftai/client-legacy".to_owned(),
                    ],
                ),
                (
                    "other-plugin@2.0.0".to_owned(),
                    vec!["@ftai/client-vue".to_owned()],
                ),
            ],
        });
        assert_eq!(unavailable.code, "plugin_client_unavailable");
        assert_eq!(
            unavailable.details,
            Some(serde_json::json!({
                "packages": ["vue-plugin@1.0.0", "other-plugin@2.0.0"],
                "rows": ["@ftai/client-legacy", "@ftai/client-vue"],
            }))
        );
        let incompatible = rejected(Rejection::Incompatible {
            packages: vec![("old-plugin@1.0.0".to_owned(), "^1.0.0".to_owned())],
        });
        assert_eq!(incompatible.code, "plugin_incompatible");
        assert_eq!(
            incompatible.details,
            Some(serde_json::json!({ "packages": ["old-plugin@1.0.0 (^1.0.0)"] }))
        );
    }

    #[test]
    fn no_patch_still_settles_the_toggles() {
        let home = tempfile::tempdir().unwrap();
        let rows = [(
            "@ftai/plugin-watchlist".to_owned(),
            "ftai-watchlist".to_owned(),
        )];
        let packages = packages(home.path(), &rows);
        assert_eq!(packages.disabled(), HashSet::new());
        assert_eq!(
            std::fs::read_to_string(packages.disabled_file()).unwrap(),
            "[]"
        );
    }
}

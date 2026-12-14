//! 能力包（服务 `ftaiPacks`，remote 命名空间 `ftaiPacks`），照 0.12 的 `@ftai/plugin-packs`（翻译自旧版的 `core-plugins`
//! 与 app-server 的 `plugin/*`）。能力包是 Skill、MCP 服务器（以及只列出的 App 与钩子）的打包分发，与 TS 插件是两回事。
//!
//! - **存放照旧版、新旧共用**（store.rs、manifest.rs）：`$FTAI_HOME/plugins/cache/<命名空间>/<名字>/<版本>`；内置能力包随应用
//!   自带（目录由宿主给出），不读旧版写的 `cache/builtin`。
//! - **开关**存在 `FTAI_HOST_HOME/packs.json`（格式同 `skills.json`，用 skills 插件的 state.rs），装上即启用。读不了时沿用上次读到的；
//!   从没读成功过时一个都不启用：不知道用户关了哪些，就不擅自运行第三方的服务器。
//! - **内容交给两个插件登记**（contents.rs）：Skill 交给 skills 插件，MCP 服务器交给 mcp 插件；它们的开关、审批、遮蔽与运行都在
//!   那边。启动、装卸、升级与开关后重新登记，登记的内容没变时不重新登记；界面每次列出时顺带对一次。
//! - **安装、升级与卸载**照旧版规则（source.rs、store.rs）：同名时交回冲突让界面选「另装一份」或「更新」；替换或删除目录之前先撤下
//!   它的服务器（Windows 上运行中的进程锁着文件）。卸载连同数据目录与它的开关、审批一起删。
//! - **@ 提到能力包**时在这一步补一段说明（mention.rs）；**模型管理能力的四个工具**（tools.rs），写工具在 `tools/pre-execute`
//!   按权限模式要批准。
//! - **官方市场**（market.rs、preinstall.rs）：目录经账号插件按账号、版本与平台向服务端取，在内存中按主体缓存 5 分钟；
//!   市场安装与预装统一写入固定命名空间 `market`（`<name>@market`），支持 `npm`、`git` 与 `url`（HTTPS Zip + 可选 `sha256`）
//!   三种来源；后台预装与自动更新受双重硬约束（仅 `npm` 来源且不含 `stdio` MCP），并静默保留用户启停与卸载意图。
//! - 能力包装卸、升级或开关变了发 `ftai-packs/changed`（宿主内部的扩展点），用到 [`FtaiPacks::is_enabled`] 的插件据此重新判断。
//!
//! 与 0.12 的差别：写工具的询问只带英文说明（扩展点表的 `ask` 没有按语言显示的说明）。

pub mod contents;
pub mod manifest;
pub mod market;
pub mod mention;
pub mod preinstall;
pub mod source;
pub mod state;
pub mod store;
pub mod tools;
pub mod types;

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::registry::TOOLS;
use ftai_agent::remote::ENGINE;
use ftai_ext::npm::{DEFAULT_NPM_REGISTRY, NPM_REGISTRY};
use ftai_ext::{
    FtaiPacksChanged, PreStep, PreStepDecision, PreStepPoint, PreToolDecision, ToolExecution,
    ToolsPreExecute,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_install_source::market::{
    DEFAULT_NPM_TIMEOUT, MAX_NPM_TARBALL_BYTES, NpmTarballError, fetch_npm_tarball,
};
use ftai_install_source::{
    INTEGRITY_MISMATCH, extract_npm_tarball, fetch_archive_with_sha256, fetch_git, source_invalid,
};
use ftai_plugin_ftai_account::{FTAI_ACCOUNT, SubjectChanged};
use ftai_plugin_mcp::pack::PackServers;
use ftai_plugin_mcp::{FTAI_MCP, FtaiMcp};
use ftai_plugin_network::{FTAI_NETWORK, FtaiNetwork};
use ftai_plugin_skills::discovery::PackSkills;
use ftai_plugin_skills::{FTAI_SKILLS, FtaiSkills};
use ftai_remote::{REMOTE, RemoteError};
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::contents::{pack_apps, pack_hooks, pack_servers, pack_skill_paths};
use crate::manifest::{
    ManifestError, find_manifest, install_version, is_valid_segment, parse_manifest,
};
use crate::market::{MarketCache, PackMarket, PackMarketSource};
use crate::mention::{mentioned_packs, render_mention_hint};
use crate::source::{find_pack_root, git_label, prepare_pack, resolve_subpath};
use crate::state::{StateWriteError, mark_preinstalled, read_state, write_enabled};
use crate::store::{
    BUILTIN_NAMESPACE, InstalledPack, MARKET_NAMESPACE, install_pack, list_builtin, list_installed,
    pack_base, parse_pack_id, uninstall_pack, write_origin,
};
use crate::tools::{
    CAPABILITY_WRITE_TOOLS, TOOL_ADD_MCP_SERVER, TOOL_INSTALL_PLUGIN, TOOL_INSTALL_SKILL,
    TOOL_LIST_INSTALLED, capability_tools, install_approval_decision,
};
use crate::types::{
    ConflictAction, PackConflict, PackConflictCandidate, PackEntry, PackEvent, PackInstallOptions,
    PackInstallOrigin, PackInstallResult, PackInstallSource,
};

pub const FTAI_PACKS: ServiceKey<FtaiPacks> = ServiceKey::new("ftaiPacks");

/// 后台预装与自动更新的检查周期，以及拉取市场目录失败时的重试间隔（与数据源市场一致）。
/// 工具的索引段：跟在 MCP 服务器一段（3100）之后。
const SECTION: &str = "tool:packs";
const SECTION_ORDER: i32 = 3105;
const TOOL_NAMES: [&str; 4] = [
    TOOL_LIST_INSTALLED,
    TOOL_INSTALL_PLUGIN,
    TOOL_INSTALL_SKILL,
    TOOL_ADD_MCP_SERVER,
];
const INDEX: &str = "To list or install plugins, Skills, and MCP servers, load list_installed, install_plugin, install_skill, or add_mcp_server with tool_search before calling it.";
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const RETRY_INTERVAL: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 旧版的数据目录，能力包在其下 `plugins/cache`。
    pub ftai_home: PathBuf,
    /// 开关文件，组合里是 `FTAI_HOST_HOME/packs.json`。
    pub state_path: PathBuf,
    /// 应用自带的能力包；不给时没有内置的。
    #[serde(default)]
    pub builtin_dir: Option<PathBuf>,
}

fn not_found(id: &str) -> RemoteError {
    RemoteError::new(
        "ftai-packs/not-found",
        format!("pack \"{id}\" is not installed"),
    )
    .with_details(json!({ "id": id }))
}

fn write_failed(reason: &str) -> RemoteError {
    RemoteError::new(
        "ftai-packs/write-failed",
        format!("cannot write the pack: {reason}"),
    )
    .with_details(json!({ "reason": reason }))
}

fn manifest_invalid(reason: &str) -> RemoteError {
    RemoteError::new("ftai-packs/manifest-invalid", reason)
        .with_details(json!({ "reason": reason }))
}

fn state_unreadable(reason: &str) -> RemoteError {
    RemoteError::new("ftai-packs/state-unreadable", reason)
        .with_details(json!({ "reason": reason }))
}

fn builtin_reserved(message: &str) -> RemoteError {
    RemoteError::new("ftai-packs/builtin-reserved", message).with_details(json!({}))
}

fn market_reserved(message: &str) -> RemoteError {
    RemoteError::new("ftai-packs/market-reserved", message).with_details(json!({}))
}

fn manual_conflict(id: &str, name: &str) -> RemoteError {
    RemoteError::new(
        "ftai-packs/manual-conflict",
        format!("a manually installed pack \"{id}\" already exists for \"{name}\""),
    )
    .with_details(json!({ "id": id, "name": name }))
}

fn integrity_mismatch(name: &str) -> RemoteError {
    RemoteError::new(
        "ftai-packs/integrity-mismatch",
        format!("the downloaded package for \"{name}\" failed integrity verification"),
    )
    .with_details(json!({ "name": name }))
}

fn preinstall_blocked(name: &str, reason: &str) -> RemoteError {
    RemoteError::new(
        "ftai-packs/preinstall-blocked",
        format!("preinstall of \"{name}\" blocked: {reason}"),
    )
    .with_details(json!({ "name": name, "reason": reason }))
}

/// 核对市场安装冲突：返回 `Ok(true)` 表示原地升级 `<name>@market`，`Ok(false)` 表示全新市场安装；
/// 若存在同名 `@builtin` 或同名非市场包（`@manual-*`）则拒绝，防止覆盖内置包或产生重复能力。
fn check_market_conflicts(installed: &[InstalledPack], name: &str) -> Result<bool, RemoteError> {
    if installed
        .iter()
        .any(|pack| pack.name == name && pack.namespace == BUILTIN_NAMESPACE)
    {
        return Err(builtin_reserved(
            "the builtin namespace is reserved for packs bundled with the app",
        ));
    }
    if installed
        .iter()
        .any(|pack| pack.name == name && pack.namespace == MARKET_NAMESPACE)
    {
        return Ok(true);
    }
    if let Some(manual) = installed.iter().find(|pack| pack.name == name) {
        return Err(manual_conflict(&manual.id, name));
    }
    Ok(false)
}

/// 检查 MCP 服务器配置表是否包含任意 `stdio`（或非远程 HTTP）服务器，用作预装与自动更新落盘前的最终安全防线。
fn find_stdio_mcp_server(servers: &serde_json::Map<String, Value>) -> Option<String> {
    for (server_name, config) in servers {
        let Some(object) = config.as_object() else {
            return Some(server_name.clone());
        };
        let has_command = object.contains_key("command");
        let has_http_url = object
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|url| !url.is_empty());
        if has_command || !has_http_url {
            return Some(server_name.clone());
        }
    }
    None
}

fn candidate(pack: &InstalledPack) -> PackConflictCandidate {
    PackConflictCandidate {
        id: pack.id.clone(),
        name: pack.name.clone(),
        display_name: pack.manifest.as_ref().map_or_else(
            || pack.name.clone(),
            |manifest| manifest.display_name.clone(),
        ),
        installed_from: pack.origin.clone(),
    }
}

/// 安装用的临时目录，丢掉时删除（安装半路被撤销也不留下）。
struct WorkDir(PathBuf);

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Inner {
    /// 上次读到的关掉的能力包；从没读成功过时为 None（一个都不启用）。
    disabled: Option<BTreeSet<String>>,
    /// `packs.json` 读不了时的原因。
    state_error: Option<String>,
    /// 上次登记给两个插件的内容；没变时不重新登记（mcp 插件会因此重新对齐）。
    registered: Option<String>,
    /// 上次列出的能力包（@ 提到时查显示名与开关）。
    entries: Vec<PackEntry>,
}

pub struct FtaiPacks {
    home: Context,
    ftai_home: PathBuf,
    state_path: PathBuf,
    builtin_dir: Option<PathBuf>,
    skills: Arc<FtaiSkills>,
    mcp: Arc<FtaiMcp>,
    network: Arc<FtaiNetwork>,
    engine: Arc<Engine>,
    inner: Mutex<Inner>,
    /// 开关、安装、卸载与重新登记串行：两次写 `packs.json` 不互相覆盖，装卸时的撤下与重新登记不交错。
    queue: tokio::sync::Mutex<()>,
    /// 市场目录缓存（按登录主体隔离，5 分钟 TTL）。
    market: MarketCache,
    /// 后台预装与自动更新同一时刻最多执行一次。
    maintaining: tokio::sync::Mutex<()>,
    events: broadcast::Sender<()>,
}

impl FtaiPacks {
    /// 能力包现在开着没有（宿主内部用，不经 remote）。口径与登记给 Skill、MCP 的相同：`packs.json` 读不了时沿用上次读到的，
    /// 从没读成功过时一律为否；启动后第一次读完会发 `ftai-packs/changed`。同 0.12 不看装没装（内置的 `documents@builtin`
    /// 由用到它的插件按名字问）。
    pub fn is_enabled(&self, id: &str) -> bool {
        self.inner
            .lock()
            .unwrap()
            .disabled
            .as_ref()
            .is_some_and(|disabled| !disabled.contains(id))
    }

    async fn emit(&self) {
        let _ = self.events.send(());
        self.home.emit::<FtaiPacksChanged>(()).await;
    }

    /// 读开关：读不了时沿用上次的，原因记在 `state_error`。
    fn read_state(&self) {
        let state = read_state(&self.state_path);
        let mut inner = self.inner.lock().unwrap();
        match state.error {
            None => {
                inner.disabled = Some(state.disabled);
                inner.state_error = None;
            }
            Some(error) => {
                if inner.state_error.is_none() {
                    tracing::warn!("ftai-packs: {error}");
                }
                inner.state_error = Some(error);
            }
        }
    }

    /// 内置的与 `$FTAI_HOME` 里装的。
    async fn scan(&self) -> anyhow::Result<Vec<InstalledPack>> {
        let builtin = self.builtin_dir.clone();
        let ftai_home = self.ftai_home.clone();
        Ok(tokio::task::spawn_blocking(move || {
            let mut packs = match &builtin {
                Some(dir) => list_builtin(dir)?,
                None => Vec::new(),
            };
            packs.extend(list_installed(&ftai_home)?);
            Ok::<_, std::io::Error>(packs)
        })
        .await??)
    }

    /// 扫一遍，把有变化的内容登记给两个插件；`withhold` 先不登记（升级前撤下它的服务器）。调用方持有 `queue`。
    async fn refresh(&self, withhold: Option<&str>) -> anyhow::Result<Vec<PackEntry>> {
        let packs = self.scan().await?;
        self.read_state();
        let enabled_of = |id: &str| self.is_enabled(id);
        let withhold = withhold.map(str::to_owned);
        let rows: Vec<(PackEntry, Option<(PackSkills, PackServers)>)> = {
            let packs = packs.clone();
            let enabled: Vec<bool> = packs.iter().map(|pack| enabled_of(&pack.id)).collect();
            tokio::task::spawn_blocking(move || {
                packs
                    .into_iter()
                    .zip(enabled)
                    .map(|(pack, enabled)| registration(pack, enabled, withhold.as_deref()))
                    .collect()
            })
            .await?
        };
        let mut skills = Vec::new();
        let mut servers = Vec::new();
        let mut entries = Vec::new();
        for (entry, registered) in rows {
            entries.push(entry);
            if let Some((pack_skills, pack_servers)) = registered {
                skills.push(pack_skills);
                servers.push(pack_servers);
            }
        }
        let key = format!("{skills:?}{servers:?}");
        let changed = {
            let mut inner = self.inner.lock().unwrap();
            inner.entries = entries.clone();
            let changed = inner.registered.as_deref() != Some(key.as_str());
            if changed {
                inner.registered = Some(key);
            }
            changed
        };
        if changed {
            self.skills.set_packs(skills);
            self.mcp.set_packs(servers).await;
            self.emit().await;
        }
        Ok(entries)
    }

    /// 找已装的能力包；不在时报 `not-found`。
    async fn require(&self, id: &str) -> Result<InstalledPack, RemoteError> {
        let packs = self.scan().await.map_err(RemoteError::internal)?;
        packs
            .into_iter()
            .find(|pack| pack.id == id)
            .ok_or_else(|| not_found(id))
    }

    /// @ 提到的能力包里，开着的那几个的说明。
    async fn mention_hints(&self, ids: &[String]) -> Vec<String> {
        let packs: Vec<PackEntry> = {
            let inner = self.inner.lock().unwrap();
            ids.iter()
                .flat_map(|id| {
                    inner
                        .entries
                        .iter()
                        .filter(|entry| &entry.id == id && entry.enabled && entry.error.is_none())
                        .cloned()
                        .collect::<Vec<_>>()
                })
                .collect()
        };
        if packs.is_empty() {
            return Vec::new();
        }
        let skills = self.skills.list(None).await;
        // `mcp.json` 读不了时列不出服务器，只说 Skill
        let servers = self.mcp.list().await.unwrap_or_default();
        packs
            .iter()
            .filter_map(|pack| {
                let skill_names: Vec<String> = skills
                    .skills
                    .iter()
                    .filter(|skill| {
                        skill.pack.as_deref() == Some(pack.id.as_str())
                            && skill.enabled
                            && skill.shadowed_by.is_none()
                    })
                    .map(|skill| skill.name.clone())
                    .collect();
                let server_names: Vec<String> = servers
                    .iter()
                    .filter(|server| {
                        server["pack"] == pack.id.as_str() && server["state"] == "ready"
                    })
                    .filter_map(|server| server["name"].as_str().map(str::to_owned))
                    .collect();
                render_mention_hint(&pack.display_name, &skill_names, &server_names)
            })
            .collect()
    }

    // ── 宿主协议方法（界面）与工具 ───────────────────────────────────────────────

    /// 全部能力包（内置的在前，其余按 id）。`packs.json` 读不了时拒绝，等用户修好。
    pub async fn list(&self) -> Result<Vec<PackEntry>, RemoteError> {
        let _queue = self.queue.lock().await;
        let entries = self.refresh(None).await.map_err(RemoteError::internal)?;
        if let Some(reason) = self.inner.lock().unwrap().state_error.clone() {
            return Err(state_unreadable(&reason));
        }
        Ok(entries)
    }

    /// 打开或关掉能力包：关掉后它的 Skill 与 MCP 服务器下一步起就不再可用。
    pub async fn set_enabled(&self, id: &str, enabled: bool) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        self.require(id).await?;
        let path = self.state_path.clone();
        let key = id.to_owned();
        tokio::task::spawn_blocking(move || write_enabled(&path, &key, enabled))
            .await
            .map_err(RemoteError::internal)?
            .map_err(|error| match error {
                StateWriteError::Unreadable(reason) => state_unreadable(&reason),
                StateWriteError::Write(error) => write_failed(&error.to_string()),
            })?;
        self.refresh(None).await.map_err(RemoteError::internal)?;
        self.emit().await;
        Ok(())
    }

    /// 安装（remote 名是 `add`：界面一侧的命名空间服务自带 `install`）。与已装的同名、又没说怎么办时什么都不装，交回冲突。
    pub async fn add(
        &self,
        source: PackInstallSource,
        options: PackInstallOptions,
    ) -> Result<PackInstallResult, RemoteError> {
        let _queue = self.queue.lock().await;
        let installed = self.scan().await.map_err(RemoteError::internal)?;
        let update = options.conflict_action == Some(ConflictAction::UpdateExisting);
        if let Some((_, namespace)) = options.target.as_deref().and_then(parse_pack_id) {
            if namespace == BUILTIN_NAMESPACE {
                return Err(builtin_reserved(
                    "the builtin namespace is reserved for packs bundled with the app",
                ));
            }
            if namespace == MARKET_NAMESPACE {
                return Err(market_reserved(
                    "the market namespace is managed by the official marketplace",
                ));
            }
        }
        let target = update
            .then(|| {
                installed
                    .iter()
                    .find(|pack| Some(&pack.id) == options.target.as_ref())
            })
            .flatten()
            .cloned();
        if update && target.is_none() {
            return Err(not_found(options.target.as_deref().unwrap_or_default()));
        }
        let namespace = target.as_ref().map_or_else(
            || unique_namespace(&installed),
            |pack| pack.namespace.clone(),
        );
        let work = WorkDir(std::env::temp_dir().join(format!(
            "ftai-pack-install-{}",
            uuid::Uuid::new_v4().simple()
        )));
        std::fs::create_dir_all(&work.0).map_err(|error| write_failed(&error.to_string()))?;
        let mut touched = false;
        let result = self
            .install(
                source,
                &options,
                &installed,
                target.as_ref(),
                &namespace,
                &work.0,
                &mut touched,
            )
            .await;
        // 失败时也重新登记：升级前撤下的要恢复
        if touched {
            if let Err(error) = self.refresh(None).await {
                tracing::warn!("ftai-packs: refreshing after an install failed: {error:#}");
            }
            self.emit().await;
        }
        result
    }

    async fn install(
        &self,
        source: PackInstallSource,
        options: &PackInstallOptions,
        installed: &[InstalledPack],
        target: Option<&InstalledPack>,
        namespace: &str,
        work_dir: &Path,
        touched: &mut bool,
    ) -> Result<PackInstallResult, RemoteError> {
        let prepared = prepare_pack(&source, work_dir, &self.network.no_redirect_client()).await?;
        // prepare_pack 只交回带清单的目录
        let manifest_path = find_manifest(&prepared.root)
            .ok_or_else(|| manifest_invalid("no pack manifest in the source"))?;
        let text = std::fs::read_to_string(&manifest_path)
            .map_err(|error| manifest_invalid(&error.to_string()))?;
        let parsed = parse_manifest(&prepared.root, &text)
            .and_then(|manifest| Ok((manifest.name, install_version(&text)?)));
        let (name, version) = parsed.map_err(|ManifestError(reason)| manifest_invalid(&reason))?;
        if !is_valid_segment(&name) {
            return Err(manifest_invalid(&format!(
                "invalid plugin name \"{name}\": only ASCII letters, digits, \"_\" and \"-\" are allowed"
            )));
        }
        let same_name: Vec<&InstalledPack> =
            installed.iter().filter(|pack| pack.name == name).collect();
        if options.conflict_action.is_none() && !same_name.is_empty() {
            return Ok(PackInstallResult::Conflict(PackConflict {
                candidates: same_name.into_iter().map(candidate).collect(),
            }));
        }
        if let Some(target) = target
            && target.name != name
        {
            return Err(RemoteError::new(
                "ftai-packs/update-mismatch",
                format!("the new pack \"{name}\" does not match \"{}\"", target.id),
            )
            .with_details(json!({})));
        }
        let id = format!("{name}@{namespace}");
        *touched = true;
        // 升级：先撤下旧版本（停掉它的服务器）再换目录
        if target.is_some() {
            self.refresh(Some(&id))
                .await
                .map_err(RemoteError::internal)?;
        }
        let base = pack_base(&self.ftai_home, &name, namespace);
        let root = prepared.root.clone();
        let installed_version = version.clone();
        let path =
            tokio::task::spawn_blocking(move || install_pack(&root, &base, &installed_version))
                .await
                .map_err(RemoteError::internal)?
                .map_err(|error| write_failed(&error.to_string()))?;
        if let Err(error) = write_origin(&path, &prepared.origin) {
            tracing::warn!("ftai-packs: cannot record the install source of {id}: {error}");
        }
        tracing::info!(
            "ftai-packs: installed {id} {version} from {}",
            source.source_type()
        );
        let entries = self.refresh(None).await.map_err(RemoteError::internal)?;
        let entry = entries
            .into_iter()
            .find(|entry| entry.id == id)
            .ok_or_else(|| not_found(&id))?;
        Ok(PackInstallResult::Pack(Box::new(entry)))
    }

    /// 卸载：撤下它的 Skill 与服务器（连同开关、审批与 OAuth 令牌），再删目录与数据目录（同旧版）。
    pub async fn uninstall(&self, id: &str) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        let parsed = parse_pack_id(id);
        if parsed.is_some_and(|(_, namespace)| namespace == BUILTIN_NAMESPACE) {
            return Err(builtin_reserved(
                "packs bundled with the app cannot be uninstalled",
            ));
        }
        let ftai_home = self.ftai_home.clone();
        let installed = tokio::task::spawn_blocking(move || list_installed(&ftai_home))
            .await
            .map_err(RemoteError::internal)?
            .map_err(RemoteError::internal)?;
        let Some((name, namespace)) = parsed.filter(|_| installed.iter().any(|pack| pack.id == id))
        else {
            return Err(not_found(id));
        };
        self.mcp.remove_pack(id).await;
        self.skills
            .remove_pack(id)
            .await
            .map_err(RemoteError::internal)?;
        // 两个插件已经撤下了它：下面重新登记时不论扫出什么都要登记一次
        self.inner.lock().unwrap().registered = None;
        let (ftai_home, name, namespace) = (
            self.ftai_home.clone(),
            name.to_owned(),
            namespace.to_owned(),
        );
        let removed =
            tokio::task::spawn_blocking(move || uninstall_pack(&ftai_home, &name, &namespace))
                .await
                .map_err(RemoteError::internal)?;
        if let Err(error) = removed {
            // 删了一半：剩下的照样列出、登记，开关不动
            let _ = self.refresh(None).await;
            self.emit().await;
            return Err(write_failed(&error.to_string()));
        }
        let path = self.state_path.clone();
        let key = id.to_owned();
        let forgotten = tokio::task::spawn_blocking(move || write_enabled(&path, &key, true))
            .await
            .map_err(RemoteError::internal)?;
        // `packs.json` 读不了时留着这一条也无害（能力包已经没了）
        if let Err(StateWriteError::Write(error)) = forgotten {
            return Err(write_failed(&error.to_string()));
        }
        tracing::info!("ftai-packs: uninstalled {id}");
        self.refresh(None).await.map_err(RemoteError::internal)?;
        self.emit().await;
        Ok(())
    }

    /// 能力包市场目录加上本机状态。取不到时返回 `ftai-packs/market-unavailable`。
    pub async fn market(&self, refresh: bool) -> Result<PackMarket, RemoteError> {
        let account = self
            .home
            .get(FTAI_ACCOUNT)
            .ok_or_else(|| market::unavailable("the account service is not running".into()))?;
        account.restored().await;
        let catalog = self.market.catalog(&account, refresh).await?;
        let installed = self.scan().await.map_err(RemoteError::internal)?;
        Ok(market::with_local_state(
            catalog,
            &installed,
            account.app_version(),
        ))
    }

    /// 从官方能力包市场安装或原地升级 `<name>@market`。
    pub async fn install_from_market(&self, name: &str) -> Result<PackEntry, RemoteError> {
        self.install_from_market_inner(name, false).await
    }

    /// 市场安装与后台预装/自动更新共用实现：
    /// - 下载、校验、解包与清单检查均在临时目录中、不持有 `self.queue` 锁执行，避免慢网络阻塞 `list`/`setEnabled`；
    /// - `preinstall_guard = true` 时启用双重硬约束：仅允许 `npm` 来源且在落盘前扫描真实 MCP 清单拦截任意 `stdio` 服务器。
    async fn install_from_market_inner(
        &self,
        name: &str,
        preinstall_guard: bool,
    ) -> Result<PackEntry, RemoteError> {
        if !is_valid_segment(name) {
            return Err(market::not_in_market(name));
        }
        let catalog = self.market(false).await?;
        let target = market::target_version(&catalog, name)
            .cloned()
            .ok_or_else(|| market::not_in_market(name))?;

        if preinstall_guard
            && (!matches!(target.source, PackMarketSource::Npm { .. })
                || target.capabilities.has_stdio_mcp)
        {
            return Err(preinstall_blocked(
                name,
                "preinstall only allows npm packs without stdio MCP servers",
            ));
        }

        // 下载前先做一次冲突快检，避免无意义的网络传输；落盘持锁时会再复查一次防并发竞态
        let preflight_installed = self.scan().await.map_err(RemoteError::internal)?;
        check_market_conflicts(&preflight_installed, name)?;

        let work = WorkDir(std::env::temp_dir().join(format!(
            "ftai-pack-market-{}",
            uuid::Uuid::new_v4().simple()
        )));
        std::fs::create_dir_all(&work.0).map_err(|error| write_failed(&error.to_string()))?;

        // 1. 分来源下载、校验完整性并解包（不持有 `self.queue`）
        let (root, origin) = match &target.source {
            PackMarketSource::Npm { package, integrity } => {
                let registry = self.home.get(NPM_REGISTRY).map_or_else(
                    || DEFAULT_NPM_REGISTRY.to_owned(),
                    |registry| registry.url(),
                );
                let archive = fetch_npm_tarball(
                    &self.network.client(),
                    &registry,
                    package,
                    &target.version,
                    integrity,
                    DEFAULT_NPM_TIMEOUT,
                    MAX_NPM_TARBALL_BYTES,
                )
                .await
                .map_err(|error| match error {
                    NpmTarballError::IntegrityMismatch => integrity_mismatch(name),
                    other => source_invalid(&other.to_string()),
                })?;
                let extracted = work.0.join("extracted");
                let extract_dir = extracted.clone();
                tokio::task::spawn_blocking(move || extract_npm_tarball(&archive, &extract_dir))
                    .await
                    .map_err(RemoteError::internal)?
                    .map_err(|error| source_invalid(&error.0))?;
                let root = if find_manifest(&extracted).is_some() {
                    extracted
                } else {
                    find_pack_root(&extracted)?
                };
                (
                    root,
                    PackInstallOrigin {
                        source_type: "market".into(),
                        source: Some(format!("npm:{package}@{}", target.version)),
                    },
                )
            }
            PackMarketSource::Url { url, sha256 } => {
                let extracted = work.0.join("extracted");
                let final_url = fetch_archive_with_sha256(
                    &self.network.no_redirect_client(),
                    url,
                    &extracted,
                    sha256.as_deref(),
                )
                .await
                .map_err(|error| {
                    if error.code == INTEGRITY_MISMATCH {
                        integrity_mismatch(name)
                    } else {
                        error
                    }
                })?;
                (
                    find_pack_root(&extracted)?,
                    PackInstallOrigin {
                        source_type: "market".into(),
                        source: Some(format!("url:{final_url}")),
                    },
                )
            }
            PackMarketSource::Git {
                url,
                reference,
                subpath,
            } => {
                let checkout = work.0.join("checkout");
                fetch_git(url, reference.as_deref(), &checkout).await?;
                let subroot = match subpath {
                    Some(subpath) => resolve_subpath(&checkout, subpath)?,
                    None => None,
                };
                let root = find_pack_root(subroot.as_deref().unwrap_or(&checkout))?;
                (
                    root,
                    PackInstallOrigin {
                        source_type: "market".into(),
                        source: Some(format!(
                            "git:{}",
                            git_label(url, reference.as_deref(), subpath.as_deref())
                        )),
                    },
                )
            }
        };

        // 2. 清单一致性校验：要求显式声明合法 name 与 version，且与市场条目完全一致
        let manifest_path = find_manifest(&root)
            .ok_or_else(|| manifest_invalid("no pack manifest in the source"))?;
        let text = std::fs::read_to_string(&manifest_path)
            .map_err(|error| manifest_invalid(&error.to_string()))?;
        let raw_manifest: Value = serde_json::from_str(&text).map_err(|error| {
            manifest_invalid(&format!("plugin.json is not valid JSON: {error}"))
        })?;
        let explicit_name = raw_manifest
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if explicit_name != Some(name) {
            return Err(manifest_invalid(&format!(
                "manifest name {:?} does not match market pack \"{name}\"",
                explicit_name.unwrap_or_default()
            )));
        }
        let manifest = parse_manifest(&root, &text)
            .map_err(|ManifestError(reason)| manifest_invalid(&reason))?;
        let manifest_version =
            install_version(&text).map_err(|ManifestError(reason)| manifest_invalid(&reason))?;
        if manifest.version.as_deref() != Some(target.version.as_str())
            || manifest_version != target.version
        {
            return Err(manifest_invalid(&format!(
                "manifest version \"{manifest_version}\" does not match market version \"{}\"",
                target.version
            )));
        }

        // 3. 预装与自动更新落盘前最终防线：按包内实际 MCP 配置拦截任意 stdio / 非 HTTP 服务器
        if preinstall_guard {
            let servers = pack_servers(&root, &manifest);
            if let Some(stdio_server) = find_stdio_mcp_server(&servers) {
                tracing::warn!(
                    "ftai-packs: blocked preinstall/auto-update of `{name}`: MCP server `{stdio_server}` is not a remote HTTP server"
                );
                return Err(preinstall_blocked(
                    name,
                    &format!("MCP server \"{stdio_server}\" uses stdio transport"),
                ));
            }
        }

        // 4. 原子落盘与切换：仅在此阶段持有 `self.queue`
        let _queue = self.queue.lock().await;
        let installed = self.scan().await.map_err(RemoteError::internal)?;
        let upgrading = check_market_conflicts(&installed, name)?;
        let id = format!("{name}@{MARKET_NAMESPACE}");
        let mut touched = false;
        let result = async {
            if upgrading {
                touched = true;
                self.refresh(Some(&id))
                    .await
                    .map_err(RemoteError::internal)?;
            }
            let base = pack_base(&self.ftai_home, name, MARKET_NAMESPACE);
            let copy_root = root.clone();
            let installed_version = target.version.clone();
            touched = true;
            let path = tokio::task::spawn_blocking(move || {
                install_pack(&copy_root, &base, &installed_version)
            })
            .await
            .map_err(RemoteError::internal)?
            .map_err(|error| write_failed(&error.to_string()))?;
            if let Err(error) = write_origin(&path, &origin) {
                tracing::warn!("ftai-packs: cannot record the install source of {id}: {error}");
            }
            tracing::info!(
                "ftai-packs: installed {id} {} from market ({})",
                target.version,
                origin.source.as_deref().unwrap_or("market")
            );
            let entries = self.refresh(None).await.map_err(RemoteError::internal)?;
            entries
                .into_iter()
                .find(|entry| entry.id == id)
                .ok_or_else(|| not_found(&id))
        }
        .await;
        // 无论成功还是升级中途失败，都确保重新登记并推送变更通知（更新不改动 packs.json 的 disabled）
        if touched {
            if result.is_err()
                && let Err(error) = self.refresh(None).await
            {
                tracing::warn!("ftai-packs: refreshing after market install failed: {error:#}");
            }
            self.emit().await;
        }
        result
    }

    /// 后台预装与自动更新检查（preinstall.rs）：同一时刻最多运行一次；
    /// `packs.json` 损坏不可读时直接跳过且绝不覆写；单个包安装或更新失败只记日志，留待下次检查重试。
    pub async fn maintain(&self) -> Result<(), RemoteError> {
        let Ok(_running) = self.maintaining.try_lock() else {
            return Ok(());
        };
        let state_path = self.state_path.clone();
        let state = tokio::task::spawn_blocking(move || read_state(&state_path))
            .await
            .map_err(RemoteError::internal)?;
        if let Some(reason) = state.error {
            tracing::warn!(
                "ftai-packs: skipping preinstall check because state is unreadable: {reason}"
            );
            return Ok(());
        }
        let market = self.market(false).await?;
        let installed = self.scan().await.map_err(RemoteError::internal)?;
        let plan = preinstall::plan(&market, &installed, &state.preinstalled);
        for name in &plan.skipped {
            tracing::warn!(
                "ftai-packs: skipping preinstall/auto-update of `{name}`: target version is not a stdio-free npm package"
            );
        }
        let mut mark = plan.mark;
        for name in plan.install {
            match self.install_from_market_inner(&name, true).await {
                Ok(_) => mark.push(name),
                Err(error) => tracing::info!(
                    "ftai-packs: preinstalling {name} failed, retrying at the next check: {}: {}",
                    error.code,
                    error.message
                ),
            }
        }
        for name in plan.update {
            if let Err(error) = self.install_from_market_inner(&name, true).await {
                tracing::info!(
                    "ftai-packs: updating {name} failed, retrying at the next check: {}: {}",
                    error.code,
                    error.message
                );
            }
        }
        if !mark.is_empty() {
            let _queue = self.queue.lock().await;
            let state_path = self.state_path.clone();
            match tokio::task::spawn_blocking(move || mark_preinstalled(&state_path, &mark)).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    tracing::warn!("ftai-packs: recording preinstalled packs failed: {error:?}");
                }
                Err(error) => {
                    tracing::warn!("ftai-packs: recording preinstalled packs task failed: {error}");
                }
            }
        }
        Ok(())
    }

    // ── Agent 那边 ─────────────────────────────────────────────────────────────

    /// 写工具要不要批准（`tools/pre-execute`）：不是写工具时为 None。
    fn approval_decision(&self, exec: &ToolExecution) -> Option<PreToolDecision> {
        if !CAPABILITY_WRITE_TOOLS.contains(&exec.name.as_str()) {
            return None;
        }
        let args = ftai_agent::args::parse(&exec.arguments);
        let (mode, can_ask) = ftai_plugin_mcp::session_permissions(&self.engine, &exec.agent.id);
        let full_access = mode == ftai_agent::permissions::SandboxMode::DangerFullAccess;
        install_approval_decision(&exec.name, &args, full_access, can_ask)
    }
}

/// 一个能力包的列表项与要登记给两个插件的内容（清单读不出来、或这次先不登记的没有）。
fn registration(
    pack: InstalledPack,
    enabled: bool,
    withhold: Option<&str>,
) -> (PackEntry, Option<(PackSkills, PackServers)>) {
    let manifest = pack.manifest.as_ref();
    let entry = PackEntry {
        id: pack.id.clone(),
        name: pack.name.clone(),
        namespace: pack.namespace.clone(),
        version: pack.version.clone(),
        display_name: manifest.map_or_else(
            || pack.name.clone(),
            |manifest| manifest.display_name.clone(),
        ),
        description: manifest.and_then(|manifest| manifest.description.clone()),
        developer_name: manifest.and_then(|manifest| manifest.developer_name.clone()),
        locales: manifest.and_then(|manifest| manifest.locales.clone()),
        icon: manifest.and_then(|manifest| manifest.icon.clone()),
        builtin: pack.namespace == BUILTIN_NAMESPACE,
        enabled,
        error: pack.error.clone(),
        path: pack.path.to_string_lossy().into_owned(),
        installed_from: pack.origin.clone(),
        apps: manifest
            .map(|manifest| pack_apps(&pack.path, manifest))
            .unwrap_or_default(),
        hooks: manifest
            .map(|manifest| pack_hooks(&pack.path, manifest))
            .unwrap_or_default(),
    };
    let registered = manifest
        .filter(|_| withhold != Some(pack.id.as_str()))
        .map(|manifest| {
            (
                PackSkills {
                    pack: pack.id.clone(),
                    root: pack.path.clone(),
                    paths: pack_skill_paths(&pack.path, manifest),
                    enabled,
                },
                PackServers {
                    pack: pack.id.clone(),
                    root: pack.path.clone(),
                    servers: pack_servers(&pack.path, manifest),
                    enabled,
                },
            )
        });
    (entry, registered)
}

/// 新装的命名空间：`manual-` 加 12 位随机十六进制（同旧版），不与已有的重复。
fn unique_namespace(installed: &[InstalledPack]) -> String {
    let used: HashSet<&str> = installed
        .iter()
        .map(|pack| pack.namespace.as_str())
        .collect();
    loop {
        let namespace = format!(
            "manual-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        );
        if !used.contains(namespace.as_str()) {
            return namespace;
        }
    }
}

/// 「changed」合并后的变化推送：连上时先推一次；连续的合并成一个（界面收到后总是读最新的列表）。
fn watch_events(
    receiver: broadcast::Receiver<()>,
) -> futures::stream::BoxStream<'static, Result<PackEvent, RemoteError>> {
    let changed = || PackEvent::Changed;
    let internal = futures::stream::unfold(receiver, |mut receiver| async move {
        match receiver.recv().await {
            Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => Some(((), receiver)),
            Err(broadcast::error::RecvError::Closed) => None,
        }
    });
    futures::stream::once(async move { Ok(changed()) })
        .chain(internal.ready_chunks(64).map(move |_| Ok(changed())))
        .boxed()
}

#[derive(Deserialize)]
struct SetEnabledParams {
    id: String,
    enabled: bool,
}

#[derive(Deserialize)]
struct AddParams {
    source: PackInstallSource,
    #[serde(default)]
    options: PackInstallOptions,
}

#[derive(Deserialize)]
struct IdParams {
    id: String,
}

#[derive(Deserialize, Default)]
struct MarketParams {
    #[serde(default)]
    refresh: bool,
}

#[derive(Deserialize)]
struct NameParams {
    name: String,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("packs", |ctx: Context, config: Config| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let get = |name: &str| anyhow::anyhow!("{name} is not provided");
        let packs = Arc::new(FtaiPacks {
            home: ctx.clone(),
            ftai_home: config.ftai_home,
            state_path: config.state_path,
            builtin_dir: config.builtin_dir,
            skills: ctx.get(FTAI_SKILLS).ok_or_else(|| get("ftaiSkills"))?,
            mcp: ctx.get(FTAI_MCP).ok_or_else(|| get("ftaiMcp"))?,
            network: ctx.get(FTAI_NETWORK).ok_or_else(|| get("ftaiNetwork"))?,
            engine: ctx.get(ENGINE).ok_or_else(|| get("agents"))?,
            inner: Mutex::default(),
            queue: tokio::sync::Mutex::new(()),
            market: MarketCache::default(),
            maintaining: tokio::sync::Mutex::default(),
            events: broadcast::channel(64).0,
        });

        // 本插件撤下时撤下登记的内容（两个插件还在；它们自己重载时本插件随之重启、重新登记）
        let (skills, mcp) = (packs.skills.clone(), packs.mcp.clone());
        ctx.effect(move || {
            skills.set_packs(Vec::new());
            tokio::spawn(async move { mcp.set_packs(Vec::new()).await });
        });

        let weak = Arc::downgrade(&packs);
        // 用户说要装、要查装了什么时才用得上：始终延迟，首步不带它们的定义，名字列在索引段里
        for tool in capability_tools(&weak) {
            registry.register_deferred(&ctx, None, tool)?;
        }
        registry.section_with(
            &ctx,
            None,
            SECTION,
            SECTION_ORDER,
            ftai_agent::deferred::index_section(&TOOL_NAMES, INDEX),
        );
        // 「替我审批」下的询问由核心在这个瀑布之后交审查者，这里照常给出 ask（同 MCP 工具）
        let approving = weak.clone();
        ctx.on_waterfall::<ToolsPreExecute, _, _>(move |exec: ToolExecution, next| {
            let packs = approving.clone();
            async move {
                match packs
                    .upgrade()
                    .and_then(|packs| packs.approval_decision(&exec))
                {
                    None => next.run(exec).await,
                    // 询问之前先让下游判：下游的拒绝优先
                    Some(ask @ PreToolDecision::Ask { .. }) => match next.run(exec).await {
                        PreToolDecision::Allow => ask,
                        downstream => downstream,
                    },
                    Some(decision) => decision,
                }
            }
        });

        let stepping = weak.clone();
        ctx.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
            let packs = stepping.clone();
            async move {
                let claimed = input.claimed.clone();
                let decision = next.run(input).await;
                let Some(packs) = packs.upgrade() else {
                    return decision;
                };
                let mut messages = match decision {
                    PreStepDecision::Enter { messages } => messages,
                    rejected => return rejected,
                };
                let ids = mentioned_packs(&claimed);
                if ids.is_empty() {
                    return PreStepDecision::Enter { messages };
                }
                let hints = packs.mention_hints(&ids).await;
                if !hints.is_empty() {
                    messages.push(ftai_agent::prompt::user_message(
                        &hints.join("\n\n"),
                        json!({ "kind": "pack-mention", "form": "instructions", "packs": ids }),
                    ));
                }
                PreStepDecision::Enter { messages }
            }
        });

        let shared = packs.clone();
        remote.call(&ctx, "ftaiPacks.list", move |(): ()| {
            let packs = shared.clone();
            async move { packs.list().await }
        })?;
        let shared = packs.clone();
        remote.call(
            &ctx,
            "ftaiPacks.setEnabled",
            move |params: SetEnabledParams| {
                let packs = shared.clone();
                async move { packs.set_enabled(&params.id, params.enabled).await }
            },
        )?;
        let shared = packs.clone();
        remote.call(&ctx, "ftaiPacks.add", move |params: AddParams| {
            let packs = shared.clone();
            async move { packs.add(params.source, params.options).await }
        })?;
        let shared = packs.clone();
        remote.call(&ctx, "ftaiPacks.delete", move |params: IdParams| {
            let packs = shared.clone();
            async move { packs.uninstall(&params.id).await }
        })?;
        let shared = packs.clone();
        let spawner = ctx.clone();
        remote.call(
            &ctx,
            "ftaiPacks.market",
            move |params: Option<MarketParams>| {
                let packs = shared.clone();
                let spawner = spawner.clone();
                async move {
                    let refresh = params.is_some_and(|params| params.refresh);
                    let market = packs.market(refresh).await?;
                    // 手动刷新市场时顺带触发一次后台预装与自动更新检查（复用刚拉回的目录）
                    if refresh {
                        let checking = packs.clone();
                        spawner.spawn(async move {
                            let _ = checking.maintain().await;
                        });
                    }
                    Ok::<_, RemoteError>(market)
                }
            },
        )?;
        let shared = packs.clone();
        remote.call(
            &ctx,
            "ftaiPacks.installFromMarket",
            move |params: NameParams| {
                let packs = shared.clone();
                async move { packs.install_from_market(&params.name).await }
            },
        )?;
        let shared = packs.clone();
        remote.stream(&ctx, "ftaiPacks.watch", move |(): ()| {
            watch_events(shared.events.subscribe())
        })?;

        ctx.provide(FTAI_PACKS, packs.clone())?;

        // 账号主体切换（登录、登出或切换公司）时立即唤醒后台预装与自动更新检查
        let subject_changed = Arc::new(tokio::sync::Notify::new());
        let wake_maintain = subject_changed.clone();
        ctx.on::<SubjectChanged, _, _>(move |()| {
            wake_maintain.notify_one();
            async {}
        });

        // 先完成首次本地能力包加载并登记，再启动后台预装与自动更新循环（挂在插件作用域上，停用即停）
        let loading = Arc::downgrade(&packs);
        ctx.spawn(async move {
            if let Some(packs) = loading.upgrade() {
                let _queue = packs.queue.lock().await;
                if let Err(error) = packs.refresh(None).await {
                    tracing::error!("ftai-packs: loading packs failed: {error:#}");
                }
            } else {
                return;
            }
            loop {
                let Some(packs) = loading.upgrade() else {
                    return;
                };
                let next = match packs.maintain().await {
                    Ok(()) => CHECK_INTERVAL,
                    Err(_) => RETRY_INTERVAL,
                };
                drop(packs);
                tokio::select! {
                    () = tokio::time::sleep(next) => {}
                    () = subject_changed.notified() => {}
                }
            }
        });
        Ok(())
    })
    .inject(&[
        TOOLS.name(),
        REMOTE.name(),
        ENGINE.name(),
        FTAI_NETWORK.name(),
        FTAI_SKILLS.name(),
        FTAI_MCP.name(),
    ])
}

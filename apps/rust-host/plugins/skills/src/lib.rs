//! Skill（服务 `ftaiSkills`，remote 命名空间 `ftaiSkills`），照 0.12 的 `@ftai/plugin-skills`，连同 0.12 的 Skill 注册表
//! （`skill`）与 `tool-skill`：模型的 `skill` 工具、每一步开始前的 Skill 目录与正文里的 `/<name>` 调用。
//!
//! - **目录照旧版**（discovery.rs）：项目里每一级的 `.ftai/skills` 与 `.agents/skills`、`$FTAI_HOME/skills`、
//!   `~/.agents/skills`、能力包里的 Skill（packs 插件经 [`FtaiSkills::set_packs`] 登记）、应用自带的内置 Skill；
//!   SKILL.md 的读法兼容旧版（parse.rs）。坏条目只跳过自己，读不出来的条目作为问题交给管理页。
//! - **开关**存在 `FTAI_HOST_HOME/skills.json`（state.rs）：关掉的不交给模型，`/<name>` 也用不到。同名的几个里只有开着的里最优先的
//!   那个生效；关掉它，下一个就顶上。
//! - **安装与卸载**（source.rs、install.rs，git 与 zip 来源用 `ftai-install-source`）照旧版规则，装进 `$FTAI_HOME/skills`。
//! - **注册表**：0.12 的注册表合并多个提供方、按作用域分层并缓存目录；这里只有本插件一个提供方，也没有按 agent 预设挂的
//!   Skill，所以不分层，[`FtaiSkills::summaries`] 与 [`FtaiSkills::get`] 每次都重新扫目录（几十个 SKILL.md，毫秒级）。
//!   磁盘上的改动因此下一步就生效，不靠监听失效缓存；监听只给管理页与插件推送变化（watch.rs）。
//! - **插件接口**（`ctx.skills`）：读的是模型看到的同一份；`register` 的 Skill 只在内存里，进目录、开关与管理页，正文取注册时给的，
//!   重名报错、随注册撤销。不开放提供方（`registerProvider`）。
//! - **Skill 目录与 `/<name>`**（catalog.rs）：文案、消息来源与「要不要重发」的判断逐字照 0.12 的 `tool-skill`；判断按模型可见的
//!   历史（压缩之后看不见的旧目录不算）。
//!
//! 与 0.12 的差别：`skill` 工具的结构化结果（0.12 工具的 output）不写进 `tool/result`，只交文本（要写进去得先有新的扩展点）。

pub mod catalog;
pub mod discovery;
pub mod install;
pub mod parse;
pub mod source;
pub mod state;
pub mod types;
mod watch;

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Once, Weak};

use ftai_agent::engine::Engine;
use ftai_agent::registry::{TOOLS, Tool, ToolExecutor, ToolRegistry, ToolResult};
use ftai_agent::remote::ENGINE;
use ftai_ext::{
    AgentRef, ApiError, Caller, PreStep, PreStepDecision, PreStepPoint, Registration, SKILLS_API,
    SkillCatalogSnapshot, SkillInvocationPolicy, SkillRegistration, SkillResourceBase, SkillsApi,
    SkillsChange, ToolExecution, ToolSchema,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_plugin_network::{FTAI_NETWORK, FtaiNetwork};
use ftai_remote::{REMOTE, RemoteError};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{broadcast, watch as watch_channel};

use crate::catalog::{
    CATALOG_DESCRIPTION_MAX_LENGTH, CatalogEntry, apply_catalog, catalog_entry_description,
    catalog_history, invoked_skill_names, render_skill_content,
};
use crate::discovery::{
    PackSkills, RegisteredSkill, RootScan, ScannedSkill, SkillHomes, scan_root, skill_roots,
    user_skill_dirs,
};
use crate::install::{
    install_skill, is_uninstallable, read_install_origin, real_user_skill_dirs, uninstall_skill,
    write_failed,
};
use crate::parse::{is_skill_name, load_skill};
use crate::source::prepare_source;
use crate::state::{StateWriteError, forget_ids, read_disabled, write_enabled};
use crate::types::{
    InvocableSkill, Invocation, SkillEntry, SkillEvent, SkillInstallOrigin, SkillInstallSource,
    SkillIssue, SkillIssueCode, SkillList, SkillScope,
};
use crate::watch::Targets;

pub const FTAI_SKILLS: ServiceKey<FtaiSkills> = ServiceKey::new("ftaiSkills");

pub const SKILL_TOOL: &str = "skill";
const SKILL_DESCRIPTION: &str = "Load the full instructions for an applicable skill before acting. Call this tool with the exact catalog name whenever the user names a skill or the task matches one, and load all applicable skills—do not read SKILL.md directly with read or glob.";
/// 对模型可见的参数 schema，与 0.12 的 `tools` 编译出的逐字相同。
const SKILL_PARAMETERS: &str = r#"{"type":"object","properties":{"name":{"type":"string","description":"The exact skill name from the available skills list."}},"required":["name"]}"#;
/// 管理页列过的工作目录最多记这么多个（同 0.12 监听的 maxProjects），旧的先丢。
const MAX_WATCHED_CWDS: usize = 128;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 旧版的数据目录，用户的 Skill 在其下 `skills`。
    pub ftai_home: PathBuf,
    /// 开关文件，组合里是 `FTAI_HOST_HOME/skills.json`。
    pub state_path: PathBuf,
    /// `~/.agents`（`FTAI_AGENTS_HOME`）。
    pub agents_home: PathBuf,
    /// 应用自带的 Skill；不给时没有内置的。
    #[serde(default)]
    pub builtin_dir: Option<PathBuf>,
}

/// 生效的一个 Skill（0.12 注册表的 SkillSummary 里用到的部分）：开着、没被盖住、能力包开着。
#[derive(Debug, Clone, PartialEq)]
pub struct SkillSummary {
    pub name: String,
    pub description: String,
    pub when_to_use: Option<String>,
    pub invocation: Invocation,
    pub scope: SkillScope,
    /// SKILL.md 的真实路径；插件注册的同 `SkillEntry.path`。
    pub path: PathBuf,
    /// 脚本、参考资料相对它：目录里的 Skill 是 Skill 目录，插件注册的由插件给，可以没有。
    pub resource_base: Option<SkillResourceBase>,
    /// 插件注册的。
    pub registered: Option<Arc<RegisteredSkill>>,
}

/// 加载的 Skill：重新读过的 SKILL.md（正文不缓存），插件注册的是注册时给的。
#[derive(Debug, Clone, PartialEq)]
pub struct SkillDefinition {
    pub summary: SkillSummary,
    pub content: String,
    pub metadata: Option<serde_json::Map<String, Value>>,
}

/// 一次扫描：每个 Skill 的条目（含开关与遮蔽）与读不出来的条目。
struct Scan {
    skills: Vec<(ScannedSkill, SkillEntry)>,
    issues: Vec<SkillIssue>,
}

/// 能力包里的 Skill 的开关键前缀。
fn pack_id_prefix(pack: &str) -> String {
    format!("pack:{pack}/")
}

/// 开关的键：内置的按名字（应用的安装位置会变）；能力包里的按能力包 id 与相对能力包根的目录（升级换了版本目录也不变）；
/// 其余按 SKILL.md 的真实路径。
fn skill_id(scanned: &ScannedSkill) -> String {
    if let Some(registered) = &scanned.registered {
        return registered.id();
    }
    if let Some(pack) = &scanned.root.pack {
        let relative = scanned
            .skill
            .directory
            .strip_prefix(&pack.root)
            .map(|relative| {
                relative
                    .components()
                    .map(|part| part.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .unwrap_or_else(|_| scanned.skill.directory.to_string_lossy().into_owned());
        let relative = if relative.is_empty() {
            ".".into()
        } else {
            relative
        };
        return format!("{}{relative}", pack_id_prefix(&pack.pack));
    }
    if scanned.root.scope == SkillScope::System {
        return format!("builtin:{}", scanned.skill.document.name);
    }
    scanned.skill.path.to_string_lossy().into_owned()
}

/// 扫一遍：按目录的优先级排好，插件注册的排在项目的之后；同一个 SKILL.md 经不同目录扫到只算一次；开着的同名 Skill 里排在
/// 前面的生效。
fn scan(
    homes: &SkillHomes,
    packs: &[PackSkills],
    registered: &[Arc<RegisteredSkill>],
    state_path: &Path,
    cwd: Option<&Path>,
) -> Scan {
    let (project, rest): (Vec<_>, Vec<_>) = skill_roots(homes, packs, cwd)
        .into_iter()
        .partition(|root| root.scope == SkillScope::Repo);
    let plugins = RootScan {
        skills: registered.iter().map(RegisteredSkill::scanned).collect(),
        issues: Vec::new(),
    };
    let scans: Vec<_> = project
        .iter()
        .map(scan_root)
        .chain([plugins])
        .chain(rest.iter().map(scan_root))
        .collect();
    let state = read_disabled(state_path);
    let user_dirs = real_user_skill_dirs(homes);
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut winners: Vec<(String, String)> = Vec::new();
    let mut skills = Vec::new();
    let mut issues = Vec::new();
    for root_scan in scans {
        issues.extend(root_scan.issues);
        for scanned in root_scan.skills {
            // 插件给的路径只作显示，不算扫到了那个文件
            if scanned.registered.is_none() && !seen.insert(scanned.skill.path.clone()) {
                continue;
            }
            let id = skill_id(&scanned);
            let enabled = !state.disabled.contains(&id);
            let path = scanned.skill.path.to_string_lossy().into_owned();
            let name = scanned.skill.document.name.clone();
            // 关着的能力包里的 Skill 不参与同名比较：既不生效，也不盖住别的
            let active = enabled && scanned.root.pack.as_ref().is_none_or(|pack| pack.enabled);
            let winner = if active {
                winners
                    .iter()
                    .find(|(known, _)| *known == name)
                    .map(|(_, path)| path.clone())
            } else {
                None
            };
            if active && winner.is_none() {
                winners.push((name.clone(), path.clone()));
            }
            let user = scanned.root.scope == SkillScope::User;
            let entry = SkillEntry {
                id,
                name,
                description: scanned.skill.document.description.clone(),
                display_name: scanned.skill.display_name.clone(),
                short_description: scanned.skill.document.short_description.clone(),
                path,
                scope: scanned.root.scope,
                content: scanned
                    .registered
                    .as_ref()
                    .map(|registered| registered.skill.content.clone()),
                pack: scanned.root.pack.as_ref().map(|pack| pack.pack.clone()),
                enabled,
                shadowed_by: winner,
                model_invocable: scanned.skill.document.invocation.model_invocable,
                user_invocable: scanned.skill.document.invocation.user_invocable,
                uninstallable: user && is_uninstallable(&scanned.skill.directory, &user_dirs),
                installed_from: user
                    .then(|| read_install_origin(&scanned.skill.directory))
                    .flatten(),
            };
            skills.push((scanned, entry));
        }
    }
    if let Some(error) = state.error {
        issues.push(SkillIssue {
            path: state_path.to_string_lossy().into_owned(),
            code: SkillIssueCode::Unreadable,
            detail: Some(error),
        });
    }
    Scan { skills, issues }
}

fn summary_of(scanned: &ScannedSkill) -> SkillSummary {
    let document = &scanned.skill.document;
    SkillSummary {
        name: document.name.clone(),
        description: document.description.clone(),
        when_to_use: document.when_to_use.clone(),
        invocation: document.invocation,
        scope: scanned.root.scope,
        path: scanned.skill.path.clone(),
        resource_base: match &scanned.registered {
            Some(registered) => registered.skill.resource_base.clone(),
            None => Some(SkillResourceBase::Directory {
                path: scanned.skill.directory.to_string_lossy().into_owned(),
            }),
        },
        registered: scanned.registered.clone(),
    }
}

fn wire_invocation(invocation: Invocation) -> SkillInvocationPolicy {
    SkillInvocationPolicy {
        model_invocable: invocation.model_invocable,
        user_invocable: invocation.user_invocable,
    }
}

/// `ctx.skills` 里 Skill 的路径、来源与提供方。
fn wire_origin(summary: &SkillSummary) -> (Option<String>, String, String) {
    match &summary.registered {
        Some(registered) => (
            registered.skill.path.clone(),
            registered.skill.source.clone(),
            registered.owner.clone(),
        ),
        None => (
            Some(summary.path.to_string_lossy().into_owned()),
            summary.scope.as_str().to_owned(),
            "filesystem".to_owned(),
        ),
    }
}

fn wire_summary(summary: SkillSummary) -> ftai_ext::SkillSummary {
    let (path, source, provider) = wire_origin(&summary);
    ftai_ext::SkillSummary {
        path,
        name: summary.name,
        description: summary.description,
        when_to_use: summary.when_to_use,
        invocation: wire_invocation(summary.invocation),
        source,
        provider,
        resource_base: summary.resource_base,
    }
}

fn wire_definition(definition: SkillDefinition) -> ftai_ext::SkillDefinition {
    let summary = definition.summary;
    let (path, source, provider) = wire_origin(&summary);
    ftai_ext::SkillDefinition {
        path,
        name: summary.name,
        description: summary.description,
        when_to_use: summary.when_to_use,
        invocation: wire_invocation(summary.invocation),
        source,
        provider,
        resource_base: summary.resource_base,
        content: definition.content,
        metadata: definition.metadata,
    }
}

fn state_error(error: StateWriteError) -> RemoteError {
    match error {
        StateWriteError::Unreadable(reason) => {
            RemoteError::new("ftai-skills/state-unreadable", reason.clone())
                .with_details(json!({ "reason": reason }))
        }
        StateWriteError::Write(error) => {
            let reason = error.to_string();
            RemoteError::new("ftai-skills/write-failed", reason.clone())
                .with_details(json!({ "reason": reason }))
        }
    }
}

/// 安装用的临时目录，丢掉时删除（安装半路被撤销也不留下）。
struct WorkDir(PathBuf);

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct FtaiSkills {
    ctx: Context,
    homes: SkillHomes,
    state_path: PathBuf,
    network: Arc<FtaiNetwork>,
    /// 能力包的 Skill，按能力包 id 排好。
    packs: Mutex<Vec<PackSkills>>,
    /// 插件注册的 Skill，按注册的先后。
    registered: Mutex<Vec<Arc<RegisteredSkill>>>,
    /// 插件第一次读 Skill 时开始把磁盘上的改动转成 `skills/change`。
    disk_notices: Once,
    /// 管理页列过的工作目录，最近的在后（监听它们的项目目录）。
    cwds: Mutex<VecDeque<PathBuf>>,
    targets: watch_channel::Sender<Targets>,
    /// 开关、安装与卸载串行，免得两次写 `skills.json` 互相覆盖、同名的两次安装都通过冲突检查。
    queue: tokio::sync::Mutex<()>,
    events: broadcast::Sender<()>,
}

impl FtaiSkills {
    fn packs(&self) -> Vec<PackSkills> {
        self.packs.lock().unwrap().clone()
    }

    fn changed(&self) {
        let _ = self.events.send(());
        notify_plugins(&self.ctx);
    }

    /// 让监听跟上：用户目录、能力包目录、列过的工作目录的项目目录（内置目录在应用包里、不会变，不监听）。
    fn update_targets(&self) {
        let packs = self.packs();
        let cwds: Vec<PathBuf> = self.cwds.lock().unwrap().iter().cloned().collect();
        let mut roots: Vec<PathBuf> = Vec::new();
        let mut add = |path: PathBuf| {
            if !roots.contains(&path) {
                roots.push(path);
            }
        };
        for cwd in &cwds {
            for root in skill_roots(&self.homes, &[], Some(cwd)) {
                if root.scope == SkillScope::Repo {
                    add(root.path);
                }
            }
        }
        user_skill_dirs(&self.homes).into_iter().for_each(&mut add);
        packs
            .iter()
            .flat_map(|pack| pack.paths.clone())
            .for_each(&mut add);
        let targets = Targets {
            roots,
            state_path: self.state_path.clone(),
        };
        self.targets.send_if_modified(|current| {
            let modified = *current != targets;
            *current = targets;
            modified
        });
    }

    async fn scan(&self, cwd: Option<&Path>) -> Scan {
        let homes = self.homes.clone();
        let packs = self.packs();
        let registered = self.registered.lock().unwrap().clone();
        let state_path = self.state_path.clone();
        let cwd = cwd.map(Path::to_path_buf);
        tokio::task::spawn_blocking(move || {
            scan(&homes, &packs, &registered, &state_path, cwd.as_deref())
        })
        .await
        .expect("skill scan panicked")
    }

    /// 只有生效的（开着、没被盖住、能力包开着）。
    fn effective(scan: &Scan) -> Vec<SkillSummary> {
        let mut summaries: Vec<SkillSummary> = scan
            .skills
            .iter()
            .filter(|(scanned, entry)| {
                entry.enabled
                    && entry.shadowed_by.is_none()
                    && scanned.root.pack.as_ref().is_none_or(|pack| pack.enabled)
            })
            .map(|(scanned, _)| summary_of(scanned))
            .collect();
        summaries.sort_by(|left, right| left.name.cmp(&right.name));
        summaries
    }

    /// 生效的 Skill，按名字排序（0.12 注册表的 `list`）；`cwd` 不给时没有项目里的。
    pub async fn summaries(&self, cwd: Option<&Path>) -> Vec<SkillSummary> {
        Self::effective(&self.scan(cwd).await)
    }

    /// 输入框斜杠菜单列出的 Skill（0.12 的 `ftaiSessions.listSkills`）：生效的 Skill 里没有关掉 `user-invocable` 的，
    /// 与正文里的 `/<name>` 认的是同一份。
    pub async fn invocable(&self, cwd: Option<&Path>) -> Vec<InvocableSkill> {
        self.summaries(cwd)
            .await
            .into_iter()
            .filter(|summary| summary.invocation.user_invocable)
            .map(|summary| InvocableSkill {
                name: summary.name,
                description: summary.description,
                path: summary.path.to_string_lossy().into_owned(),
                source: summary.scope,
            })
            .collect()
    }

    /// 加载生效的那个同名 Skill（0.12 注册表的 `get`）：重新读它的目录，改坏了、已删掉或改了名字时为 None；插件注册的取注册时给的。
    pub async fn get(&self, name: &str, cwd: Option<&Path>) -> Option<SkillDefinition> {
        if !is_skill_name(name) {
            return None;
        }
        let summary = self
            .summaries(cwd)
            .await
            .into_iter()
            .find(|summary| summary.name == name)?;
        if let Some(registered) = &summary.registered {
            let (content, metadata) = (
                registered.skill.content.clone(),
                registered.skill.metadata.clone(),
            );
            return Some(SkillDefinition {
                summary,
                content,
                metadata,
            });
        }
        let directory = summary.path.parent()?.to_path_buf();
        let loaded = tokio::task::spawn_blocking(move || load_skill(&directory))
            .await
            .ok()?
            .ok()??;
        if loaded.document.name != summary.name {
            return None;
        }
        Some(SkillDefinition {
            summary: SkillSummary {
                description: loaded.document.description,
                when_to_use: loaded.document.when_to_use,
                invocation: loaded.document.invocation,
                ..summary
            },
            content: loaded.document.content,
            metadata: loaded.document.metadata,
        })
    }

    /// 管理页的列表：全部 Skill（含关掉的与被盖住的）与读不出来的条目，按目录的优先级排；给了 `cwd` 才列出项目里的。
    pub async fn list(&self, cwd: Option<&Path>) -> SkillList {
        self.watch_cwd(cwd);
        let scan = self.scan(cwd).await;
        SkillList {
            skills: scan.skills.into_iter().map(|(_, entry)| entry).collect(),
            issues: scan.issues,
        }
    }

    /// 列过的目录也监听起来，它的项目目录里的改动照样推送。
    fn watch_cwd(&self, cwd: Option<&Path>) {
        if let Some(cwd) = cwd {
            let mut cwds = self.cwds.lock().unwrap();
            cwds.retain(|known| known != cwd);
            cwds.push_back(cwd.to_path_buf());
            while cwds.len() > MAX_WATCHED_CWDS {
                cwds.pop_front();
            }
        }
        self.update_targets();
    }

    /// 插件读 Skill 之前：跟上这个目录的改动。插件没读过就没有过期的内容要重读，所以第一次读时才开始监听磁盘。
    fn follow_for_plugins(&self, cwd: Option<&Path>) {
        self.watch_cwd(cwd);
        self.disk_notices.call_once(|| {
            let notifying = self.ctx.clone();
            let mut disk = watch::disk_changes(self.targets.subscribe());
            self.ctx.spawn(async move {
                while disk.next().await.is_some() {
                    notify_plugins(&notifying);
                }
            });
        });
    }

    /// 打开或关掉一个 Skill（`id` 是 `SkillEntry.id`）。
    pub async fn set_enabled(&self, id: &str, enabled: bool) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        let path = self.state_path.clone();
        let id = id.to_owned();
        tokio::task::spawn_blocking(move || write_enabled(&path, &id, enabled))
            .await
            .map_err(RemoteError::internal)?
            .map_err(state_error)?;
        self.changed();
        Ok(())
    }

    /// 安装，返回装好的 SKILL.md 路径（remote 名是 `add`：界面一侧的命名空间服务自带 `install`）。只写用户的 Skill 目录
    /// （暂存后整体改名），不碰开关文件；模型在对话里经能力包插件的 `install_skill` 装。
    pub async fn add(&self, source: SkillInstallSource) -> Result<String, RemoteError> {
        let _queue = self.queue.lock().await;
        let work = WorkDir(
            std::env::temp_dir().join(format!("ftai-skill-install-{}", uuid::Uuid::new_v4())),
        );
        std::fs::create_dir_all(&work.0).map_err(|error| write_failed(&error.to_string()))?;
        let installed = async {
            let prepared =
                prepare_source(&source, &work.0, &self.network.no_redirect_client()).await?;
            let origin = SkillInstallOrigin {
                source_type: source.source_type(),
                source: prepared.label,
            };
            let homes = self.homes.clone();
            let path =
                tokio::task::spawn_blocking(move || install_skill(&prepared.root, &origin, &homes))
                    .await
                    .map_err(RemoteError::internal)??;
            tracing::info!(
                "installed skill {} from {}",
                path.display(),
                source.source_type().as_str()
            );
            Ok::<_, RemoteError>(path.to_string_lossy().into_owned())
        }
        .await;
        // 装上与否都推一次：暂存目录在用户目录里出现又消失过
        self.changed();
        installed
    }

    /// 卸载：删掉用户目录里的 Skill（`path` 是 SKILL.md），连同它的开关记录。
    pub async fn uninstall(&self, path: &str) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        let homes = self.homes.clone();
        let state_path = self.state_path.clone();
        let path = PathBuf::from(path);
        tokio::task::spawn_blocking(move || {
            let document = uninstall_skill(&path, &homes)?;
            tracing::info!("uninstalled skill {}", document.display());
            // 目录已经删了；`skills.json` 读不了时留着那一条也无害
            match write_enabled(&state_path, &document.to_string_lossy(), true) {
                Ok(()) | Err(StateWriteError::Unreadable(_)) => Ok(()),
                Err(error) => Err(state_error(error)),
            }
        })
        .await
        .map_err(RemoteError::internal)??;
        self.changed();
        Ok(())
    }

    /// 登记能力包的 Skill（由 packs 插件在启动、能力包装卸与开关后调用），整体替换上一次的。
    pub fn set_packs(&self, packs: Vec<PackSkills>) {
        let mut packs = packs;
        packs.sort_by(|left, right| left.pack.cmp(&right.pack));
        *self.packs.lock().unwrap() = packs;
        self.update_targets();
        self.changed();
    }

    /// 卸载能力包：不再列出它的 Skill，清掉它们的开关记录（同旧版卸载时删掉能力包的配置）。
    pub async fn remove_pack(&self, pack: &str) -> anyhow::Result<()> {
        let _queue = self.queue.lock().await;
        self.packs.lock().unwrap().retain(|item| item.pack != pack);
        self.update_targets();
        let path = self.state_path.clone();
        let prefix = pack_id_prefix(pack);
        let forgotten =
            tokio::task::spawn_blocking(move || forget_ids(&path, |id| id.starts_with(&prefix)))
                .await?;
        // `skills.json` 读不了时留着这几条也无害（能力包已经没了）
        match forgotten {
            Ok(()) | Err(StateWriteError::Unreadable(_)) => {}
            Err(StateWriteError::Write(error)) => return Err(error.into()),
        }
        self.changed();
        Ok(())
    }

    /// 插件注册一个 Skill，随 `scope` 撤销。名字、说明不对或已有插件注册了同名的时报错；与目录里的同名不算错，按优先级盖住或被盖住。
    fn register(
        self: &Arc<Self>,
        scope: &Context,
        owner: String,
        skill: SkillRegistration,
    ) -> anyhow::Result<()> {
        if !is_skill_name(&skill.name) {
            let message = format!("invalid skill name \"{}\"", skill.name);
            return Err(ApiError::new("SKILL_INVALID", message).into());
        }
        if skill.description.is_empty() {
            let message = format!("skill \"{}\" requires a description", skill.name);
            return Err(ApiError::new("SKILL_INVALID", message).into());
        }
        let registered = Arc::new(RegisteredSkill { owner, skill });
        {
            let mut all = self.registered.lock().unwrap();
            if all
                .iter()
                .any(|known| known.skill.name == registered.skill.name)
            {
                let message = format!("skill \"{}\" is already registered", registered.skill.name);
                return Err(ApiError::new("SKILL_DUPLICATE", message).into());
            }
            all.push(registered.clone());
        }
        let skills = self.clone();
        scope.effect(move || {
            skills
                .registered
                .lock()
                .unwrap()
                .retain(|known| !Arc::ptr_eq(known, &registered));
            skills.changed();
        });
        self.changed();
        Ok(())
    }

    /// 这一步的 Skill 目录与 `/<name>` 调用（0.12 的 `tool-skill` 的两个 `agent/pre-step` 监听者，目录在前）。
    async fn prepare_step(
        &self,
        engine: &Engine,
        visible: bool,
        agent: &AgentRef,
        claimed: &[Value],
        messages: &mut Vec<Value>,
    ) {
        let cwd = agent.cwd.as_deref().map(Path::new);
        // 只在这个 agent 看得到本插件的 `skill` 工具时给目录：收起或被同名的盖住时目录一起不给（已发过的换成空目录）
        let summaries = if visible {
            self.summaries(cwd).await
        } else {
            Vec::new()
        };
        let entries: Vec<CatalogEntry> = summaries
            .iter()
            .filter(|summary| summary.invocation.model_invocable)
            .map(|summary| CatalogEntry {
                name: summary.name.clone(),
                description: catalog_entry_description(
                    &summary.description,
                    summary.when_to_use.as_deref(),
                    CATALOG_DESCRIPTION_MAX_LENGTH,
                ),
            })
            .collect();
        let events = engine
            .session(&agent.id)
            .ok()
            .flatten()
            .map(|session| session.events_json())
            .unwrap_or_default();
        apply_catalog(messages, &entries, &catalog_history(&events));

        for name in invoked_skill_names(claimed) {
            let Some(skill) = self.get(&name, cwd).await else {
                continue;
            };
            if !skill.summary.invocation.user_invocable {
                continue;
            }
            messages.push(ftai_agent::prompt::user_message(
                &render_skill_content(&name, skill.summary.resource_base.as_ref(), &skill.content),
                json!({ "kind": "skill-invocation", "name": name, "form": "instructions" }),
            ));
        }
    }
}

/// 模型的 `skill` 工具：加载一个 Skill 的完整说明。
struct SkillTool {
    skills: Weak<FtaiSkills>,
}

#[derive(Deserialize)]
struct SkillArgs {
    name: String,
}

fn skill_parameters() -> Value {
    serde_json::from_str(SKILL_PARAMETERS).expect("valid schema")
}

impl SkillTool {
    async fn load(
        skills: Arc<FtaiSkills>,
        name: String,
        exec: ToolExecution,
    ) -> Result<String, String> {
        if !is_skill_name(&name) {
            return Err(format!("invalid skill name \"{name}\""));
        }
        let unknown = || format!("skill \"{name}\" is unknown or no longer available");
        let unavailable = || format!("skill \"{name}\" is not available for model invocation");
        let cwd = exec.agent.cwd.as_deref().map(Path::new);
        let summary = skills
            .summaries(cwd)
            .await
            .into_iter()
            .find(|summary| summary.name == name)
            .ok_or_else(unknown)?;
        if !summary.invocation.model_invocable {
            return Err(unavailable());
        }
        let skill = skills.get(&name, cwd).await.ok_or_else(unknown)?;
        if !skill.summary.invocation.model_invocable {
            return Err(unavailable());
        }
        Ok(render_skill_content(
            &skill.summary.name,
            skill.summary.resource_base.as_ref(),
            &skill.content,
        ))
    }
}

impl ToolExecutor for SkillTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let skills = self.skills.upgrade();
        async move {
            let value = ftai_agent::args::parse(&exec.arguments);
            let violations = ftai_agent::args::violations(&skill_parameters(), &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let args: SkillArgs = match serde_json::from_value(value) {
                Ok(args) => args,
                Err(error) => return ToolResult::error(&error.to_string()),
            };
            // 失败同 0.12 的 `tool-skill` 抛出的普通错误：模型看到 `Error: <说明>`，tool/result 不带错误名与错误码
            let Some(skills) = skills else {
                return ToolResult::error("skills are unavailable");
            };
            match SkillTool::load(skills, args.name, exec).await {
                Ok(text) => ToolResult::ok(text),
                Err(message) => ToolResult::error(&message),
            }
        }
        .boxed()
    }
}

/// 通知插件 Skill 可能变了。通知要等监听者：另起任务，没有监听者时什么都不做。
fn notify_plugins(ctx: &Context) {
    if ctx.listened::<SkillsChange>() {
        let emitting = ctx.clone();
        ctx.spawn(async move { emitting.emit::<SkillsChange>(()).await });
    }
}

/// 插件的 `ctx.skills`。
struct SkillsService(Arc<FtaiSkills>);

fn cwd_path(cwd: &Option<String>) -> Option<&Path> {
    cwd.as_deref().map(Path::new)
}

impl SkillsApi for SkillsService {
    fn list(
        &self,
        _caller: &Caller,
        cwd: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Vec<ftai_ext::SkillSummary>>> {
        let skills = self.0.clone();
        async move {
            skills.follow_for_plugins(cwd_path(&cwd));
            let summaries = skills.summaries(cwd_path(&cwd)).await;
            Ok(summaries.into_iter().map(wire_summary).collect())
        }
        .boxed()
    }

    fn snapshot(
        &self,
        _caller: &Caller,
        cwd: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<SkillCatalogSnapshot>> {
        let skills = self.0.clone();
        async move {
            skills.follow_for_plugins(cwd_path(&cwd));
            let scan = skills.scan(cwd_path(&cwd)).await;
            Ok(SkillCatalogSnapshot {
                skills: FtaiSkills::effective(&scan)
                    .into_iter()
                    .map(wire_summary)
                    .collect(),
                complete: scan.issues.is_empty(),
            })
        }
        .boxed()
    }

    fn get(
        &self,
        _caller: &Caller,
        name: String,
        cwd: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Option<ftai_ext::SkillDefinition>>> {
        let skills = self.0.clone();
        async move {
            skills.follow_for_plugins(cwd_path(&cwd));
            let definition = skills.get(&name, cwd_path(&cwd)).await;
            Ok(definition.map(wire_definition))
        }
        .boxed()
    }

    fn register(
        &self,
        registration: &Registration,
        skill: SkillRegistration,
    ) -> anyhow::Result<()> {
        let owner = registration.caller.plugin.clone().unwrap_or_default();
        self.0.register(&registration.scope, owner, skill)
    }
}

/// 变化推送：连上时先推一次 changed；本插件的改动（开关、安装卸载、能力包）与磁盘上的改动都推 changed，同一时刻
/// 到的几个合并成一个（界面收到后总是读最新的列表）。
fn watch_events(
    receiver: broadcast::Receiver<()>,
    disk: watch::DiskChanges,
) -> futures::stream::BoxStream<'static, Result<SkillEvent, RemoteError>> {
    let changed = || SkillEvent::Changed;
    let internal = futures::stream::unfold(receiver, |mut receiver| async move {
        match receiver.recv().await {
            Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => Some(((), receiver)),
            Err(broadcast::error::RecvError::Closed) => None,
        }
    });
    futures::stream::once(async move { Ok(changed()) })
        .chain(
            futures::stream::select(internal, disk)
                .ready_chunks(64)
                .map(move |_| Ok(changed())),
        )
        .boxed()
}

#[derive(Deserialize)]
struct ListParams {
    #[serde(default)]
    cwd: Option<String>,
}

#[derive(Deserialize)]
struct SetEnabledParams {
    id: String,
    enabled: bool,
}

#[derive(Deserialize)]
struct AddParams {
    source: SkillInstallSource,
}

#[derive(Deserialize)]
struct PathParams {
    path: String,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("skills", |ctx: Context, config: Config| async move {
        let registry: Arc<ToolRegistry> = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agents is not provided"))?;
        let network = ctx
            .get(FTAI_NETWORK)
            .ok_or_else(|| anyhow::anyhow!("ftaiNetwork is not provided"))?;
        let (targets, _) = watch_channel::channel(Targets::default());
        let skills = Arc::new(FtaiSkills {
            ctx: ctx.clone(),
            homes: SkillHomes {
                ftai_home: config.ftai_home,
                agents_home: config.agents_home,
                builtin_dir: config.builtin_dir,
            },
            state_path: config.state_path,
            network,
            packs: Mutex::default(),
            registered: Mutex::default(),
            disk_notices: Once::new(),
            cwds: Mutex::default(),
            targets,
            queue: tokio::sync::Mutex::new(()),
            events: broadcast::channel(64).0,
        });
        skills.update_targets();

        // 每一步认的是登记进注册表的那一个执行者（同名的工具可能来自别处）
        let executor = registry.register(
            &ctx,
            None,
            Tool {
                schema: ToolSchema {
                    name: SKILL_TOOL.into(),
                    description: SKILL_DESCRIPTION.into(),
                    parameters: skill_parameters(),
                },
                executor: Arc::new(SkillTool {
                    skills: Arc::downgrade(&skills),
                }),
                needs_approval: false,
            },
        )?;

        let stepping = Arc::downgrade(&skills);
        let tools = registry.clone();
        ctx.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
            let skills = stepping.clone();
            let engine = engine.clone();
            let tools = tools.clone();
            let executor = executor.clone();
            async move {
                let agent = input.agent.clone();
                let claimed = input.claimed.clone();
                let decision = next.run(input).await;
                let Some(skills) = skills.upgrade() else {
                    return decision;
                };
                let mut messages = match decision {
                    PreStepDecision::Enter { messages } => messages,
                    rejected => return rejected,
                };
                let visible = tools.view(&agent.id).iter().any(|tool| {
                    tool.schema.name == SKILL_TOOL && Arc::ptr_eq(&tool.executor, &executor)
                });
                skills
                    .prepare_step(&engine, visible, &agent, &claimed, &mut messages)
                    .await;
                PreStepDecision::Enter { messages }
            }
        });

        let shared = skills.clone();
        remote.call(&ctx, "ftaiSkills.list", move |params: ListParams| {
            let skills = shared.clone();
            async move {
                Ok::<_, RemoteError>(skills.list(params.cwd.as_deref().map(Path::new)).await)
            }
        })?;
        let shared = skills.clone();
        remote.call(&ctx, "ftaiSkills.invocable", move |params: ListParams| {
            let skills = shared.clone();
            async move {
                Ok::<_, RemoteError>(skills.invocable(params.cwd.as_deref().map(Path::new)).await)
            }
        })?;
        let shared = skills.clone();
        remote.call(
            &ctx,
            "ftaiSkills.setEnabled",
            move |params: SetEnabledParams| {
                let skills = shared.clone();
                async move { skills.set_enabled(&params.id, params.enabled).await }
            },
        )?;
        let shared = skills.clone();
        remote.call(&ctx, "ftaiSkills.add", move |params: AddParams| {
            let skills = shared.clone();
            async move { skills.add(params.source).await }
        })?;
        let shared = skills.clone();
        remote.call(&ctx, "ftaiSkills.delete", move |params: PathParams| {
            let skills = shared.clone();
            async move { skills.uninstall(&params.path).await }
        })?;
        let shared = skills.clone();
        remote.stream(&ctx, "ftaiSkills.watch", move |(): ()| {
            watch_events(
                shared.events.subscribe(),
                watch::disk_changes(shared.targets.subscribe()),
            )
        })?;

        ctx.provide(
            SKILLS_API,
            Arc::new(SkillsService(skills.clone())) as Arc<dyn SkillsApi>,
        )?;
        ctx.provide(FTAI_SKILLS, skills)?;
        Ok(())
    })
    .inject(&[
        TOOLS.name(),
        REMOTE.name(),
        ENGINE.name(),
        FTAI_NETWORK.name(),
    ])
}

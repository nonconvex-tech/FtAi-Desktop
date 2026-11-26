//! 导入写入的宿主服务（同 0.12 各类数据的 `*Target`）：只列导入器用到的方法，各类经它们写，导入器不直接写别的插件的文件。
//! 实现在本文件里转给持有数据的插件（[`host_targets`]）；测试换成内存里的实现。几个插件的方法要 `&Arc<Self>`，实现在它们的
//! `Arc` 上。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use ftai_agent::attachments::{ATTACHMENTS, AttachmentStore};
use ftai_agent::remote::ENGINE;

use ftai_framework::{Context, ServiceKey};
use ftai_plugin_data_sources::{FTAI_DATA_SOURCES, FtaiDataSources};
use ftai_plugin_ftai_account::types::LegacyTokenImport;
use ftai_plugin_ftai_account::{FTAI_ACCOUNT, FtaiAccount};
use ftai_plugin_host::{SetEnabledError, TS_PLUGINS, TsPlugins};
use ftai_plugin_mcp::oauth::{LegacyOAuthGrant, LegacyOAuthImport};
use ftai_plugin_mcp::{FTAI_MCP, FtaiMcp};
use ftai_plugin_memory::FTAI_MEMORY;
use ftai_plugin_packs::{FTAI_PACKS, FtaiPacks};
use ftai_plugin_providers::profile::Profile;
use ftai_plugin_providers::{CreateError, PROVIDERS, Providers};
use ftai_plugin_schedule::SCHEDULE;
use ftai_plugin_schedule::service::{Failure, Schedule};
use ftai_plugin_schedule::store::Status;
use ftai_plugin_skills::{FTAI_SKILLS, FtaiSkills};
use ftai_plugin_workspace::WORKSPACE_REGISTRY;
use ftai_plugin_workspace::registry::{WorkspaceRegistry, realpath_normalize};
use ftai_plugin_workspace_changes::{WORKSPACE_CHANGES, WorkspaceChanges};
use ftai_remote::RemoteError;
use ftai_session::SessionStore;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Map, Value};

/// 旧版本机数据里只有主进程读得到的部分，由宿主入口提供（同 0.12 的 `ctx.ftaiLegacyDesktop`）。
pub trait LegacyDesktop: Send + Sync {
    /// 旧正式版保存的登录令牌：没有时（没登录过、开发版、宿主不是由主进程拉起的）为 None；主进程没能读出时报错，导入器下次
    /// 启动再试。
    fn read_user_token(&self) -> BoxFuture<'_, anyhow::Result<Option<String>>>;
}

pub const FTAI_LEGACY_DESKTOP: ServiceKey<dyn LegacyDesktop> = ServiceKey::new("ftaiLegacyDesktop");

/// 下游发行版注入的可选历史数据导入扩展（例如附加的内置路由别名、托管 preset 过滤与凭据导入单元）。
pub trait LegacyImportExtension: Send + Sync {
    /// 额外的内置提供方映射（旧名称 → 新路由 id）。
    fn builtin_routes(&self) -> Vec<(String, String)> {
        Vec::new()
    }

    /// 旧版 `models.json` 中由本扩展接管、不作为第三方提供方导入的 `presetId` 列表。
    fn managed_preset_ids(&self) -> Vec<String> {
        Vec::new()
    }

    /// 追加到 `credential` 步骤中的导入单元。
    fn credential_units(
        &self,
        _legacy: Arc<crate::legacy_files::LegacyFiles>,
    ) -> BoxFuture<'static, Result<Vec<crate::runner::ImportUnit>, crate::errors::ImportError>>
    {
        Box::pin(async { Ok(Vec::new()) })
    }
}

pub const EXTRA_IMPORTERS: ServiceKey<dyn LegacyImportExtension> =
    ServiceKey::new("ftaiImportExtension");

/// 登录与账号埋点（ftai-account）。
pub trait Account: Send + Sync {
    /// 等启动时的登录恢复结束。
    fn restored(&self) -> BoxFuture<'_, ()>;
    fn current_user_id(&self) -> Option<String>;
    /// 发一条埋点（导入汇总，见 [`crate::telemetry`]），即发即忘。
    fn track(&self, event: &str, properties: Map<String, Value>);
    fn import_legacy_token<'a>(
        &'a self,
        token: &'a str,
    ) -> BoxFuture<'a, Result<LegacyTokenImport, RemoteError>>;
}

/// 数据源凭据（data-sources）。
pub trait DataSources: Send + Sync {
    /// 钥匙串里这个源已配的字段。源 id 不合规时报 `ftai-data-sources/invalid-argument`。
    fn configured_fields<'a>(
        &'a self,
        source_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, RemoteError>>;
    fn set_credentials<'a>(
        &'a self,
        source_id: &'a str,
        values: BTreeMap<String, String>,
    ) -> BoxFuture<'a, Result<(), RemoteError>>;
}

/// 记忆的总开关（memory）。
pub trait Memory: Send + Sync {
    fn set_enabled(&self, enabled: bool) -> BoxFuture<'_, Result<(), RemoteError>>;
}

/// 已装的能力包。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledPack {
    /// `<名字>@<命名空间>`。
    pub id: String,
    /// 应用自带的是 `builtin`。
    pub namespace: String,
}

/// 能力包的开关（packs）。
pub trait Packs: Send + Sync {
    fn list(&self) -> BoxFuture<'_, Result<Vec<InstalledPack>, RemoteError>>;
    fn set_enabled<'a>(
        &'a self,
        id: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), RemoteError>>;
}

/// 列得出的 Skill。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedSkill {
    /// 开关用的键（内置的 `builtin:<名字>`，能力包里的 `pack:<能力包 id>/<目录>`，其余是 SKILL.md 的路径）。
    pub id: String,
    pub name: String,
}

/// Skill 的开关（skills）。
pub trait Skills: Send + Sync {
    fn list(&self) -> BoxFuture<'_, Vec<ListedSkill>>;
    fn set_enabled<'a>(
        &'a self,
        id: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), RemoteError>>;
}

/// MCP 服务器与它们的 OAuth 令牌（mcp）。
pub trait Mcp: Send + Sync {
    /// 全部服务器，形状同宿主协议的 `ftaiMcp.list`（`name`、`config`，能力包与插件登记的另有 `pack`、`provider`）。
    fn list(&self) -> BoxFuture<'_, Result<Vec<Value>, RemoteError>>;
    /// 添加用户的服务器；配置无效时报 `ftai-mcp/invalid-config`。
    fn add<'a>(
        &'a self,
        name: &'a str,
        config: &'a Value,
    ) -> BoxFuture<'a, Result<(), RemoteError>>;
    fn import_legacy_oauth<'a>(
        &'a self,
        name: &'a str,
        grant: &'a LegacyOAuthGrant,
    ) -> BoxFuture<'a, Result<LegacyOAuthImport, RemoteError>>;
}

/// 工作区登记（workspace）。
pub trait Workspaces: Send + Sync {
    /// 为目录登记工作区，同一目录已有的取回它；`title` 只在新建时用。返回工作区 id。
    fn create<'a>(
        &'a self,
        path: &'a str,
        title: Option<&'a str>,
    ) -> BoxFuture<'a, Result<String, RemoteError>>;
    /// 目录（按真实路径）对应的工作区 id；没有时为 None。
    fn find<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<Option<String>, RemoteError>>;
    /// 把会话挂到工作区，已挂上的不变。
    fn attach_session<'a>(
        &'a self,
        workspace: &'a str,
        session: &'a str,
    ) -> BoxFuture<'a, Result<(), RemoteError>>;
    /// 归档会话（同时取消置顶），已归档的不变。
    fn archive_session<'a>(&'a self, session: &'a str) -> BoxFuture<'a, Result<(), RemoteError>>;
    /// 置顶会话，已置顶的不变。
    fn pin_session<'a>(&'a self, session: &'a str) -> BoxFuture<'a, Result<(), RemoteError>>;
}

/// 第三方提供方的模型路由（providers）。
pub trait ProviderRoutes: Send + Sync {
    /// 已有的全部路由（id → 配置），按文件里的顺序。
    fn routes(&self) -> anyhow::Result<Vec<(String, Profile)>>;
    /// 按给定 id 建一条路由，给了 key 时存在配置的 `apiKeyEnv` 下；被拒时什么都不存。
    fn create<'a>(
        &'a self,
        id: &'a str,
        profile: &'a Profile,
        api_key: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), CreateError>>;
}

/// 已安排的一个任务（schedule 的 `catalog` 里导入用到的几项）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduledTask {
    pub id: String,
    pub session_id: String,
    /// 规则的种类（`daily`、`weekly`、`cron`、`every` 等）。
    pub kind: String,
    pub title: String,
    pub prompt: String,
    /// 进行中（不是暂停或已结束）。
    pub active: bool,
}

/// 定时任务（schedule）。
pub trait Schedules: Send + Sync {
    /// 全部任务（各种状态）。
    fn tasks(&self) -> Result<Vec<ScheduledTask>, Failure>;
    /// 在会话上建任务，返回任务 id。`request` 同 schedule 建任务的请求（`title`、`prompt` 与一个选择器）；规则或内容不合法时
    /// 报 [`Failure::Input`]。
    fn create<'a>(
        &'a self,
        session_id: &'a str,
        request: &'a Value,
    ) -> BoxFuture<'a, Result<String, Failure>>;
    /// 暂停任务；已暂停的不变。
    fn pause<'a>(&'a self, session_id: &'a str, id: &'a str) -> BoxFuture<'a, Result<(), Failure>>;
}

/// 插件的开关（「功能」页的同一条路径，[`TsPlugins::set_enabled`]）。
pub trait Plugins: Send + Sync {
    fn set_enabled<'a>(
        &'a self,
        name: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), SetEnabledError>>;
}

/// 可能不在的服务，执行时再取。
pub type Lookup<T> = Arc<dyn Fn() -> Option<Arc<T>> + Send + Sync>;

/// 导入写入的全部宿主服务。
#[derive(Clone)]
pub struct Targets {
    pub account: Arc<dyn Account>,
    pub desktop: Arc<dyn LegacyDesktop>,
    /// 数据源插件不在「功能」页里，但配置有误时可能没起来。
    pub data_sources: Lookup<dyn DataSources>,
    pub memory: Arc<dyn Memory>,
    pub packs: Arc<dyn Packs>,
    pub skills: Arc<dyn Skills>,
    pub mcp: Arc<dyn Mcp>,
    pub workspaces: Arc<dyn Workspaces>,
    pub providers: Arc<dyn ProviderRoutes>,
    /// 宿主没有 TS 插件进程（不经主进程直接起）时不在。
    pub plugins: Lookup<dyn Plugins>,
    pub schedules: Arc<dyn Schedules>,
    /// 会话存储（`FTAI_HOST_HOME/sessions`）：导入的会话直接写进去，同 0.12 写会话持久化。
    pub sessions: Arc<SessionStore>,
    pub attachments: Arc<AttachmentStore>,
    /// 每轮改动两侧内容的副本。
    pub changes: Arc<WorkspaceChanges>,
    /// 没有项目目录的会话用的默认目录（Agent 核心的 `default_cwd`）。
    pub default_directory: PathBuf,
    /// 会话目录变了（Agent 核心的 `catalog_changed`）：界面的会话列表随之刷新。
    pub catalog_changed: Arc<dyn Fn() + Send + Sync>,
}

/// 导入器依赖的宿主服务，全部就绪才起来（可能不在的两个除外）。
pub const HOST_SERVICES: [&str; 13] = [
    ENGINE.name(),
    PROVIDERS.name(),
    ATTACHMENTS.name(),
    WORKSPACE_CHANGES.name(),
    FTAI_ACCOUNT.name(),
    FTAI_LEGACY_DESKTOP.name(),
    FTAI_MEMORY.name(),
    FTAI_PACKS.name(),
    FTAI_SKILLS.name(),
    FTAI_MCP.name(),
    WORKSPACE_REGISTRY.name(),
    SCHEDULE.name(),
    ftai_remote::REMOTE.name(),
];

/// 宿主里持有各份数据的插件；`home` 是宿主数据目录（`FTAI_HOST_HOME`）。
pub fn host_targets(ctx: &Context, home: &Path) -> anyhow::Result<Targets> {
    fn require<T: ?Sized + Send + Sync + 'static>(
        ctx: &Context,
        key: ServiceKey<T>,
    ) -> anyhow::Result<Arc<T>> {
        ctx.get(key)
            .ok_or_else(|| anyhow::anyhow!("{} is not provided", key.name()))
    }
    let data_sources = ctx.clone();
    let plugins = ctx.clone();
    let engine = require(ctx, ENGINE)?;
    let default_directory = engine.default_cwd().to_path_buf();
    Ok(Targets {
        sessions: Arc::new(SessionStore::new(home)),
        attachments: require(ctx, ATTACHMENTS)?,
        changes: require(ctx, WORKSPACE_CHANGES)?,
        default_directory,
        catalog_changed: Arc::new(move || engine.catalog_changed()),
        account: require(ctx, FTAI_ACCOUNT)?,
        desktop: require(ctx, FTAI_LEGACY_DESKTOP)?,
        data_sources: Arc::new(move || {
            data_sources
                .get(FTAI_DATA_SOURCES)
                .map(|service| service as Arc<dyn DataSources>)
        }),
        memory: Arc::new(require(ctx, FTAI_MEMORY)?),
        packs: require(ctx, FTAI_PACKS)?,
        skills: require(ctx, FTAI_SKILLS)?,
        mcp: Arc::new(require(ctx, FTAI_MCP)?),
        workspaces: require(ctx, WORKSPACE_REGISTRY)?,
        providers: require(ctx, PROVIDERS)?,
        plugins: Arc::new(move || {
            plugins
                .get(TS_PLUGINS)
                .map(|service| service as Arc<dyn Plugins>)
        }),
        schedules: require(ctx, SCHEDULE)?,
    })
}

impl Account for FtaiAccount {
    fn restored(&self) -> BoxFuture<'_, ()> {
        FtaiAccount::restored(self).boxed()
    }

    fn current_user_id(&self) -> Option<String> {
        FtaiAccount::current_user_id(self)
    }

    fn track(&self, event: &str, properties: Map<String, Value>) {
        FtaiAccount::track(self, event.to_owned(), properties);
    }

    fn import_legacy_token<'a>(
        &'a self,
        token: &'a str,
    ) -> BoxFuture<'a, Result<LegacyTokenImport, RemoteError>> {
        FtaiAccount::import_legacy_token(self, token).boxed()
    }
}

impl DataSources for FtaiDataSources {
    fn configured_fields<'a>(
        &'a self,
        source_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, RemoteError>> {
        async move { Ok(self.credential_status(source_id).await?.configured_fields) }.boxed()
    }

    fn set_credentials<'a>(
        &'a self,
        source_id: &'a str,
        values: BTreeMap<String, String>,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        async move {
            FtaiDataSources::set_credentials(self, source_id, values).await?;
            Ok(())
        }
        .boxed()
    }
}

impl Memory for Arc<ftai_plugin_memory::Memory> {
    fn set_enabled(&self, enabled: bool) -> BoxFuture<'_, Result<(), RemoteError>> {
        ftai_plugin_memory::Memory::set_enabled(self, enabled).boxed()
    }
}

impl Packs for FtaiPacks {
    fn list(&self) -> BoxFuture<'_, Result<Vec<InstalledPack>, RemoteError>> {
        async move {
            Ok(FtaiPacks::list(self)
                .await?
                .into_iter()
                .map(|pack| InstalledPack {
                    id: pack.id,
                    namespace: pack.namespace,
                })
                .collect())
        }
        .boxed()
    }

    fn set_enabled<'a>(
        &'a self,
        id: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        FtaiPacks::set_enabled(self, id, enabled).boxed()
    }
}

impl Skills for FtaiSkills {
    fn list(&self) -> BoxFuture<'_, Vec<ListedSkill>> {
        async move {
            FtaiSkills::list(self, None)
                .await
                .skills
                .into_iter()
                .map(|skill| ListedSkill {
                    id: skill.id,
                    name: skill.name,
                })
                .collect()
        }
        .boxed()
    }

    fn set_enabled<'a>(
        &'a self,
        id: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        FtaiSkills::set_enabled(self, id, enabled).boxed()
    }
}

impl Mcp for Arc<FtaiMcp> {
    fn list(&self) -> BoxFuture<'_, Result<Vec<Value>, RemoteError>> {
        FtaiMcp::list(self).boxed()
    }

    fn add<'a>(
        &'a self,
        name: &'a str,
        config: &'a Value,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        FtaiMcp::add(self, name, config).boxed()
    }

    fn import_legacy_oauth<'a>(
        &'a self,
        name: &'a str,
        grant: &'a LegacyOAuthGrant,
    ) -> BoxFuture<'a, Result<LegacyOAuthImport, RemoteError>> {
        FtaiMcp::import_legacy_oauth(self, name, grant).boxed()
    }
}

impl Workspaces for WorkspaceRegistry {
    fn create<'a>(
        &'a self,
        path: &'a str,
        title: Option<&'a str>,
    ) -> BoxFuture<'a, Result<String, RemoteError>> {
        async move {
            let (workspace, _) = WorkspaceRegistry::create(self, path, title).await?;
            Ok(workspace.workspace_id)
        }
        .boxed()
    }

    fn find<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<Option<String>, RemoteError>> {
        async move {
            let Ok(canonical) = realpath_normalize(path) else {
                return Ok(None);
            };
            Ok(self
                .snapshot()?
                .workspaces
                .into_iter()
                .find(|workspace| workspace.path == canonical)
                .map(|workspace| workspace.workspace_id))
        }
        .boxed()
    }

    fn attach_session<'a>(
        &'a self,
        workspace: &'a str,
        session: &'a str,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        WorkspaceRegistry::attach_session(self, workspace, session).boxed()
    }

    fn archive_session<'a>(&'a self, session: &'a str) -> BoxFuture<'a, Result<(), RemoteError>> {
        async move {
            WorkspaceRegistry::archive_session(self, session, false).await?;
            Ok(())
        }
        .boxed()
    }

    fn pin_session<'a>(&'a self, session: &'a str) -> BoxFuture<'a, Result<(), RemoteError>> {
        async move {
            WorkspaceRegistry::pin_session(self, session).await?;
            Ok(())
        }
        .boxed()
    }
}

impl ProviderRoutes for Providers {
    fn routes(&self) -> anyhow::Result<Vec<(String, Profile)>> {
        Providers::routes(self)
    }

    fn create<'a>(
        &'a self,
        id: &'a str,
        profile: &'a Profile,
        api_key: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), CreateError>> {
        Providers::create(self, id, profile, api_key).boxed()
    }
}

impl Schedules for Schedule {
    fn tasks(&self) -> Result<Vec<ScheduledTask>, Failure> {
        Ok(self
            .catalog()?
            .into_iter()
            .map(|entry| ScheduledTask {
                kind: entry.record.kind().to_owned(),
                id: entry.record.id,
                session_id: entry.session_id,
                title: entry.record.title,
                prompt: entry.record.prompt,
                active: entry.status == Status::Active,
            })
            .collect())
    }

    fn create<'a>(
        &'a self,
        session_id: &'a str,
        request: &'a Value,
    ) -> BoxFuture<'a, Result<String, Failure>> {
        async move { Ok(Schedule::create(self, session_id, request).await?.id) }.boxed()
    }

    fn pause<'a>(&'a self, session_id: &'a str, id: &'a str) -> BoxFuture<'a, Result<(), Failure>> {
        async move {
            Schedule::pause(self, session_id, id).await?;
            Ok(())
        }
        .boxed()
    }
}

impl Plugins for TsPlugins {
    fn set_enabled<'a>(
        &'a self,
        name: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), SetEnabledError>> {
        TsPlugins::set_enabled(self, name, enabled).boxed()
    }
}

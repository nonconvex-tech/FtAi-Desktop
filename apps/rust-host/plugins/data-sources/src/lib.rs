//! 数据源（remote 命名空间 `ftaiDataSources`），照 0.12 的 `@ftai/plugin-data-sources`（翻译旧版 Rust 的 `ext/data-sources` 与
//! app-server 的 `dataSources/*`、`dataSourceCredentials/*`、`marketplace/fetchIndex`）。
//!
//! - **包**（packages.rs）：`$FTAI_HOME/data-sources/<id>/`，与旧版共用；列出、目录、从市场安装与卸载。
//! - **市场**（market.rs）：服务端的目录经账号插件以登录身份取，宿主算出每个源的状态；安装从 npm 下载源取那个版本
//!   。
//! - **设置**（settings.rs）：设置页的源与一级分类开关，以及预装过的源，存 `FTAI_HOST_HOME/data-sources.json`。
//! - **预装与自动更新**（preinstall.rs）：启动时与之后定时按市场目录预装、更新标了预装的源；本机的源一有变化就经
//!   `ftaiDataSources.watch` 通知界面。
//! - **凭据**（credentials.rs）：凭据服务的记录，宿主组合映射到旧版的钥匙串条目；只写不读给界面。
//! - **会话勾选**：数据菜单的勾选记在会话日志（插件记录 `plugin:ftai/data-sources`，模型看不到），最后一条为准，没有时为空。
//! - **模型**（tools.rs）：data_list / data_search / data_read / data_query 注册在全局，按会话可见的源收起：没有可见的源时四个都收起、提示词段为空；
//!   没有源能实时查询时只收起 data_query。可见 = 勾选 ∩ 启用状态 ∩ 当前用户能看到的源。工具执行时按当时的状态再读一遍。
//!
//! 与 0.12 的差别：0.12 在组装之前拿不到异步的时机，只能维护一份视图缓存、在建立 agent、换人、装卸、改勾选时重算；这里每一步
//! 组装之前（`agent/pre-assemble`）现读勾选、启用状态与包（都很小），不需要缓存。子 agent 跟随父会话的勾选要读会话头，Rust 的
//! Agent 核心还没有公开会话头，目前子 agent 只看自己日志里的勾选（分叉来的带着父会话的记录）。

pub mod credentials;
pub mod ftshare_limit;
pub mod market;
pub mod packages;
pub mod preinstall;
pub mod protocol;
pub mod query;
pub mod settings;
pub mod tools;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_agent::attachments::ATTACHMENTS;
use ftai_agent::engine::Engine;
use ftai_agent::registry::{TOOLS, ToolRegistry};
use ftai_agent::remote::ENGINE;
use ftai_ext::npm::{DEFAULT_NPM_REGISTRY, NPM_REGISTRY};
use ftai_ext::sso::SSO_ACCESS;
use ftai_ext::{PreAssemble, PreAssemblePoint, ToolFilter};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_plugin_credentials_keyring::CREDENTIALS;
use ftai_plugin_ftai_account::{FTAI_ACCOUNT, FtaiAccount, SubjectChanged};
use ftai_plugin_network::{FTAI_NETWORK, FtaiNetwork};
use ftai_remote::{REMOTE, RemoteError};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::credentials::{DataSourceCredentials, DataSourceCredentialsStatus};
use crate::market::{DataSourceMarket, MarketCache};
use crate::packages::{
    DataSourceCatalogView, DataSourceEnablement, DataSourceSummary, LoadedSource, PackageError,
    PackageErrorKind, PackageStore, SelectionPolicy,
};
use crate::protocol::{DataSourceSelection, http_provider_of, is_safe_source_id};
use crate::query::{DEFAULT_FTSHARE_ORIGINS, FtshareApiKeyAccess, QueryDeps, SsoAccess};
use crate::settings::{SettingsStore, as_policy};
use crate::tools::{
    LoadSources, QueryDepsOf, TOOL_LIST, TOOL_QUERY, TOOL_READ, TOOL_SEARCH, TrackEvent,
    data_sources_section, data_tools_with_tracker,
};

/// 勾选的日志记录（名字由 Agent 核心定义，核心也读它）。
pub use ftai_agent::catalog::DATA_SOURCES_RECORD as SELECTION_RECORD;
/// 包目录（`$FTAI_HOME` 下）。
const PACKAGES_DIR: &str = "data-sources";
/// 提示词段（MCP_SERVERS 之后 30）。
const SECTION: &str = "tool:data-sources";
const SECTION_ORDER: i32 = 3100 + 30;
/// 预装与自动更新的检查间隔，以及取不到目录时的重试间隔（产品约束，项目规格文档）。
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const RETRY_INTERVAL: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// `$FTAI_HOME`：包在它下面的 `data-sources/`。
    pub ftai_home: PathBuf,
    /// 启用状态的设置文件（`FTAI_HOST_HOME/data-sources.json`）。
    pub state_path: PathBuf,
    /// 旧版主进程的偏好文件：设置文件还不存在时从它导入启用状态。
    #[serde(default)]
    pub legacy_preferences_path: Option<PathBuf>,
    /// 允许自动注入当前登录用户 FTShare API Key 的网关 origin 列表；默认 [`DEFAULT_FTSHARE_ORIGINS`]。
    #[serde(default)]
    pub ftshare_origins: Option<Vec<String>>,
}

/// 勾选的形状：源 id 合法、分类 id 是字符串；同一个源只留第一条。
pub fn normalize_selections(raw: &Value) -> Vec<DataSourceSelection> {
    let Some(entries) = raw.as_array() else {
        return Vec::new();
    };
    let mut selections: Vec<DataSourceSelection> = Vec::new();
    for entry in entries {
        let Some(source_id) = entry.get("sourceId").and_then(Value::as_str) else {
            continue;
        };
        if !is_safe_source_id(source_id)
            || selections.iter().any(|seen| seen.source_id == source_id)
        {
            continue;
        }
        match entry.get("categoryIds") {
            None | Some(Value::Null) => selections.push(DataSourceSelection {
                source_id: source_id.to_owned(),
                category_ids: None,
            }),
            Some(Value::Array(ids)) => {
                let mut unique: Vec<String> = Vec::new();
                for id in ids.iter().filter_map(Value::as_str) {
                    if !unique.iter().any(|seen| seen == id) {
                        unique.push(id.to_owned());
                    }
                }
                selections.push(DataSourceSelection {
                    source_id: source_id.to_owned(),
                    category_ids: Some(unique),
                });
            }
            Some(_) => {}
        }
    }
    selections
}

/// 会话日志里的勾选：最后一条记录为准，没有时为空。
pub fn selections_in(events: &[Value]) -> Vec<DataSourceSelection> {
    events
        .iter()
        .rev()
        .find(|event| event["type"] == SELECTION_RECORD)
        .map(|event| normalize_selections(&event["data"]["selections"]))
        .unwrap_or_default()
}

fn package_error(error: PackageError, source_id: &str) -> RemoteError {
    let (code, details) = match error.kind {
        PackageErrorKind::InvalidArgument => ("invalid-argument", json!({})),
        PackageErrorKind::NotFound => ("not-found", json!({ "sourceId": source_id })),
        PackageErrorKind::ManifestInvalid => ("manifest-invalid", json!({})),
        PackageErrorKind::CatalogInvalid => ("catalog-invalid", json!({})),
        PackageErrorKind::UnsupportedProtocol(version) => (
            "unsupported-protocol",
            json!({ "sourceId": source_id, "protocolVersion": version }),
        ),
        PackageErrorKind::PackageInvalid => {
            ("package-invalid", json!({ "message": error.message }))
        }
        PackageErrorKind::DownloadFailed => {
            ("download-failed", json!({ "message": error.message }))
        }
        PackageErrorKind::IntegrityMismatch => {
            ("integrity-mismatch", json!({ "sourceId": source_id }))
        }
    };
    RemoteError::new(format!("ftai-data-sources/{code}"), error.message).with_details(details)
}

fn invalid_argument(message: &str) -> RemoteError {
    RemoteError::new("ftai-data-sources/invalid-argument", message).with_details(json!({}))
}

fn store_failed(error: impl std::fmt::Display) -> RemoteError {
    tracing::warn!("ftai-data-sources: the credential store failed: {error}");
    RemoteError::new(
        "ftai-data-sources/credentials-store-failed",
        "credentials store failed",
    )
    .with_details(json!({}))
}

fn not_live(session_id: &str) -> RemoteError {
    RemoteError::new(
        "ftai-data-sources/not-live",
        format!("session \"{session_id}\" is not live"),
    )
    .with_details(json!({}))
}

/// SSO 插件给查询用的两样：授权名单与现换的访问令牌。
struct Sso(Arc<dyn ftai_ext::sso::SsoAccess>);

impl SsoAccess for Sso {
    fn is_authorized(&self, url: &url::Url) -> bool {
        self.0.is_authorized(url.as_str())
    }

    fn access_token(&self) -> BoxFuture<'_, Result<String, String>> {
        self.0.access_token()
    }
}

/// 账号插件给内置 FTShare 数据源用的长期 API Key 访问口；未登录按「没有 Key」处理，其余失败记日志后降级。
struct AccountFtshareApiKey {
    account: Arc<FtaiAccount>,
    trusted_origins: Vec<String>,
}

impl FtshareApiKeyAccess for AccountFtshareApiKey {
    fn trusted_origins(&self) -> &[String] {
        &self.trusted_origins
    }

    fn api_key(&self, refresh: bool) -> BoxFuture<'_, Result<Option<String>, String>> {
        async move {
            match self.account.ftshare_api_key(refresh).await {
                Ok(key) => Ok(key),
                Err(error) if error.code == "ftai-account/signed-out" => Ok(None),
                Err(error) => Err(format!("{}: {}", error.code, error.message)),
            }
        }
        .boxed()
    }

    fn signed_in(&self) -> BoxFuture<'_, bool> {
        async move {
            self.account.restored().await;
            self.account.current_user_id().is_some()
        }
        .boxed()
    }
}

/// 数据源服务（数据导入经它导旧版回退文件里的凭据）。
pub const FTAI_DATA_SOURCES: ServiceKey<FtaiDataSources> = ServiceKey::new("ftaiDataSources");

pub struct FtaiDataSources {
    ctx: Context,
    engine: Arc<Engine>,
    registry: Arc<ToolRegistry>,
    network: Arc<FtaiNetwork>,
    packages: PackageStore,
    settings: SettingsStore,
    credentials: DataSourceCredentials,
    /// 允许自动注入当前登录用户 FTShare API Key 的网关 origin 列表。
    ftshare_origins: Vec<String>,
    /// 市场目录的缓存。
    market: MarketCache,
    /// 本机的源有变化（装、卸、更新，不论来自界面还是后台）时通知 `ftaiDataSources.watch`。
    changes: tokio::sync::broadcast::Sender<()>,
    /// 预装与自动更新的检查同一时刻只跑一次。
    maintaining: tokio::sync::Mutex<()>,
    /// 每个 agent 这一步的提示词段。
    sections: Mutex<HashMap<String, String>>,
    /// 收起了数据工具的 agent 与收起所在的作用域（撤销作用域即放开）。
    hidden: Mutex<HashMap<String, Context>>,
}

impl FtaiDataSources {
    /// 当前用户能不能看到仅内部可见的源：账号插件不在或未登录时不能。
    async fn allow_internal(&self) -> bool {
        match self.ctx.get(FTAI_ACCOUNT) {
            Some(account) => {
                account.restored().await;
                account.current_user_internal()
            }
            None => false,
        }
    }

    /// 这个会话当前可见的源与告警。
    pub async fn load_for(&self, agent: &str) -> (Vec<LoadedSource>, Vec<String>) {
        let events = match self.engine.session(agent) {
            Ok(Some(session)) => session.events_json(),
            _ => return (Vec::new(), Vec::new()),
        };
        let selections = selections_in(&events);
        if selections.is_empty() {
            return (Vec::new(), Vec::new());
        }
        let policy = SelectionPolicy {
            enablement: as_policy(&self.settings.all().await),
            allow_internal: self.allow_internal().await,
        };
        self.packages.load_selected(&selections, &policy)
    }

    /// 每一步组装之前：这个 agent 的提示词段与收起的工具。
    async fn update(&self, agent: &str) {
        let (sources, warnings) = self.load_for(agent).await;
        for warning in &warnings {
            tracing::warn!("ftai-data-sources: {warning}");
        }
        self.sections
            .lock()
            .unwrap()
            .insert(agent.to_owned(), data_sources_section(&sources));
        let deny: Vec<&str> = if sources.is_empty() {
            vec![TOOL_LIST, TOOL_SEARCH, TOOL_READ, TOOL_QUERY]
        } else if sources
            .iter()
            .any(|source| http_provider_of(&source.manifest).is_some())
        {
            Vec::new()
        } else {
            vec![TOOL_QUERY]
        };
        // 每一步重新收起：agent 结束时注册表会忘掉它的收起，留着旧的作用域会误以为还收着
        let mut hidden = self.hidden.lock().unwrap();
        if let Some(scope) = hidden.remove(agent) {
            scope.dispose();
        }
        if deny.is_empty() {
            return;
        }
        let scope = self.ctx.child(&format!("data-sources:{agent}"));
        let filter = ToolFilter {
            allow: None,
            deny: Some(deny.into_iter().map(str::to_owned).collect()),
        };
        if self.registry.restrict(&scope, agent, filter).is_ok() {
            hidden.insert(agent.to_owned(), scope);
        }
    }

    fn query_deps(&self, agent: &str) -> QueryDeps {
        let provider = self.credentials.provider.clone();
        QueryDeps {
            credentials: Arc::new(move |source_id: String| {
                let credentials = DataSourceCredentials {
                    provider: provider.clone(),
                };
                async move { credentials.load(&source_id).await }.boxed()
            }),
            sso: self
                .ctx
                .get(SSO_ACCESS)
                .map(|sso| Arc::new(Sso(sso)) as Arc<dyn SsoAccess>),
            ftshare_api_key: self.ctx.get(FTAI_ACCOUNT).map(|account| {
                Arc::new(AccountFtshareApiKey {
                    account,
                    trusted_origins: self.ftshare_origins.clone(),
                }) as Arc<dyn FtshareApiKeyAccess>
            }),
            client: self.network.no_redirect_client(),
            attachments: self.ctx.get(ATTACHMENTS),
            model_accepts_images: self
                .engine
                .current_model(agent)
                .and_then(|model| model.images),
        }
    }

    // ── remote：包 ────────────────────────────────────────────────────────────

    pub async fn list(&self) -> Vec<DataSourceSummary> {
        self.packages.list().await
    }

    pub async fn catalog(&self, source_id: &str) -> Result<DataSourceCatalogView, RemoteError> {
        self.packages
            .catalog(source_id)
            .await
            .map_err(|error| package_error(error, source_id))
    }

    /// 从市场安装或更新一个源：装市场目录里它能装的最新可用版本，包名与完整性哈希取自服务端；下载源同 TS 插件的设置。
    pub async fn install_package(&self, source_id: &str) -> Result<DataSourceSummary, RemoteError> {
        if !is_safe_source_id(source_id) {
            return Err(invalid_argument("invalid source id"));
        }
        let market = self.market(false).await?;
        let request = market::install_request(&market, source_id)
            .ok_or_else(|| market::not_in_market(source_id))?;
        let registry = self.ctx.get(NPM_REGISTRY).map_or_else(
            || DEFAULT_NPM_REGISTRY.to_owned(),
            |registry| registry.url(),
        );
        let summary = self
            .packages
            .install(&self.network.client(), &registry, &request)
            .await
            .map_err(|error| package_error(error, source_id))?;
        tracing::info!(
            "ftai-data-sources: installed {} {} from {registry}",
            request.package,
            request.version
        );
        let _ = self.changes.send(());
        Ok(summary)
    }

    /// 卸载：先清凭据，再删本地目录（可随时从市场重装）。
    pub async fn uninstall_package(&self, source_id: &str) -> Result<(), RemoteError> {
        if !is_safe_source_id(source_id) {
            return Err(invalid_argument("invalid source id"));
        }
        self.credentials
            .clear(source_id)
            .await
            .map_err(store_failed)?;
        self.packages
            .uninstall(source_id)
            .await
            .map_err(|error| package_error(error, source_id))?;
        tracing::info!("ftai-data-sources: uninstalled {source_id}");
        let _ = self.changes.send(());
        Ok(())
    }

    /// 市场目录加上本机状态。取不到时是 `ftai-data-sources/market-unavailable`。
    pub async fn market(&self, refresh: bool) -> Result<DataSourceMarket, RemoteError> {
        let account = self
            .ctx
            .get(FTAI_ACCOUNT)
            .ok_or_else(|| market::unavailable("the account service is not running".into()))?;
        account.restored().await;
        let catalog = self.market.catalog(&account, refresh).await?;
        Ok(market::with_local_state(
            catalog,
            &self.packages.list().await,
            account.app_version(),
            account.current_user_internal(),
        ))
    }

    /// 预装与自动更新的一次检查（preinstall.rs）：按目录预装、更新标了预装的源，记下预装过的源。正在检查时直接返回。
    /// 取不到目录时返回错误，由调用方决定多久后重试；单个源装失败只记日志，下一次检查再试。
    pub async fn maintain(&self) -> Result<(), RemoteError> {
        let Ok(_running) = self.maintaining.try_lock() else {
            return Ok(());
        };
        let market = self.market(false).await?;
        let installed = self.packages.list().await;
        let preinstalled = self.settings.preinstalled().await;
        let sso = self.ctx.get(SSO_ACCESS);
        let authorized = |origin: &str| sso.as_ref().is_some_and(|sso| sso.is_authorized(origin));
        let plan = preinstall::plan(&market, &installed, &preinstalled, &authorized);
        for id in &plan.held {
            tracing::info!(
                "ftai-data-sources: not updating {id} automatically: the new version needs an unauthorized service origin"
            );
        }
        let mut mark = plan.mark;
        for id in plan.install {
            match self.install_package(&id).await {
                Ok(_) => mark.push(id),
                Err(error) => tracing::info!(
                    "ftai-data-sources: preinstalling {id} failed, retrying at the next check: {}: {}",
                    error.code,
                    error.message
                ),
            }
        }
        for id in plan.update {
            if let Err(error) = self.install_package(&id).await {
                tracing::info!(
                    "ftai-data-sources: updating {id} failed, retrying at the next check: {}: {}",
                    error.code,
                    error.message
                );
            }
        }
        if !mark.is_empty()
            && let Err(error) = self.settings.mark_preinstalled(&mark).await
        {
            tracing::warn!("ftai-data-sources: recording the preinstalled sources failed: {error}");
        }
        Ok(())
    }

    // ── remote：启用状态 ──────────────────────────────────────────────────────

    /// 全部源的启用状态（没有记录的源按启用）。设置文件保留自己的键序，界面按源 id 取值，不依赖顺序。
    pub async fn enablement_map(&self) -> HashMap<String, DataSourceEnablement> {
        as_policy(&self.settings.all().await)
    }

    async fn set_enablement(
        &self,
        change: impl Future<Output = std::io::Result<settings::EnablementMap>>,
    ) -> Result<HashMap<String, DataSourceEnablement>, RemoteError> {
        change.await.map(|map| as_policy(&map)).map_err(|error| {
            RemoteError::internal(format!("writing the data source settings failed: {error}"))
        })
    }

    // ── remote：凭据 ──────────────────────────────────────────────────────────

    /// 一个源在凭据服务里已配的字段。
    pub async fn credential_status(
        &self,
        source_id: &str,
    ) -> Result<DataSourceCredentialsStatus, RemoteError> {
        if !is_safe_source_id(source_id) {
            return Err(invalid_argument("invalid source id"));
        }
        let configured_fields = self
            .credentials
            .configured_fields(source_id)
            .await
            .map_err(store_failed)?;
        Ok(DataSourceCredentialsStatus {
            source_id: source_id.to_owned(),
            configured_fields,
        })
    }

    /// 存一个源的凭据（设置页与数据导入），返回存后的状态。
    pub async fn set_credentials(
        &self,
        source_id: &str,
        values: BTreeMap<String, String>,
    ) -> Result<DataSourceCredentialsStatus, RemoteError> {
        if !is_safe_source_id(source_id) {
            return Err(invalid_argument("invalid source id"));
        }
        self.credentials
            .save(source_id, values)
            .await
            .map_err(store_failed)?;
        self.credential_status(source_id).await
    }

    // ── remote：会话勾选 ──────────────────────────────────────────────────────

    /// 改会话的勾选，从下一步起生效。没有变化时不写日志。
    pub fn set_selections(&self, session_id: &str, selections: &Value) -> Result<(), RemoteError> {
        let session = self
            .engine
            .session(session_id)
            .ok()
            .flatten()
            .ok_or_else(|| not_live(session_id))?;
        let next = normalize_selections(selections);
        if selections_in(&session.events_json()) == next {
            return Ok(());
        }
        // 写不进去也按不在运行处理
        self.engine
            .append_plugin_record(session_id, SELECTION_RECORD, json!({ "selections": next }))
            .map_err(|error| {
                tracing::warn!("ftai-data-sources: recording the selections failed: {error:#}");
                not_live(session_id)
            })?;
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceParams {
    source_id: String,
}

#[derive(Deserialize)]
struct MarketParams {
    /// 不用缓存，重取目录。
    #[serde(default)]
    refresh: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceEnabledParams {
    source_id: String,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CategoryEnabledParams {
    source_id: String,
    category_id: String,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialsParams {
    source_id: String,
    values: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectionsParams {
    session_id: String,
    selections: Value,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("data-sources", |ctx: Context, config: Config| async move {
        let get = |name: &str| anyhow::anyhow!("{name} is not provided");
        let registry = ctx.get(TOOLS).ok_or_else(|| get("tools"))?;
        let remote = ctx.get(REMOTE).ok_or_else(|| get("remote"))?;
        let alias_ctx = ctx.clone();
        let service = Arc::new(FtaiDataSources {
            ctx: ctx.clone(),
            engine: ctx.get(ENGINE).ok_or_else(|| get("agents"))?,
            registry: registry.clone(),
            network: ctx.get(FTAI_NETWORK).ok_or_else(|| get("ftaiNetwork"))?,
            packages: PackageStore::with_sso_aliases(
                config.ftai_home.join(PACKAGES_DIR),
                Arc::new(move || {
                    alias_ctx
                        .get(SSO_ACCESS)
                        .map_or(&[][..], |sso| sso.auth_type_aliases())
                }),
            ),
            settings: SettingsStore::new(config.state_path, config.legacy_preferences_path),
            credentials: DataSourceCredentials {
                provider: ctx.get(CREDENTIALS).ok_or_else(|| get("credentials"))?,
            },
            ftshare_origins: config
                .ftshare_origins
                .map(|origins| {
                    origins
                        .into_iter()
                        .map(|origin| origin.trim().to_owned())
                        .filter(|origin| !origin.is_empty())
                        .collect::<Vec<_>>()
                })
                .filter(|origins| !origins.is_empty())
                .unwrap_or_else(|| {
                    DEFAULT_FTSHARE_ORIGINS
                        .iter()
                        .map(|origin| (*origin).to_owned())
                        .collect()
                }),
            market: MarketCache::default(),
            changes: tokio::sync::broadcast::channel(16).0,
            maintaining: tokio::sync::Mutex::default(),
            sections: Mutex::default(),
            hidden: Mutex::default(),
        });
        ctx.provide(FTAI_DATA_SOURCES, service.clone())?;

        let weak = Arc::downgrade(&service);
        let load: LoadSources = Arc::new(move |agent: String| {
            let service = weak.clone();
            async move {
                match service.upgrade() {
                    Some(service) => service.load_for(&agent).await,
                    None => (Vec::new(), Vec::new()),
                }
            }
            .boxed()
        });
        let weak = Arc::downgrade(&service);
        let deps: QueryDepsOf = Arc::new(move |agent: &str| match weak.upgrade() {
            Some(service) => service.query_deps(agent),
            None => QueryDeps {
                credentials: Arc::new(|_| async { Ok(BTreeMap::new()) }.boxed()),
                sso: None,
                ftshare_api_key: None,
                client: reqwest::Client::new(),
                attachments: None,
                model_accepts_images: None,
            },
        });
        let track_ctx = ctx.clone();
        let track: TrackEvent = Arc::new(move |event, properties| {
            if let Some(account) = track_ctx.get(FTAI_ACCOUNT) {
                account.track(event, properties);
            }
        });
        for tool in data_tools_with_tracker(load, deps, Some(track)) {
            registry.register(&ctx, None, tool)?;
        }
        let sections = Arc::downgrade(&service);
        registry.section_with(
            &ctx,
            None,
            SECTION,
            SECTION_ORDER,
            Arc::new(move |input| {
                sections
                    .upgrade()
                    .and_then(|service| {
                        service
                            .sections
                            .lock()
                            .unwrap()
                            .get(input.session_id)
                            .cloned()
                    })
                    .unwrap_or_default()
            }),
        );
        let releasing = service.clone();
        ctx.effect(move || {
            for (_, scope) in releasing.hidden.lock().unwrap().drain() {
                scope.dispose();
            }
        });
        let stepping = Arc::downgrade(&service);
        ctx.on::<PreAssemblePoint, _, _>(move |input: PreAssemble| {
            let service = stepping.clone();
            async move {
                if let Some(service) = service.upgrade() {
                    service.update(&input.agent.id).await;
                }
            }
        });

        register_remote(&ctx, &remote, &service)?;

        // 预装与自动更新：启动时检查一次（未登录也会预装受众为「所有人」的源），之后定时检查；
        // 取不到目录时提早重试；登录主体变化时立即唤醒重查，以便及时预装当前账号可见的源。
        // 循环挂在插件的作用域上，停用即停。
        let subject_changed = Arc::new(tokio::sync::Notify::new());
        let wake_maintain = subject_changed.clone();
        ctx.on::<SubjectChanged, _, _>(move |()| {
            wake_maintain.notify_one();
            async {}
        });
        let checking = Arc::downgrade(&service);
        ctx.spawn(async move {
            loop {
                let Some(service) = checking.upgrade() else {
                    return;
                };
                let next = match service.maintain().await {
                    Ok(()) => CHECK_INTERVAL,
                    Err(_) => RETRY_INTERVAL,
                };
                drop(service);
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
        CREDENTIALS.name(),
    ])
}

fn register_remote(
    ctx: &Context,
    remote: &Arc<ftai_remote::Remote>,
    service: &Arc<FtaiDataSources>,
) -> anyhow::Result<()> {
    let shared = service.clone();
    remote.call(ctx, "ftaiDataSources.list", move |(): ()| {
        let service = shared.clone();
        async move { Ok::<_, RemoteError>(service.list().await) }
    })?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.catalog",
        move |params: SourceParams| {
            let service = shared.clone();
            async move { service.catalog(&params.source_id).await }
        },
    )?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.installPackage",
        move |params: SourceParams| {
            let service = shared.clone();
            async move { service.install_package(&params.source_id).await }
        },
    )?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.uninstallPackage",
        move |params: SourceParams| {
            let service = shared.clone();
            async move { service.uninstall_package(&params.source_id).await }
        },
    )?;
    let shared = service.clone();
    let spawner = ctx.clone();
    remote.call(
        ctx,
        "ftaiDataSources.market",
        move |params: MarketParams| {
            let service = shared.clone();
            let spawner = spawner.clone();
            async move {
                let market = service.market(params.refresh).await?;
                // 设置页的「刷新」顺带做一次预装与自动更新的检查（用刚取到的目录），结果经 watch 通知界面
                if params.refresh {
                    let checking = service.clone();
                    spawner.spawn(async move {
                        let _ = checking.maintain().await;
                    });
                }
                Ok::<_, RemoteError>(market)
            }
        },
    )?;
    // 连上时先推一次：断线重连之后界面据此重新读，不漏掉断线期间的变化
    let shared = service.clone();
    remote.stream(ctx, "ftaiDataSources.watch", move |(): ()| {
        let changes =
            futures::stream::unfold(shared.changes.subscribe(), |mut changes| async move {
                match changes.recv().await {
                    Ok(()) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        Some(((), changes))
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => None,
                }
            });
        futures::stream::once(async {})
            .chain(changes)
            .map(|()| Ok::<_, RemoteError>(json!({ "type": "changed" })))
    })?;
    let shared = service.clone();
    remote.call(ctx, "ftaiDataSources.enablementMap", move |(): ()| {
        let service = shared.clone();
        async move { Ok::<_, RemoteError>(service.enablement_map().await) }
    })?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.setSourceEnabled",
        move |params: SourceEnabledParams| {
            let service = shared.clone();
            async move {
                service
                    .set_enablement(
                        service
                            .settings
                            .set_source_enabled(&params.source_id, params.enabled),
                    )
                    .await
            }
        },
    )?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.setCategoryEnabled",
        move |params: CategoryEnabledParams| {
            let service = shared.clone();
            async move {
                service
                    .set_enablement(service.settings.set_category_enabled(
                        &params.source_id,
                        &params.category_id,
                        params.enabled,
                    ))
                    .await
            }
        },
    )?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.credentialStatus",
        move |params: SourceParams| {
            let service = shared.clone();
            async move { service.credential_status(&params.source_id).await }
        },
    )?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.setCredentials",
        move |params: CredentialsParams| {
            let service = shared.clone();
            async move {
                service
                    .set_credentials(&params.source_id, params.values)
                    .await
            }
        },
    )?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.clearCredentials",
        move |params: SourceParams| {
            let service = shared.clone();
            async move {
                if !is_safe_source_id(&params.source_id) {
                    return Err(invalid_argument("invalid source id"));
                }
                service
                    .credentials
                    .clear(&params.source_id)
                    .await
                    .map_err(store_failed)?;
                service.credential_status(&params.source_id).await
            }
        },
    )?;
    let shared = service.clone();
    remote.call(
        ctx,
        "ftaiDataSources.setSelections",
        move |params: SelectionsParams| {
            let service = shared.clone();
            async move { service.set_selections(&params.session_id, &params.selections) }
        },
    )?;
    Ok(())
}

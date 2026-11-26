//! MCP 客户端（服务 `ftaiMcp`，宿主协议方法 `ftaiMcp.*`），照 0.12 的 `@ftai/plugin-mcp`（派生自 `mcp-client`）与
//! `mcp-resources`：
//!
//! - **一个服务管全部服务器**：`FTAI_HOST_HOME/mcp.json` 的服务器（config.rs、file.rs）、能力包自带的（pack.rs，由 packs 插件经
//!   [`FtaiMcp::set_packs`] 登记）、一方插件登记的（[`FtaiMcp::provide_server`]，如经 FtAi 后端转发、要带登录身份的 MCP）。同名时用户的优先，
//!   其次插件登记的（按插件 id），能力包之间按 id 排序取第一个；被盖住的不启动。增删改时只重建有变化的那一个。
//! - **连接**（connection.rs）：子进程与 streamable HTTP 两种传输，环境白名单与请求头照旧版（environment.rs），HTTP 经出网插件的
//!   客户端（http.rs），自动重连，工具名 `mcp__<服务器>__<工具>`，服务器说明进系统提示（`mcp:<服务器>`）。工具按服务器登记为
//!   可延迟（ftai_agent::deferred）：太大的服务器被延迟时，它那一节只有一句话介绍与工具名，有工具加载后换回完整说明（prompt.rs）。
//! - **OAuth**：存下的令牌随 HTTP 请求带上，被拒时刷新（authorized.rs）；`login` 在浏览器里交互登录（login.rs）；令牌与 0.12
//!   共用同一条凭据记录（oauth.rs）。
//! - **资源工具**（`mcp-resources`）：有服务器在运行时注册 `list_mcp_resources`、`list_mcp_resource_templates`、
//!   `read_mcp_resource` 三个工具，系统提示里列出能用的服务器名。
//! - **审批照旧版规则**（approval.rs）：在 `tools/pre-execute` 判断，需要批准时返回 ask；卡片上的「本次对话内允许」「始终允许」经
//!   `rememberApproval` 记下。
//! - **MCP App**（app.rs）：工具按 `_meta.ui.visibility` 注册给模型或只给 App 调；模型调声明了界面的工具成功时，服务器的完整
//!   结果写进 `tool/result.meta`，对话里据此显示 App；界面经 `readAppResource` 读校验过的界面、经 `callAppTool` 替 App 调工具。
//! - **机密只写不读**：列表里环境变量值与请求头值只给名字；增改时值为 null 表示保留已存的值。
//!
//! 审批按会话此刻生效的沙箱模式与审批策略（核心的 `Engine::permissions`）判断；「替我审批」下的询问由核心交给审查者（guardian
//! 插件），结论即最终结论。
//!
//! 与 0.12 的差别：首轮不等刚启动的服务器，没赶上的服务器从下一步起才有工具。

pub mod app;
pub mod approval;
pub mod authorized;
pub mod config;
pub mod connection;
pub mod environment;
pub mod file;
pub mod http;
pub mod login;
pub mod oauth;
pub mod oauth_http;
pub mod pack;
pub mod prompt;
pub mod tools;
pub mod transport;
pub mod types;

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::registry::{Assemble, TOOLS, Tool, ToolExecutor, ToolRegistry, ToolResult};
use ftai_agent::remote::ENGINE;
use ftai_ext::{ApiError, PreToolDecision, ToolExecution, ToolSchema, ToolsPreExecute};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_plugin_credentials_keyring::CREDENTIALS;
use ftai_plugin_network::FTAI_NETWORK;
use ftai_remote::{REMOTE, RemoteError};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use rmcp::model::{PaginatedRequestParams, ReadResourceRequestParams};
use rmcp::{Peer, RoleClient};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::sync::{broadcast, watch};

use crate::app::{
    MCP_APP_MAX_RESOURCE_BYTES, MCP_APP_RESOURCE_TIMEOUT, McpAppResource, McpAppToolResult,
    McpAppValidationError,
};
use crate::approval::{McpCall, SandboxMode, mcp_approval_decision};
use crate::authorized::TokenSource;
use crate::config::{
    McpConfigError, McpServerConfig, McpServerConfigInput, ResolvedServer, Transport,
    assert_server_name, config_view, parse_server_config, resolve_server, tool_approval_mode,
    with_kept_values,
};
use crate::connection::{
    Connection, ConnectionSpec, Created, Factory, Phase, REQUEST_TIMED_OUT, ReconnectPolicy,
    SyncedTool, service_error_message,
};
use crate::environment::{host_environment, uses_static_token};
use crate::file::{
    FileServer, McpFile, McpFileError, OverrideSection, delete_pack_overrides, read_mcp_file,
    write_mcp_server, write_server_override,
};
use crate::http::ClientSource;
use crate::login::{CallbackSettings, LOGIN_TIMEOUT, OAuthLogin, start_login};
use crate::oauth::{LegacyOAuthGrant, LegacyOAuthImport, OAuthServer, OAuthStore, legacy_grant};
use crate::oauth_http::NetworkOAuthHttp;
use crate::pack::{PackServers, apply_pack_override, pack_server_config, parse_pack_override};
use crate::tools::render_resource_result;
use crate::types::{
    McpApprovalScope, McpAuthStatus, McpEvent, McpLoginStart, McpResource, McpResourceList,
    McpResourceTemplate, McpServerEntry, McpServerState, McpToolInfo,
};

/// 服务（Rust 插件之间用：能力包登记服务器、插件宿主转给 TS 插件的 `ftaiMcp.provideServer`）。
pub const FTAI_MCP: ServiceKey<FtaiMcp> = ServiceKey::new("ftaiMcp");

/// 资源列表一次最多翻这么多页，防止服务器的游标不收敛。
const MAX_RESOURCE_PAGES: usize = 20;
/// 系统提示词段的顺序（0.12 的 SECTION_ORDERS.MCP_SERVERS）。
const MCP_SERVERS_ORDER: i32 = 3100;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 服务器配置文件，组合里是 `FTAI_HOST_HOME/mcp.json`。
    pub config_path: PathBuf,
    /// 起服务器的子进程与连接，默认起。只核对登记的组合（导入样本的跑批、测试）设为假，免得执行配置里的命令。
    #[serde(default = "starts_servers")]
    pub start_servers: bool,
}

fn starts_servers() -> bool {
    true
}

/// 一个服务器在宿主上的情况。
struct Runtime {
    /// 表里的键：用户的服务器是名字，能力包的是 `pack:<能力包 id>/<名字>`，插件登记的是 `provided:<插件 id>/<名字>`
    /// （用户的服务器名不含 `:`）。
    key: String,
    name: String,
    pack: Option<String>,
    provider: Option<String>,
    /// 不启动：能力包关着，或被同名的服务器盖住。
    dormant: bool,
    shadowed: bool,
    /// 规范化的配置；无效时为 None，原因在 `invalid`。
    config: Option<McpServerConfig>,
    invalid: Option<String>,
    /// 判断配置有没有变的键。
    config_key: String,
    server: Option<Arc<ResolvedServer>>,
    /// 起起来时的作用域（服务器说明、工具）与连接。
    started: Option<(Context, Arc<Connection>)>,
}

impl Runtime {
    fn connection(&self) -> Option<&Arc<Connection>> {
        self.started.as_ref().map(|(_, connection)| connection)
    }

    fn failed(&self) -> bool {
        self.connection()
            .is_some_and(|connection| connection.live().state().phase == Phase::Failed)
    }

    /// 已连上且握手声明支持 MCP resources 能力。
    fn supports_resources(&self) -> bool {
        self.connection().is_some_and(|connection| {
            let live = connection.live();
            live.peer().is_some() && live.supports_resources()
        })
    }
}

/// 对齐时要有的一个服务器。
struct Desired {
    key: String,
    name: String,
    pack: Option<String>,
    provider: Option<String>,
    resolved: Result<McpServerConfig, String>,
    dormant: bool,
    shadowed: bool,
}

/// 插件登记的一个服务器。
struct Provided {
    /// 区分同一插件撤销后又登记的同名服务器。
    id: u64,
    key: String,
    provider: String,
    name: String,
    config: McpServerConfig,
    /// 登记后第一次对齐完成（之后表里才有它）。
    registered: watch::Receiver<bool>,
}

#[derive(Default)]
struct Inner {
    /// 按加入的顺序（同 0.12 的 Map）：同名时取第一个生效的。
    servers: Vec<Runtime>,
    /// 能力包登记的服务器，按能力包 id 排好。
    packs: Vec<PackServers>,
    provided: Vec<Provided>,
    next_provided: u64,
    /// 上次读到的文件；读不了的期间按它对齐（已在运行的服务器不动），拒绝写入。
    file: Option<McpFile>,
    file_error: Option<String>,
    /// 进行中的 OAuth 登录，按服务器名。
    logins: HashMap<String, Arc<OAuthLogin>>,
    /// 「本次对话内允许」：会话 id → `服务器\0工具`。只在宿主内存里（同旧版）。
    session_approvals: HashMap<String, HashSet<String>>,
    /// 有服务器在运行时，资源工具所在的作用域。
    resources: Option<Context>,
    /// 核心插件直接登记的内置 MCP App 界面资源：`(服务器名, URI)` → `(登记序号, 校验后资源)`。
    builtin_app_resources: HashMap<(String, String), (u64, McpAppResource)>,
    next_builtin_resource: u64,
}

pub struct FtaiMcp {
    /// 插件自己的上下文：服务器的作用域挂在它下面（登记方经服务调进来时也是）。
    home: Context,
    path: PathBuf,
    start_servers: bool,
    /// 宿主醒着（有客户端连着或有轮次在跑，`ftai_ext::presence`）：空闲时服务器全部停下，醒来再按配置起。
    awake: AtomicBool,
    registry: Arc<ToolRegistry>,
    engine: Arc<Engine>,
    oauth: OAuthStore,
    client: ClientSource,
    /// 不跟随重定向的客户端（OAuth 的令牌请求）。
    no_redirect: ClientSource,
    inner: Mutex<Inner>,
    /// 改配置、对齐、重建一律串行，免得两次写入互相覆盖、同一个服务器同时起两个进程。
    queue: tokio::sync::Mutex<()>,
    /// 第一次读完配置并启动服务器后为真；列表等它，界面不会先看到空列表。
    loaded: watch::Sender<bool>,
    events: broadcast::Sender<McpEvent>,
}

fn remote_error(code: &str, message: impl Into<String>, details: Value) -> RemoteError {
    RemoteError::new(code, message).with_details(details)
}

fn not_found(name: &str) -> RemoteError {
    remote_error(
        "ftai-mcp/server-not-found",
        format!("MCP server \"{name}\" does not exist"),
        json!({ "name": name }),
    )
}

fn unavailable(name: &str) -> RemoteError {
    remote_error(
        "ftai-mcp/server-unavailable",
        format!("MCP server \"{name}\" is not connected"),
        json!({ "name": name }),
    )
}

fn invalid_config(reason: &str) -> RemoteError {
    remote_error(
        "ftai-mcp/invalid-config",
        reason,
        json!({ "reason": reason }),
    )
}

fn config_unreadable(reason: &str) -> RemoteError {
    remote_error(
        "ftai-mcp/config-unreadable",
        reason,
        json!({ "reason": reason }),
    )
}

/// 写文件失败：文件读不了时按 config-unreadable，其余是内部错误。
fn write_error(error: anyhow::Error) -> RemoteError {
    match error.downcast_ref::<McpFileError>() {
        Some(McpFileError(reason)) => config_unreadable(reason),
        None => RemoteError::internal(format!("{error:#}")),
    }
}

fn pack_key(pack: &str, name: &str) -> String {
    format!("pack:{pack}/{name}")
}

fn provided_key(provider: &str, name: &str) -> String {
    format!("provided:{provider}/{name}")
}

fn seconds(ms: f64) -> Duration {
    Duration::from_secs_f64(ms / 1000.0)
}

/// 会话此刻生效的沙箱模式与能否询问（核心的 `Engine::permissions`；审批策略 never 的会话不能问，如完全访问与子 Agent）。
/// 会话不在宿主上时按只读、能询问：要问的照问，问不出去时核心按拒绝处理（失败关闭）。能力包的写工具审批同样用它。
pub fn session_permissions(engine: &Engine, session_id: &str) -> (SandboxMode, bool) {
    match engine.permissions(session_id) {
        Ok(Some(permissions)) => (
            permissions.mode,
            permissions.policy != ftai_agent::permissions::ApprovalPolicy::Never,
        ),
        _ => (SandboxMode::ReadOnly, true),
    }
}

/// 资源请求：`resources/list`、`resources/templates/list`（带游标）与 `resources/read`。
enum ResourceRequest {
    List(Option<String>),
    Templates(Option<String>),
    Read(String),
}

/// 界面看到的服务器状态：配置无效的是失败，能力包关着、被盖住或停用的是停用，其余按连接的阶段。
fn server_state(server: Option<&ResolvedServer>, dormant: bool, phase: Phase) -> McpServerState {
    match server {
        None => McpServerState::Failed,
        Some(server) if dormant || !server.enabled => McpServerState::Disabled,
        Some(_) => match phase {
            Phase::Starting => McpServerState::Starting,
            Phase::Ready => McpServerState::Ready,
            Phase::Failed => McpServerState::Failed,
        },
    }
}

impl FtaiMcp {
    fn emit(&self, event: McpEvent) {
        let _ = self.events.send(event);
    }

    fn emit_changed(&self) {
        self.emit(McpEvent::Changed);
    }

    async fn wait_loaded(&self) {
        let _ = self.loaded.subscribe().wait_for(|loaded| *loaded).await;
    }

    fn file_error(&self) -> Option<String> {
        self.inner.lock().unwrap().file_error.clone()
    }

    fn with_runtime<T>(&self, key: &str, read: impl FnOnce(&Runtime) -> T) -> Option<T> {
        let inner = self.inner.lock().unwrap();
        inner
            .servers
            .iter()
            .find(|runtime| runtime.key == key)
            .map(read)
    }

    // ── 服务器的生命周期 ─────────────────────────────────────────────────────────

    /// 按文件与登记的能力包、插件对齐：新的启动，配置变了的重建，没有了的停掉。调用方持有 `queue`。
    /// `retry_failed`：「重新加载」时配置没变但上次失败的也重建一次。
    async fn reconcile(self: &Arc<Self>, retry_failed: bool) {
        let path = self.path.clone();
        let read = tokio::task::spawn_blocking(move || read_mcp_file(&path))
            .await
            .unwrap_or_else(|error| Err(McpFileError(error.to_string())));
        let desired = {
            let mut inner = self.inner.lock().unwrap();
            match read {
                Ok(file) => {
                    inner.file = Some(file);
                    inner.file_error = None;
                }
                Err(McpFileError(reason)) => {
                    tracing::warn!("ftai-mcp: {reason}");
                    inner.file_error = Some(reason);
                }
            }
            let file = inner.file.clone().unwrap_or_default();
            desired(&file, &inner.packs, &inner.provided)
        };
        let mut seen = HashSet::new();
        for entry in desired {
            seen.insert(entry.key.clone());
            let (config, error) = match &entry.resolved {
                Ok(config) => (Value::Object(config.clone()), Value::Null),
                Err(error) => (Value::Null, Value::String(error.clone())),
            };
            let config_key = json!([entry.dormant, config, error]).to_string();
            let previous = {
                let mut inner = self.inner.lock().unwrap();
                let index = inner
                    .servers
                    .iter()
                    .position(|runtime| runtime.key == entry.key);
                let unchanged = index.is_some_and(|index| {
                    let runtime = &inner.servers[index];
                    runtime.config_key == config_key && !(retry_failed && runtime.failed())
                });
                if unchanged {
                    continue;
                }
                index.and_then(|index| inner.servers[index].started.take())
            };
            // 等旧的停干净（stdio 进程退出）再起新的，同一个服务器不会同时有两个进程
            if let Some((scope, connection)) = previous {
                connection.dispose().await;
                scope.dispose();
            }
            let (config, invalid) = match entry.resolved {
                Ok(config) => (Some(config), None),
                Err(error) => (None, Some(error)),
            };
            let mut runtime = Runtime {
                server: config
                    .as_ref()
                    .map(|config| Arc::new(resolve_server(&entry.name, config))),
                key: entry.key,
                name: entry.name,
                pack: entry.pack,
                provider: entry.provider,
                dormant: entry.dormant,
                shadowed: entry.shadowed,
                config,
                invalid,
                config_key,
                started: None,
            };
            if self.starts()
                && !runtime.dormant
                && runtime.server.as_ref().is_some_and(|server| server.enabled)
            {
                runtime.started = Some(self.start(&runtime));
            }
            let mut inner = self.inner.lock().unwrap();
            match inner
                .servers
                .iter()
                .position(|item| item.key == runtime.key)
            {
                Some(index) => inner.servers[index] = runtime,
                None => inner.servers.push(runtime),
            }
        }
        let removed: Vec<Runtime> = {
            let mut inner = self.inner.lock().unwrap();
            let (kept, removed) = std::mem::take(&mut inner.servers)
                .into_iter()
                .partition(|runtime| seen.contains(&runtime.key));
            inner.servers = kept;
            removed
        };
        for mut runtime in removed {
            if let Some((scope, connection)) = runtime.started.take() {
                connection.dispose().await;
                scope.dispose();
            }
        }
        self.refresh_resources();
        self.emit_changed();
    }

    /// 现在该不该起服务器：组合时允许（`start_servers`），宿主也醒着。
    fn starts(&self) -> bool {
        self.start_servers && self.awake.load(Ordering::SeqCst)
    }

    /// 宿主空闲（没有客户端连着，也没有轮次在跑）时停掉全部服务器，子进程随之退出；醒来时照配置把该起的起起来，上次失败的
    /// 也重新试。配置照旧，界面看到的是没在运行。
    async fn set_awake(self: &Arc<Self>, awake: bool) {
        let _queue = self.queue.lock().await;
        if self.awake.swap(awake, Ordering::SeqCst) == awake {
            return;
        }
        if awake {
            let mut inner = self.inner.lock().unwrap();
            for runtime in inner.servers.iter_mut() {
                if runtime.started.is_none()
                    && self.starts()
                    && !runtime.dormant
                    && runtime.server.as_ref().is_some_and(|server| server.enabled)
                {
                    runtime.started = Some(self.start(runtime));
                }
            }
        } else {
            let started: Vec<(Context, Arc<Connection>)> = self
                .inner
                .lock()
                .unwrap()
                .servers
                .iter_mut()
                .filter_map(|runtime| runtime.started.take())
                .collect();
            // 一起停：每个都要等 stdio 进程退出（最多几秒）
            futures::future::join_all(started.into_iter().map(|(scope, connection)| async move {
                connection.dispose().await;
                scope.dispose();
            }))
            .await;
        }
        tracing::info!(awake, "ftai-mcp: servers follow the host tier");
        self.refresh_resources();
        self.emit_changed();
    }

    /// 把服务器起起来：作用域撤销时连接、工具与说明随之撤销。
    fn start(self: &Arc<Self>, runtime: &Runtime) -> (Context, Arc<Connection>) {
        let server = runtime.server.clone().expect("only valid servers start");
        let scope = self.home.child(&format!("ftai-mcp({})", runtime.key));
        let weak = Arc::downgrade(self);
        let changed: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(mcp) = weak.upgrade() {
                // 连接握手或断线都会触发 changed，同步刷新资源工具与列表
                mcp.refresh_resources();
                mcp.emit_changed();
            }
        });
        let connection = Arc::new(Connection::start(
            &scope,
            ConnectionSpec {
                server: server.clone(),
                pack: runtime.pack.clone(),
                factory: self.factory(server.clone()),
                registry: self.registry.clone(),
                policy: ReconnectPolicy::default(),
                changed,
            },
        ));
        let live = Arc::downgrade(connection.live());
        let name = server.name.clone();
        self.registry.section_with(
            &scope,
            None,
            &format!("mcp:{}", server.name),
            MCP_SERVERS_ORDER,
            Arc::new(move |input| {
                let Some(live) = live.upgrade() else {
                    return String::new();
                };
                let tools = live.tools();
                let own: HashSet<&str> = tools
                    .iter()
                    .filter(|tool| tool.model)
                    .map(|tool| tool.public_name.as_str())
                    .collect();
                let info = live.state().server_info;
                prompt::server_section(&name, &live.instructions(), info.as_ref(), &own, input)
            }),
        );
        (scope, connection)
    }

    /// OAuth 请求经出网插件的客户端；`resource` 是配置的资源指示。
    fn oauth_http(&self, resource: Option<String>) -> Arc<NetworkOAuthHttp> {
        Arc::new(NetworkOAuthHttp::new(
            self.client.clone(),
            self.no_redirect.clone(),
            resource,
        ))
    }

    /// 每次尝试新建传输：stdio 起子进程，HTTP 带上固定请求头与存下的 OAuth 令牌（被拒后刷新）。
    fn factory(&self, server: Arc<ResolvedServer>) -> Factory {
        let oauth = self.oauth.clone();
        let client = self.client.clone();
        let no_redirect = self.no_redirect.clone();
        Arc::new(move || {
            let server = server.clone();
            let oauth = oauth.clone();
            let client = client.clone();
            let no_redirect = no_redirect.clone();
            async move {
                let env = host_environment();
                match &server.transport {
                    Transport::Stdio(stdio) => {
                        let home = std::env::home_dir().unwrap_or_default();
                        let (process, tail) = transport::spawn_stdio(stdio, &env, &home)?;
                        Ok(Created::Stdio(process, tail))
                    }
                    Transport::Http(http) => {
                        let token = match oauth.access_token(&server.name, &http.url).await {
                            Ok(token) => token,
                            Err(error) => {
                                tracing::warn!(
                                    "ftai-mcp: cannot read the OAuth state of \"{}\": {error:#}",
                                    server.name
                                );
                                None
                            }
                        };
                        let auth = token.map(|token| {
                            let http_client = Arc::new(NetworkOAuthHttp::new(
                                client.clone(),
                                no_redirect,
                                http.oauth_resource.clone(),
                            ));
                            Arc::new(TokenSource::new(
                                oauth,
                                OAuthServer::of(&server.name, http),
                                http_client,
                                token,
                            ))
                        });
                        let transport =
                            transport::http_transport(&server.name, http, &env, auth, client)?;
                        Ok(Created::Http(transport))
                    }
                }
            }
            .boxed()
        })
    }

    // ── 资源 ─────────────────────────────────────────────────────────────────

    /// 仅当存在已连上且声明支持 resources 能力的服务器时注册三个资源工具，否则撤掉。
    fn refresh_resources(self: &Arc<Self>) {
        let mut inner = self.inner.lock().unwrap();
        let has_resources = inner.servers.iter().any(Runtime::supports_resources);
        if has_resources && inner.resources.is_none() {
            let scope = self.home.child("ftai-mcp: resource tools");
            for tool in resource_tools(Arc::downgrade(self)) {
                if let Err(error) = self.registry.register(&scope, None, tool) {
                    tracing::error!("ftai-mcp: cannot register MCP resource tools: {error:#}");
                }
            }
            inner.resources = Some(scope);
        } else if !has_resources && let Some(scope) = inner.resources.take() {
            scope.dispose();
        }
    }

    /// 这一步 agent 看得到在运行的服务器的被延迟的工具。
    fn has_deferred(&self, input: &Assemble<'_>) -> bool {
        let deferred: HashSet<&str> = input
            .deferred
            .iter()
            .map(|tool| tool.schema.name.as_str())
            .collect();
        let inner = self.inner.lock().unwrap();
        inner
            .servers
            .iter()
            .filter_map(Runtime::connection)
            .any(|connection| {
                connection
                    .live()
                    .tools()
                    .iter()
                    .any(|tool| tool.model && deferred.contains(tool.public_name.as_str()))
            })
    }

    /// 资源工具能用的服务器名（已连上且支持 resources 能力，排好、不重复）。
    fn resource_servers(&self) -> Vec<String> {
        let inner = self.inner.lock().unwrap();
        let names: BTreeSet<String> = inner
            .servers
            .iter()
            .filter(|runtime| runtime.supports_resources())
            .map(|runtime| runtime.name.clone())
            .collect();
        names.into_iter().collect()
    }

    /// 按名字取在运行的服务器的当前连接与单次请求超时；不在运行时报「不可用」，没连上时报「已断开」（说明同 0.12）。
    fn resource_peer(&self, server: &str) -> Result<(Peer<RoleClient>, Duration), String> {
        let inner = self.inner.lock().unwrap();
        let runtime = inner
            .servers
            .iter()
            .find(|runtime| runtime.name == server && runtime.started.is_some())
            .ok_or_else(|| {
                format!("MCP resource server \"{server}\" is unavailable in this agent's scope")
            })?;
        let timeout = runtime
            .server
            .as_ref()
            .map_or(Duration::ZERO, |server| seconds(server.tool_timeout_ms));
        let connection = runtime
            .connection()
            .ok_or_else(|| format!("mcp-client({server}): server is disconnected"))?;
        let peer = connection
            .live()
            .peer()
            .ok_or_else(|| format!("mcp-client({server}): server is disconnected"))?;
        if !connection.live().supports_resources() {
            return Err(format!(
                "MCP resource server \"{server}\" does not support resources"
            ));
        }
        Ok((peer, timeout))
    }

    async fn resource_request(
        &self,
        server: &str,
        request: ResourceRequest,
    ) -> Result<Value, String> {
        let (peer, timeout) = self.resource_peer(server)?;
        let page = |cursor: Option<String>| {
            let mut params = PaginatedRequestParams::default();
            params.cursor = cursor;
            Some(params)
        };
        let json = |value: Result<Value, serde_json::Error>| value.unwrap_or_default();
        let result = match request {
            ResourceRequest::List(cursor) => {
                tokio::time::timeout(timeout, peer.list_resources(page(cursor)))
                    .await
                    .map(|result| result.map(|value| json(serde_json::to_value(value))))
            }
            ResourceRequest::Templates(cursor) => {
                tokio::time::timeout(timeout, peer.list_resource_templates(page(cursor)))
                    .await
                    .map(|result| result.map(|value| json(serde_json::to_value(value))))
            }
            ResourceRequest::Read(uri) => tokio::time::timeout(
                timeout,
                peer.read_resource(ReadResourceRequestParams::new(uri)),
            )
            .await
            .map(|result| result.map(|value| json(serde_json::to_value(value)))),
        };
        match result {
            Err(_) => Err(REQUEST_TIMED_OUT.to_owned()),
            Ok(Err(error)) => Err(service_error_message(&error)),
            Ok(Ok(value)) => Ok(value),
        }
    }

    // ── 审批 ─────────────────────────────────────────────────────────────────

    /// 按模型看到的工具名找到服务器与工具（只给 App 调的工具不在其中）。
    fn find_tool(&self, public_name: &str) -> Option<(String, Arc<ResolvedServer>, SyncedTool)> {
        let inner = self.inner.lock().unwrap();
        inner.servers.iter().find_map(|runtime| {
            let server = runtime.server.clone()?;
            let tool = runtime
                .connection()?
                .live()
                .tools()
                .into_iter()
                .find(|tool| tool.model && tool.public_name == public_name)?;
            Some((runtime.key.clone(), server, tool))
        })
    }

    fn approval_decision(&self, exec: &ToolExecution) -> Option<PreToolDecision> {
        let (_, server, tool) = self.find_tool(&exec.name)?;
        let session = &exec.agent.id;
        let allowed = self
            .inner
            .lock()
            .unwrap()
            .session_approvals
            .get(session)
            .is_some_and(|approved| approved.contains(&format!("{}\0{}", server.name, tool.name)));
        let (sandbox_mode, can_ask) = session_permissions(&self.engine, session);
        mcp_approval_decision(&McpCall {
            approval_mode: tool_approval_mode(&server, &tool.name),
            sandbox_mode,
            can_ask,
            allowed_in_session: allowed,
            annotations: tool.annotations.as_ref(),
        })
    }

    // ── 写配置 ────────────────────────────────────────────────────────────────

    /// 写一个服务器的配置（None 为删除）后对齐。调用方持有 `queue`。
    async fn write(
        self: &Arc<Self>,
        name: &str,
        config: Option<McpServerConfig>,
    ) -> Result<(), RemoteError> {
        if let Some(reason) = self.file_error() {
            return Err(config_unreadable(&reason));
        }
        let path = self.path.clone();
        let name = name.to_owned();
        tokio::task::spawn_blocking(move || write_mcp_server(&path, &name, config.as_ref()))
            .await
            .map_err(RemoteError::internal)?
            .map_err(write_error)?;
        self.reconcile(false).await;
        Ok(())
    }

    /// 写一个能力包服务器或插件登记的服务器的覆盖项后对齐。调用方持有 `queue`。
    async fn write_override(
        self: &Arc<Self>,
        section: OverrideSection,
        owner: &str,
        name: &str,
        change: impl FnOnce(&mut Map<String, Value>),
    ) -> Result<(), RemoteError> {
        if let Some(reason) = self.file_error() {
            return Err(config_unreadable(&reason));
        }
        let current = {
            let inner = self.inner.lock().unwrap();
            inner
                .file
                .as_ref()
                .and_then(|file| file.override_of(section, owner, name).cloned())
        };
        let mut next = parse_pack_override(current.as_ref())
            .map_err(|McpConfigError(reason)| invalid_config(&reason))?;
        change(&mut next);
        let path = self.path.clone();
        let (owner, name) = (owner.to_owned(), name.to_owned());
        tokio::task::spawn_blocking(move || {
            write_server_override(&path, section, &owner, &name, Some(&next))
        })
        .await
        .map_err(RemoteError::internal)?
        .map_err(write_error)?;
        self.reconcile(false).await;
        Ok(())
    }

    /// 这个名字下生效的服务器的键：用户的，或没被盖住的插件登记的、能力包的（能力包关着时没有）。
    fn effective(&self, name: &str) -> Option<String> {
        let inner = self.inner.lock().unwrap();
        inner
            .servers
            .iter()
            .find(|runtime| runtime.key == name)
            .or_else(|| {
                inner
                    .servers
                    .iter()
                    .find(|runtime| runtime.name == name && !runtime.dormant)
            })
            .map(|runtime| runtime.key.clone())
    }

    /// 已连上的服务器的连接：停用、没连上或已放弃重连时按「不可用」拒绝。
    fn require_ready(&self, name: &str) -> Result<Arc<Connection>, RemoteError> {
        let key = self.effective(name).ok_or_else(|| not_found(name))?;
        self.with_runtime(&key, |runtime| runtime.connection().cloned())
            .flatten()
            .filter(|connection| {
                connection.live().state().phase == Phase::Ready
                    && connection.live().peer().is_some()
            })
            .ok_or_else(|| unavailable(name))
    }

    async fn auth_status(
        &self,
        name: &str,
        server: Option<&ResolvedServer>,
        auth_required: bool,
    ) -> McpAuthStatus {
        let Some(Transport::Http(http)) = server.map(|server| &server.transport) else {
            return McpAuthStatus::Unsupported;
        };
        if uses_static_token(http, &host_environment(), cfg!(windows)) {
            return McpAuthStatus::BearerToken;
        }
        if auth_required {
            return McpAuthStatus::NotLoggedIn;
        }
        match self.oauth.has_tokens(name, &http.url).await {
            Ok(true) => McpAuthStatus::OAuth,
            Ok(false) => McpAuthStatus::Unsupported,
            Err(error) => {
                tracing::warn!("ftai-mcp: cannot read the OAuth state of \"{name}\": {error:#}");
                McpAuthStatus::Unsupported
            }
        }
    }

    /// 界面看到的一个服务器。
    async fn entry(&self, key: &str) -> Option<McpServerEntry> {
        let (mut entry, server, auth_required) = self.with_runtime(key, |runtime| {
            let live = runtime
                .connection()
                .map(|connection| connection.live().clone());
            let state = live.as_ref().map(|live| live.state());
            let phase = state.as_ref().map_or(Phase::Starting, |state| state.phase);
            let server = runtime.server.clone();
            let shown = server_state(server.as_deref(), runtime.dormant, phase);
            let disabled = shown == McpServerState::Disabled;
            let error = runtime.invalid.clone().or_else(|| {
                (shown == McpServerState::Failed)
                    .then(|| state.as_ref().and_then(|state| state.error.clone()))
                    .flatten()
            });
            // 只列模型能用的工具：只给 App 调的工具用户既看不到调用也不用审批
            let tools = match (&server, &live) {
                (Some(server), Some(live)) if !disabled => live
                    .tools()
                    .iter()
                    .filter(|tool| tool.model)
                    .map(|tool| McpToolInfo {
                        name: tool.name.clone(),
                        public_name: tool.public_name.clone(),
                        title: tool.title.clone(),
                        description: tool.description.clone(),
                        approval_mode: tool_approval_mode(server, &tool.name),
                    })
                    .collect(),
                _ => Vec::new(),
            };
            let entry = McpServerEntry {
                name: runtime.name.clone(),
                pack: runtime.pack.clone(),
                provider: runtime.provider.clone(),
                shadowed: runtime.shadowed,
                config: config_view(&runtime.config.clone().unwrap_or_default()),
                state: shown,
                error,
                // 认证状态要读凭据（异步），出了锁再填
                auth_status: McpAuthStatus::Unsupported,
                server_info: state
                    .as_ref()
                    .filter(|_| !disabled)
                    .and_then(|state| state.server_info.clone()),
                tools,
            };
            let auth_required = state.is_some_and(|state| state.auth_required);
            (entry, server, auth_required)
        })?;
        entry.auth_status = self
            .auth_status(&entry.name, server.as_deref(), auth_required)
            .await;
        Some(entry)
    }

    // ── 宿主协议方法（界面）──────────────────────────────────────────────────────

    /// 全部服务器（含插件登记的与能力包自带的），按名字排序，同名的用户的在前，其次插件登记的，能力包的按 id。
    pub async fn entries(&self) -> Result<Vec<McpServerEntry>, RemoteError> {
        self.wait_loaded().await;
        if let Some(reason) = self.file_error() {
            return Err(config_unreadable(&reason));
        }
        let mut keys: Vec<(String, u8, String, String)> = {
            let inner = self.inner.lock().unwrap();
            inner
                .servers
                .iter()
                .map(|runtime| {
                    let rank = match (&runtime.provider, &runtime.pack) {
                        (Some(_), _) => 1,
                        (None, Some(_)) => 2,
                        (None, None) => 0,
                    };
                    let owner = runtime
                        .provider
                        .clone()
                        .or_else(|| runtime.pack.clone())
                        .unwrap_or_default();
                    (runtime.name.clone(), rank, owner, runtime.key.clone())
                })
                .collect()
        };
        keys.sort();
        let mut entries = Vec::with_capacity(keys.len());
        for (_, _, _, key) in keys {
            if let Some(entry) = self.entry(&key).await {
                entries.push(entry);
            }
        }
        Ok(entries)
    }

    /// [`FtaiMcp::entries`] 的 JSON（即 `ftaiMcp.list` 的应答），给按 JSON 读列表的 Rust 插件（能力包、数据导入）。
    pub async fn list(&self) -> Result<Vec<Value>, RemoteError> {
        self.entries()
            .await?
            .into_iter()
            .map(|entry| serde_json::to_value(entry).map_err(RemoteError::internal))
            .collect()
    }

    /// 一种资源列表的全部页（至多 [`MAX_RESOURCE_PAGES`] 页）。
    async fn resource_pages(&self, name: &str, templates: bool) -> Result<Vec<Value>, String> {
        let field = if templates {
            "resourceTemplates"
        } else {
            "resources"
        };
        let mut items = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_RESOURCE_PAGES {
            let request = if templates {
                ResourceRequest::Templates(cursor.take())
            } else {
                ResourceRequest::List(cursor.take())
            };
            let response = self.resource_request(name, request).await?;
            items.extend(response[field].as_array().cloned().unwrap_or_default());
            cursor = response["nextCursor"].as_str().map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        Ok(items)
    }

    /// 服务器的资源与资源模板（详情页打开时取）；服务器没连上时为空。不支持资源的服务器会对这两个请求报错：当作没有资源。
    async fn resources(&self, name: &str) -> Result<McpResourceList, RemoteError> {
        self.wait_loaded().await;
        let key = self.effective(name).ok_or_else(|| not_found(name))?;
        let mut result = McpResourceList::default();
        let started = self
            .with_runtime(&key, |runtime| runtime.started.is_some())
            .unwrap_or(false);
        if !started {
            return Ok(result);
        }
        // 只取界面用的字符串字段；缺了地址或名字的项不列
        fn text(item: &Value, key: &str) -> Option<String> {
            item.get(key).and_then(Value::as_str).map(str::to_owned)
        }
        let resources = match self.resource_pages(name, false).await {
            Ok(items) => items,
            Err(error) => {
                tracing::info!("ftai-mcp: listing resources of \"{name}\" failed: {error}");
                return Ok(result);
            }
        };
        result.resources = resources
            .iter()
            .filter_map(|item| {
                Some(McpResource {
                    uri: text(item, "uri")?,
                    name: text(item, "name")?,
                    title: text(item, "title"),
                    description: text(item, "description"),
                    mime_type: text(item, "mimeType"),
                })
            })
            .collect();
        match self.resource_pages(name, true).await {
            Ok(templates) => {
                result.resource_templates = templates
                    .iter()
                    .filter_map(|item| {
                        Some(McpResourceTemplate {
                            uri_template: text(item, "uriTemplate")?,
                            name: text(item, "name")?,
                            title: text(item, "title"),
                            description: text(item, "description"),
                            mime_type: text(item, "mimeType"),
                        })
                    })
                    .collect();
            }
            Err(error) => {
                tracing::info!("ftai-mcp: listing resources of \"{name}\" failed: {error}");
            }
        }
        Ok(result)
    }

    /// 登记一个内置的 MCP App 界面资源（核心插件用）：当场按 [`app::validate_app_resource`] 校验，挂在 `scope` 上，
    /// 作用域撤销时按登记序号摘掉。`readAppResource` 命中时直接从内存返回，不等外部服务器加载，也不出现在服务器列表里。
    pub fn register_builtin_app_resource(
        self: &Arc<Self>,
        scope: &Context,
        server: &str,
        uri: &str,
        raw_result: &Value,
    ) -> Result<(), McpAppValidationError> {
        let validated = app::validate_app_resource(uri, raw_result, MCP_APP_MAX_RESOURCE_BYTES)?;
        let key = (server.to_owned(), uri.to_owned());
        let id = {
            let mut inner = self.inner.lock().unwrap();
            inner.next_builtin_resource += 1;
            let id = inner.next_builtin_resource;
            inner
                .builtin_app_resources
                .insert(key.clone(), (id, validated));
            id
        };
        let mcp = Arc::downgrade(self);
        scope.effect(move || {
            if let Some(mcp) = mcp.upgrade() {
                let mut inner = mcp.inner.lock().unwrap();
                if inner
                    .builtin_app_resources
                    .get(&key)
                    .is_some_and(|(current, _)| *current == id)
                {
                    inner.builtin_app_resources.remove(&key);
                }
            }
        });
        Ok(())
    }

    /// 读工具声明的 MCP App 界面，按旧版的规则校验后交给界面（10 秒超时）。内置登记的资源直接从内存返回。
    pub async fn read_app_resource(
        &self,
        server: &str,
        uri: &str,
    ) -> Result<McpAppResource, RemoteError> {
        if let Some((_, resource)) = self
            .inner
            .lock()
            .unwrap()
            .builtin_app_resources
            .get(&(server.to_owned(), uri.to_owned()))
            .cloned()
        {
            return Ok(resource);
        }
        self.wait_loaded().await;
        let connection = self.require_ready(server)?;
        let invalid = |error: McpAppValidationError| {
            tracing::warn!("ftai-mcp: MCP App resource {uri} of \"{server}\" rejected: {error}");
            remote_error(
                "ftai-mcp/app-resource-invalid",
                error.0.clone(),
                json!({ "reason": error.0 }),
            )
        };
        app::validate_ui_resource_uri(uri).map_err(invalid)?;
        let peer = connection
            .live()
            .peer()
            .ok_or_else(|| unavailable(server))?;
        let read = tokio::time::timeout(
            MCP_APP_RESOURCE_TIMEOUT,
            peer.read_resource(ReadResourceRequestParams::new(uri.to_owned())),
        )
        .await
        .map_err(|_| RemoteError::internal(REQUEST_TIMED_OUT))?
        .map_err(|error| RemoteError::internal(service_error_message(&error)))?;
        let value = serde_json::to_value(read).map_err(RemoteError::internal)?;
        app::validate_app_resource(uri, &value, MCP_APP_MAX_RESOURCE_BYTES).map_err(invalid)
    }

    /// 替 App 调同一服务器上的工具（同旧版）：只放行开放给 App 的，被配置排除的不行；不审批、不进对话，只在日志里留痕，
    /// 不记参数与结果。
    async fn call_app_tool(
        &self,
        server: &str,
        tool: &str,
        args: Map<String, Value>,
    ) -> Result<McpAppToolResult, RemoteError> {
        self.wait_loaded().await;
        let connection = self.require_ready(server)?;
        let caller = connection
            .live()
            .tools()
            .into_iter()
            .find(|candidate| candidate.name == tool)
            .and_then(|candidate| candidate.app);
        let Some(caller) = caller else {
            tracing::warn!("ftai-mcp: MCP App call to \"{tool}\" on \"{server}\" denied");
            return Err(remote_error(
                "ftai-mcp/app-tool-denied",
                format!("MCP tool \"{tool}\" on \"{server}\" is not callable by MCP Apps"),
                json!({ "server": server, "tool": tool }),
            ));
        };
        match caller.call(tool, args).await {
            Ok(result) => {
                let failed = if result.is_error == Some(true) {
                    " (tool error)"
                } else {
                    ""
                };
                tracing::info!("ftai-mcp: MCP App called \"{tool}\" on \"{server}\"{failed}");
                Ok(result)
            }
            Err(error) => {
                tracing::warn!(
                    "ftai-mcp: MCP App call to \"{tool}\" on \"{server}\" failed: {error:#}"
                );
                Err(RemoteError::internal(format!("{error:#}")))
            }
        }
    }

    /// 添加服务器。与能力包自带的服务器同名时可以添加，用户的优先（同旧版）。
    pub async fn add(self: &Arc<Self>, name: &str, config: &Value) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        assert_server_name(name).map_err(|McpConfigError(reason)| invalid_config(&reason))?;
        if self.with_runtime(name, |_| ()).is_some() {
            return Err(remote_error(
                "ftai-mcp/server-exists",
                format!("MCP server \"{name}\" already exists"),
                json!({ "name": name }),
            ));
        }
        let config = with_kept_values(config, None)
            .and_then(|input| parse_server_config(&input))
            .map_err(|McpConfigError(reason)| invalid_config(&reason))?;
        self.write(name, Some(config)).await
    }

    /// 导入旧版本存下的 OAuth 令牌（数据导入调用，宿主内部用，不经宿主协议；同 0.12 的 `importLegacyOAuth`）。只导给这个名字下
    /// 生效的、地址相同的 HTTP 服务器，认法同 OAuth 记录（名字加地址）；已经登录过的不覆盖。写入后重连失败了的服务器：服务器加上时
    /// 还没有令牌，多半已以「需要登录」失败。
    pub async fn import_legacy_oauth(
        self: &Arc<Self>,
        name: &str,
        grant: &LegacyOAuthGrant,
    ) -> Result<LegacyOAuthImport, RemoteError> {
        self.wait_loaded().await;
        let _queue = self.queue.lock().await;
        let url = self.effective(name).and_then(|key| {
            self.with_runtime(&key, |runtime| {
                match runtime.server.as_deref().map(|server| &server.transport) {
                    Some(Transport::Http(http)) => Some(http.url.clone()),
                    _ => None,
                }
            })
            .flatten()
        });
        if url.as_deref() != Some(grant.url.as_str()) {
            return Ok(LegacyOAuthImport::NoServer);
        }
        let stored = self
            .oauth
            .read(name, &grant.url)
            .await
            .map_err(RemoteError::internal)?;
        if let Some(tokens) = stored
            .as_ref()
            .and_then(|grant| grant.get("tokens"))
            .filter(|tokens| !tokens.is_null())
        {
            // 同一个访问令牌：上次写完还没记台账就退出了
            return Ok(
                if tokens["access_token"].as_str() == Some(grant.access_token.as_str()) {
                    LegacyOAuthImport::Imported
                } else {
                    LegacyOAuthImport::Exists
                },
            );
        }
        let (port, callback_url) = {
            let inner = self.inner.lock().unwrap();
            let file = inner.file.as_ref();
            (
                file.and_then(|file| file.oauth_callback_port),
                file.and_then(|file| file.oauth_callback_url.clone()),
            )
        };
        let payload =
            legacy_grant(grant, port, callback_url.as_deref()).map_err(RemoteError::internal)?;
        self.oauth
            .write(name, &grant.url, payload)
            .await
            .map_err(RemoteError::internal)?;
        self.reconcile(true).await;
        self.emit_changed();
        Ok(LegacyOAuthImport::Imported)
    }

    /// 改服务器的配置（整体替换）。环境变量与请求头里值为 null 的名字保留已存的值。
    pub async fn update(self: &Arc<Self>, name: &str, config: &Value) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        let stored = self
            .with_runtime(name, |runtime| runtime.config.clone())
            .ok_or_else(|| not_found(name))?;
        let config = with_kept_values(config, stored.as_ref())
            .and_then(|input| parse_server_config(&input))
            .map_err(|McpConfigError(reason)| invalid_config(&reason))?;
        self.write(name, Some(config)).await
    }

    /// 删除服务器，连同它存下的 OAuth 令牌。
    async fn delete(self: &Arc<Self>, name: &str) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        let server = self
            .with_runtime(name, |runtime| runtime.server.clone())
            .ok_or_else(|| not_found(name))?;
        self.cancel_login(name);
        self.write(name, None).await?;
        if let Some(Transport::Http(http)) = server.as_deref().map(|server| &server.transport)
            && let Err(error) = self.oauth.delete(name, &http.url).await
        {
            tracing::warn!("ftai-mcp: cannot delete the OAuth state of \"{name}\": {error:#}");
        }
        Ok(())
    }

    /// 启用或停用服务器（写进配置的 `enabled`；能力包自带的写进 `packServers` 的覆盖项）。
    async fn set_enabled(
        self: &Arc<Self>,
        name: &str,
        enabled: bool,
        pack: Option<&str>,
    ) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        if let Some(pack) = pack {
            self.with_runtime(&pack_key(pack, name), |_| ())
                .ok_or_else(|| not_found(name))?;
            return self
                .write_override(OverrideSection::PackServers, pack, name, |current| {
                    current.insert("enabled".into(), enabled.into());
                })
                .await;
        }
        let (config, invalid) = self
            .with_runtime(name, |runtime| {
                (runtime.config.clone(), runtime.invalid.clone())
            })
            .ok_or_else(|| not_found(name))?;
        let Some(mut config) = config else {
            return Err(invalid_config(
                invalid.as_deref().unwrap_or("invalid config"),
            ));
        };
        config.insert("enabled".into(), enabled.into());
        self.write(name, Some(config)).await
    }

    /// 重新读配置文件（用户可能手改过），配置没变但失败了的服务器也重连一次。
    async fn reload(self: &Arc<Self>) {
        let _queue = self.queue.lock().await;
        self.reconcile(true).await;
    }

    /// 开始 OAuth 登录：返回授权地址，界面在浏览器里打开；结果经 `watch` 的 `oauth` 事件送达，成功后重建连接（同 0.12）。同一个
    /// 服务器进行中的上一次登录随即取消。
    async fn login(self: &Arc<Self>, name: &str) -> Result<McpLoginStart, RemoteError> {
        self.wait_loaded().await;
        let key = self.effective(name).ok_or_else(|| not_found(name))?;
        let (http, provided) = self
            .with_runtime(&key, |runtime| {
                let http = match runtime.server.as_deref().map(|server| &server.transport) {
                    Some(Transport::Http(http)) => Some(http.clone()),
                    _ => None,
                };
                (http, runtime.provider.is_some())
            })
            .ok_or_else(|| not_found(name))?;
        let unsupported = |reason: String| {
            remote_error(
                "ftai-mcp/oauth-unsupported",
                reason,
                json!({ "name": name }),
            )
        };
        let Some(http) = http else {
            return Err(unsupported(format!(
                "MCP server \"{name}\" does not use HTTP"
            )));
        };
        // 插件登记的服务器由登记方带身份（请求头），不走 OAuth
        if provided {
            return Err(unsupported(format!(
                "MCP server \"{name}\" is provided by a plugin"
            )));
        }
        self.cancel_login(name);
        let settings = {
            let inner = self.inner.lock().unwrap();
            let file = inner.file.as_ref();
            CallbackSettings {
                port: file.and_then(|file| file.oauth_callback_port),
                url: file.and_then(|file| file.oauth_callback_url.clone()),
                timeout: LOGIN_TIMEOUT,
            }
        };
        let server = OAuthServer::of(name, &http);
        let started = start_login(
            self.oauth.clone(),
            server,
            settings,
            self.oauth_http(http.oauth_resource.clone()),
        )
        .await;
        let login = started.map_err(|reason| {
            remote_error(
                "ftai-mcp/oauth-failed",
                reason.clone(),
                json!({ "name": name, "reason": reason }),
            )
        })?;
        // 两次点登录交错时（第一次还在发现授权服务器），先开始的那次也取消
        let previous = self
            .inner
            .lock()
            .unwrap()
            .logins
            .insert(name.to_owned(), login.clone());
        if let Some(previous) = previous {
            previous.cancel();
        }
        let mcp = Arc::downgrade(self);
        let (name, waiting) = (name.to_owned(), login.clone());
        tokio::spawn(async move {
            let result = waiting.completion().await;
            let Some(mcp) = mcp.upgrade() else {
                return;
            };
            match result {
                Ok(()) => {
                    // 拿到令牌后重建连接（配置没变，按「上次失败」重连）
                    mcp.restart(&name).await;
                    mcp.emit(McpEvent::OAuth {
                        name: name.clone(),
                        success: true,
                        error: None,
                    });
                }
                Err(error) => {
                    mcp.emit(McpEvent::OAuth {
                        name: name.clone(),
                        success: false,
                        error: Some(error),
                    });
                }
            }
            {
                let mut inner = mcp.inner.lock().unwrap();
                if inner
                    .logins
                    .get(&name)
                    .is_some_and(|current| Arc::ptr_eq(current, &waiting))
                {
                    inner.logins.remove(&name);
                }
            }
            mcp.emit_changed();
        });
        Ok(McpLoginStart {
            authorization_url: login.authorization_url.clone(),
        })
    }

    /// 取消这个服务器进行中的登录。
    fn cancel_login(&self, name: &str) {
        if let Some(login) = self.inner.lock().unwrap().logins.remove(name) {
            login.cancel();
        }
    }

    /// 重建一个服务器的连接（登录换到令牌之后）：停掉旧的，启用着就重新起。
    async fn restart(self: &Arc<Self>, name: &str) {
        let _queue = self.queue.lock().await;
        let Some(key) = self.effective(name) else {
            return;
        };
        let previous = {
            let mut inner = self.inner.lock().unwrap();
            inner
                .servers
                .iter_mut()
                .find(|runtime| runtime.key == key)
                .and_then(|runtime| runtime.started.take())
        };
        if let Some((scope, connection)) = previous {
            connection.dispose().await;
            scope.dispose();
        }
        let mut inner = self.inner.lock().unwrap();
        if let Some(runtime) = inner.servers.iter_mut().find(|runtime| runtime.key == key)
            && self.starts()
            && !runtime.dormant
            && runtime.server.as_ref().is_some_and(|server| server.enabled)
        {
            runtime.started = Some(self.start(runtime));
        }
        drop(inner);
        self.refresh_resources();
        self.emit_changed();
    }

    /// 审批卡片上的「本次对话内允许」与「始终允许」；卡片随后照常应答「允许这一次」。「始终允许」写进该工具的
    /// `approval_mode = "approve"`（同旧版写回的位置）。
    async fn remember_approval(
        self: &Arc<Self>,
        session_id: &str,
        tool_name: &str,
        scope: McpApprovalScope,
    ) -> Result<(), RemoteError> {
        let _queue = self.queue.lock().await;
        let Some((key, server, tool)) = self.find_tool(tool_name) else {
            return Err(remote_error(
                "ftai-mcp/tool-not-found",
                format!("MCP tool \"{tool_name}\" is not available"),
                json!({ "toolName": tool_name }),
            ));
        };
        if scope == McpApprovalScope::Session {
            self.inner
                .lock()
                .unwrap()
                .session_approvals
                .entry(session_id.to_owned())
                .or_default()
                .insert(format!("{}\0{}", server.name, tool.name));
            return Ok(());
        }
        let approve = |tools: &mut Map<String, Value>| {
            let mut settings = tools
                .get(&tool.name)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            settings.insert("approval_mode".into(), "approve".into());
            tools.insert(tool.name.clone(), Value::Object(settings));
        };
        let (pack, provider, config) = self
            .with_runtime(&key, |runtime| {
                (
                    runtime.pack.clone(),
                    runtime.provider.clone(),
                    runtime.config.clone(),
                )
            })
            .ok_or_else(|| not_found(&server.name))?;
        let section = match (pack, provider) {
            (Some(pack), _) => Some((OverrideSection::PackServers, pack)),
            (None, Some(provider)) => Some((OverrideSection::ProvidedServers, provider)),
            (None, None) => None,
        };
        if let Some((section, owner)) = section {
            return self
                .write_override(section, &owner, &server.name, |current| {
                    let mut tools = current
                        .get("tools")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    approve(&mut tools);
                    current.insert("tools".into(), Value::Object(tools));
                })
                .await;
        }
        let Some(mut config) = config else {
            return Err(not_found(&server.name));
        };
        let mut tools = config
            .get("tools")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        approve(&mut tools);
        config.insert("tools".into(), Value::Object(tools));
        self.write(&server.name, Some(config)).await
    }

    // ── 宿主内部（Rust 插件）──────────────────────────────────────────────────

    /// 登记能力包自带的服务器（由 packs 插件在启动、能力包装卸与开关后调用），整体替换上一次的，对齐完成后返回。
    /// 升级前能力包插件先不带它登记一次，服务器停下（Windows 上运行中的进程锁着文件）后再换目录。
    pub async fn set_packs(self: &Arc<Self>, mut packs: Vec<PackServers>) {
        let _queue = self.queue.lock().await;
        packs.sort_by(|left, right| left.pack.cmp(&right.pack));
        self.inner.lock().unwrap().packs = packs;
        self.reconcile(false).await;
    }

    /// 卸载能力包：停掉它的服务器，删掉用户对它们的开关与审批，连同存下的 OAuth 令牌（同删除用户的服务器）。能力包插件在删目录
    /// 之前调用。
    pub async fn remove_pack(self: &Arc<Self>, pack: &str) {
        let _queue = self.queue.lock().await;
        let oauth: Vec<(String, String)> = {
            let mut inner = self.inner.lock().unwrap();
            let oauth = inner
                .servers
                .iter()
                .filter(|runtime| runtime.pack.as_deref() == Some(pack))
                .filter_map(|runtime| {
                    match runtime.server.as_deref().map(|server| &server.transport) {
                        Some(Transport::Http(http)) => {
                            Some((runtime.name.clone(), http.url.clone()))
                        }
                        _ => None,
                    }
                })
                .collect();
            inner.packs.retain(|item| item.pack != pack);
            oauth
        };
        self.reconcile(false).await;
        // 文件读不了时留着这几条也无害（能力包已经没了）
        if self.file_error().is_none() {
            let path = self.path.clone();
            let id = pack.to_owned();
            let deleted =
                tokio::task::spawn_blocking(move || delete_pack_overrides(&path, &id)).await;
            if let Ok(Err(error)) = deleted {
                tracing::warn!(
                    "ftai-mcp: cannot delete the settings of pack \"{pack}\": {error:#}"
                );
            }
        }
        for (name, url) in oauth {
            // 令牌按「名字 + 地址」存：同名同地址的用户服务器还在用这一份，留着
            let shared = self
                .with_runtime(&name, |runtime| {
                    matches!(runtime.server.as_deref().map(|server| &server.transport),
                        Some(Transport::Http(http)) if http.url == url)
                })
                .unwrap_or(false);
            if shared {
                continue;
            }
            self.cancel_login(&name);
            if let Err(error) = self.oauth.delete(&name, &url).await {
                tracing::warn!("ftai-mcp: cannot delete the OAuth state of \"{name}\": {error:#}");
            }
        }
    }

    /// 插件登记自己提供的服务器（扩展点表的 `ftaiMcp.provideServer`），如经 FtAi 后端转发、要带登录身份的 MCP：
    /// - 配置只在内存里，不写 `mcp.json`，请求头里可以放令牌；列表照旧只给请求头的名字。
    /// - 登记挂在 `scope` 上（登记方的作用域），撤销时停掉服务器；服务器的作用域照旧挂在本插件下。
    /// - 开放给模型的工具由配置的 `enabled_tools` / `disabled_tools` 决定；用户只能改审批（存 `providedServers`）。
    /// - 要换配置（换身份、换工具名单）就撤销旧的再登记新的，对齐时只重建这一个服务器。
    ///
    /// 名字或配置无效，或这个插件已登记过同名的服务器时报 `ftai-mcp/invalid-config`。
    pub fn provide_server(
        self: &Arc<Self>,
        scope: &Context,
        provider: &str,
        name: &str,
        config: &Value,
    ) -> anyhow::Result<()> {
        let invalid = |McpConfigError(reason)| ApiError::new("ftai-mcp/invalid-config", reason);
        assert_server_name(name).map_err(invalid)?;
        let config = parse_server_config(config).map_err(invalid)?;
        let key = provided_key(provider, name);
        let (registered, id) = {
            let mut inner = self.inner.lock().unwrap();
            if inner.provided.iter().any(|item| item.key == key) {
                return Err(ApiError::new(
                    "ftai-mcp/invalid-config",
                    format!("MCP server \"{name}\" is already provided by {provider}"),
                )
                .into());
            }
            let (registered, receiver) = watch::channel(false);
            inner.next_provided += 1;
            let id = inner.next_provided;
            inner.provided.push(Provided {
                id,
                key,
                provider: provider.to_owned(),
                name: name.to_owned(),
                config,
                registered: receiver,
            });
            (registered, id)
        };
        let mcp = self.clone();
        self.home.spawn(async move {
            let _queue = mcp.queue.lock().await;
            mcp.reconcile(false).await;
            registered.send_replace(true);
        });
        let weak = Arc::downgrade(self);
        scope.effect(move || {
            let Some(mcp) = weak.upgrade() else {
                return;
            };
            mcp.inner
                .lock()
                .unwrap()
                .provided
                .retain(|item| item.id != id);
            let home = mcp.home.clone();
            home.spawn(async move {
                let _queue = mcp.queue.lock().await;
                mcp.reconcile(false).await;
            });
        });
        Ok(())
    }

    /// 直接调插件登记的服务器的工具（扩展点表的 `ftaiMcp.callProvidedTool`）：不经工具运行时（不审批、不进对话），不受开放给模型的
    /// 工具名单限制；服务器还在首次连接时先等它结束。返回服务器的结果（MCP 的 CallToolResult），`isError` 原样交回。没有这项登记、
    /// 被同名的盖住或没连上时报 `ftai-mcp/server-unavailable`。只记工具名，不记参数与结果。
    pub async fn call_provided_tool(
        &self,
        provider: &str,
        name: &str,
        tool: &str,
        args: Value,
    ) -> anyhow::Result<Value> {
        let key = provided_key(provider, name);
        let unavailable = || {
            ApiError::new(
                "ftai-mcp/server-unavailable",
                format!("MCP server \"{name}\" is not connected"),
            )
        };
        let registration = {
            let inner = self.inner.lock().unwrap();
            inner
                .provided
                .iter()
                .find(|item| item.key == key)
                .map(|item| (item.id, item.registered.clone()))
        };
        let Some((id, mut registered)) = registration else {
            return Err(unavailable().into());
        };
        let _ = registered.wait_for(|done| *done).await;
        let connection = self
            .with_runtime(&key, |runtime| runtime.connection().cloned())
            .flatten();
        // 首次连接还没结束时等它结束，登记方刚登记完就调用也能拿到结果
        if let Some(connection) = &connection {
            connection.first_attempt().await;
        }
        let current = self
            .inner
            .lock()
            .unwrap()
            .provided
            .iter()
            .any(|item| item.id == id);
        let caller = connection
            .filter(|connection| current && connection.live().state().phase == Phase::Ready)
            .and_then(|connection| connection.caller());
        let Some(caller) = caller else {
            return Err(unavailable().into());
        };
        let args = match args {
            Value::Object(args) => args,
            _ => Map::new(),
        };
        let result = caller.call(tool, args).await.inspect_err(|error| {
            tracing::warn!(
                "ftai-mcp: call to \"{tool}\" on \"{name}\" provided by {provider} failed: {error:#}"
            );
        })?;
        Ok(serde_json::to_value(result)?)
    }
}

/// 文件里的服务器，加上插件登记的与能力包里的。同名时用户的优先，其次插件登记的（按插件 id 排序），能力包之间按 id 排序取第一个
/// （同旧版）；关着的能力包不占名字，它的服务器只列出。
fn desired(file: &McpFile, packs: &[PackServers], provided: &[Provided]) -> Vec<Desired> {
    let mut result: Vec<Desired> = file
        .servers
        .iter()
        .map(|entry| Desired {
            key: entry.name().to_owned(),
            name: entry.name().to_owned(),
            pack: None,
            provider: None,
            resolved: match entry {
                FileServer::Valid { config, .. } => Ok(config.clone()),
                FileServer::Invalid { error, .. } => Err(error.clone()),
            },
            dormant: false,
            shadowed: false,
        })
        .collect();
    let mut claimed: HashSet<String> = file
        .servers
        .iter()
        .map(|entry| entry.name().to_owned())
        .collect();
    let mut sorted: Vec<&Provided> = provided.iter().collect();
    sorted.sort_by(|left, right| (&left.provider, &left.name).cmp(&(&right.provider, &right.name)));
    for item in sorted {
        // 用户只能改审批：覆盖项里的开关与工具名单不用（工具名单归登记方，它按自己的状态切换）
        let override_ =
            file.override_of(OverrideSection::ProvidedServers, &item.provider, &item.name);
        let resolved = parse_pack_override(override_)
            .map(|override_| {
                let kept: Map<String, Value> = override_
                    .into_iter()
                    .filter(|(key, _)| key == "default_tools_approval_mode" || key == "tools")
                    .collect();
                apply_pack_override(&item.config, &kept)
            })
            .map_err(|McpConfigError(reason)| reason);
        let shadowed = !claimed.insert(item.name.clone());
        result.push(Desired {
            key: item.key.clone(),
            name: item.name.clone(),
            pack: None,
            provider: Some(item.provider.clone()),
            resolved,
            dormant: shadowed,
            shadowed,
        });
    }
    for pack in packs {
        let mut names: Vec<&String> = pack.servers.keys().collect();
        names.sort();
        for name in names {
            let override_ = file.override_of(OverrideSection::PackServers, &pack.pack, name);
            let resolved = assert_server_name(name)
                .and_then(|()| parse_pack_override(override_))
                .and_then(|override_| {
                    pack_server_config(&pack.servers[name], &pack.root)
                        .map(|config| apply_pack_override(&config, &override_))
                })
                .map_err(|McpConfigError(reason)| reason);
            let shadowed = pack.enabled && claimed.contains(name);
            if pack.enabled {
                claimed.insert(name.clone());
            }
            result.push(Desired {
                key: pack_key(&pack.pack, name),
                name: name.clone(),
                pack: Some(pack.pack.clone()),
                provider: None,
                resolved,
                dormant: !pack.enabled || shadowed,
                shadowed,
            });
        }
    }
    result
}

// ── 资源工具（0.12 的 `mcp-resources`）───────────────────────────────────────────

/// 资源工具的参数 schema：指明 server 取自系统提示词列出的运行中 MCP 资源服务器，cursor 对应分页返回的 nextCursor。
const LIST_PARAMETERS: &str = r#"{"type":"object","properties":{"server":{"type":"string","description":"Running MCP server name from MCP resource servers."},"cursor":{"type":"string","description":"Pagination cursor from a previous call's nextCursor to fetch the next page."}},"required":["server"]}"#;
const READ_PARAMETERS: &str = r#"{"type":"object","properties":{"server":{"type":"string","description":"Running MCP server name from MCP resource servers."},"uri":{"type":"string","description":"Resource URI to read."}},"required":["server","uri"]}"#;

#[derive(Clone, Copy)]
enum ResourceTool {
    List,
    Templates,
    Read,
}

struct ResourceExecutor {
    mcp: Weak<FtaiMcp>,
    kind: ResourceTool,
}

impl ToolExecutor for ResourceExecutor {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let mcp = self.mcp.clone();
        let kind = self.kind;
        async move {
            // 同 0.12 抛出的普通错误：模型看到 `Error: <说明>`，tool/result 不带错误名与错误码
            let failed = ToolResult::error;
            let Some(mcp) = mcp.upgrade() else {
                return failed("MCP resource tools are unavailable");
            };
            let schema_str = match kind {
                ResourceTool::Read => READ_PARAMETERS,
                ResourceTool::List | ResourceTool::Templates => LIST_PARAMETERS,
            };
            let schema: Value = serde_json::from_str(schema_str).expect("static schema");
            let args = ftai_agent::args::parse(&exec.arguments);
            let violations = ftai_agent::args::violations(&schema, &args);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let server = args["server"].as_str().unwrap_or_default().to_owned();
            let text = |key: &str| args[key].as_str().map(str::to_owned);
            let request = match kind {
                ResourceTool::List => ResourceRequest::List(text("cursor")),
                ResourceTool::Templates => ResourceRequest::Templates(text("cursor")),
                ResourceTool::Read => ResourceRequest::Read(text("uri").unwrap_or_default()),
            };
            match mcp.resource_request(&server, request).await {
                Ok(value) => ToolResult::ok(render_resource_result(&server, &value)),
                Err(error) => failed(&error),
            }
        }
        .boxed()
    }
}

fn resource_tools(mcp: Weak<FtaiMcp>) -> Vec<Tool> {
    let tool = |name: &str, description: &str, parameters: &str, kind| Tool {
        schema: ToolSchema {
            name: name.into(),
            description: description.into(),
            parameters: serde_json::from_str(parameters).expect("static schema"),
        },
        executor: Arc::new(ResourceExecutor {
            mcp: mcp.clone(),
            kind,
        }),
        needs_approval: false,
    };
    vec![
        tool(
            "list_mcp_resources",
            "List resources available from an MCP server.",
            LIST_PARAMETERS,
            ResourceTool::List,
        ),
        tool(
            "list_mcp_resource_templates",
            "List parameterized resource URI templates from an MCP server.",
            LIST_PARAMETERS,
            ResourceTool::Templates,
        ),
        tool(
            "read_mcp_resource",
            "Read an MCP resource by URI from the named server. Use a listed URI or an expanded resource template.",
            READ_PARAMETERS,
            ResourceTool::Read,
        ),
    ]
}

// ── 插件 ─────────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct NameParams {
    name: String,
}

#[derive(Deserialize)]
struct ConfigParams {
    name: String,
    config: McpServerConfigInput,
}

impl ConfigParams {
    /// 提交的配置按 JSON 交给与 `mcp.json`、能力包、插件登记的配置共用的校验（报错同 0.12）。字段不认识、值的类型不对的
    /// 在这之前就由宿主协议按 `invalid_params` 拒绝，界面按类型提交时不会遇到。
    fn config(&self) -> Result<Value, RemoteError> {
        serde_json::to_value(&self.config).map_err(RemoteError::internal)
    }
}

#[derive(Deserialize)]
struct SetEnabledParams {
    name: String,
    enabled: bool,
    #[serde(default)]
    pack: Option<String>,
}

#[derive(Deserialize)]
struct AppResourceParams {
    server: String,
    uri: String,
}

#[derive(Deserialize)]
struct AppToolParams {
    server: String,
    tool: String,
    #[serde(default)]
    args: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RememberParams {
    session_id: String,
    tool_name: String,
    scope: McpApprovalScope,
}

/// 「changed」合并后的变化推送：先推一次 changed；连续的 changed 合并成一个（界面收到后总是读最新的列表）。
fn watch_events(
    receiver: broadcast::Receiver<McpEvent>,
) -> futures::stream::BoxStream<'static, Result<McpEvent, RemoteError>> {
    futures::stream::once(async move { Ok(McpEvent::Changed) })
        .chain(futures::stream::unfold(
            receiver,
            move |mut receiver| async move {
                let event = match receiver.recv().await {
                    Ok(event) => event,
                    // 落后时丢掉的只会是 changed 之类，补一个 changed 让界面重读
                    Err(broadcast::error::RecvError::Lagged(_)) => McpEvent::Changed,
                    Err(broadcast::error::RecvError::Closed) => return None,
                };
                if event == McpEvent::Changed {
                    while let Ok(next) = receiver.try_recv() {
                        if next != McpEvent::Changed {
                            return Some((Ok(next), receiver));
                        }
                    }
                }
                Some((Ok(event), receiver))
            },
        ))
        .boxed()
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("mcp", |ctx: Context, config: Config| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agents is not provided"))?;
        let credentials = ctx
            .get(CREDENTIALS)
            .ok_or_else(|| anyhow::anyhow!("credentials is not provided"))?;
        let network = ctx
            .get(FTAI_NETWORK)
            .ok_or_else(|| anyhow::anyhow!("ftaiNetwork is not provided"))?;
        let (loaded, _) = watch::channel(false);
        let mcp = Arc::new(FtaiMcp {
            home: ctx.clone(),
            path: config.config_path,
            start_servers: config.start_servers,
            awake: AtomicBool::new(ftai_ext::presence::current(&ctx).awake()),
            registry: registry.clone(),
            engine,
            oauth: OAuthStore::new(credentials),
            client: Arc::new({
                let network = network.clone();
                move || network.client()
            }),
            no_redirect: Arc::new(move || network.no_redirect_client()),
            inner: Mutex::default(),
            queue: tokio::sync::Mutex::new(()),
            loaded,
            events: broadcast::channel(64).0,
        });
        let following = Arc::downgrade(&mcp);
        ftai_ext::presence::follow(&ctx, ftai_ext::presence::Tier::awake, move |awake| {
            let mcp = following.upgrade();
            async move {
                if let Some(mcp) = mcp {
                    mcp.set_awake(awake).await;
                }
            }
        });
        // 插件停用时放弃进行中的登录（关掉回调服务）
        let disposing = Arc::downgrade(&mcp);
        ctx.effect(move || {
            if let Some(mcp) = disposing.upgrade() {
                let logins = std::mem::take(&mut mcp.inner.lock().unwrap().logins);
                for login in logins.into_values() {
                    login.cancel();
                }
            }
        });

        // 有服务器被延迟时说怎么加载（`mcp-deferred`），资源工具能用的服务器（`mcp-resource-servers`）：与各服务器那几节同一个
        // order，按名字排在它们之前（`mcp-` 先于 `mcp:`），同 0.12 的顺序
        let deferring = Arc::downgrade(&mcp);
        registry.section_with(
            &ctx,
            None,
            "mcp-deferred",
            MCP_SERVERS_ORDER,
            Arc::new(move |input| {
                let deferred = deferring
                    .upgrade()
                    .is_some_and(|mcp| mcp.has_deferred(input));
                prompt::deferred_section(deferred)
            }),
        );
        let listed = Arc::downgrade(&mcp);
        registry.section_with(
            &ctx,
            None,
            "mcp-resource-servers",
            MCP_SERVERS_ORDER,
            Arc::new(move |_| {
                let names = listed
                    .upgrade()
                    .map(|mcp| mcp.resource_servers())
                    .unwrap_or_default();
                if names.is_empty() {
                    return String::new();
                }
                let list = names
                    .iter()
                    .map(|name| format!("`{name}`"))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(
                    "## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: {list}."
                )
            }),
        );

        // 「替我审批」下的询问由核心在这个瀑布之后交审查者，这里照常给出 ask
        let approving = Arc::downgrade(&mcp);
        ctx.on_waterfall::<ToolsPreExecute, _, _>(move |exec: ToolExecution, next| {
            let mcp = approving.clone();
            async move {
                let decision = mcp.upgrade().and_then(|mcp| mcp.approval_decision(&exec));
                match decision {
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

        let shared = mcp.clone();
        remote.call(&ctx, "ftaiMcp.list", move |(): ()| {
            let mcp = shared.clone();
            async move { mcp.entries().await }
        })?;
        let shared = mcp.clone();
        remote.call(&ctx, "ftaiMcp.resources", move |params: NameParams| {
            let mcp = shared.clone();
            async move { mcp.resources(&params.name).await }
        })?;
        let shared = mcp.clone();
        remote.call(
            &ctx,
            "ftaiMcp.readAppResource",
            move |params: AppResourceParams| {
                let mcp = shared.clone();
                async move { mcp.read_app_resource(&params.server, &params.uri).await }
            },
        )?;
        let shared = mcp.clone();
        remote.call(&ctx, "ftaiMcp.callAppTool", move |params: AppToolParams| {
            let mcp = shared.clone();
            async move {
                mcp.call_app_tool(&params.server, &params.tool, params.args)
                    .await
            }
        })?;
        let shared = mcp.clone();
        remote.call(&ctx, "ftaiMcp.add", move |params: ConfigParams| {
            let mcp = shared.clone();
            async move { mcp.add(&params.name, &params.config()?).await }
        })?;
        let shared = mcp.clone();
        remote.call(&ctx, "ftaiMcp.update", move |params: ConfigParams| {
            let mcp = shared.clone();
            async move { mcp.update(&params.name, &params.config()?).await }
        })?;
        let shared = mcp.clone();
        remote.call(&ctx, "ftaiMcp.delete", move |params: NameParams| {
            let mcp = shared.clone();
            async move { mcp.delete(&params.name).await }
        })?;
        let shared = mcp.clone();
        remote.call(
            &ctx,
            "ftaiMcp.setEnabled",
            move |params: SetEnabledParams| {
                let mcp = shared.clone();
                async move {
                    mcp.set_enabled(&params.name, params.enabled, params.pack.as_deref())
                        .await
                }
            },
        )?;
        let shared = mcp.clone();
        remote.call(&ctx, "ftaiMcp.reload", move |(): ()| {
            let mcp = shared.clone();
            async move {
                mcp.reload().await;
                Ok::<_, RemoteError>(())
            }
        })?;
        let shared = mcp.clone();
        remote.call(&ctx, "ftaiMcp.login", move |params: NameParams| {
            let mcp = shared.clone();
            async move { mcp.login(&params.name).await }
        })?;
        let shared = mcp.clone();
        remote.call(
            &ctx,
            "ftaiMcp.rememberApproval",
            move |params: RememberParams| {
                let mcp = shared.clone();
                async move {
                    mcp.remember_approval(&params.session_id, &params.tool_name, params.scope)
                        .await
                }
            },
        )?;
        let shared = mcp.clone();
        remote.stream(&ctx, "ftaiMcp.watch", move |(): ()| {
            watch_events(shared.events.subscribe())
        })?;

        ctx.provide(FTAI_MCP, mcp.clone())?;
        {
            let _queue = mcp.queue.lock().await;
            mcp.reconcile(false).await;
        }
        mcp.loaded.send_replace(true);
        Ok(())
    })
    .inject(&[
        TOOLS.name(),
        REMOTE.name(),
        ENGINE.name(),
        CREDENTIALS.name(),
        FTAI_NETWORK.name(),
    ])
}

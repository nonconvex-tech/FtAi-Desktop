//! 一个服务器的连接管理，同 0.12 的 connection.ts（派生自 `mcp-client`）：每次尝试新建传输与客户端，握手、拉取工具并注册给
//! 模型；连接断开时按有上限的指数退避重连。
//!
//! 一次中断共用一份尝试次数（连续失败 `max_attempts` 次，间隔从 `initial_delay` 翻倍到 `max_delay`）。连上后稳定超过
//! `max_delay` 才算这次中断结束，下次断开重新计数；反复刚连上就崩的服务器同样会用完次数，而不是无限重启。用完后撤掉工具、停下，
//! 只有重建连接（改配置、重新加载、重启宿主）能回来。
//!
//! 与上游的差别（同 0.12）：
//! - 传输由调用方按服务器配置创建；握手与首次拉取工具受服务器的启动超时限制（同旧版的 `startup_timeout_sec`）；
//! - stdio 只发 `initialize`（不探测新版协议，旧服务器对探测不回话时要等满超时），HTTP 先探测、旧服务器退回 `initialize`；
//! - 每次尝试、连上、断开与工具列表的变化都写进 [`Live`]，服务据此给界面显示状态；尝试失败的原因附上 stdio 子进程 stderr 的末尾；
//! - 服务器要求登录（401）时不再自动重连：等用户登录后由服务重建连接；
//! - 自动重连失败时保持「失败」：坏掉的服务器每次重连都先报「启动中」，界面的失败提示会时隐时现；
//! - 握手时声明 MCP Apps 扩展，按渐进增强设计的服务器才会给出带界面的工具。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ftai_agent::attachments::ATTACHMENTS;
use ftai_agent::registry::{Tool, ToolExecutor, ToolRegistry, ToolResult};
use ftai_agent::remote::ENGINE;
use ftai_ext::{ToolExecution, ToolSchema};
use ftai_framework::Context;
use futures::FutureExt;
use futures::future::BoxFuture;
use rmcp::model::{
    CallToolRequestParams, ClientCapabilities, ClientConfig, Implementation, ProtocolVersion,
    ToolAnnotations,
};
use rmcp::service::{
    ClientLifecycleMode, ClientServiceExt, NotificationContext, RunningService, ServiceError,
};
use rmcp::transport::streamable_http_client::AuthRequiredError;
use rmcp::transport::{StreamableHttpClientTransport, TokioChildProcess};
use rmcp::{ClientHandler, Peer, RoleClient};
use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;
use ts_rs::TS;

use crate::app::{
    MCP_APPS_EXTENSION_ID, MCP_APPS_RESOURCE_MIME_TYPE, McpAppResultMeta, McpAppToolResult,
    Visibility, parse_app_tool_meta,
};
use crate::authorized::AuthorizedHttp;
use crate::config::{ResolvedServer, tool_included};
use crate::tools::{
    call_tool_result, contains_image, extract_text, image_admission, project_images,
    public_tool_name,
};
use crate::transport::StderrTail;

/// 自动重连的策略（同 0.12 的默认值）。
#[derive(Debug, Clone, Copy)]
pub struct ReconnectPolicy {
    pub initial_delay: Duration,
    pub max_delay: Duration,
    pub max_attempts: u32,
}

impl Default for ReconnectPolicy {
    fn default() -> ReconnectPolicy {
        ReconnectPolicy {
            initial_delay: Duration::from_millis(500),
            max_delay: Duration::from_secs(30),
            max_attempts: 10,
        }
    }
}

/// 服务器说明的字节上限（同 0.12 的 DEFAULT_MAX_INSTRUCTION_BYTES）。
const MAX_INSTRUCTION_BYTES: usize = 32_768;
/// 连上之后重新拉取工具的超时（同 0.12 用 SDK 的默认值）。
const RESYNC_TIMEOUT: Duration = Duration::from_secs(60);

/// 一次新建的传输。
pub enum Created {
    Stdio(TokioChildProcess, StderrTail),
    Http(StreamableHttpClientTransport<AuthorizedHttp>),
}

/// 每次尝试新建一个传输（客户端一辈子只绑一个传输）。
pub type Factory = Arc<dyn Fn() -> BoxFuture<'static, anyhow::Result<Created>> + Send + Sync>;

/// 服务器的运行阶段。配置无效、连不上、需要登录都是失败，原因在 `error`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Starting,
    Ready,
    Failed,
}

/// 服务器在握手时报的信息（界面的服务器列表里原样给出）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct ServerInfo {
    pub name: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
}

/// 同步到的一个工具（给界面、审批规则与 MCP App）。
#[derive(Clone)]
pub struct SyncedTool {
    /// 服务器自己的工具名。
    pub name: String,
    /// 模型看到的工具名。
    pub public_name: String,
    /// 是否注册给了模型；只给 App 调的工具不注册。
    pub model: bool,
    pub title: Option<String>,
    pub description: Option<String>,
    pub annotations: Option<ToolAnnotations>,
    /// App 能调这个工具时，调它的这一代连接；不开放给 App 的工具没有。
    pub app: Option<Caller>,
}

/// 经某一代连接调工具：不经工具运行时（不审批、不进对话），超时同模型调用。连接断开后调用失败。
#[derive(Clone)]
pub struct Caller {
    peer: Peer<RoleClient>,
    timeout: Duration,
}

impl Caller {
    /// 调一个工具，返回 MCP 的 CallToolResult（`isError` 原样）。
    pub async fn call(
        &self,
        tool: &str,
        args: Map<String, Value>,
    ) -> anyhow::Result<McpAppToolResult> {
        let params = CallToolRequestParams::new(tool.to_owned()).with_arguments(args);
        let result = tokio::time::timeout(self.timeout, self.peer.call_tool(params))
            .await
            .map_err(|_| anyhow::anyhow!("{REQUEST_TIMED_OUT}"))?
            .map_err(|error| anyhow::anyhow!("{}", service_error_message(&error)))?;
        Ok(call_tool_result(&serde_json::to_value(result)?))
    }
}

/// 请求超时的说明（同 0.12 的 SDK）。
pub const REQUEST_TIMED_OUT: &str = "MCP error -32001: Request timed out";

/// 服务端返回的 JSON-RPC 错误写成 0.12 的 SDK 的样子（`MCP error <码>: <说明>`），其余照 rmcp 的说明。
pub fn service_error_message(error: &ServiceError) -> String {
    match error {
        ServiceError::McpError(data) => format!("MCP error {}: {}", data.code.0, data.message),
        other => other.to_string(),
    }
}

/// 连接的实时状态，服务读它给界面显示状态与工具列表。
#[derive(Debug, Clone)]
pub struct State {
    pub phase: Phase,
    pub error: Option<String>,
    /// 最近一次失败是因为需要登录。
    pub auth_required: bool,
    pub server_info: Option<ServerInfo>,
}

pub struct Live {
    state: Mutex<State>,
    tools: Mutex<Vec<SyncedTool>>,
    /// 最近一次连上时的服务器说明原文（去掉末尾空白）；断开后保留到重连或放弃（同 0.12）。怎么进系统提示词见 prompt.rs。
    instructions: Mutex<String>,
    /// 当前连着的这一代；断开、退避等待与放弃后为 None。
    peer: Mutex<Option<Peer<RoleClient>>>,
    /// 当前这一代握手声明是否支持 `resources` 能力。
    supports_resources: AtomicBool,
    /// 首次连接尝试结束（成功或失败）后为 true。
    first: watch::Sender<bool>,
}

impl Live {
    pub fn state(&self) -> State {
        self.state.lock().unwrap().clone()
    }

    pub fn tools(&self) -> Vec<SyncedTool> {
        self.tools.lock().unwrap().clone()
    }

    pub fn instructions(&self) -> String {
        self.instructions.lock().unwrap().clone()
    }

    /// 当前连着的这一代；没连上时为 None。
    pub fn peer(&self) -> Option<Peer<RoleClient>> {
        self.peer.lock().unwrap().clone()
    }

    /// 当前这一代是否在握手时声明了 `resources` 能力。
    pub fn supports_resources(&self) -> bool {
        self.supports_resources.load(Ordering::SeqCst)
    }
}

/// 一个服务器的连接。
pub struct Connection {
    live: Arc<Live>,
    cancel: CancellationToken,
    task: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    tool_timeout: Duration,
}

/// 起连接需要的东西。
pub struct ConnectionSpec {
    pub server: Arc<ResolvedServer>,
    /// 能力包自带的服务器：所属的能力包 id。
    pub pack: Option<String>,
    pub factory: Factory,
    pub registry: Arc<ToolRegistry>,
    pub policy: ReconnectPolicy,
    /// 状态或工具变了（服务据此推 `changed`）。
    pub changed: Arc<dyn Fn() + Send + Sync>,
}

impl Connection {
    /// 开始连接并按策略保持。`scope` 是这个服务器的作用域：工具注册在它的子作用域里，作用域撤销时连接随之停下。
    pub fn start(scope: &Context, spec: ConnectionSpec) -> Connection {
        let (first, _) = watch::channel(false);
        let live = Arc::new(Live {
            state: Mutex::new(State {
                phase: Phase::Starting,
                error: None,
                auth_required: false,
                server_info: None,
            }),
            tools: Mutex::default(),
            instructions: Mutex::default(),
            peer: Mutex::default(),
            supports_resources: AtomicBool::new(false),
            first,
        });
        let cancel = CancellationToken::new();
        let tool_timeout = Duration::from_secs_f64(spec.server.tool_timeout_ms / 1000.0);
        // 服务停下连接时会先等它关干净；这里只兜住宿主直接撤销作用域的情况
        let guard = cancel.clone();
        scope.effect(move || guard.cancel());
        let supervisor = Supervisor {
            scope: scope.clone(),
            spec,
            live: live.clone(),
            cancel: cancel.clone(),
            tools_scope: None,
            label: String::new(),
        };
        let task = tokio::spawn(supervisor.run());
        Connection {
            live,
            cancel,
            task: tokio::sync::Mutex::new(Some(task)),
            tool_timeout,
        }
    }

    pub fn live(&self) -> &Arc<Live> {
        &self.live
    }

    /// 经当前这一代直接调工具（插件登记方用）；没连上时为 None。
    pub fn caller(&self) -> Option<Caller> {
        Some(Caller {
            peer: self.live.peer()?,
            timeout: self.tool_timeout,
        })
    }

    /// 等首次连接尝试结束（成功或失败）。
    pub async fn first_attempt(&self) {
        let mut first = self.live.first.subscribe();
        let _ = first.wait_for(|done| *done).await;
    }

    /// 停止重连、关掉当前这一代（stdio 进程退出），撤掉这个服务器的全部工具。返回时同一个服务器可以放心重起。
    pub async fn dispose(&self) {
        self.cancel.cancel();
        if let Some(task) = self.task.lock().await.take() {
            let _ = task.await;
        }
    }
}

/// 失败时等 stderr 读完的上限。
const STDERR_SETTLE: Duration = Duration::from_millis(500);

/// 服务器起来就退出时只看得到连接关闭，真正的原因在它的 stderr 里：附上末尾一段。
async fn with_stderr(stderr: Option<&StderrTail>, message: String) -> String {
    let tail = match stderr {
        Some(stderr) => stderr.settled_text(STDERR_SETTLE).await,
        None => String::new(),
    };
    if tail.is_empty() {
        message
    } else {
        format!("{message}\n{tail}")
    }
}

/// 一次尝试失败。
struct Failure {
    reason: String,
    auth_required: bool,
}

impl Failure {
    fn new(reason: impl Into<String>) -> Failure {
        Failure {
            reason: reason.into(),
            auth_required: false,
        }
    }
}

/// 错误链上有没有「要求登录」（401）。
fn auth_required(mut error: Option<&(dyn std::error::Error + 'static)>) -> bool {
    while let Some(current) = error {
        if current.is::<AuthRequiredError>() {
            return true;
        }
        error = current.source();
    }
    false
}

fn service_auth_required(error: &ServiceError) -> bool {
    match error {
        ServiceError::TransportSend(error) => auth_required(Some(error)),
        _ => false,
    }
}

/// 去掉 `rmcp` 传输层包装的 Rust Debug 外壳（例如 `Transport channel closed, when UnexpectedServerResponse("HTTP 502: ...")`），
/// 让 `/mcp` 面板与能力中心直接展示可读的错误原因。
fn format_attempt_error(raw: &str) -> String {
    if let Some(start) = raw.find("UnexpectedServerResponse(") {
        let rest = &raw[start + "UnexpectedServerResponse(".len()..];
        if let Some(quoted) = rest.strip_suffix(')')
            && let Ok(inner) = serde_json::from_str::<String>(quoted)
        {
            return inner;
        }
    }
    raw.to_owned()
}

/// 一代连接结束的方式。
enum Ended {
    Lost,
    Cancelled,
}

struct Handler {
    info: ClientConfig,
    list_changed: mpsc::UnboundedSender<()>,
}

impl ClientHandler for Handler {
    fn get_info(&self) -> ClientConfig {
        self.info.clone()
    }

    async fn on_tool_list_changed(&self, _context: NotificationContext<RoleClient>) {
        let _ = self.list_changed.send(());
    }
}

/// 握手时报的客户端信息：声明 MCP Apps 扩展（同旧版）。
fn client_config() -> ClientConfig {
    let mut capabilities = ClientCapabilities::default();
    let mut ui = Map::new();
    ui.insert(
        "mimeTypes".into(),
        Value::Array(vec![Value::String(MCP_APPS_RESOURCE_MIME_TYPE.into())]),
    );
    capabilities.extensions = Some([(MCP_APPS_EXTENSION_ID.to_owned(), ui)].into());
    ClientConfig::new(capabilities, Implementation::new("ftai-desktop", "0.0.1"))
}

struct Supervisor {
    scope: Context,
    spec: ConnectionSpec,
    live: Arc<Live>,
    cancel: CancellationToken,
    /// 当前这一代注册的工具所在的作用域。
    tools_scope: Option<Context>,
    label: String,
}

impl Supervisor {
    fn changed(&self) {
        (self.spec.changed)();
    }

    fn set_state(&self, update: impl FnOnce(&mut State)) {
        update(&mut self.live.state.lock().unwrap());
        self.changed();
    }

    async fn run(mut self) {
        self.label = format!("mcp-client({})", self.spec.server.name);
        let policy = self.spec.policy;
        let mut failed_attempts = 0u32;
        // 这次连接失败过：之后的自动重连不把状态翻回「启动中」，直到连上
        let mut failed = false;
        let mut startup = true;
        let cancel = self.cancel.clone();
        loop {
            if !failed {
                self.set_state(|state| {
                    state.phase = Phase::Starting;
                    state.error = None;
                });
            }
            let attempt = tokio::select! {
                biased;
                () = cancel.cancelled() => break,
                attempt = self.attempt(startup) => attempt,
            };
            let first = std::mem::take(&mut startup);
            let mut connected_at = None;
            match attempt {
                Ok((running, list_changed)) => {
                    if first {
                        self.live.first.send_replace(true);
                    }
                    if failed_attempts > 0 {
                        tracing::info!(
                            "{}: reconnected and re-synced tools (attempt {failed_attempts}/{})",
                            self.label,
                            policy.max_attempts
                        );
                    }
                    let started = Instant::now();
                    if let Ended::Cancelled = self.serve(running, list_changed).await {
                        break;
                    }
                    connected_at = Some(started);
                    *self.live.peer.lock().unwrap() = None;
                    self.live.supports_resources.store(false, Ordering::SeqCst);
                    failed = true;
                    self.set_state(|state| {
                        state.phase = Phase::Failed;
                        state.error = Some("connection lost".into());
                        state.auth_required = false;
                    });
                }
                Err(failure) => {
                    tracing::warn!(
                        "{}: connection attempt failed: {}",
                        self.label,
                        failure.reason
                    );
                    failed = true;
                    self.set_state(|state| {
                        state.phase = Phase::Failed;
                        state.error = Some(failure.reason.clone());
                        state.auth_required = failure.auth_required;
                    });
                    if first {
                        self.live.first.send_replace(true);
                    }
                    // 要求登录时重连也只会得到同样的 401：停在这里，等用户登录后由服务重建连接
                    if failure.auth_required {
                        self.cancel.cancelled().await;
                        break;
                    }
                }
            }
            // 稳定超过退避上限的连接结束了上一次中断：重新计数
            if connected_at.is_some_and(|at| at.elapsed() >= policy.max_delay) {
                failed_attempts = 0;
            }
            failed_attempts += 1;
            if failed_attempts > policy.max_attempts {
                self.clear_tools();
                self.live.instructions.lock().unwrap().clear();
                self.changed();
                tracing::warn!(
                    "{}: giving up after {} consecutive failed reconnect attempts — tools unregistered; reload the plugin or restart the Host to reconnect",
                    self.label,
                    policy.max_attempts
                );
                self.cancel.cancelled().await;
                break;
            }
            let delay = policy
                .initial_delay
                .saturating_mul(2u32.saturating_pow(failed_attempts - 1))
                .min(policy.max_delay);
            let action = if connected_at.is_some() {
                "connection lost; reconnecting"
            } else {
                "connection failed; retrying"
            };
            tracing::warn!(
                "{}: {action} in {}ms (attempt {failed_attempts}/{})",
                self.label,
                delay.as_millis(),
                policy.max_attempts
            );
            tokio::select! {
                () = self.cancel.cancelled() => break,
                () = tokio::time::sleep(delay) => {}
            }
        }
        *self.live.peer.lock().unwrap() = None;
        self.live.supports_resources.store(false, Ordering::SeqCst);
        self.live.instructions.lock().unwrap().clear();
        self.clear_tools();
        self.live.first.send_replace(true);
    }

    fn clear_tools(&mut self) {
        if let Some(scope) = self.tools_scope.take() {
            scope.dispose();
        }
        self.live.tools.lock().unwrap().clear();
    }

    /// 一次连接尝试：新建传输与客户端、握手、取服务器说明、首次拉取工具。
    async fn attempt(
        &mut self,
        startup: bool,
    ) -> Result<
        (
            RunningService<RoleClient, Handler>,
            mpsc::UnboundedReceiver<()>,
        ),
        Failure,
    > {
        let server = self.spec.server.clone();
        let timeout = Duration::from_secs_f64(server.startup_timeout_ms / 1000.0);
        let created = (self.spec.factory)()
            .await
            .map_err(|error| Failure::new(format!("{error:#}")))?;
        let (list_changed, changes) = mpsc::unbounded_channel();
        let handler = Handler {
            info: client_config(),
            list_changed,
        };
        let (connected, stderr) = match created {
            // stdio 不探测新版协议（同 0.12 只发 initialize）
            Created::Stdio(process, tail) => (
                tokio::time::timeout(
                    timeout,
                    handler.serve_with_lifecycle(process, ClientLifecycleMode::Initialize),
                )
                .await,
                Some(tail),
            ),
            // HTTP 上在线的服务器会立即回应探测，只多一次往返；只支持新版协议的远程服务器也能连上
            Created::Http(transport) => (
                tokio::time::timeout(
                    timeout,
                    handler.serve_with_lifecycle(
                        transport,
                        ClientLifecycleMode::Auto {
                            preferred_versions: vec![ProtocolVersion::LATEST],
                            legacy_version: Some(ProtocolVersion::LATEST_WITH_INITIALIZE),
                        },
                    ),
                )
                .await,
                None,
            ),
        };
        let running = match connected {
            Err(_) => {
                return Err(Failure::new(
                    with_stderr(stderr.as_ref(), REQUEST_TIMED_OUT.into()).await,
                ));
            }
            Ok(Err(error)) => {
                let reason = format_attempt_error(&error.to_string());
                return Err(Failure {
                    auth_required: error.is_authorization_required(),
                    reason: with_stderr(stderr.as_ref(), reason).await,
                });
            }
            Ok(Ok(running)) => running,
        };
        let info = running.peer().peer_info();
        let text = info
            .as_ref()
            .and_then(|info| info.instructions.as_deref())
            .unwrap_or_default()
            .trim_end();
        let instructions = text.to_owned();
        if instructions.len() > MAX_INSTRUCTION_BYTES {
            let _ = running.cancel().await;
            return Err(Failure::new(format!(
                "{}: server instructions exceed maxInstructionBytes ({MAX_INSTRUCTION_BYTES})",
                self.label
            )));
        }
        let peer = running.peer().clone();
        // 首次拉取工具与握手共用启动超时（同旧版）；之后的重新同步用默认的超时
        let list_timeout = if startup { timeout } else { RESYNC_TIMEOUT };
        if let Err(failure) = self.sync(&peer, list_timeout).await {
            let _ = running.cancel().await;
            return Err(Failure {
                reason: with_stderr(stderr.as_ref(), failure.reason).await,
                ..failure
            });
        }
        let has_resources = info
            .as_ref()
            .is_some_and(|info| info.capabilities.resources.is_some());
        *self.live.instructions.lock().unwrap() = instructions;
        *self.live.peer.lock().unwrap() = Some(peer);
        self.live
            .supports_resources
            .store(has_resources, Ordering::SeqCst);
        let server_info = info
            .as_ref()
            .and_then(|info| info.server_info.as_ref())
            .map(|info| ServerInfo {
                name: info.name.clone(),
                version: info.version.clone(),
                title: info.title.clone(),
                description: info.description.clone(),
            });
        self.set_state(|state| {
            state.phase = Phase::Ready;
            state.error = None;
            state.auth_required = false;
            state.server_info = server_info;
        });
        Ok((running, changes))
    }

    /// 等这一代结束：断开（服务器退出、连接关闭）或停下；期间服务器通知工具列表变了就重新拉取。
    async fn serve(
        &mut self,
        running: RunningService<RoleClient, Handler>,
        mut changes: mpsc::UnboundedReceiver<()>,
    ) -> Ended {
        let token = running.cancellation_token();
        let peer = running.peer().clone();
        let cancel = self.cancel.clone();
        let mut quit = std::pin::pin!(running.waiting());
        loop {
            tokio::select! {
                _ = &mut quit => return Ended::Lost,
                () = cancel.cancelled() => {
                    token.cancel();
                    // 等传输关好（stdio 进程退出）再返回，同一个服务器不会同时有两个进程
                    let _ = quit.await;
                    return Ended::Cancelled;
                }
                Some(()) = changes.recv() => {
                    tracing::info!("{}: tool list changed, re-syncing", self.label);
                    if let Err(failure) = self.sync(&peer, RESYNC_TIMEOUT).await {
                        tracing::error!("{}: tool re-sync failed: {}", self.label, failure.reason);
                    }
                }
            }
        }
    }

    /// 拉取工具列表并换掉上一代的注册。拉取失败（网络错误、重复的工具名）时上一代原样保留；注册冲突（别处占了这个服务器的
    /// `mcp__<服务器>__` 名字）时这一代整体回滚成零个工具，模型看到的要么是完整的一代，要么一个都没有。
    async fn sync(&mut self, peer: &Peer<RoleClient>, timeout: Duration) -> Result<(), Failure> {
        let server = self.spec.server.clone();
        let has_tools = peer
            .peer_info()
            .is_some_and(|info| info.capabilities.tools.is_some());
        let listed = if has_tools {
            tokio::time::timeout(timeout, peer.list_all_tools())
                .await
                .map_err(|_| Failure::new(REQUEST_TIMED_OUT))?
                .map_err(|error| Failure {
                    auth_required: service_auth_required(&error),
                    reason: service_error_message(&error),
                })?
        } else {
            Vec::new()
        };
        let tool_timeout = Duration::from_secs_f64(server.tool_timeout_ms / 1000.0);
        let caller = Caller {
            peer: peer.clone(),
            timeout: tool_timeout,
        };
        let mut synced: Vec<SyncedTool> = Vec::new();
        let mut definitions: Vec<Tool> = Vec::new();
        for tool in listed {
            if !tool_included(&server, &tool.name) {
                continue;
            }
            let public_name = public_tool_name(&server.name, &tool.name);
            if synced.iter().any(|item| item.public_name == public_name) {
                return Err(Failure::new(format!(
                    "{}: server listed tool \"{}\" more than once — invalid tool list",
                    self.label, tool.name
                )));
            }
            let meta = tool.meta.as_ref().map(|meta| Value::Object(meta.0.clone()));
            let ui = match parse_app_tool_meta(meta.as_ref()) {
                Ok(ui) => ui,
                Err(error) => {
                    // 失败关闭：不确定服务器的意图，就既不注册给模型（免得只给 App 用的工具因格式错误暴露出来），也不让 App 调
                    tracing::warn!(
                        "{}: ignoring tool \"{}\" with invalid MCP App metadata: {error}",
                        self.label,
                        tool.name
                    );
                    continue;
                }
            };
            // 规范的默认值是模型与 App 都能调
            let visible = |target| {
                ui.as_ref()
                    .and_then(|ui| ui.visibility.as_ref())
                    .is_none_or(|visibility| visibility.contains(&target))
            };
            let model = visible(Visibility::Model);
            if model {
                let app = ui
                    .as_ref()
                    .and_then(|ui| ui.resource_uri.clone())
                    .map(|resource_uri| AppTarget {
                        server: server.name.clone(),
                        pack: self.spec.pack.clone(),
                        resource_uri,
                    });
                definitions.push(Tool {
                    schema: ToolSchema {
                        name: public_name.clone(),
                        description: tool.description.as_deref().unwrap_or_default().to_owned(),
                        parameters: Value::Object((*tool.input_schema).clone()),
                    },
                    executor: Arc::new(McpTool {
                        ctx: self.scope.clone(),
                        caller: caller.clone(),
                        raw: tool.name.to_string(),
                        app,
                    }),
                    // 要不要批准由服务在 `tools/pre-execute` 里按旧版规则判断
                    needs_approval: false,
                });
            }
            let title = tool.title.clone().or_else(|| {
                tool.annotations
                    .as_ref()
                    .and_then(|annotations| annotations.title.clone())
            });
            synced.push(SyncedTool {
                name: tool.name.to_string(),
                public_name,
                model,
                title,
                description: tool.description.as_deref().map(str::to_owned),
                annotations: tool.annotations.clone(),
                app: visible(Visibility::App).then(|| caller.clone()),
            });
        }
        // 换代：先撤掉上一代注册条目，再注册这一代；在途调用绑在服务器作用域 `self.scope` 上，
        // 避免存活连接在 `tools/list_changed` 刷新工具列表时被误当作“插件已停止”打断。
        if let Some(previous) = self.tools_scope.take() {
            previous.dispose();
        }
        let scope = self.scope.child(&format!("{}: tools", self.label));
        // 一个服务器是索引表里的一组：工具一律按需加载，模型经 tool_search 加载后才拿到定义（见 prompt.rs）
        let group = format!("mcp:{}", server.name);
        for definition in definitions {
            if let Err(error) = self.spec.registry.register_deferred_with_execution(
                &scope,
                &self.scope,
                None,
                &group,
                definition,
            ) {
                scope.dispose();
                tracing::error!(
                    "{}: tool registration failed, no tools registered: {error:#}",
                    self.label
                );
                self.live.tools.lock().unwrap().clear();
                self.changed();
                return Ok(());
            }
        }
        // 组的说明跟着这一代的工具登记、随它撤销；握手时已经拿到服务器的说明与自报信息
        self.spec.registry.tool_group(
            &scope,
            &group,
            crate::prompt::tool_group(
                &server.name,
                &self.live.instructions(),
                self.live.state().server_info.as_ref(),
            ),
        );
        self.tools_scope = Some(scope);
        *self.live.tools.lock().unwrap() = synced;
        self.changed();
        Ok(())
    }
}

/// 注册给模型的一个 MCP 工具。
struct McpTool {
    /// 服务器的作用域：结果带图片时现取附件服务与 Agent 核心。
    ctx: Context,
    caller: Caller,
    raw: String,
    /// 工具声明了界面（`ui.resourceUri`）时，成功的结果记进 `tool/result.meta` 用的归属。
    app: Option<AppTarget>,
}

/// 带界面的工具的归属（同 0.12 的 `app`）：服务器名（配置里的名字）、能力包自带时所属的能力包、界面地址。
#[derive(Clone)]
struct AppTarget {
    server: String,
    pack: Option<String>,
    resource_uri: String,
}

impl AppTarget {
    /// 成功的结果随 `tool/result` 落盘的 meta（同 0.12 的 presentationMeta）：对话里的 App 实时显示与历史还原都读这一份，
    /// 模型看不到。`result` 同 0.12 存服务器的原值（content 原样、图片带原始数据，加上 structuredContent 与 `_meta`），不是
    /// 交给模型的投影；记到这里的都是成功的结果，不带 isError。
    fn meta(&self, tool: &str, result: &McpAppToolResult) -> Value {
        let meta = McpAppResultMeta {
            server: self.server.clone(),
            pack: self.pack.clone(),
            tool: tool.to_owned(),
            resource_uri: self.resource_uri.clone(),
            result: McpAppToolResult {
                is_error: None,
                ..result.clone()
            },
        };
        serde_json::to_value(meta).expect("MCP App result meta is plain JSON")
    }
}

impl ToolExecutor for McpTool {
    fn execute(
        &self,
        exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let (ctx, caller) = (self.ctx.clone(), self.caller.clone());
        let (raw, app) = (self.raw.clone(), self.app.clone());
        async move {
            // 空串视为 `{}`；合法的非对象 JSON（如 null / 数字）按原意交空对象让远端报出缺失参数；语法错误直接拒绝，不静默成 `{}`
            let args = if exec.arguments.is_empty() {
                Map::new()
            } else {
                match serde_json::from_str::<Value>(&exec.arguments) {
                    Ok(Value::Object(args)) => args,
                    Ok(_) => Map::new(),
                    Err(error) => {
                        return ToolResult::failed(
                            &format!("invalid arguments: invalid JSON ({error})"),
                            "ToolArgsError",
                            "INVALID_ARGS",
                        );
                    }
                }
            };
            // 同 0.12 抛出的普通错误：模型看到 `Error: <说明>`，tool/result 不带错误名与错误码
            let failed = ToolResult::error;
            let result = match caller.call(&raw, args).await {
                Ok(result) => result,
                Err(error) => return failed(&format!("{error:#}")),
            };
            let content = result.content.as_slice();
            // MCP 的 isError 记成失败的工具调用，图片不存
            if result.is_error == Some(true) {
                return failed(&extract_text(content, &raw));
            }
            // 交给模型的内容与有没有界面无关：文本照旧投影，图片照旧经附件服务
            let output = if contains_image(content) {
                let model = ctx
                    .get(ENGINE)
                    .and_then(|engine| engine.current_model(&exec.agent.id));
                let admission = image_admission(ctx.get(ATTACHMENTS), model);
                ToolResult::with_content(project_images(content, &raw, admission).await)
            } else {
                ToolResult::ok(extract_text(content, &raw))
            };
            match app {
                Some(app) => output.with_meta(app.meta(&raw, &result)),
                None => output,
            }
        }
        .boxed()
    }
}

#[cfg(test)]
mod format_error_tests {
    use super::format_attempt_error;

    #[test]
    fn unwraps_unexpected_server_response_wrapper() {
        let wrapped = r#"Transport channel closed, when UnexpectedServerResponse("HTTP 502: 上游服务错误: 需要先完成账号授权")"#;
        assert_eq!(
            format_attempt_error(wrapped),
            "HTTP 502: 上游服务错误: 需要先完成账号授权"
        );
        assert_eq!(
            format_attempt_error("connection refused"),
            "connection refused"
        );
    }
}

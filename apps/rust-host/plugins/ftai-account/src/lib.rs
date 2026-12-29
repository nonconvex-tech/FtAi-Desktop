//! FtAi 账号（服务 `ftaiAccount`，宿主协议方法 `ftaiAccount.*` 与 `models.refresh`），照 0.12 的 `@ftai/plugin-ftai-account`：
//! 系统浏览器登录、当前用户与登录主体、退出登录，以及随账号而定的模型路由（[`models`]）；也是宿主里
//! 以登录身份访问 FTAI 服务端的唯一出口（其他插件经 [`FtaiAccount::request`] 等发请求）。
//!
//! - 登录有两种，同一时刻只有一轮在进行：系统浏览器登录（回调到本机回环端口，[`login`]），和给没有浏览器的机器用的设备登录
//!   （`ftaiAccount.startDeviceSignIn`：发起的客户端把验证码显示给用户，用户在别的设备上确认，宿主自己轮询账号服务，令牌不经过
//!   那个客户端）。两种的进展都经 `watch` 推送，都用 `ftaiAccount.cancelSignIn` 取消。
//! - 登录令牌存为凭据引用 `FTAI_USER_TOKEN`，本插件之外没有第二份；推给界面的会话只有用户与主体。
//! - 启动时用保存的令牌取一次当前用户：401 清掉令牌；服务不可达时保留令牌、按未登录呈现（用户重新登录即可）。
//! - 改变身份的操作（启动校验、登录、切换主体、退出）依次执行，避免旧的回包覆盖新令牌。
//! - 下游发行版可通过 [`FtaiAccount::register_extension`] 挂载可选的托管模型通道、CLI 凭据步骤与远程配对交接扩展（[`extension`]）。

pub mod account_api;
mod activity;
pub use activity::{ActivityEdition, disable_desktop_activity};
pub mod extension;
pub mod ftai_api;
pub mod http;
pub mod login;
pub mod models;
mod sign_ins;
mod snapshot;
pub mod types;

use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use ftai_framework::{Context, PLUGINS, PluginSpec, ServiceKey};
use ftai_llm::routes::LLM;
use ftai_plugin_credentials_keyring::{
    CREDENTIALS, CredentialProvider, CredentialRef, StoreRestored,
};
use ftai_plugin_network::FTAI_NETWORK;
use ftai_remote::{ErrorCategory, REMOTE, RemoteError, UserAction};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use parking_lot::Mutex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::{oneshot, watch};

use crate::account_api::{AccountApi, DeviceGrant, DevicePoll, VerifiedUser};
use crate::extension::{
    AccountExtension, CliCredentialCheck, CliCredentialSubmit, CliStatusLine,
    JoinCredentialOutcome, ModelConfigs,
};
use crate::ftai_api::{FtaiApi, FtaiRequestInit, ServerModel, WebSearchHit};
use crate::http::{Clients, login_headers};
use crate::login::{Locale, LoginAttempt, SignInOutcome, TokenVerdict};
use crate::models::{
    DEFAULT_MODEL_CONFIG_KEY, FTAI_FINANCE_ROUTE, FTAI_ROUTE, FtaiModelRoutes, GatewayAuth,
    ORCHESTRATOR_CONFIG_KEY, configured_default_model, configured_orchestrators, route_models,
};
use crate::sign_ins::SignIns;
use crate::snapshot::Snapshot;
use crate::types::{
    AccountState, CreditOverviewQuery, CreditRecordsQuery, DeviceEnrollment,
    DeviceEnrollmentStatus, DeviceSignInStart, FtaiConnection, FtaiSession, FtaiUser,
    LegacyTokenImport, ModelsFailure, ModelsFailureCode, SignInPhase, SignInStart, SignInState,
    TrackingProperties,
};

/// 账号服务。名字沿用 0.12 的 `ctx.ftaiAccount`。
pub const FTAI_ACCOUNT: ServiceKey<FtaiAccount> = ServiceKey::new("ftaiAccount");

/// 本机平台的 Node 写法（`process.platform`）：服务端按它定向（公告、功能可用性），与 0.12 宿主取到的相同。
pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// 登录主体变化（登录者或公司变了，包括同一位用户换公司）后触发，新身份已经对外可见。按主体限制功能的插件（如只给内部
/// 用户的功能）据此重新判断。定义在扩展点表里，一方 TS 插件也能监听。
pub use ftai_ext::FtaiSubjectChanged as SubjectChanged;
/// 登录者变化（登录、切换到另一位用户、退出）后触发，参数是新的 FtAi 用户 id，退出时为 None。
/// 绑在某位用户身上的本机凭据（如企业 SSO）据此在换人时清理自己。定义在扩展点表里，一方 TS 插件也能监听。
pub use ftai_ext::FtaiUserChanged as UserChanged;
/// 登录者即将变化：新身份对外可见之前按顺序逐个等待监听者（见 [`ftai_ext::FtaiUserChanging`]）。只给 Rust 插件。
pub use ftai_ext::{FtaiUserChange, FtaiUserChanging as UserChanging};

/// 界面打开模型选择器时会请求刷新清单，两次实际拉取至少间隔这么久。
const MODELS_REFRESH_INTERVAL: Duration = Duration::from_secs(5);
/// 启动时等账号服务核对登录多久；记得上次的登录者时，过了就先照它进应用，后台接着核对。
const RESTORE_GRACE: Duration = Duration::from_secs(3);
/// 没核对上时隔多久再试，每次加倍，到上限为止。
const VERIFY_RETRY_FIRST: Duration = Duration::from_secs(5);
const VERIFY_RETRY_MAX: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// 宿主数据目录（FTAI_HOST_HOME）。
    pub home: PathBuf,
    /// 仅桌面发行包具备。匿名统计还须用户主动开启，与原有登录埋点开关无关。
    #[serde(default)]
    pub activity_edition: Option<ActivityEdition>,
    /// 账号服务地址；默认 `https://account.ft.tech`，可带路径前缀。
    #[serde(default)]
    pub account_base_url: Option<String>,
    /// FTAI 服务端地址；默认 `https://ftai.chat`，可带路径前缀。
    #[serde(default)]
    pub ftai_base_url: Option<String>,
    #[serde(default)]
    pub token_ref: Option<String>,
    /// 应用版本，埋点里带上；不给时埋点不带版本。
    #[serde(default)]
    pub app_version: Option<String>,
    /// 给插件换的 FTShare 令牌的受众（[`FtaiAccount::ftshare_token`]）；默认 [`FTSHARE_RESOURCE`]。
    #[serde(default)]
    pub ftshare_resource: Option<String>,
    /// 是否向服务端上报埋点；缺省时仅在非 debug 构建且未设 `FTAI_DEV_FILE_CREDENTIALS=1`（开发/走查态）时上报。
    #[serde(default)]
    pub tracking_enabled: Option<bool>,
}

/// 单个埋点字符串属性的字符上限，超出截断（与前端 `tracking-properties.ts` 对齐）。
pub const MAX_TRACKING_PROPERTY_CHARS: usize = 512;
/// 埋点属性对象序列化后的字节上限（后端限 16 KiB，留一半余量；与前端对齐）。
pub const MAX_TRACKING_PROPERTIES_BYTES: usize = 8 * 1024;

/// 宿主默认的埋点开关：debug 构建与开发/走查凭据模式（`FTAI_DEV_FILE_CREDENTIALS=1`）一律不上报，避免污染正式统计。
fn default_tracking_enabled() -> bool {
    !cfg!(debug_assertions) && std::env::var("FTAI_DEV_FILE_CREDENTIALS").as_deref() != Ok("1")
}

/// 净化埋点属性（与前端 `sanitizeProperties` 同口径）：只允许标量，字符串按字符数截断至上限，
/// 出现数组/对象、非有限数字或序列化体积超限时返回 `None` 整条丢弃，防止内容类数据混入埋点。
pub fn sanitize_tracking_properties(properties: &TrackingProperties) -> Option<TrackingProperties> {
    let mut sanitized = TrackingProperties::new();
    for (key, value) in properties {
        let cleaned = match value {
            Value::Null | Value::Bool(_) => value.clone(),
            Value::Number(number) => {
                if number.is_i64() || number.is_u64() || number.as_f64().is_some_and(f64::is_finite)
                {
                    value.clone()
                } else {
                    return None;
                }
            }
            Value::String(text) => {
                let mut chars = text.chars();
                let prefix: String = chars.by_ref().take(MAX_TRACKING_PROPERTY_CHARS).collect();
                Value::String(prefix)
            }
            // 数组与对象一律拒绝整条事件，避免对话、查询参数或响应内容意外混入。
            Value::Array(_) | Value::Object(_) => return None,
        };
        sanitized.insert(key.clone(), cleaned);
    }
    if serde_json::to_string(&sanitized).ok()?.len() > MAX_TRACKING_PROPERTIES_BYTES {
        return None;
    }
    Some(sanitized)
}

/// FTShare 令牌的默认受众：REST 网关与 MCP 共用（docs/plugins/capabilities.md）。要与 user-service 里 `ftai-desktop` 可换的受众
/// 逐字一致，改值时两边一起改。
pub const FTSHARE_RESOURCE: &str = "https://gw.ft.tech/ftshare/mcp";

/// 换给插件的 FTShare 令牌，以及它属于哪位用户（插件宿主据此核对授权时的用户还是不是这一位）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FtshareToken {
    pub token: String,
    /// 到期时刻，Unix 毫秒。
    pub expires_at: u64,
    pub user_id: String,
}

/// 缓存的 FTShare 令牌：按换它时的登录令牌对上，登录令牌一变（换用户、换主体、退出、服务端换发）就不再用。
struct CachedFtshare {
    login_token: String,
    token: FtshareToken,
    issued: Instant,
    lifetime: Duration,
}

/// 缓存的 FTShare 长期 API Key：只给宿主内的内置数据源用，按登录令牌隔离，换人或退出即不再用。
struct CachedFtshareApiKey {
    login_token: String,
    api_key: String,
}

#[derive(Default)]
struct State {
    session: Option<FtaiSession>,
    sign_in: Option<SignInState>,
    models_failure: Option<ModelsFailure>,
    /// 没能校验保存的登录（连不上、服务端出错……）。有会话时，会话是照上次核对到的登录者恢复的；没有会话时也不是没登录。
    /// 换了会话（含退出登录）即清掉。
    unverified: Option<ModelsFailureCode>,
}

impl State {
    /// 会话照上次核对到的登录者恢复，这次还没核对上。
    fn is_stale(&self) -> bool {
        self.session.is_some() && self.unverified.is_some()
    }
}

/// 原因码在 `llm` 服务里的写法（[`ftai_llm::routes::ModelRoutes::set_missing`]），同 [`ModelsFailureCode`] 的序列化。
fn reason_code(code: ModelsFailureCode) -> &'static str {
    match code {
        ModelsFailureCode::SignedOut => "signed-out",
        ModelsFailureCode::Unreachable => "unreachable",
        ModelsFailureCode::Rejected => "rejected",
        ModelsFailureCode::InvalidResponse => "invalid-response",
    }
}

fn signed_out() -> RemoteError {
    http::signed_out()
}

/// 账号服务的基址：origin 加路径前缀，去掉查询串、片段与结尾的 `/`；解析不了时原样。
///
/// 路径前缀要留着：同一个域名下可以按路径部署多套账号服务，登录页与接口都在这个前缀之下。
fn base_url_of(url: &str) -> String {
    url::Url::parse(url).map_or_else(
        |_| url.trim_end_matches('/').to_owned(),
        |url| {
            format!(
                "{}{}",
                url.origin().ascii_serialization(),
                url.path().trim_end_matches('/')
            )
        },
    )
}

fn failure_of(error: &RemoteError) -> ModelsFailure {
    let (code, message) = match error.code.as_str() {
        "ftai-account/rejected" => (
            ModelsFailureCode::Rejected,
            error
                .details
                .as_ref()
                .and_then(|details| details.get("message"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        ),
        "ftai-account/signed-out" => (ModelsFailureCode::SignedOut, String::new()),
        "ftai-account/invalid-response" => (ModelsFailureCode::InvalidResponse, String::new()),
        _ => (ModelsFailureCode::Unreachable, String::new()),
    };
    ModelsFailure { code, message }
}

/// 一次性标识，形如 UUID v4（同 0.12 的 `crypto.randomUUID()`）。
fn random_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("system randomness");
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// 设备登录时报给账号服务的客户端名，显示在确认页上。
const DEVICE_CLIENT_NAME: &str = "FtAi";

/// 进行中的一轮登录。丢掉它这一轮就结束：浏览器登录关掉本机回调的监听，设备登录停止轮询。
enum Attempt {
    Browser(LoginAttempt),
    /// 轮询任务等着这个发送端：丢掉即取消。
    Device(#[allow(dead_code)] oneshot::Sender<()>),
}

pub struct FtaiAccount {
    ctx: Context,
    weak: Weak<FtaiAccount>,
    account_api: AccountApi,
    ftai_api: FtaiApi,
    credentials: Arc<dyn CredentialProvider>,
    token_ref: CredentialRef,
    routes: FtaiModelRoutes,
    /// 可选的外部账号扩展（托管模型通道、CLI 凭据步骤、远程配对附加载荷等）。
    extension: Mutex<Option<Arc<dyn AccountExtension>>>,
    app_version: Option<String>,
    /// 是否实际向服务端发埋点（开发/走查态关闭，防止污染正式指标）。
    tracking_enabled: bool,
    activity: activity::Activity,
    state: Mutex<State>,
    /// 最近一次有效的登录者、清单与配置。
    snapshot: Snapshot,
    /// 登录过没有，退出登录之后也记得。
    sign_ins: SignIns,
    /// 每次变化加一，`watch` 据此推送快照。
    changes: watch::Sender<u64>,
    /// 启动时的令牌校验与模型清单拉取完成后为 true；之前 `watch` 不推送，界面停在加载态。
    restored: watch::Sender<bool>,
    /// 改变身份的操作排队执行。
    identity: tokio::sync::Mutex<()>,
    attempt: Mutex<Option<(String, Attempt)>>,
    /// 模型清单拉取依次进行；里面是上次拉完的时刻。
    models: tokio::sync::Mutex<Option<Instant>>,
    ftshare_resource: String,
    /// 给插件的 FTShare 令牌；异步锁让同时到达的几次调用只换一次。
    ftshare: tokio::sync::Mutex<Option<CachedFtshare>>,
    /// 给内置数据源的 FTShare 长期 API Key；异步锁让并发查询只向服务端拉一次。
    ftshare_api_key: tokio::sync::Mutex<Option<CachedFtshareApiKey>>,
}

/// 模型路由请求时现取凭据：经弱引用回到账号服务，服务撤销后路由也已撤下。
struct Auth(Weak<FtaiAccount>);

impl GatewayAuth for Auth {
    fn token(&self) -> BoxFuture<'static, Option<String>> {
        let account = self.0.upgrade();
        async move {
            account?
                .state
                .lock()
                .session
                .as_ref()
                .map(|session| session.token.clone())
        }
        .boxed()
    }
}

impl FtaiAccount {
    pub fn new(
        ctx: Context,
        config: Config,
        credentials: Arc<dyn CredentialProvider>,
        clients: Clients,
    ) -> anyhow::Result<Arc<FtaiAccount>> {
        let account_api = AccountApi::new(
            base_url_of(
                config
                    .account_base_url
                    .as_deref()
                    .filter(|url| !url.is_empty())
                    .unwrap_or("https://account.ft.tech"),
            ),
            clients.clone(),
        );
        let ftai_api = FtaiApi::new(
            config
                .ftai_base_url
                .clone()
                .filter(|url| !url.is_empty())
                .unwrap_or_else(|| "https://ftai.chat".into()),
            clients,
        );
        let token_ref = CredentialRef::new(
            config
                .token_ref
                .clone()
                .unwrap_or_else(|| "FTAI_USER_TOKEN".into()),
        )?;
        let gateway_url = ftai_api.gateway_url();
        Ok(Arc::new_cyclic(|weak: &Weak<FtaiAccount>| FtaiAccount {
            routes: FtaiModelRoutes::new(ctx.clone(), gateway_url, Arc::new(Auth(weak.clone()))),
            ctx,
            weak: weak.clone(),
            account_api,
            ftai_api,
            credentials,
            token_ref,
            extension: Mutex::new(None),
            app_version: config.app_version.filter(|version| !version.is_empty()),
            tracking_enabled: config
                .tracking_enabled
                .unwrap_or_else(default_tracking_enabled),
            activity: activity::Activity::open(
                &config.home,
                config
                    .activity_edition
                    .filter(|_| default_tracking_enabled()),
            ),
            state: Mutex::new(State::default()),
            snapshot: Snapshot::open(&config.home),
            sign_ins: SignIns::open(&config.home),
            changes: watch::Sender::new(0),
            restored: watch::Sender::new(false),
            identity: tokio::sync::Mutex::new(()),
            attempt: Mutex::new(None),
            models: tokio::sync::Mutex::new(None),
            ftshare_resource: config
                .ftshare_resource
                .filter(|resource| !resource.is_empty())
                .unwrap_or_else(|| FTSHARE_RESOURCE.into()),
            ftshare: tokio::sync::Mutex::new(None),
            ftshare_api_key: tokio::sync::Mutex::new(None),
        }))
    }

    /// 注册可选的账号扩展；通常由下游发行版的插件在启动阶段调用，随 `ctx` 生命周期撤销。
    pub fn register_extension(&self, ctx: &Context, extension: Arc<dyn AccountExtension>) {
        *self.extension.lock() = Some(extension.clone());
        let weak = self.weak.clone();
        ctx.effect(move || {
            if let Some(account) = weak.upgrade() {
                let mut slot = account.extension.lock();
                if slot
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &extension))
                {
                    *slot = None;
                }
            }
        });
    }

    fn extension(&self) -> Option<Arc<dyn AccountExtension>> {
        self.extension.lock().clone()
    }

    /// FTAI 服务端接口客户端（供扩展插件复用统一出网配置与网关地址）。
    pub fn ftai_api(&self) -> &FtaiApi {
        &self.ftai_api
    }

    /// 账号身份变更互斥锁（供扩展插件在写凭据与切身份之间保持原子性）。
    pub fn identity_lock(&self) -> &tokio::sync::Mutex<()> {
        &self.identity
    }

    /// 当前登录会话快照（含登录令牌），仅供同进程内的核心扩展插件使用。
    pub fn current_session(&self) -> Option<FtaiSession> {
        self.state.lock().session.clone()
    }

    fn this(&self) -> Arc<FtaiAccount> {
        self.weak
            .upgrade()
            .expect("the account service is alive while it is used")
    }

    // ── 给宿主里其他插件用的接口 ───────────────────────────────────────────

    /// 等启动时的登录恢复结束。
    pub async fn restored(&self) {
        let mut restored = self.restored.subscribe();
        let _ = restored.wait_for(|done| *done).await;
    }

    /// 当前登录者的 id；未登录时为 None。其他插件在 [`FtaiAccount::restored`] 之后读取。
    pub fn current_user_id(&self) -> Option<String> {
        self.state
            .lock()
            .session
            .as_ref()
            .map(|session| session.user.id.clone())
    }

    /// 当前登录主体是不是内部公司（内部员工）；未登录时为 false。
    pub fn current_user_internal(&self) -> bool {
        self.state
            .lock()
            .session
            .as_ref()
            .is_some_and(|session| session.internal)
    }

    /// 当前登录令牌（仅供宿主核心扩展插件使用）。
    pub fn token(&self) -> Option<String> {
        self.state
            .lock()
            .session
            .as_ref()
            .map(|session| session.token.clone())
    }

    /// 要求已登录并返回当前令牌（未登录返回 `ftai-account/signed-out`）。
    pub fn require_token(&self) -> Result<String, RemoteError> {
        self.token().ok_or_else(signed_out)
    }

    /// 服务端配置中心的一项配置（`/api/v1/system/configs/{key}`），给宿主里的其他插件用，不开放给界面；不存在时为 None。
    pub async fn system_config(&self, key: &str) -> Result<Option<Value>, RemoteError> {
        self.ftai_api
            .system_config(key, self.token().as_deref())
            .await
    }

    /// 配置中心按账号下发的模型（`ftaiConfiguredModels.get`）：取当前账号所用路由的那一项，只认这条路由当前清单里有的模型，
    /// 免得配错的 id 让建会话失败。会话由扩展接管时交给扩展解析。拉不到配置时为 None，由调用方兜底。
    pub async fn configured_model(&self, key: &str) -> Option<ftai_ext::ModelRef> {
        let session = self.current_session()?;
        let extension = self.extension().filter(|ext| ext.handles_session(&session));
        let config = match self.system_config(key).await {
            Ok(config) => config,
            Err(error) => {
                tracing::info!(
                    "ftai-account: could not load the config {key} ({})",
                    error.message
                );
                None
            }
        };
        if let Some(ext) = extension {
            return ext.configured_model(config.as_ref());
        }
        let model = configured_default_model(config.as_ref(), FTAI_ROUTE)?;
        route_models(FTAI_ROUTE, &self.routes.list(FTAI_ROUTE))
            .iter()
            .any(|spec| spec.id == model)
            .then(|| ftai_ext::ModelRef {
                provider: FTAI_ROUTE.to_owned(),
                model,
            })
    }

    /// 服务端替这台客户端算好的功能可用性（响应原样），给插件管理用，不开放给界面。带上应用版本与平台；登录时按当前主体算。
    pub async fn desktop_features(&self) -> Result<Value, RemoteError> {
        self.ftai_api
            .desktop_features(
                self.token().as_deref(),
                self.app_version.as_deref(),
                node_platform(),
            )
            .await
    }

    /// TS 插件市场的目录（响应原样），给插件管理用，不开放给界面。带上应用版本与平台；登录时按当前主体算。
    pub async fn desktop_plugin_market(&self) -> Result<Value, RemoteError> {
        self.ftai_api
            .desktop_plugin_market(
                self.token().as_deref(),
                self.app_version.as_deref(),
                node_platform(),
            )
            .await
    }

    /// 数据源市场的目录（响应原样），给数据源插件用，不开放给界面。带上应用版本与平台；登录时按当前主体算。
    pub async fn desktop_data_source_market(&self) -> Result<Value, RemoteError> {
        self.ftai_api
            .desktop_data_source_market(
                self.token().as_deref(),
                self.app_version.as_deref(),
                node_platform(),
            )
            .await
    }

    /// 能力包市场的目录（响应原样），给能力包插件用，不开放给界面。带上应用版本与平台；登录时按当前主体算。
    pub async fn desktop_pack_market(&self) -> Result<Value, RemoteError> {
        self.ftai_api
            .desktop_pack_market(
                self.token().as_deref(),
                self.app_version.as_deref(),
                node_platform(),
            )
            .await
    }

    /// 这台客户端的版本（组合给的）；没给时为 None。
    pub fn app_version(&self) -> Option<&str> {
        self.app_version.as_deref()
    }

    /// TS 插件市场里一个版本的 README（响应原样），给插件管理用，不开放给界面。可见范围同目录，所以同样带上应用版本与平台。
    pub async fn desktop_plugin_market_readme(
        &self,
        package: &str,
        version: &str,
    ) -> Result<Value, RemoteError> {
        self.ftai_api
            .desktop_plugin_market_readme(
                self.token().as_deref(),
                self.app_version.as_deref(),
                node_platform(),
                package,
                version,
            )
            .await
    }

    /// 当前的登录主体（用户 id 与公司），未登录时为 None。其他插件在 [`FtaiAccount::restored`] 之后读取。
    pub fn current_subject(&self) -> Option<(String, Option<String>)> {
        self.subject()
    }

    /// FTAI 联网搜索，给宿主里的联网搜索插件用，不开放给界面；令牌不出这个插件。
    pub async fn search_web(
        &self,
        query: &str,
        limit: Option<u32>,
    ) -> Result<Vec<WebSearchHit>, RemoteError> {
        let result = self
            .ftai_api
            .web_search(&self.require_token()?, query, limit)
            .await;
        // 响应格式不对多半是服务端接口变了；模型那边只看到「暂时不可用」，这里留下记录便于排查
        if let Err(error) = &result
            && error.code == "ftai-account/invalid-response"
        {
            tracing::warn!(
                "ftai-account: unexpected web search response ({})",
                error.message
            );
        }
        result
    }

    /// 以当前登录身份直连 FTAI 服务端用的地址与请求头，给宿主里要自己发请求、开长连接的插件；未登录时为 None。
    /// 换人与退出经 [`UserChanged`] 通知，调用方据此重新取。
    pub fn ftai_connection(&self) -> Option<FtaiConnection> {
        let state = self.state.lock();
        let session = state.session.as_ref()?;
        Some(FtaiConnection {
            base_url: self.ftai_api.base_url.clone(),
            user_id: session.user.id.clone(),
            headers: login_headers(&session.token)
                .into_iter()
                .map(|(name, value)| (name.to_owned(), value))
                .collect(),
        })
    }

    /// 向 FTAI 服务端发一个请求，给宿主里自己管接口的插件用；令牌不出这个插件。登录时带上登录头并拒绝重定向，
    /// 未登录或 `anonymous` 时不带。状态码与响应体由调用方按各自的接口处理。
    pub async fn request(
        &self,
        path: &str,
        init: FtaiRequestInit,
        anonymous: bool,
    ) -> Result<reqwest::Response, RemoteError> {
        let token = if anonymous { None } else { self.token() };
        self.ftai_api.request(path, token.as_deref(), init).await
    }

    /// 当前用户的 FTShare 短期令牌（docs/plugins/capabilities.md），给插件宿主的 `ftshare.accessToken`；授权由插件宿主核对，
    /// 这里只管换与缓存。用登录令牌向账号服务做令牌交换：换来的令牌带 FTShare 的受众，账号服务与 FTAI 服务端都不当登录态
    /// 接受，登录令牌不出这个插件。同一枚登录令牌的缓存用到一半有效期就重换，插件拿到的令牌总还有至少一半的有效期；
    /// 未登录、登录令牌被拒时报 `ftai-account/signed-out`。
    pub async fn ftshare_token(&self) -> Result<FtshareToken, RemoteError> {
        self.restored().await;
        let (login_token, user_id) = {
            let state = self.state.lock();
            let session = state.session.as_ref().ok_or_else(signed_out)?;
            (session.token.clone(), session.user.id.clone())
        };
        let mut cache = self.ftshare.lock().await;
        if let Some(cached) = cache.as_ref()
            && cached.login_token == login_token
            && cached.issued.elapsed() < cached.lifetime / 2
        {
            return Ok(cached.token.clone());
        }
        let exchanged = self
            .account_api
            .exchange_token(&login_token, &self.ftshare_resource)
            .await?
            .ok_or_else(signed_out)?;
        let expires_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .saturating_add(exchanged.expires_in)
            .as_millis() as u64;
        let token = FtshareToken {
            token: exchanged.token,
            expires_at,
            user_id,
        };
        *cache = Some(CachedFtshare {
            login_token,
            token: token.clone(),
            issued: Instant::now(),
            lifetime: exchanged.expires_in,
        });
        Ok(token)
    }

    /// 当前登录用户的 FTShare 长期 API Key（`GET /api/v1/ft-api/key`），仅给宿主内的内置数据源使用，不开放给界面与第三方插件。
    /// 同一登录令牌下只在内存里缓存一次（不落盘）；`refresh` 为 true 时绕过缓存重拉（用于网关 401、官网轮换 Key 后自愈）。
    /// 未登录时返回 `ftai-account/signed-out`；账号没有已启用的 Key 时返回 `Ok(None)`。
    pub async fn ftshare_api_key(&self, refresh: bool) -> Result<Option<String>, RemoteError> {
        self.restored().await;
        let login_token = self.require_token()?;
        let mut cache = self.ftshare_api_key.lock().await;
        if !refresh
            && let Some(cached) = cache.as_ref()
            && cached.login_token == login_token
        {
            return Ok(Some(cached.api_key.clone()));
        }
        let key = self.ftai_api.ftshare_api_key(&login_token).await?;
        *cache = key.as_ref().map(|api_key| CachedFtshareApiKey {
            login_token,
            api_key: api_key.clone(),
        });
        Ok(key)
    }

    /// 文档 OCR 用的识别模型：路由与模型 id；由可选扩展提供，默认无。
    pub fn ocr_model(&self) -> Option<(String, String)> {
        self.extension()?.ocr_model()
    }

    /// 审查模型配置中给定路由对应的字段名：默认 `ftai` 走 `external_model_id`，其余交由可选扩展解析。
    pub fn approval_model_field(&self, route: &str) -> Option<&'static str> {
        if route == FTAI_ROUTE {
            return Some("external_model_id");
        }
        self.extension()?.approval_model_field(route)
    }

    /// 旧版客户端传入的提供方显示名 → 路由名映射。
    pub fn legacy_route_alias(&self, legacy_name: &str) -> Option<&'static str> {
        if legacy_name == "FTAI" {
            return Some(FTAI_ROUTE);
        }
        self.extension()?.legacy_route_alias(legacy_name)
    }

    /// 远程控制控制端在 `join/complete` 握手阶段构造附加参数。
    pub async fn prepare_join_payload(&self, share: bool) -> Map<String, Value> {
        match self.extension() {
            Some(ext) => ext.prepare_join_payload(share).await,
            None => Map::new(),
        }
    }

    /// 远程控制被控端处理 `join/complete` 收到的附加参数。
    pub async fn apply_join_payload(
        &self,
        params: Value,
    ) -> (Map<String, Value>, JoinCredentialOutcome) {
        match self.extension() {
            Some(ext) => ext.apply_join_payload(params).await,
            None => (Map::new(), JoinCredentialOutcome::None),
        }
    }

    /// 远程控制控制端解析被控端返回的 `join/complete` 结果。
    pub fn parse_join_result(&self, result: &Value) -> JoinCredentialOutcome {
        self.extension().map_or(JoinCredentialOutcome::None, |ext| {
            ext.parse_join_result(result)
        })
    }

    /// CLI 登录后检查是否需要交互式补充凭据。
    pub async fn cli_check_credential(
        &self,
        lang: &str,
    ) -> Result<CliCredentialCheck, RemoteError> {
        match self.extension() {
            Some(ext) => ext.cli_check_credential(lang).await,
            None => Ok(CliCredentialCheck::NotRequired),
        }
    }

    /// CLI 提交用户输入的附加凭据。
    pub async fn cli_submit_credential(
        &self,
        value: &str,
        lang: &str,
    ) -> Result<CliCredentialSubmit, RemoteError> {
        match self.extension() {
            Some(ext) => ext.cli_submit_credential(value, lang).await,
            None => Err(RemoteError::new(
                "ftai-account/unsupported",
                "no credential extension is registered",
            )
            .classified(ErrorCategory::Incompatible, &[])),
        }
    }

    /// `ftai status` 输出中的附加状态行。
    pub async fn cli_status_lines(&self, lang: &str) -> Vec<CliStatusLine> {
        match self.extension() {
            Some(ext) => ext.cli_status_lines(lang).await,
            None => Vec::new(),
        }
    }

    /// 导入旧版本的登录令牌（数据导入插件调用）：经服务端校验后保存并登录。新版里登录着、或登录过后来退出的都不导入。
    pub async fn import_legacy_token(&self, token: &str) -> Result<LegacyTokenImport, RemoteError> {
        {
            let _serial = self.identity.lock().await;
            let configured = self
                .credentials
                .describe(&self.token_ref)
                .await
                .map_err(RemoteError::from)?
                .configured;
            if self.token().is_some() || configured || self.sign_ins.any()? {
                return Ok(LegacyTokenImport::Exists);
            }
            let Some(verified) = self.account_api.current_user(token).await? else {
                return Ok(LegacyTokenImport::Rejected);
            };
            self.adopt(verified).await?;
        }
        self.load_models(true).await;
        Ok(LegacyTokenImport::Imported)
    }

    // ── 账号状态 ───────────────────────────────────────────────────────────

    /// 推给界面的完整快照。
    pub fn snapshot(&self) -> AccountState {
        let state = self.state.lock();
        AccountState {
            session: state.session.as_ref().map(FtaiSession::public),
            stale: state.is_stale(),
            sign_in: state.sign_in.clone(),
            models_failure: state.models_failure.clone(),
        }
    }

    fn changed(&self) {
        self.changes.send_modify(|version| *version += 1);
    }

    fn set_sign_in(&self, sign_in: SignInState) {
        self.state.lock().sign_in = Some(sign_in);
        self.changed();
    }

    async fn resolve(&self, reference: &CredentialRef) -> Result<Option<String>, RemoteError> {
        Ok(self
            .credentials
            .resolve(reference)
            .await
            .map_err(keyring_error)?
            .map(|resolved| resolved.value))
    }

    /// 重读保存的令牌、重新核对登录者，再拉模型清单（`models.refresh`）。
    pub async fn reload(&self) -> Result<(), RemoteError> {
        self.verify(None).await?;
        self.load_models(true).await;
        Ok(())
    }

    /// 启动时恢复登录与模型清单。有上次的清单时先发布它、不等网络，返回 true：随后还要拉一次最新的。
    async fn restore(&self) -> Result<bool, RemoteError> {
        self.verify(Some(RESTORE_GRACE)).await?;
        let shown = self.publish_last_known();
        if !shown {
            self.load_models(true).await;
        }
        Ok(shown)
    }

    /// 核对保存的令牌是谁的。只有服务端明确不认令牌时才清掉登录；连不上、超时或服务端出错时令牌可能是好的，照上次核对到的登录者
    /// 继续。`grace` 是记得上次的登录者时最多等多久。
    async fn verify(&self, grace: Option<Duration>) -> Result<(), RemoteError> {
        let token = self.resolve(&self.token_ref).await?;
        if token.is_some() {
            // 还不记这件事的版本留下的登录，在它被退出或否定之前补记
            self.sign_ins.remember();
        }
        // 请求不占身份队列：网络不通时用户照样能立即退出登录
        let verified = match &token {
            None => None,
            Some(token) => {
                let request = self.account_api.current_user(token);
                let verified = match grace.filter(|_| self.last_user(token).is_some()) {
                    None => Some(request.await),
                    Some(grace) => tokio::time::timeout(grace, request).await.ok(),
                };
                Some(match verified {
                    Some(verified) => verified.map_err(|error| {
                        let error = error.at_boundary("ftaiAccount.restoreSession");
                        let usable = http::may_use_last_known(&error);
                        (failure_of(&error).code, usable)
                    }),
                    // 只是不再等，算不上失败：后台随即重试，真不通时由那一次上报
                    None => Err((ModelsFailureCode::Unreachable, true)),
                })
            }
        };
        let _serial = self.identity.lock().await;
        if self.resolve(&self.token_ref).await? != token {
            // 等结果时换了身份，这份结果属于上一个
            return Ok(());
        }
        let (Some(token), Some(verified)) = (token, verified) else {
            self.snapshot.clear();
            return self.set_session(None, None).await;
        };
        match verified {
            Ok(Some(verified)) => self.adopt(verified).await,
            Ok(None) => {
                self.credentials
                    .unset(&self.token_ref)
                    .await
                    .map_err(keyring_error)?;
                self.snapshot.clear();
                self.set_session(None, None).await
            }
            Err((reason, usable)) => {
                let user = if usable { self.last_user(&token) } else { None };
                let session = user.map(|user| FtaiSession::new(token, user));
                if session.is_some() && session == self.current_session() {
                    // 已经在用这个会话：只记下还没核对上，不当成换了身份去通知别的插件
                    self.state.lock().unverified = Some(reason);
                    self.changed();
                    return Ok(());
                }
                self.set_session(session, Some(reason)).await
            }
        }
    }

    /// 这个令牌上次核对到的登录者。
    fn last_user(&self, token: &str) -> Option<FtaiUser> {
        let current = self
            .current_session()
            .filter(|session| session.token == token)
            .map(|session| session.user);
        current.or_else(|| self.snapshot.user(token))
    }

    fn unverified(&self) -> bool {
        self.state.lock().unverified.is_some()
    }

    /// 没核对上的登录在后台接着核对，直到核对上、被否定或用户退出。
    async fn keep_verifying(&self) {
        let mut changes = self.changes.subscribe();
        loop {
            while !self.unverified() {
                if changes.changed().await.is_err() {
                    return;
                }
            }
            let mut delay = VERIFY_RETRY_FIRST;
            loop {
                tokio::time::sleep(delay).await;
                if !self.unverified() {
                    break;
                }
                let checked = self.verify(None).await;
                if let Err(error) = checked {
                    tracing::info!(
                        "ftai-account: could not verify the sign-in again ({})",
                        error.message
                    );
                } else if !self.unverified() {
                    self.load_models(true).await;
                    break;
                }
                delay = (delay * 2).min(VERIFY_RETRY_MAX);
            }
        }
    }

    // ── 上次拉到的结果 ─────────────────────────────────────────────────────

    /// `session` 的登录主体上次拉到的一项结果；没有、或换了形状读不懂时为 None。
    pub fn last_known<T: DeserializeOwned>(&self, session: &FtaiSession, key: &str) -> Option<T> {
        serde_json::from_value(self.snapshot.value(&session.token, key)?).ok()
    }

    /// 拉到了就记下来；没拉到、又可以用上次的顶上时（[`http::may_use_last_known`]）给上次的，否则给空的。同时返回这次的失败。
    /// `key` 在账号内唯一，扩展用自己的路由名。
    pub fn or_last_known<T: Default + Serialize + DeserializeOwned>(
        &self,
        session: &FtaiSession,
        key: &str,
        fetched: Result<T, RemoteError>,
    ) -> (T, Option<RemoteError>) {
        match fetched {
            Ok(value) => {
                if let Ok(value) = serde_json::to_value(&value) {
                    self.snapshot.keep(&session.token, key, value);
                }
                (value, None)
            }
            Err(error) => {
                let known = http::may_use_last_known(&error)
                    .then(|| self.last_known(session, key))
                    .flatten();
                (known.unwrap_or_default(), Some(error))
            }
        }
    }

    /// 采用校验过的用户与令牌（令牌可能是服务端换发的新令牌，换了就存下）。
    async fn adopt(&self, verified: VerifiedUser) -> Result<(), RemoteError> {
        // 存着的那条读不出来不挡登录：新的照样写进去
        let saved = self.resolve(&self.token_ref).await.ok().flatten();
        if saved.as_deref() != Some(verified.token.as_str()) {
            self.credentials
                .set(&self.token_ref, &verified.token)
                .await
                .map_err(keyring_error)?;
        }
        self.sign_ins.remember();
        self.snapshot
            .keep_user(&verified.token, &verified.user, saved.as_deref());
        self.set_session(Some(FtaiSession::new(verified.token, verified.user)), None)
            .await
    }

    /// 换上新的会话（None 为退出），通知可选扩展与其余插件。模型清单由调用方随后刷新。`unverified` 是没能核对的原因。
    async fn set_session(
        &self,
        session: Option<FtaiSession>,
        unverified: Option<ModelsFailureCode>,
    ) -> Result<(), RemoteError> {
        let previous = self.current_user_id();
        let previous_subject = self.subject();
        let user_id = session.as_ref().map(|session| session.user.id.clone());
        let subject = session.as_ref().map(FtaiSession::subject);
        // 新身份对外可见之前，先让其他插件撤销属于旧用户的工作。调用方都在身份队列里，等待期间不会有第二次切换插进来；
        // 换公司时 user id 不变，不发
        if user_id != previous {
            self.ctx
                .emit::<UserChanging>(FtaiUserChange {
                    from: previous.clone(),
                    to: user_id.clone(),
                })
                .await;
        }
        {
            let mut state = self.state.lock();
            state.session = session.clone();
            state.unverified = unverified;
        }
        if user_id != previous
            && let Ok(mut cache) = self.ftshare_api_key.try_lock()
        {
            *cache = None;
        }
        if let Some(ext) = self.extension() {
            ext.on_session_change(previous.as_deref(), session.as_ref())
                .await?;
        }
        self.changed();
        if session.is_some() {
            self.observe_login();
        }
        if user_id != previous {
            self.ctx.emit::<UserChanged>(user_id).await;
        }
        if subject != previous_subject {
            self.ctx.emit::<SubjectChanged>(()).await;
        }
        Ok(())
    }

    /// 当前的登录主体（用户 id 与公司），未登录时为 None。
    fn subject(&self) -> Option<(String, Option<String>)> {
        self.state.lock().session.as_ref().map(FtaiSession::subject)
    }

    /// 按当前身份拉取模型清单：若已注册扩展且接管当前会话则交由扩展同步，否则拉取 FTAI 路由；未登录时撤下路由。
    /// 拉不到时照用上次的清单与配置（[`FtaiAccount::or_last_known`]），原因记在 `models_failure`。`force`：身份变化或用户手动刷新，
    /// 不受刷新间隔限制。默认模型的配置与清单一起拉。
    pub async fn load_models(&self, force: bool) {
        if !force {
            match self.models.try_lock() {
                // 正有拉取在进行：等它，复用它的结果
                Err(_) => {
                    let _ = self.models.lock().await;
                    return;
                }
                Ok(last) if last.is_some_and(|last| last.elapsed() < MODELS_REFRESH_INTERVAL) => {
                    return;
                }
                Ok(_) => {}
            }
        }
        let mut last = self.models.lock().await;
        let (session, unverified) = {
            let state = self.state.lock();
            (state.session.clone(), state.unverified)
        };
        let extension = self.extension();
        let handled_by_extension = match (&session, &extension) {
            (Some(session), Some(ext)) => ext.handles_session(session),
            _ => false,
        };
        // 配置中心里随模型清单一起取的两项：新会话的默认模型与 Orchestrator 的模型对。取不到时按没配
        let config = |key: &'static str| {
            let session = session.as_ref();
            async move {
                let session = session?;
                let fetched = self.ftai_api.system_config(key, Some(&session.token)).await;
                let (value, failure) = self.or_last_known(session, key, fetched);
                if let Some(error) = failure {
                    tracing::info!("ftai-account: could not load {key} ({})", error.message);
                }
                value
            }
        };
        let mut ftai: Vec<ServerModel> = Vec::new();
        let ftai_fetch = async {
            match &session {
                Some(session) if !handled_by_extension => {
                    let fetched = self.ftai_api.list_ftai_models(&session.token).await;
                    let (models, failure) = self.or_last_known(session, FTAI_ROUTE, fetched);
                    ftai = models;
                    failure.map_or(Ok(()), Err)
                }
                _ => Ok(()),
            }
        };
        let mut finance_ai: Vec<ServerModel> = Vec::new();
        let finance_ai_fetch = async {
            let Some(session) = &session else {
                return;
            };
            let fetched = self.ftai_api.list_finance_ai_models(&session.token).await;
            let (models, failure) = self.or_last_known(session, FTAI_FINANCE_ROUTE, fetched);
            finance_ai = models;
            if let Some(error) = failure {
                tracing::info!(
                    "ftai-account: could not load {FTAI_FINANCE_ROUTE} models ({})",
                    error.message
                );
            }
        };
        // 两项配置只拉一次，FTAI 清单、Finance AI 清单、扩展的清单与配置并行
        let configs = async {
            let (default_model, orchestrators) = futures::join!(
                config(DEFAULT_MODEL_CONFIG_KEY),
                config(ORCHESTRATOR_CONFIG_KEY)
            );
            ModelConfigs {
                default_model,
                orchestrators,
            }
        }
        .shared();
        let ext_configs = configs.clone().boxed();
        let ext_sync = async {
            match &extension {
                Some(ext) => {
                    ext.sync_models(session.as_ref(), unverified, ext_configs)
                        .await
                }
                None => Ok(()),
            }
        };
        let (ftai_result, (), ext_result, configs) =
            futures::join!(ftai_fetch, finance_ai_fetch, ext_sync, configs);
        let fetched = if handled_by_extension {
            ext_result
        } else {
            ftai_result
        };
        let failure = fetched
            .err()
            .map(|error| failure_of(&error.at_boundary("ftaiAccount.loadModels")));
        // 拉取期间身份又变了：结果属于上一个身份，丢弃，由那次变化触发的拉取发布
        if self.state.lock().session != session {
            return;
        }
        self.publish_routes(ftai, finance_ai, &configs);
        // 没有路由时的原因，要路由的调用据此报错（有路由时不看）
        let reason = match &session {
            None => unverified.map_or("signed-out", reason_code),
            Some(_) if handled_by_extension => "other-account",
            Some(_) => failure
                .as_ref()
                .map_or("no-models", |failure| reason_code(failure.code)),
        };
        self.routes.explain(FTAI_ROUTE, reason);
        self.state.lock().models_failure = failure;
        *last = Some(Instant::now());
        self.changed();
    }

    fn publish_routes(
        &self,
        ftai: Vec<ServerModel>,
        finance_ai: Vec<ServerModel>,
        configs: &ModelConfigs,
    ) {
        let default_model = configured_default_model(configs.default_model.as_ref(), FTAI_ROUTE);
        if let Err(error) = self.routes.publish(FTAI_ROUTE, ftai, default_model) {
            tracing::warn!("ftai-account: could not publish the {FTAI_ROUTE} route: {error:#}");
        }
        if let Err(error) = self.routes.publish(FTAI_FINANCE_ROUTE, finance_ai, None) {
            tracing::warn!(
                "ftai-account: could not publish the {FTAI_FINANCE_ROUTE} route: {error:#}"
            );
        }
        self.routes.set_orchestrators(
            FTAI_ROUTE,
            configured_orchestrators(configs.orchestrators.as_ref(), FTAI_ROUTE),
        );
    }

    /// 发布当前登录主体上次拉到的清单，不等网络。没登录或没有可用的清单时返回 false。
    fn publish_last_known(&self) -> bool {
        let Some(session) = self.current_session() else {
            return false;
        };
        let configs = ModelConfigs {
            default_model: self.last_known(&session, DEFAULT_MODEL_CONFIG_KEY),
            orchestrators: self.last_known(&session, ORCHESTRATOR_CONFIG_KEY),
        };
        let extension = self
            .extension()
            .filter(|extension| extension.handles_session(&session));
        let (ftai, shown) = match extension {
            Some(extension) => {
                self.routes.explain(FTAI_ROUTE, "other-account");
                let shown = extension.restore_models(&session, configs.clone());
                (Vec::new(), shown)
            }
            None => {
                let models: Vec<ServerModel> =
                    self.last_known(&session, FTAI_ROUTE).unwrap_or_default();
                let shown = !models.is_empty();
                (models, shown)
            }
        };
        if shown {
            let finance_ai = self.last_known(&session, FTAI_FINANCE_ROUTE);
            self.publish_routes(ftai, finance_ai.unwrap_or_default(), &configs);
            self.changed();
        }
        shown
    }

    // ── 浏览器登录 ─────────────────────────────────────────────────────────

    /// 开启新一轮浏览器登录，进行中的上一轮随即取消。界面在系统浏览器里打开返回的地址，进展经 `watch` 推送。
    pub async fn start_sign_in(
        &self,
        locale: &str,
        theme: &str,
    ) -> Result<SignInStart, RemoteError> {
        self.attempt.lock().take();
        let id = random_id();
        let account = self.weak.clone();
        let attempt_id = id.clone();
        let login = LoginAttempt::open(
            Locale::resolve(locale),
            Arc::new(move |token: String| {
                let (account, id) = (account.clone(), attempt_id.clone());
                async move {
                    match account.upgrade() {
                        Some(account) => account.accept_sign_in(&id, token).await,
                        None => TokenVerdict::Rejected,
                    }
                }
                .boxed()
            }),
        )
        .await
        .map_err(RemoteError::internal)?;
        let mut login_url = url::Url::parse(&format!("{}/login", self.account_api.base_url))
            .map_err(RemoteError::internal)?;
        login_url
            .query_pairs_mut()
            .append_pair("redirect_uri", &login.redirect_uri)
            .append_pair("theme", if theme == "dark" { "dark" } else { "light" });
        let mut login = login;
        let outcome = login
            .outcome
            .take()
            .expect("a fresh attempt has an outcome");
        *self.attempt.lock() = Some((id.clone(), Attempt::Browser(login)));
        self.set_sign_in(SignInState {
            id: id.clone(),
            phase: SignInPhase::Waiting,
        });
        let account = self.weak.clone();
        let finished = id.clone();
        self.ctx.spawn(async move {
            let outcome = outcome.await.unwrap_or(SignInOutcome::Cancelled);
            if let Some(account) = account.upgrade() {
                account.finish_sign_in(&finished, outcome);
            }
        });
        Ok(SignInStart {
            id,
            login_url: login_url.to_string(),
        })
    }

    /// 一轮登录收尾：腾出进行中的位置，标出结局。校验一结束就已标出结论（[`FtaiAccount::accept_sign_in`]），这里只改还在
    /// 等待中的那一轮（完成页、超时、取消、被拒绝）。
    fn finish_sign_in(&self, id: &str, outcome: SignInOutcome) {
        {
            let mut attempt = self.attempt.lock();
            if attempt.as_ref().is_some_and(|(current, _)| current == id) {
                attempt.take();
            }
        }
        let waiting = self
            .state
            .lock()
            .sign_in
            .as_ref()
            .is_some_and(|sign_in| sign_in.id == id && sign_in.phase == SignInPhase::Waiting);
        if waiting {
            let phase = match outcome {
                SignInOutcome::Succeeded => SignInPhase::Succeeded,
                SignInOutcome::Failed => SignInPhase::Failed,
                SignInOutcome::KeyringFailed => SignInPhase::KeyringFailed,
                SignInOutcome::Unreachable => SignInPhase::Unreachable,
                SignInOutcome::Cancelled => SignInPhase::Cancelled,
                SignInOutcome::Expired => SignInPhase::Expired,
            };
            self.set_sign_in(SignInState {
                id: id.to_owned(),
                phase,
            });
        }
    }

    /// 取消进行中的登录；`id` 不是当前这一轮时什么也不做。
    pub fn cancel_sign_in(&self, id: &str) {
        let mut attempt = self.attempt.lock();
        match attempt.as_ref() {
            Some((current, Attempt::Browser(login))) if current == id => login.cancel(),
            // 丢掉发送端，轮询任务随即以取消收尾
            Some((current, Attempt::Device(_))) if current == id => {
                attempt.take();
            }
            _ => {}
        }
    }

    // ── 设备登录 ─────────────────────────────────────────────────────────

    /// 开启新一轮设备登录，进行中的上一轮随即取消。给没有浏览器的机器用：发起的客户端把验证码与网址显示给用户，用户在任意
    /// 设备的浏览器里登录并确认。宿主自己轮询账号服务，令牌不经过发起的客户端；进展同浏览器登录，经 `watch` 推送，用户在
    /// 确认页拒绝时记为已取消。已登录时也能发起：确认后换成新登录的身份。带 `enrollment` 时挂到那次添加登记上
    /// （[`DeviceEnrollment`]），账号服务不认它时是 `ftai-account/device-enrollment-invalid`。
    pub async fn start_device_sign_in(
        &self,
        enrollment: Option<&DeviceEnrollment>,
    ) -> Result<DeviceSignInStart, RemoteError> {
        self.attempt.lock().take();
        let device_name = gethostname::gethostname().to_string_lossy().into_owned();
        let grant = self
            .account_api
            .start_device_login(
                DEVICE_CLIENT_NAME,
                if device_name.is_empty() {
                    "unknown"
                } else {
                    &device_name
                },
                enrollment,
            )
            .await?;
        let id = random_id();
        let start = DeviceSignInStart {
            id: id.clone(),
            user_code: grant.user_code.clone(),
            verification_uri: grant.verification_uri.clone(),
            verification_uri_complete: grant.verification_uri_complete.clone(),
            expires_in: grant.expires_in.as_secs(),
        };
        let (cancel, cancelled) = oneshot::channel();
        *self.attempt.lock() = Some((id.clone(), Attempt::Device(cancel)));
        self.set_sign_in(SignInState {
            id: id.clone(),
            phase: SignInPhase::Waiting,
        });
        let account = self.weak.clone();
        self.ctx.spawn(async move {
            let outcome = poll_device_sign_in(&account, &id, grant, cancelled).await;
            if let Some(account) = account.upgrade() {
                account.finish_sign_in(&id, outcome);
            }
        });
        Ok(start)
    }

    /// 登录带回的令牌（浏览器的回跳，或设备登录轮询到的）：校验通过后保存并登录。结论立即推给界面，不等浏览器取完成页。
    async fn accept_sign_in(&self, id: &str, token: String) -> TokenVerdict {
        let settle = |verdict: TokenVerdict| {
            let phase = match verdict {
                TokenVerdict::Accepted => SignInPhase::Succeeded,
                TokenVerdict::KeyringFailed => SignInPhase::KeyringFailed,
                TokenVerdict::Unreachable => SignInPhase::Unreachable,
                TokenVerdict::Rejected => SignInPhase::Failed,
            };
            if self
                .state
                .lock()
                .sign_in
                .as_ref()
                .is_some_and(|sign_in| sign_in.id == id)
            {
                self.set_sign_in(SignInState {
                    id: id.to_owned(),
                    phase,
                });
            }
            verdict
        };
        if self
            .state
            .lock()
            .sign_in
            .as_ref()
            .is_some_and(|sign_in| sign_in.id == id)
        {
            self.set_sign_in(SignInState {
                id: id.to_owned(),
                phase: SignInPhase::Verifying,
            });
        }
        let verdict = {
            let _serial = self.identity.lock().await;
            match self.account_api.current_user(&token).await {
                Ok(None) => TokenVerdict::Rejected,
                Ok(Some(verified)) => match self.adopt(verified).await {
                    Ok(()) => TokenVerdict::Accepted,
                    Err(error) => sign_in_verdict(error),
                },
                Err(error) => sign_in_verdict(error),
            }
        };
        if verdict == TokenVerdict::Accepted {
            self.load_models(true).await;
        }
        settle(verdict)
    }

    // ── 改变身份与授权 ─────────────────────────────────────────────────────

    /// 切换登录主体。服务端换发携带新主体上下文的令牌，可用模型随之变化。`company_id` 为 None 表示切回个人模式。
    pub async fn switch_company(&self, company_id: Option<&str>) -> Result<FtaiUser, RemoteError> {
        let user = {
            let _serial = self.identity.lock().await;
            let verified = self
                .account_api
                .switch_company(&self.require_token()?, company_id)
                .await?;
            let user = verified.user.clone();
            self.adopt(verified).await?;
            user
        };
        self.load_models(true).await;
        Ok(user)
    }

    /// 以这台电脑的登录身份登记一次添加（桌面端「添加新的 Linux 服务器」）：新机器带着这个登记标识发起设备登录，用户在
    /// 浏览器里确认后，它以同一账号、登记时的主体登录。返回登记多少秒后过期。
    pub async fn enroll_device(&self, enrollment: &str) -> Result<u64, RemoteError> {
        let device_name = gethostname::gethostname().to_string_lossy().into_owned();
        self.account_api
            .enroll_device(
                &self.require_token()?,
                enrollment,
                DEVICE_CLIENT_NAME,
                if device_name.is_empty() {
                    "unknown"
                } else {
                    &device_name
                },
            )
            .await
    }

    /// 查这台电脑登记的一次添加进行到哪一步。
    pub async fn device_enrollment(
        &self,
        enrollment: &str,
    ) -> Result<DeviceEnrollmentStatus, RemoteError> {
        self.account_api
            .device_enrollment(&self.require_token()?, enrollment)
            .await
    }

    pub async fn update_signature(&self, signature: &str) -> Result<(), RemoteError> {
        let token = self.require_token()?;
        let user_id = self.current_user_id();
        self.account_api.update_signature(&token, signature).await?;
        let session = {
            let mut state = self.state.lock();
            let Some(session) = state
                .session
                .as_mut()
                .filter(|session| Some(&session.user.id) == user_id.as_ref())
            else {
                return Ok(());
            };
            let trimmed = signature.trim();
            session.user.signature = (!trimmed.is_empty()).then(|| trimmed.to_owned());
            session.clone()
        };
        self.snapshot.keep_user(&session.token, &session.user, None);
        self.changed();
        Ok(())
    }

    /// 退出登录。先带着令牌请服务端作废再清本地；请求失败也要清本地，用户的意图是登出。
    pub async fn sign_out(&self) -> Result<(), RemoteError> {
        {
            let _serial = self.identity.lock().await;
            let token = match self.token() {
                Some(token) => Some(token),
                None => self.resolve(&self.token_ref).await?,
            };
            if let Some(token) = token
                && let Err(error) = self.account_api.logout(&token).await
            {
                tracing::warn!(
                    "ftai-account: server-side logout failed; clearing the local token anyway ({})",
                    error.message
                );
            }
            self.credentials
                .unset(&self.token_ref)
                .await
                .map_err(keyring_error)?;
            self.snapshot.clear();
            self.set_session(None, None).await?;
        }
        self.load_models(true).await;
        Ok(())
    }

    /// 当前登录主体本周期的 AI 额度，原样返回服务端的 JSON，由界面校验与展示。
    pub async fn quota(&self) -> Result<Value, RemoteError> {
        self.ftai_api.quota(&self.require_token()?).await
    }

    /// 当前登录主体的一页额度记录，原样返回服务端的 JSON，由界面校验与展示。
    pub async fn credit_records(&self, query: &CreditRecordsQuery) -> Result<Value, RemoteError> {
        self.ftai_api
            .credit_records(&self.require_token()?, query)
            .await
    }

    /// 当前登录主体一段时间内的额度消耗合计，原样返回服务端的 JSON，由界面校验与展示。
    pub async fn credit_overview(&self, query: &CreditOverviewQuery) -> Result<Value, RemoteError> {
        self.ftai_api
            .credit_overview(&self.require_token()?, query)
            .await
    }

    /// 个人与各公司主体的当前套餐，原样返回服务端的 JSON。
    pub async fn subject_plans(&self) -> Result<Value, RemoteError> {
        self.ftai_api.joined_companies(&self.require_token()?).await
    }

    /// 发一条业务埋点，补上登录身份、平台与应用版本。即发即忘：不重试、不排队，失败只记 debug——埋点不得影响业务流程。
    /// 开发/走查态不发出；属性不合规时整条丢弃；等保存的登录恢复完再判断身份，未登录时丢弃。
    pub fn track(&self, event: String, properties: TrackingProperties) {
        if event.trim().is_empty() {
            tracing::debug!("ftai-account: dropped tracking event (empty name)");
            return;
        }
        let Some(properties) = sanitize_tracking_properties(&properties) else {
            tracing::debug!("ftai-account: dropped tracking event {event} (invalid properties)");
            return;
        };
        if !self.tracking_enabled {
            let payload = serde_json::Value::Object(properties);
            tracing::debug!("ftai-account: skipped tracking event {event} (dev mode): {payload}");
            return;
        }
        let account = self.this();
        self.ctx.spawn(async move {
            account.restored().await;
            let Some(token) = account.token() else {
                tracing::debug!("ftai-account: dropped tracking event {event} (signed out)");
                return;
            };
            match account
                .ftai_api
                .track(&token, &event, &properties, account.app_version.as_deref())
                .await
            {
                Ok(true) => {}
                Ok(false) => tracing::debug!("ftai-account: tracking event {event} was rejected"),
                // 不记错误对象：底层错误里可能带着请求地址与请求头
                Err(_) => tracing::debug!("ftai-account: tracking event {event} was not delivered"),
            }
        });
    }
}

#[derive(Deserialize)]
struct SignInParams {
    locale: String,
    theme: String,
}

#[derive(Deserialize)]
struct IdParams {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompanyParams {
    company_id: Option<String>,
}

#[derive(Deserialize)]
struct SignatureParams {
    signature: String,
}

#[derive(Deserialize)]
struct RefreshParams {
    manual: bool,
}

#[derive(Deserialize)]
struct LangParams {
    #[serde(default)]
    lang: String,
}

#[derive(Deserialize)]
struct SubmitCredentialParams {
    value: String,
    #[serde(default)]
    lang: String,
}

#[derive(Deserialize)]
struct TrackParams {
    event: String,
    #[serde(default)]
    properties: TrackingProperties,
}

/// 登记一个请求/应答方法：处理函数拿到账号服务与参数。
/// 轮询一轮设备登录直到有结论。账号服务一时不可达或答得不对就接着轮询，到这一轮过期为止。批准后令牌只给一次：校验它时
/// 账号服务不可达，就留着令牌按同样的间隔重试，不再去取。
async fn poll_device_sign_in(
    account: &Weak<FtaiAccount>,
    id: &str,
    grant: DeviceGrant,
    mut cancelled: oneshot::Receiver<()>,
) -> SignInOutcome {
    let deadline = tokio::time::Instant::now() + grant.expires_in;
    let mut interval = grant.interval;
    let mut token: Option<String> = None;
    loop {
        tokio::select! {
            // 发送端被丢掉：这一轮被取消、被新的一轮顶掉，或插件停用了
            _ = &mut cancelled => return SignInOutcome::Cancelled,
            () = tokio::time::sleep(interval) => {}
        }
        if tokio::time::Instant::now() >= deadline {
            return SignInOutcome::Expired;
        }
        let Some(account) = account.upgrade() else {
            return SignInOutcome::Cancelled;
        };
        let approved = match &token {
            Some(token) => token.clone(),
            None => match account
                .account_api
                .poll_device_login(&grant.device_code)
                .await
            {
                Ok(DevicePoll::Approved(approved)) => token.insert(approved).clone(),
                Ok(DevicePoll::SlowDown(slower)) => {
                    interval = slower;
                    continue;
                }
                Ok(DevicePoll::Denied) => return SignInOutcome::Cancelled,
                Ok(DevicePoll::Expired) => return SignInOutcome::Expired,
                Ok(DevicePoll::Pending) | Err(_) => continue,
            },
        };
        match account.accept_sign_in(id, approved).await {
            TokenVerdict::Accepted => return SignInOutcome::Succeeded,
            TokenVerdict::KeyringFailed => return SignInOutcome::KeyringFailed,
            TokenVerdict::Rejected => return SignInOutcome::Failed,
            TokenVerdict::Unreachable => {}
        }
    }
}

/// 登录校验失败时给用户看哪种结论。浏览器回调不经协议分发，这里就是它的边界。只有服务端明确不认令牌才说令牌无效；
/// 服务端出错、断网时令牌可能是好的。
fn sign_in_verdict(error: RemoteError) -> TokenVerdict {
    let error = error.at_boundary("ftaiAccount.signIn");
    match error.category() {
        Some(ErrorCategory::AuthRejected) | None => TokenVerdict::Rejected,
        Some(ErrorCategory::OsUnavailable | ErrorCategory::Storage) => TokenVerdict::KeyringFailed,
        Some(_) => TokenVerdict::Unreachable,
    }
}

/// 凭据存取失败转成稳定错误码，账号的扩展也用它。凭据索引不能改写的已有自己的码，原样交出去。
pub fn keyring_error(error: anyhow::Error) -> RemoteError {
    let error = RemoteError::from(error);
    if error.category().is_some() {
        return error;
    }
    RemoteError::new("ftai-account/keyring-failed", "credential storage failed")
        .classified(
            ErrorCategory::OsUnavailable,
            &[UserAction::Retry, UserAction::RestartApp],
        )
        .caused_by(error.message)
}

macro_rules! method {
    ($remote:expr, $ctx:expr, $account:expr, $name:literal, |$service:ident, $params:ident: $ty:ty| $body:block) => {{
        let account = $account.clone();
        $remote.call($ctx, $name, move |$params: $ty| {
            let $service = account.clone();
            async move $body
        })?;
    }};
}

fn register_remote(ctx: &Context, account: &Arc<FtaiAccount>) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
    // 账号状态：先推一份当前快照，之后每次变化推一份；快照可能合并连续的多次变化
    let watched = account.clone();
    remote.stream(ctx, "ftaiAccount.watch", move |(): ()| {
        let account = watched.clone();
        let changes = account.changes.subscribe();
        futures::stream::once(async move {
            account.restored().await;
            (account, changes)
        })
        .flat_map(|(account, changes)| {
            futures::stream::unfold(
                (account, changes, true),
                |(account, mut changes, first)| async move {
                    if !first && changes.changed().await.is_err() {
                        return None;
                    }
                    changes.borrow_and_update();
                    Some((
                        Ok::<_, RemoteError>(account.snapshot()),
                        (account, changes, false),
                    ))
                },
            )
        })
        .boxed()
    })?;
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.startSignIn",
        |account, params: SignInParams| {
            account.start_sign_in(&params.locale, &params.theme).await
        }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.startDeviceSignIn",
        |account, _params: ()| { account.start_device_sign_in(None).await }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.cancelSignIn",
        |account, params: IdParams| {
            account.cancel_sign_in(&params.id);
            Ok::<_, RemoteError>(Value::Null)
        }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.switchCompany",
        |account, params: CompanyParams| {
            account.switch_company(params.company_id.as_deref()).await
        }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.updateSignature",
        |account, params: SignatureParams| { account.update_signature(&params.signature).await }
    );
    method!(remote, ctx, account, "ftaiAccount.signOut", |account,
                                                          _params: (
    )| {
        account.sign_out().await
    });
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.refreshModels",
        |account, params: RefreshParams| {
            account.load_models(params.manual).await;
            Ok::<_, RemoteError>(Value::Null)
        }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.checkCredential",
        |account, params: LangParams| { account.cli_check_credential(&params.lang).await }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.submitCredential",
        |account, params: SubmitCredentialParams| {
            account
                .cli_submit_credential(&params.value, &params.lang)
                .await
        }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.statusLines",
        |account, params: LangParams| {
            Ok::<_, RemoteError>(account.cli_status_lines(&params.lang).await)
        }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.quota",
        |account, _params: ()| { account.quota().await }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.creditRecords",
        |account, params: CreditRecordsQuery| { account.credit_records(&params).await }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.creditOverview",
        |account, params: CreditOverviewQuery| { account.credit_overview(&params).await }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.subjectPlans",
        |account, _params: ()| { account.subject_plans().await }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.track",
        |account, params: TrackParams| {
            account.track(params.event, params.properties);
            Ok::<_, RemoteError>(Value::Null)
        }
    );
    // 同意只由本机设置控制。界面不能提交标识、登录状态、附加属性或统计地址。
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.activityEnabled",
        |account, _params: ()| { account.activity.enabled() }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.setActivityEnabled",
        |account, params: activity::Toggle| {
            let enabled = account
                .activity
                .set_enabled(params.enabled, params.first_choice)?;
            if enabled {
                account.observe_login();
            }
            Ok::<_, RemoteError>(enabled)
        }
    );
    method!(
        remote,
        ctx,
        account,
        "ftaiAccount.recordActivity",
        |account, params: activity::Record| {
            Ok::<_, RemoteError>(account.record_activity(params.event).await)
        }
    );
    // 重新读、重新校验保存的令牌，再拉清单
    method!(
        remote,
        ctx,
        account,
        "models.refresh",
        |account, _params: ()| {
            account.reload().await?;
            Ok::<_, RemoteError>(Value::Null)
        }
    );
    // 账号的方法都不对远程控制的控制端放开，只有模型目录的刷新
    remote.open_to_controllers(&["models.refresh"])?;
    Ok(())
}

/// 内部服务 `ftaiConfiguredModels`：给一方插件取配置中心按账号下发的模型。
struct ConfiguredModels(Weak<FtaiAccount>);

impl ftai_ext::FtaiConfiguredModelsApi for ConfiguredModels {
    fn get(
        &self,
        _caller: &ftai_ext::Caller,
        key: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<ftai_ext::ModelRef>>> {
        let account = self.0.upgrade();
        async move {
            Ok(match account {
                Some(account) => account.configured_model(&key).await,
                None => None,
            })
        }
        .boxed()
    }
}

/// 插件：等凭据、模型路由、出网与宿主协议就绪；启动时在后台恢复保存的登录。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("ftai-account", |ctx: Context, config: Config| async move {
        let credentials = ctx
            .get(CREDENTIALS)
            .ok_or_else(|| anyhow::anyhow!("credentials is not provided"))?;
        let network = ctx
            .get(FTAI_NETWORK)
            .ok_or_else(|| anyhow::anyhow!("ftaiNetwork is not provided"))?;
        let (follow, no_redirect) = (network.clone(), network);
        let clients = Clients {
            follow: Arc::new(move || follow.client()),
            no_redirect: Arc::new(move || no_redirect.no_redirect_client()),
        };
        let account = FtaiAccount::new(ctx.clone(), config, credentials, clients)?;
        ctx.provide(FTAI_ACCOUNT, account.clone())?;
        ctx.provide(
            ftai_ext::FTAI_CONFIGURED_MODELS_API,
            Arc::new(ConfiguredModels(Arc::downgrade(&account)))
                as Arc<dyn ftai_ext::FtaiConfiguredModelsApi>,
        )?;
        register_remote(&ctx, &account)?;
        let restoring = account.clone();
        // 恢复登录、拉到模型清单之前，要路由的调用等着（`llm` 服务的第一次加载）；插件停用时随任务一起放下
        let loading = ctx.get(LLM).map(|routes| routes.loading());
        let plugins = ctx.get(PLUGINS);
        ctx.spawn(async move {
            // 等待全部核心插件完成注册（含可选的账号扩展）再恢复登录，避免首次拉取模型时竞态。
            if let Some(plugins) = plugins {
                plugins.all_settled().await;
            }
            let shown = restoring.restore().await.unwrap_or_else(|error| {
                tracing::warn!(
                    "ftai-account: could not restore the saved sign-in ({})",
                    error.message
                );
                false
            });
            drop(loading);
            restoring.restored.send_replace(true);
            // 先给的是上次的清单，换上最新的；登录还没核对上时等核对上再拉
            if shown && !restoring.unverified() {
                restoring.load_models(true).await;
            }
            restoring.keep_verifying().await;
        });
        // 凭据的存放处又能用了：以前存的登录可能还在
        let returning = Arc::downgrade(&account);
        ctx.on::<StoreRestored, _, _>(move |()| {
            let account = returning.upgrade();
            async move {
                if let Some(account) = account
                    && let Err(error) = account.reload().await
                {
                    tracing::warn!(
                        "ftai-account: could not read the saved sign-in again ({})",
                        error.message
                    );
                }
            }
        });
        // 停用时取消进行中的登录（关掉本机回调的监听，或停止设备登录的轮询）
        let disposed = Arc::downgrade(&account);
        ctx.effect(move || {
            if let Some(account) = disposed.upgrade() {
                account.attempt.lock().take();
            }
        });
        Ok(())
    })
    .inject(&[
        CREDENTIALS.name(),
        LLM.name(),
        FTAI_NETWORK.name(),
        REMOTE.name(),
    ])
}

#[cfg(test)]
mod tests {
    use super::base_url_of;

    #[test]
    fn base_url_keeps_the_path_prefix_and_drops_the_rest() {
        for (given, expected) in [
            ("https://account.example.com", "https://account.example.com"),
            (
                "https://account.example.com/",
                "https://account.example.com",
            ),
            (
                "https://account.example.com/accounts",
                "https://account.example.com/accounts",
            ),
            (
                "https://account.example.com/accounts/",
                "https://account.example.com/accounts",
            ),
            (
                "https://account.example.com/accounts?x=1#top",
                "https://account.example.com/accounts",
            ),
            ("http://127.0.0.1:8080/a/b/", "http://127.0.0.1:8080/a/b"),
        ] {
            assert_eq!(base_url_of(given), expected, "{given}");
        }
    }
}

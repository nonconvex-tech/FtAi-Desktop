//! 模型路由服务 `llm`（0.12 的 `ctx.llm.registerAdapter`）：插件注册路由（provider 名与模型清单）与取凭据的方式，
//! Agent 核心按会话选的 provider 与模型找到路由，每次请求向注册方现取地址与凭据。属于架构里的「声明式注册」：
//! 清单存在宿主这边，组装请求与列模型目录时同步读取；只有取凭据是每次请求一次的调用。
//!
//! 注册挂在注册者的作用域上，随它撤销；清单整体替换。注册方还可以给路由定一个默认模型，用户没选过模型时新会话用它。
//! 清单、默认模型或路由集合变了就通知订阅者（界面据此重取模型目录）。
//!
//! 注册方还可以给模型附上展示资料（[`ModelProfile`]），只用于模型选择器。它不放在 `ModelSpec` 上：`ModelSpec` 是发给
//! 第三方的插件契约，而展示资料目前只有账号自带的通道有（服务端下发）。
//!
//! 路由按注册顺序排列，账号自带的通道（[`ModelRoutes::register_leading`]）排在其余路由之前：模型目录与默认模型都按这个顺序。
//!
//! 有的注册方要过一会儿才给出路由（账号自带的通道：先恢复登录，再从服务端拉清单）。它在第一次加载期间拿着
//! [`RouteLoading`]，要路由的调用据此等它（[`ModelRoutes::settled`]，最多 [`SETTLE_TIMEOUT`]），不在冷启动的那几秒里拿到空的
//! 目录或报路由不可用；没有路由时它说明原因（[`ModelRoutes::set_missing`]：未登录、连不上……），调用方据此报错。
//!
//! 模型请求用的 HTTP 客户端也从这里取（[`ModelRoutes::client`]）：出网代理插件在时由它提供、每次请求现取，设置页改了
//! 代理下一次请求就生效；不在时调用方用自己的客户端。
//!
//! TS 插件注册路由时另外以数据给出跨进程答不了的同步查询（重试策略、图片定价，[`RouteExtras`]），可以自带流式实现
//! （[`StreamAdapter`]，[`ModelRoutes::register_adapter`]：插件自己发 HTTP，不经协议层，也没有凭据）。可配置 provider 的目录也在
//! 这里（0.12 的 `llm` 把它与路由放在同一个服务上，变化同样通知订阅者）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use ftai_ext::{
    ApiError, LlmConfigurableProvider, LlmImageRequestPricing, LlmProviderInfo, ModelApi, ModelRef,
    ModelRoute, ModelSpec, ResolvedRetryPolicy, RouteCredentials, RouteDeclaration,
    RouteModelOptions,
};
use ftai_framework::{Context, ServiceKey};
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};
use ts_rs::TS;

use crate::error::{ErrorCode, LlmError, default_retry_policy, resolve_retry_policy};

/// 模型路由服务。名字沿用 0.12 的 `ctx.llm`。
pub const LLM: ServiceKey<ModelRoutes> = ServiceKey::new("llm");

/// 等路由最多等这么久（[`ModelRoutes::settled`]）。冷启动时账号要先恢复登录、再从服务端拉清单，通常几秒；离线时不该一直
/// 卡住调用方，到了就按当时注册了的路由回答。
pub const SETTLE_TIMEOUT: Duration = Duration::from_secs(10);

/// 没有路由的原因：注册方没说明，而它们的第一次加载过了 [`SETTLE_TIMEOUT`] 还没完。
pub const STILL_LOADING: &str = "loading";

/// 取模型请求用的 HTTP 客户端（按当前的出网代理配好）。
pub type ClientSource = Arc<dyn Fn() -> reqwest::Client + Send + Sync>;

/// 模型选择器上的标识，文案由界面按语言翻译。只作提示，不影响选择与排序。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ModelTag {
    Recommended,
    Expensive,
    NotRecommended,
    Beta,
}

/// 模型的一句话说明。两种语言一起给：界面切换语言时不用重新拉取。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct ModelDescription {
    #[serde(rename = "zh-CN")]
    pub zh_cn: String,
    #[serde(rename = "en-US")]
    pub en_us: String,
}

/// Orchestrator 模式里一个角色用的模型：这条路由上的模型 id 与推理强度。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorRole {
    pub model: String,
    pub reasoning_effort: Option<String>,
}

/// 一条路由给 Orchestrator 模式配的一对模型（[`RouteHandle::set_orchestrators`]）。一条路由可以配几对，各是模型清单里的
/// 一项。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorModels {
    /// 这条路由内唯一、稳定的 id：会话记下的是它，改名不影响已有的会话。
    pub id: String,
    /// 模型选择器里显示的名字。
    pub name: String,
    pub planner: OrchestratorRole,
    pub executor: OrchestratorRole,
}

/// 模型选择器展示的资料。只在界面上显示，不进模型上下文，也不写进会话日志。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelProfile {
    pub tags: Vec<ModelTag>,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<ModelDescription>,
    /// 是否接受图片输入；未知时不给。
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub multimodal: Option<bool>,
    /// 上下文窗口；未知时不给。不用 `ModelSpec::context_window`：那里未知时已经填了默认值。
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
}

/// 路由的注册方提供的凭据：每次请求调用一次。取不到时给出 [`LlmError`]（如未登录时 `MISSING_CREDENTIAL`），
/// 这一步按这个错误结束。`api` 是这次请求的协议（模型的 [`ModelSpec::api`]）：同一条路由在不同协议上可以有不同的地址
/// （如一个服务的 OpenAI 兼容接口与 Anthropic 兼容接口），注册方给出这个协议的地址。
pub trait CredentialSource: Send + Sync {
    fn credentials(
        &self,
        provider: &str,
        api: ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>>;

    /// 固定目的地的路由提供禁用重定向的客户端；普通路由沿用宿主出网设置。
    fn client(&self) -> Option<reqwest::Client> {
        None
    }

    /// HTTP 和流内失败都通知发起请求的那一代，不反查当前账号。
    fn on_failure(&self, _error: &LlmError) {}
}

/// 自带流式实现的路由（TS 插件的 `registerAdapter`）：一次请求逐条给出 v4 的 StreamChunk；丢掉流即取消。`request` 是序列化的
/// `LlmStreamRequest`。形状由调用方（Agent 核心）核对。
pub trait StreamAdapter: Send + Sync {
    fn stream(
        &self,
        request: serde_json::Value,
    ) -> BoxStream<'static, anyhow::Result<serde_json::Value>>;
}

/// 路由的注册方另外给出的、读的时候不能回去问它的东西。
pub struct RouteExtras {
    pub retry_policy: ResolvedRetryPolicy,
    pub models: std::collections::BTreeMap<String, RouteModelOptions>,
    pub adapter: Option<Arc<dyn StreamAdapter>>,
}

impl Default for RouteExtras {
    fn default() -> RouteExtras {
        RouteExtras {
            retry_policy: default_retry_policy(),
            models: Default::default(),
            adapter: None,
        }
    }
}

/// 自带流式实现的路由没有凭据：请求都走适配器。
struct NoCredentials;

impl CredentialSource for NoCredentials {
    fn credentials(
        &self,
        provider: &str,
        _api: ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let provider = provider.to_owned();
        Box::pin(async move {
            Err(LlmError::new(
                ErrorCode::Unsupported,
                format!("route \"{provider}\" streams through its own adapter"),
            ))
        })
    }
}

struct Entry {
    id: u64,
    /// 同一次 `registerAdapter` 注册的路由：一起撤销、一起替换。
    group: Option<u64>,
    route: ModelRoute,
    extras: Arc<RouteExtras>,
    /// 账号自带的通道，排在其余路由之前（[`ModelRoutes::register_leading`]）。
    leading: bool,
    /// 仅可由本机桌面显式选用。不能放进可由外部插件声明的 ModelRoute。
    subscription: bool,
    /// 注册方给这条路由定的默认模型（[`RouteHandle::set_default_model`]）。
    default_model: Option<String>,
    /// 模型的展示资料，按模型 id（[`RouteHandle::set_profiles`]）。
    profiles: HashMap<String, ModelProfile>,
    /// Orchestrator 模式用的几对模型（[`RouteHandle::set_orchestrators`]），按配置的顺序。
    orchestrators: Vec<OrchestratorModels>,
    source: Arc<dyn CredentialSource>,
}

#[derive(Default)]
struct State {
    next: u64,
    /// 账号自带的通道在前，前后两段各按注册顺序；模型目录也按这个顺序列出。
    entries: Vec<Entry>,
    /// 可配置 provider 的目录，按声明的顺序：注册号与条目。
    directory: Vec<(u64, LlmConfigurableProvider)>,
    watchers: Vec<mpsc::UnboundedSender<()>>,
    /// 出网客户端的来源与它的注册号（撤销时只撤自己那一份）。
    client: Option<(u64, ClientSource)>,
    /// 注册方说明的没有路由的原因，按 provider（[`ModelRoutes::set_missing`]）。
    missing: HashMap<String, String>,
}

#[derive(Default)]
pub struct ModelRoutes {
    state: Mutex<State>,
    /// 还在第一次加载的注册方个数（[`RouteLoading`]）。
    loading: watch::Sender<usize>,
}

/// 一个注册方的第一次加载（[`ModelRoutes::loading`]）：拿着它期间要路由的调用会等（[`ModelRoutes::settled`]）。加载有了结论
/// （不论拉没拉到路由）就放下；注册方撤销时随它放下。
pub struct RouteLoading {
    routes: Weak<ModelRoutes>,
}

impl Drop for RouteLoading {
    fn drop(&mut self) {
        if let Some(routes) = self.routes.upgrade() {
            routes
                .loading
                .send_modify(|loading| *loading = loading.saturating_sub(1));
        }
    }
}

/// 选中的模型与它所在路由的凭据来源。
#[derive(Clone)]
pub struct Resolved {
    pub provider: String,
    pub model: ModelSpec,
    pub source: Arc<dyn CredentialSource>,
    pub extras: Arc<RouteExtras>,
    subscription_id: Option<u64>,
}

impl Resolved {
    pub fn is_subscription(&self) -> bool {
        self.subscription_id.is_some()
    }

    pub fn same_subscription(&self, other: &Self) -> bool {
        self.is_subscription()
            && self.subscription_id == other.subscription_id
            && self.provider == other.provider
            && self.model.id == other.model.id
            && self.model.api == other.model.api
            && Arc::ptr_eq(&self.source, &other.source)
    }

    /// 受限请求必须有来源指定的出网客户端，不能在缺失时退回可跟随重定向的全局客户端。
    pub fn client(
        &self,
        default: impl FnOnce() -> reqwest::Client,
    ) -> Result<reqwest::Client, LlmError> {
        match self.source.client() {
            Some(client) => Ok(client),
            None if self.is_subscription() => Err(LlmError::unrecoverable(
                ErrorCode::MissingCredential,
                "restricted route has no dedicated client",
            )),
            None => Ok(default()),
        }
    }

    /// 两种失败入口只通知本次请求的凭据来源，不把凭据、地址或 HTTP 请求交给监听者。
    pub async fn stream(
        &self,
        routes: &ModelRoutes,
        http: &reqwest::Client,
        credentials: &RouteCredentials,
        request: &crate::Request,
    ) -> Result<BoxStream<'static, Result<crate::StreamEvent, LlmError>>, LlmError> {
        use futures::StreamExt;
        // 取凭据可能等待刷新。返回时再检查一次，期间若切号、撤销、模型下架或请求被替换，旧请求不能发出。
        if self.is_subscription()
            && (request.model.api != self.model.api
                || routes
                    .resolve_task(&request.provider, &request.model.id, Some(self))
                    .is_none())
        {
            return Err(LlmError::unrecoverable(
                ErrorCode::ModelUnavailable,
                "model authorization changed",
            ));
        }
        let source = self.source.clone();
        let events = crate::stream(http, credentials, request)
            .await
            .inspect_err(|error| source.on_failure(error))?;
        Ok(events
            .inspect(move |event| {
                if let Err(error) = event {
                    source.on_failure(error);
                }
            })
            .boxed())
    }
}

/// 一条已注册的路由；用它整体替换模型清单、设默认模型。路由本身随注册时的作用域撤销。
pub struct RouteHandle {
    routes: Weak<ModelRoutes>,
    id: u64,
}

impl RouteHandle {
    pub fn replace(&self, models: Vec<ModelSpec>) {
        self.update(|entry| {
            entry.route.models = models;
            true
        });
    }

    /// 切号、撤销或刷新时一次发布清单和凭据来源。锁外释放旧来源，避免其析构重入路由表。
    pub fn replace_subscription(&self, models: Vec<ModelSpec>, source: Arc<dyn CredentialSource>) {
        let mut old = None;
        self.update(|entry| {
            if !entry.subscription {
                return false;
            }
            entry.route.models = models;
            old = Some(std::mem::replace(&mut entry.source, source));
            true
        });
        drop(old);
    }

    /// 这条路由的默认模型；None 表示不给。没变时不通知订阅者。
    pub fn set_default_model(&self, model: Option<String>) {
        self.update(|entry| {
            let changed = entry.default_model != model;
            entry.default_model = model;
            changed
        });
    }

    /// 这条路由给 Orchestrator 模式配的几对模型，整体替换；空表示这条路由不提供这个模式。没变时不通知订阅者。
    pub fn set_orchestrators(&self, models: Vec<OrchestratorModels>) {
        self.update(|entry| {
            let changed = entry.orchestrators != models;
            entry.orchestrators = models;
            changed
        });
    }

    /// 这条路由上模型的展示资料，整体替换；没变时不通知订阅者。
    pub fn set_profiles(&self, profiles: HashMap<String, ModelProfile>) {
        self.update(|entry| {
            let changed = entry.profiles != profiles;
            entry.profiles = profiles;
            changed
        });
    }

    /// 改这条路由；`change` 返回改动了才通知订阅者。
    fn update(&self, change: impl FnOnce(&mut Entry) -> bool) {
        let Some(routes) = self.routes.upgrade() else {
            return;
        };
        let mut state = routes.state.lock().unwrap();
        if let Some(entry) = state.entries.iter_mut().find(|entry| entry.id == self.id)
            && change(entry)
        {
            ModelRoutes::notify(&mut state);
        }
    }
}

/// 一项 `registerAdapter` 注册；用它整体替换路由，适配器不变。路由本身随注册时的作用域撤销。
pub struct AdapterHandle {
    routes: Weak<ModelRoutes>,
    group: u64,
    adapter: Arc<dyn StreamAdapter>,
}

impl AdapterHandle {
    /// 整体替换这项注册的路由。先校验全部（同 0.12 的 prepareRoutes），不过时原样不动；替换在一次持锁里完成，读的一方看不到中间状态。
    pub fn replace(&self, routes: Vec<RouteDeclaration>) -> anyhow::Result<()> {
        let Some(service) = self.routes.upgrade() else {
            return Err(ApiError::new("REGISTRATION_DISPOSED", "the model routes are gone").into());
        };
        let declarations = routes
            .into_iter()
            .map(|declaration| declared(declaration, Some(self.adapter.clone())))
            .collect::<Result<Vec<_>, _>>()?;
        let mut state = service.state.lock().unwrap();
        let mut seen = std::collections::HashSet::new();
        for (route, _) in &declarations {
            let taken = state.entries.iter().any(|entry| {
                entry.route.provider == route.provider && entry.group != Some(self.group)
            });
            if taken || !seen.insert(route.provider.clone()) {
                return Err(ApiError::new(
                    "DUPLICATE_ADAPTER",
                    format!(
                        "an adapter for provider \"{}\" is already registered",
                        route.provider
                    ),
                )
                .into());
            }
        }
        let removed: Vec<Entry> = {
            let (removed, kept) = std::mem::take(&mut state.entries)
                .into_iter()
                .partition(|entry| entry.group == Some(self.group));
            state.entries = kept;
            removed
        };
        for (route, extras) in declarations {
            let id = state.next;
            state.next += 1;
            state.entries.push(Entry {
                id,
                group: Some(self.group),
                route,
                extras: Arc::new(extras),
                leading: false,
                subscription: false,
                default_model: None,
                profiles: HashMap::new(),
                orchestrators: Vec::new(),
                source: Arc::new(NoCredentials),
            });
        }
        ModelRoutes::notify(&mut state);
        drop(state);
        drop(removed);
        Ok(())
    }
}

/// 一项可配置 provider 的声明；用它整体替换条目。条目随注册时的作用域撤销。
pub struct DirectoryHandle {
    routes: Weak<ModelRoutes>,
    id: u64,
}

impl DirectoryHandle {
    /// 整体替换这项声明。先校验全部，不过时原样不动（同 0.12）；可以换成空的。
    pub fn replace(&self, entries: Vec<LlmConfigurableProvider>) -> anyhow::Result<()> {
        let Some(service) = self.routes.upgrade() else {
            return Err(ApiError::new("REGISTRATION_DISPOSED", "the model routes are gone").into());
        };
        let mut state = service.state.lock().unwrap();
        let mut seen = std::collections::HashSet::new();
        for entry in &entries {
            if entry.provider.is_empty()
                || entry.display_name.is_empty()
                || entry.settings_ns.is_empty()
            {
                return Err(ApiError::new(
                    "INVALID_DIRECTORY",
                    "configurable providers need a non-empty provider, displayName, and settingsNs",
                )
                .into());
            }
            if entry.settings_path.iter().any(String::is_empty) {
                return Err(ApiError::new(
                    "INVALID_DIRECTORY",
                    format!(
                        "configurable provider \"{}\" has an empty settingsPath segment",
                        entry.provider
                    ),
                )
                .into());
            }
            let taken = state
                .directory
                .iter()
                .any(|(owner, held)| *owner != self.id && held.provider == entry.provider);
            if taken || !seen.insert(entry.provider.clone()) {
                return Err(ApiError::new(
                    "DUPLICATE_DIRECTORY",
                    format!(
                        "configurable provider \"{}\" is already declared",
                        entry.provider
                    ),
                )
                .into());
            }
        }
        state.directory.retain(|(owner, _)| *owner != self.id);
        let id = self.id;
        state
            .directory
            .extend(entries.into_iter().map(|entry| (id, entry)));
        ModelRoutes::notify(&mut state);
        Ok(())
    }
}

/// 把插件给的声明分成路由与它的声明，核对类型表达不了的要求。
fn declared(
    declaration: RouteDeclaration,
    adapter: Option<Arc<dyn StreamAdapter>>,
) -> Result<(ModelRoute, RouteExtras), ApiError> {
    let invalid = |message: String| ApiError::new("INVALID_ADAPTER", message);
    let RouteDeclaration {
        route,
        retry_policy,
        model_options,
    } = declaration;
    if route.provider.is_empty() || route.display_name.is_empty() {
        return Err(invalid(
            "a route needs a non-empty provider and displayName".to_owned(),
        ));
    }
    let retry_policy = resolve_retry_policy(retry_policy.as_ref())
        .map_err(|error| invalid(format!("route \"{}\": {error}", route.provider)))?;
    let models = model_options.unwrap_or_default();
    if models.values().any(|options| {
        options
            .image_pricing
            .as_ref()
            .and_then(|pricing| pricing.pixels_per_token)
            == Some(0)
    }) {
        return Err(invalid(format!(
            "route \"{}\": pixelsPerToken must be positive",
            route.provider
        )));
    }
    Ok((
        route,
        RouteExtras {
            retry_policy,
            models,
            adapter,
        },
    ))
}

impl ModelRoutes {
    fn notify(state: &mut State) {
        state.watchers.retain(|watcher| watcher.send(()).is_ok());
    }

    /// 开始第一次加载：放下返回值之前，[`Self::settled`] 等着它。
    pub fn loading(self: &Arc<Self>) -> RouteLoading {
        self.loading.send_modify(|loading| *loading += 1);
        RouteLoading {
            routes: Arc::downgrade(self),
        }
    }

    /// 等到没有注册方还在第一次加载，最多 [`SETTLE_TIMEOUT`]；本来就没有在加载的立刻返回。
    pub async fn settled(&self) {
        self.settled_within(SETTLE_TIMEOUT).await;
    }

    async fn settled_within(&self, limit: Duration) {
        let mut loading = self.loading.subscribe();
        let _ = tokio::time::timeout(limit, loading.wait_for(|loading| *loading == 0)).await;
    }

    /// 注册方说明某个 provider 为什么没有路由（稳定的原因码，如 `signed-out`，由显示的一方翻译）；None 撤回说明。有路由时不看它。
    pub fn set_missing(&self, provider: &str, reason: Option<&str>) {
        let mut state = self.state.lock().unwrap();
        match reason {
            Some(reason) => {
                state.missing.insert(provider.to_owned(), reason.to_owned());
            }
            None => {
                state.missing.remove(provider);
            }
        }
    }

    /// 没有这个 provider 的路由时的原因：注册方说明过的；没说明而还有注册方在第一次加载时是 [`STILL_LOADING`]；有路由或
    /// 都不是时为 None。
    pub fn missing(&self, provider: &str) -> Option<String> {
        let state = self.state.lock().unwrap();
        if state
            .entries
            .iter()
            .any(|entry| entry.route.provider == provider)
        {
            return None;
        }
        state
            .missing
            .get(provider)
            .cloned()
            .or_else(|| (*self.loading.borrow() > 0).then(|| STILL_LOADING.to_owned()))
    }

    /// 注册一条路由，排在已注册的路由之后。provider 名已被占用时拒绝（先注册的优先，同 0.12）。
    pub fn register(
        self: &Arc<Self>,
        ctx: &Context,
        route: ModelRoute,
        source: Arc<dyn CredentialSource>,
    ) -> anyhow::Result<RouteHandle> {
        self.insert(ctx, route, source, Arc::default(), false, false)
    }

    /// 只接受核心插件注册。空清单仍占用 provider 名，退出时不用先撤销再注册，避免同名路由接管。
    pub fn register_subscription(
        self: &Arc<Self>,
        ctx: &Context,
        route: ModelRoute,
        source: Arc<dyn CredentialSource>,
    ) -> anyhow::Result<RouteHandle> {
        self.insert(ctx, route, source, Arc::default(), false, true)
    }

    /// 注册一条带声明的路由（TS 插件的 `registerRoute`）。声明不合要求时拒绝（`INVALID_ADAPTER`）。
    pub fn register_declared(
        self: &Arc<Self>,
        ctx: &Context,
        declaration: RouteDeclaration,
        source: Arc<dyn CredentialSource>,
    ) -> anyhow::Result<RouteHandle> {
        let (route, extras) = declared(declaration, None)?;
        self.insert(ctx, route, source, Arc::new(extras), false, false)
    }

    /// 注册一条账号自带的托管通道，排在其余路由之前（同 0.12）。这类通道要等登录、拉回模型清单才注册，
    /// 比启动时就注册的第三方提供方晚，第三方提供方每次保存又整体重新注册；只按注册顺序，它们的先后会随这些时机变。
    pub fn register_leading(
        self: &Arc<Self>,
        ctx: &Context,
        route: ModelRoute,
        source: Arc<dyn CredentialSource>,
    ) -> anyhow::Result<RouteHandle> {
        self.insert(ctx, route, source, Arc::default(), true, false)
    }

    fn insert(
        self: &Arc<Self>,
        ctx: &Context,
        route: ModelRoute,
        source: Arc<dyn CredentialSource>,
        extras: Arc<RouteExtras>,
        leading: bool,
        subscription: bool,
    ) -> anyhow::Result<RouteHandle> {
        let id = {
            let mut state = self.state.lock().unwrap();
            anyhow::ensure!(
                !state
                    .entries
                    .iter()
                    .any(|entry| entry.route.provider == route.provider),
                "model route `{}` is already registered",
                route.provider
            );
            let id = state.next;
            state.next += 1;
            // 账号自带的通道接在同类的最后一条之后，其余的接在末尾
            let position = if leading {
                state
                    .entries
                    .iter()
                    .take_while(|entry| entry.leading)
                    .count()
            } else {
                state.entries.len()
            };
            state.entries.insert(
                position,
                Entry {
                    id,
                    group: None,
                    route,
                    extras,
                    leading,
                    subscription,
                    default_model: None,
                    profiles: HashMap::new(),
                    orchestrators: Vec::new(),
                    source,
                },
            );
            ModelRoutes::notify(&mut state);
            id
        };
        let routes = Arc::downgrade(self);
        ctx.effect(move || {
            let Some(routes) = routes.upgrade() else {
                return;
            };
            let removed = {
                let mut state = routes.state.lock().unwrap();
                let position = state.entries.iter().position(|entry| entry.id == id);
                let removed = position.map(|position| state.entries.remove(position));
                ModelRoutes::notify(&mut state);
                removed
            };
            // 凭据来源可能持有注册方的资源，出锁后再释放
            drop(removed);
        });
        Ok(RouteHandle {
            routes: Arc::downgrade(self),
            id,
        })
    }

    /// 注册自带流式实现的路由（TS 插件的 `registerAdapter`），全部成功或全部不注册：空的、字段不对是 `INVALID_ADAPTER`，provider
    /// 已被占用是 `DUPLICATE_ADAPTER`。随 `ctx` 撤销。
    pub fn register_adapter(
        self: &Arc<Self>,
        ctx: &Context,
        routes: Vec<RouteDeclaration>,
        adapter: Arc<dyn StreamAdapter>,
    ) -> anyhow::Result<AdapterHandle> {
        if routes.is_empty() {
            return Err(ApiError::new(
                "INVALID_ADAPTER",
                "an adapter must register at least one route",
            )
            .into());
        }
        let group = {
            let mut state = self.state.lock().unwrap();
            let group = state.next;
            state.next += 1;
            group
        };
        let handle = AdapterHandle {
            routes: Arc::downgrade(self),
            group,
            adapter,
        };
        handle.replace(routes)?;
        let routes = Arc::downgrade(self);
        ctx.effect(move || {
            let Some(routes) = routes.upgrade() else {
                return;
            };
            let removed: Vec<Entry> = {
                let mut state = routes.state.lock().unwrap();
                let (removed, kept) = std::mem::take(&mut state.entries)
                    .into_iter()
                    .partition(|entry| entry.group == Some(group));
                state.entries = kept;
                ModelRoutes::notify(&mut state);
                removed
            };
            // 适配器持有注册方的资源，出锁后再释放
            drop(removed);
        });
        Ok(handle)
    }

    /// 声明可配置的 provider（TS 插件的 `registerConfigurableProviders`），全部成功或全部不声明：空的、字段不对是 `INVALID_DIRECTORY`，
    /// 已被声明是 `DUPLICATE_DIRECTORY`。随 `ctx` 撤销。
    pub fn register_directory(
        self: &Arc<Self>,
        ctx: &Context,
        entries: Vec<LlmConfigurableProvider>,
    ) -> anyhow::Result<DirectoryHandle> {
        if entries.is_empty() {
            return Err(ApiError::new(
                "INVALID_DIRECTORY",
                "a configurable-provider registration must declare at least one provider",
            )
            .into());
        }
        let id = {
            let mut state = self.state.lock().unwrap();
            let id = state.next;
            state.next += 1;
            id
        };
        let handle = DirectoryHandle {
            routes: Arc::downgrade(self),
            id,
        };
        handle.replace(entries)?;
        let routes = Arc::downgrade(self);
        ctx.effect(move || {
            if let Some(routes) = routes.upgrade() {
                let mut state = routes.state.lock().unwrap();
                state.directory.retain(|(owner, _)| *owner != id);
                ModelRoutes::notify(&mut state);
            }
        });
        Ok(handle)
    }

    /// 可配置 provider 的目录，按声明的顺序。
    pub fn directory(&self) -> Vec<LlmConfigurableProvider> {
        self.state
            .lock()
            .unwrap()
            .directory
            .iter()
            .map(|(_, entry)| entry.clone())
            .collect()
    }

    /// 让模型请求经 `source` 取客户端；随 `ctx` 撤销。后提供的替换先提供的。
    pub fn use_client(self: &Arc<Self>, ctx: &Context, source: ClientSource) {
        let id = {
            let mut state = self.state.lock().unwrap();
            let id = state.next;
            state.next += 1;
            state.client = Some((id, source));
            id
        };
        let routes = Arc::downgrade(self);
        ctx.effect(move || {
            if let Some(routes) = routes.upgrade() {
                let mut state = routes.state.lock().unwrap();
                if state
                    .client
                    .as_ref()
                    .is_some_and(|(current, _)| *current == id)
                {
                    state.client = None;
                }
            }
        });
    }

    /// 当前的出网客户端；没有提供方时为 None。
    pub fn client(&self) -> Option<reqwest::Client> {
        let source = self
            .state
            .lock()
            .unwrap()
            .client
            .as_ref()
            .map(|(_, source)| source.clone());
        source.map(|source| source())
    }

    /// 默认视图同时服务于后台、第三方插件和远控，不能暴露需要桌面用户主动选择的路由。
    pub fn routes(&self) -> Vec<ModelRoute> {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .filter(|entry| !entry.subscription)
            .map(|entry| entry.route.clone())
            .collect()
    }

    /// 仅供桌面选择器读取；标记与清单在同一把锁下取得，不接受客户端自报的路由类别。
    pub fn desktop_routes(&self) -> Vec<(ModelRoute, bool)> {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .map(|entry| (entry.route.clone(), entry.subscription))
            .collect()
    }

    pub fn is_subscription(&self, provider: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .any(|e| e.subscription && e.route.provider == provider)
    }

    /// 全部路由的名字，顺序同 [`ModelRoutes::routes`]。
    pub fn providers(&self) -> Vec<LlmProviderInfo> {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .filter(|entry| !entry.subscription)
            .map(|entry| LlmProviderInfo {
                id: entry.route.provider.clone(),
                name: entry.route.display_name.clone(),
            })
            .collect()
    }

    /// 一条路由的模型清单；没有这条路由时为 None。
    pub fn models(&self, provider: &str) -> Option<Vec<ModelSpec>> {
        let state = self.state.lock().unwrap();
        let entry = state
            .entries
            .iter()
            .find(|entry| !entry.subscription && entry.route.provider == provider)?;
        Some(entry.route.models.clone())
    }

    /// 一条路由的声明；没有这条路由时为 None。
    pub fn extras(&self, provider: &str) -> Option<Arc<RouteExtras>> {
        let state = self.state.lock().unwrap();
        let entry = state
            .entries
            .iter()
            .find(|entry| !entry.subscription && entry.route.provider == provider)?;
        Some(entry.extras.clone())
    }

    /// 路由给这个模型声明的图片定价；没有这条路由或没有声明时为 None（0.12 的 `imageRequestPricing`：卸下了的路由不报错）。
    pub fn image_pricing(&self, provider: &str, model: &str) -> Option<LlmImageRequestPricing> {
        self.extras(provider)?
            .models
            .get(model)?
            .image_pricing
            .clone()
    }

    /// 用户没选过模型时新会话用的模型：按上面的顺序第一条定了默认模型的路由给的。不核对它在不在清单里，
    /// 由读的一方与目录对照。
    pub fn default_model(&self) -> Option<ModelRef> {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .filter(|entry| !entry.subscription)
            .find_map(|entry| {
                entry.default_model.as_ref().map(|model| ModelRef {
                    provider: entry.route.provider.clone(),
                    model: model.clone(),
                })
            })
    }

    /// 这条路由给 Orchestrator 模式配的几对模型，按配置的顺序；没配或没有这条路由时为空。
    pub fn orchestrators(&self, provider: &str) -> Vec<OrchestratorModels> {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .find(|entry| !entry.subscription && entry.route.provider == provider)
            .map(|entry| entry.orchestrators.clone())
            .unwrap_or_default()
    }

    /// 某个模型的展示资料；注册方没给时为 None。
    pub fn profile(&self, provider: &str, model: &str) -> Option<ModelProfile> {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .find(|entry| !entry.subscription && entry.route.provider == provider)?
            .profiles
            .get(model)
            .cloned()
    }

    /// 工具投影和历史计量只查既定模型是否收图，不授予路由、凭据或通用生成能力。
    pub fn accepts_images(&self, provider: &str, model: &str) -> Option<bool> {
        let state = self.state.lock().unwrap();
        let entry = state
            .entries
            .iter()
            .find(|entry| entry.route.provider == provider)?;
        entry
            .route
            .models
            .iter()
            .find(|spec| spec.id == model && (!entry.subscription || !spec.hidden))
            .map(|spec| spec.images)
    }

    /// 按 provider 与模型 id 找到模型（目录里藏起来的也能按 id 找到）。
    pub fn resolve(&self, provider: &str, model: &str) -> Option<Resolved> {
        self.resolve_for(provider, model, false)
    }

    /// 只有已核实来源的桌面用户请求可以取得订阅凭据来源，隐藏模型不在授权范围内。
    pub fn subscription(&self, provider: &str, model: &str) -> Option<Resolved> {
        self.resolve_for(provider, model, true)
    }

    fn resolve_for(&self, provider: &str, model: &str, subscription: bool) -> Option<Resolved> {
        let state = self.state.lock().unwrap();
        let entry = state
            .entries
            .iter()
            .find(|entry| entry.subscription == subscription && entry.route.provider == provider)?;
        let spec = entry
            .route
            .models
            .iter()
            .find(|spec| spec.id == model && (!subscription || !spec.hidden))?;
        Some(Resolved {
            provider: provider.to_owned(),
            model: spec.clone(),
            source: entry.source.clone(),
            extras: entry.extras.clone(),
            subscription_id: subscription.then_some(entry.id),
        })
    }

    /// 重试、工具后续步和摘要只能复用原任务的授权。重新核对路由与可用范围，但绝不取下一代账号的凭据。
    pub fn resolve_task(
        &self,
        provider: &str,
        model: &str,
        pinned: Option<&Resolved>,
    ) -> Option<Resolved> {
        let Some(pinned) = pinned else {
            return self.resolve(provider, model);
        };
        if pinned.provider != provider || pinned.model.id != model {
            return None;
        }
        let current = self.subscription(provider, model)?;
        current.same_subscription(pinned).then(|| pinned.clone())
    }

    /// 这个 provider 有没有注册（区分「路由不可用」与「模型不在清单里」）。
    pub fn has_provider(&self, provider: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .any(|entry| !entry.subscription && entry.route.provider == provider)
    }

    /// 订阅路由与清单的变化。
    pub fn watch(&self) -> mpsc::UnboundedReceiver<()> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.state.lock().unwrap().watchers.push(sender);
        receiver
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_ext::ModelApi;
    use ftai_framework::App;
    use futures::FutureExt;

    struct Fixed;
    impl CredentialSource for Fixed {
        fn credentials(
            &self,
            _provider: &str,
            _api: ModelApi,
        ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
            async {
                Ok(RouteCredentials {
                    base_url: "http://gateway".into(),
                    api_key: None,
                    headers: Default::default(),
                })
            }
            .boxed()
        }
    }

    fn spec(id: &str, hidden: bool) -> ModelSpec {
        ModelSpec {
            id: id.into(),
            name: id.into(),
            api: ModelApi::OpenaiResponses,
            context_window: 1000,
            max_output_tokens: 100,
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
            images: false,
            hidden,
            reserve_output: false,
            verbosity: None,
            compat: None,
        }
    }

    fn route(provider: &str, models: Vec<ModelSpec>) -> ModelRoute {
        ModelRoute {
            provider: provider.into(),
            display_name: provider.into(),
            models,
        }
    }

    #[test]
    fn subscriptions_are_never_defaults_or_generic_routes_and_are_pinned_to_the_owner() {
        let app = App::new();
        let owner = app.context().child("owner");
        let routes = Arc::new(ModelRoutes::default());
        let old: Arc<dyn CredentialSource> = Arc::new(Fixed);
        let mut visible = spec("shared", false);
        visible.images = true;
        let handle = routes
            .register_subscription(
                &owner,
                route("local", vec![visible.clone(), spec("hidden", true)]),
                old.clone(),
            )
            .unwrap();
        handle.set_default_model(Some("shared".into()));
        assert!(routes.routes().is_empty());
        assert!(routes.providers().is_empty());
        assert!(routes.models("local").is_none());
        assert!(routes.extras("local").is_none());
        assert!(routes.default_model().is_none());
        assert!(!routes.has_provider("local"));
        assert!(routes.resolve("local", "shared").is_none());
        assert!(routes.subscription("local", "hidden").is_none());
        assert_eq!(routes.accepts_images("local", "shared"), Some(true));
        let pinned = routes.subscription("local", "shared").unwrap();
        assert!(pinned.client(reqwest::Client::new).is_err());
        let resolve = || routes.resolve_task("local", "shared", Some(&pinned));
        handle.replace_subscription(vec![visible.clone()], old.clone());
        assert!(resolve().is_some());
        assert!(
            routes
                .resolve_task("local", "hidden", Some(&pinned))
                .is_none()
        );
        routes
            .register(
                app.context(),
                route("ordinary", vec![visible.clone()]),
                Arc::new(Fixed),
            )
            .unwrap();
        assert!(
            routes
                .resolve_task("ordinary", "shared", Some(&pinned))
                .is_none()
        );
        assert!(routes.resolve("ordinary", "shared").is_some());
        handle.replace_subscription(vec![visible.clone()], Arc::new(Fixed));
        assert!(resolve().is_none());
        assert!(routes.subscription("local", "shared").is_some());
        handle.replace_subscription(vec![], old.clone());
        assert!(resolve().is_none());
        owner.dispose();
        routes
            .register_subscription(app.context(), route("local", vec![visible]), old)
            .unwrap();
        assert!(resolve().is_none());
    }

    struct NoStream;
    impl StreamAdapter for NoStream {
        fn stream(
            &self,
            _request: serde_json::Value,
        ) -> BoxStream<'static, anyhow::Result<serde_json::Value>> {
            Box::pin(futures::stream::empty())
        }
    }

    fn code(error: anyhow::Error) -> &'static str {
        error.downcast::<ApiError>().unwrap().code
    }

    fn entry(provider: &str) -> LlmConfigurableProvider {
        LlmConfigurableProvider {
            provider: provider.into(),
            display_name: provider.into(),
            settings_ns: "ns".into(),
            settings_path: Vec::new(),
            declared: None,
            error: None,
        }
    }

    #[test]
    fn adapter_routes_replace_atomically_and_follow_the_scope() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let other = app.context().child("other");
        routes
            .register(
                &other,
                route("taken", vec![spec("m", false)]),
                Arc::new(Fixed),
            )
            .unwrap();
        let plugin = app.context().child("plugin");
        let declared =
            |provider: &str| RouteDeclaration::from(route(provider, vec![spec("m", false)]));
        assert_eq!(
            code(
                routes
                    .register_adapter(&plugin, Vec::new(), Arc::new(NoStream))
                    .err()
                    .unwrap()
            ),
            "INVALID_ADAPTER"
        );
        assert_eq!(
            code(
                routes
                    .register_adapter(&plugin, vec![declared("taken")], Arc::new(NoStream))
                    .err()
                    .unwrap()
            ),
            "DUPLICATE_ADAPTER"
        );
        let handle = routes
            .register_adapter(
                &plugin,
                vec![declared("a"), declared("b")],
                Arc::new(NoStream),
            )
            .unwrap();
        assert!(routes.resolve("a", "m").unwrap().extras.adapter.is_some());
        let mut changes = routes.watch();

        // 校验不过时原样不动，不通知
        for invalid in [
            vec![declared("c"), declared("taken")],
            vec![declared("c"), declared("c")],
        ] {
            assert_eq!(
                code(handle.replace(invalid).unwrap_err()),
                "DUPLICATE_ADAPTER"
            );
        }
        assert!(changes.try_recv().is_err());
        assert!(routes.has_provider("a") && routes.has_provider("b") && !routes.has_provider("c"));

        // 留着自己占着的名字；可以换成空的
        handle.replace(vec![declared("b"), declared("c")]).unwrap();
        assert!(changes.try_recv().is_ok());
        assert!(!routes.has_provider("a") && routes.has_provider("b") && routes.has_provider("c"));
        handle.replace(Vec::new()).unwrap();
        assert!(!routes.has_provider("b"));
        handle.replace(vec![declared("a")]).unwrap();

        plugin.dispose();
        assert!(!routes.has_provider("a"));
        assert!(routes.has_provider("taken"));
    }

    #[test]
    fn declarations_carry_the_answers_of_synchronous_queries() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let plugin = app.context().child("plugin");
        routes
            .register_declared(
                &plugin,
                RouteDeclaration {
                    route: route("a", vec![spec("m", false)]),
                    retry_policy: Some(ftai_ext::RetryPolicyConfig {
                        mode: ftai_ext::RetryMode::Normal,
                        max_retries: Some(1),
                        retryable_codes: None,
                        backoff: None,
                    }),
                    model_options: Some(
                        [(
                            "m".to_owned(),
                            RouteModelOptions {
                                description: None,
                                image_pricing: Some(LlmImageRequestPricing {
                                    base_tokens: 1,
                                    pixels_per_token: Some(10),
                                    max_tokens: Some(5),
                                }),
                            },
                        )]
                        .into(),
                    ),
                },
                Arc::new(Fixed),
            )
            .unwrap();
        assert_eq!(routes.extras("a").unwrap().retry_policy.max_retries, 1);
        let pricing = routes.image_pricing("a", "m").unwrap();
        // 1 + ⌈30 ÷ 10⌉，不超过上限
        assert_eq!(pricing.visual_tokens(5, 6), 4);
        assert_eq!(pricing.visual_tokens(100, 100), 5);
        assert_eq!(routes.image_pricing("a", "other"), None);
        assert_eq!(routes.image_pricing("gone", "m"), None);
        // 没有声明的路由是默认策略
        routes
            .register(&plugin, route("b", Vec::new()), Arc::new(Fixed))
            .unwrap();
        assert_eq!(
            routes.extras("b").unwrap().retry_policy,
            default_retry_policy()
        );
        // 声明不合要求时不注册
        let invalid = RouteDeclaration {
            route: route("c", Vec::new()),
            retry_policy: Some(ftai_ext::RetryPolicyConfig {
                mode: ftai_ext::RetryMode::Normal,
                max_retries: None,
                retryable_codes: Some(Vec::new()),
                backoff: None,
            }),
            model_options: None,
        };
        assert_eq!(
            code(
                routes
                    .register_declared(&plugin, invalid, Arc::new(Fixed))
                    .err()
                    .unwrap()
            ),
            "INVALID_ADAPTER"
        );
        assert!(!routes.has_provider("c"));
    }

    #[test]
    fn the_directory_replaces_atomically_and_follows_the_scope() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let plugin = app.context().child("plugin");
        let other = app.context().child("other");
        assert_eq!(
            code(
                routes
                    .register_directory(&plugin, Vec::new())
                    .err()
                    .unwrap()
            ),
            "INVALID_DIRECTORY"
        );
        let handle = routes
            .register_directory(&plugin, vec![entry("a")])
            .unwrap();
        routes.register_directory(&other, vec![entry("z")]).unwrap();
        assert_eq!(
            code(
                routes
                    .register_directory(&other, vec![entry("a")])
                    .err()
                    .unwrap()
            ),
            "DUPLICATE_DIRECTORY"
        );
        let mut changes = routes.watch();
        assert_eq!(
            code(handle.replace(vec![entry("b"), entry("z")]).unwrap_err()),
            "DUPLICATE_DIRECTORY"
        );
        assert_eq!(
            code(
                handle
                    .replace(vec![
                        entry("b"),
                        LlmConfigurableProvider {
                            settings_path: vec![String::new()],
                            ..entry("c")
                        }
                    ])
                    .unwrap_err()
            ),
            "INVALID_DIRECTORY"
        );
        assert!(changes.try_recv().is_err());
        assert_eq!(routes.directory(), [entry("a"), entry("z")]);
        handle.replace(vec![entry("b")]).unwrap();
        assert!(changes.try_recv().is_ok());
        assert_eq!(routes.directory(), [entry("z"), entry("b")]);
        plugin.dispose();
        assert_eq!(routes.directory(), [entry("z")]);
    }

    #[test]
    fn routes_follow_the_registering_scope() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let mut changes = routes.watch();
        let plugin = app.context().child("plugin");
        let handle = routes
            .register(
                &plugin,
                route("a", vec![spec("m1", false)]),
                Arc::new(Fixed),
            )
            .unwrap();
        // 同名的路由只认先注册的
        assert!(
            routes
                .register(&plugin, route("a", Vec::new()), Arc::new(Fixed))
                .is_err()
        );
        assert!(changes.try_recv().is_ok());
        assert!(routes.resolve("a", "m1").is_some());
        assert!(routes.resolve("a", "m2").is_none());

        handle.replace(vec![spec("m2", true)]);
        assert!(changes.try_recv().is_ok());
        // 藏起来的模型按 id 仍能找到
        assert!(routes.resolve("a", "m2").is_some());
        assert!(routes.resolve("a", "m1").is_none());

        plugin.dispose();
        assert!(changes.try_recv().is_ok());
        assert!(routes.routes().is_empty());
        assert!(!routes.has_provider("a"));
        // 撤销之后句柄不再生效
        handle.replace(vec![spec("m3", false)]);
        assert!(routes.routes().is_empty());
    }

    #[test]
    fn profiles_are_replaced_as_a_whole_and_only_notify_when_changed() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let plugin = app.context().child("plugin");
        let handle = routes
            .register(
                &plugin,
                route("a", vec![spec("m1", false)]),
                Arc::new(Fixed),
            )
            .unwrap();
        let mut changes = routes.watch();
        assert_eq!(routes.profile("a", "m1"), None);

        let profile = ModelProfile {
            tags: vec![ModelTag::Recommended],
            description: None,
            multimodal: Some(true),
            context_window: None,
        };
        let profiles = HashMap::from([("m1".to_owned(), profile.clone())]);
        handle.set_profiles(profiles.clone());
        assert!(changes.try_recv().is_ok());
        assert_eq!(routes.profile("a", "m1"), Some(profile));
        assert_eq!(routes.profile("a", "m2"), None);
        assert_eq!(routes.profile("b", "m1"), None);

        handle.set_profiles(profiles);
        assert!(changes.try_recv().is_err());

        handle.set_profiles(HashMap::new());
        assert!(changes.try_recv().is_ok());
        assert_eq!(routes.profile("a", "m1"), None);
    }

    #[test]
    fn the_default_model_comes_from_the_first_route_that_sets_one() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let mut changes = routes.watch();
        let plugin = app.context().child("plugin");
        let a = routes
            .register(
                &plugin,
                route("a", vec![spec("a1", false)]),
                Arc::new(Fixed),
            )
            .unwrap();
        let b = routes
            .register(
                &plugin,
                route("b", vec![spec("b1", false)]),
                Arc::new(Fixed),
            )
            .unwrap();
        while changes.try_recv().is_ok() {}
        assert_eq!(routes.default_model(), None);

        b.set_default_model(Some("b1".into()));
        assert!(changes.try_recv().is_ok());
        let of = |provider: &str, model: &str| ModelRef {
            provider: provider.into(),
            model: model.into(),
        };
        assert_eq!(routes.default_model(), Some(of("b", "b1")));
        // 按注册顺序取第一条
        a.set_default_model(Some("a1".into()));
        assert_eq!(routes.default_model(), Some(of("a", "a1")));
        while changes.try_recv().is_ok() {}
        // 没变时不通知
        a.set_default_model(Some("a1".into()));
        assert!(changes.try_recv().is_err());
        a.set_default_model(None);
        assert!(changes.try_recv().is_ok());
        assert_eq!(routes.default_model(), Some(of("b", "b1")));
    }

    #[test]
    fn account_routes_lead_however_late_they_register() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let providers = || -> Vec<String> {
            routes
                .routes()
                .into_iter()
                .map(|route| route.provider)
                .collect()
        };
        let custom = app.context().child("custom");
        let register = |scope: &Context, provider: &str| {
            routes
                .register(
                    scope,
                    route(provider, vec![spec("m", false)]),
                    Arc::new(Fixed),
                )
                .unwrap()
        };
        register(&custom, "a");
        register(&custom, "b");
        let account = app.context().child("account");
        let ftai = routes
            .register_leading(
                &account,
                route("ftai", vec![spec("f1", false)]),
                Arc::new(Fixed),
            )
            .unwrap();
        assert_eq!(providers(), ["ftai", "a", "b"]);

        // 第三方提供方保存后整体重新注册：仍排在账号的通道后面
        custom.dispose();
        let custom = app.context().child("custom");
        register(&custom, "b");
        register(&custom, "a");
        routes
            .register_leading(
                &account,
                route("managed-ext", vec![spec("l1", false)]),
                Arc::new(Fixed),
            )
            .unwrap();
        assert_eq!(providers(), ["ftai", "managed-ext", "b", "a"]);

        // 默认模型也先看账号的通道
        register(&custom, "c").set_default_model(Some("m".into()));
        ftai.set_default_model(Some("f1".into()));
        assert_eq!(
            routes.default_model(),
            Some(ModelRef {
                provider: "ftai".into(),
                model: "f1".into(),
            })
        );
    }
}

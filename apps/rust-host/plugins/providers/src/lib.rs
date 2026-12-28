//! 第三方模型提供方（0.12 的 llm-pi-ai 里用户添加的路由），设置页「模型」里的增删改与发现模型：
//!
//! - **路由**：读 profile 补丁 `llm-pi-ai` 行的 `providers`，每条注册成一条模型路由（`ftai_llm::routes`）。key 存在凭据
//!   服务里（引用名见 [`profile::key_ref_for`]），每次请求现取；有 key 引用（`apiKeyEnv`）而 key 没存着时这一步按缺凭据
//!   结束。没有 key 引用的路由不取凭据。Magpie 附带公开应用标识，其他本机服务不带 Authorization。
//! - **宿主协议**：`providers.list`、`providers.save`、`providers.delete`、`providers.discover` 与 `providers.detectMagpie`。0.12 的界面分两步写
//!   （先经凭据服务存 key、再经设置服务写路由），这里由宿主一并做，失败时的回滚次序照旧：新建先存 key、写路由失败就删掉
//!   key；编辑先写路由，成功后才换 key，不会出现「key 已换、路由没改」。
//! - **出网**：发现模型经出网代理（`ftaiNetwork`）现取的客户端，代理插件不在时直连。
//! - **进程内服务**（[`PROVIDERS`]）：导入器列出已有路由、按给定 id 建路由（0.12 导入器的 import-providers）。
//!
//! 设置之外改了文件（手工编辑、并存期 0.12 写的）时当场重新注册（同 0.12 的加载器监听 profile 补丁），见
//! [`watch_profile`]。只在设置页打开时重读不够：聊天里的模型列表与发送也用这些路由，要等打开设置才变。

pub mod discovery;
mod magpie;
pub mod profile;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_ext::{ModelApi, RouteCredentials};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_llm::{ErrorCode, LlmError};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider, CredentialRef};
use ftai_plugin_network::FTAI_NETWORK;
use ftai_profile::ProfilePatch;
use ftai_remote::{REMOTE, RemoteError};
use futures::FutureExt;
use futures::future::BoxFuture;
use notify::{EventKind, RecursiveMode, Watcher};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::profile::{
    GatewayPreset, Profile, ProviderModel, ROW_ID, ROW_NAME, key_ref_for, protocol_of,
};

/// 进程内的服务：导入旧版的第三方提供方用（导入器）。
pub const PROVIDERS: ServiceKey<Providers> = ServiceKey::new("providers");

/// [`Providers::create`] 的失败。
#[derive(Debug)]
pub enum CreateError {
    /// 已有这个 id 的路由，什么都没写。导入器先用 [`Providers::routes`] 认出上次写过的。
    Exists,
    /// 路由不合法（注册时的规则，[`profile::route`]），或给了 key 却没有 `apiKeyEnv`：什么都没写。对应 0.12 导入器的
    /// `provider-rejected`。
    Rejected(String),
    /// 存 key 或写配置失败；刚存的 key 已删掉。
    Failed(anyhow::Error),
}

impl std::fmt::Display for CreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CreateError::Exists => f.write_str("a provider route with this id already exists"),
            CreateError::Rejected(reason) => f.write_str(reason),
            CreateError::Failed(error) => write!(f, "saving the provider route failed: {error:#}"),
        }
    }
}

impl std::error::Error for CreateError {}

/// 一个服务的一个地址：说哪种协议（`ProviderEndpoint`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub api: String,
    pub base_url: String,
}

/// 设置页拿到的一条路由（`CustomProvider`）：key 只说有没有，值不下发。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset: Option<GatewayPreset>,
    pub id: String,
    pub display_name: String,
    /// 各协议的地址，第一个是配置里的 `api` 与 `baseURL`（获取模型用它，没写协议的模型走它）。
    pub endpoints: Vec<Endpoint>,
    pub api_key_configured: bool,
    /// 路由不用 key（没有 `apiKeyEnv`）：界面不要求填 key，也不提示缺 key。
    pub keyless: bool,
    /// 每个模型都写明走的协议（配置里没写的补上第一个地址的协议）。
    pub models: Vec<ProviderModel>,
    pub headers: BTreeMap<String, String>,
}

/// 设置页保存的一条路由（`CustomProviderDraft`）：新建时不带 `id`。`apiKey` 为空时，新建的是不用 key 的路由，编辑的
/// 沿用原来的 key 设置（存着的 key，或不用 key）。地址至少一个，第一个写成配置里的 `api` 与 `baseURL`。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    #[serde(default)]
    pub preset: Option<GatewayPreset>,
    #[serde(default)]
    pub id: Option<String>,
    pub display_name: String,
    pub endpoints: Vec<Endpoint>,
    #[serde(default)]
    pub api_key: String,
    pub models: Vec<ProviderModel>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteParams {
    id: String,
}

/// 发现模型的请求：向一个地址按它的协议列模型（设置页给第一个地址）。编辑已有的路由时带 `providerId`，没填 key 就用它
/// 存着的那个。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoverParams {
    #[serde(default)]
    preset: Option<GatewayPreset>,
    #[serde(default)]
    provider_id: Option<String>,
    api: String,
    base_url: String,
    #[serde(default)]
    api_key: String,
    /// 表单里此刻的自定义请求头（还没保存的也算）。
    #[serde(default)]
    headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`）。
    pub home: PathBuf,
}

/// 宿主协议的错误码，界面据此翻译：配置不合法或写不进去、发现模型失败。
const REJECTED: &str = "providers/rejected";
const DISCOVERY_FAILED: &str = "providers/discovery-failed";

fn rejected(error: impl std::fmt::Display) -> RemoteError {
    RemoteError::new(REJECTED, error.to_string())
}

/// 现取一条路由的 key：没有 key 引用的路由（本地服务这类）不用 key，请求不带 Authorization。0.12 的 pi-ai 对这样的路由
/// 报缺 key，装回 0.12 时它们不可用，但不影响其余路由加载。
async fn route_key(
    credentials: Arc<dyn CredentialProvider>,
    provider: &str,
    key_ref: Option<String>,
) -> Result<Option<String>, LlmError> {
    let missing = |message: String| LlmError::new(ErrorCode::MissingCredential, message);
    let Some(name) = key_ref else {
        return Ok(None);
    };
    let reference =
        CredentialRef::new(name.clone()).map_err(|error| missing(format!("{error:#}")))?;
    let resolved = credentials
        .resolve(&reference)
        .await
        .map_err(|error| missing(format!("{error:#}")))?
        .filter(|resolved| !resolved.value.is_empty())
        .ok_or_else(|| {
            missing(format!(
                "provider route \"{provider}\" needs its API key, stored as {name}"
            ))
        })?;
    Ok(Some(
        discovery::usable_key(&resolved.value).map_err(missing)?,
    ))
}

/// 一条第三方路由的凭据：按这次请求的协议给出那个协议的地址，每次请求向凭据服务现取 key。自定义请求头每次照带。
struct ProviderCredentials {
    preset: Option<GatewayPreset>,
    credentials: Arc<dyn CredentialProvider>,
    endpoints: Vec<(ModelApi, String)>,
    key_ref: Option<String>,
    headers: BTreeMap<String, String>,
}

impl CredentialSource for ProviderCredentials {
    fn credentials(
        &self,
        provider: &str,
        api: ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let credentials = self.credentials.clone();
        // 注册前已校验每个模型的协议都有地址，找不到只会是调用方给错了协议
        let base_url = self
            .endpoints
            .iter()
            .find(|(existing, _)| *existing == api)
            .map(|(_, url)| url.clone());
        let preset = self.preset;
        let key_ref = self.key_ref.clone();
        let headers = self.headers.clone();
        let provider = provider.to_owned();
        async move {
            let base_url = base_url.ok_or_else(|| {
                LlmError::new(
                    ErrorCode::Unsupported,
                    format!(
                        "provider route \"{provider}\" has no baseURL for api \"{}\"",
                        api.as_str()
                    ),
                )
            })?;
            let api_key = match preset {
                Some(GatewayPreset::Magpie) => Some(magpie::CLIENT.to_owned()),
                None => route_key(credentials, &provider, key_ref).await?,
            };
            Ok(RouteCredentials {
                base_url,
                api_key,
                headers,
            })
        }
        .boxed()
    }
}

/// 当前注册着的一批路由：所在的子作用域与据以注册的配置。
struct Registered {
    scope: Context,
    config: Option<Value>,
}

/// 第三方路由的读写：宿主协议与进程内的 [`PROVIDERS`] 共用，写配置与 key 依次进行。
pub struct Providers {
    ctx: Context,
    routes: Arc<ModelRoutes>,
    credentials: Arc<dyn CredentialProvider>,
    patch: ProfilePatch,
    /// 重新读配置时整批撤销再注册。整个重读持有这把锁：保存后的重读与监听到变化的重读可能同时发生。
    registered: Mutex<Option<Registered>>,
    /// 写配置与 key 依次进行。
    writes: tokio::sync::Mutex<()>,
}

impl Providers {
    /// 读配置并重新注册全部路由；`llm-pi-ai` 这一行没变时什么都不做（同一个文件里还有新会话的默认模型等别的行）。不合法的
    /// 路由跳过并记日志（同 0.12 推迟校验时的做法：一条坏了不影响其余）。读不出配置时报错，已注册的路由留着。
    fn reload(&self) -> anyhow::Result<()> {
        let config = self.patch.config(ROW_ID)?;
        let mut registered = self.registered.lock();
        if registered
            .as_ref()
            .is_some_and(|current| current.config == config)
        {
            return Ok(());
        }
        // 先撤旧的再注册：同名的路由只认先注册的，旧的还在时新的会被拒。两步之间没有 await，请求插不进来
        if let Some(previous) = registered.take() {
            previous.scope.dispose();
        }
        let scope = self.ctx.child("provider-routes");
        for (id, profile) in profile::providers(config.as_ref()) {
            if !profile.unsupported.is_empty() {
                let fields: Vec<&String> = profile.unsupported.keys().collect();
                tracing::warn!(
                    provider = id,
                    ?fields,
                    "model provider fields are not supported and are ignored"
                );
            }
            let route = match profile::route(&id, &profile) {
                Ok(route) => route,
                Err(error) => {
                    tracing::warn!(provider = id, "skipped model provider: {error}");
                    continue;
                }
            };
            let source = Arc::new(ProviderCredentials {
                preset: profile.preset,
                credentials: self.credentials.clone(),
                endpoints: route.endpoints,
                key_ref: route.key_ref,
                headers: route.headers,
            });
            if let Err(error) = self.routes.register(&scope, route.route, source) {
                tracing::warn!(provider = id, "skipped model provider: {error:#}");
            }
        }
        *registered = Some(Registered { scope, config });
        Ok(())
    }

    /// 已有的全部路由（id → 配置），按文件里的顺序；解析不了的条目不在其中。
    pub fn routes(&self) -> anyhow::Result<Vec<(String, Profile)>> {
        let config = self.patch.config(ROW_ID)?;
        Ok(profile::providers(config.as_ref()))
    }

    async fn key_configured(&self, key_ref: Option<&str>) -> bool {
        let Some(reference) = key_ref.and_then(|name| CredentialRef::new(name).ok()) else {
            return false;
        };
        self.credentials
            .describe(&reference)
            .await
            .is_ok_and(|info| info.configured)
    }

    async fn list(&self) -> Result<Vec<ProviderView>, RemoteError> {
        let mut views = Vec::new();
        for (id, profile) in self.routes().map_err(rejected)? {
            let primary = protocol_of(profile.api.as_deref());
            let endpoints = std::iter::once(Endpoint {
                api: primary.to_owned(),
                base_url: profile.base_url.clone().unwrap_or_default(),
            })
            .chain(profile.base_urls.iter().map(|(api, url)| Endpoint {
                api: api.clone(),
                base_url: url.clone(),
            }))
            .collect();
            let models = profile
                .models
                .into_iter()
                .map(|model| ProviderModel {
                    api: Some(model.api.unwrap_or_else(|| primary.to_owned())),
                    ..model
                })
                .collect();
            views.push(ProviderView {
                preset: profile.preset,
                display_name: profile.display_name.clone().unwrap_or_else(|| id.clone()),
                endpoints,
                api_key_configured: self.key_configured(profile.api_key_env.as_deref()).await,
                keyless: profile.api_key_env.is_none(),
                models,
                headers: profile.headers,
                id,
            });
        }
        Ok(views)
    }

    /// 改写 `providers` 里的一条（None 为删除）。
    async fn write_profile(&self, id: &str, profile: Option<&Profile>) -> anyhow::Result<()> {
        let entry = profile.map(serde_json::to_value).transpose()?;
        self.patch
            .edit(ROW_ID, ROW_NAME, |current| {
                let mut config = match current {
                    Some(Value::Object(config)) => config,
                    _ => Map::new(),
                };
                let providers = config.entry("providers").or_insert_with(|| json!({}));
                if !providers.is_object() {
                    *providers = json!({});
                }
                let providers = providers.as_object_mut().expect("providers is an object");
                match entry {
                    Some(entry) => {
                        providers.insert(id.to_owned(), entry);
                    }
                    None => {
                        providers.remove(id);
                    }
                }
                Ok(Some(Value::Object(config)))
            })
            .await
    }

    async fn set_key(&self, key_ref: &str, key: &str) -> anyhow::Result<()> {
        self.credentials
            .set(&CredentialRef::new(key_ref)?, key)
            .await
    }

    async fn unset_key(&self, key_ref: &str) -> anyhow::Result<()> {
        self.credentials.unset(&CredentialRef::new(key_ref)?).await
    }

    async fn save(&self, draft: Draft) -> Result<String, RemoteError> {
        if draft.preset == Some(GatewayPreset::Magpie) {
            let base = &draft
                .endpoints
                .first()
                .ok_or_else(|| rejected("missing Magpie endpoint"))?
                .base_url;
            // 网络探测放在写锁外。原地址编辑允许离线调整模型，换地址不能把会话误送给占用端口的其他服务。
            let unchanged = self
                .routes()
                .map_err(rejected)?
                .iter()
                .any(|(id, profile)| {
                    Some(id) == draft.id.as_ref()
                        && profile.preset == draft.preset
                        && profile.base_url.as_ref() == Some(base)
                });
            if !unchanged {
                magpie::confirm(base).await?;
            }
        }
        let _writing = self.writes.lock().await;
        let creating = draft.id.is_none();
        let id = draft.id.clone().unwrap_or_else(new_route_id);
        let key_ref = key_ref_for(&id);
        let api_key = draft.api_key.trim().to_owned();
        // 填了 key 就存在派生的引用名下；没填时新建的路由不用 key，编辑的沿用原来的 key 引用（或不用 key）
        let api_key_env = if !api_key.is_empty() {
            Some(key_ref.clone())
        } else if creating {
            None
        } else {
            self.routes()
                .map_err(rejected)?
                .into_iter()
                .find(|(route, _)| *route == id)
                .and_then(|(_, profile)| profile.api_key_env)
        };
        let profile = draft_profile(draft, api_key_env).map_err(rejected)?;
        // 先按注册时的规则校验，不合法的不写进文件
        profile::route(&id, &profile).map_err(rejected)?;
        if !api_key.is_empty() {
            discovery::usable_key(&api_key).map_err(rejected)?;
        }
        if creating && !api_key.is_empty() {
            self.set_key(&key_ref, &api_key).await.map_err(rejected)?;
        }
        if let Err(error) = self.write_profile(&id, Some(&profile)).await {
            if creating && !api_key.is_empty() {
                let _ = self.unset_key(&key_ref).await;
            }
            return Err(rejected(format!("{error:#}")));
        }
        if !creating && !api_key.is_empty() {
            self.set_key(&key_ref, &api_key).await.map_err(rejected)?;
        }
        self.reload().map_err(rejected)?;
        Ok(id)
    }

    /// 按给定 id 建一条路由（0.12 导入器的 saveRoute）：配置原样写进 `providers.<id>`，给了 key 时先存在
    /// `apiKeyEnv` 下，写配置失败就删掉它；写完当场重新注册。
    ///
    /// 0.12 先存 key、写配置时由 llm-pi-ai 校验，被拒再删 key；这里写之前就按注册时的规则校验，被拒时什么都没存。key
    /// 不检查（同 0.12，请求时才报不可用）。
    pub async fn create(
        &self,
        id: &str,
        profile: &Profile,
        api_key: Option<&str>,
    ) -> Result<(), CreateError> {
        let _writing = self.writes.lock().await;
        let existing = self.routes().map_err(CreateError::Failed)?;
        if existing.iter().any(|(route, _)| route == id) {
            return Err(CreateError::Exists);
        }
        profile::route(id, profile).map_err(CreateError::Rejected)?;
        let key_ref = match (api_key, profile.api_key_env.as_deref()) {
            (Some(_), None) => {
                return Err(CreateError::Rejected(format!(
                    "provider \"{id}\" has an API key but no apiKeyEnv to store it under"
                )));
            }
            (Some(key), Some(key_ref)) => {
                self.set_key(key_ref, key)
                    .await
                    .map_err(CreateError::Failed)?;
                Some(key_ref)
            }
            (None, _) => None,
        };
        if let Err(error) = self.write_profile(id, Some(profile)).await {
            if let Some(key_ref) = key_ref {
                let _ = self.unset_key(key_ref).await;
            }
            return Err(CreateError::Failed(error));
        }
        self.reload().map_err(CreateError::Failed)
    }

    async fn delete(&self, id: &str) -> Result<(), RemoteError> {
        let _writing = self.writes.lock().await;
        let magpie = self
            .routes()
            .map_err(rejected)?
            .iter()
            .any(|(route, profile)| route == id && profile.preset == Some(GatewayPreset::Magpie));
        self.write_profile(id, None).await.map_err(rejected)?;
        if !magpie {
            self.unset_key(&key_ref_for(id)).await.map_err(rejected)?;
        }
        self.reload().map_err(rejected)?;
        Ok(())
    }

    async fn discover(&self, params: DiscoverParams) -> Result<Vec<ProviderModel>, RemoteError> {
        if params.preset == Some(GatewayPreset::Magpie) {
            // 不从请求携带的 providerId 取其他服务的密钥，也不信任表单传入的认证头。
            return magpie::discover(&params.base_url).await;
        }
        let failed = |message: String| RemoteError::new(DISCOVERY_FAILED, message);
        if params.base_url.trim().is_empty() {
            return Err(failed(
                "set a baseURL, or enter this provider's models by hand".into(),
            ));
        }
        profile::check_headers("draft", &params.headers).map_err(failed)?;
        // 填了 key 用它；编辑已有的路由没填就用存着的那个
        let api_key = if !params.api_key.trim().is_empty() {
            Some(discovery::usable_key(&params.api_key).map_err(failed)?)
        } else if let Some(id) = &params.provider_id {
            let stored = self
                .routes()
                .map_err(rejected)?
                .into_iter()
                .find(|(provider, _)| provider == id)
                .and_then(|(_, profile)| profile.api_key_env);
            route_key(self.credentials.clone(), id, stored)
                .await
                .map_err(|error| failed(error.message))?
        } else {
            None
        };
        let http = self
            .ctx
            .get(FTAI_NETWORK)
            .map_or_else(reqwest::Client::new, |network| network.client());
        discovery::discover(
            &http,
            protocol_of(Some(&params.api)),
            params.base_url.trim(),
            api_key.as_deref(),
            &params.headers,
        )
        .await
        .map_err(failed)
    }
}

/// 设置页的表单换成配置：第一个地址写成 `api` 与 `baseURL`，其余进 `baseURLs`；模型走第一个地址的协议时不写 `api`，
/// 与旧配置同义，装回 0.12 也照样能用。同一协议给了两个地址的拒收。其余规则在写之前按注册时的校验（[`profile::route`]）。
fn draft_profile(draft: Draft, api_key_env: Option<String>) -> Result<Profile, String> {
    let Some((primary, rest)) = draft.endpoints.split_first() else {
        return Err("a provider needs at least one baseURL".into());
    };
    let mut base_urls = BTreeMap::new();
    for endpoint in rest {
        if endpoint.api == primary.api
            || base_urls
                .insert(endpoint.api.clone(), endpoint.base_url.clone())
                .is_some()
        {
            return Err(format!(
                "a provider can give api \"{}\" only one baseURL",
                endpoint.api
            ));
        }
    }
    let models = draft
        .models
        .into_iter()
        .map(|model| ProviderModel {
            api: model.api.filter(|api| *api != primary.api),
            ..model
        })
        .collect();
    Ok(Profile {
        preset: draft.preset,
        display_name: Some(draft.display_name),
        api: Some(primary.api.clone()),
        base_url: Some(primary.base_url.clone()),
        base_urls,
        api_key_env,
        models,
        headers: draft.headers,
        unsupported: Map::new(),
    })
}

/// 一次改动之后等多久不再有变化才重读：编辑器与原子替换都会连着产生几个事件。
const PROFILE_SETTLE: Duration = Duration::from_millis(200);

/// 监听 profile 补丁，变了就重读（[`Providers::reload`]）。
///
/// 监听在后台建，不放在 apply 里：macOS 上建 FSEvents 监听要同步等 fseventsd 应答、没有超时，耗时也不由我们决定。
/// fseventsd 逐个处理注册，实测发起进程的可执行文件所在目录越大越慢（百万个条目的 `target/debug/deps` 里每次三到十秒），
/// 同机 IO 重时更久；放在 apply 里，插件与依赖它的插件都跟着停在 Applying。建在阻塞线程上，建好后先重读一次，补上
/// apply 读过之后、监听就位之前的改动。建不起来只记错误：设置页的改动照样当场生效（保存与删除自己重读），设置之外的
/// 改动要等插件下次启用。
fn watch_profile(ctx: &Context, providers: Arc<Providers>) {
    let path = providers.patch.path();
    ctx.spawn(async move {
        let (changes, mut changed) = tokio::sync::mpsc::unbounded_channel();
        let started = tokio::task::spawn_blocking(move || profile_watcher(&path, changes)).await;
        // 监听随这个任务一起停：插件停用时任务被撤销，监听随之放掉。还在建时被撤销，建好的监听随阻塞任务的结果丢掉
        let _watcher = match started
            .map_err(anyhow::Error::from)
            .and_then(|watcher| watcher)
        {
            Ok(watcher) => watcher,
            Err(error) => {
                tracing::error!("watching the model provider profile failed: {error:#}");
                return;
            }
        };
        let reload = || {
            if let Err(error) = providers.reload() {
                tracing::warn!(
                    "reloading model providers after a profile change failed: {error:#}"
                );
            }
        };
        reload();
        while changed.recv().await.is_some() {
            loop {
                match tokio::time::timeout(PROFILE_SETTLE, changed.recv()).await {
                    Ok(Some(())) => continue,
                    Ok(None) => return,
                    Err(_) => break,
                }
            }
            reload();
        }
    });
}

/// profile 补丁的监听，每次相关的变化往 `changes` 发一条。监听所在目录而不是文件本身：写入都是原子替换（我们与 0.12
/// 都是），被换掉的文件上的监听在 Linux 上随之失效。目录不在时先建出来（与保存时建的是同一个）。只认补丁文件本身的
/// 事件：同目录的写锁与原子替换的临时文件不算，读文件产生的访问事件也不算（否则每次重读又触发一次）；监听库要求
/// 重扫、报错或说不出路径时当作变了。
fn profile_watcher(
    path: &Path,
    changes: tokio::sync::mpsc::UnboundedSender<()>,
) -> anyhow::Result<notify::RecommendedWatcher> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        anyhow::bail!("profile patch path has no directory: {}", path.display());
    };
    std::fs::create_dir_all(dir)?;
    let name = name.to_owned();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let relevant = match event {
            Ok(event) => {
                event.need_rescan()
                    || (!matches!(event.kind, EventKind::Access(_))
                        && (event.paths.is_empty()
                            || event
                                .paths
                                .iter()
                                .any(|path| path.file_name() == Some(name.as_os_str()))))
            }
            Err(_) => true,
        };
        if relevant {
            // 插件停用后接收端已关，丢掉即可
            let _ = changes.send(());
        }
    })?;
    watcher.watch(dir, RecursiveMode::NonRecursive)?;
    Ok(watcher)
}

/// 新路由的 id：`custom-` 加 8 位十六进制，与 llm-pi-ai 内置目录里的提供方名不会撞，改名也不变（同 0.12）。
fn new_route_id() -> String {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).expect("system randomness is available");
    format!(
        "custom-{}",
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    )
}

/// 插件：等模型路由、凭据与宿主协议就绪，注册已有的第三方路由并登记设置页的方法。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("providers", |ctx: Context, config: Config| async move {
        let routes = ctx
            .get(LLM)
            .ok_or_else(|| anyhow::anyhow!("model route service is gone"))?;
        let credentials = ctx
            .get(CREDENTIALS)
            .ok_or_else(|| anyhow::anyhow!("credentials is not provided"))?;
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote service is gone"))?;
        let providers = Arc::new(Providers {
            ctx: ctx.clone(),
            routes,
            credentials,
            patch: ProfilePatch::new(&config.home),
            registered: Mutex::new(None),
            writes: tokio::sync::Mutex::new(()),
        });
        providers.reload()?;
        watch_profile(&ctx, providers.clone());
        ctx.provide(PROVIDERS, providers.clone())?;

        let p = providers.clone();
        remote.call(&ctx, "providers.list", move |(): ()| {
            let providers = p.clone();
            async move { providers.list().await }
        })?;
        let p = providers.clone();
        remote.call(&ctx, "providers.save", move |draft: Draft| {
            let providers = p.clone();
            async move { providers.save(draft).await }
        })?;
        let p = providers.clone();
        remote.call(&ctx, "providers.delete", move |params: DeleteParams| {
            let providers = p.clone();
            async move {
                providers.delete(&params.id).await?;
                Ok::<_, RemoteError>(Value::Null)
            }
        })?;
        remote.call(&ctx, "providers.detectMagpie", |(): ()| magpie::detect())?;
        let p = providers;
        remote.call(&ctx, "providers.discover", move |params: DiscoverParams| {
            let providers = p.clone();
            async move { providers.discover(params).await }
        })?;
        Ok(())
    })
    .inject(&[LLM.name(), CREDENTIALS.name(), REMOTE.name()])
}

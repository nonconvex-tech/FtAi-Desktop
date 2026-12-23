//! FTAI 账号自带的模型路由（`ftai`），照 0.12 的 `models.ts`。
//! 模型清单来自服务端、随登录主体变化，由本插件持有：有模型的路由才注册（模型路由服务 `llm`），
//! 清单变了整体替换，没有模型时撤下。凭据每次请求现取（登录令牌作 `Authorization: Bearer`，另带网关要的另外两个登录头）。
//! 路由的默认模型（用户没选过模型时新会话用的）也由服务端配置下发，随清单一起换上。
//! 模型选择器展示的资料（标识、说明与能力）同样来自清单，也随清单一起换上。

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute as RouteSpec, ModelSpec,
    RouteCredentials,
};
use ftai_framework::Context;
use ftai_llm::routes::{
    CredentialSource, LLM, ModelProfile, OrchestratorModels, OrchestratorRole, RouteHandle,
};
use ftai_llm::{ErrorCode, LlmError};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::Value;

use crate::ftai_api::ServerModel;
use crate::http::login_headers;

pub const FTAI_ROUTE: &str = "ftai";
/// Finance AI Assistant 独立内置路由标识。
pub const FTAI_FINANCE_ROUTE: &str = "ftai-finance-assistant";

/// 服务端配置中心里新会话的默认模型，与服务端约定的键一致。
pub const DEFAULT_MODEL_CONFIG_KEY: &str = "desktop:agent:default-model";

/// 从配置对象中取指定字段的默认模型 id；没有这项配置、字段缺失或留空时为 None。
pub fn configured_default_model_field(config: Option<&Value>, field: &str) -> Option<String> {
    config?
        .get(field)?
        .as_str()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_owned)
}

/// 配置里给 `ftai` 路由的默认模型；没有这项配置、字段缺失或留空时为 None。
pub fn configured_default_model(config: Option<&Value>, _route: &str) -> Option<String> {
    configured_default_model_field(config, "external_model_id")
}

/// 服务端配置中心里 Orchestrator 模式用的模型对，与服务端约定的键一致。列表里每一项是
/// `{ id, name, planner: { model_id, reasoning_effort? }, executor: { model_id, reasoning_effort? } }`，
/// 一项就是模型选择器里的一个 Orchestrator。模型 id 是该路由清单里的 id。
pub const ORCHESTRATOR_CONFIG_KEY: &str = "desktop:agent:orchestrator-models";

/// 从配置对象中取指定通道的 Orchestrator 模型对，按配置顺序；缺 id、名字或模型的项跳过。
pub fn configured_orchestrators_channel(
    config: Option<&Value>,
    channel: &str,
) -> Vec<OrchestratorModels> {
    let text = |value: &Value, key: &str| {
        value
            .get(key)?
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    let role = |entry: &Value, name: &str| {
        let role = entry.get(name)?;
        Some(OrchestratorRole {
            model: text(role, "model_id")?,
            reasoning_effort: text(role, "reasoning_effort"),
        })
    };
    config
        .and_then(|config| config.get(channel)?.as_array())
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            Some(OrchestratorModels {
                id: text(entry, "id")?,
                name: text(entry, "name")?,
                planner: role(entry, "planner")?,
                executor: role(entry, "executor")?,
            })
        })
        .collect()
}

/// 配置里给 `ftai` 路由的 Orchestrator 模型对。
pub fn configured_orchestrators(config: Option<&Value>, _route: &str) -> Vec<OrchestratorModels> {
    configured_orchestrators_channel(config, "external")
}

/// 去掉模型清单不支持的推理强度，避免下发后被宿主拒绝。
pub fn filter_orchestrator_efforts(
    models: Vec<OrchestratorModels>,
    specs: &[ModelSpec],
) -> Vec<OrchestratorModels> {
    let supported = |role: OrchestratorRole| OrchestratorRole {
        reasoning_effort: role.reasoning_effort.filter(|effort| {
            specs
                .iter()
                .find(|spec| spec.id == role.model)
                .is_some_and(|spec| spec.reasoning_efforts.contains(effort))
        }),
        model: role.model,
    };
    models
        .into_iter()
        .map(|models| OrchestratorModels {
            planner: supported(models.planner),
            executor: supported(models.executor),
            ..models
        })
        .collect()
}

/// 服务端没给上下文窗口时的取值，与旧版本给未知模型的默认值一致。
pub const DEFAULT_CONTEXT_WINDOW: u32 = 200_000;
/// 服务端没给输出上限时的回退值。服务端清单的 `max_output_tokens` 可信，有值时直接采用、不再人为封顶。
const DEFAULT_MAX_OUTPUT_TOKENS: u32 = 32_768;
/// 推理强度的档位与默认，与旧版本的模型模板一致。
const EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];
const DEFAULT_EFFORT: &str = "medium";
/// 网关后面挂着多家上游，Chat Completions 按网关接受的格式发：系统提示用 system 角色、不带 store、长度字段用
/// max_tokens、推理强度放顶层（同 0.12 的 GATEWAY_COMPLETIONS_COMPAT）。
pub const GATEWAY_COMPAT: ftai_ext::ModelCompat =
    ftai_ext::ModelCompat::Completions(CompletionsCompat {
        supports_developer_role: false,
        supports_store: false,
        max_tokens_field: MaxTokensField::MaxTokens,
        supports_reasoning_effort: true,
    });

/// 模型选择器里的名字。
pub fn display_name(route: &str) -> &'static str {
    match route {
        FTAI_FINANCE_ROUTE => "FtAi 金融助手",
        _ => "FtAi",
    }
}

/// 服务端清单里的一个模型换成路由上的模型描述。
pub fn spec(model: &ServerModel) -> ModelSpec {
    let api = if model.responses {
        ModelApi::OpenaiResponses
    } else {
        ModelApi::OpenaiCompletions
    };
    let (reasoning_efforts, default_reasoning_effort) = match &model.reasoning_efforts {
        None => (
            EFFORTS.map(str::to_owned).to_vec(),
            Some(DEFAULT_EFFORT.into()),
        ),
        Some(efforts) if efforts.is_empty() => (Vec::new(), None),
        Some(efforts) => {
            let default = efforts
                .iter()
                .find(|effort| effort.as_str() == DEFAULT_EFFORT)
                .or_else(|| efforts.first())
                .cloned();
            (efforts.clone(), default)
        }
    };
    ModelSpec {
        id: model.id.clone(),
        name: model.name.clone(),
        api,
        context_window: model.context_window.unwrap_or(DEFAULT_CONTEXT_WINDOW),
        max_output_tokens: model.max_tokens.unwrap_or(DEFAULT_MAX_OUTPUT_TOKENS),
        reasoning_efforts,
        default_reasoning_effort,
        // 服务端没有配置时按能收图处理（同旧版），新增字段不会让既有模型开始拒绝图片。
        // 明确说不支持时：带图的消息照常发送，发给模型的图片换成文字占位
        images: model.images.unwrap_or(true),
        hidden: false,
        reserve_output: false,
        // 只给走 Responses 的模型带；走 Chat Completions 的没有确认过都接受这个参数
        verbosity: (api == ModelApi::OpenaiResponses)
            .then(|| ftai_llm::default_verbosity(&model.id))
            .flatten(),
        compat: (api == ModelApi::OpenaiCompletions).then_some(GATEWAY_COMPAT),
    }
}

/// 模型选择器展示的资料。只取服务端明确给出的值：未知的能力不显示，不用请求时的默认值充数。什么都没有时为 None。
pub fn profile(model: &ServerModel) -> Option<ModelProfile> {
    let known = !model.tags.is_empty()
        || model.description.is_some()
        || model.images.is_some()
        || model.context_window.is_some();
    known.then(|| ModelProfile {
        tags: model.tags.clone(),
        description: model.description.clone(),
        multimodal: model.images,
        context_window: model.context_window,
    })
}

/// 一条路由的全部模型。
pub fn route_models(_route: &str, list: &[ServerModel]) -> Vec<ModelSpec> {
    list.iter().map(spec).collect()
}

/// 请求时现取的凭据：当前登录令牌。
pub trait GatewayAuth: Send + Sync {
    fn token(&self) -> BoxFuture<'static, Option<String>>;
}

struct GatewayCredentials {
    route: &'static str,
    base_url: String,
    auth: Arc<dyn GatewayAuth>,
}

impl CredentialSource for GatewayCredentials {
    fn credentials(
        &self,
        _provider: &str,
        _api: ftai_ext::ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let (route, base_url, auth) = (self.route, self.base_url.clone(), self.auth.clone());
        async move {
            let token = auth.token().await.ok_or_else(|| {
                LlmError::new(
                    ErrorCode::MissingCredential,
                    format!("ftai-account: route \"{route}\" needs a signed-in FtAi account"),
                )
            })?;
            // Authorization 由 api_key 给出，这里只放另外两个登录头
            let headers: BTreeMap<String, String> = login_headers(&token)
                .into_iter()
                .filter(|(name, _)| *name != "authorization")
                .map(|(name, value)| (name.to_owned(), value))
                .collect();
            Ok(RouteCredentials {
                base_url,
                api_key: Some(token),
                headers,
            })
        }
        .boxed()
    }
}

/// 已注册的路由：注册所在的子作用域（撤销即撤下路由）与替换清单用的句柄。
struct Registered {
    scope: Context,
    handle: RouteHandle,
}

pub struct FtaiModelRoutes {
    ctx: Context,
    gateway_url: String,
    auth: Arc<dyn GatewayAuth>,
    lists: Mutex<HashMap<&'static str, Vec<ServerModel>>>,
    registered: Mutex<HashMap<&'static str, Registered>>,
}

impl FtaiModelRoutes {
    pub fn new(ctx: Context, gateway_url: String, auth: Arc<dyn GatewayAuth>) -> FtaiModelRoutes {
        FtaiModelRoutes {
            ctx,
            gateway_url,
            auth,
            lists: Mutex::new(HashMap::new()),
            registered: Mutex::new(HashMap::new()),
        }
    }

    /// 说明某条路由为什么没有（原因码见 [`crate::FtaiAccount::load_models`]）；有路由时调用方不看它。
    pub fn explain(&self, route: &str, reason: &str) {
        if let Some(routes) = self.ctx.get(LLM) {
            routes.set_missing(route, Some(reason));
        }
    }

    /// 某条路由当前的模型清单。
    pub fn list(&self, route: &str) -> Vec<ServerModel> {
        self.lists
            .lock()
            .unwrap()
            .get(route)
            .cloned()
            .unwrap_or_default()
    }

    /// 换上某条路由的模型清单与默认模型（空清单即撤下这条路由）。
    pub fn publish(
        &self,
        route: &'static str,
        models: Vec<ServerModel>,
        default_model: Option<String>,
    ) -> anyhow::Result<()> {
        let specs = route_models(route, &models);
        let profiles: HashMap<String, ModelProfile> = models
            .iter()
            .filter_map(|model| Some((model.id.clone(), profile(model)?)))
            .collect();
        let empty = models.is_empty();
        self.lists.lock().unwrap().insert(route, models);
        let mut registered = self.registered.lock().unwrap();
        if empty {
            if let Some(entry) = registered.remove(route) {
                entry.scope.dispose();
            }
            return Ok(());
        }
        if let Some(entry) = registered.get(route) {
            entry.handle.replace(specs);
            entry.handle.set_default_model(default_model);
            entry.handle.set_profiles(profiles);
            return Ok(());
        }
        let routes = self
            .ctx
            .get(LLM)
            .ok_or_else(|| anyhow::anyhow!("model route service is gone"))?;
        let scope = self.ctx.child(route);
        let handle = routes.register_leading(
            &scope,
            RouteSpec {
                provider: route.into(),
                display_name: display_name(route).into(),
                models: specs,
            },
            Arc::new(GatewayCredentials {
                route,
                base_url: self.gateway_url.clone(),
                auth: self.auth.clone(),
            }),
        )?;
        handle.set_default_model(default_model);
        handle.set_profiles(profiles);
        registered.insert(route, Registered { scope, handle });
        Ok(())
    }

    /// 给某条路由换上 Orchestrator 的模型对（空即撤掉）；路由没注册时什么都不做。在 [`FtaiModelRoutes::publish`] 之后调用。
    /// 模型不支持的推理强度不带（带了宿主会拒绝这次请求），其余原样交给路由。
    pub fn set_orchestrators(&self, route: &str, models: Vec<OrchestratorModels>) {
        let registered = self.registered.lock().unwrap();
        let Some(entry) = registered.get(route) else {
            return;
        };
        let specs = route_models(route, &self.list(route));
        entry
            .handle
            .set_orchestrators(filter_orchestrator_efforts(models, &specs));
    }
}

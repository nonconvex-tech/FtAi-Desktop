//! 第三方提供方在 profile 补丁里的样子：`llm-pi-ai` 行的 `config.providers.<路由 id>`，与 0.12 共用。
//!
//! 只认 0.12 的设置页与导入器写的字段：`displayName`、`api`、`baseURL`、`apiKeyEnv`、`models[{id, name?, contextWindow?,
//! maxTokens?}]`，外加本版设置页的 `models[].images`（能否收图）、`models[].reasoning`（能否选思考强度）、`models[].verbosity`
//! （回复长度）与 `headers`（自定义请求头，0.12 只能手写，字段名与写法相同）。llm-pi-ai 还认 `compat`、`reasoningEfforts` 等，只能手写进文件，这里
//! 读到时记日志、不生效；设置页保存时整条覆盖（同 0.12），这些字段随之丢掉。`preset` 仅在动态端口网关上写入。
//!
//! 一个服务可以有几个地址，每个地址说一种协议，每个模型走其中一种（如 OpenRouter 上 Claude 走 Anthropic Messages、其余走
//! Chat Completions）。写法照顾 0.12：`api` 与 `baseURL` 是第一个地址，0.12 只认它，所有模型都按它请求；其余地址在
//! `baseURLs`（协议 → 地址），模型的 `api` 写明它走哪种协议，不写就是第一个地址的协议。这两项是本版加的，0.12 不认。

use std::collections::BTreeMap;

use ftai_ext::{ModelApi, ModelRoute, ModelSpec, Verbosity};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// profile 补丁里第三方提供方所在的行（llm-pi-ai 的配置）。
pub const ROW_ID: &str = "llm-pi-ai";
/// 新建这一行时写的包名（同 0.12）。
pub const ROW_NAME: &str = "@deepseek-ai/dsh-llm-pi-ai";

/// 没有写上下文窗口与输出上限时的取值（同 llm-pi-ai 的 defaultContextWindow、defaultMaxTokens）。
const DEFAULT_CONTEXT_WINDOW: u32 = 262_144;
const DEFAULT_MAX_TOKENS: u32 = 32_768;

/// 一条路由上的一个模型。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    /// 模型能否接收图片。设置页上的开关；不写按不能处理（发给它的图换成文字占位），
    /// 第三方接口多数不收图，默认打开的话发图会直接报错。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<bool>,
    /// 模型能否选思考强度。设置页上的开关；不写按不能处理。不能默认打开：带了强度列表的模型，
    /// 请求里系统提示改用 developer 角色、Responses 还会要加密推理内容，不少第三方网关见到这些直接报错。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    /// 回复长度，只对两种 OpenAI 协议有效。设置页上的选项；不写为默认：OpenAI 官方地址上的 GPT 用简短，其余不发
    /// （[`automatic_verbosity`]）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verbosity: Option<Verbosity>,
    /// 模型走的协议，要是这个服务有地址的协议；不写为第一个地址的协议（`Profile::api`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
}

/// 打开「思考强度」的第三方模型可选的档位与默认档（同 FtAi 账号下的模型）。
const REASONING_EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];
const DEFAULT_REASONING_EFFORT: &str = "medium";

/// 需要宿主特殊处理的预设。动态端口不适合按地址认回，也不能把用户手填的本地服务当成 Magpie。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GatewayPreset {
    Magpie,
}

/// 一条路由的配置。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Profile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<GatewayPreset>,
    #[serde(
        rename = "displayName",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub display_name: Option<String>,
    /// 第一个地址的协议与地址：没写协议的模型走它，0.12 也只认它。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
    #[serde(rename = "baseURL", default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// 其余协议的地址（协议 → 地址），不含第一个地址的协议。
    #[serde(
        rename = "baseURLs",
        default,
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub base_urls: BTreeMap<String, String>,
    #[serde(rename = "apiKeyEnv", default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    #[serde(default)]
    pub models: Vec<ProviderModel>,
    /// 每次请求（含获取模型）都带的请求头，放在协议的默认请求头之后，同名时覆盖默认值（同 0.12 的 llm-pi-ai）。值原样存在
    /// 配置文件里，不进凭据服务。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    /// 我们没有移植的字段。
    #[serde(flatten, skip_serializing)]
    pub unsupported: Map<String, Value>,
}

/// 校验过、可以注册的路由。
#[derive(Debug, Clone, PartialEq)]
pub struct Route {
    pub route: ModelRoute,
    /// 各协议的地址，第一个是 `Profile::api` 的；每种协议只有一个。
    pub endpoints: Vec<(ModelApi, String)>,
    /// 存 API key 的凭据引用；没有时请求不带 key。
    pub key_ref: Option<String>,
    pub headers: BTreeMap<String, String>,
}

/// 路由的 key 存在凭据服务里的名字（形如 `CUSTOM_1A2B3C4D_API_KEY`），同 0.12 设置页与导入器的派生规则。
pub fn key_ref_for(id: &str) -> String {
    let upper: String = id
        .to_uppercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    format!("{upper}_API_KEY")
}

/// 设置页里的协议：认得出 Responses、Anthropic Messages 与 Google Gemini API，其余都按 Chat Completions（同 0.12 的 protocolOf）。
pub fn protocol_of(api: Option<&str>) -> &'static str {
    match api {
        Some("openai-responses") => "openai-responses",
        Some("anthropic-messages") => "anthropic-messages",
        Some("google-generative-ai") => "google-generative-ai",
        _ => "openai-completions",
    }
}

/// 配置里写的协议名；不是我们支持的四种时为 None。
pub fn model_api(name: &str) -> Option<ModelApi> {
    match name {
        "openai-completions" => Some(ModelApi::OpenaiCompletions),
        "openai-responses" => Some(ModelApi::OpenaiResponses),
        "anthropic-messages" => Some(ModelApi::AnthropicMessages),
        "google-generative-ai" => Some(ModelApi::GoogleGenerativeAi),
        _ => None,
    }
}

/// 一个地址：去掉首尾空白，不能为空。
fn address(id: &str, api: &str, url: &str) -> Result<String, String> {
    let url = url.trim();
    if url.is_empty() {
        return Err(format!(
            "provider \"{id}\" needs a baseURL for api \"{api}\""
        ));
    }
    Ok(url.to_owned())
}

/// 一条路由的各个地址，第一个是 `api` 与 `baseURL`（见模块说明）。协议要是支持的三种，同一种只能有一个地址。
pub fn endpoints(id: &str, profile: &Profile) -> Result<Vec<(ModelApi, String)>, String> {
    let primary = profile
        .api
        .as_deref()
        .ok_or_else(|| format!("provider \"{id}\" needs an api"))?;
    let mut endpoints = Vec::new();
    let named = std::iter::once((primary, profile.base_url.as_deref().unwrap_or_default())).chain(
        profile
            .base_urls
            .iter()
            .map(|(api, url)| (api.as_str(), url.as_str())),
    );
    for (name, url) in named {
        let api = model_api(name).ok_or_else(|| {
            format!("provider \"{id}\" names api \"{name}\", which is not supported")
        })?;
        if endpoints.iter().any(|(existing, _)| *existing == api) {
            return Err(format!(
                "provider \"{id}\" gives api \"{name}\" more than one baseURL"
            ));
        }
        endpoints.push((api, address(id, name, url)?));
    }
    Ok(endpoints)
}

/// 检查自定义请求头：名字是合法的 HTTP 头名，值能放进请求头（与 key 一样只收可见的 ASCII 与空格）。
pub fn check_headers(id: &str, headers: &BTreeMap<String, String>) -> Result<(), String> {
    for (name, value) in headers {
        if reqwest::header::HeaderName::from_bytes(name.as_bytes()).is_err() {
            return Err(format!(
                "provider \"{id}\" has a request header with an invalid name: {name:?}"
            ));
        }
        if !value
            .bytes()
            .all(|byte| byte == b' ' || (0x21..=0x7e).contains(&byte))
        {
            return Err(format!(
                "provider \"{id}\" has a request header {name:?} whose value no HTTP header can carry"
            ));
        }
    }
    Ok(())
}

/// `llm-pi-ai` 行配置里的全部路由，按文件里的顺序。解析不了的条目跳过并记日志。
pub fn providers(config: Option<&Value>) -> Vec<(String, Profile)> {
    let Some(entries) = config
        .and_then(|config| config.get("providers"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(
            |(id, value)| match serde_json::from_value::<Profile>(value.clone()) {
                Ok(profile) => Some((id.clone(), profile)),
                Err(error) => {
                    tracing::warn!(provider = id, "skipped model provider: {error}");
                    None
                }
            },
        )
        .collect()
}

/// 用户没选回复长度时用的值。只认 OpenAI 官方地址：第三方服务可能不认识这个参数而拒绝请求，由用户自己选。
fn automatic_verbosity(url: &str, model: &str) -> Option<Verbosity> {
    let official =
        reqwest::Url::parse(url).is_ok_and(|url| url.host_str() == Some("api.openai.com"));
    official
        .then(|| ftai_llm::default_verbosity(model))
        .flatten()
}

/// 校验一条路由并换成模型路由（llm-pi-ai 的 resolveRouteModels 在没有内置目录时的规则）：协议支持两种 OpenAI 协议与
/// Anthropic Messages，每个协议的地址不空（[`endpoints`]），要有至少一个模型，模型 id 不空不重复、走的协议有地址，请求头合法。收不收图、能不能选思考强度看设置页上的开关
/// （`images`、`reasoning`）。
pub fn route(id: &str, profile: &Profile) -> Result<Route, String> {
    let endpoints = endpoints(id, profile)?;
    if profile.preset == Some(GatewayPreset::Magpie) {
        crate::magpie::validate(&endpoints)?;
        if profile.api_key_env.is_some() || !profile.headers.is_empty() {
            return Err(
                "the local Magpie preset does not accept credentials or custom headers".into(),
            );
        }
    }
    if profile.models.is_empty() {
        return Err(format!("provider \"{id}\" lists no models"));
    }
    check_headers(id, &profile.headers)?;
    let mut models: Vec<ModelSpec> = Vec::new();
    for model in &profile.models {
        if model.id.is_empty() {
            return Err(format!("provider \"{id}\" has a model with an empty id"));
        }
        if models.iter().any(|existing| existing.id == model.id) {
            return Err(format!(
                "provider \"{id}\" lists model \"{}\" more than once",
                model.id
            ));
        }
        // 模型走的协议要有地址：没写的走第一个地址
        let api = match model.api.as_deref() {
            None => endpoints[0].0,
            Some(name) => model_api(name)
                .filter(|api| endpoints.iter().any(|(existing, _)| existing == api))
                .ok_or_else(|| {
                    format!(
                        "provider \"{id}\" has model \"{}\" on api \"{name}\", which has no baseURL here",
                        model.id
                    )
                })?,
        };
        models.push(ModelSpec {
            id: model.id.clone(),
            name: model.name.clone().unwrap_or_else(|| model.id.clone()),
            api,
            context_window: model
                .context_window
                .filter(|value| *value > 0)
                .unwrap_or(DEFAULT_CONTEXT_WINDOW),
            max_output_tokens: model
                .max_tokens
                .filter(|value| *value > 0)
                .unwrap_or(DEFAULT_MAX_TOKENS),
            reasoning_efforts: if model.reasoning == Some(true) {
                REASONING_EFFORTS.map(str::to_owned).to_vec()
            } else {
                Vec::new()
            },
            default_reasoning_effort: (model.reasoning == Some(true))
                .then(|| DEFAULT_REASONING_EFFORT.to_owned()),
            images: model.images.unwrap_or(false),
            hidden: false,
            reserve_output: model.max_tokens.is_some(),
            verbosity: model.verbosity.or_else(|| {
                let (_, url) = endpoints.iter().find(|(existing, _)| *existing == api)?;
                automatic_verbosity(url, &model.id)
            }),
            compat: None,
        });
    }
    Ok(Route {
        route: ModelRoute {
            provider: id.to_owned(),
            display_name: profile
                .display_name
                .clone()
                .unwrap_or_else(|| id.to_owned()),
            models,
        },
        endpoints,
        key_ref: profile.api_key_env.clone(),
        headers: profile.headers.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn local_gateway_round_trip_does_not_claim_other_providers_or_allow_secrets() {
        let mut saved = json!({
            "api":"openai-completions", "baseURL":"http://127.0.0.1:4577/v1",
            "models":[{"id":"group/test"}]
        });
        let plain: Profile = serde_json::from_value(saved.clone()).unwrap();
        assert_eq!(plain.preset, None);
        assert_eq!(serde_json::to_value(plain).unwrap(), saved);
        saved["preset"] = json!("magpie");
        let mut gateway: Profile = serde_json::from_value(saved.clone()).unwrap();
        assert_eq!(serde_json::to_value(&gateway).unwrap(), saved);
        let model = route("local", &gateway).unwrap();
        assert_eq!(model.key_ref, None);
        assert_eq!(model.route.models[0].id, "group/test");
        gateway.api_key_env = Some("KEY".into());
        assert!(route("local", &gateway).is_err());
        gateway.api_key_env = None;
        gateway
            .headers
            .insert("authorization".into(), "invalid".into());
        assert!(route("local", &gateway).is_err());
    }

    #[test]
    fn verbosity_defaults_only_on_the_official_openai_address() {
        let resolved = |url: &str, model: Value| {
            let saved = json!({ "api": "openai-responses", "baseURL": url, "models": [model] });
            let profile: Profile = serde_json::from_value(saved.clone()).unwrap();
            // 自动不写进配置，选了的原样写回
            assert_eq!(serde_json::to_value(&profile).unwrap(), saved);
            route("custom-a", &profile).unwrap().route.models[0].verbosity
        };
        let official = "https://api.openai.com/v1";
        let third_party = "https://api.openai.com.example.com/v1";
        let gpt = json!({ "id": "gpt-6.3-astra" });
        let chosen = json!({ "id": "gpt-6.3-astra", "verbosity": "medium" });
        assert_eq!(resolved(official, gpt.clone()), Some(Verbosity::Low));
        assert_eq!(resolved(third_party, gpt), None);
        for url in [official, third_party] {
            assert_eq!(resolved(url, chosen.clone()), Some(Verbosity::Medium));
        }
        assert_eq!(resolved(official, json!({ "id": "o3" })), None);
    }

    #[test]
    fn key_refs_follow_the_settings_page() {
        assert_eq!(key_ref_for("custom-1a2b3c4d"), "CUSTOM_1A2B3C4D_API_KEY");
    }

    #[test]
    fn anthropic_routes_carry_their_request_headers() {
        let config = json!({ "providers": {
            "custom-d": { "displayName": "Anthropic", "api": "anthropic-messages", "baseURL": "https://api.anthropic.com",
                "apiKeyEnv": "CUSTOM_D_API_KEY", "models": [{ "id": "claude-opus-5-5", "reasoning": true }],
                "headers": { "anthropic-beta": "context-1m-2025-08-07" } },
            "custom-e": { "displayName": "E", "api": "anthropic-messages", "baseURL": "http://x", "models": [{ "id": "m" }],
                "headers": { "bad name": "v" } },
        } });
        let listed = providers(Some(&config));
        assert_eq!(
            protocol_of(listed[0].1.api.as_deref()),
            "anthropic-messages"
        );
        let d = route(&listed[0].0, &listed[0].1).unwrap();
        assert_eq!(d.route.models[0].api, ModelApi::AnthropicMessages);
        assert_eq!(d.headers["anthropic-beta"], "context-1m-2025-08-07");
        assert!(listed[0].1.unsupported.is_empty());
        // 请求头照原样写回，放在模型之后
        assert!(
            serde_json::to_string(&listed[0].1)
                .unwrap()
                .ends_with(r#""headers":{"anthropic-beta":"context-1m-2025-08-07"}}"#)
        );
        // 头名不合法的路由不注册
        assert!(route(&listed[1].0, &listed[1].1).is_err());
        let mut values = BTreeMap::new();
        values.insert("x-ok".to_owned(), "a b".to_owned());
        assert!(check_headers("p", &values).is_ok());
        values.insert("x-bad".to_owned(), "换行\n".to_owned());
        assert!(check_headers("p", &values).is_err());
    }

    #[test]
    fn gemini_routes_register_with_google_generative_ai_api() {
        let config = json!({ "providers": {
            "custom-g": {
                "displayName": "Google Gemini",
                "api": "google-generative-ai",
                "baseURL": "https://generativelanguage.googleapis.com/v1beta",
                "apiKeyEnv": "CUSTOM_G_API_KEY",
                "models": [{ "id": "gemini-3.1-pro-preview", "images": true, "reasoning": true }]
            }
        } });
        let listed = providers(Some(&config));
        assert_eq!(
            protocol_of(listed[0].1.api.as_deref()),
            "google-generative-ai"
        );
        let g = route(&listed[0].0, &listed[0].1).unwrap();
        assert_eq!(g.route.models[0].api, ModelApi::GoogleGenerativeAi);
        assert!(g.route.models[0].images);
        assert!(!g.route.models[0].reasoning_efforts.is_empty());
    }
}

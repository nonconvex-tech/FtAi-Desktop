//! 旧版的模型提供方到新版的模型路由（同 0.12 导入器的 `providers.ts`），纯函数，输入是旧版的
//! `models.json`。
//!
//! - 内置的两个提供方固定对应 ftai-account 发布的路由。
//! - 用户自己加的第三方提供方建成 llm-pi-ai 的路由，写法同新版设置页。新版按路由指定协议，旧版按模型：单个模型的协议与提供方
//!   不同时，按协议拆成两条路由。
//! - 对应记在台账：`provider` 是名称到路由（拆开时是提供方本身协议的那条），拆到另一条路由的模型另记 `provider-model`。
//!   会话与默认模型的选择经 [`route_of`] 查它。

use ftai_plugin_providers::profile::{Profile, ProviderModel, key_ref_for};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::errors::ImportError;
use crate::ledger::Ledger;
use crate::legacy::js::{str_of, trim};
use crate::types::UnitStatus;

/// 内置的模型提供方（旧名称 → 路由 id）；下游发行版可经 [`crate::targets::LegacyImportExtension`] 追加。
pub const BUILTIN_ROUTES: [(&str, &str); 1] = [("FTAI", "ftai")];

/// 新版设置页能建的两种协议。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PiAiApi {
    Completions,
    Responses,
}

impl PiAiApi {
    fn of(key_type: Option<&str>) -> Option<PiAiApi> {
        match key_type? {
            "chat_completions" => Some(PiAiApi::Completions),
            "responses" => Some(PiAiApi::Responses),
            _ => None,
        }
    }

    /// 路由配置里的 `api`。
    pub fn id(self) -> &'static str {
        match self {
            PiAiApi::Completions => "openai-completions",
            PiAiApi::Responses => "openai-responses",
        }
    }

    /// 拆出的第二条路由名称后面加的协议名：协议的专有名称，不随界面语言变。
    fn label(self) -> &'static str {
        match self {
            PiAiApi::Completions => "Chat Completions",
            PiAiApi::Responses => "Responses",
        }
    }
}

/// 一条要建的路由：id 与写进 llm-pi-ai 的配置（providers 插件的 [`Profile`]，只填新版设置页读写的字段）。
#[derive(Debug, Clone, PartialEq)]
pub struct CustomRoute {
    pub id: String,
    pub profile: Profile,
}

/// 一个第三方提供方要建的路由，两条共用旧版的 key。第一条用原名称、记为提供方的对应：通常是提供方本身协议的那条；所有模型都
/// 单设了另一种协议时只有那一种的一条。
#[derive(Debug, Clone, PartialEq)]
pub struct ProviderPlan {
    pub routes: Vec<CustomRoute>,
    pub api_key: Option<String>,
}

/// 导入的路由 id：形状同新版设置页新建的（`custom-` 加 8 位十六进制），但由旧名称与协议算出，重跑得到同一个，写了路由还没记
/// 台账就退出时不会再建一条。
pub fn custom_route_id(name: &str, api: PiAiApi) -> String {
    let digest = Sha256::digest(format!("{name}\n{}", api.id()).as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("custom-{}", &hex[..8])
}

/// 正整数；其余不写，新版用默认值（0.12 同样不写 0 与小数）。新版的上限字段是 u32，超出的同样不写。
fn positive_integer(value: Option<&Value>) -> Option<u32> {
    let number = value?.as_f64()?;
    (number > 0.0 && number.fract() == 0.0 && number <= f64::from(u32::MAX))
        .then_some(number as u32)
}

fn is_http_url(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|url| url.scheme() == "http" || url.scheme() == "https")
}

fn model_of(entry: &Value, id: String) -> ProviderModel {
    let name = trim(str_of(entry, "name").unwrap_or(""));
    ProviderModel {
        id,
        name: (!name.is_empty()).then(|| name.to_owned()),
        context_window: positive_integer(entry.get("contextWindow")),
        max_tokens: positive_integer(entry.get("maxTokens")),
        // 旧版没有这一项，导入后按不收图处理，需要的话在设置页打开
        images: None,
        reasoning: None,
        verbosity: None,
        api: None,
    }
}

/// 一个第三方提供方要建的路由。
/// - 协议：`keyType` 对应新版的两种协议；模型单设的 `wireApi` 认不出时沿用提供方的。`supportsWebsockets` 新版没有，丢弃。
/// - 模型：id、名称、上下文窗口、输出上限照搬；不是正整数的上限不写；同一个 id 列了两次的取第一个（旧版按 id 找模型时也是第一个）。
/// - 新版设置页保存不了的（地址不是 http(s)、一个模型都没有）与新版没有的协议不导入：建出来也用不了、改不了。
///
/// `name` 是旧名称（已去掉首尾空白），新路由的显示名。不导入时返回原因码。
pub fn plan_provider(name: &str, provider: &Value) -> Result<ProviderPlan, &'static str> {
    let api = PiAiApi::of(str_of(provider, "keyType")).ok_or("provider-protocol-unsupported")?;
    let base_url = trim(str_of(provider, "baseUrl").unwrap_or(""));
    if !is_http_url(base_url) {
        return Err("provider-base-url-invalid");
    }

    // 按协议分组，提供方本身的协议排在最前
    let mut groups: Vec<(PiAiApi, Vec<ProviderModel>)> = vec![(api, Vec::new())];
    let mut seen = std::collections::HashSet::new();
    for entry in provider
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|entry| entry.is_object())
    {
        let id = trim(str_of(entry, "id").unwrap_or(""));
        if id.is_empty() || !seen.insert(id.to_owned()) {
            continue;
        }
        let model_api = PiAiApi::of(str_of(entry, "wireApi")).unwrap_or(api);
        let model = model_of(entry, id.to_owned());
        match groups.iter_mut().find(|(group, _)| *group == model_api) {
            Some((_, models)) => models.push(model),
            None => groups.push((model_api, vec![model])),
        }
    }
    groups.retain(|(_, models)| !models.is_empty());
    if groups.is_empty() {
        return Err("provider-no-models");
    }

    let routes = groups
        .into_iter()
        .enumerate()
        .map(|(index, (route_api, models))| {
            let id = custom_route_id(name, route_api);
            let display_name = if index == 0 {
                name.to_owned()
            } else {
                format!("{name} ({})", route_api.label())
            };
            CustomRoute {
                profile: Profile {
                    preset: None,
                    display_name: Some(display_name),
                    api: Some(route_api.id().to_owned()),
                    base_url: Some(base_url.to_owned()),
                    base_urls: Default::default(),
                    api_key_env: Some(key_ref_for(&id)),
                    models,
                    headers: Default::default(),
                    unsupported: Default::default(),
                },
                id,
            }
        })
        .collect();
    let api_key = trim(str_of(provider, "apiKey").unwrap_or(""));
    Ok(ProviderPlan {
        routes,
        api_key: (!api_key.is_empty()).then(|| api_key.to_owned()),
    })
}

/// 台账里拆到另一条路由的模型的键（同 0.12 的 `JSON.stringify([name, model])`）。
pub fn provider_model_key(name: &str, model: &str) -> String {
    serde_json::to_string(&[name, model]).expect("strings serialize")
}

/// 旧的提供方名称（已去掉首尾空白）与模型对应的新路由 id；没有对应（提供方已从旧版删除、按规则没导入）时为 None。
/// 提供方这一项失败了时报 `provider-not-imported`：引用它的会话与默认模型也记为失败，下次随提供方一起导，不写成没有模型选择
/// 后就再也补不上。
pub fn route_of(ledger: &Ledger, name: &str, model: &str) -> Result<Option<String>, ImportError> {
    route_of_with_builtins(ledger, name, model, &[])
}

pub fn route_of_with_builtins(
    ledger: &Ledger,
    name: &str,
    model: &str,
    extra_builtins: &[(String, String)],
) -> Result<Option<String>, ImportError> {
    if let Some((_, route)) = BUILTIN_ROUTES.iter().find(|(builtin, _)| *builtin == name) {
        return Ok(Some((*route).to_owned()));
    }
    if let Some((_, route)) = extra_builtins.iter().find(|(builtin, _)| builtin == name) {
        return Ok(Some(route.clone()));
    }
    let unit = ledger
        .unit("provider", name)
        .map_err(ImportError::unexpected)?;
    match unit.map(|unit| unit.status) {
        Some(UnitStatus::Failed) => {
            return Err(ImportError::new(
                "provider-not-imported",
                "the model provider of this selection has not been imported",
            ));
        }
        Some(UnitStatus::Done) => {}
        _ => return Ok(None),
    }
    let split = ledger
        .new_id("provider-model", &provider_model_key(name, model))
        .map_err(ImportError::unexpected)?;
    match split {
        Some(route) => Ok(Some(route)),
        None => ledger
            .new_id("provider", name)
            .map_err(ImportError::unexpected),
    }
}

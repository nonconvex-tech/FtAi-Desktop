//! 发现模型：向提供方的 `GET {baseURL}/models` 要清单（同 llm-pi-ai 的 discoverModels）。Anthropic Messages 照 Anthropic
//! 的写法请求 `{baseURL}/v1/models?limit=1000`，带 `x-api-key` 与 `anthropic-version`；Google Gemini API 请求
//! `{baseURL}/models?pageSize=1000`，带 `x-goog-api-key`。
//! 清单在 `data` 数组（OpenAI、Anthropic）、`models` 数组（Google Gemini）或以 id 为键的 `models` 对象里；名称、上下文窗口与输出上限按几种
//! 常见的字段名依次取。路由的自定义请求头照样带上。响应最多读 4 MiB。失败给出技术说明（界面原样显示，不翻译）。

use std::collections::BTreeMap;

use futures::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;

use crate::profile::ProviderModel;

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const USER_AGENT: &str = concat!("ftai-rust-host/", env!("CARGO_PKG_VERSION"));

/// 检查 API key（同 0.12 的 `llm` 的 normalizeApiKey）：去掉首尾空白后不能为空，只能是可见的 ASCII 字符。
pub fn usable_key(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Err(
            "this provider's API key is blank; enter it, or clear it to probe unauthenticated"
                .into(),
        );
    }
    if !value.bytes().all(|byte| (0x21..=0x7e).contains(&byte)) {
        return Err("this provider's API key contains characters no HTTP header can carry; paste the raw key only".into());
    }
    Ok(value.to_owned())
}

/// 清单的地址。Anthropic 的 `baseURL` 不带 `/v1`（同请求模型时，见 `ftai_llm::messages`），一页最多 1000 个；
/// Google Gemini 默认每页只给 50 个，加 `pageSize=1000` 一次拉全。
fn listing_url(protocol: &str, base_url: &str) -> String {
    let base = base_url.trim_end_matches('/');
    match protocol {
        "anthropic-messages" => {
            if base.ends_with("/v1") {
                format!("{base}/models?limit=1000")
            } else {
                format!("{base}/v1/models?limit=1000")
            }
        }
        "google-generative-ai" => format!("{base}/models?pageSize=1000"),
        _ => format!("{base}/models"),
    }
}

/// 取一个提供方的模型清单。
pub async fn discover(
    http: &reqwest::Client,
    protocol: &str,
    base_url: &str,
    api_key: Option<&str>,
    headers: &BTreeMap<String, String>,
) -> Result<Vec<ProviderModel>, String> {
    let listing = fetch_listing(http, protocol, base_url, api_key, headers).await?;
    read_listing(&listing)
}

pub(crate) async fn fetch_listing(
    http: &reqwest::Client,
    protocol: &str,
    base_url: &str,
    api_key: Option<&str>,
    headers: &BTreeMap<String, String>,
) -> Result<Value, String> {
    let url = listing_url(protocol, base_url);
    let mut defaults: Vec<(&str, String)> = vec![
        ("accept", "application/json".into()),
        ("user-agent", USER_AGENT.into()),
    ];
    if protocol == "anthropic-messages" {
        defaults.push((
            "anthropic-version",
            ftai_llm::messages::ANTHROPIC_VERSION.into(),
        ));
    }
    if let Some(key) = api_key {
        defaults.push(match protocol {
            "anthropic-messages" => ("x-api-key", key.to_owned()),
            "google-generative-ai" => ("x-goog-api-key", key.to_owned()),
            _ => ("authorization", format!("Bearer {key}")),
        });
    }
    // 自定义请求头最后放，同名时替换上面的默认值（同请求模型时）；名字与值在保存与获取前已经查过
    let mut map = HeaderMap::new();
    let pairs = defaults
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .chain(
            headers
                .iter()
                .map(|(name, value)| (name.clone(), value.clone())),
        );
    for (name, value) in pairs {
        let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) else {
            return Err(format!(
                "the request header {name:?} is not a valid HTTP header"
            ));
        };
        map.insert(name, value);
    }
    let response = http
        .get(&url)
        .headers(map)
        .send()
        .await
        .map_err(|_| format!("could not reach {url}"))?;
    read_response(response, &url).await
}

pub(crate) async fn read_response(response: reqwest::Response, url: &str) -> Result<Value, String> {
    let status = response.status();
    if !status.is_success() {
        let hint = if status.as_u16() == 401 || status.as_u16() == 403 {
            "; check the API key"
        } else {
            ""
        };
        return Err(format!("{url} answered {}{hint}", status.as_u16()));
    }
    let oversized = || format!("{url} answered with more than {MAX_RESPONSE_BYTES} bytes");
    if response
        .content_length()
        .is_some_and(|length| length as usize > MAX_RESPONSE_BYTES)
    {
        return Err(oversized());
    }
    let mut body: Vec<u8> = Vec::new();
    let mut chunks = response.bytes_stream();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|_| format!("could not reach {url}"))?;
        body.extend_from_slice(&chunk);
        if body.len() > MAX_RESPONSE_BYTES {
            return Err(oversized());
        }
    }
    serde_json::from_slice(&body).map_err(|_| format!("{url} did not answer with JSON"))
}

fn label<'a>(candidates: impl IntoIterator<Item = Option<&'a Value>>) -> Option<String> {
    candidates
        .into_iter()
        .flatten()
        .find_map(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn capacity<'a>(candidates: impl IntoIterator<Item = Option<&'a Value>>) -> Option<u32> {
    candidates
        .into_iter()
        .flatten()
        .find_map(Value::as_u64)
        .filter(|value| *value > 0)
        .map(|value| value.min(u64::from(u32::MAX)) as u32)
}

/// 清单的三种形状：`data` 数组（OpenAI/Anthropic）、`models` 数组（Google Gemini）、`models` 对象（models.dev）。
pub fn read_listing(listing: &Value) -> Result<Vec<ProviderModel>, String> {
    read_listing_with_api(listing, |_| None)
}

pub(crate) fn read_listing_with_api(
    listing: &Value,
    api: impl Fn(&Value) -> Option<String>,
) -> Result<Vec<ProviderModel>, String> {
    let entries: Vec<(Option<&str>, &Value)> = if let Some(data) =
        listing.get("data").and_then(Value::as_array)
    {
        data.iter().map(|raw| (None, raw)).collect()
    } else if let Some(models) = listing.get("models").and_then(Value::as_array) {
        models
            .iter()
            .filter(|raw| raw.is_object())
            .map(|raw| (None, raw))
            .collect()
    } else {
        listing
                .get("models")
                .and_then(Value::as_object)
                .ok_or_else(|| {
                    "the endpoint's model listing has neither a \"data\" array nor a \"models\" list; enter this provider's models by hand".to_owned()
                })?
                .iter()
                .filter(|(_, raw)| raw.is_object())
                .map(|(key, raw)| (Some(key.as_str()), raw))
                .collect()
    };
    let mut models = Vec::new();
    for (key, entry) in entries {
        // Google Gemini 清单会列出 embedding / imagen / veo 等非对话模型，按 supportedGenerationMethods 只保留支持 generateContent 的
        if let Some(methods) = entry
            .get("supportedGenerationMethods")
            .and_then(Value::as_array)
            && !methods
                .iter()
                .any(|method| method.as_str() == Some("generateContent"))
        {
            continue;
        }
        let raw_name = entry.get("name").and_then(Value::as_str);
        let gemini_resource = raw_name.and_then(|name| name.strip_prefix("models/"));
        let Some(id) = key
            .filter(|key| !key.is_empty())
            .map(str::to_owned)
            .or_else(|| label([entry.get("id")]))
            .or_else(|| {
                gemini_resource
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
            })
        else {
            continue;
        };
        // Gemini 的 `name` 是资源路径（`models/gemini-...`），展示名在 `displayName`，不能拿资源路径当名字
        let name = if gemini_resource.is_some() {
            label([entry.get("displayName"), entry.get("display_name")])
        } else {
            label([
                entry.get("name"),
                entry.get("display_name"),
                entry.get("displayName"),
            ])
        }
        .unwrap_or_else(|| id.clone());
        let context_window = capacity([
            entry.get("contextWindow"),
            entry.get("context_window"),
            entry.get("context_length"),
            entry.get("max_input_tokens"),
            entry.get("inputTokenLimit"),
            entry.pointer("/limit/context"),
        ]);
        let max_tokens = capacity([
            entry.get("maxOutputTokens"),
            entry.get("max_output_tokens"),
            entry.get("maxTokens"),
            entry.get("max_tokens"),
            entry.get("outputTokenLimit"),
            entry.pointer("/limit/output"),
            entry.pointer("/top_provider/max_completion_tokens"),
        ]);
        models.push(ProviderModel {
            id,
            name: Some(name),
            context_window,
            max_tokens,
            images: accepts_images(entry),
            reasoning: reasons(entry),
            verbosity: None,
            // 未声明原生协议的普通服务沿用设置页的推断。
            api: api(entry),
        });
    }
    Ok(models)
}

/// 清单里写明了输入模态时据此预填「支持图片」（OpenRouter 的 `architecture.input_modalities`、models.dev 的
/// `modalities.input`、Anthropic 的 `capabilities.image_input`）；没写就不填，由用户自己开。
fn accepts_images(entry: &Value) -> Option<bool> {
    if let Some(flag) = entry
        .pointer("/capabilities/image_input/supported")
        .and_then(Value::as_bool)
    {
        return Some(flag);
    }
    [
        entry.pointer("/architecture/input_modalities"),
        entry.pointer("/modalities/input"),
    ]
    .into_iter()
    .flatten()
    .find_map(Value::as_array)
    .map(|modalities| {
        modalities
            .iter()
            .any(|modality| modality.as_str() == Some("image"))
    })
}

/// 清单里写明了支持推理时据此预填「思考强度」（OpenRouter 的 `supported_parameters` 含 reasoning、
/// models.dev 的 `reasoning`、Anthropic 的 `capabilities.thinking`、Google Gemini 的 `thinking`）；没写就不填。
fn reasons(entry: &Value) -> Option<bool> {
    if let Some(flag) = entry
        .get("reasoning")
        .or_else(|| entry.get("thinking"))
        .or_else(|| entry.pointer("/capabilities/thinking/supported"))
        .and_then(Value::as_bool)
    {
        return Some(flag);
    }
    entry
        .get("supported_parameters")
        .and_then(Value::as_array)
        .map(|parameters| {
            parameters.iter().any(|parameter| {
                matches!(parameter.as_str(), Some("reasoning" | "reasoning_effort"))
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_both_listing_shapes() {
        let openai = read_listing(&json!({ "data": [
            { "id": "gpt-x", "context_window": 128000 },
            { "id": "m2", "display_name": "Model 2", "top_provider": { "max_completion_tokens": 4096 } },
            { "object": "model" },
        ] }))
        .unwrap();
        assert_eq!(openai.len(), 2);
        assert_eq!(openai[0].name.as_deref(), Some("gpt-x"));
        assert_eq!(openai[0].context_window, Some(128_000));
        assert_eq!(openai[1].name.as_deref(), Some("Model 2"));
        assert_eq!(openai[1].max_tokens, Some(4096));
        let keyed = read_listing(&json!({ "models": { "k1": { "name": "K1", "limit": { "context": 9, "output": 3 } }, "bad": 1 } })).unwrap();
        assert_eq!(keyed.len(), 1);
        assert_eq!(keyed[0].id, "k1");
        assert_eq!(
            (keyed[0].context_window, keyed[0].max_tokens),
            (Some(9), Some(3))
        );
        assert!(read_listing(&json!({ "items": [] })).is_err());
    }

    #[test]
    fn image_support_is_prefilled_only_when_the_listing_says() {
        let listed = read_listing(&json!({ "data": [
            { "id": "vision", "architecture": { "input_modalities": ["text", "image"] } },
            { "id": "text", "architecture": { "input_modalities": ["text"] } },
            { "id": "unknown" },
        ] }))
        .unwrap();
        assert_eq!(
            listed.iter().map(|model| model.images).collect::<Vec<_>>(),
            [Some(true), Some(false), None]
        );
        let keyed = read_listing(
            &json!({ "models": { "k": { "modalities": { "input": ["image", "text"] } } } }),
        )
        .unwrap();
        assert_eq!(keyed[0].images, Some(true));
    }

    #[test]
    fn reasoning_is_prefilled_only_when_the_listing_says() {
        let listed = read_listing(&json!({ "data": [
            { "id": "r", "supported_parameters": ["tools", "reasoning"] },
            { "id": "plain", "supported_parameters": ["tools"] },
            { "id": "flagged", "reasoning": true },
            { "id": "unknown" },
        ] }))
        .unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|model| model.reasoning)
                .collect::<Vec<_>>(),
            [Some(true), Some(false), Some(true), None]
        );
    }

    #[test]
    fn reads_the_anthropic_listing() {
        let listed = read_listing(&json!({ "data": [{
            "id": "claude-opus-5-5", "display_name": "Claude Opus 5.5", "max_input_tokens": 1000000, "max_tokens": 128000,
            "capabilities": { "image_input": { "supported": true }, "thinking": { "supported": true } },
        }, { "id": "plain", "capabilities": { "image_input": { "supported": false }, "thinking": { "supported": false } } }],
            "has_more": false }))
        .unwrap();
        assert_eq!(listed[0].name.as_deref(), Some("Claude Opus 5.5"));
        assert_eq!(
            (listed[0].context_window, listed[0].max_tokens),
            (Some(1_000_000), Some(128_000))
        );
        assert_eq!(
            (listed[0].images, listed[0].reasoning),
            (Some(true), Some(true))
        );
        assert_eq!(
            (listed[1].images, listed[1].reasoning),
            (Some(false), Some(false))
        );
        assert_eq!(
            listing_url("anthropic-messages", "https://api.anthropic.com/"),
            "https://api.anthropic.com/v1/models?limit=1000"
        );
        assert_eq!(
            listing_url("anthropic-messages", "https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/models?limit=1000"
        );
        assert_eq!(
            listing_url("openai-completions", "https://api.deepseek.com"),
            "https://api.deepseek.com/models"
        );
    }

    #[test]
    fn reads_the_gemini_listing() {
        let listed = read_listing(&json!({ "models": [
            {
                "name": "models/gemini-2.5-pro",
                "displayName": "Gemini 2.5 Pro",
                "inputTokenLimit": 1048576,
                "outputTokenLimit": 65536,
                "supportedGenerationMethods": ["generateContent", "countTokens"],
                "thinking": true
            },
            {
                "name": "models/text-embedding-004",
                "displayName": "Text Embedding 004",
                "inputTokenLimit": 2048,
                "outputTokenLimit": 1,
                "supportedGenerationMethods": ["embedContent"]
            },
            {
                "name": "models/gemini-2.0-flash",
                "inputTokenLimit": 1048576,
                "outputTokenLimit": 8192,
                "supportedGenerationMethods": ["generateContent"],
                "thinking": false
            }
        ] }))
        .unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, "gemini-2.5-pro");
        assert_eq!(listed[0].name.as_deref(), Some("Gemini 2.5 Pro"));
        assert_eq!(
            (listed[0].context_window, listed[0].max_tokens),
            (Some(1_048_576), Some(65_536))
        );
        assert_eq!(listed[0].reasoning, Some(true));
        assert_eq!(listed[0].images, None);
        assert_eq!(listed[1].id, "gemini-2.0-flash");
        assert_eq!(listed[1].name.as_deref(), Some("gemini-2.0-flash"));
        assert_eq!(listed[1].reasoning, Some(false));
        assert_eq!(
            listing_url(
                "google-generative-ai",
                "https://generativelanguage.googleapis.com/v1beta/"
            ),
            "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000"
        );
    }

    #[test]
    fn keys_are_checked_like_0_12() {
        assert_eq!(usable_key("  sk-abc \n").unwrap(), "sk-abc");
        assert!(usable_key("   ").is_err());
        assert!(usable_key("sk 中文").is_err());
    }
}

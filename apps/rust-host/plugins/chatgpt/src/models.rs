//! 只使用当前注册的公开模型目录，不回退到 API Key 目录或内置模型名。
use std::collections::HashSet;
use std::time::Duration;

use ftai_ext::{
    ModelApi, ModelCompat, ModelSpec, ResponsesCompat, ResponsesInstructions, ResponsesTools,
};
use ftai_llm::{ErrorCode, LlmError};
use serde::Deserialize;
use serde_json::Value;

use crate::{Issue, Model};

pub(super) const API: &str = "https://api.openai.com/v1";

#[derive(Deserialize)]
struct Catalog {
    models: Vec<Value>,
}

#[derive(Deserialize)]
struct Entry {
    slug: String,
    display_name: String,
    visibility: String,
    context_window: Option<u32>,
    max_output_tokens: Option<u32>,
    input_modalities: Option<Vec<String>>,
    supported_reasoning_levels: Option<Vec<Value>>,
    default_reasoning_level: Option<String>,
    support_verbosity: Option<bool>,
    default_verbosity: Option<Value>,
}

fn parse(catalog: Catalog) -> Result<Vec<ModelSpec>, Issue> {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for row in catalog.models {
        let Ok(entry) = serde_json::from_value::<Entry>(row) else {
            continue;
        };
        if entry.visibility != "list"
            || entry.display_name.trim().is_empty()
            || entry.slug.trim().is_empty()
            || !seen.insert(entry.slug.clone())
        {
            continue;
        }
        let efforts: Vec<_> = entry
            .supported_reasoning_levels
            .iter()
            .flatten()
            .filter_map(|level| {
                level
                    .get("effort")
                    .unwrap_or(level)
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .collect();
        // 未声明容量时沿用自定义提供方的本地估算，不将其发送为服务端硬上限。
        let context_window = entry.context_window.filter(|n| *n > 0).unwrap_or(262_144);
        let max_output = entry.max_output_tokens.filter(|n| *n > 0);
        models.push(ModelSpec {
            id: entry.slug,
            name: entry.display_name,
            api: ModelApi::OpenaiResponses,
            context_window,
            max_output_tokens: max_output.unwrap_or(32_768).min(context_window),
            reserve_output: max_output.is_some(),
            default_reasoning_effort: entry
                .default_reasoning_level
                .filter(|effort| efforts.contains(effort)),
            reasoning_efforts: efforts,
            images: entry
                .input_modalities
                .is_some_and(|values| values.iter().any(|v| v == "image")),
            hidden: false,
            // 目录说支持才带，取目录给的默认值；认不出的取值当作没给，不因此丢掉这个模型
            verbosity: entry
                .default_verbosity
                .filter(|_| entry.support_verbosity == Some(true))
                .and_then(|value| serde_json::from_value(value).ok()),
            compat: Some(ModelCompat::Responses(ResponsesCompat {
                instructions: ResponsesInstructions::Instructions,
                tools: ResponsesTools::Namespace,
                supports_max_output_tokens: false,
                supports_temperature: false,
            })),
        });
    }
    if models.is_empty() {
        Err(Issue::NoModels)
    } else {
        Ok(models)
    }
}

impl From<&ModelSpec> for Model {
    fn from(spec: &ModelSpec) -> Self {
        Self {
            id: spec.id.clone(),
            name: spec.name.clone(),
            images: spec.images,
            reasoning_efforts: spec.reasoning_efforts.clone(),
        }
    }
}

fn classify(code: Option<&str>, status: Option<u16>) -> Option<Issue> {
    match code {
        Some("subscription_sharing_usage_limit_exceeded") => Some(Issue::Limited),
        Some(
            "subscription_sharing_usage_unavailable" | "subscription_sharing_user_unavailable",
        ) => Some(Issue::Unavailable),
        Some("subscription_sharing_user_not_eligible") => Some(Issue::Restricted),
        Some(
            "subscription_sharing_unsupported_capability"
            | "subscription_sharing_route_not_supported",
        ) => Some(Issue::Unsupported),
        Some(
            "chatpass_v2_scope_not_authorized"
            | "chatpass_v2_invalid_authorization_context"
            | "subscription_sharing_invalid_user",
        ) => Some(Issue::Permission),
        _ => match status {
            Some(401) => Some(Issue::Permission),
            Some(403) => Some(Issue::Restricted),
            Some(503) => Some(Issue::Unavailable),
            _ => None,
        },
    }
}

pub(super) fn failure(error: &LlmError) -> Option<Issue> {
    classify(
        error.provider.as_ref().and_then(|p| p.code.as_deref()),
        error.status,
    )
    .or_else(|| (error.code == ErrorCode::ModelUnavailable).then_some(Issue::NoModels))
}

pub(super) async fn discover(
    client: &reqwest::Client,
    token: &str,
) -> Result<Vec<ModelSpec>, Issue> {
    let response = client
        .get(format!("{API}/models"))
        .timeout(Duration::from_secs(15))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| Issue::Network)?;
    let status = response.status();
    if !status.is_success() {
        let body = response.json::<Value>().await.unwrap_or_default();
        let code = body.pointer("/error/code").and_then(Value::as_str);
        return Err(classify(code, Some(status.as_u16())).unwrap_or(Issue::Unavailable));
    }
    parse(response.json().await.map_err(|_| Issue::Unavailable)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn list_only_in_server_order_and_without_guessing_capabilities() {
        let models = parse(Catalog { models: vec![
            json!({"visibility":"hide", "slug":"hidden", "display_name":"Hidden"}),
            json!({"visibility":"list", "slug":"z", "display_name":"First", "input_modalities":["image","text"],
                "context_window":400000, "default_reasoning_level":"medium", "supported_reasoning_levels":[{"effort":"medium"},{"effort":"high"}]}),
            json!({"visibility":"list", "slug":"a", "display_name":"Second"}),
            json!({"visibility":"list", "slug":"z", "display_name":"Duplicate"}),
        ]}).unwrap();
        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["z", "a"]
        );
        assert!(models[0].images && !models[1].images);
        assert_eq!(models[0].context_window, 400000);
        assert_eq!(models[0].reasoning_efforts, ["medium", "high"]);
        assert_eq!(
            models[0].default_reasoning_effort.as_deref(),
            Some("medium")
        );
        assert!(models[1].reasoning_efforts.is_empty());
        assert!(matches!(
            models[0].compat,
            Some(ModelCompat::Responses(ResponsesCompat {
                tools: ResponsesTools::Namespace,
                supports_max_output_tokens: false,
                supports_temperature: false,
                ..
            }))
        ));
        assert_eq!(parse(Catalog { models: vec![] }), Err(Issue::NoModels));
    }

    #[test]
    fn verbosity_follows_the_catalog_and_unknown_values_keep_the_model() {
        let row = |slug: &str, support: Value, default: Value| {
            json!({"visibility":"list", "slug":slug, "display_name":slug,
                "support_verbosity":support, "default_verbosity":default})
        };
        let models = parse(Catalog {
            models: vec![
                row("low", json!(true), json!("low")),
                row("unsupported", json!(false), json!("low")),
                row("no-default", json!(true), Value::Null),
                row("unknown", json!(true), json!("terse")),
            ],
        })
        .unwrap();
        assert_eq!(
            models.iter().map(|m| m.verbosity).collect::<Vec<_>>(),
            [Some(ftai_ext::Verbosity::Low), None, None, None]
        );
    }

    #[test]
    fn discovered_model_drives_the_shared_responses_builder() {
        let mut specs = parse(Catalog {
            models: vec![json!({
                "visibility":"list", "slug":"model-id", "display_name":"Model"
            })],
        })
        .unwrap();
        let request = ftai_llm::Request {
            provider: crate::PROVIDER.into(),
            model: specs.pop().unwrap(),
            context: ftai_llm::context::Context {
                system_prompt: "Rules".into(),
                tools: vec![ftai_llm::ToolSpec::new(
                    "tool_search",
                    "Find",
                    &json!({"type":"object"}),
                )],
                ..Default::default()
            },
            reasoning_effort: None,
            session_id: Some("example".into()),
            max_output_tokens: Some(150),
            temperature: Some(0.5),
            stop: vec![],
        };
        let body = request.body(API);
        assert_eq!(body["instructions"], "Rules");
        assert_eq!(body["model"], "model-id");
        assert_eq!(body["tools"][0]["type"], "namespace");
        assert_eq!(body["tools"][0]["tools"][0]["name"], "tool_search");
        assert_eq!(body["store"], false);
        assert_eq!(body["stream"], true);
        assert!(body["input"].is_array());
        for key in ["previous_response_id", "temperature", "max_output_tokens"] {
            assert!(body.get(key).is_none());
        }
    }

    #[test]
    fn admission_is_not_revocation_and_rate_limit_is_not_quota() {
        assert_eq!(classify(None, Some(429)), None);
        assert_eq!(
            classify(Some("subscription_sharing_usage_limit_exceeded"), None),
            Some(Issue::Limited)
        );
        assert_eq!(classify(None, Some(401)), Some(Issue::Permission));
        assert_eq!(classify(None, Some(403)), Some(Issue::Restricted));
        assert_eq!(
            classify(Some("subscription_sharing_user_unavailable"), None),
            Some(Issue::Unavailable)
        );
    }
}

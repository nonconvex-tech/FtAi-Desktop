//! 服务商返回的失败：解析错误体，再按 HTTP 状态与服务商写在错误体里的类别字段分类。各协议共用。
//!
//! 分类看两样有约定的信息：HTTP 状态码，和服务商在错误体里给的类别字段（OpenAI 的 `error.code`/`type`、Anthropic 的
//! `error.type`、Google 的 `error.status` 与 `details`）。流已经开始后才报的错没有 HTTP 状态，按类别字段对应的状态分类。
//! 错误说明是给人读的文字，只在两处参与分类：上下文超限（它要触发压缩，各家没有统一的字段）与 Anthropic 的余额不足
//! （以 400 返回）。只看主错误：OpenRouter 把上游的错误体放在 `error.metadata.raw`，主错误取那一份；它的
//! `previous_errors` 是换到这家之前别家的失败，与这次失败无关，不参与。
//!
//! 只保留脱敏、限长的说明和诊断字段。失败的响应体可能回显请求、凭据或推理内容，不整份记入日志。

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::error::{ErrorCode, LlmError, is_context_overflow};
use ftai_ext::ProviderErrorDetails;

/// 失败里错误说明的最大字符数。
const MAX_MESSAGE_CHARS: usize = 4_000;

/// 错误体里与分类有关的部分。
#[derive(Debug, Default)]
struct ProviderError {
    /// 服务商给的错误说明。
    message: Option<String>,
    /// 类别字段的取值：`type`、字符串形式的 `code`、`status`。
    markers: Vec<String>,
    /// 错误体自己写的状态码（OpenRouter、Google 的数字 `code`，LiteLLM 一类写成字符串）。
    status: Option<u16>,
    details: ProviderErrorDetails,
    /// 错误体或 Google `RetryInfo` 的 `retryDelay`：服务端建议等待的毫秒数。
    retry_after_ms: Option<u64>,
    /// Google `QuotaFailure` 里有按天计的配额。按天的配额也会带一个几十秒的 `retryDelay`，但等这么久不会恢复。
    daily_quota: bool,
}

impl ProviderError {
    fn has(&self, marker: &str) -> bool {
        self.markers.iter().any(|value| value == marker)
    }
}

/// 解析错误体。认得这几种外形：`{ error: {...} }`（OpenAI、Anthropic、Google）、包在数组里的同样内容（Google 的 OpenAI
/// 兼容接口）、错误对象本身（流里的错误事件）、`{ error: "..." }` 与 `{ message }`、`{ detail }`。
fn parse(body: &Value) -> ProviderError {
    let body = match body {
        Value::Array(items) => items.first().unwrap_or(&Value::Null),
        Value::String(text) => {
            return ProviderError {
                message: non_empty(text),
                ..ProviderError::default()
            };
        }
        other => other,
    };
    let error = body
        .get("error")
        .filter(|error| error.is_object())
        .unwrap_or(body);
    let text = |key: &str| error.get(key).and_then(Value::as_str).and_then(non_empty);
    let field = |key: &str| error.get(key).or_else(|| body.get(key));
    let mut parsed = ProviderError {
        message: text("message")
            .or_else(|| text("detail"))
            .or_else(|| text("error")),
        details: ProviderErrorDetails {
            code: error.get("code").and_then(|value| match value {
                Value::Number(n) => Some(n.to_string()),
                Value::String(code) => diagnostic(code),
                _ => None,
            }),
            param: text("param").as_deref().and_then(diagnostic),
            request_id: field("request_id")
                .and_then(Value::as_str)
                .and_then(diagnostic),
        },
        retry_after_ms: field("retry_after_ms").and_then(Value::as_u64),
        // 流内错误常有笼统的 type 和更具体的 code，后者优先；实际 HTTP 状态仍优先于推断值。
        markers: ["code", "type", "status"]
            .into_iter()
            .filter_map(text)
            .collect(),
        status: ["code", "status"]
            .into_iter()
            .find_map(|key| status_value(error.get(key)?)),
        ..ProviderError::default()
    };
    for detail in error
        .get("details")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let kind = detail
            .get("@type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if kind.ends_with("google.rpc.RetryInfo") {
            parsed.retry_after_ms = detail
                .get("retryDelay")
                .and_then(Value::as_str)
                .and_then(duration_ms);
        } else if kind.ends_with("google.rpc.QuotaFailure") {
            parsed.daily_quota |= detail
                .get("violations")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|violation| violation.get("quotaId").and_then(Value::as_str))
                .any(|id| id.contains("PerDay"));
        }
    }
    // OpenRouter：上游的错误体原样放在 metadata.raw（字符串）里，说明、类别与 Google 的细节以它为准；
    // 状态码以 OpenRouter 这一层为准，它就是这次响应的状态
    if let Some(raw) = error.pointer("/metadata/raw").and_then(Value::as_str) {
        let upstream = parse(
            &serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::String(raw.to_owned())),
        );
        parsed = ProviderError {
            message: upstream.message.or(parsed.message),
            markers: upstream.markers.into_iter().chain(parsed.markers).collect(),
            status: parsed.status.or(upstream.status),
            details: ProviderErrorDetails {
                code: upstream.details.code.or(parsed.details.code),
                param: upstream.details.param.or(parsed.details.param),
                request_id: parsed.details.request_id.or(upstream.details.request_id),
            },
            retry_after_ms: upstream.retry_after_ms.or(parsed.retry_after_ms),
            daily_quota: upstream.daily_quota || parsed.daily_quota,
        };
    }
    parsed
}

fn non_empty(text: &str) -> Option<String> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// 写成数字或数字字符串的状态码。
fn status_value(value: &Value) -> Option<u16> {
    let status = match value {
        Value::Number(number) => number.as_u64()?,
        Value::String(text) => text.trim().parse().ok()?,
        _ => return None,
    };
    (100..600)
        .contains(&status)
        .then(|| u16::try_from(status).ok())
        .flatten()
}

/// Google 的时长写法（`"31s"`、`"0.5s"`）换成毫秒。
fn duration_ms(text: &str) -> Option<u64> {
    let seconds = text.trim().strip_suffix('s')?.parse::<f64>().ok()?;
    (seconds.is_finite() && seconds >= 0.0).then(|| (seconds * 1000.0).ceil() as u64)
}

/// 类别字段对应的 HTTP 状态（各家文档给的对应关系）：流里报错没有 HTTP 状态时按它分类。
fn marker_status(marker: &str) -> Option<u16> {
    Some(match marker {
        // Anthropic
        "invalid_request_error" => 400,
        "authentication_error" => 401,
        "billing_error" => 402,
        "permission_error" => 403,
        "not_found_error" => 404,
        "request_too_large" => 413,
        "rate_limit_error" => 429,
        "api_error" => 500,
        "timeout_error" => 504,
        "overloaded_error" => 529,
        // OpenAI
        "context_length_exceeded"
        | "unsupported_parameter"
        | "unsupported_value"
        | "invalid_parameter"
        | "invalid_value"
        | "missing_required_parameter" => 400,
        "model_not_found" | "model_decommissioned" | "model_retired" => 404,
        "rate_limit_exceeded" | "insufficient_quota" => 429,
        "server_error" => 500,
        // Responses 流内只给错误码时，按公开协议映射为与 HTTP 失败相同的分类。
        // 这里只决定是否可重试，授权、账号和额度恢复动作由注册方处理。
        "subscription_sharing_unsupported_capability" => 400,
        "subscription_sharing_invalid_user" => 401,
        "subscription_sharing_user_not_eligible"
        | "subscription_sharing_route_not_supported"
        | "chatpass_v2_scope_not_authorized"
        | "chatpass_v2_invalid_authorization_context" => 403,
        "subscription_sharing_usage_limit_exceeded" => 429,
        "subscription_sharing_usage_unavailable" | "subscription_sharing_user_unavailable" => 503,
        // Google
        "INVALID_ARGUMENT" | "FAILED_PRECONDITION" => 400,
        "UNAUTHENTICATED" => 401,
        "PERMISSION_DENIED" => 403,
        "NOT_FOUND" => 404,
        "RESOURCE_EXHAUSTED" => 429,
        "INTERNAL" => 500,
        "UNAVAILABLE" => 503,
        "DEADLINE_EXCEEDED" => 504,
        _ => return None,
    })
}

/// 按状态码分类，服务商的类别字段在同一状态里细分。没有状态码的只会是流里报的错。
fn code(status: Option<u16>, error: &ProviderError, message: &str) -> ErrorCode {
    let overflow = || {
        std::iter::once(message)
            .chain(error.markers.iter().map(String::as_str))
            .any(is_context_overflow)
    };
    match status {
        // 代理网关：上游的 WebSocket 在回复结束前断开（HTTP 502 或流里的错误事件）
        _ if error.has("upstream_websocket_closed") => ErrorCode::Transport,
        Some(401 | 403) => ErrorCode::Auth,
        Some(402) => ErrorCode::Quota,
        // 明确的用量上限优先于笼统的 rate_limit_error；流内失败也可能只有 code，没有状态码。
        Some(429)
            if error.has("subscription_sharing_usage_limit_exceeded")
                || error.has("insufficient_quota")
                || error.daily_quota =>
        {
            ErrorCode::Quota
        }
        Some(429) => ErrorCode::RateLimit,
        _ if model_unavailable(status, error, message) => ErrorCode::ModelUnavailable,
        Some(400 | 413 | 422) | None if overflow() => ErrorCode::ContextWindowExceeded,
        // Anthropic 的余额不足以 400 invalid_request_error 返回
        Some(400) if message.to_lowercase().contains("credit balance is too low") => {
            ErrorCode::Quota
        }
        Some(400 | 413 | 422) => ErrorCode::InvalidRequest,
        Some(408 | 504 | 522 | 524) => ErrorCode::Timeout,
        // 没有状态码：流已经开始，请求本身被接受了，之后的失败多是上游的临时故障
        Some(500..=599) | None => ErrorCode::Server,
        Some(_) => ErrorCode::Other,
    }
}

/// 服务商说这个模型不在了。OpenAI 系以 400、404、410 带 `model_not_found` 一类错误码，或只在说明里写「(The) model …
/// does not exist」「has been decommissioned」；New API 网关（FtAi 托管路由）以 503 返回「No available channel for model …」，
/// 没有专门的错误码，只能看说明。其余 503 是暂态，普通的 404 与参数错误也不算。
fn model_unavailable(status: Option<u16>, error: &ProviderError, message: &str) -> bool {
    const CODES: [&str; 3] = ["model_not_found", "model_decommissioned", "model_retired"];
    const PHRASES: [&str; 3] = [
        "does not exist",
        "has been decommissioned",
        "has been retired",
    ];
    let message = message.to_lowercase();
    match status {
        Some(503) => message.starts_with("no available channel for model "),
        Some(400 | 404 | 410) => {
            CODES.iter().any(|code| error.has(code))
                || ((message.starts_with("the model ") || message.starts_with("model "))
                    && PHRASES.iter().any(|phrase| message.contains(phrase)))
                // Google Gemini：不存在或不支持 generateContent 的模型以 404 NOT_FOUND 返回 `models/<id> is not found ...`
                || (status == Some(404)
                    && message.starts_with("models/")
                    && message.contains(" is not found"))
        }
        _ => false,
    }
}

/// 错误说明里常见的凭据换成占位（与界面语言无关）。
pub(crate) fn redact(message: &str) -> String {
    static SECRETS: LazyLock<[(Regex, &str); 3]> = LazyLock::new(|| {
        let regex = |pattern: &str| Regex::new(pattern).expect("secret pattern");
        [
            // 先整体吞掉「authorization=Bearer token」，免得两条规则各换一次
            (
                regex(
                    r#"(?i)(["']?(?:api[_-]?key|access[_-]?token|authorization)["']?\s*[:=]\s*)["']?(?:Bearer\s+)?[^\s,"'}]+"#,
                ),
                "${1}[redacted]",
            ),
            (
                regex(r"(?i)\bBearer\s+[A-Za-z0-9._~+/-]+=*"),
                "Bearer [redacted]",
            ),
            (regex(r"\bsk-[A-Za-z0-9_-]{12,}"), "sk-[redacted]"),
        ]
    });
    let mut message = message.to_owned();
    for (pattern, replacement) in SECRETS.iter() {
        message = pattern.replace_all(&message, *replacement).into_owned();
    }
    if message.chars().count() > MAX_MESSAGE_CHARS {
        message = message.chars().take(MAX_MESSAGE_CHARS).collect::<String>() + "…";
    }
    message
}

fn diagnostic(value: &str) -> Option<String> {
    // code / param / request_id 都是标识符，不接收多行内容或可能回显的凭据。
    let value = value.trim();
    (!value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:.[]/".contains(&b))
        && !value.starts_with("eyJ")
        && !value.starts_with("sk-")
        && redact(value) == value)
        .then(|| value.to_owned())
}

fn failure(
    http_status: Option<u16>,
    error: ProviderError,
    fallback: impl FnOnce() -> String,
    retry_after_ms: Option<u64>,
) -> LlmError {
    let status = http_status.or(error.status).or_else(|| {
        error
            .markers
            .iter()
            .find_map(|marker| marker_status(marker))
    });
    let message = error
        .message
        .as_ref()
        .or(error.details.code.as_ref())
        .cloned()
        .unwrap_or_else(fallback);
    let code = code(status, &error, &message);
    LlmError {
        status: http_status,
        retry_after_ms: retry_after_ms.or(error.retry_after_ms),
        provider: (error.details != ProviderErrorDetails::default())
            .then(|| Box::new(error.details)),
        ..LlmError::new(code, redact(&message))
    }
}

impl LlmError {
    /// HTTP 层的失败：状态码、响应体与 `retry-after` 一类响应头给的等待。
    pub(crate) fn from_http(status: u16, body: &str, retry_after_ms: Option<u64>) -> LlmError {
        let value =
            serde_json::from_str::<Value>(body).unwrap_or_else(|_| Value::String(body.to_owned()));
        let fallback = || {
            reqwest::StatusCode::from_u16(status)
                .ok()
                .and_then(|status| status.canonical_reason())
                .map_or_else(|| format!("HTTP {status}"), str::to_owned)
        };
        failure(Some(status), parse(&value), fallback, retry_after_ms)
    }

    /// 流里的错误可能包着此前的全部输出，不能把整个事件当作错误说明。
    pub(crate) fn from_stream(error: &Value) -> LlmError {
        failure(None, parse(error), || "Model stream failed".into(), None)
    }

    /// HTTP 头是实际接入点的诊断信息，优先于代理转发的上游值。不要用 response.id 冒充请求 ID。
    pub(crate) fn with_response_meta(
        mut self,
        request_id: Option<&str>,
        retry_after_ms: Option<u64>,
    ) -> Self {
        if let Some(id) = request_id.and_then(diagnostic) {
            self.provider
                .get_or_insert_with(Default::default)
                .request_id = Some(id);
        }
        self.retry_after_ms = retry_after_ms.or(self.retry_after_ms);
        self
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn http(status: u16, body: Value) -> LlmError {
        LlmError::from_http(status, &body.to_string(), None)
    }

    #[test]
    fn status_decides_and_markers_refine() {
        let cases = [
            (
                401,
                json!({ "error": { "message": "bad key" } }),
                ErrorCode::Auth,
            ),
            (
                402,
                json!({ "error": { "message": "Insufficient Balance" } }),
                ErrorCode::Quota,
            ),
            (
                429,
                json!({ "error": { "message": "You exceeded your current quota", "type": "insufficient_quota", "code": "insufficient_quota" } }),
                ErrorCode::Quota,
            ),
            (
                429,
                json!({ "error": { "message": "slow down" } }),
                ErrorCode::RateLimit,
            ),
            (
                400,
                json!({ "error": { "message": "max_tokens: 401 is below the minimum" } }),
                ErrorCode::InvalidRequest,
            ),
            (
                400,
                json!({ "error": { "message": "This model's maximum context length is 131072 tokens.", "code": "context_length_exceeded" } }),
                ErrorCode::ContextWindowExceeded,
            ),
            (
                400,
                json!({ "type": "error", "error": { "type": "invalid_request_error", "message": "Your credit balance is too low to access the Anthropic API." } }),
                ErrorCode::Quota,
            ),
            (
                504,
                json!({ "error": { "message": "gateway timeout" } }),
                ErrorCode::Timeout,
            ),
            (
                529,
                json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } }),
                ErrorCode::Server,
            ),
            (
                404,
                json!({ "error": { "message": "model not found" } }),
                ErrorCode::Other,
            ),
            (
                404,
                json!({ "error": { "message": "Not found", "type": "invalid_request_error", "code": "model_not_found" } }),
                ErrorCode::ModelUnavailable,
            ),
            (
                404,
                json!({ "error": { "code": 404, "message": "models/gemini-missing is not found for API version v1beta, or is not supported for generateContent.", "status": "NOT_FOUND" } }),
                ErrorCode::ModelUnavailable,
            ),
            (
                400,
                json!({ "error": { "message": "The model deepseek-chat has been decommissioned" } }),
                ErrorCode::ModelUnavailable,
            ),
            (
                503,
                json!({ "error": { "message": "No available channel for model deepseek-v4-flash under group default", "type": "new_api_error" } }),
                ErrorCode::ModelUnavailable,
            ),
            (
                503,
                json!({ "error": "No available channel for model deepseek-v4-flash" }),
                ErrorCode::ModelUnavailable,
            ),
            (
                503,
                json!({ "error": { "message": "Service temporarily unavailable" } }),
                ErrorCode::Server,
            ),
        ];
        for (status, body, expected) in cases {
            let error = http(status, body.clone());
            assert_eq!(
                (error.code, error.status),
                (expected, Some(status)),
                "{body}"
            );
        }
        // 说明里的数字不算状态码
        assert_eq!(
            http(
                400,
                json!({ "error": { "message": "retry after 429 seconds, code 401" } })
            )
            .code,
            ErrorCode::InvalidRequest
        );
    }

    #[test]
    fn openrouter_uses_the_upstream_error_and_ignores_previous_errors() {
        // 截图里的那次失败：主错误是 Bedrock 拒收工具 schema，previous_errors 里有 Google 的 429 与 Quota exceeded
        let google = json!([{ "error": { "code": 429, "message": "Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model with base model: anthropic-claude-haiku.", "status": "RESOURCE_EXHAUSTED" } }]);
        let body = json!({ "error": {
            "message": "Provider returned error",
            "code": 400,
            "metadata": {
                "raw": json!({ "message": "tools.53.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level" }).to_string(),
                "provider_name": "Amazon Bedrock",
                "previous_errors": [{ "code": 429, "message": "Provider returned error", "provider_name": "Google", "raw": google.to_string() }],
            },
        } });
        let error = http(400, body);
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert!(!error.code.retryable());
        assert_eq!(
            error.message,
            "tools.53.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level"
        );
        // 上游自己是 Google 的 429 时按 Google 的规则
        let rate = http(
            429,
            json!({ "error": { "message": "Provider returned error", "code": 429, "metadata": { "raw": google.to_string(), "provider_name": "Google" } } }),
        );
        assert_eq!(rate.code, ErrorCode::RateLimit);
        assert!(rate.message.starts_with("Quota exceeded for"));
    }

    #[test]
    fn google_quota_details_decide_between_waiting_and_giving_up() {
        let body = |quota_id: &str| {
            json!({ "error": { "code": 429, "message": "You exceeded your current quota.", "status": "RESOURCE_EXHAUSTED", "details": [
                { "@type": "type.googleapis.com/google.rpc.QuotaFailure", "violations": [{ "quotaMetric": "generativelanguage.googleapis.com/generate_content_free_tier_requests", "quotaId": quota_id }] },
                { "@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "31s" },
            ] } })
        };
        let minute = http(
            429,
            body("GenerateRequestsPerMinutePerProjectPerModel-FreeTier"),
        );
        assert_eq!(
            (minute.code, minute.retry_after_ms),
            (ErrorCode::RateLimit, Some(31_000))
        );
        let day = http(
            429,
            body("GenerateRequestsPerDayPerProjectPerModel-FreeTier"),
        );
        assert_eq!(day.code, ErrorCode::Quota);
        assert!(!day.code.retryable());
        // 响应头给的等待优先于错误体
        let told = LlmError::from_http(
            429,
            &body("GenerateRequestsPerMinutePerProjectPerModel-FreeTier").to_string(),
            Some(2_000),
        );
        assert_eq!(told.retry_after_ms, Some(2_000));
        assert_eq!(duration_ms("0.5s"), Some(500));
    }

    #[test]
    fn stream_errors_use_the_status_of_their_category() {
        let stream = |error: Value| LlmError::from_stream(&error).code;
        assert_eq!(
            stream(
                json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } })
            ),
            ErrorCode::Server
        );
        assert_eq!(
            stream(
                json!({ "type": "error", "error": { "type": "invalid_request_error", "message": "prompt is too long: 213462 tokens > 200000 maximum" } })
            ),
            ErrorCode::ContextWindowExceeded
        );
        assert_eq!(
            stream(
                json!({ "type": "error", "code": "rate_limit_exceeded", "message": "slow down" })
            ),
            ErrorCode::RateLimit
        );
        assert_eq!(
            stream(json!({ "error": { "code": "429", "message": "Too Many Requests" } })),
            ErrorCode::RateLimit
        );
        // 说不清类别的流内错误按上游的临时故障重试
        assert_eq!(
            stream(json!({ "error": { "message": "upstream hiccup" } })),
            ErrorCode::Server
        );
        assert_eq!(
            stream(
                json!({ "type": "error", "error": { "type": "proxy_error", "code": "upstream_websocket_closed", "message": "closed" } })
            ),
            ErrorCode::Transport
        );
        // 流里的错误不带 HTTP 状态
        assert_eq!(
            LlmError::from_stream(&json!({ "error": { "code": 502, "message": "x" } })).status,
            None
        );
    }

    #[test]
    fn http_and_sse_keep_diagnostics_without_turning_them_into_retry_codes() {
        let body = json!({"request_id":"req_body", "error":{
            "type":"rate_limit_error", "code":"subscription_sharing_usage_limit_exceeded",
            "param":"tools[0].type", "retry_after_ms":1500
        }});
        let stream = LlmError::from_stream(&body);
        assert_eq!(stream.status, None);
        assert_eq!(stream.retry_after_ms, Some(1500));
        assert_eq!(
            stream.provider.as_ref().unwrap().request_id.as_deref(),
            Some("req_body")
        );
        let http = http(429, body).with_response_meta(Some("req_http"), Some(2500));
        assert_eq!(http.status, Some(429));
        assert_eq!(http.retry_after_ms, Some(2500));
        assert_eq!(
            http.provider.as_ref().unwrap().request_id.as_deref(),
            Some("req_http")
        );
        for error in [http, stream] {
            assert_eq!(error.code_str(), "QUOTA");
            assert!(!error.code.retryable());
            let details = error.provider.unwrap();
            assert_eq!(
                details.code.as_deref(),
                Some("subscription_sharing_usage_limit_exceeded")
            );
            assert_eq!(details.param.as_deref(), Some("tools[0].type"));
        }
        let bad = LlmError::from_stream(&json!({"output":[{"text":"private"}], "error":{
            "code":"sk-abcdefghijklmnop", "param":"Bearer sensitive", "request_id":"api_key=abc"
        }}));
        assert!(bad.provider.is_none());
        assert!(!bad.message.contains("private"));
    }

    #[test]
    fn messages_fall_back_to_the_body_and_are_redacted() {
        let html = LlmError::from_http(502, "<html>Bad Gateway</html>", None);
        assert_eq!(
            (html.code, html.message.as_str()),
            (ErrorCode::Server, "<html>Bad Gateway</html>")
        );
        assert_eq!(
            LlmError::from_http(503, "", None).message,
            "Service Unavailable"
        );
        let leaked = http(
            401,
            json!({ "error": { "message": "invalid header Authorization: Bearer abc.def-123, key sk-abcdefghijklmnop" } }),
        );
        assert_eq!(
            leaked.message,
            "invalid header Authorization: [redacted], key sk-[redacted]"
        );
        let long = LlmError::from_http(500, &"x".repeat(MAX_MESSAGE_CHARS + 10), None);
        assert_eq!(long.message.chars().count(), MAX_MESSAGE_CHARS + 1);
    }
}

//! 模型请求失败的分类码与重试策略（同 0.12 的 `llm` 的默认重试策略）。服务商返回的失败怎么分类见 [`crate::provider_error`]。

use std::sync::LazyLock;

use ftai_ext::{ResolvedRetryPolicy, RetryMode, RetryPolicyConfig};
use regex::Regex;

/// 失败的分类，决定是否重试。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    Auth,
    Quota,
    RateLimit,
    InvalidRequest,
    Server,
    Timeout,
    Transport,
    EmptyResponse,
    Unsupported,
    /// 路由要的凭据没有（未登录、托管模型扩展缺少凭据、第三方没填 key）。
    MissingCredential,
    /// 请求超出模型的上下文窗口：不重试，由压缩缩短历史后再请求一次（0.12 的 CONTEXT_WINDOW_EXCEEDED）。
    ContextWindowExceeded,
    /// 请求里的图片超过路由的预算，还要卸载最早的这么多张（0.12 的 IMAGE_OFFLOAD_REQUIRED 与 `offloadImages`）：
    /// 不重试，记下卸载后再请求一次。
    ImageOffloadRequired(usize),
    /// 附件读不出来或引用无效，带着附件的错误码（同 0.12 把 AttachmentError 的 code 原样作为请求的失败）。
    Attachment(&'static str),
    /// 插件的消息投影失败（超时、插件进程不在、抛错或改写不合规）：不能按原文发给模型，这次请求不发。
    MessageProjection,
    /// 模型拒绝回答（Anthropic 的 `refusal`）：不重试，界面按错误码说明。
    Refused,
    /// 服务商说这个模型不在了（不存在、已下线、网关上没有可用的通道）：不重试，换一个模型才行。
    ModelUnavailable,
    Other,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::Auth => "AUTH",
            ErrorCode::Quota => "QUOTA",
            ErrorCode::RateLimit => "RATE_LIMIT",
            ErrorCode::InvalidRequest => "INVALID_REQUEST",
            ErrorCode::Server => "SERVER",
            ErrorCode::Timeout => "TIMEOUT",
            ErrorCode::Transport => "TRANSPORT",
            ErrorCode::EmptyResponse => "EMPTY_RESPONSE",
            ErrorCode::Unsupported => "UNSUPPORTED",
            ErrorCode::MissingCredential => "MISSING_CREDENTIAL",
            ErrorCode::ContextWindowExceeded => "CONTEXT_WINDOW_EXCEEDED",
            ErrorCode::ImageOffloadRequired(_) => "IMAGE_OFFLOAD_REQUIRED",
            ErrorCode::Attachment(code) => code,
            ErrorCode::MessageProjection => "MESSAGE_PROJECTION_FAILED",
            ErrorCode::Refused => "REFUSED",
            ErrorCode::ModelUnavailable => "MODEL_UNAVAILABLE",
            ErrorCode::Other => "PI_AI_ERROR",
        }
    }

    /// 可重试的：空回复、限流、服务端错误、超时、传输错误（0.12 的 `llm` 的 DEFAULT_RETRYABLE_CODES）。
    pub fn retryable(self) -> bool {
        matches!(
            self,
            ErrorCode::EmptyResponse
                | ErrorCode::RateLimit
                | ErrorCode::Server
                | ErrorCode::Timeout
                | ErrorCode::Transport
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LlmError {
    pub code: ErrorCode,
    pub message: String,
    /// 是否交给重试策略。0.12 里请求失败、流里报错都由 pi-ai 作为这次请求的结局给出，按策略重试；流空闲超时则由
    /// 适配器直接抛出，不经重试，这一轮以错误结束。
    pub recoverable: bool,
    /// 服务端返回的 HTTP 状态码；不是 HTTP 层的失败时没有。
    pub status: Option<u16>,
    /// 适配器转交的服务端重试延迟（0.12 的 `providerRetryAfterMs`），见 [`policy_retry_delay_ms`]。
    pub retry_after_ms: Option<u64>,
    /// 插件给的错误码，不在 [`ErrorCode`] 里时原样留着（这时 `code` 是 [`ErrorCode::Other`]）。
    pub custom_code: Option<String>,
    /// 服务端错误码与参数名不替代插件自定义码，避免改变按宿主分类匹配的重试策略。
    pub provider: Option<Box<ftai_ext::ProviderErrorDetails>>,
}

impl std::fmt::Display for LlmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for LlmError {}

/// 只把脱敏的诊断信息交给即时扩展点，不改动历史会话的失败记录格式。
impl From<&LlmError> for ftai_ext::RequestFailure {
    fn from(error: &LlmError) -> Self {
        Self {
            code: error.code_str().to_owned(),
            message: error.message.clone(),
            status: error.status,
            provider_error: error.provider.as_deref().cloned(),
            provider_retry_after_ms: error.retry_after_ms,
        }
    }
}

impl LlmError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> LlmError {
        LlmError {
            code,
            message: message.into(),
            recoverable: true,
            status: None,
            retry_after_ms: None,
            custom_code: None,
            provider: None,
        }
    }

    /// 对外的错误码：插件给的原样，其余是 [`ErrorCode::as_str`]。
    pub fn code_str(&self) -> &str {
        self.custom_code
            .as_deref()
            .unwrap_or_else(|| self.code.as_str())
    }

    /// 流式输出的 `finish` 块里的失败（0.12 的 `LlmFailure`）：认识的错误码换回分类，按它走既有的失败路径（压缩、卸载图片、重试）；
    /// 不认识的按 [`ErrorCode::Other`]，错误码原样留着。
    pub fn from_failure(
        code: &str,
        message: impl Into<String>,
        status: Option<u16>,
        offload_images: Option<usize>,
    ) -> LlmError {
        let known = match code {
            "AUTH" => Some(ErrorCode::Auth),
            "QUOTA" => Some(ErrorCode::Quota),
            "RATE_LIMIT" => Some(ErrorCode::RateLimit),
            "INVALID_REQUEST" => Some(ErrorCode::InvalidRequest),
            "SERVER" => Some(ErrorCode::Server),
            "TIMEOUT" => Some(ErrorCode::Timeout),
            "TRANSPORT" => Some(ErrorCode::Transport),
            "EMPTY_RESPONSE" => Some(ErrorCode::EmptyResponse),
            "UNSUPPORTED" => Some(ErrorCode::Unsupported),
            "MISSING_CREDENTIAL" => Some(ErrorCode::MissingCredential),
            "CONTEXT_WINDOW_EXCEEDED" => Some(ErrorCode::ContextWindowExceeded),
            "REFUSED" => Some(ErrorCode::Refused),
            "MODEL_UNAVAILABLE" => Some(ErrorCode::ModelUnavailable),
            "IMAGE_OFFLOAD_REQUIRED" => offload_images.map(ErrorCode::ImageOffloadRequired),
            _ => None,
        };
        LlmError {
            status,
            custom_code: known.is_none().then(|| code.to_owned()),
            ..LlmError::new(known.unwrap_or(ErrorCode::Other), message)
        }
    }

    /// 不经重试策略的失败（见 [`LlmError::recoverable`]）。
    pub fn unrecoverable(code: ErrorCode, message: impl Into<String>) -> LlmError {
        LlmError {
            recoverable: false,
            ..LlmError::new(code, message)
        }
    }
}

/// JS 正则在这里的写法：`\b` 与 `\d` 只认 ASCII（Rust 默认按 Unicode，汉字会被当成单词字符），不区分大小写。
fn js_regex(pattern: &str) -> Regex {
    let pattern = pattern.replace(r"\b", r"(?-u:\b)").replace(r"\d", "[0-9]");
    Regex::new(&format!("(?i){pattern}")).expect("overflow pattern")
}

/// pi-ai 1.1.0 的 OVERFLOW_PATTERNS（utils/overflow.js）：各家服务端说输入超出上下文的措辞。
static PI_AI_OVERFLOW: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"prompt (?:is )?too long",
        r"prompt exceeds max length",
        r"request_too_large",
        r"input is too long for requested model",
        r"exceeds the context window",
        r"exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))",
        r"input token count.*exceeds the maximum",
        r"maximum prompt length is \d+",
        r"reduce the length of the messages",
        r"maximum context length is \d+ tokens",
        r"exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?",
        r"input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)",
        r"exceeds the limit of \d+",
        r"exceeds the available context size",
        r"greater than the context length",
        r"context window exceeds limit",
        r"exceeded model token limit",
        r"too large for model with \d+ maximum context length",
        r"prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?",
        r"model_context_window_exceeded",
        r"prompt too long; exceeded (?:max )?context length",
        r"range of input length should be",
        r"context[_ ]length[_ ]exceeded",
        r"too many tokens",
        r"token limit exceeded",
    ]
    .into_iter()
    .map(js_regex)
    .collect()
});

/// pi-ai 的 NON_OVERFLOW_PATTERNS：限流、服务不可用等，即使也匹配上面的措辞也不算溢出。
static NON_OVERFLOW: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"^(Throttling error|Service unavailable):",
        r"rate limit",
        r"too many requests",
    ]
    .into_iter()
    .map(js_regex)
    .collect()
});

/// 0.12 的 `llm` 的 isContextWindowExceededError：OpenAI 兼容服务端与适配器的措辞（不排除限流）。
static LLM_OVERFLOW: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])",
        r"\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b",
        r"\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b",
        r"\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b",
        r"\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b",
    ]
    .into_iter()
    .map(js_regex)
    .collect()
});

/// 错误文本是否说输入超出了上下文窗口（0.12 的 `llm-pi-ai` 的 mapStopReason：pi-ai 的 isContextOverflow 或 `llm` 的
/// isContextWindowExceededError，任一认出即算）。
pub fn is_context_overflow(message: &str) -> bool {
    let pi_ai = !NON_OVERFLOW.iter().any(|pattern| pattern.is_match(message))
        && PI_AI_OVERFLOW
            .iter()
            .any(|pattern| pattern.is_match(message));
    pi_ai || LLM_OVERFLOW.iter().any(|pattern| pattern.is_match(message))
}

/// 重试策略（0.12 的 `llm` 的默认策略 `normal`；0.12 的路由都用它，设置页不能改）：可重试的失败最多重试 5 次，
/// 第 n 次前等 `min(500ms × 2^(n-1), 10s)`，上下浮动一成，浮动后仍不超过 10 秒。
pub const MAX_RETRIES: u32 = 5;
const INITIAL_DELAY_MS: f64 = 500.0;
const MAX_DELAY_MS: f64 = 10_000.0;
const JITTER_RATIO: f64 = 0.1;

/// 策略的标识，写进 `llm/retry` 的 `policyKey`（0.12 的 `llm-retry` 的 retryPolicyKey：模式、次数、排好序的可重试码、退避参数）。
pub const RETRY_POLICY_KEY: &str =
    r#"["normal",5,["EMPTY_RESPONSE","RATE_LIMIT","SERVER","TIMEOUT","TRANSPORT"],500,10000,0.1]"#;

/// 定时器能等的最长时间（同 0.12 的 MAX_TIMER_DELAY_MS）。
const MAX_TIMER_DELAY_MS: f64 = 2_147_483_647.0;

/// 第 `retry` 次重试（从 1 起）前等待的毫秒数；`random` 取 [0, 1)（同 0.12 的 `llm-retry` 的 localDelay，不取整）。
pub fn retry_delay_ms(retry: u32, random: f64) -> f64 {
    backoff_ms(INITIAL_DELAY_MS, MAX_DELAY_MS, JITTER_RATIO, retry, random)
}

fn backoff_ms(initial: f64, max: f64, jitter_ratio: f64, retry: u32, random: f64) -> f64 {
    let exponent = retry.saturating_sub(1).min(1024) as i32;
    let exponential = (initial * 2f64.powi(exponent)).min(max);
    let jitter = 1.0 - jitter_ratio + 2.0 * jitter_ratio * random;
    (exponential * jitter).min(max)
}

/// 路由没有声明时的重试策略，内置的重试就是它。
pub fn default_retry_policy() -> ResolvedRetryPolicy {
    ResolvedRetryPolicy {
        mode: RetryMode::Normal,
        max_retries: MAX_RETRIES,
        retryable_codes: [
            "EMPTY_RESPONSE",
            "RATE_LIMIT",
            "SERVER",
            "TIMEOUT",
            "TRANSPORT",
        ]
        .map(str::to_owned)
        .to_vec(),
        initial_delay_ms: INITIAL_DELAY_MS,
        max_delay_ms: MAX_DELAY_MS,
        jitter_ratio: JITTER_RATIO,
    }
}

/// 校验路由声明的重试策略、补上默认值（同 0.12 的 resolveRetryPolicy）。
pub fn resolve_retry_policy(
    config: Option<&RetryPolicyConfig>,
) -> Result<ResolvedRetryPolicy, String> {
    let default = default_retry_policy();
    let Some(config) = config else {
        return Ok(default);
    };
    let retryable_codes = config
        .retryable_codes
        .clone()
        .unwrap_or(default.retryable_codes);
    if retryable_codes.is_empty() {
        return Err("retryableCodes must not be empty".to_owned());
    }
    let unique: std::collections::HashSet<&String> = retryable_codes.iter().collect();
    if unique.len() != retryable_codes.len() || retryable_codes.iter().any(String::is_empty) {
        return Err("retryableCodes must be distinct non-empty strings".to_owned());
    }
    let backoff = config.backoff.clone().unwrap_or_default();
    let initial_delay_ms = backoff.initial_delay_ms.unwrap_or(default.initial_delay_ms);
    let max_delay_ms = backoff.max_delay_ms.unwrap_or(default.max_delay_ms);
    let jitter_ratio = backoff.jitter_ratio.unwrap_or(default.jitter_ratio);
    let delay = |value: f64| value.is_finite() && value > 0.0 && value <= MAX_TIMER_DELAY_MS;
    if !delay(initial_delay_ms) || !delay(max_delay_ms) || initial_delay_ms > max_delay_ms {
        return Err(
            "backoff delays must be positive, finite and initialDelayMs <= maxDelayMs".to_owned(),
        );
    }
    if !(0.0..=1.0).contains(&jitter_ratio) {
        return Err("backoff.jitterRatio must be between 0 and 1".to_owned());
    }
    Ok(ResolvedRetryPolicy {
        mode: config.mode,
        max_retries: config.max_retries.unwrap_or(default.max_retries),
        retryable_codes,
        initial_delay_ms,
        max_delay_ms,
        jitter_ratio,
    })
}

/// 这个失败按策略还能再请求一次时，下一次之前等待的毫秒数；`retried` 是这一步已经重试的次数。
pub fn policy_retry_delay_ms(
    policy: &ResolvedRetryPolicy,
    error: &LlmError,
    retried: u32,
    random: f64,
) -> Option<f64> {
    let retryable = policy
        .retryable_codes
        .iter()
        .any(|code| code == error.code_str());
    if !(error.recoverable && retryable && retried < policy.max_retries) {
        return None;
    }
    // 服务端说了等多久就等多久；超过策略的上限时放弃重试（同 0.12 的 normal 模式），不提前打回去
    if let Some(after) = error.retry_after_ms {
        return (after as f64 <= policy.max_delay_ms).then_some(after as f64);
    }
    Some(backoff_ms(
        policy.initial_delay_ms,
        policy.max_delay_ms,
        policy.jitter_ratio,
        retried + 1,
        random,
    ))
}

/// 策略的标识，写进 `llm/retry` 的 `policyKey`（0.12 的 `llm-retry` 的 retryPolicyKey）：默认策略就是 [`RETRY_POLICY_KEY`]。
pub fn retry_policy_key(policy: &ResolvedRetryPolicy) -> String {
    let mut codes = policy.retryable_codes.clone();
    codes.sort();
    // 同 JS 的 JSON.stringify：没有小数部分的数不带 `.0`
    let number = |value: f64| {
        if value.fract() == 0.0 {
            (value as i64).to_string()
        } else {
            value.to_string()
        }
    };
    format!(
        "[\"normal\",{},{},{},{},{}]",
        policy.max_retries,
        serde_json::Value::from(codes),
        number(policy.initial_delay_ms),
        number(policy.max_delay_ms),
        number(policy.jitter_ratio),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_ext::BackoffConfig;

    #[test]
    fn the_default_policy_is_the_built_in_retry() {
        let policy = default_retry_policy();
        assert_eq!(retry_policy_key(&policy), RETRY_POLICY_KEY);
        assert_eq!(resolve_retry_policy(None).unwrap(), policy);
        let retryable = LlmError::new(ErrorCode::RateLimit, "slow down");
        // 与内置的重试判断逐项相同
        for code in [
            ErrorCode::Auth,
            ErrorCode::RateLimit,
            ErrorCode::Server,
            ErrorCode::Timeout,
            ErrorCode::Transport,
            ErrorCode::EmptyResponse,
            ErrorCode::Other,
        ] {
            let error = LlmError::new(code, "x");
            assert_eq!(
                policy_retry_delay_ms(&policy, &error, 0, 0.5).is_some(),
                code.retryable(),
                "{code:?}"
            );
        }
        assert_eq!(
            policy_retry_delay_ms(&policy, &retryable, 2, 0.25),
            Some(retry_delay_ms(3, 0.25))
        );
        assert_eq!(
            policy_retry_delay_ms(&policy, &retryable, MAX_RETRIES, 0.5),
            None
        );
        let unrecoverable = LlmError::unrecoverable(ErrorCode::Timeout, "stream idle timeout");
        assert_eq!(policy_retry_delay_ms(&policy, &unrecoverable, 0, 0.5), None);
    }

    #[test]
    fn declared_policies_are_validated_and_matched_by_code() {
        let config = |codes: &[&str], backoff| RetryPolicyConfig {
            mode: RetryMode::Normal,
            max_retries: Some(1),
            retryable_codes: Some(codes.iter().map(|code| (*code).to_owned()).collect()),
            backoff,
        };
        let policy = resolve_retry_policy(Some(&config(
            &["MY_OWN", "AUTH"],
            Some(BackoffConfig {
                initial_delay_ms: Some(1.5),
                max_delay_ms: Some(2.0),
                jitter_ratio: Some(0.0),
            }),
        )))
        .unwrap();
        assert_eq!(
            retry_policy_key(&policy),
            r#"["normal",1,["AUTH","MY_OWN"],1.5,2,0]"#
        );
        let own = LlmError::from_failure("MY_OWN", "m", None, None);
        assert_eq!(policy_retry_delay_ms(&policy, &own, 0, 0.5), Some(1.5));
        assert_eq!(policy_retry_delay_ms(&policy, &own, 1, 0.5), None);
        let told = |after| LlmError {
            retry_after_ms: Some(after),
            ..LlmError::from_failure("MY_OWN", "m", None, None)
        };
        assert_eq!(policy_retry_delay_ms(&policy, &told(2), 0, 0.5), Some(2.0));
        assert_eq!(policy_retry_delay_ms(&policy, &told(3), 0, 0.5), None);
        assert_eq!(policy_retry_delay_ms(&policy, &told(2), 1, 0.5), None);
        for invalid in [
            config(&[], None),
            config(&["A", "A"], None),
            config(&[""], None),
            config(
                &["A"],
                Some(BackoffConfig {
                    initial_delay_ms: Some(5.0),
                    max_delay_ms: Some(1.0),
                    jitter_ratio: None,
                }),
            ),
            config(
                &["A"],
                Some(BackoffConfig {
                    initial_delay_ms: None,
                    max_delay_ms: None,
                    jitter_ratio: Some(2.0),
                }),
            ),
        ] {
            assert!(resolve_retry_policy(Some(&invalid)).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn failures_map_back_to_their_classification() {
        let known = LlmError::from_failure("RATE_LIMIT", "m", Some(429), None);
        assert_eq!(
            (known.code, known.status),
            (ErrorCode::RateLimit, Some(429))
        );
        assert_eq!(known.code_str(), "RATE_LIMIT");
        let offload = LlmError::from_failure("IMAGE_OFFLOAD_REQUIRED", "m", None, Some(2));
        assert_eq!(offload.code, ErrorCode::ImageOffloadRequired(2));
        // 没有张数的卸载要求当不上这一类，错误码原样留着
        let bare = LlmError::from_failure("IMAGE_OFFLOAD_REQUIRED", "m", None, None);
        assert_eq!(
            (bare.code, bare.code_str()),
            (ErrorCode::Other, "IMAGE_OFFLOAD_REQUIRED")
        );
        let own = LlmError::from_failure("MY_OWN", "m", None, None);
        assert_eq!((own.code, own.code_str()), (ErrorCode::Other, "MY_OWN"));
    }

    #[test]
    fn recognizes_context_overflow_like_pi_ai() {
        // 期望值由 pi-ai 的 isContextOverflow 与 0.12 的 `llm` 的 isContextWindowExceededError 在 Node 里算出
        let cases = [
            (
                r#"400: {"error":{"message":"This model's maximum context length is 131072 tokens. However, you requested 140000 tokens."}}"#,
                true,
            ),
            ("Your input exceeds the context window of this model", true),
            ("429: Rate limit reached: too many tokens per minute", false),
            ("ThrottlingException: Too many tokens, please wait", true),
            ("400: invalid_request_error: context_length_exceeded", true),
            ("400: 输入长度超限 context length exceeded", true),
            ("上下文context_window_exceeded了", true),
            ("prompt is too long: 213462 tokens > 200000 maximum", true),
            ("500: internal server error", false),
            ("the request input exceeds the model context window", true),
            ("超出maximum context length限制", true),
            (
                "Input length (265330) exceeds model's maximum context length (262144).",
                true,
            ),
        ];
        for (text, expected) in cases {
            assert_eq!(is_context_overflow(text), expected, "{text}");
        }
        assert!(!ErrorCode::ContextWindowExceeded.retryable());
    }
}

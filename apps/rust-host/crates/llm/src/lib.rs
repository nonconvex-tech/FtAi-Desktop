//! 模型调用的协议层与模型路由：
//!
//! - [`routes`]：模型路由服务 `llm`，插件在这里注册 provider、模型清单与取凭据的方式；
//! - [`context`]：与协议无关的请求上下文，以及 pi-ai 的历史变换与上下文估算；
//! - [`completions`]、[`responses`]、[`messages`]、[`gemini`]：四种协议（Chat Completions、Responses、Anthropic Messages、Google Gemini API）的请求体与
//!   流式解读，[`stream`] 按模型的协议分派。
//!
//! 账号托管路由由核心插件 ftai-account 及其已注册扩展发布，登录令牌等凭据在凭据服务 `credentials` 里。

pub mod completions;
pub mod context;
pub mod error;
pub mod gemini;
pub mod messages;
mod provider_error;
pub mod responses;
pub mod routes;
mod stop;
pub mod stream;
mod tool_schema;

use ftai_ext::{ModelApi, ModelSpec, RouteCredentials};
use futures::{Stream, StreamExt};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};

use crate::context::Context;
pub use crate::error::{
    ErrorCode, LlmError, MAX_RETRIES, RETRY_POLICY_KEY, default_retry_policy,
    policy_retry_delay_ms, resolve_retry_policy, retry_delay_ms, retry_policy_key,
};
pub use crate::stream::{BlockKind, FinishReason, StreamEvent, ToolSpec, Usage};

const USER_AGENT: &str = concat!("ftai-rust-host/", env!("CARGO_PKG_VERSION"));

/// 宿主里所有出网请求共用的 HTTP 客户端：系统代理照环境变量与系统设置（手动代理由 network 插件接管）。
pub fn http_client() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        // 模型请求不跟随重定向（同 0.12 的 REST 请求）
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()?)
}

/// 一次模型请求。
#[derive(Debug, Clone)]
pub struct Request {
    /// 路由名，与回复来源里记的 provider 相同；判断历史里的回复是不是同一个模型时用。
    pub provider: String,
    pub model: ModelSpec,
    pub context: Context,
    pub reasoning_effort: Option<String>,
    /// 交给 FT 感知层的服务档位；普通服务不设置。
    pub service_tier: Option<String>,
    /// FT Batch 的最晚完成时间，作为 FT 感知层的请求头发送。
    pub batch_deadline_minutes: Option<u32>,
    /// 会话 id：Responses 拿它作提示缓存的键（`prompt_cache_key`）与会话亲和的请求头（同 0.12 经 pi-ai 发出的）。
    pub session_id: Option<String>,
    /// 本次调用单独要求的预算（如标题、压缩或子 Agent）。不改动模型目录的默认值和压缩预留。
    pub max_output_tokens: Option<u32>,
    /// 仅在协议支持时发给服务端。
    pub temperature: Option<f64>,
    /// 停止词。Chat Completions 与 Anthropic Messages 发给服务端；Responses 没有这个字段，在流里截断（[`stop`]）。
    pub stop: Vec<String>,
}

impl Request {
    /// 本地预算按上下文余量裁剪，是否能作为硬上限发给服务端由协议能力决定。
    pub fn max_tokens(&self) -> u32 {
        context::clamp_max_tokens(
            &self.context,
            self.model.context_window,
            self.max_output_tokens
                .unwrap_or(self.model.max_output_tokens),
        )
    }

    /// 发往 `base_url` 的请求体（测试也用它）。Chat Completions 没有给兼容设置时按地址检测格式。
    pub fn body(&self, base_url: &str) -> serde_json::Value {
        match self.model.api {
            ModelApi::OpenaiCompletions => completions::body(self, self.max_tokens(), base_url),
            ModelApi::OpenaiResponses => responses::body(self, self.max_tokens()),
            ModelApi::AnthropicMessages => messages::body(self, self.max_tokens()),
            ModelApi::GoogleGenerativeAi => gemini::body(self, self.max_tokens()),
        }
    }

    /// 协议要的请求头（按协议与地址）：会话亲和，Anthropic 另有协议版本与 beta。
    fn protocol_headers(&self, base_url: &str) -> Vec<(&'static str, String)> {
        match self.model.api {
            ModelApi::OpenaiCompletions => completions::session_headers(self, base_url),
            ModelApi::OpenaiResponses => responses::session_headers(self, base_url),
            ModelApi::AnthropicMessages => messages::headers(self, base_url),
            ModelApi::GoogleGenerativeAi => Vec::new(),
        }
    }
}

/// 请求地址。
fn endpoint(request: &Request, base_url: &str) -> String {
    match request.model.api {
        ModelApi::OpenaiCompletions => format!("{base_url}/chat/completions"),
        ModelApi::OpenaiResponses => format!("{base_url}/responses"),
        ModelApi::AnthropicMessages => messages::endpoint(base_url),
        ModelApi::GoogleGenerativeAi => gemini::endpoint(base_url, &request.model.id),
    }
}

/// 失败的响应里服务端要求的等待（毫秒）：`retry-after-ms`（OpenAI 一类），否则 `retry-after` 的秒数。`retry-after` 写成
/// HTTP 日期时不认，按重试策略自己的退避。
fn retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let value = |name: &str| headers.get(name)?.to_str().ok().map(str::trim);
    if let Some(ms) = value("retry-after-ms").and_then(|ms| ms.parse::<f64>().ok())
        && ms.is_finite()
        && ms >= 0.0
    {
        return Some(ms.ceil() as u64);
    }
    let seconds = value("retry-after")?.parse::<f64>().ok()?;
    (seconds.is_finite() && seconds >= 0.0).then(|| (seconds * 1000.0).ceil() as u64)
}

/// 一次请求的请求头：默认的（标识、鉴权、协议要的），再放路由给的。路由给的同名时替换默认值，不是再加一个（同 pi-ai 合并
/// options.headers 的顺序）。路由的头名或值不合法时这次请求不发。
fn request_headers(
    credentials: &RouteCredentials,
    request: &Request,
    base_url: &str,
) -> Result<HeaderMap, LlmError> {
    let invalid = |name: &str| {
        LlmError::unrecoverable(
            ErrorCode::InvalidRequest,
            format!("the route's request header {name:?} is not a valid HTTP header"),
        )
    };
    let mut headers = HeaderMap::new();
    let mut set = |name: &str, value: &str| -> Result<(), LlmError> {
        let header = HeaderName::from_bytes(name.as_bytes()).map_err(|_| invalid(name))?;
        let value = HeaderValue::from_str(value).map_err(|_| invalid(name))?;
        headers.insert(header, value);
        Ok(())
    };
    set("user-agent", USER_AGENT)?;
    if let Some(key) = &credentials.api_key {
        match request.model.api {
            ModelApi::AnthropicMessages => set("x-api-key", key)?,
            ModelApi::GoogleGenerativeAi => set("x-goog-api-key", key)?,
            ModelApi::OpenaiCompletions | ModelApi::OpenaiResponses => {
                set("authorization", &format!("Bearer {key}"))?;
            }
        }
    }
    for (name, value) in request.protocol_headers(base_url) {
        set(name, &value)?;
    }
    for (name, value) in &credentials.headers {
        set(name, value)?;
    }
    if request.service_tier.as_deref() == Some("ft_batch")
        && let Some(minutes) = request
            .batch_deadline_minutes
            .filter(|minutes| *minutes > 0)
    {
        set("x-ft-batch", "1")?;
        set("x-ft-batch-deadline-minutes", &minutes.to_string())?;
    }
    Ok(headers)
}

/// 发起一次流式请求。HTTP 层的失败在开始流之前就返回；之后的失败作为流里的最后一个错误给出。
pub async fn stream(
    http: &reqwest::Client,
    credentials: &RouteCredentials,
    request: &Request,
) -> Result<impl Stream<Item = Result<StreamEvent, LlmError>> + Send + use<>, LlmError> {
    // 发出前检查命名空间冲突，解码时沿用本次请求的绑定，不重新查询插件注册表。
    let responses_decoder = (request.model.api == ModelApi::OpenaiResponses)
        .then(|| responses::ResponsesDecoder::for_request(request))
        .transpose()?;
    let base = credentials.base_url.trim_end_matches('/');
    let builder = http
        .post(endpoint(request, base))
        .headers(request_headers(credentials, request, base)?)
        .json(&request.body(base));
    let response = tokio::time::timeout(stream::IDLE_TIMEOUT, builder.send())
        .await
        .map_err(|_| LlmError::unrecoverable(ErrorCode::Timeout, "request timed out"))?
        .map_err(|error| LlmError::new(ErrorCode::Transport, format!("network error: {error}")))?;
    let status = response.status();
    let retry_after = retry_after_ms(response.headers());
    let request_id = ["x-request-id", "request-id"]
        .into_iter()
        .find_map(|name| response.headers().get(name)?.to_str().ok())
        .map(str::to_owned);
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let error = LlmError::from_http(status.as_u16(), &body, retry_after)
            .with_response_meta(request_id.as_deref(), None);
        tracing::warn!(status = status.as_u16(), code = error.code_str(), provider = ?error.provider, "model request failed");
        return Err(error);
    }
    let bytes = response.bytes_stream();
    let events = match request.model.api {
        ModelApi::OpenaiCompletions => parse_completions(bytes, &request.model.id)
            .left_stream()
            .left_stream(),
        ModelApi::OpenaiResponses => stop::truncated(
            stream::decode(bytes, responses_decoder.expect("validated before sending")),
            &request.stop,
        )
        .right_stream()
        .left_stream(),
        ModelApi::AnthropicMessages => parse_messages(bytes, &request.model.id)
            .left_stream()
            .right_stream(),
        ModelApi::GoogleGenerativeAi => parse_gemini(bytes, &request.model.id)
            .right_stream()
            .right_stream(),
    };
    // 用量说明溢出时，结束事件换成上下文溢出的失败（文本同 0.12 的 `llm-pi-ai` 的 mapStopReason）
    let context_window = request.model.context_window;
    let model = request.model.id.clone();
    let mut usage = None;
    Ok(events.map(move |event| {
        match &event {
            Ok(StreamEvent::Usage(reported)) => usage = Some(reported.clone()),
            Ok(StreamEvent::Finish(reason))
                if usage
                    .as_ref()
                    .is_some_and(|usage| overflowed(*reason, usage, context_window)) =>
            {
                return Err(LlmError::new(
                    ErrorCode::ContextWindowExceeded,
                    format!("pi-ai detected context overflow for model \"{model}\""),
                ));
            }
            _ => {}
        }
        event.map_err(|error| error.with_response_meta(request_id.as_deref(), retry_after))
    }))
}

/// pi-ai 按用量认出的静默溢出（isContextOverflow 的后两种）：正常结束而输入（含缓存的读与写）超过窗口；或到了输出上限，
/// 一个 token 也没输出，输入占满了窗口（服务端先截断了输入）。
fn overflowed(reason: FinishReason, usage: &Usage, context_window: u32) -> bool {
    if context_window == 0 {
        return false;
    }
    let input = usage.prompt_tokens();
    match reason {
        FinishReason::Stop => input > u64::from(context_window),
        FinishReason::MaxTokens => {
            usage.output_tokens == 0 && input as f64 >= f64::from(context_window) * 0.99
        }
        FinishReason::ToolCalls => false,
    }
}

/// 把 Chat Completions 的 SSE 字节流解读成 [`StreamEvent`]。单独成函数，测试可以直接喂字节。
pub fn parse_completions<S, B, E>(
    bytes: S,
    requested_model: &str,
) -> impl Stream<Item = Result<StreamEvent, LlmError>> + Send + use<S, B, E>
where
    S: Stream<Item = Result<B, E>> + Send + Unpin + 'static,
    B: AsRef<[u8]>,
    E: std::fmt::Display,
{
    stream::decode(bytes, completions::CompletionsDecoder::new(requested_model))
}

/// 把 Anthropic Messages 的 SSE 字节流解读成 [`StreamEvent`]。
pub fn parse_messages<S, B, E>(
    bytes: S,
    requested_model: &str,
) -> impl Stream<Item = Result<StreamEvent, LlmError>> + Send + use<S, B, E>
where
    S: Stream<Item = Result<B, E>> + Send + Unpin + 'static,
    B: AsRef<[u8]>,
    E: std::fmt::Display,
{
    stream::decode(bytes, messages::MessagesDecoder::new(requested_model))
}

/// 单独回放 Responses 字节流时，命名空间工具用限定名显示。实际派发须用 [`stream`]，按本次请求的工具声明绑定本地名称。
pub fn parse_responses<S, B, E>(
    bytes: S,
) -> impl Stream<Item = Result<StreamEvent, LlmError>> + Send + use<S, B, E>
where
    S: Stream<Item = Result<B, E>> + Send + Unpin + 'static,
    B: AsRef<[u8]>,
    E: std::fmt::Display,
{
    stream::decode(bytes, responses::ResponsesDecoder::default())
}

/// 把 Google Gemini API 的 SSE 字节流解读成 [`StreamEvent`]。
pub fn parse_gemini<S, B, E>(
    bytes: S,
    requested_model: &str,
) -> impl Stream<Item = Result<StreamEvent, LlmError>> + Send + use<S, B, E>
where
    S: Stream<Item = Result<B, E>> + Send + Unpin + 'static,
    B: AsRef<[u8]>,
    E: std::fmt::Display,
{
    stream::decode(bytes, gemini::GeminiDecoder::new(requested_model))
}

#[cfg(test)]
mod tests {
    use reqwest::header::{HeaderMap, HeaderValue};

    use super::*;

    #[test]
    fn retry_after_is_read_from_the_failed_response() {
        let headers = |pairs: &[(&'static str, &str)]| {
            let mut map = HeaderMap::new();
            for (name, value) in pairs {
                map.insert(*name, HeaderValue::from_str(value).unwrap());
            }
            map
        };
        assert_eq!(
            retry_after_ms(&headers(&[("retry-after", "3")])),
            Some(3000)
        );
        assert_eq!(
            retry_after_ms(&headers(&[("retry-after", "0.5")])),
            Some(500)
        );
        // 毫秒的写法优先
        assert_eq!(
            retry_after_ms(&headers(&[
                ("retry-after", "3"),
                ("retry-after-ms", "1200.4")
            ])),
            Some(1201)
        );
        // HTTP 日期与负数不认，按策略自己的退避
        assert_eq!(
            retry_after_ms(&headers(&[(
                "retry-after",
                "Wed, 21 Oct 2026 07:28:00 GMT"
            )])),
            None
        );
        assert_eq!(retry_after_ms(&headers(&[("retry-after", "-1")])), None);
        assert_eq!(retry_after_ms(&HeaderMap::new()), None);
    }

    #[test]
    fn route_headers_replace_the_defaults() {
        let mut request = Request {
            provider: "p".into(),
            model: ModelSpec {
                id: "claude-opus-5-5".into(),
                name: "m".into(),
                api: ModelApi::AnthropicMessages,
                context_window: 200_000,
                max_output_tokens: 32_000,
                reasoning_efforts: vec!["high".into()],
                default_reasoning_effort: None,
                images: false,
                hidden: false,
                reserve_output: false,
                compat: None,
            },
            context: Context::default(),
            reasoning_effort: Some("high".into()),
            service_tier: None,
            batch_deadline_minutes: None,
            session_id: None,
            max_output_tokens: None,
            temperature: None,
            stop: Vec::new(),
        };
        let mut credentials = RouteCredentials {
            base_url: "https://api.anthropic.com".into(),
            api_key: Some("key".into()),
            headers: [("anthropic-beta".to_owned(), "mine".to_owned())].into(),
        };
        let headers = request_headers(&credentials, &request, &credentials.base_url).unwrap();
        // 同名的只留路由给的一个
        assert_eq!(headers.get_all("anthropic-beta").iter().count(), 1);
        assert_eq!(headers["anthropic-beta"], "mine");
        assert_eq!(headers["x-api-key"], "key");
        assert!(headers.get("authorization").is_none());
        assert_eq!(headers["anthropic-version"], "2023-06-01");
        credentials.headers = [("bad name".to_owned(), "v".to_owned())].into();
        assert_eq!(
            request_headers(&credentials, &request, "https://x")
                .unwrap_err()
                .code,
            ErrorCode::InvalidRequest
        );
        // Gemini 使用 x-goog-api-key 鉴权头
        let mut gemini_request = request.clone();
        gemini_request.model.api = ModelApi::GoogleGenerativeAi;
        let gemini_creds = RouteCredentials {
            base_url: "https://generativelanguage.googleapis.com/v1beta".into(),
            api_key: Some("gkey".into()),
            headers: Default::default(),
        };
        let gemini_headers =
            request_headers(&gemini_creds, &gemini_request, &gemini_creds.base_url).unwrap();
        assert_eq!(gemini_headers["x-goog-api-key"], "gkey");
        assert!(gemini_headers.get("authorization").is_none());
        assert!(gemini_headers.get("x-api-key").is_none());

        request.model.api = ModelApi::OpenaiResponses;
        request.service_tier = Some("ft_batch".into());
        request.batch_deadline_minutes = Some(60);
        let batch_credentials = RouteCredentials {
            base_url: "https://ft.example/v1".into(),
            api_key: Some("key".into()),
            headers: Default::default(),
        };
        let batch_headers =
            request_headers(&batch_credentials, &request, &batch_credentials.base_url).unwrap();
        assert_eq!(batch_headers["x-ft-batch-deadline-minutes"], "60");
    }

    #[test]
    fn cache_writes_count_toward_overflow() {
        let usage = Usage {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 50,
            cache_write_tokens: 50,
            total_tokens: 115,
        };
        assert!(overflowed(FinishReason::Stop, &usage, 100));
        assert!(!overflowed(FinishReason::Stop, &usage, 110));
    }
}

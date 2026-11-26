//! streamable HTTP 传输的 HTTP 一层：rmcp 自带的实现绑在 reqwest 0.13 上，宿主用的是 0.12（出网插件按设置页的代理建好的
//! 客户端），所以照 rmcp 3.7.0 的 `transport/common/reqwest/streamable_http_client.rs` 在 0.12 上实现一遍，行为相同：
//! 401 / 403 带 `WWW-Authenticate` 时报要求登录或权限不够，会话过期报 404，非 2xx 的 JSON-RPC 错误原样交回，SSE 单个事件
//! 有 16 MB 的上限。每个请求现取出网插件的客户端：代理设置变了，下一个请求就按新的走。

use std::borrow::Cow;
use std::collections::HashMap;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, ready};

use bytes::Bytes;
use futures::stream::BoxStream;
use futures::{Stream, StreamExt};
use http::header::{ACCEPT, CONTENT_TYPE, WWW_AUTHENTICATE};
use http::{HeaderName, HeaderValue, StatusCode};
use rmcp::model::{
    ClientJsonRpcMessage, ClientRequest, ErrorData, JsonRpcMessage, ServerJsonRpcMessage,
};
use rmcp::transport::streamable_http_client::{
    AuthRequiredError, InsufficientScopeError, SseError, StreamableHttpClient, StreamableHttpError,
    StreamableHttpPostResponse,
};
use sse_stream::{Sse, SseStream};

/// 取当前的 HTTP 客户端（组合里是出网插件的 `client()`）。
pub type ClientSource = Arc<dyn Fn() -> reqwest::Client + Send + Sync>;

const HEADER_SESSION_ID: &str = "Mcp-Session-Id";
const HEADER_LAST_EVENT_ID: &str = "Last-Event-Id";
const HEADER_MCP_PROTOCOL_VERSION: &str = "MCP-Protocol-Version";
const EVENT_STREAM_MIME_TYPE: &str = "text/event-stream";
const JSON_MIME_TYPE: &str = "application/json";
/// 同 rmcp 的 DEFAULT_MAX_SSE_EVENT_SIZE。
const DEFAULT_MAX_SSE_EVENT_SIZE: usize = 16 * 1024 * 1024;
/// 解析失败时随错误带上的响应正文长度（同 rmcp）。
const BODY_PREVIEW_LEN: usize = 256;

/// 走出网插件的 HTTP 客户端。
#[derive(Clone)]
pub struct NetworkHttp {
    client: ClientSource,
}

impl NetworkHttp {
    pub fn new(client: ClientSource) -> NetworkHttp {
        NetworkHttp { client }
    }
}

type HttpError = StreamableHttpError<reqwest::Error>;

/// 自定义请求头不能盖掉传输自己设的几个（`MCP-Protocol-Version` 例外：初始化之后由传输注入）。
fn apply_custom_headers(
    mut builder: reqwest::RequestBuilder,
    custom_headers: HashMap<HeaderName, HeaderValue>,
) -> Result<reqwest::RequestBuilder, HttpError> {
    for (name, value) in custom_headers {
        let reserved = ["accept", HEADER_SESSION_ID, HEADER_LAST_EVENT_ID]
            .iter()
            .any(|reserved| name.as_str().eq_ignore_ascii_case(reserved));
        if reserved
            && !name
                .as_str()
                .eq_ignore_ascii_case(HEADER_MCP_PROTOCOL_VERSION)
        {
            return Err(StreamableHttpError::ReservedHeaderConflict(
                name.to_string(),
            ));
        }
        builder = builder.header(name, value);
    }
    Ok(builder)
}

/// `WWW-Authenticate` 里的 `scope=`（带引号或不带）。
fn extract_scope(header: &str) -> Option<String> {
    let position = header.to_ascii_lowercase().find("scope=")?;
    let value = &header[position + "scope=".len()..];
    if let Some(quoted) = value.strip_prefix('"') {
        return quoted.find('"').map(|end| quoted[..end].to_owned());
    }
    let end = value
        .find(|char: char| char == ',' || char == ';' || char.is_whitespace())
        .unwrap_or(value.len());
    (end > 0).then(|| value[..end].to_owned())
}

/// 401 换成要求登录、403 带质询时换成权限不够；其余为 None。
///
/// 与 rmcp 的差别：不带质询的 401 也算要求登录（同 0.12 按状态码判断），连接据此停在「需要登录」、不再自动重连。
/// 它在 rmcp 里本来也是失败（意外的响应），只是换了种错误。
fn auth_failure(response: &reqwest::Response) -> Option<HttpError> {
    let status = response.status();
    if status != StatusCode::UNAUTHORIZED && status != StatusCode::FORBIDDEN {
        return None;
    }
    let Some(header) = response.headers().get(WWW_AUTHENTICATE) else {
        return (status == StatusCode::UNAUTHORIZED)
            .then(|| StreamableHttpError::AuthRequired(AuthRequiredError::new(String::new())));
    };
    let Ok(header) = header.to_str() else {
        return Some(StreamableHttpError::UnexpectedServerResponse(Cow::from(
            "invalid www-authenticate header value",
        )));
    };
    Some(if status == StatusCode::UNAUTHORIZED {
        StreamableHttpError::AuthRequired(AuthRequiredError::new(header.to_owned()))
    } else {
        StreamableHttpError::InsufficientScope(InsufficientScopeError::new(
            header.to_owned(),
            extract_scope(header),
        ))
    })
}

fn is_reply(message: &ClientJsonRpcMessage) -> bool {
    matches!(
        message,
        ClientJsonRpcMessage::Notification(_)
            | ClientJsonRpcMessage::Response(_)
            | ClientJsonRpcMessage::Error(_)
    )
}

fn body_preview(body: &[u8]) -> Cow<'static, str> {
    if body.is_empty() {
        return Cow::Borrowed("<empty>");
    }
    let lossy = String::from_utf8_lossy(body);
    let mut end = lossy.len().min(BODY_PREVIEW_LEN);
    while !lossy.is_char_boundary(end) {
        end -= 1;
    }
    Cow::Owned(lossy[..end].to_owned())
}

/// 没有会话时 `server/discover` 被 4xx 拒绝：换成生命周期一层能判断的 JSON-RPC 错误，并对上请求 id（中间件的拒绝回不了 id）。
/// 认证失败与服务端错误不在此列。
fn legacy_discover_response(
    message: &ClientJsonRpcMessage,
    session_was_attached: bool,
    status: StatusCode,
    body: &str,
) -> Option<StreamableHttpPostResponse> {
    if session_was_attached
        || !status.is_client_error()
        || matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
    {
        return None;
    }
    let ClientJsonRpcMessage::Request(request) = message else {
        return None;
    };
    if !matches!(request.request, ClientRequest::DiscoverRequest(_)) {
        return None;
    }
    let error = match serde_json::from_str::<ServerJsonRpcMessage>(body) {
        Ok(ServerJsonRpcMessage::Error(error)) => error.error,
        _ => ErrorData::invalid_request(
            format!("server/discover rejected with HTTP {status}: {body}"),
            None,
        ),
    };
    Some(StreamableHttpPostResponse::Json(
        ServerJsonRpcMessage::error(error, Some(request.id.clone())),
        None,
    ))
}

fn is_mime(content_type: &str, mime: &str) -> bool {
    content_type.as_bytes().starts_with(mime.as_bytes())
}

impl StreamableHttpClient for NetworkHttp {
    type Error = reqwest::Error;

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, HttpError> {
        self.get_stream_with_max_sse_event_size(
            uri,
            session_id,
            last_event_id,
            auth_header,
            custom_headers,
            DEFAULT_MAX_SSE_EVENT_SIZE,
        )
        .await
    }

    async fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, HttpError> {
        let mut request = (self.client)()
            .get(uri.as_ref())
            .header(ACCEPT, [EVENT_STREAM_MIME_TYPE, JSON_MIME_TYPE].join(", "));
        if let Some(session_id) = session_id {
            request = request.header(HEADER_SESSION_ID, session_id.as_ref());
        }
        if let Some(last_event_id) = last_event_id {
            request = request.header(HEADER_LAST_EVENT_ID, last_event_id);
        }
        if let Some(token) = auth_header {
            request = request.bearer_auth(token);
        }
        request = apply_custom_headers(request, custom_headers)?;
        let response = request.send().await.map_err(StreamableHttpError::Client)?;
        if response.status() == StatusCode::METHOD_NOT_ALLOWED {
            return Err(StreamableHttpError::ServerDoesNotSupportSse);
        }
        if let Some(error) = auth_failure(&response) {
            return Err(error);
        }
        let response = response
            .error_for_status()
            .map_err(StreamableHttpError::Client)?;
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned());
        match content_type {
            Some(content_type)
                if is_mime(&content_type, EVENT_STREAM_MIME_TYPE)
                    || is_mime(&content_type, JSON_MIME_TYPE) => {}
            other => return Err(StreamableHttpError::UnexpectedContentType(other)),
        }
        Ok(bounded_sse_stream(
            response.bytes_stream(),
            max_sse_event_size,
        ))
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), HttpError> {
        let mut request = (self.client)().delete(uri.as_ref());
        if let Some(token) = auth_header {
            request = request.bearer_auth(token);
        }
        request = request.header(HEADER_SESSION_ID, session_id.as_ref());
        request = apply_custom_headers(request, custom_headers)?;
        let response = request.send().await.map_err(StreamableHttpError::Client)?;
        if response.status() == StatusCode::METHOD_NOT_ALLOWED {
            tracing::debug!("this server doesn't support deleting session");
            return Ok(());
        }
        response
            .error_for_status()
            .map_err(StreamableHttpError::Client)?;
        Ok(())
    }

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, HttpError> {
        self.post_message_with_max_sse_event_size(
            uri,
            message,
            session_id,
            auth_header,
            custom_headers,
            DEFAULT_MAX_SSE_EVENT_SIZE,
        )
        .await
    }

    async fn post_message_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<StreamableHttpPostResponse, HttpError> {
        let mut request = (self.client)()
            .post(uri.as_ref())
            .header(ACCEPT, [EVENT_STREAM_MIME_TYPE, JSON_MIME_TYPE].join(", "));
        if let Some(token) = auth_header {
            request = request.bearer_auth(token);
        }
        request = apply_custom_headers(request, custom_headers)?;
        let session_was_attached = session_id.is_some();
        if let Some(session_id) = session_id {
            request = request.header(HEADER_SESSION_ID, session_id.as_ref());
        }
        let body = serde_json::to_vec(&message)?;
        let response = request
            .header(CONTENT_TYPE, JSON_MIME_TYPE)
            .body(body)
            .send()
            .await
            .map_err(StreamableHttpError::Client)?;
        if let Some(error) = auth_failure(&response) {
            return Err(error);
        }
        let status = response.status();
        if matches!(status, StatusCode::ACCEPTED | StatusCode::NO_CONTENT) {
            return Ok(StreamableHttpPostResponse::Accepted);
        }
        if status == StatusCode::NOT_FOUND && session_was_attached {
            return Err(StreamableHttpError::SessionExpired);
        }
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned());
        let session_id = response
            .headers()
            .get(HEADER_SESSION_ID)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        // 规范要求这几种回 202，有的服务器回空的 200：当作已接受
        if status.is_success() && response.content_length() == Some(0) && is_reply(&message) {
            return Ok(StreamableHttpPostResponse::Accepted);
        }
        // 非 2xx 可能带着 JSON-RPC 错误，交回给调用方，不当作传输失败吞掉
        if !status.is_success() {
            let body = response
                .text()
                .await
                .unwrap_or_else(|_| "<failed to read response body>".to_owned());
            if let Some(response) =
                legacy_discover_response(&message, session_was_attached, status, &body)
            {
                return Ok(response);
            }
            // 没带质询的 403（401 与带质询的上面已处理）保留状态码，不当作一般的 JSON-RPC 错误
            if status != StatusCode::FORBIDDEN
                && content_type
                    .as_deref()
                    .is_some_and(|content_type| is_mime(content_type, JSON_MIME_TYPE))
            {
                match serde_json::from_str::<ServerJsonRpcMessage>(&body) {
                    Ok(message @ JsonRpcMessage::Error(_)) => {
                        return Ok(StreamableHttpPostResponse::Json(message, session_id));
                    }
                    _ => tracing::warn!(
                        "HTTP {status}: could not parse JSON body as a JSON-RPC error"
                    ),
                }
            }
            return Err(StreamableHttpError::UnexpectedServerResponse(Cow::Owned(
                format_http_status_error(status, &body),
            )));
        }
        match content_type.as_deref() {
            Some(content_type) if is_mime(content_type, EVENT_STREAM_MIME_TYPE) => {
                let stream = bounded_sse_stream(response.bytes_stream(), max_sse_event_size);
                Ok(StreamableHttpPostResponse::Sse(stream, session_id))
            }
            Some(content_type) if is_mime(content_type, JSON_MIME_TYPE) => {
                // 通知与应答不等回复：JSON 解析不了也当作已接受；请求还在等回复，解析不了就报错，免得一直等 SSE
                let body = response
                    .bytes()
                    .await
                    .map_err(StreamableHttpError::Client)?;
                match serde_json::from_slice::<ServerJsonRpcMessage>(&body) {
                    Ok(parsed) => Ok(StreamableHttpPostResponse::Json(parsed, session_id)),
                    Err(error) if is_reply(&message) => {
                        tracing::warn!(
                            "could not parse JSON response as ServerJsonRpcMessage, treating as accepted: {error}"
                        );
                        Ok(StreamableHttpPostResponse::Accepted)
                    }
                    Err(error) => Err(StreamableHttpError::UnexpectedServerResponse(Cow::Owned(
                        format!(
                            "could not parse JSON response as ServerJsonRpcMessage: {error}: {}",
                            body_preview(&body)
                        ),
                    ))),
                }
            }
            _ => {
                tracing::warn!("unexpected content type: {content_type:?}");
                Err(StreamableHttpError::UnexpectedContentType(content_type))
            }
        }
    }
}

// ── SSE 单个事件的大小上限（同 rmcp 的 client_side_sse::bounded_sse_stream）──────────────────────

/// 读响应正文失败，或单个事件的大小超限。
#[derive(Debug)]
enum BoundedError {
    Source(Box<dyn std::error::Error + Send + Sync>),
    TooLarge { max_size: usize },
}

impl std::fmt::Display for BoundedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BoundedError::Source(error) => error.fmt(f),
            BoundedError::TooLarge { max_size } => {
                write!(f, "SSE event exceeded the maximum size of {max_size} bytes")
            }
        }
    }
}

impl std::error::Error for BoundedError {}

/// 按 SSE 的行规则数一个事件已攒下的字节：空行结束事件，注释行不计，多行 data 拼接时补的换行计入。
#[derive(Debug)]
struct EventSizeLimiter {
    max_size: usize,
    retained: usize,
    line: usize,
    comment: bool,
    after_cr: bool,
}

impl EventSizeLimiter {
    fn observe(&mut self, chunk: &[u8]) -> Result<(), ()> {
        for &byte in chunk {
            if std::mem::take(&mut self.after_cr) && byte == b'\n' {
                continue;
            }
            match byte {
                b'\r' => {
                    self.finish_line()?;
                    self.after_cr = true;
                }
                b'\n' => self.finish_line()?,
                _ => {
                    if self.line == 0 {
                        self.comment = byte == b':';
                    }
                    self.line = self.line.saturating_add(1);
                    self.check()?;
                }
            }
        }
        Ok(())
    }

    fn finish_line(&mut self) -> Result<(), ()> {
        if self.line == 0 {
            self.retained = 0;
        } else if !self.comment {
            self.retained = self.retained.saturating_add(self.line).saturating_add(1);
        }
        self.line = 0;
        self.comment = false;
        self.check()
    }

    fn check(&self) -> Result<(), ()> {
        if self.retained.saturating_add(self.line) > self.max_size {
            Err(())
        } else {
            Ok(())
        }
    }
}

struct BoundedBytes<S> {
    inner: S,
    limiter: EventSizeLimiter,
    failed: bool,
}

impl<S, E> Stream for BoundedBytes<S>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
    E: std::error::Error + Send + Sync + 'static,
{
    type Item = Result<Bytes, BoundedError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.failed {
            return Poll::Ready(None);
        }
        match ready!(self.inner.poll_next_unpin(cx)) {
            Some(Ok(chunk)) => {
                if self.limiter.observe(&chunk).is_err() {
                    self.failed = true;
                    let max_size = self.limiter.max_size;
                    Poll::Ready(Some(Err(BoundedError::TooLarge { max_size })))
                } else {
                    Poll::Ready(Some(Ok(chunk)))
                }
            }
            Some(Err(error)) => {
                self.failed = true;
                Poll::Ready(Some(Err(BoundedError::Source(Box::new(error)))))
            }
            None => Poll::Ready(None),
        }
    }
}

fn bounded_sse_stream<S, E>(stream: S, max_size: usize) -> BoxStream<'static, Result<Sse, SseError>>
where
    S: Stream<Item = Result<Bytes, E>> + Send + 'static,
    E: std::error::Error + Send + Sync + 'static,
{
    let bounded = BoundedBytes {
        inner: Box::pin(stream),
        limiter: EventSizeLimiter {
            max_size,
            retained: 0,
            line: 0,
            comment: false,
            after_cr: false,
        },
        failed: false,
    };
    SseStream::from_bytes_stream(bounded).boxed()
}

/// 从非 2xx HTTP 响应体中提取可读的上游错误说明（常见网关 JSON 的 `msg` / `message` / `error` 字段），
/// 避免把带 `log_id` 的原始 JSON 整段塞进界面错误提示。
fn format_http_status_error(status: StatusCode, body: &str) -> String {
    if let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(body) {
        for key in ["msg", "message", "error"] {
            if let Some(text) = map
                .get(key)
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|text| !text.is_empty())
            {
                return format!("HTTP {}: {text}", status.as_u16());
            }
        }
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("HTTP {status}: {}", body_preview(trimmed.as_bytes()))
    }
}

#[cfg(test)]
mod tests {
    use super::format_http_status_error;
    use http::StatusCode;

    #[test]
    fn extracts_readable_message_from_gateway_json() {
        let body = r#"{"msg":"上游服务错误: 需要先完成账号授权，请先在网页端完成授权","code":"HTTP_502","log_id":"FF123"}"#;
        assert_eq!(
            format_http_status_error(StatusCode::BAD_GATEWAY, body),
            "HTTP 502: 上游服务错误: 需要先完成账号授权，请先在网页端完成授权"
        );
    }

    #[test]
    fn falls_back_cleanly_for_plain_or_empty_body() {
        assert_eq!(
            format_http_status_error(StatusCode::INTERNAL_SERVER_ERROR, ""),
            "HTTP 500 Internal Server Error"
        );
        assert_eq!(
            format_http_status_error(StatusCode::SERVICE_UNAVAILABLE, "  upstream down  "),
            "HTTP 503 Service Unavailable: upstream down"
        );
    }
}

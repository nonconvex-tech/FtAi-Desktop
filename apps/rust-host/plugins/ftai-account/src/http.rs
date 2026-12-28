//! 账号服务与 FTAI 服务端共用的请求与响应处理，照 0.12 的 `http.ts`。失败一律是 [`RemoteError`]（`ftai-account/*`），
//! 宿主协议方法原样交给界面翻译。

use std::sync::Arc;
use std::time::Duration;

use ftai_remote::{ErrorCategory, RemoteError, UserAction};
use serde_json::{Value, json};

/// 请求超时，与旧版本一致。
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// 出网用的客户端：每次请求现取（设置页改了代理，下一次请求就用新的）。`no_redirect` 不跟随跳转，带登录令牌的请求用它。
#[derive(Clone)]
pub struct Clients {
    pub follow: Arc<dyn Fn() -> reqwest::Client + Send + Sync>,
    pub no_redirect: Arc<dyn Fn() -> reqwest::Client + Send + Sync>,
}

impl Clients {
    /// 测试与没有出网代理时用：直连。
    pub fn direct() -> Clients {
        let follow = ftai_tls::http_client()
            .no_proxy()
            .build()
            .expect("http client");
        let no_redirect = ftai_tls::http_client()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client");
        Clients {
            follow: Arc::new(move || follow.clone()),
            no_redirect: Arc::new(move || no_redirect.clone()),
        }
    }
}

/// 登录令牌的三种携带方式。旧版本对 FTAI 服务端的请求都同时带上三者，服务端各接口认的方式不一，照旧全带。
pub fn login_headers(token: &str) -> Vec<(&'static str, String)> {
    vec![
        ("authorization", format!("Bearer {token}")),
        ("x-token-user-auth", token.to_owned()),
        ("cookie", format!("FORE_COOKIE={token}")),
    ]
}

pub fn signed_out() -> RemoteError {
    RemoteError::new("ftai-account/signed-out", "login token rejected")
        .classified(ErrorCategory::AuthRejected, &[UserAction::SignIn])
}

/// 没拿到应答，也没有更具体的原因。有 HTTP 客户端给的错误时用 [`failed_request`]。
pub fn unreachable(origin: &str) -> RemoteError {
    RemoteError::new(
        "ftai-account/unreachable",
        format!("request to {origin} failed"),
    )
    .classified(ErrorCategory::Unknown, &[UserAction::Retry])
}

/// 请求没有完成。错误码都是 `unreachable`，类别按真实原因分：断网、超时，还是证书没通过系统的检查。
pub fn failed_request(origin: &str, error: &reqwest::Error) -> RemoteError {
    let category = if is_untrusted_certificate(error) {
        ErrorCategory::TlsUntrusted
    } else if error.is_timeout() {
        ErrorCategory::Timeout
    } else if error.is_connect() {
        ErrorCategory::Offline
    } else {
        ErrorCategory::Unknown
    };
    let mut causes = Vec::new();
    let mut source: Option<&dyn std::error::Error> = Some(error);
    while let Some(error) = source {
        causes.push(error.to_string());
        source = error.source();
    }
    unreachable(origin)
        .classified(category, &[UserAction::Retry])
        .caused_by(causes.join(": "))
}

/// 能不能用上次的结果顶上。登录或安全校验被拒、服务端答 401 或 403 时不能：那是对当前账号的结论，不是暂时出错。其余状态码
/// （包括网关一时找不到服务的 404）按出错处理。
pub fn may_use_last_known(error: &RemoteError) -> bool {
    let refused = error
        .details
        .as_ref()
        .and_then(|details| details.pointer("/diagnostic/httpStatus")?.as_u64())
        .is_some_and(|status| matches!(status, 401 | 403));
    !refused && error.category().is_none_or(ErrorCategory::may_degrade)
}

/// TLS 握手的错误包在 `io::Error` 里，`source()` 会越过它，要另取。
fn is_untrusted_certificate(error: &reqwest::Error) -> bool {
    let mut source = std::error::Error::source(error);
    while let Some(error) = source {
        let inner = error
            .downcast_ref::<std::io::Error>()
            .and_then(std::io::Error::get_ref)
            .and_then(|inner| inner.downcast_ref::<rustls::Error>())
            .or_else(|| error.downcast_ref::<rustls::Error>());
        if matches!(inner, Some(rustls::Error::InvalidCertificate(_))) {
            return true;
        }
        source = error.source();
    }
    false
}

/// 设备登录带的添加登记账号服务不认：没登记过、过期了，或已经被别的设备用掉。
pub fn device_enrollment_invalid() -> RemoteError {
    RemoteError::new(
        "ftai-account/device-enrollment-invalid",
        "device enrollment is unknown, expired or already used",
    )
    .classified(ErrorCategory::Server, &[UserAction::Retry])
}

pub fn rejected(summary: impl Into<String>, message: String) -> RemoteError {
    RemoteError::new("ftai-account/rejected", summary)
        .with_details(json!({ "message": message }))
        .classified(
            ErrorCategory::Server,
            &[UserAction::Retry, UserAction::SendFeedback],
        )
}

/// 调用方给的请求本身不对（如 multipart 字段的媒体类型），没有发出去。
pub fn invalid_request(summary: impl Into<String>) -> RemoteError {
    RemoteError::new("ftai-account/invalid-request", summary)
        .classified(ErrorCategory::Engine, &[UserAction::SendFeedback])
}

pub fn invalid_response(summary: impl Into<String>) -> RemoteError {
    RemoteError::new("ftai-account/invalid-response", summary).classified(
        ErrorCategory::Server,
        &[UserAction::Retry, UserAction::SendFeedback],
    )
}

/// 从错误响应里取服务端给出的原因；取不到时为空串。
pub fn server_message(payload: &Value) -> String {
    if let Some(text) = payload.as_str() {
        return text.trim().to_owned();
    }
    let Some(record) = payload.as_object() else {
        return String::new();
    };
    for key in ["message", "msg", "error_message", "detail", "error"] {
        match record.get(key) {
            Some(Value::String(value)) if !value.trim().is_empty() => {
                return value.trim().to_owned();
            }
            Some(Value::Object(nested)) => {
                if let Some(Value::String(message)) = nested.get("message") {
                    return message.trim().to_owned();
                }
            }
            _ => {}
        }
    }
    String::new()
}

/// 服务端的响应信封 `{ code, data }`：code 为 0 / 200 表示成功；也可能直接是数据本身。信封表示失败时为 `rejected`。
pub fn unwrap(payload: Value) -> Result<Value, RemoteError> {
    let Some(record) = payload.as_object() else {
        return Ok(payload);
    };
    let (Some(code), Some(_)) = (record.get("code"), record.get("data")) else {
        return Ok(payload);
    };
    let ok = matches!(code, Value::Number(number) if number.as_i64() == Some(0) || number.as_i64() == Some(200))
        || matches!(code, Value::String(text) if text == "0" || text == "200");
    if !ok {
        return Err(rejected("request rejected", server_message(&payload)));
    }
    Ok(record["data"].clone())
}

/// 发请求；网络错误与超时的错误码都是 `unreachable`，类别按原因分。
pub async fn send(
    request: reqwest::RequestBuilder,
    origin: &str,
    timeout: Duration,
) -> Result<reqwest::Response, RemoteError> {
    request
        .timeout(timeout)
        .send()
        .await
        .map_err(|error| failed_request(origin, &error))
}

/// 读 JSON 响应，不拆信封。空响应为 null；非 2xx 按服务端拒绝处理，带上它给出的原因；网关页等非 JSON 内容按响应无效处理。
pub async fn read_body(response: reqwest::Response) -> Result<Value, RemoteError> {
    let status = response.status();
    let origin = response.url().origin().ascii_serialization();
    let text = response
        .text()
        .await
        .map_err(|error| failed_request(&origin, &error))?;
    let payload = if text.is_empty() {
        Value::Null
    } else {
        match serde_json::from_str(&text) {
            Ok(payload) => payload,
            Err(_) if !status.is_success() => {
                return Err(rejected(format!("HTTP {}", status.as_u16()), String::new())
                    .http_status(status.as_u16()));
            }
            Err(_) => return Err(invalid_response("response is not JSON")),
        }
    };
    if !status.is_success() {
        return Err(rejected(
            format!("HTTP {}", status.as_u16()),
            server_message(&payload),
        )
        .http_status(status.as_u16()));
    }
    Ok(payload)
}

/// 读 JSON 响应并拆信封。
pub async fn read_json(response: reqwest::Response) -> Result<Value, RemoteError> {
    unwrap(read_body(response).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_verdict_on_the_account_rules_out_the_last_result() {
        let answered = |status| rejected("HTTP", String::new()).http_status(status);
        for status in [401, 403] {
            assert!(!may_use_last_known(&answered(status)), "{status}");
        }
        for status in [404, 408, 429, 500, 503] {
            assert!(may_use_last_known(&answered(status)), "{status}");
        }
        let of = |category| unreachable("http://localhost").classified(category, &[]);
        assert!(!may_use_last_known(&of(ErrorCategory::AuthRejected)));
        assert!(!may_use_last_known(&of(ErrorCategory::SecurityViolation)));
        assert!(may_use_last_known(&of(ErrorCategory::Offline)));
        assert!(may_use_last_known(&of(ErrorCategory::Timeout)));
    }
}

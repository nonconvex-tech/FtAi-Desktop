//! 公网 HTTP(S) 抓取，照 0.12 web-fetch-http 的 provider.ts：校验并钉住公网地址，只跟同源跳转，限时限量，按类型归类并
//! 解码正文，排版交给工具。请求不带 cookie 与任何身份。
//!
//! 经不经代理按出网插件的设置（`route_for`）：走代理时由代理解析源站，本地没有地址可校验，钉住反而会绕过代理直连；
//! 直连时自己解析、校验整组地址并只连它们。不许连的 IP 字面量即使按设置该走代理也走校验的那条路（见 network.rs）。

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use reqwest::header::{CONTENT_TYPE, LOCATION};
use url::Url;

use crate::network::is_non_public_ip_literal;
use crate::policy::{
    BodyKind, WebError, classify_content_type, decoder_for_charset, is_same_origin, parse_charset,
    utf16_len, utf16_prefix, validate_fetch_url,
};

/// 抓取的限制（组合给出，有默认值）。
#[derive(Debug, Clone)]
pub struct Limits {
    /// 响应体的字节上限：声明的长度超过时直接拒绝，读着超过时截断。
    pub max_response_bytes: usize,
    /// 解码后正文的长度上限（UTF-16 码元），超过时截断。
    pub max_body_chars: usize,
    /// 整次抓取（含跳转与读正文）的时限。
    pub timeout: Duration,
    /// 最多跟几次同源跳转。
    pub max_redirects: u32,
    pub user_agent: String,
}

/// 抓取的结果。非 2xx 也是结果，不是失败（工具再按状态码记成失败）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetched {
    /// 最后一跳的地址。
    pub url: String,
    pub status_code: u16,
    pub kind: BodyKind,
    pub content: String,
    /// 正文被字节或长度上限截断过。
    pub truncated: bool,
}

/// 这个地址按当前设置经哪个代理出网；直连时为 None。
pub type Route = Arc<dyn Fn(&Url) -> Option<String> + Send + Sync>;
/// 解析主机名并校验成一组公网地址（[`crate::network::resolve_public_addresses`]）；测试里换成固定的应答。
pub type ResolvePublic =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<Vec<IpAddr>, WebError>> + Send + Sync>;

pub struct HttpFetcher {
    pub limits: Limits,
    pub route: Route,
    pub resolve: ResolvePublic,
}

fn is_redirect(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

/// 传输层的失败（连不上、读到一半断开）。超时与取消在外层分开处理。
fn network_failed(error: reqwest::Error) -> WebError {
    let mut message = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        message.push_str(&format!(": {cause}"));
        source = cause.source();
    }
    WebError::new(format!("web fetch failed: {message}"), "WEB_PROVIDER_ERROR")
}

fn client_failed(error: reqwest::Error) -> WebError {
    WebError::new(format!("web fetch failed: {error}"), "WEB_PROVIDER_ERROR")
}

impl HttpFetcher {
    /// 抓一个地址。超过时限为 `WEB_FETCH_TIMEOUT`；调用方取消时直接丢弃这个 future。
    pub async fn fetch(&self, url: &str) -> Result<Fetched, WebError> {
        match tokio::time::timeout(self.limits.timeout, self.follow_and_read(url)).await {
            Ok(result) => result,
            Err(_) => Err(WebError::new("web fetch timed out", "WEB_FETCH_TIMEOUT")),
        }
    }

    /// 跟同源跳转到上限为止，再读最后一跳的响应。
    async fn follow_and_read(&self, initial: &str) -> Result<Fetched, WebError> {
        let mut current = validate_fetch_url(initial)?;
        let mut followed = 0;
        loop {
            let response = self.request_once(&current).await?;
            let status = response.status().as_u16();
            if !is_redirect(status) {
                return self.read_body(response, current).await;
            }
            // 先查跳转次数，再解析、校验下一跳
            if followed >= self.limits.max_redirects {
                return Err(WebError::new(
                    format!(
                        "exceeded the maximum of {} redirects",
                        self.limits.max_redirects
                    ),
                    "WEB_REDIRECT_BLOCKED",
                ));
            }
            let Some(location) = response.headers().get(LOCATION) else {
                return Err(WebError::new(
                    format!("redirect response (HTTP {status}) without a Location header"),
                    "WEB_PROVIDER_ERROR",
                ));
            };
            let location = String::from_utf8_lossy(location.as_bytes()).into_owned();
            let target = current.join(&location).map_err(|_| {
                WebError::new(
                    format!("invalid redirect Location \"{location}\""),
                    "WEB_PROVIDER_ERROR",
                )
            })?;
            // 下一跳同样过一遍请求前的检查：跳转不能是带账号密码、非 http(s) 或超长地址的后门
            let target = validate_fetch_url(target.as_str())?;
            if !is_same_origin(&target, &current) {
                return Err(WebError::new(
                    format!(
                        "cross-origin redirect to {} is not followed automatically; retry against that URL directly",
                        target.origin().ascii_serialization()
                    ),
                    "WEB_REDIRECT_BLOCKED",
                ));
            }
            // 丢掉响应即释放连接
            drop(response);
            current = target;
            followed += 1;
        }
    }

    async fn request_once(&self, url: &Url) -> Result<reqwest::Response, WebError> {
        let host = url.host_str().unwrap_or_default();
        let builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
        let builder = match (self.route)(url) {
            // 由代理解析源站：没有本地地址可校验，也不钉住
            Some(proxy) if !is_non_public_ip_literal(host) => {
                builder.proxy(reqwest::Proxy::all(&proxy).map_err(|error| {
                    WebError::new(format!("web fetch failed: {error}"), "WEB_PROVIDER_ERROR")
                })?)
            }
            _ => {
                let addresses = (self.resolve)(host.to_owned()).await?;
                let builder = builder.no_proxy();
                if !matches!(url.host(), Some(url::Host::Domain(_))) {
                    // 字面量不经解析，校验过就是连接的地址
                    builder
                } else {
                    let port = url.port_or_known_default().unwrap_or(80);
                    let pinned: Vec<SocketAddr> = addresses
                        .into_iter()
                        .map(|address| SocketAddr::new(address, port))
                        .collect();
                    builder.resolve_to_addrs(host, &pinned)
                }
            }
        };
        let client = builder.build().map_err(client_failed)?;
        client
            .get(url.clone())
            .header(reqwest::header::USER_AGENT, &self.limits.user_agent)
            .header(
                reqwest::header::ACCEPT,
                "text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8",
            )
            .send()
            .await
            .map_err(network_failed)
    }

    /// 读最后一跳：按类型归类、限量读取、按 charset 解码。
    async fn read_body(
        &self,
        mut response: reqwest::Response,
        final_url: Url,
    ) -> Result<Fetched, WebError> {
        let status_code = response.status().as_u16();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned());
        // 错误状态由工具按状态码记成失败（见 crate::advice），不看正文：类型或编码认不出时不该盖过状态码，按空正文返回
        let unreadable_error = || Fetched {
            url: final_url.to_string(),
            status_code,
            kind: BodyKind::Text,
            content: String::new(),
            truncated: false,
        };
        let kind = classify_content_type(content_type.as_deref());
        if kind.is_none() && status_code >= 400 {
            return Ok(unreadable_error());
        }
        let Some(kind) = kind else {
            return Err(WebError::new(
                format!(
                    "unsupported content type \"{}\"",
                    content_type.as_deref().unwrap_or("unknown")
                ),
                "WEB_UNSUPPORTED_CONTENT_TYPE",
            ));
        };
        // 读正文之前先认 charset：认不出时不白读
        let encoding = match decoder_for_charset(parse_charset(content_type.as_deref()).as_deref())
        {
            Ok(encoding) => encoding,
            Err(_) if status_code >= 400 => return Ok(unreadable_error()),
            Err(error) => return Err(error),
        };
        let max = self.limits.max_response_bytes;
        if response
            .content_length()
            .is_some_and(|length| length > max as u64)
        {
            return Err(WebError::new(
                format!("response exceeds the maximum of {max} bytes"),
                "WEB_FETCH_TOO_LARGE",
            ));
        }
        // 声明的长度可能偏小：读着超过上限时截断而不是失败；正好读满不算截断
        let mut bytes = Vec::new();
        let mut truncated_by_bytes = false;
        while let Some(chunk) = response.chunk().await.map_err(network_failed)? {
            let remaining = max - bytes.len();
            if chunk.len() > remaining {
                bytes.extend_from_slice(&chunk[..remaining]);
                truncated_by_bytes = true;
                break;
            }
            bytes.extend_from_slice(&chunk);
        }
        let (decoded, _) = encoding.decode_with_bom_removal(&bytes);
        let truncated_by_chars = utf16_len(&decoded) > self.limits.max_body_chars;
        let content = if truncated_by_chars {
            utf16_prefix(&decoded, self.limits.max_body_chars).to_owned()
        } else {
            decoded.into_owned()
        };
        Ok(Fetched {
            url: final_url.to_string(),
            status_code,
            kind,
            content,
            truncated: truncated_by_bytes || truncated_by_chars,
        })
    }
}

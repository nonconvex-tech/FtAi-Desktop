//! OAuth 的 HTTP 一层（rmcp 的 [`OAuthHttpClient`]）：发现、动态注册、换取与刷新令牌经出网插件的客户端出网，同 MCP 的 HTTP
//! 一层（http.rs）。rmcp 要求不跟随重定向的请求（令牌请求）用出网插件的 `no_redirect_client()`；超时用 rmcp 给的；响应体上限
//! 同 rmcp（1 MiB）。不像 rmcp 的默认客户端那样按解析后的地址过滤私网与云元数据地址：同 0.12（TS 的 SDK 也不过滤）。
//!
//! 配置了 `oauth_resource` 时，令牌请求里的资源指示（RFC 8707 的 `resource`）换成配置的，同 0.12 的 `validateResourceURL`：
//! rmcp 只用发现到的或服务器地址，没有地方设置。授权地址里的同一个参数由登录换（login.rs）。

use futures::StreamExt;
use http::header::{CONTENT_LENGTH, CONTENT_TYPE};
use rmcp::transport::auth::{
    OAuthHttpClient, OAuthHttpClientError, OAuthHttpClientFuture, OAuthHttpRedirectPolicy,
    OAuthHttpRequest,
};

use crate::http::ClientSource;

/// 同 rmcp 的 MAX_OAUTH_HTTP_RESPONSE_BODY_BYTES。
const MAX_RESPONSE_BODY_BYTES: usize = 1024 * 1024;

/// 走出网插件的 OAuth 请求。
pub struct NetworkOAuthHttp {
    follow: ClientSource,
    stop: ClientSource,
    resource: Option<String>,
}

impl NetworkOAuthHttp {
    /// `follow` 跟随重定向，`stop` 不跟随；`resource` 是配置的资源指示。
    pub fn new(
        follow: ClientSource,
        stop: ClientSource,
        resource: Option<String>,
    ) -> NetworkOAuthHttp {
        NetworkOAuthHttp {
            follow,
            stop,
            resource,
        }
    }
}

impl OAuthHttpClient for NetworkOAuthHttp {
    fn execute(&self, request: OAuthHttpRequest) -> OAuthHttpClientFuture<'_> {
        Box::pin(async move {
            let OAuthHttpRequest {
                request,
                redirect_policy,
                timeout,
                ..
            } = request;
            // 不认识的策略按不跟随：令牌跟着跳转发去别处比多失败一次糟
            let client = if matches!(redirect_policy, OAuthHttpRedirectPolicy::Follow) {
                (self.follow)()
            } else {
                (self.stop)()
            };
            let request = match &self.resource {
                Some(resource) => with_resource(request, resource),
                None => request,
            };
            let mut request = reqwest::Request::try_from(request).map_err(boxed)?;
            *request.timeout_mut() = timeout;
            let response = client.execute(request).await.map_err(boxed)?;

            let mut builder = http::Response::builder()
                .status(response.status())
                .version(response.version());
            for (name, value) in response.headers() {
                builder = builder.header(name, value);
            }
            let mut body = Vec::new();
            let mut chunks = response.bytes_stream();
            while let Some(chunk) = chunks.next().await {
                let chunk = chunk.map_err(boxed)?;
                if chunk.len() > MAX_RESPONSE_BODY_BYTES - body.len() {
                    return Err(boxed(std::io::Error::other(format!(
                        "OAuth HTTP response body exceeds {MAX_RESPONSE_BODY_BYTES} bytes"
                    ))));
                }
                body.extend_from_slice(&chunk);
            }
            builder.body(body).map_err(boxed)
        })
    }
}

fn boxed(error: impl std::error::Error + Send + Sync + 'static) -> OAuthHttpClientError {
    Box::new(error)
}

/// 表单请求体里带 `resource` 的（换取与刷新令牌），换成配置的资源指示；其余请求原样。
pub fn with_resource(
    mut request: http::Request<Vec<u8>>,
    resource: &str,
) -> http::Request<Vec<u8>> {
    let form = request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/x-www-form-urlencoded"));
    if !form {
        return request;
    }
    let pairs: Vec<(String, String)> = url::form_urlencoded::parse(request.body())
        .into_owned()
        .collect();
    if !pairs.iter().any(|(key, _)| key == "resource") {
        return request;
    }
    let body = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs.iter().map(|(key, value)| {
            (
                key.as_str(),
                if key == "resource" {
                    resource
                } else {
                    value.as_str()
                },
            )
        }))
        .finish();
    // 长度变了：去掉原来的 Content-Length，由客户端按新的请求体算
    request.headers_mut().remove(CONTENT_LENGTH);
    *request.body_mut() = body.into_bytes();
    request
}

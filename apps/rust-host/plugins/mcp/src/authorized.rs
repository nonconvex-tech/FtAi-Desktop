//! 带 OAuth 令牌的 HTTP 一层：存有令牌的 HTTP 服务器经它连接（同 0.12 的 SDK 由认证提供方带令牌、被拒后刷新）。请求带上
//! 当前的访问令牌；服务器以 401 拒绝时：
//!
//! - 先现读记录：别的连接已经换上新令牌（刷新或重新登录）就用新的重试一次；
//! - 否则自己刷新（rmcp 的 `AuthorizationManager`，用刷新令牌换新的、写回记录），拿到新令牌重试一次；
//! - 都不成就照常报 401，连接以「需要登录」失败，不弹授权页。刷新令牌被拒时删掉令牌（oauth.rs）。网络之类的故障按连接失败，
//!   照常重连。
//!
//! 发现授权服务器的元数据只在要刷新时做（同 0.12 的 SDK），令牌有效时连接不多发请求。
//!
//! 刷新按记录排队（单飞）。从现读、刷新到写回放在单独的任务里做完，调用方走开（连接关掉、轮次取消）也照样写回：上游轮换之后、
//! 写回之前被打断，存着的就是已失效的令牌。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures::stream::BoxStream;
use http::{HeaderName, HeaderValue};
use rmcp::model::ClientJsonRpcMessage;
use rmcp::transport::auth::{AuthError, AuthorizationManager, OAuthClientConfig};
use rmcp::transport::streamable_http_client::{
    SseError, StreamableHttpClient, StreamableHttpError, StreamableHttpPostResponse,
};
use sse_stream::Sse;

use crate::http::NetworkHttp;
use crate::oauth::{OAuthServer, OAuthStore, RecordCredentials, stored_credentials};
use crate::oauth_http::NetworkOAuthHttp;

type HttpError = StreamableHttpError<reqwest::Error>;

/// 一个连接的令牌：当前的访问令牌，被拒时怎么换。
pub struct TokenSource {
    store: OAuthStore,
    server: OAuthServer,
    http: Arc<NetworkOAuthHttp>,
    current: Mutex<String>,
}

impl TokenSource {
    pub fn new(
        store: OAuthStore,
        server: OAuthServer,
        http: Arc<NetworkOAuthHttp>,
        token: String,
    ) -> TokenSource {
        TokenSource {
            store,
            server,
            http,
            current: Mutex::new(token),
        }
    }

    fn token(&self) -> String {
        self.current.lock().unwrap().clone()
    }

    /// `sent` 被服务器拒了：换一个令牌，换不到（要重新登录）时为 None。
    async fn recover(self: &Arc<Self>, sent: &str) -> Result<Option<String>, AuthError> {
        let source = self.clone();
        let sent = sent.to_owned();
        tokio::spawn(async move { source.recover_now(&sent).await })
            .await
            .unwrap_or_else(|error| Err(AuthError::InternalError(error.to_string())))
    }

    async fn recover_now(&self, sent: &str) -> Result<Option<String>, AuthError> {
        let (name, url) = (&self.server.name, &self.server.url);
        let _turn = self.store.lock(name, url).await;
        let stored = self
            .store
            .access_token(name, url)
            .await
            .map_err(|error| AuthError::CredentialStoreError(format!("{error:#}")))?;
        let fresh = match stored {
            // 排在前面的刷新或重新登录已经换上新的
            Some(token) if token != sent => Some(token),
            Some(_) => refresh(&self.store, &self.server, self.http.clone()).await?,
            None => None,
        };
        if let Some(token) = &fresh {
            *self.current.lock().unwrap() = token.clone();
        }
        Ok(fresh)
    }
}

/// 用存下的刷新令牌换新的访问令牌并写回；没有刷新令牌或被拒（要重新登录）时为 None。调用方持有这条记录的锁。
async fn refresh(
    store: &OAuthStore,
    server: &OAuthServer,
    http: Arc<NetworkOAuthHttp>,
) -> Result<Option<String>, AuthError> {
    let grant = store
        .read(&server.name, &server.url)
        .await
        .map_err(|error| AuthError::CredentialStoreError(format!("{error:#}")))?;
    let Some(grant) = grant else {
        return Ok(None);
    };
    let Some(credentials) = stored_credentials(&grant, server.client_id.as_deref()) else {
        return Ok(None);
    };
    if grant["tokens"]["refresh_token"].as_str().is_none() {
        return Ok(None);
    }
    let mut manager =
        AuthorizationManager::new_with_oauth_http_client(server.url.as_str(), http).await?;
    let resolution = manager.resolve_metadata().await?;
    manager.set_metadata(resolution.metadata);
    // 回调地址只是登记的标记，刷新不发送它；旧版本导入的记录也有一个
    let redirect = grant["redirectUrl"].as_str().unwrap_or(&server.url);
    let mut config = OAuthClientConfig::new(credentials.client_id, redirect);
    if let Some(secret) = grant["clientInformation"]["client_secret"]
        .as_str()
        .filter(|secret| !secret.is_empty())
    {
        config = config.with_client_secret(secret);
    }
    manager.configure_client(config)?;
    manager.set_credential_store(RecordCredentials::new(store.clone(), server.clone()));
    match manager.refresh_token().await {
        Ok(tokens) => Ok(serde_json::to_value(tokens)
            .ok()
            .and_then(|tokens| tokens["access_token"].as_str().map(str::to_owned))),
        Err(AuthError::AuthorizationRequired | AuthError::TokenRefreshRejected(_)) => Ok(None),
        Err(error) => Err(error),
    }
}

/// 出网插件的 HTTP 一层，存有令牌时带上它、被拒时换一个重试一次。
#[derive(Clone)]
pub struct AuthorizedHttp {
    inner: NetworkHttp,
    auth: Option<Arc<TokenSource>>,
}

impl AuthorizedHttp {
    pub fn new(inner: NetworkHttp, auth: Option<Arc<TokenSource>>) -> AuthorizedHttp {
        AuthorizedHttp { inner, auth }
    }

    async fn authorized<T, F, Fut>(
        &self,
        auth_header: Option<String>,
        call: F,
    ) -> Result<T, HttpError>
    where
        F: Fn(Option<String>) -> Fut,
        Fut: Future<Output = Result<T, HttpError>>,
    {
        let Some(auth) = &self.auth else {
            return call(auth_header).await;
        };
        let sent = auth.token();
        match call(Some(sent.clone())).await {
            Err(StreamableHttpError::AuthRequired(challenge)) => match auth.recover(&sent).await {
                Ok(Some(fresh)) => call(Some(fresh)).await,
                Ok(None) => Err(StreamableHttpError::AuthRequired(challenge)),
                Err(error) => Err(StreamableHttpError::Auth(error)),
            },
            result => result,
        }
    }
}

impl StreamableHttpClient for AuthorizedHttp {
    type Error = reqwest::Error;

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, HttpError> {
        self.authorized(auth_header, |token| {
            self.inner.get_stream(
                uri.clone(),
                session_id.clone(),
                last_event_id.clone(),
                token,
                custom_headers.clone(),
            )
        })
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
        self.authorized(auth_header, |token| {
            self.inner.get_stream_with_max_sse_event_size(
                uri.clone(),
                session_id.clone(),
                last_event_id.clone(),
                token,
                custom_headers.clone(),
                max_sse_event_size,
            )
        })
        .await
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), HttpError> {
        self.authorized(auth_header, |token| {
            self.inner.delete_session(
                uri.clone(),
                session_id.clone(),
                token,
                custom_headers.clone(),
            )
        })
        .await
    }

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, HttpError> {
        self.authorized(auth_header, |token| {
            self.inner.post_message(
                uri.clone(),
                message.clone(),
                session_id.clone(),
                token,
                custom_headers.clone(),
            )
        })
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
        self.authorized(auth_header, |token| {
            self.inner.post_message_with_max_sse_event_size(
                uri.clone(),
                message.clone(),
                session_id.clone(),
                token,
                custom_headers.clone(),
                max_sse_event_size,
            )
        })
        .await
    }
}

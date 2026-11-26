//! MCP 服务器存下的 OAuth 状态，与 0.12 的 oauth.ts 共用同一条凭据记录：按「服务器名 + 地址」一条，作用域 `ftai-mcp`、
//! 名字 `server-<sha256(名字\0地址) 的前 32 位>`，`grant` 的 payload 是 `{ url, redirectUrl?, clientInformation?, tokens? }`。
//! `tokens` 的键同 OAuth 的令牌响应，Rust 写回时也不加别的字段：0.12 读写同一条记录。
//!
//! 刷新令牌见 authorized.rs，交互登录见 login.rs。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use ftai_plugin_credentials_keyring::{CredentialKey, CredentialProvider, CredentialRecord};
use futures::FutureExt;
use rmcp::transport::auth::{AuthError, CredentialStore, StoredCredentials};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::OwnedMutexGuard;

use crate::config::HttpTransport;

/// 凭据记录的作用域：插件的名字（同 0.12）。
const RECORD_SCOPE: &str = "ftai-mcp";

/// 一个服务器的 OAuth 设置（同 0.12 的 `oauthServerOf`）。
#[derive(Debug, Clone)]
pub struct OAuthServer {
    pub name: String,
    pub url: String,
    pub scopes: Option<Vec<String>>,
    /// 预先注册的客户端（`oauth.client_id`）；没有时动态注册。
    pub client_id: Option<String>,
    /// 资源指示（`oauth_resource`）；没有时按 rmcp 的规则（发现到的，或服务器地址）。
    pub resource: Option<String>,
}

impl OAuthServer {
    pub fn of(name: &str, http: &HttpTransport) -> OAuthServer {
        OAuthServer {
            name: name.to_owned(),
            url: http.url.clone(),
            scopes: http.scopes.clone(),
            client_id: http.oauth_client_id.clone(),
            resource: http.oauth_resource.clone(),
        }
    }
}

#[derive(Clone)]
pub struct OAuthStore {
    credentials: Arc<dyn CredentialProvider>,
    /// 每条记录一把锁：刷新令牌排队（单飞），排在后面的现读到新令牌就不再刷。
    locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
}

impl OAuthStore {
    pub fn new(credentials: Arc<dyn CredentialProvider>) -> OAuthStore {
        OAuthStore {
            credentials,
            locks: Arc::default(),
        }
    }

    /// 轮到这条记录（同一个宿主里）。
    pub async fn lock(&self, server: &str, url: &str) -> OwnedMutexGuard<()> {
        let lock = self
            .locks
            .lock()
            .unwrap()
            .entry(format!("{server}\0{url}"))
            .or_default()
            .clone();
        lock.lock_owned().await
    }

    fn key(server: &str, url: &str) -> anyhow::Result<CredentialKey> {
        let digest = Sha256::digest(format!("{server}\0{url}").as_bytes());
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        CredentialKey::new(RECORD_SCOPE, &format!("server-{}", &hex[..32]))
    }

    /// 这个服务器存下的状态；没有、不是授权记录或地址对不上时为 None（地址改了就要重新登录，同旧版）。
    pub async fn read(&self, server: &str, url: &str) -> anyhow::Result<Option<Value>> {
        let record = self
            .credentials
            .read_record(&OAuthStore::key(server, url)?)
            .await?;
        let Some(CredentialRecord::Grant { payload }) = record else {
            return Ok(None);
        };
        Ok((payload["url"].as_str() == Some(url)).then_some(payload))
    }

    /// 存下的访问令牌；没有令牌时为 None。
    pub async fn access_token(&self, server: &str, url: &str) -> anyhow::Result<Option<String>> {
        let grant = self.read(server, url).await?;
        Ok(grant
            .as_ref()
            .and_then(|grant| grant["tokens"]["access_token"].as_str())
            .map(str::to_owned))
    }

    /// 是否存有令牌（认证状态显示为「已 OAuth 登录」）。
    pub async fn has_tokens(&self, server: &str, url: &str) -> anyhow::Result<bool> {
        Ok(self
            .read(server, url)
            .await?
            .is_some_and(|grant| grant.get("tokens").is_some_and(|tokens| !tokens.is_null())))
    }

    /// 改这条记录：`mutate` 拿到地址相同的当前状态（没有时为 None），返回新的状态，None 表示不改。读—改—写在凭据存储的锁里，
    /// 存储支持时跨进程互斥。
    pub async fn modify(
        &self,
        server: &str,
        url: &str,
        mutate: impl FnOnce(Option<Value>) -> Option<Value> + Send + 'static,
    ) -> anyhow::Result<()> {
        let key = OAuthStore::key(server, url)?;
        let url = url.to_owned();
        self.credentials
            .modify_record(
                &key,
                Box::new(move |current| {
                    let grant = match current {
                        Some(CredentialRecord::Grant { payload })
                            if payload["url"].as_str() == Some(url.as_str()) =>
                        {
                            Some(payload)
                        }
                        _ => None,
                    };
                    let next = mutate(grant).map(|payload| CredentialRecord::Grant { payload });
                    async move { Ok(next) }.boxed()
                }),
            )
            .await
            .map(|_| ())
    }

    /// 整条换成 `payload`（数据导入写旧版本的令牌、交互登录换到令牌时）。
    pub async fn write(&self, server: &str, url: &str, payload: Value) -> anyhow::Result<()> {
        let key = OAuthStore::key(server, url)?;
        self.credentials
            .modify_record(
                &key,
                Box::new(move |_| {
                    Box::pin(async move { Ok(Some(CredentialRecord::Grant { payload })) })
                }),
            )
            .await
            .map(|_| ())
    }

    /// 删掉一个服务器的 OAuth 状态（删除服务器、卸载能力包时）。
    pub async fn delete(&self, server: &str, url: &str) -> anyhow::Result<()> {
        self.credentials
            .delete_record(&OAuthStore::key(server, url)?)
            .await
    }
}

/// 存下的状态换成 rmcp 的凭据：客户端 id 取配置的或注册得到的，令牌原样（键同 OAuth 的令牌响应）。不记收到令牌的时间：
/// rmcp 就不按过期时间预先刷新，只在请求被拒后刷新，同 0.12 的 SDK（旧版本导入的令牌也不带过期时间）。
pub fn stored_credentials(grant: &Value, client_id: Option<&str>) -> Option<StoredCredentials> {
    let client_id = client_id.or_else(|| grant["clientInformation"]["client_id"].as_str())?;
    let tokens = grant
        .get("tokens")
        .filter(|tokens| !tokens.is_null())
        .and_then(|tokens| serde_json::from_value(tokens.clone()).ok())?;
    let scopes = grant["tokens"]["scope"]
        .as_str()
        .map(|scope| scope.split_whitespace().map(str::to_owned).collect())
        .unwrap_or_default();
    Some(StoredCredentials::new(
        client_id.to_owned(),
        Some(tokens),
        scopes,
        None,
    ))
}

/// rmcp 的凭据存储接到一条记录上（刷新令牌时用）：读出、写回都按 0.12 的格式，只动 `tokens`，注册结果与回调地址照旧。
pub struct RecordCredentials {
    store: OAuthStore,
    server: OAuthServer,
}

impl RecordCredentials {
    pub fn new(store: OAuthStore, server: OAuthServer) -> RecordCredentials {
        RecordCredentials { store, server }
    }

    async fn set_tokens(&self, tokens: Option<Value>) -> Result<(), AuthError> {
        let url = self.server.url.clone();
        self.store
            .modify(&self.server.name, &self.server.url, move |current| {
                let mut grant = current.unwrap_or_else(|| serde_json::json!({ "url": url }));
                match tokens {
                    Some(tokens) => grant["tokens"] = tokens,
                    None => {
                        grant.as_object_mut()?.remove("tokens")?;
                    }
                }
                Some(grant)
            })
            .await
            .map_err(store_error)
    }
}

fn store_error(error: anyhow::Error) -> AuthError {
    AuthError::CredentialStoreError(format!("{error:#}"))
}

#[async_trait]
impl CredentialStore for RecordCredentials {
    async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
        let grant = self
            .store
            .read(&self.server.name, &self.server.url)
            .await
            .map_err(store_error)?;
        Ok(grant.and_then(|grant| stored_credentials(&grant, self.server.client_id.as_deref())))
    }

    async fn save(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
        let tokens = credentials
            .token_response
            .map(|tokens| serde_json::to_value(tokens))
            .transpose()
            .map_err(|error| AuthError::CredentialStoreError(error.to_string()))?;
        self.set_tokens(tokens).await
    }

    async fn clear(&self) -> Result<(), AuthError> {
        self.set_tokens(None).await
    }

    /// 授权服务器拒绝了刷新令牌（`invalid_grant`）：删掉令牌，下次连接显示为需要登录（同 0.12 的 `invalidateCredentials`）。
    /// 只删这次用掉的那份：别的连接或另一次登录已经换上新的，就不动。
    async fn on_refresh_token_rejected(
        &self,
        credentials: &StoredCredentials,
    ) -> Result<(), AuthError> {
        let rejected = credentials
            .token_response
            .as_ref()
            .and_then(|tokens| serde_json::to_value(tokens).ok())
            .and_then(|tokens| tokens["refresh_token"].as_str().map(str::to_owned));
        self.store
            .modify(&self.server.name, &self.server.url, move |current| {
                let mut grant = current?;
                if grant["tokens"]["refresh_token"].as_str() != rejected.as_deref() {
                    return None;
                }
                grant.as_object_mut()?.remove("tokens");
                Some(grant)
            })
            .await
            .map_err(store_error)
    }
}

/// 旧版本存下的一份 OAuth 令牌（旧版 `~/.ftai/.credentials.json` 的一条，导入器已核对过能用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyOAuthGrant {
    pub url: String,
    pub client_id: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub scopes: Vec<String>,
}

/// 导入旧令牌的结论（同 0.12）：导入了；没有这个名字下、地址相同的 HTTP 服务器；已有另一份令牌。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyOAuthImport {
    Imported,
    NoServer,
    Exists,
}

/// 同旧版：服务器地址（去掉片段）的 sha256 前 9 字节，base64url。
fn callback_id(server_url: &str) -> anyhow::Result<String> {
    use base64::Engine;
    let mut url = url::Url::parse(server_url)?;
    url.set_fragment(None);
    let digest = Sha256::digest(url.as_str().as_bytes());
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&digest[..9]))
}

/// 回调地址：配置了回调地址时用它，否则是本机回环地址上的 `/callback`，末尾加服务器地址的摘要（同 0.12 的 `callbackAddress`）。
pub(crate) fn callback_address(
    server_url: &str,
    port: Option<u16>,
    callback_url: Option<&str>,
) -> anyhow::Result<String> {
    let base = match callback_url {
        Some(url) => url.to_owned(),
        None => match port {
            Some(port) => format!("http://127.0.0.1:{port}/callback"),
            None => "http://127.0.0.1/callback".to_owned(),
        },
    };
    let mut address = url::Url::parse(&base)?;
    let path = format!(
        "{}/{}",
        address.path().trim_end_matches('/'),
        callback_id(server_url)?
    );
    address.set_path(&path);
    Ok(address.to_string())
}

/// 旧版本的令牌换成这里的记录（同 0.12 的 `legacyGrant`）。旧版不存令牌类型与回调地址：令牌类型总是 Bearer；回调地址只是「交互式
/// 客户端」的标记，SDK 见不到它就不拿刷新令牌续期，按现在的设置算一个（没有固定端口时不带端口），下次交互登录会重新注册、换上
/// 实际的。旧版记的是绝对过期时间；刷新只在请求被拒后做、不看过期时间，所以不写 `expires_in`。
pub fn legacy_grant(
    grant: &LegacyOAuthGrant,
    port: Option<u16>,
    callback_url: Option<&str>,
) -> anyhow::Result<Value> {
    let mut tokens = serde_json::Map::new();
    tokens.insert(
        "access_token".into(),
        Value::from(grant.access_token.clone()),
    );
    tokens.insert("token_type".into(), Value::from("Bearer"));
    if let Some(refresh) = &grant.refresh_token {
        tokens.insert("refresh_token".into(), Value::from(refresh.clone()));
    }
    if !grant.scopes.is_empty() {
        tokens.insert("scope".into(), Value::from(grant.scopes.join(" ")));
    }
    Ok(serde_json::json!({
        "url": grant.url,
        "redirectUrl": callback_address(&grant.url, port, callback_url)?,
        "clientInformation": { "client_id": grant.client_id },
        "tokens": tokens,
    }))
}

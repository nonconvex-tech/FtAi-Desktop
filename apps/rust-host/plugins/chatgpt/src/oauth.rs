//! ChatGPT 开源客户端的授权码流程。含凭据的类型不实现 Debug，错误不携带 URL、响应正文或回调参数。
//! 传入宿主的 no_redirect_client：任何 307/308 都不能把含 code 或 refresh_token 的表单转给别处。

mod callback;
mod oidc;
mod token;

use std::time::Duration;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Client;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::time::{Instant, timeout_at};
use url::Url;

use callback::Loopback;
pub(crate) use token::{refresh, revoke};

pub(crate) const ISSUER: &str = "https://auth.openai.com";
const AUTHORIZE: &str = "https://auth.openai.com/api/accounts/authorize";
const RESOURCE: &str = "https://api.openai.com/v1";
const DYNAMIC_CLIENT: &str = "dynamic_agent_client";
const SCOPE: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Error {
    Listener,
    Timeout,
    Denied,
    InvalidCallback,
    InvalidIdentity,
    InvalidClient,
    InvalidGrant,
    /// 只有刷新凭据明确不可用时才交给账号层清除；网络、协议和配置错误均不能推断为撤销。
    InvalidRefresh,
    Network,
    Protocol,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub id_token: String,
    pub expires_at: i64,
    pub scope: String,
}

impl Tokens {
    pub fn has_direct_scope(&self) -> bool {
        self.scope
            .split(' ')
            .any(|scope| scope == "chatgpt.tokens.use.direct")
    }
}

pub(crate) struct Grant {
    pub client_id: String,
    pub sub: String,
    pub email: Option<String>,
    pub tokens: Tokens,
}

fn random() -> Result<String, Error> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Error::Protocol)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn issued_client(id: &str) -> bool {
    !id.is_empty() && id != DYNAMIC_CLIENT && id.bytes().all(|b| b.is_ascii_graphic())
}

struct Attempt {
    state: String,
    nonce: String,
    verifier: String,
}

impl Attempt {
    fn new() -> Result<Self, Error> {
        Ok(Self {
            state: random()?,
            nonce: random()?,
            verifier: random()?,
        })
    }

    fn authorize(
        &self,
        host_id: &str,
        client_id: Option<&str>,
        redirect_uri: &str,
        previous: Option<&Previous>,
    ) -> Result<Url, Error> {
        let mut url = Url::parse(AUTHORIZE).map_err(|_| Error::Protocol)?;
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(self.verifier.as_bytes()));
        let mut query = url.query_pairs_mut();
        query.extend_pairs([
            ("client_id", client_id.unwrap_or(DYNAMIC_CLIENT)),
            ("ext_agent_host_id", host_id),
            ("response_type", "code"),
            ("redirect_uri", redirect_uri),
            ("scope", SCOPE),
            ("resource", RESOURCE),
            ("state", &self.state),
            ("nonce", &self.nonce),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge),
        ]);
        if client_id.is_none() {
            query.append_pair("agent_name_hint", "FtAi Desktop OSS");
        } else if let Some(previous) = previous {
            query.append_pair("id_token_hint", &previous.id_token);
            // 仅在用户主动重授先前缺少的订阅权限时再次请求同意，普通重登不强制弹窗。
            if previous.request_consent {
                query.append_pair("prompt", "consent");
            }
        }
        drop(query);
        Ok(url)
    }
}

struct Previous {
    id_token: String,
    request_consent: bool,
}

/// 监听器及所有连接只归本次 future 所有；丢弃 Login 或取消 finish 都会立即释放，无后台任务。
pub(crate) struct Login {
    client: Client,
    host_id: String,
    client_id: Option<String>,
    previous: Option<Previous>,
    listener: Loopback,
    deadline: Instant,
}

impl Login {
    pub async fn begin(
        client: &Client,
        host_id: &str,
        client_id: Option<&str>,
    ) -> Result<Self, Error> {
        if host_id.trim().is_empty() || client_id.is_some_and(|id| !issued_client(id)) {
            return Err(Error::InvalidClient);
        }
        Ok(Self {
            client: client.clone(),
            host_id: host_id.to_owned(),
            client_id: client_id.map(str::to_owned),
            previous: None,
            listener: Loopback::bind().await?,
            deadline: Instant::now() + LOGIN_TIMEOUT,
        })
    }

    /// 由账号层只传所选注册尚未退出的凭据。hint 只是浏览器选账号的提示，不能代替本次身份验证。
    pub fn with_previous(mut self, tokens: &Tokens) -> Self {
        if self.client_id.is_some() && !tokens.id_token.is_empty() {
            self.previous = Some(Previous {
                id_token: tokens.id_token.clone(),
                request_consent: !tokens.has_direct_scope(),
            });
        }
        self
    }

    /// 只供 Rust 系统浏览器启动器使用；命令行只看到一次性回环入口，不含授权参数或 ID token。
    pub fn url(&self) -> &str {
        self.listener.start_url.as_str()
    }

    pub async fn finish(mut self) -> Result<Grant, Error> {
        let (reply, result) = timeout_at(self.deadline, self.run())
            .await
            .map_err(|_| Error::Timeout)??;
        // 本机完成页单独限时，浏览器关页或最后一秒完成换码都不能抹掉有效授权。
        self.listener.complete(reply, result.is_ok()).await;
        result
    }

    async fn run(&mut self) -> Result<(callback::Browser, Result<Grant, Error>), Error> {
        let mut browser = self.listener.start().await?;
        let mut retried = false;
        loop {
            let attempt = Attempt::new()?;
            let url = attempt.authorize(
                &self.host_id,
                self.client_id.as_deref(),
                &self.listener.redirect_uri,
                self.previous.as_ref(),
            )?;
            browser.redirect(url.as_str()).await?;
            drop(url);
            let (reply, callback) = self
                .listener
                .callback(&attempt.state, self.client_id.as_deref())
                .await?;
            let result = match callback {
                Ok(code) => {
                    let result =
                        token::exchange(&self.client, &code, &attempt, &self.listener.redirect_uri)
                            .await;
                    // 授权码只能用一次。保留本次签发的注册，换一套 PKCE、state 和 nonce 重新授权，最多一次。
                    if matches!(result, Err(Error::InvalidGrant)) && !retried {
                        self.client_id = Some(code.client_id);
                        browser = reply;
                        retried = true;
                        continue;
                    }
                    result
                }
                Err(error) => Err(error),
            };
            return Ok((reply, result));
        }
    }
}

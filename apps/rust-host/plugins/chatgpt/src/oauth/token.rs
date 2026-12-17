//! 公开客户端的表单协议。换码、刷新都不自动重发表单；撤销是幂等操作，网络失败可退避重试。

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::{Client, RequestBuilder, StatusCode};
use serde::{Deserialize, de::DeserializeOwned};
use url::Url;

use super::callback::Code;
use super::oidc::{Binding, JWKS, KeySet};
use super::{Attempt, Error, Grant, ISSUER, RESOURCE, Tokens, issued_client};

const TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
const DISCOVERY: &str = "https://auth.openai.com/.well-known/openid-configuration";
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESPONSE: usize = 256 * 1024;

async fn send(request: RequestBuilder) -> Result<(StatusCode, Vec<u8>), Error> {
    let mut response = request
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .map_err(|_| Error::Network)?;
    let status = response.status();
    if status.is_server_error() {
        return Err(Error::Network);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Network)? {
        if body.len() + chunk.len() > MAX_RESPONSE {
            return Err(Error::Protocol);
        }
        body.extend_from_slice(&chunk);
    }
    Ok((status, body))
}

async fn get<T: DeserializeOwned>(client: &Client, url: &str) -> Result<T, Error> {
    let (status, body) = send(client.get(url)).await?;
    if status != StatusCode::OK {
        return Err(Error::Protocol);
    }
    serde_json::from_slice(&body).map_err(|_| Error::Protocol)
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
    token_type: String,
    expires_in: i64,
    scope: Option<String>,
}

impl TokenResponse {
    fn tokens(self, now: i64, previous: Option<&Tokens>) -> Result<Tokens, Error> {
        if !self.token_type.eq_ignore_ascii_case("Bearer")
            || self.expires_in <= 0
            || self.access_token.is_empty()
            || !self.access_token.bytes().all(|b| b.is_ascii_graphic())
            || self
                .refresh_token
                .as_deref()
                .is_some_and(|token| token.trim().is_empty())
        {
            return Err(Error::Protocol);
        }
        // 初次兑换缺 scope 不得从请求或回调补权限。刷新省略 scope 表示授权未变，明确返回空串则清空。
        let scope = self
            .scope
            .or_else(|| previous.map(|old| old.scope.clone()))
            .unwrap_or_default();
        let id_token = self
            .id_token
            .or_else(|| previous.map(|old| old.id_token.clone()))
            .filter(|id| !id.is_empty())
            .ok_or(Error::InvalidIdentity)?;
        Ok(Tokens {
            access_token: self.access_token,
            // SIWC 每次刷新都会轮换；即使本次没有给出替代值，也不能重放已经消耗的旧令牌。
            refresh_token: self.refresh_token,
            id_token,
            expires_at: now.checked_add(self.expires_in).ok_or(Error::Protocol)?,
            scope,
        })
    }
}

fn token_error(status: StatusCode, body: &[u8], refreshing: bool) -> Error {
    // 不能凭 HTTP 401/403、错误说明或基础设施故障清除密钥。仅接受已知的 OAuth 机器码。
    if !status.is_client_error() {
        return Error::Protocol;
    }
    let value: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    let error = &value["error"];
    match error.as_str().or_else(|| error["code"].as_str()) {
        Some("invalid_client") => Error::InvalidClient,
        Some("invalid_grant") if !refreshing => Error::InvalidGrant,
        Some(
            "invalid_grant"
            | "invalid_refresh_token"
            | "token_expired"
            | "refresh_token_expired"
            | "refresh_token_invalidated"
            | "refresh_token_reused",
        ) if refreshing => Error::InvalidRefresh,
        _ => Error::Protocol,
    }
}

async fn request_tokens(
    request: RequestBuilder,
    refreshing: bool,
) -> Result<(TokenResponse, i64), Error> {
    let (status, body) = send(request).await?;
    if status != StatusCode::OK {
        return Err(token_error(status, &body, refreshing));
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Protocol)?
        .as_secs() as i64;
    let response = serde_json::from_slice(&body).map_err(|_| Error::Protocol)?;
    Ok((response, now))
}

fn exchange_request(
    client: &Client,
    code: &Code,
    attempt: &Attempt,
    redirect_uri: &str,
) -> RequestBuilder {
    client.post(TOKEN).form(&[
        ("grant_type", "authorization_code"),
        ("client_id", code.client_id.as_str()),
        ("code", &code.value),
        ("code_verifier", &attempt.verifier),
        ("redirect_uri", redirect_uri),
        ("resource", RESOURCE),
    ])
}

pub(super) async fn exchange(
    client: &Client,
    code: &Code,
    attempt: &Attempt,
    redirect_uri: &str,
) -> Result<Grant, Error> {
    let keys: KeySet = get(client, JWKS).await?;
    let request = exchange_request(client, code, attempt, redirect_uri);
    let (response, now) = request_tokens(request, false).await?;
    let tokens = response.tokens(now, None)?;
    let identity = keys.verify(
        &tokens.id_token,
        &tokens.access_token,
        &code.client_id,
        Binding::Login {
            nonce: &attempt.nonce,
        },
        now,
    )?;
    Ok(Grant {
        client_id: code.client_id.clone(),
        sub: identity.sub,
        email: identity.email,
        tokens,
    })
}

fn refresh_request(client: &Client, client_id: &str, refresh_token: &str) -> RequestBuilder {
    client.post(TOKEN).form(&[
        ("grant_type", "refresh_token"),
        ("client_id", client_id),
        ("refresh_token", refresh_token),
        ("resource", RESOURCE),
    ])
}

/// 同一注册须由账号层串行刷新并原子保存返回值。先取公钥，避免令牌轮换后因 JWKS 网络故障丢失新令牌。
pub(crate) async fn refresh(
    client: &Client,
    client_id: &str,
    sub: &str,
    previous: &Tokens,
) -> Result<Tokens, Error> {
    if !issued_client(client_id) {
        return Err(Error::InvalidClient);
    }
    let refresh_token = previous
        .refresh_token
        .as_deref()
        .filter(|token| !token.is_empty())
        .ok_or(Error::InvalidRefresh)?;
    let keys: KeySet = get(client, JWKS).await?;
    let (response, now) =
        request_tokens(refresh_request(client, client_id, refresh_token), true).await?;
    if let Some(id_token) = &response.id_token {
        keys.verify(
            id_token,
            &response.access_token,
            client_id,
            Binding::Refresh {
                sub,
                previous_id_token: &previous.id_token,
            },
            now,
        )?;
    }
    response.tokens(now, Some(previous))
}

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    revocation_endpoint: String,
}

impl Discovery {
    fn endpoint(&self) -> Result<Url, Error> {
        let endpoint = Url::parse(&self.revocation_endpoint).map_err(|_| Error::Protocol)?;
        // 发现文档只决定路径，不能把刷新令牌送到别的域、端口或明文连接。
        if self.issuer != ISSUER
            || endpoint.scheme() != "https"
            || endpoint.origin().ascii_serialization() != ISSUER
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.fragment().is_some()
            || endpoint.query().is_some()
        {
            return Err(Error::Protocol);
        }
        Ok(endpoint)
    }
}

fn revoke_request(client: &Client, endpoint: Url, client_id: &str, token: &str) -> RequestBuilder {
    client.post(endpoint).form(&[
        ("client_id", client_id),
        ("token", token),
        ("token_type_hint", "refresh_token"),
    ])
}

async fn end_session(client: &Client, client_id: &str, token: &str) -> Result<(), Error> {
    let discovery: Discovery = get(client, DISCOVERY).await?;
    let request = revoke_request(client, discovery.endpoint()?, client_id, token);
    let (status, body) = send(request).await?;
    if status == StatusCode::OK && body.is_empty() {
        Ok(())
    } else {
        Err(Error::Protocol)
    }
}

pub(crate) async fn revoke(client: &Client, client_id: &str, tokens: &Tokens) -> Result<(), Error> {
    let Some(token) = tokens.refresh_token.as_deref() else {
        return Ok(());
    };
    if !issued_client(client_id) {
        return Err(Error::InvalidClient);
    }
    match end_session(client, client_id, token).await {
        Err(Error::Network) => {
            tokio::time::sleep(Duration::from_millis(500)).await;
            end_session(client, client_id, token).await
        }
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oauth::Previous;
    use serde_json::json;
    use std::collections::HashMap;

    fn form(request: RequestBuilder, endpoint: &str) -> HashMap<String, String> {
        let request = request.build().unwrap();
        assert_eq!(request.method(), reqwest::Method::POST);
        assert_eq!(request.url().as_str(), endpoint);
        assert_eq!(
            request.headers()["Content-Type"],
            "application/x-www-form-urlencoded"
        );
        url::form_urlencoded::parse(request.body().unwrap().as_bytes().unwrap())
            .into_owned()
            .collect()
    }

    #[test]
    fn initial_authorization_and_exchange_bind_the_same_callback_resource_and_pkce() {
        // RFC 7636 Appendix B 的 S256 已知答案，避免测试重复生产端的计算。
        let attempt = Attempt {
            state: "s".into(),
            nonce: "n".into(),
            verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".into(),
        };
        let callback = "http://127.0.0.1:51234/auth/callback";
        let url = attempt
            .authorize("urn:uuid:demo", None, callback, None)
            .unwrap();
        assert_eq!(
            url.origin().ascii_serialization(),
            "https://auth.openai.com"
        );
        assert_eq!(url.path(), "/api/accounts/authorize");
        let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(params["client_id"], "dynamic_agent_client");
        assert_eq!(params["agent_name_hint"], "FtAi Desktop OSS");
        assert_eq!(params["ext_agent_host_id"], "urn:uuid:demo");
        assert_eq!(
            params["scope"],
            "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
        );
        assert_eq!(params["resource"], "https://api.openai.com/v1");
        assert_eq!(params["response_type"], "code");
        assert_eq!(params["state"], "s");
        assert_eq!(params["nonce"], "n");
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(
            params["code_challenge"],
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert!(!params.contains_key("code_verifier"));
        let client = Client::builder().no_proxy().build().unwrap();
        let issued = Code {
            client_id: "issued".into(),
            value: "code+/=".into(),
        };
        let request = exchange_request(&client, &issued, &attempt, callback);
        let fields = form(request, "https://auth.openai.com/api/accounts/oauth/token");
        assert_eq!(fields["grant_type"], "authorization_code");
        assert_eq!(fields["client_id"], "issued");
        assert_eq!(fields["code"], "code+/=");
        assert_eq!(fields["code_verifier"], attempt.verifier);
        assert_eq!(fields["resource"], params["resource"]);
        assert_eq!(fields["redirect_uri"], params["redirect_uri"]);
        assert!(!fields.contains_key("client_secret"));
    }

    #[test]
    fn returning_authorization_reuses_registration_and_only_prompts_to_upgrade_consent() {
        let attempt = Attempt::new().unwrap();
        for consent in [true, false] {
            let previous = Previous {
                id_token: "test.hint".into(),
                request_consent: consent,
            };
            let url = attempt
                .authorize(
                    "urn:uuid:demo",
                    Some("issued"),
                    "http://127.0.0.1:1455/auth/callback",
                    Some(&previous),
                )
                .unwrap();
            let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
            assert_eq!(params["client_id"], "issued");
            assert_eq!(params["id_token_hint"], "test.hint");
            assert_eq!(
                params.get("prompt").map(String::as_str),
                consent.then_some("consent")
            );
            assert!(!params.contains_key("agent_name_hint"));
        }
    }

    #[test]
    fn refresh_omits_scope_and_revoke_sends_only_the_renewable_token_to_the_issuer() {
        let client = Client::builder().no_proxy().build().unwrap();
        let refresh = form(refresh_request(&client, "issued", "+opaque="), TOKEN);
        assert_eq!(refresh["grant_type"], "refresh_token");
        assert_eq!(refresh["client_id"], "issued");
        assert_eq!(refresh["refresh_token"], "+opaque=");
        assert_eq!(refresh["resource"], "https://api.openai.com/v1");
        assert!(!refresh.contains_key("scope"));
        let discovery = |endpoint: &str| Discovery {
            issuer: ISSUER.into(),
            revocation_endpoint: endpoint.into(),
        };
        let url = "https://auth.openai.com/api/accounts/oauth/revoke";
        let revoke = form(
            revoke_request(
                &client,
                discovery(url).endpoint().unwrap(),
                "issued",
                "+opaque=",
            ),
            url,
        );
        assert_eq!(revoke["client_id"], "issued");
        assert_eq!(revoke["token"], "+opaque=");
        assert_eq!(revoke["token_type_hint"], "refresh_token");
        for endpoint in [
            "http://auth.openai.com/revoke",
            "https://auth.openai.com.example.invalid/revoke",
            "https://auth.openai.com@other.invalid/revoke",
            "https://auth.openai.com:8443/revoke",
            "https://me@auth.openai.com/revoke",
        ] {
            assert_eq!(discovery(endpoint).endpoint(), Err(Error::Protocol));
        }
    }

    #[test]
    fn token_scope_and_expiry_are_derived_from_the_response_not_the_authorization_request() {
        let response = |data| serde_json::from_value::<TokenResponse>(data).unwrap();
        let mut data = json!({"access_token":"first", "refresh_token":"old", "token_type":"Bearer", "expires_in":3600, "id_token":"identity"});
        assert!(
            !response(data.clone())
                .tokens(100, None)
                .unwrap()
                .has_direct_scope()
        );
        data["scope"] = json!("openid chatgpt.tokens.use.direct email");
        let initial = response(data).tokens(100, None).unwrap();
        assert!(initial.has_direct_scope());
        assert_eq!(initial.expires_at, 3700);
        let mut rotated = json!({"access_token":"new", "refresh_token":"replacement", "token_type":"bearer", "expires_in":120});
        let tokens = response(rotated.clone())
            .tokens(3600, Some(&initial))
            .unwrap();
        assert_eq!(tokens.access_token, "new");
        assert_eq!(tokens.refresh_token.as_deref(), Some("replacement"));
        assert_eq!(tokens.id_token, "identity");
        assert_eq!(tokens.expires_at, 3720);
        assert!(tokens.has_direct_scope());
        for scope in ["", "openid chatgpt.tokens.use.directly"] {
            rotated["scope"] = json!(scope);
            assert!(
                !response(rotated.clone())
                    .tokens(3600, Some(&initial))
                    .unwrap()
                    .has_direct_scope()
            );
        }
        assert_eq!(
            response(rotated.clone()).tokens(3600, None).err(),
            Some(Error::InvalidIdentity)
        );
        rotated.as_object_mut().unwrap().remove("refresh_token");
        assert!(
            response(rotated.clone())
                .tokens(3600, Some(&initial))
                .unwrap()
                .refresh_token
                .is_none()
        );
        rotated["expires_in"] = json!(i64::MAX);
        assert_eq!(
            response(rotated).tokens(3600, Some(&initial)).err(),
            Some(Error::Protocol)
        );
    }

    #[test]
    fn only_confirmed_refresh_failures_invalidate_saved_credentials() {
        for code in [
            "invalid_grant",
            "invalid_refresh_token",
            "token_expired",
            "refresh_token_expired",
            "refresh_token_invalidated",
            "refresh_token_reused",
        ] {
            let body = serde_json::to_vec(&json!({"error":code})).unwrap();
            assert_eq!(
                token_error(StatusCode::BAD_REQUEST, &body, true),
                Error::InvalidRefresh
            );
            assert_ne!(
                token_error(StatusCode::BAD_GATEWAY, &body, true),
                Error::InvalidRefresh
            );
        }
        let invalid = br#"{"error":"invalid_grant"}"#;
        assert_eq!(
            token_error(StatusCode::BAD_REQUEST, invalid, false),
            Error::InvalidGrant
        );
        let client = br#"{"error":{"code":"invalid_client"}}"#;
        assert_eq!(
            token_error(StatusCode::UNAUTHORIZED, client, true),
            Error::InvalidClient
        );
        let unknown = br#"{"error_description":"invalid_grant"}"#;
        assert_eq!(
            token_error(StatusCode::FORBIDDEN, unknown, true),
            Error::Protocol
        );
    }
}

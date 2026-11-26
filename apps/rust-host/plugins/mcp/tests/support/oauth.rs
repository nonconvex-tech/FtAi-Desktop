//! 测试用的 OAuth 授权服务器与受它保护的 MCP 服务器（同一个进程内的 axum 服务，同源）：受保护资源元数据、授权服务器元数据、
//! 动态注册、授权端点（直接 302 回回调地址，代替用户在浏览器里同意）、令牌端点（校验 PKCE，刷新时轮换刷新令牌）与 MCP 端点
//! （令牌不对时 401）。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Redirect, Response};
use base64::Engine as _;
use futures::FutureExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::Harness;
use super::server::{Action, Fixture};

struct Pending {
    client_id: String,
    redirect_uri: String,
    challenge: String,
}

pub struct OAuthState {
    base: String,
    fixture: Mutex<Fixture>,
    access: Mutex<HashSet<String>>,
    refresh: Mutex<HashSet<String>>,
    codes: Mutex<HashMap<String, Pending>>,
    next: AtomicU64,
    /// 动态注册收到的请求。
    pub registrations: Mutex<Vec<Value>>,
    /// 令牌端点收到的表单。
    pub token_requests: Mutex<Vec<HashMap<String, String>>>,
    /// 令牌端点回应之前等这么久。
    pub token_delay: Mutex<Duration>,
    /// MCP 端点收到的访问令牌。
    seen: Mutex<Vec<String>>,
}

impl OAuthState {
    fn next(&self, prefix: &str) -> String {
        format!("{prefix}-{}", self.next.fetch_add(1, Ordering::SeqCst))
    }

    fn issue(&self) -> Value {
        let (access, refresh) = (self.next("access"), self.next("refresh"));
        self.access.lock().unwrap().insert(access.clone());
        self.refresh.lock().unwrap().insert(refresh.clone());
        json!({
            "access_token": access,
            "token_type": "Bearer",
            "expires_in": 3600,
            "refresh_token": refresh,
        })
    }
}

pub struct OAuthFixture {
    /// MCP 端点。
    pub url: String,
    pub base: String,
    pub state: Arc<OAuthState>,
}

impl OAuthFixture {
    /// 发一组有效的令牌（当作之前登录过）。
    pub fn issue(&self) -> Value {
        self.state.issue()
    }

    /// 访问令牌全部作废（过期），刷新令牌照旧能用。
    pub fn expire_access_tokens(&self) {
        self.state.access.lock().unwrap().clear();
    }

    /// 刷新令牌全部作废（被吊销）。
    pub fn revoke_refresh_tokens(&self) {
        self.state.refresh.lock().unwrap().clear();
    }

    /// 令牌端点收到的刷新请求数。
    pub fn refreshes(&self) -> usize {
        self.state
            .token_requests
            .lock()
            .unwrap()
            .iter()
            .filter(|form| form.get("grant_type").map(String::as_str) == Some("refresh_token"))
            .count()
    }

    /// MCP 端点收到过这个访问令牌。
    pub fn saw(&self, token: &str) -> bool {
        self.state
            .seen
            .lock()
            .unwrap()
            .iter()
            .any(|seen| seen == token)
    }

    pub fn registrations(&self) -> Vec<Value> {
        self.state.registrations.lock().unwrap().clone()
    }

    pub fn token_requests(&self) -> Vec<HashMap<String, String>> {
        self.state.token_requests.lock().unwrap().clone()
    }
}

fn s256(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

async fn resource_metadata(State(state): State<Arc<OAuthState>>) -> Response {
    axum::Json(json!({
        "resource": format!("{}/mcp", state.base),
        "authorization_servers": [state.base],
    }))
    .into_response()
}

async fn server_metadata(State(state): State<Arc<OAuthState>>) -> Response {
    let base = &state.base;
    axum::Json(json!({
        "issuer": base,
        "authorization_endpoint": format!("{base}/authorize"),
        "token_endpoint": format!("{base}/token"),
        "registration_endpoint": format!("{base}/register"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
    }))
    .into_response()
}

async fn register(State(state): State<Arc<OAuthState>>, body: Bytes) -> Response {
    let request: Value = serde_json::from_slice(&body).unwrap_or_default();
    state.registrations.lock().unwrap().push(request.clone());
    let client_id = state.next("client");
    (
        StatusCode::CREATED,
        axum::Json(json!({
            "client_id": client_id,
            "redirect_uris": request["redirect_uris"],
            "token_endpoint_auth_method": "none",
        })),
    )
        .into_response()
}

async fn authorize(
    State(state): State<Arc<OAuthState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let code = state.next("code");
    let redirect_uri = params["redirect_uri"].clone();
    state.codes.lock().unwrap().insert(
        code.clone(),
        Pending {
            client_id: params["client_id"].clone(),
            redirect_uri: redirect_uri.clone(),
            challenge: params["code_challenge"].clone(),
        },
    );
    let mut target = url::Url::parse(&redirect_uri).unwrap();
    target
        .query_pairs_mut()
        .append_pair("code", &code)
        .append_pair("state", &params["state"]);
    Redirect::to(target.as_str()).into_response()
}

fn invalid_grant() -> Response {
    (
        StatusCode::BAD_REQUEST,
        axum::Json(json!({ "error": "invalid_grant" })),
    )
        .into_response()
}

async fn token(State(state): State<Arc<OAuthState>>, body: Bytes) -> Response {
    let form: HashMap<String, String> = url::form_urlencoded::parse(&body).into_owned().collect();
    state.token_requests.lock().unwrap().push(form.clone());
    let delay = *state.token_delay.lock().unwrap();
    tokio::time::sleep(delay).await;
    match form.get("grant_type").map(String::as_str) {
        Some("authorization_code") => {
            let pending = state
                .codes
                .lock()
                .unwrap()
                .remove(form.get("code").map(String::as_str).unwrap_or_default());
            let valid = pending.is_some_and(|pending| {
                Some(&pending.client_id) == form.get("client_id")
                    && Some(&pending.redirect_uri) == form.get("redirect_uri")
                    && form
                        .get("code_verifier")
                        .is_some_and(|verifier| s256(verifier) == pending.challenge)
            });
            if !valid {
                return invalid_grant();
            }
            axum::Json(state.issue()).into_response()
        }
        Some("refresh_token") => {
            let refresh = form.get("refresh_token").cloned().unwrap_or_default();
            if !state.refresh.lock().unwrap().remove(&refresh) {
                return invalid_grant();
            }
            axum::Json(state.issue()).into_response()
        }
        _ => invalid_grant(),
    }
}

/// 令牌不对时的 401；对时为 None。
fn unauthorized(state: &OAuthState, headers: &HeaderMap) -> Option<Response> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    if let Some(token) = token {
        state.seen.lock().unwrap().push(token.to_owned());
    }
    if token.is_some_and(|token| state.access.lock().unwrap().contains(token)) {
        return None;
    }
    let challenge = format!(
        "Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource/mcp\"",
        state.base
    );
    Some(
        (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, challenge)],
        )
            .into_response(),
    )
}

/// GET 与 DELETE：先验令牌，再说不支持（只回 JSON，不开 SSE）。
async fn not_allowed(State(state): State<Arc<OAuthState>>, headers: HeaderMap) -> Response {
    unauthorized(&state, &headers).unwrap_or_else(|| StatusCode::METHOD_NOT_ALLOWED.into_response())
}

async fn mcp(State(state): State<Arc<OAuthState>>, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(response) = unauthorized(&state, &headers) {
        return response;
    }
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let messages = match state.fixture.lock().unwrap().handle(&message) {
        Action::Send(messages) | Action::Delay(_, messages) => messages,
        Action::Exit(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    match messages
        .into_iter()
        .find(|message| message.get("id").is_some())
    {
        Some(reply) => (
            [(header::CONTENT_TYPE, "application/json")],
            reply.to_string(),
        )
            .into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

/// 起一个受 OAuth 保护的 MCP 服务器与它的授权服务器。
pub async fn oauth_fixture(spec: Value) -> OAuthFixture {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let state = Arc::new(OAuthState {
        base: base.clone(),
        fixture: Mutex::new(Fixture::new(spec)),
        access: Mutex::default(),
        refresh: Mutex::default(),
        codes: Mutex::default(),
        next: AtomicU64::new(1),
        registrations: Mutex::default(),
        token_requests: Mutex::default(),
        token_delay: Mutex::new(Duration::ZERO),
        seen: Mutex::default(),
    });
    let app = axum::Router::new()
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            axum::routing::get(resource_metadata),
        )
        .route(
            "/.well-known/oauth-protected-resource",
            axum::routing::get(resource_metadata),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            axum::routing::get(server_metadata),
        )
        .route("/register", axum::routing::post(register))
        .route("/authorize", axum::routing::get(authorize))
        .route("/token", axum::routing::post(token))
        .route(
            "/mcp",
            axum::routing::post(mcp)
                .get(not_allowed)
                .delete(not_allowed),
        )
        .with_state(state.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    OAuthFixture {
        url: format!("{base}/mcp"),
        base,
        state,
    }
}

fn record_key(server: &str, url: &str) -> ftai_plugin_credentials_keyring::CredentialKey {
    let digest: String = Sha256::digest(format!("{server}\0{url}").as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    ftai_plugin_credentials_keyring::CredentialKey::new(
        "ftai-mcp",
        &format!("server-{}", &digest[..32]),
    )
    .unwrap()
}

/// 照 0.12 的格式存一条 OAuth 记录（0.12 的设置页登录后写下的同一条凭据记录）。
pub async fn store_grant(harness: &Harness, server: &str, url: &str, payload: Value) {
    harness
        .credentials
        .modify_record(
            &record_key(server, url),
            Box::new(move |_| {
                async move {
                    Ok(Some(
                        ftai_plugin_credentials_keyring::CredentialRecord::Grant { payload },
                    ))
                }
                .boxed()
            }),
        )
        .await
        .unwrap();
}

/// 读这条 OAuth 记录的 payload。
pub async fn read_grant(harness: &Harness, server: &str, url: &str) -> Option<Value> {
    match harness
        .credentials
        .read_record(&record_key(server, url))
        .await
        .unwrap()
    {
        Some(ftai_plugin_credentials_keyring::CredentialRecord::Grant { payload }) => Some(payload),
        _ => None,
    }
}

/// 代替浏览器：打开授权地址，跟着跳到回调地址，交回回调页的状态与正文。
pub async fn open_in_browser(authorization_url: &str) -> (u16, String) {
    let response = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .get(authorization_url)
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    (status, response.text().await.unwrap())
}

/// 直接请求一个地址（回调服务的边界用例）。
pub async fn get(url: &str) -> (u16, String) {
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
        .get(url)
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    (status, response.text().await.unwrap())
}

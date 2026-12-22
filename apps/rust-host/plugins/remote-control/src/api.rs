//! ft-ai-server 上远程控制的 HTTP 接口（`/api/v1/desktop/remote/*`），照 0.12 的 api.ts：白名单、登记、小程序码。
//! 请求经出网插件按设置页的代理发出；带登录令牌，不跟随跳转。
//!
//! 服务端没部署这些路由时，反代把请求落回前端页面（200 + HTML）；这里认出来当作失败，不把一整页 HTML 当 JSON 解析。

use std::collections::BTreeMap;
use std::time::Duration;

use ftai_plugin_ftai_account::types::FtaiConnection;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// `encodeURIComponent` 不编码的字符之外的都编码。
const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// 判断一个 IPv4 地址是否是常见虚拟代理/链路本地地址（如 Clash/Surge TUN 使用的 198.18.0.0/15、APIPA 169.254.0.0/16）。
fn is_virtual_or_unusable(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_link_local()
        // RFC 2544 基准测试网段，常被代理工具 TUN 虚拟网卡占用（例如 198.18.0.1）
        || (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19))
}

/// 探测本机物理局域网 IPv4 地址（仅查询内核路由表，不发送任何数据包）。
/// 优先检查默认公网出口；若命中代理 TUN 虚拟网段，则回落探测 RFC1918 私网路由以获取真实局域网 IP。
pub fn detect_local_ip() -> Option<String> {
    let probe = |target: &str| -> Option<std::net::Ipv4Addr> {
        let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
        socket.connect(target).ok()?;
        match socket.local_addr().ok()?.ip() {
            std::net::IpAddr::V4(ip) if !is_virtual_or_unusable(ip) => Some(ip),
            _ => None,
        }
    };
    for target in [
        "8.8.8.8:80",
        "223.5.5.5:53",
        "192.168.1.1:80",
        "10.0.0.1:80",
        "172.16.0.1:80",
    ] {
        if let Some(ip) = probe(target) {
            return Some(ip.to_string());
        }
    }
    None
}

/// 这台桌面端在服务端登记的信息（旧版 Rust 的 enroll 请求体）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopIdentity {
    pub installation_id: String,
    pub name: String,
    pub os: String,
    pub arch: String,
    pub app_version: String,
}

/// 请求失败：HTTP 状态（没有拿到响应时为 None）与技术说明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiError {
    pub status: Option<u16>,
    pub message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

fn failed(status: Option<u16>, message: String) -> ApiError {
    ApiError { status, message }
}

async fn request_json(
    client: &reqwest::Client,
    connection: &FtaiConnection,
    method: reqwest::Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> Result<Value, ApiError> {
    let mut request = client
        .request(method.clone(), format!("{}{path}", connection.base_url))
        .timeout(REQUEST_TIMEOUT)
        .header("accept", "application/json");
    for (name, value) in &connection.headers {
        request = request.header(name, value);
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(body.to_string());
    }
    let response = request
        .send()
        .await
        .map_err(|error| failed(None, format!("{method} {path} failed: {error}")))?;
    let status = response.status();
    let html = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("text/html"));
    let text = response.text().await.map_err(|error| {
        failed(
            Some(status.as_u16()),
            format!("{method} {path} failed: {error}"),
        )
    })?;
    if html {
        return Err(failed(
            Some(status.as_u16()),
            format!(
                "{method} {path} returned an HTML page: the server has no remote control routes"
            ),
        ));
    }
    if !status.is_success() {
        let excerpt: String = text.chars().take(200).collect();
        return Err(failed(
            Some(status.as_u16()),
            format!("{method} {path}: HTTP {} {excerpt}", status.as_u16()),
        ));
    }
    if text.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text).map_err(|_| {
        failed(
            Some(status.as_u16()),
            format!("{method} {path} did not return JSON"),
        )
    })
}

/// 登记这台桌面端，返回服务端给的 id。同一账号同一安装标识重复登记会更新名字与版本、id 不变，
/// 所以手机里记着的桌面端不受影响。
pub async fn enroll(
    client: &reqwest::Client,
    connection: &FtaiConnection,
    identity: &DesktopIdentity,
) -> Result<String, ApiError> {
    let body = request_json(
        client,
        connection,
        reqwest::Method::POST,
        "/api/v1/desktop/remote/servers/enroll",
        &[
            ("x-ftai-installation-id", &identity.installation_id),
            ("x-ftai-account-id", &connection.user_id),
        ],
        Some(json!({
            "name": identity.name,
            "os": identity.os,
            "arch": identity.arch,
            "app_server_version": identity.app_version,
            "installation_id": identity.installation_id,
        })),
    )
    .await?;
    match body["server_id"].as_str() {
        Some(server_id) if !server_id.is_empty() => Ok(server_id.to_owned()),
        _ => Err(failed(None, "enroll response has no server_id".into())),
    }
}

/// 当前账号登记的全部被控端：`server_id`、`name`、`os`、`arch`、`installation_id`、`online`、`last_online_at` 等。
pub async fn servers(
    client: &reqwest::Client,
    connection: &FtaiConnection,
) -> Result<Vec<Value>, ApiError> {
    let body = request_json(
        client,
        connection,
        reqwest::Method::GET,
        "/api/v1/desktop/remote/servers",
        &[],
        None,
    )
    .await?;
    match body {
        Value::Array(servers) => Ok(servers),
        _ => Err(failed(None, "servers response is not a list".into())),
    }
}

/// 注销当前账号下的一条被控端登记记录（404 视为已注销，保持幂等）。
pub async fn delete_server(
    client: &reqwest::Client,
    connection: &FtaiConnection,
    server_id: &str,
) -> Result<(), ApiError> {
    let path = format!(
        "/api/v1/desktop/remote/servers/{}",
        utf8_percent_encode(server_id, URI_COMPONENT)
    );
    match request_json(
        client,
        connection,
        reqwest::Method::DELETE,
        &path,
        &[],
        None,
    )
    .await
    {
        Ok(_) => Ok(()),
        Err(error) if error.status == Some(404) => Ok(()),
        Err(error) => Err(error),
    }
}

/// 这条登记现在有没有长连接；账号名下已没有这条登记（被注销）时为 None。
pub async fn server_online(
    client: &reqwest::Client,
    connection: &FtaiConnection,
    server_id: &str,
) -> Result<Option<bool>, ApiError> {
    Ok(servers(client, connection)
        .await?
        .iter()
        .find(|server| server["server_id"] == server_id)
        .map(|server| server["online"] == true))
}

/// 小程序码图片（data URL）：微信扫码直达小程序的远程控制页并选中这台桌面端，永久有效。
/// 正式站点对应小程序正式版，其他站点对应体验版（只有体验成员能打开）。不用 URL Link：它只能指向正式版已发布的页面，
/// 体验版测试新页面时生成失败。
pub async fn entry_code(
    client: &reqwest::Client,
    connection: &FtaiConnection,
    server_id: &str,
) -> Result<String, ApiError> {
    let env_version = match connection.base_url.as_str() {
        "https://ftai.chat" => "release",
        _ => "trial",
    };
    let path = format!(
        "/api/v1/desktop/remote/servers/{}/entry-code?env_version={env_version}",
        utf8_percent_encode(server_id, URI_COMPONENT)
    );
    let body = request_json(client, connection, reqwest::Method::POST, &path, &[], None).await?;
    match body["image"].as_str() {
        Some(image) if image.starts_with("data:image/") => Ok(image.to_owned()),
        _ => Err(failed(None, "entry-code response has no image".into())),
    }
}

/// 服务端签发的远程附件直传 OSS 预签名上传凭证。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PresignedAttachmentUpload {
    pub transfer_id: String,
    pub upload_url: String,
    pub headers: BTreeMap<String, String>,
    pub max_bytes: Option<u64>,
}

/// 为指定被控端申请一条私有 OSS 预签名 PUT URL。
pub async fn presign_attachment_upload(
    client: &reqwest::Client,
    connection: &FtaiConnection,
    server_id: &str,
    bytes: u64,
) -> Result<PresignedAttachmentUpload, ApiError> {
    let path = format!(
        "/api/v1/desktop/remote/servers/{}/attachments/presign",
        utf8_percent_encode(server_id, URI_COMPONENT)
    );
    let body = request_json(
        client,
        connection,
        reqwest::Method::POST,
        &path,
        &[],
        Some(json!({ "bytes": bytes })),
    )
    .await?;
    let transfer_id = body["transfer_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| failed(None, "presign response has no transfer_id".into()))?
        .to_owned();
    let upload_url = body["upload_url"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| failed(None, "presign response has no upload_url".into()))?
        .to_owned();
    let mut headers = BTreeMap::new();
    if let Some(map) = body["headers"].as_object() {
        for (k, v) in map {
            if let Some(value) = v.as_str() {
                headers.insert(k.clone(), value.to_owned());
            }
        }
    }
    let max_bytes = body["max_bytes"].as_u64();
    Ok(PresignedAttachmentUpload {
        transfer_id,
        upload_url,
        headers,
        max_bytes,
    })
}

/// 被控端按 `transfer_id` 向服务端换取短期 OSS 预签名 GET URL。
pub async fn attachment_download_url(
    client: &reqwest::Client,
    connection: &FtaiConnection,
    server_id: &str,
    transfer_id: &str,
) -> Result<String, ApiError> {
    let path = format!(
        "/api/v1/desktop/remote/servers/{}/attachments/{}/download-url",
        utf8_percent_encode(server_id, URI_COMPONENT),
        utf8_percent_encode(transfer_id, URI_COMPONENT)
    );
    let body = request_json(client, connection, reqwest::Method::POST, &path, &[], None).await?;
    match body["download_url"].as_str() {
        Some(url) if !url.is_empty() => Ok(url.to_owned()),
        _ => Err(failed(
            None,
            "download-url response has no download_url".into(),
        )),
    }
}

/// 删除已完成拉取或已取消的远程附件临时 OSS 对象（404 视为已清理）。
pub async fn delete_attachment(
    client: &reqwest::Client,
    connection: &FtaiConnection,
    server_id: &str,
    transfer_id: &str,
) -> Result<(), ApiError> {
    let path = format!(
        "/api/v1/desktop/remote/servers/{}/attachments/{}",
        utf8_percent_encode(server_id, URI_COMPONENT),
        utf8_percent_encode(transfer_id, URI_COMPONENT)
    );
    match request_json(
        client,
        connection,
        reqwest::Method::DELETE,
        &path,
        &[],
        None,
    )
    .await
    {
        Ok(_) => Ok(()),
        Err(error) if error.status == Some(404) => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::extract::{Path, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::delete;

    use super::*;

    #[derive(Default)]
    struct MockState {
        deleted: Mutex<Vec<String>>,
        auth_header: Mutex<Option<String>>,
    }

    #[tokio::test]
    async fn delete_server_handles_success_idempotent_404_and_errors() {
        let state = Arc::new(MockState::default());
        let app = Router::new()
            .route(
                "/api/v1/desktop/remote/servers/{server_id}",
                delete(
                    |State(state): State<Arc<MockState>>,
                     Path(server_id): Path<String>,
                     headers: HeaderMap| async move {
                        *state.auth_header.lock().unwrap() = headers
                            .get("x-token-user-auth")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        match server_id.as_str() {
                            "drs-missing" => StatusCode::NOT_FOUND,
                            "drs-fail" => StatusCode::INTERNAL_SERVER_ERROR,
                            _ => {
                                state.deleted.lock().unwrap().push(server_id);
                                StatusCode::OK
                            }
                        }
                    },
                ),
            )
            .with_state(state.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let client = reqwest::Client::new();
        let connection = FtaiConnection {
            base_url: format!("http://{addr}"),
            user_id: "u1".into(),
            headers: vec![("x-token-user-auth".into(), "tok-123".into())],
        };

        delete_server(&client, &connection, "drs-offline-1")
            .await
            .unwrap();
        assert_eq!(*state.deleted.lock().unwrap(), vec!["drs-offline-1"]);
        assert_eq!(
            state.auth_header.lock().unwrap().as_deref(),
            Some("tok-123")
        );

        // 404 视为已注销，幂等返回 Ok
        delete_server(&client, &connection, "drs-missing")
            .await
            .unwrap();

        // 服务端 500 正常向上抛错
        let err = delete_server(&client, &connection, "drs-fail")
            .await
            .unwrap_err();
        assert_eq!(err.status, Some(500));
    }
}

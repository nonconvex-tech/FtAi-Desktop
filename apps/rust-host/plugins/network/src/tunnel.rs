//! 经代理打一条到目标的 CONNECT 隧道，给 HTTP 客户端之外、要自己握手的连接用（如远程控制与行情的 WebSocket），
//! 照 0.12 的 `tunnel.ts`。隧道建好后调用方在上面做自己的 TLS 握手，代理只看得到加密后的字节。
//! 凭据只进 CONNECT 请求的 `Proxy-Authorization` 头：手动设置的用户名密码，或环境变量地址里带的那一份。

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use base64::Engine;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::pki_types::ServerName;
use url::Url;

use crate::config::decode_uri_component;
use crate::resolve::ProxyEntry;

/// 代理迟迟不应答 CONNECT 时放弃。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 代理的应答头不会这么长；超过说明对面不是代理。
const MAX_RESPONSE_HEAD: usize = 16 * 1024;

/// 打通的隧道：到代理的 TCP 连接，https 代理时是到代理的 TLS 连接。
pub trait TunnelStream: AsyncRead + AsyncWrite + Unpin + Send {}

impl<T: AsyncRead + AsyncWrite + Unpin + Send> TunnelStream for T {}

fn authorization(entry: &ProxyEntry, proxy: &Url) -> Option<String> {
    let (username, password) = match &entry.auth {
        Some(auth) => (auth.username.clone(), auth.password.clone()),
        None if !proxy.username().is_empty() => (
            decode_uri_component(proxy.username())?,
            decode_uri_component(proxy.password().unwrap_or_default())?,
        ),
        None => return None,
    };
    let token = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
    Some(format!("Basic {token}"))
}

fn tls_connector() -> TlsConnector {
    static CONFIG: OnceLock<Arc<tokio_rustls::rustls::ClientConfig>> = OnceLock::new();
    let config = CONFIG.get_or_init(|| {
        let roots = tokio_rustls::rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let config = tokio_rustls::rustls::ClientConfig::builder_with_provider(Arc::new(
            tokio_rustls::rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("ring supports the default protocol versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
        Arc::new(config)
    });
    TlsConnector::from(config.clone())
}

/// 打通到 `target`（`host:port`，IPv6 带方括号）的隧道。代理不可达、超时或回了 200 以外的状态时报错。
pub async fn open_tunnel(
    entry: &ProxyEntry,
    target: &str,
) -> anyhow::Result<Box<dyn TunnelStream>> {
    tokio::time::timeout(CONNECT_TIMEOUT, handshake(entry, target))
        .await
        .map_err(|_| anyhow::anyhow!("proxy did not answer the tunnel request in time"))?
}

async fn handshake(entry: &ProxyEntry, target: &str) -> anyhow::Result<Box<dyn TunnelStream>> {
    let proxy = Url::parse(&entry.url)?;
    let host = proxy
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("proxy address has no host"))?;
    let bare_host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_owned();
    let https = proxy.scheme() == "https";
    let port = proxy.port().unwrap_or(if https { 443 } else { 80 });
    let tcp = TcpStream::connect((bare_host.as_str(), port)).await?;
    let mut stream: Box<dyn TunnelStream> = if https {
        let name = ServerName::try_from(bare_host.clone())?;
        Box::new(tls_connector().connect(name, tcp).await?)
    } else {
        Box::new(tcp)
    };
    let mut request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    if let Some(authorization) = authorization(entry, &proxy) {
        request.push_str(&format!("Proxy-Authorization: {authorization}\r\n"));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).await?;
    // 逐字节读到应答头结束：不能多读，头之后的字节已经属于调用方的连接
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() >= MAX_RESPONSE_HEAD {
            anyhow::bail!("proxy response headers too long");
        }
        let mut byte = [0u8; 1];
        if stream.read(&mut byte).await? == 0 {
            anyhow::bail!("proxy closed the connection during the tunnel request");
        }
        head.push(byte[0]);
    }
    let status_line = String::from_utf8_lossy(&head);
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok());
    match status {
        Some(200) => Ok(stream),
        Some(code) => anyhow::bail!("proxy refused the tunnel: HTTP {code}"),
        None => anyhow::bail!("proxy sent an invalid tunnel response"),
    }
}

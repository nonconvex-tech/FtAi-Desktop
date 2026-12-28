//! 宿主出网时怎样认服务端的证书：一律用操作系统的信任库。
//!
//! 公司网络常用自己的根证书检查 https，管理员已经把它装进系统；只认内置的根证书时，浏览器能上的网站宿主连不上。用系统信任库
//! 之后两边一致，用户在系统里吊销或不信任的证书这里也不认。
//!
//! 全部客户端都从这里取：HTTP 用 [`http_client`]，自己握手的连接（WebSocket、到 https 代理的连接）用 [`client_config`]。
//! 各 crate 的 `reqwest` 都不开自带根证书的特性，直接 `reqwest::Client::new()` 建的客户端谁也不信，连不上 https，
//! 漏用会当场发现。
//!
//! Linux 的极简系统（容器、最小安装）可能一份 CA 证书都没有。只有这时退回编进来的 Mozilla 根证书，并记一条警告；系统有证书、
//! 但对方的证书没通过时照实报错，不会换一套规则再试。装上证书包或用 `SSL_CERT_FILE`、`SSL_CERT_DIR` 指定之后要重启宿主。

use std::sync::{Arc, OnceLock};

use rustls::crypto::{CryptoProvider, ring};
use rustls::{ClientConfig, RootCertStore};
use rustls_platform_verifier::Verifier;

/// 建 HTTP 客户端的起点，代替 `reqwest::Client::builder()`。
pub fn http_client() -> reqwest::ClientBuilder {
    let mut config = ClientConfig::clone(&client_config());
    // 交给 reqwest 现成的配置时它不再填协议协商，不填就只会用 HTTP/1.1
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    reqwest::Client::builder().use_preconfigured_tls(config)
}

/// 自己握手的连接用的配置，整个进程共用一份。
pub fn client_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let provider = Arc::new(ring::default_provider());
            let verifier = Verifier::new(provider.clone());
            Arc::new(build(provider, verifier))
        })
        .clone()
}

fn build(provider: Arc<CryptoProvider>, verifier: Result<Verifier, rustls::Error>) -> ClientConfig {
    let builder = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("ring supports the default protocol versions");
    match verifier {
        Ok(verifier) => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth(),
        Err(error) => builder
            .with_root_certificates(fallback_roots(&error))
            .with_no_client_auth(),
    }
}

/// 系统一份 CA 证书都读不到时信任谁。
#[cfg(target_os = "linux")]
fn fallback_roots(error: &rustls::Error) -> RootCertStore {
    tracing::warn!(
        "no CA certificates on this system, using the built-in Mozilla roots; install the ca-certificates package or set SSL_CERT_FILE, then restart: {error}"
    );
    RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    }
}

/// macOS 与 Windows 的信任库是系统的一部分，不会没有；真出错时谁也不信，不换规则。
#[cfg(not(target_os = "linux"))]
fn fallback_roots(error: &rustls::Error) -> RootCertStore {
    tracing::error!("the system trust store is unavailable: {error}");
    RootCertStore::empty()
}

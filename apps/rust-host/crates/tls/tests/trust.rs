//! 证书认不认，只由系统信任库说了算。

use std::sync::Arc;

use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

/// 以自签证书应答 https 的本机服务，返回端口。
async fn self_signed_server() -> u16 {
    let certificate = CertificateDer::from(
        include_bytes!("fixtures/self-signed.der")
            .as_slice()
            .to_vec(),
    );
    let key = PrivatePkcs8KeyDer::from(
        include_bytes!("fixtures/self-signed.key.der")
            .as_slice()
            .to_vec(),
    );
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![certificate], key.into())
    .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            if let Ok(mut stream) = acceptor.accept(tcp).await {
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                    .await;
                let _ = stream.shutdown().await;
            }
        }
    });
    port
}

/// 系统不信任的证书两种客户端都拒绝。没经过本 crate 的客户端手里没有任何根证书，同样连不上。
#[tokio::test]
async fn a_self_signed_certificate_is_refused() {
    let port = self_signed_server().await;
    let url = format!("https://localhost:{port}/");
    let ours = ftai_tls::http_client().no_proxy().build().unwrap();
    let plain = reqwest::Client::builder().no_proxy().build().unwrap();
    for client in [ours, plain] {
        let error = client.get(&url).send().await.unwrap_err();
        assert!(error.is_connect(), "{error:?}");
    }

    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let connector = tokio_rustls::TlsConnector::from(ftai_tls::client_config());
    let name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
    let refused = connector.connect(name, tcp).await.unwrap_err();
    assert!(
        matches!(
            refused.get_ref().and_then(|inner| inner.downcast_ref()),
            Some(rustls::Error::InvalidCertificate(_))
        ),
        "{refused:?}"
    );
}

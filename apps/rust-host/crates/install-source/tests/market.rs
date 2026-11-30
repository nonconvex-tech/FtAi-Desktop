//! 市场下载与 npm 压缩包校验：地址只收不含凭据的 https（或显式放行的 http）；npm 下载按标准布局取回并校验 sha512。

use std::time::Duration;

use axum::Router;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use base64::Engine;
use ftai_install_source::market::{
    MarketDownloadError, NpmTarballError, fetch_npm_tarball, is_npm_package_name, is_plain_version,
    market_download, market_url, sha512_of_integrity, tarball_url,
};
use sha2::{Digest, Sha512};

fn integrity(bytes: &[u8]) -> String {
    format!(
        "sha512-{}",
        base64::engine::general_purpose::STANDARD.encode(Sha512::digest(bytes))
    )
}

#[test]
fn market_urls_are_credential_free_https_or_allowed_http() {
    assert_eq!(
        market_url(" https://cdn.example.com/pkg.tgz ", false).map(String::from),
        Some("https://cdn.example.com/pkg.tgz".into())
    );
    assert_eq!(market_url("http://intranet/pkg.tgz", false), None);
    assert_eq!(
        market_url("http://intranet/pkg.tgz", true).map(String::from),
        Some("http://intranet/pkg.tgz".into())
    );
    for bad in [
        "https://user:pass@cdn.example.com/pkg.tgz",
        "ftp://cdn.example.com/pkg.tgz",
        "not a url",
    ] {
        assert_eq!(market_url(bad, true), None, "{bad}");
    }
}

#[test]
fn npm_package_names_versions_integrity_and_tarball_urls_are_validated() {
    assert!(is_npm_package_name("@ftai-packs/notion"));
    assert!(is_npm_package_name("demo-pack"));
    assert!(!is_npm_package_name(""));
    assert!(!is_npm_package_name(".hidden"));
    assert!(!is_npm_package_name("@Scope/Upper"));
    assert!(!is_npm_package_name("@scope/a/b"));

    assert!(is_plain_version("1.2.3"));
    assert!(is_plain_version("1.2.3-beta.1+build.4"));
    assert!(!is_plain_version(""));
    assert!(!is_plain_version("../1.0.0"));

    assert!(sha512_of_integrity(&integrity(b"hello")).is_some());
    assert!(sha512_of_integrity("sha256-abc").is_none());
    assert!(sha512_of_integrity("sha512-not-64-bytes").is_none());

    assert_eq!(
        tarball_url(
            "https://registry.npmmirror.com",
            "@ftai-packs/notion",
            "1.1.0"
        )
        .map(String::from),
        Some("https://registry.npmmirror.com/@ftai-packs/notion/-/notion-1.1.0.tgz".into())
    );
    assert_eq!(
        tarball_url(
            "https://u:p@registry.example",
            "@ftai-packs/notion",
            "1.1.0"
        ),
        None
    );
}

async fn serve(payload: Vec<u8>) -> String {
    let app = Router::new()
        .route(
            "/@ftai-packs/demo/-/demo-1.0.0.tgz",
            get(move || async move { payload }),
        )
        .route("/big", get(|| async { vec![b'x'; 32] }))
        .fallback(|| async { (StatusCode::NOT_FOUND, "no").into_response() });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

#[tokio::test]
async fn npm_tarball_download_checks_limits_and_sha512() {
    let payload = b"fake-tarball-content".to_vec();
    let base = serve(payload.clone()).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let valid_hash = integrity(&payload);

    let got = fetch_npm_tarball(
        &client,
        &base,
        "@ftai-packs/demo",
        "1.0.0",
        &valid_hash,
        Duration::from_secs(5),
        1024,
    )
    .await
    .unwrap();
    assert_eq!(got, payload);

    // 哈希不匹配必须拒绝
    let wrong_hash = integrity(b"other-content");
    let err = fetch_npm_tarball(
        &client,
        &base,
        "@ftai-packs/demo",
        "1.0.0",
        &wrong_hash,
        Duration::from_secs(5),
        1024,
    )
    .await
    .unwrap_err();
    assert_eq!(err, NpmTarballError::IntegrityMismatch);

    // 不存在的版本返回 HTTP 404
    let err = fetch_npm_tarball(
        &client,
        &base,
        "@ftai-packs/demo",
        "2.0.0",
        &valid_hash,
        Duration::from_secs(5),
        1024,
    )
    .await
    .unwrap_err();
    assert!(matches!(
        err,
        NpmTarballError::Download {
            error: MarketDownloadError::Status(404),
            ..
        }
    ));

    // 超出体积上限
    let url = market_url(&format!("{base}/big"), true).unwrap();
    assert_eq!(
        market_download(&client, url, None, Duration::from_secs(5), 16)
            .await
            .unwrap_err(),
        MarketDownloadError::TooLarge(16)
    );
}

//! 市场的下载，照 0.12 的 tests/market.test.ts（规则翻译自旧版 `plugin_processor.rs` 的 `fetch_market_index` 与
//! `plugin_source.rs` 的 `market_download`）：地址只收不含凭据的 https、私有市场放行 http；非 2xx、超出上限、不是 JSON 各有
//! 稳定错误码；官方市场的配置是索引本身或地址。

use axum::Router;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use ftai_install_source::market::{
    MarketChoice, fetch_market_index, market_url, official_market_choice,
};
use serde_json::json;

#[test]
fn market_urls_are_credential_free_https_or_allowed_http() {
    assert_eq!(
        market_url(" https://cdn.example.com/index.json ", false).map(String::from),
        Some("https://cdn.example.com/index.json".into())
    );
    assert_eq!(market_url("http://intranet/index.json", false), None);
    assert_eq!(
        market_url("http://intranet/index.json", true).map(String::from),
        Some("http://intranet/index.json".into())
    );
    for bad in [
        "https://user:pass@cdn.example.com/index.json",
        "ftp://cdn.example.com/index.json",
        "not a url",
    ] {
        assert_eq!(market_url(bad, true), None, "{bad}");
    }
}

async fn serve() -> String {
    let big = vec![b' '; 8 * 1024 * 1024 + 1];
    let app = Router::new()
        .route(
            "/index.json",
            get(|| async { r#"{"sources":[{"id":"ftshare"}]}"# }),
        )
        .route("/html", get(|| async { "<html>" }))
        .route("/big", get(move || async move { big }))
        .fallback(|| async { (StatusCode::NOT_FOUND, "no").into_response() });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

#[tokio::test]
async fn indexes_are_returned_as_parsed_json_and_failures_have_stable_codes() {
    let base = serve().await;
    // 不走本机的系统代理：代理会替连不上的地址答 HTTP 错误，下面的「连不上」就测不到了
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    assert_eq!(
        fetch_market_index(&client, &format!("{base}/index.json"), true, None)
            .await
            .unwrap(),
        json!({ "sources": [{ "id": "ftshare" }] })
    );
    for (path, insecure, code) in [
        ("/index.json", false, "ftai-market/invalid-url"),
        ("/missing", true, "ftai-market/http-error"),
        ("/html", true, "ftai-market/invalid-json"),
        ("/big", true, "ftai-market/too-large"),
    ] {
        let error = fetch_market_index(&client, &format!("{base}{path}"), insecure, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, code, "{path}");
    }
    let error = fetch_market_index(&client, "http://127.0.0.1:1/index.json", true, None)
        .await
        .unwrap_err();
    assert_eq!(error.code, "ftai-market/fetch-failed");
}

#[test]
fn official_market_configs_are_an_inline_index_or_an_address() {
    let keys = ["url", "indexUrl"];
    let choice = |config| official_market_choice(&config, "plugins", &keys);
    assert_eq!(
        choice(json!({ "plugins": [{ "name": "a" }] })),
        Some(MarketChoice::Inline(
            json!({ "plugins": [{ "name": "a" }] })
        ))
    );
    for config in [
        json!(null),
        json!(""),
        json!("  "),
        json!({ "url": " " }),
        json!({ "sources": [] }),
        json!(["https://cdn.example.com/index.json"]),
        json!(42),
    ] {
        assert_eq!(choice(config.clone()), None, "{config}");
    }
    assert_eq!(
        choice(json!(" https://cdn.example.com/a.json ")),
        Some(MarketChoice::Url("https://cdn.example.com/a.json".into()))
    );
    assert_eq!(
        choice(json!({ "url": "", "indexUrl": "https://cdn.example.com/b.json" })),
        Some(MarketChoice::Url("https://cdn.example.com/b.json".into()))
    );
}

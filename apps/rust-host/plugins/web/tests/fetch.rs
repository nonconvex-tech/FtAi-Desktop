//! 抓取（由 0.12 web-fetch-http 的 `fetch-http.test.ts` 与 `proxy.test.ts` 翻译）：请求前的检查、公网地址的校验与钉住、
//! 限量与解码、同源跳转、超时，以及经代理时不在本地解析。
//!
//! 没有翻译的：解析结果的地址族不对（Rust 的地址类型表达不出）、`createPinnedLookup`（reqwest 用 `resolve_to_addrs`
//! 钉住，由「钉住连接」一条覆盖）、取消信号与出错时取消响应体（Rust 里取消就是丢掉 future，响应随之释放）。

mod common;

use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{Reply, Request, Server};
use ftai_plugin_web::fetch::{Fetched, HttpFetcher, Limits, ResolvePublic, Route};
use ftai_plugin_web::network::{
    Lookup, is_non_public_ip_literal, is_public_ip, resolve_public_addresses, system_lookup,
};
use ftai_plugin_web::policy::{
    BodyKind, WEB_FETCH_MAX_URL_LENGTH, WebError, classify_content_type, decoder_for_charset,
    is_same_origin, parse_charset, parse_fetch_url, validate_fetch_url,
};
use futures::FutureExt;
use url::Url;

fn limits() -> Limits {
    Limits {
        max_response_bytes: 5_000_000,
        max_body_chars: 100_000,
        timeout: Duration::from_secs(5),
        max_redirects: 5,
        user_agent: "test-agent/1.0".into(),
    }
}

/// 解析一律给 127.0.0.1（0.12 的用例把 `publicHttpNetwork.resolve` 换成同样的应答），记下问过哪些主机名。
fn loopback() -> (ResolvePublic, Arc<Mutex<Vec<String>>>) {
    let asked: Arc<Mutex<Vec<String>>> = Arc::default();
    let seen = asked.clone();
    let resolve: ResolvePublic = Arc::new(move |host: String| {
        seen.lock().unwrap().push(host);
        async { Ok(vec!["127.0.0.1".parse::<IpAddr>().unwrap()]) }.boxed()
    });
    (resolve, asked)
}

fn direct() -> Route {
    Arc::new(|_| None)
}

fn fetcher_with(limits: Limits, route: Route, resolve: ResolvePublic) -> HttpFetcher {
    HttpFetcher {
        limits,
        route,
        resolve,
    }
}

fn fetcher(limits: Limits) -> HttpFetcher {
    fetcher_with(limits, direct(), loopback().0)
}

fn code<T: std::fmt::Debug>(result: Result<T, WebError>) -> &'static str {
    result.unwrap_err().code
}

async fn serve(handler: impl Fn(&Request) -> Reply + Send + Sync + 'static) -> Server {
    Server::start(handler).await
}

// ── 请求前的检查 ─────────────────────────────────────────────────────────────

#[test]
fn validates_scheme_credentials_and_length() {
    assert_eq!(
        parse_fetch_url("https://example.com/preflight")
            .unwrap()
            .path(),
        "/preflight"
    );
    assert_eq!(
        validate_fetch_url("https://example.com/x")
            .unwrap()
            .host_str(),
        Some("example.com")
    );
    assert_eq!(
        code(validate_fetch_url("ftp://example.com")),
        "WEB_INVALID_URL"
    );
    assert_eq!(code(validate_fetch_url("not a url")), "WEB_INVALID_URL");
    assert_eq!(
        code(validate_fetch_url("https://user:pass@example.com")),
        "WEB_BLOCKED_URL"
    );
    let prefix = "https://example.com/";
    let exact = format!(
        "{prefix}{}",
        "a".repeat(WEB_FETCH_MAX_URL_LENGTH - prefix.len())
    );
    assert_eq!(validate_fetch_url(&exact).unwrap().as_str(), exact);
    assert_eq!(
        code(validate_fetch_url(&format!("{exact}a"))),
        "WEB_INVALID_URL"
    );
}

#[test]
fn classifies_content_types() {
    assert_eq!(
        classify_content_type(Some("text/html; charset=utf-8")),
        Some(BodyKind::Html)
    );
    assert_eq!(
        classify_content_type(Some("application/xhtml+xml")),
        Some(BodyKind::Html)
    );
    assert_eq!(
        classify_content_type(Some("text/plain")),
        Some(BodyKind::Text)
    );
    assert_eq!(
        classify_content_type(Some("application/json")),
        Some(BodyKind::Text)
    );
    assert_eq!(classify_content_type(Some("image/png")), None);
    assert_eq!(classify_content_type(None), None);
}

#[test]
fn compares_origins() {
    let url = |text: &str| Url::parse(text).unwrap();
    assert!(is_same_origin(
        &url("https://a.com/x"),
        &url("https://a.com/y")
    ));
    assert!(!is_same_origin(
        &url("https://a.com"),
        &url("https://b.com")
    ));
    assert!(!is_same_origin(&url("http://a.com"), &url("https://a.com")));
}

#[test]
fn parses_the_charset_parameter() {
    assert_eq!(
        parse_charset(Some("text/html; charset=UTF-8")).as_deref(),
        Some("utf-8")
    );
    assert_eq!(
        parse_charset(Some("text/plain; charset=\"iso-8859-1\"")).as_deref(),
        Some("iso-8859-1")
    );
    assert_eq!(parse_charset(Some("text/plain")), None);
    assert_eq!(parse_charset(None), None);
}

#[test]
fn builds_a_decoder_for_a_charset_and_defaults_to_utf8() {
    assert_eq!(decoder_for_charset(None).unwrap().name(), "UTF-8");
    assert_eq!(
        decoder_for_charset(Some("iso-8859-1")).unwrap().name(),
        "windows-1252"
    );
    assert_eq!(
        code(decoder_for_charset(Some("not-a-charset"))),
        "WEB_UNSUPPORTED_CONTENT_TYPE"
    );
}

// ── 公网地址 ──────────────────────────────────────────────────────────────────

#[test]
fn accepts_only_globally_reachable_unicast_addresses() {
    for address in ["8.8.8.8", "2001:4860:4860::8888", "::ffff:8.8.8.8"] {
        assert!(is_public_ip(address.parse().unwrap()), "{address}");
    }
    for address in [
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "169.254.169.254",
        "192.0.2.1",
        "224.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "fe80::1",
        "fc00::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "64:ff9b::808:808",
    ] {
        assert!(!is_public_ip(address.parse().unwrap()), "{address}");
    }
}

/// 固定应答的解析：`ipv4only.arpa` 与其余主机名各一组。
fn lookup(
    discovery: &'static [&'static str],
    answer: &'static [&'static str],
) -> (Lookup, Arc<Mutex<Vec<String>>>) {
    let asked: Arc<Mutex<Vec<String>>> = Arc::default();
    let seen = asked.clone();
    let lookup: Lookup = Arc::new(move |host: String| {
        let list = if host == "ipv4only.arpa" {
            discovery
        } else {
            answer
        };
        seen.lock().unwrap().push(host);
        async move {
            Ok(list
                .iter()
                .map(|address| address.parse().unwrap())
                .collect())
        }
        .boxed()
    });
    (lookup, asked)
}

fn addresses(list: &[&str]) -> Vec<IpAddr> {
    list.iter()
        .map(|address| address.parse().unwrap())
        .collect()
}

// 派生改动：TUN 代理 fake-ip 模式把域名解析到 198.18.0.0/15，解析结果里的放行，直接写成 IP 的仍拒绝
#[tokio::test]
async fn accepts_a_fake_ip_answer_from_dns_but_not_the_same_address_written_as_a_literal() {
    let (fake, _) = lookup(&[], &["198.18.0.42"]);
    assert_eq!(
        resolve_public_addresses("example.test", &fake)
            .await
            .unwrap(),
        addresses(&["198.18.0.42"])
    );
    assert_eq!(
        code(resolve_public_addresses("198.18.0.42", &fake).await),
        "WEB_PRIVATE_URL"
    );
    // 同属保留地址、但不在 fake-ip 段里的照旧拒绝
    let (outside, _) = lookup(&[], &["192.0.2.1"]);
    assert_eq!(
        code(resolve_public_addresses("example.test", &outside).await),
        "WEB_PRIVATE_URL"
    );
}

#[tokio::test]
async fn retains_one_fully_public_dns_answer_set() {
    let (both, _) = lookup(&[], &["8.8.4.4", "2001:4860:4860::8888"]);
    assert_eq!(
        resolve_public_addresses("example.test", &both)
            .await
            .unwrap(),
        addresses(&["8.8.4.4", "2001:4860:4860::8888"])
    );
}

#[tokio::test]
async fn rejects_the_whole_dns_answer_set_when_one_address_is_not_public() {
    let (rebinding, _) = lookup(&[], &["8.8.8.8", "127.0.0.1"]);
    assert_eq!(
        code(resolve_public_addresses("rebinding.test", &rebinding).await),
        "WEB_PRIVATE_URL"
    );
}

#[tokio::test]
async fn rejects_empty_resolver_results_and_propagates_resolver_failures() {
    let (empty, _) = lookup(&[], &[]);
    assert_eq!(
        code(resolve_public_addresses("empty.test", &empty).await),
        "WEB_PROVIDER_ERROR"
    );
    let broken: Lookup = Arc::new(|_| async { Err(std::io::Error::other("dns failed")) }.boxed());
    let error = resolve_public_addresses("broken.test", &broken)
        .await
        .unwrap_err();
    assert_eq!(error.code, "WEB_PROVIDER_ERROR");
    assert!(error.message.contains("dns failed"), "{}", error.message);
}

#[tokio::test]
async fn validates_bracketed_ipv6_literals_after_checking_for_an_active_dns64_prefix() {
    let (resolver, asked) = lookup(&["192.0.0.170"], &[]);
    assert_eq!(
        resolve_public_addresses("[2001:4860:4860::8888]", &resolver)
            .await
            .unwrap(),
        addresses(&["2001:4860:4860::8888"])
    );
    assert_eq!(*asked.lock().unwrap(), ["ipv4only.arpa"]);
}

#[tokio::test]
async fn rejects_a_network_specific_nat64_address_that_translates_to_private_ipv4() {
    let (resolver, _) = lookup(&["2001:4860:64:64::c000:aa"], &["2001:4860:64:64::7f00:1"]);
    assert_eq!(
        code(resolve_public_addresses("nat64.test", &resolver).await),
        "WEB_PRIVATE_URL"
    );
}

#[tokio::test]
async fn accepts_a_network_specific_nat64_address_that_translates_to_public_ipv4() {
    let (resolver, _) = lookup(&["2001:4860:64:64::c000:aa"], &["2001:4860:64:64::808:808"]);
    assert_eq!(
        resolve_public_addresses("nat64.test", &resolver)
            .await
            .unwrap(),
        addresses(&["2001:4860:64:64::808:808"])
    );
}

#[tokio::test]
async fn deduplicates_discovered_prefixes_and_ignores_addresses_outside_their_translation_layout() {
    let (resolver, _) = lookup(
        &[
            "2001:4860:64:64::c000:aa",
            "2001:4860:64:64::c000:ab",
            "2001:4860:64:64:c0:0:aa00:0",
        ],
        &["2001:4860:65:64::808:808", "2001:4860:64:64:100::1"],
    );
    assert_eq!(
        resolve_public_addresses("native-v6.test", &resolver)
            .await
            .unwrap(),
        addresses(&["2001:4860:65:64::808:808", "2001:4860:64:64:100::1"])
    );
}

#[tokio::test]
async fn pins_the_connection_to_the_validated_address_without_resolving_the_url_hostname_again() {
    let server = serve(|_| Reply::text("text/plain", "pinned")).await;
    let fetched = fetcher(limits())
        .fetch(&format!("http://does-not-resolve.invalid:{}/", server.port))
        .await
        .unwrap();
    assert_eq!(fetched.content, "pinned");
}

// ── 成功 ──────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn fetches_a_text_body() {
    let server = serve(|_| Reply::text("text/plain", "hello world")).await;
    let fetched = fetcher(limits()).fetch(&server.url).await.unwrap();
    assert_eq!(
        fetched,
        Fetched {
            url: format!("{}/", server.url),
            status_code: 200,
            kind: BodyKind::Text,
            content: "hello world".into(),
            truncated: false,
        }
    );
}

#[tokio::test]
async fn fetches_an_html_body_and_classifies_it_as_html() {
    let server = serve(|_| Reply::text("text/html", "<h1>hi</h1>")).await;
    let fetched = fetcher(limits()).fetch(&server.url).await.unwrap();
    assert_eq!(
        (fetched.kind, fetched.content.as_str()),
        (BodyKind::Html, "<h1>hi</h1>")
    );
}

#[tokio::test]
async fn uses_the_injected_validated_address_resolver() {
    let server = serve(|_| Reply::text("text/plain", "ok")).await;
    let (resolve, asked) = loopback();
    let fetched = fetcher_with(limits(), direct(), resolve)
        .fetch(&server.url)
        .await
        .unwrap();
    assert_eq!(fetched.status_code, 200);
    assert_eq!(*asked.lock().unwrap(), ["127.0.0.1"]);
}

#[tokio::test]
async fn sends_the_configured_user_agent() {
    let server = serve(|_| Reply::text("text/plain", "ok")).await;
    fetcher(limits()).fetch(&server.url).await.unwrap();
    let requests = server.requests.lock().unwrap();
    assert_eq!(requests[0].headers["user-agent"], "test-agent/1.0");
}

#[tokio::test]
async fn returns_a_non_2xx_response_as_a_result_not_an_error() {
    let server = serve(|_| {
        Reply::new(404)
            .header("content-type", "text/plain")
            .body(b"nope")
    })
    .await;
    let fetched = fetcher(limits()).fetch(&server.url).await.unwrap();
    assert_eq!(
        (fetched.status_code, fetched.content.as_str()),
        (404, "nope")
    );
}

#[tokio::test]
async fn an_error_status_with_an_unreadable_body_is_still_a_result() {
    // 没有类型、类型不支持或编码认不出：状态码优先，正文按空交回
    let server = serve(|request| match request.target.as_str() {
        "/none" => Reply::new(503),
        "/image" => Reply::new(404).header("content-type", "image/png"),
        _ => Reply::new(403).header("content-type", "text/html; charset=x-unknown"),
    })
    .await;
    for (path, status) in [("/none", 503), ("/image", 404), ("/charset", 403)] {
        let fetched = fetcher(limits())
            .fetch(&format!("{}{path}", server.url))
            .await
            .unwrap();
        assert_eq!(
            (fetched.status_code, fetched.content.as_str()),
            (status, ""),
            "{path}"
        );
    }
    // 成功的状态照旧报类型不支持
    let ok = serve(|_| Reply::new(200)).await;
    assert_eq!(
        fetcher(limits()).fetch(&ok.url).await.unwrap_err().code,
        "WEB_UNSUPPORTED_CONTENT_TYPE"
    );
}

// ── 上限 ──────────────────────────────────────────────────────────────────────

fn with(change: impl FnOnce(&mut Limits)) -> Limits {
    let mut limits = limits();
    change(&mut limits);
    limits
}

#[tokio::test]
async fn rejects_an_over_cap_content_length() {
    let server = serve(|_| Reply::text("text/plain", &"x".repeat(999))).await;
    assert_eq!(
        code(
            fetcher(with(|l| l.max_response_bytes = 10))
                .fetch(&server.url)
                .await
        ),
        "WEB_FETCH_TOO_LARGE"
    );
}

#[tokio::test]
async fn truncates_a_stream_that_grows_past_the_byte_cap() {
    let server = serve(|_| Reply::text("text/plain", "abcdefghij").unsized_body()).await;
    let fetched = fetcher(with(|l| l.max_response_bytes = 4))
        .fetch(&server.url)
        .await
        .unwrap();
    assert_eq!(
        (fetched.content.as_str(), fetched.truncated),
        ("abcd", true)
    );
}

#[tokio::test]
async fn does_not_flag_a_body_that_exactly_fills_the_byte_cap_as_truncated() {
    let server = serve(|_| Reply::text("text/plain", "abcd").unsized_body()).await;
    let fetched = fetcher(with(|l| l.max_response_bytes = 4))
        .fetch(&server.url)
        .await
        .unwrap();
    assert_eq!(
        (fetched.content.as_str(), fetched.truncated),
        ("abcd", false)
    );
}

#[tokio::test]
async fn truncates_a_decoded_body_past_the_character_cap() {
    let server = serve(|_| Reply::text("text/plain", "abcdefghij")).await;
    let fetched = fetcher(with(|l| l.max_body_chars = 3))
        .fetch(&server.url)
        .await
        .unwrap();
    assert_eq!((fetched.content.as_str(), fetched.truncated), ("abc", true));
}

#[tokio::test]
async fn rejects_an_unsupported_or_missing_content_type() {
    let server = serve(|request| {
        if request.target == "/png" {
            Reply::text("image/png", "binary")
        } else {
            Reply::new(200).body(b"no type")
        }
    })
    .await;
    for path in ["/png", "/none"] {
        assert_eq!(
            code(
                fetcher(limits())
                    .fetch(&format!("{}{path}", server.url))
                    .await
            ),
            "WEB_UNSUPPORTED_CONTENT_TYPE",
            "{path}"
        );
    }
}

#[tokio::test]
async fn accepts_a_declared_content_length_within_the_cap() {
    let server = serve(|_| Reply::text("text/plain", "sized")).await;
    assert_eq!(
        fetcher(limits()).fetch(&server.url).await.unwrap().content,
        "sized"
    );
}

#[tokio::test]
async fn decodes_a_non_utf8_declared_charset() {
    // 0xE9 在 ISO-8859-1 里是「é」，按 UTF-8 解会变成替换字符
    let server = serve(|_| {
        Reply::new(200)
            .header("content-type", "text/plain; charset=iso-8859-1")
            .body(&[0x63, 0x61, 0x66, 0xE9])
    })
    .await;
    assert_eq!(
        fetcher(limits()).fetch(&server.url).await.unwrap().content,
        "café"
    );
}

#[tokio::test]
async fn rejects_an_unsupported_declared_charset() {
    let server = serve(|_| Reply::text("text/plain; charset=not-a-charset", "x")).await;
    assert_eq!(
        code(fetcher(limits()).fetch(&server.url).await),
        "WEB_UNSUPPORTED_CONTENT_TYPE"
    );
}

// ── 跳转 ──────────────────────────────────────────────────────────────────────

fn hop(request: &Request) -> u32 {
    request
        .target
        .split("n=")
        .nth(1)
        .and_then(|n| n.parse().ok())
        .unwrap_or(0)
}

#[tokio::test]
async fn follows_a_same_origin_redirect_and_reports_the_final_url() {
    let server = serve(|request| {
        if request.target == "/start" {
            Reply::redirect(302, "/end")
        } else {
            Reply::text("text/plain", "arrived")
        }
    })
    .await;
    let fetched = fetcher(limits())
        .fetch(&format!("{}/start", server.url))
        .await
        .unwrap();
    assert_eq!(fetched.content, "arrived");
    assert_eq!(fetched.url, format!("{}/end", server.url));
}

#[tokio::test]
async fn blocks_a_cross_origin_redirect() {
    let server = serve(|_| Reply::redirect(302, "https://example.com/")).await;
    assert_eq!(
        code(fetcher(limits()).fetch(&server.url).await),
        "WEB_REDIRECT_BLOCKED"
    );
}

#[tokio::test]
async fn re_validates_a_redirect_target_rejecting_same_origin_credentials() {
    let server = Server::start(|_| Reply::new(500)).await;
    let port = server.port;
    let credentialed =
        serve(move |_| Reply::redirect(302, &format!("http://user:pass@127.0.0.1:{port}/"))).await;
    assert_eq!(
        code(fetcher(limits()).fetch(&credentialed.url).await),
        "WEB_BLOCKED_URL"
    );
}

#[tokio::test]
async fn follows_exactly_max_redirects_and_blocks_one_more() {
    // 跳 2 次落地：/?n=0 → /?n=1 → /?n=2（200），共 3 个请求
    let landing = serve(|request| {
        if hop(request) >= 2 {
            Reply::text("text/plain", "landed")
        } else {
            Reply::redirect(302, &format!("/?n={}", hop(request) + 1))
        }
    })
    .await;
    let fetched = fetcher(with(|l| l.max_redirects = 2))
        .fetch(&format!("{}/?n=0", landing.url))
        .await
        .unwrap();
    assert_eq!(fetched.content, "landed");
    assert_eq!(landing.requests.lock().unwrap().len(), 3);

    // 一直跳：第 3 个请求是超出的那次跳转，不再跟
    let endless = serve(|request| Reply::redirect(302, &format!("/?n={}", hop(request) + 1))).await;
    let error = fetcher(with(|l| l.max_redirects = 2))
        .fetch(&format!("{}/?n=0", endless.url))
        .await
        .unwrap_err();
    assert_eq!(
        error,
        WebError::new(
            "exceeded the maximum of 2 redirects",
            "WEB_REDIRECT_BLOCKED"
        )
    );
    assert_eq!(endless.requests.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn reports_an_over_limit_redirect_as_exceeded_even_when_it_points_cross_origin() {
    let server = serve(|request| {
        if hop(request) == 0 {
            Reply::redirect(302, "/?n=1")
        } else {
            Reply::redirect(302, "https://example.com/")
        }
    })
    .await;
    assert_eq!(
        fetcher(with(|l| l.max_redirects = 1))
            .fetch(&format!("{}/?n=0", server.url))
            .await
            .unwrap_err(),
        WebError::new(
            "exceeded the maximum of 1 redirects",
            "WEB_REDIRECT_BLOCKED"
        )
    );
}

#[tokio::test]
async fn zero_redirects_follows_none_but_still_fetches_a_direct_200() {
    let server = serve(|request| {
        if request.target == "/r" {
            Reply::redirect(302, "/done")
        } else {
            Reply::text("text/plain", "direct")
        }
    })
    .await;
    let none = fetcher(with(|l| l.max_redirects = 0));
    assert_eq!(
        code(none.fetch(&format!("{}/r", server.url)).await),
        "WEB_REDIRECT_BLOCKED"
    );
    assert_eq!(
        none.fetch(&format!("{}/done", server.url))
            .await
            .unwrap()
            .content,
        "direct"
    );
}

#[tokio::test]
async fn treats_a_redirect_without_a_location_as_a_provider_error() {
    let server = serve(|_| Reply::new(302)).await;
    assert_eq!(
        code(fetcher(limits()).fetch(&server.url).await),
        "WEB_PROVIDER_ERROR"
    );
}

#[tokio::test]
async fn follows_a_relative_same_origin_redirect() {
    let server = serve(|request| {
        if request.target == "/a" {
            Reply::redirect(301, "b")
        } else {
            Reply::text("text/plain", "landed")
        }
    })
    .await;
    assert_eq!(
        fetcher(limits())
            .fetch(&format!("{}/a", server.url))
            .await
            .unwrap()
            .content,
        "landed"
    );
}

// ── 不许的地址与超时 ──────────────────────────────────────────────────────────

fn system() -> ResolvePublic {
    let lookup = system_lookup();
    Arc::new(move |host: String| {
        let lookup = lookup.clone();
        async move { resolve_public_addresses(&host, &lookup).await }.boxed()
    })
}

#[tokio::test]
async fn blocks_a_loopback_destination_before_opening_a_connection() {
    let server = serve(|_| Reply::text("text/plain", "reached")).await;
    assert_eq!(
        code(
            fetcher_with(limits(), direct(), system())
                .fetch(&server.url)
                .await
        ),
        "WEB_PRIVATE_URL"
    );
    assert!(server.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn rejects_a_non_http_scheme_or_credentials_before_any_network_access() {
    assert_eq!(
        code(fetcher(limits()).fetch("ftp://example.com").await),
        "WEB_INVALID_URL"
    );
    assert_eq!(
        code(fetcher(limits()).fetch("http://user:pass@127.0.0.1/").await),
        "WEB_BLOCKED_URL"
    );
}

#[tokio::test]
async fn times_out_a_slow_response() {
    let server = serve(|_| Reply::hang()).await;
    assert_eq!(
        fetcher(with(|l| l.timeout = Duration::from_millis(50)))
            .fetch(&server.url)
            .await
            .unwrap_err(),
        WebError::new("web fetch timed out", "WEB_FETCH_TIMEOUT")
    );
}

#[tokio::test]
async fn a_timeout_during_the_body_read_is_still_a_timeout() {
    let server = serve(|_| Reply::text("text/plain", "partial").partial(100)).await;
    assert_eq!(
        code(
            fetcher(with(|l| l.timeout = Duration::from_millis(80)))
                .fetch(&server.url)
                .await
        ),
        "WEB_FETCH_TIMEOUT"
    );
}

#[tokio::test]
async fn maps_a_connection_failure_to_a_provider_error() {
    // 回环的 1 号端口没人监听：真的连不上，不是取消
    assert_eq!(
        code(fetcher(limits()).fetch("http://127.0.0.1:1/").await),
        "WEB_PROVIDER_ERROR"
    );
}

// ── 经代理 ────────────────────────────────────────────────────────────────────

/// 代理路由：回环直连，其余经代理（0.12 由出网插件的 `routeFor` 给出）。
fn via(proxy: &Server) -> Route {
    let proxy = proxy.url.clone();
    Arc::new(move |url: &Url| (url.host_str() != Some("127.0.0.1")).then(|| proxy.clone()))
}

/// 经代理时源站的地址不解析，所以用一个解析不了的主机名。
const PROXY_TARGET: &str = "http://origin.test/page";

#[tokio::test]
async fn tunnels_the_request_and_never_resolves_a_public_address_for_it() {
    let proxy = serve(|_| Reply::text("text/plain", "via-proxy")).await;
    let (resolve, asked) = loopback();
    let fetched = fetcher_with(limits(), via(&proxy), resolve)
        .fetch(PROXY_TARGET)
        .await
        .unwrap();
    assert_eq!(fetched.content, "via-proxy");
    assert_eq!(proxy.targets(), [PROXY_TARGET]);
    assert!(asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn keeps_resolving_and_pinning_a_hop_the_policy_does_not_proxy() {
    let proxy = serve(|_| Reply::text("text/plain", "via-proxy")).await;
    let origin = serve(|_| Reply::text("text/plain", "direct")).await;
    let (resolve, asked) = loopback();
    let fetched = fetcher_with(limits(), via(&proxy), resolve)
        .fetch(&format!("{}/page", origin.url))
        .await
        .unwrap();
    assert_eq!(fetched.content, "direct");
    assert!(proxy.targets().is_empty());
    assert_eq!(asked.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn refuses_non_public_literals_instead_of_letting_the_proxy_reach_them() {
    let proxy = serve(|_| Reply::text("text/plain", "via-proxy")).await;
    for host in ["10.0.0.5", "169.254.169.254", "127.0.0.2"] {
        let all = proxy.url.clone();
        let everything: Route = Arc::new(move |_| Some(all.clone()));
        assert_eq!(
            code(
                fetcher_with(limits(), everything, system())
                    .fetch(&format!("http://{host}:8080/"))
                    .await
            ),
            "WEB_PRIVATE_URL",
            "{host}"
        );
    }
    assert!(proxy.targets().is_empty());
}

#[test]
fn reads_an_ipv4_mapped_literal_as_non_public_without_asking_the_network() {
    assert!(is_non_public_ip_literal("[::ffff:7f00:1]"));
    assert!(is_non_public_ip_literal("[::1]"));
    assert!(!is_non_public_ip_literal("[::ffff:808:808]"));
    assert!(!is_non_public_ip_literal("example.com"));
}

#[tokio::test]
async fn still_refuses_a_cross_origin_redirect_on_the_proxied_path() {
    let proxy = serve(|_| Reply::redirect(302, "http://elsewhere.example/next")).await;
    assert_eq!(
        code(
            fetcher_with(limits(), via(&proxy), loopback().0)
                .fetch(PROXY_TARGET)
                .await
        ),
        "WEB_REDIRECT_BLOCKED"
    );
}

#[tokio::test]
async fn still_refuses_a_url_the_transport_policy_rejects_before_any_hop() {
    let proxy = serve(|_| Reply::text("text/plain", "via-proxy")).await;
    assert_eq!(
        code(
            fetcher_with(limits(), via(&proxy), loopback().0)
                .fetch("ftp://example.com/x")
                .await
        ),
        "WEB_INVALID_URL"
    );
    assert!(proxy.targets().is_empty());
}

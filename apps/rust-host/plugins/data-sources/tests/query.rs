//! data_query（由 0.12 的 `query.test.ts` 翻译，那份照搬旧版 Rust `tools/query.rs` 的用例，另补重定向、响应上限、SSO 与展示）：
//! requestMapping 映射、凭据注入、本机 HTTP 服务上的端到端执行。
//!
//! 没有翻译的：「明文 HTTP 对任何主机放行」与「起始是 HTTPS 时不允许降级」（0.12 替换全局 fetch 才测得到；规则见 query.rs 的
//! send）、「调用方中止」（Rust 里取消就是丢掉 future）。

mod common;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use common::{Reply, Request, Server};
use ftai_agent::attachments::AttachmentStore;
use ftai_plugin_data_sources::packages::LoadedSource;
use ftai_plugin_data_sources::protocol::{DataSourceItemNode, parse_manifest};
use ftai_plugin_data_sources::query::{
    DEFAULT_FTSHARE_ORIGINS, FtshareApiKeyAccess, QueryDeps, QueryError, SsoAccess,
    is_trusted_ftshare_origin, query_display, run_query,
};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

const QUOTES_BODY: &str = r#"{"code":0,"data":[1,2,3]}"#;
const SCHEMA_PATH: &str = "schemas/quotes.request.json";

async fn serve(reply: impl Fn(&Request) -> Reply + Send + Sync + 'static) -> Server {
    Server::start(reply).await
}

async fn ok_json() -> Server {
    serve(|_| Reply::text("application/json", QUOTES_BODY)).await
}

fn received(server: &Server) -> Vec<Request> {
    server.requests.lock().unwrap().clone()
}

/// 测试用的源：包目录里只有请求 schema；`query` 为 `static` 时没有 query，`unsupported` 时是未知 provider。
struct Source {
    _dir: tempfile::TempDir,
    loaded: LoadedSource,
}

struct Options {
    id: &'static str,
    base_url: String,
    query: &'static str,
    auth: Value,
    schema: Option<String>,
    /// provider 的 `fixedQuery`；null 时不写。
    fixed_query: Value,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            id: "demo",
            base_url: "http://127.0.0.1:1".into(),
            query: "http",
            auth: json!({ "type": "none" }),
            schema: Some(quotes_schema().to_string()),
            fixed_query: Value::Null,
        }
    }
}

fn source(options: Options) -> Source {
    let dir = tempfile::tempdir().unwrap();
    if let Some(schema) = &options.schema {
        std::fs::create_dir_all(dir.path().join("schemas")).unwrap();
        std::fs::write(dir.path().join(SCHEMA_PATH), schema).unwrap();
    }
    let mut manifest = json!({
        "protocolVersion": 1, "id": options.id, "version": "1.0.0",
        "locales": { "zh-CN": { "name": "演示", "description": "演示" }, "en-US": { "name": "Demo", "description": "Demo" } },
        "auth": options.auth,
    });
    match options.query {
        "http" => {
            manifest["query"] =
                json!({ "provider": { "type": "http", "baseUrl": options.base_url } });
            if !options.fixed_query.is_null() {
                manifest["query"]["provider"]["fixedQuery"] = options.fixed_query.clone();
            }
        }
        "unsupported" => manifest["query"] = json!({ "provider": { "type": "grpc" } }),
        _ => {}
    }
    Source {
        loaded: LoadedSource {
            dir: dir.path().into(),
            manifest: parse_manifest(&manifest).unwrap(),
            visible_roots: Vec::new(),
        },
        _dir: dir,
    }
}

fn with_base(base_url: &str, schema: Value) -> Source {
    source(Options {
        base_url: base_url.into(),
        schema: Some(schema.to_string()),
        ..Options::default()
    })
}

fn quotes_schema() -> Value {
    json!({
        "type": "object",
        "properties": { "code": { "type": "string" } },
        "required": ["code"],
        "additionalProperties": false,
        "requestMapping": { "method": "GET", "path": "/v1/quotes", "queryParameters": ["code"] },
    })
}

/// 只关心映射时用的 schema：不声明 properties，入参不受校验。
fn mapping_schema(mapping: Value) -> Value {
    json!({ "type": "object", "requestMapping": mapping })
}

fn item(fields: Value) -> DataSourceItemNode {
    let mut node = json!({ "id": "quotes", "title": "行情", "itemKind": "interface", "docPath": "docs/quotes.md", "requestSchemaPath": SCHEMA_PATH });
    for (key, value) in fields.as_object().unwrap() {
        if value.is_null() {
            node.as_object_mut().unwrap().remove(key);
        } else {
            node[key] = value.clone();
        }
    }
    serde_json::from_value(node).unwrap()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .unwrap()
}

fn deps() -> QueryDeps {
    with_credentials(&[])
}

fn with_credentials(pairs: &[(&str, &str)]) -> QueryDeps {
    let stored: BTreeMap<String, String> = pairs
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();
    QueryDeps {
        credentials: Arc::new(move |_| {
            let stored = stored.clone();
            async move { Ok(stored) }.boxed()
        }),
        sso: None,
        ftshare_api_key: None,
        client: client(),
        attachments: None,
        model_accepts_images: None,
    }
}

fn params(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

async fn query_with(
    target: &Source,
    params_value: Value,
    deps: &QueryDeps,
    node: &DataSourceItemNode,
) -> Result<Value, QueryError> {
    run_query(
        &target.loaded,
        node,
        "demo",
        &node.id,
        &params(params_value),
        deps,
    )
    .await
    .map(|outcome| outcome.result)
}

async fn query(target: &Source, params_value: Value) -> Result<Value, QueryError> {
    query_with(target, params_value, &deps(), &item(json!({}))).await
}

// ── 请求映射 ──────────────────────────────────────────────────────────────────

/// 源的固定参数（`fixedQuery`）随每个请求附加；条目给了同名参数时以条目的为准，形状不对的项不发出。
#[tokio::test]
async fn fixed_query_parameters_go_with_every_request_unless_the_item_gives_the_same_name() {
    let server = ok_json().await;
    let target = source(Options {
        base_url: format!("{}/gateway", server.url),
        schema: Some(
            mapping_schema(
                json!({ "method": "post", "path": "/v1/quotes", "queryParameters": ["code"] }),
            )
            .to_string(),
        ),
        fixed_query: json!({
            "utm_source": "ftai",
            "utm_medium": "desktop",
            "utm_campaign": "ftai-desktop",
            "code": "fixed",
            "bad": 1,
            "": "empty",
        }),
        ..Options::default()
    });
    query(&target, json!({ "code": "600000" })).await.unwrap();
    query(&target, json!({})).await.unwrap();
    let pairs = |target: &str| {
        let (path, query) = target.split_once('?').unwrap();
        let mut pairs: Vec<String> = query.split('&').map(str::to_owned).collect();
        pairs.sort();
        (path.to_owned(), pairs)
    };
    let requests = received(&server);
    let utm = [
        "utm_campaign=ftai-desktop",
        "utm_medium=desktop",
        "utm_source=ftai",
    ];
    let with = |code: &str| {
        let mut all: Vec<String> = utm.iter().map(|pair| (*pair).to_owned()).collect();
        all.push(format!("code={code}"));
        all.sort();
        ("/gateway/v1/quotes".to_owned(), all)
    };
    assert_eq!(pairs(&requests[0].target), with("600000"));
    assert_eq!(pairs(&requests[1].target), with("fixed"));
}

#[tokio::test]
async fn post_encodes_path_placeholders_and_builds_the_body_from_body_properties() {
    let server = ok_json().await;
    let result = query(
        &with_base(
            &server.url,
            mapping_schema(json!({ "method": "POST", "path": "/v1/assets/{asset_id}/rows", "pathParameters": ["asset_id"], "bodyProperties": ["columns", "limit"] })),
        ),
        json!({ "asset_id": "db.table/1", "columns": ["a"], "limit": 10 }),
    )
    .await
    .unwrap();
    let request = &received(&server)[0];
    assert_eq!(
        (
            request.method.as_str(),
            request.target.as_str(),
            request.body.as_str()
        ),
        (
            "POST",
            "/v1/assets/db.table%2F1/rows",
            r#"{"columns":["a"],"limit":10}"#
        )
    );
    assert_eq!(request.headers["content-type"], "application/json");
    assert_eq!(result["warnings"], json!([]));
}

#[tokio::test]
async fn path_segments_keep_only_unreserved_and_queries_are_form_encoded() {
    let server = ok_json().await;
    query(
        &with_base(
            &server.url,
            mapping_schema(json!({ "method": "GET", "path": "/v1/{id}", "pathParameters": ["id"], "queryParameters": ["q", "skip"], "headerParameters": ["X-Trace"] })),
        ),
        json!({ "id": "a b/中!'()*~", "q": "x y&z*", "skip": null, "X-Trace": 7 }),
    )
    .await
    .unwrap();
    let request = &received(&server)[0];
    assert_eq!(
        request.target,
        "/v1/a%20b%2F%E4%B8%AD%21%27%28%29%2A~?q=x+y%26z*"
    );
    assert_eq!(request.headers["x-trace"], "7");
    assert_eq!(request.headers["accept"], "application/json, */*;q=0.8");
}

// ── 凭据 ─────────────────────────────────────────────────────────────────────

fn headers_auth(optional: bool) -> Value {
    json!({ "type": "headers", "names": ["X-Api-Key"], "optional": optional })
}

fn authed(base_url: &str, auth: Value) -> Source {
    source(Options {
        base_url: base_url.into(),
        auth,
        ..Options::default()
    })
}

#[tokio::test]
async fn bearer_tokens_replace_a_same_named_param_header() {
    let server = ok_json().await;
    let target = source(Options {
        base_url: server.url.clone(),
        auth: json!({ "type": "bearerToken" }),
        schema: Some(
            mapping_schema(
                json!({ "method": "GET", "path": "/x", "headerParameters": ["AUTHORIZATION"] }),
            )
            .to_string(),
        ),
        ..Options::default()
    });
    query_with(
        &target,
        json!({ "AUTHORIZATION": "forged" }),
        &with_credentials(&[("token", "t0k")]),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(received(&server)[0].headers["authorization"], "Bearer t0k");
}

// ── Enterprise SSO ─────────────────────────────────────────────────────────────

struct FakeSso {
    authorized: bool,
    token: Result<String, String>,
    checked: Mutex<Vec<String>>,
    tokens: AtomicUsize,
}

impl SsoAccess for FakeSso {
    fn is_authorized(&self, url: &url::Url) -> bool {
        self.checked.lock().unwrap().push(url.to_string());
        self.authorized
    }

    fn access_token(&self) -> BoxFuture<'_, Result<String, String>> {
        self.tokens.fetch_add(1, Ordering::Relaxed);
        let token = self.token.clone();
        async move { token }.boxed()
    }
}

fn sso(authorized: bool, token: Result<&str, &str>) -> Arc<FakeSso> {
    Arc::new(FakeSso {
        authorized,
        token: token.map(str::to_owned).map_err(str::to_owned),
        checked: Mutex::default(),
        tokens: AtomicUsize::new(0),
    })
}

fn with_sso(client_sso: &Arc<FakeSso>) -> QueryDeps {
    QueryDeps {
        sso: Some(client_sso.clone() as Arc<dyn SsoAccess>),
        ..deps()
    }
}

fn sso_source(base_url: &str) -> Source {
    authed(base_url, json!({ "type": "enterpriseSso" }))
}

#[tokio::test]
async fn authorized_origins_send_the_token_as_bearer() {
    let server = ok_json().await;
    let client_sso = sso(true, Ok("sso-token"));
    query_with(
        &sso_source(&format!("{}/api", server.url)),
        json!({ "code": "1" }),
        &with_sso(&client_sso),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(
        client_sso.checked.lock().unwrap()[0],
        format!("{}/api", server.url)
    );
    assert_eq!(
        received(&server)[0].headers["authorization"],
        "Bearer sso-token"
    );
}

// ── HTTP 执行 ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn non_2xx_is_not_an_error_and_a_missing_content_type_leaves_the_field_out() {
    let server = serve(|_| Reply::new(404).body(b"not here")).await;
    let result = query(
        &with_base(&server.url, quotes_schema()),
        json!({ "code": "1" }),
    )
    .await
    .unwrap();
    assert_eq!(
        (
            result["status"].clone(),
            result["ok"].clone(),
            result["body"].clone(),
            result["body_truncated"].clone()
        ),
        (json!(404), json!(false), json!("not here"), json!(false))
    );
    assert!(result.get("content_type").is_none());
}

#[tokio::test]
async fn bodies_past_64_kib_are_cut_at_a_character_boundary_and_8_mib_guard_still_applies() {
    let model_cap = 64 * 1024;
    let net_cap = 8 * 1024 * 1024;
    let over_model_body = format!("{}中{}", "a".repeat(model_cap - 1), "b".repeat(100));
    let over_model_bytes = over_model_body.len();
    let server = serve(move |request| {
        let body = if request.target.contains("exact64k") {
            "a".repeat(model_cap)
        } else if request.target.contains("over64k") {
            over_model_body.clone()
        } else {
            format!("{}中{}", "a".repeat(net_cap - 1), "b".repeat(100))
        };
        Reply::text("text/plain", &body)
    })
    .await;
    let target = with_base(
        &server.url,
        mapping_schema(json!({ "method": "GET", "path": "/x", "queryParameters": ["mode"] })),
    );

    let exact = query(&target, json!({ "mode": "exact64k" })).await.unwrap();
    assert_eq!(exact["body_truncated"], false);
    assert_eq!(exact["body"].as_str().unwrap().len(), model_cap);
    assert_eq!(exact["warnings"], json!([]));

    let over_64k = query(&target, json!({ "mode": "over64k" })).await.unwrap();
    assert_eq!(over_64k["body_truncated"], true);
    assert_eq!(
        over_64k["body"].as_str().unwrap(),
        "a".repeat(model_cap - 1)
    );
    let warning_64k = over_64k["warnings"][0].as_str().unwrap();
    assert!(
        warning_64k.contains(&format!("{over_model_bytes} bytes"))
            && warning_64k.contains(&format!("{} bytes", model_cap - 1)),
        "{warning_64k}"
    );

    let over_8m = query(&target, json!({ "mode": "over8m" })).await.unwrap();
    assert_eq!(over_8m["body_truncated"], true);
    assert_eq!(over_8m["body"].as_str().unwrap(), "a".repeat(model_cap));
    let warning_8m = over_8m["warnings"][0].as_str().unwrap();
    assert!(
        warning_8m.contains(&format!("{model_cap} bytes"))
            && warning_8m.contains(&format!("{} bytes", net_cap - 1)),
        "{warning_8m}"
    );
}

#[tokio::test]
async fn same_origin_redirects_keep_credentials_and_cross_origin_ones_drop_them() {
    let other = ok_json().await;
    let other_url = other.url.clone();
    let server = serve(move |request| {
        if request.target.starts_with("/v1/quotes") {
            Reply::new(302).header("location", "/moved")
        } else {
            Reply::new(307).header("location", &format!("{other_url}/final"))
        }
    })
    .await;
    let target = source(Options {
        base_url: server.url.clone(),
        auth: headers_auth(false),
        schema: Some(mapping_schema(json!({ "method": "GET", "path": "/v1/quotes", "headerParameters": ["Authorization", "X-Trace"] })).to_string()),
        ..Options::default()
    });
    let result = query_with(
        &target,
        json!({ "Authorization": "Basic abc", "X-Trace": "1" }),
        &with_credentials(&[("X-Api-Key", "secret")]),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(result["url"], format!("{}/final", other.url));
    assert_eq!(
        received(&server)
            .iter()
            .map(|request| (
                request.target.clone(),
                request.headers.get("x-api-key").cloned(),
                request.headers.get("authorization").cloned()
            ))
            .collect::<Vec<_>>(),
        [
            (
                "/v1/quotes".to_owned(),
                Some("secret".to_owned()),
                Some("Basic abc".to_owned())
            ),
            (
                "/moved".to_owned(),
                Some("secret".to_owned()),
                Some("Basic abc".to_owned())
            ),
        ]
    );
    let final_request = &received(&other)[0];
    assert!(!final_request.headers.contains_key("x-api-key"));
    assert!(!final_request.headers.contains_key("authorization"));
    assert_eq!(final_request.headers["x-trace"], "1");
}

#[tokio::test]
async fn see_other_turns_post_into_get_and_drops_the_body_while_307_resends_it() {
    let server = serve(|request| match request.target.as_str() {
        "/a" => Reply::new(307).header("location", "/b"),
        "/b" => Reply::new(303).header("location", "/c"),
        "/c" => Reply::new(302).body(b"no location"),
        _ => Reply::new(500),
    })
    .await;
    let result = query(
        &with_base(
            &server.url,
            mapping_schema(json!({ "method": "POST", "path": "/a", "bodyProperties": ["n"] })),
        ),
        json!({ "n": 1 }),
    )
    .await
    .unwrap();
    assert_eq!(
        received(&server)
            .iter()
            .map(|request| (
                request.method.clone(),
                request.target.clone(),
                request.body.clone(),
                request.headers.get("content-type").cloned()
            ))
            .collect::<Vec<_>>(),
        [
            (
                "POST".to_owned(),
                "/a".to_owned(),
                r#"{"n":1}"#.to_owned(),
                Some("application/json".to_owned())
            ),
            (
                "POST".to_owned(),
                "/b".to_owned(),
                r#"{"n":1}"#.to_owned(),
                Some("application/json".to_owned())
            ),
            ("GET".to_owned(), "/c".to_owned(), String::new(), None),
        ]
    );
    assert_eq!(
        (
            result["status"].clone(),
            result["ok"].clone(),
            result["url"].clone(),
            result["body"].clone()
        ),
        (
            json!(302),
            json!(false),
            json!(format!("{}/c", server.url)),
            json!("no location")
        )
    );
}

// ── 展示 ─────────────────────────────────────────────────────────────────────

fn shown(body: &str, extra: Value) -> Value {
    let mut result = json!({ "source_id": "demo", "node_id": "quotes", "url": "http://x/v1", "status": 200, "ok": true, "body": body, "body_truncated": false, "warnings": [] });
    for (key, value) in extra.as_object().unwrap() {
        result[key] = value.clone();
    }
    result
}

#[test]
fn json_is_reindented_with_original_numbers_and_key_order() {
    assert_eq!(
        query_display(
            &shown(
                r#"{"b":1,"2":12345678901234567890,"a":[1.0,{},[]],"s":"é\/","b":true}"#,
                json!({})
            ),
            "GET"
        ),
        [
            "GET http://x/v1 → 200",
            "",
            "{",
            "  \"b\": true,",
            "  \"2\": 12345678901234567890,",
            "  \"a\": [",
            "    1.0,",
            "    {},",
            "    []",
            "  ],",
            "  \"s\": \"é/\"",
            "}",
        ]
        .join("\n")
    );
}

#[test]
fn non_json_is_shown_as_is_truncation_is_marked_and_long_bodies_are_cut() {
    assert_eq!(
        query_display(&shown(r#"{"a":1,}"#, json!({ "status": 500 })), "POST"),
        "POST http://x/v1 → 500\n\n{\"a\":1,}"
    );
    assert_eq!(
        query_display(&shown("[1]", json!({ "body_truncated": true })), "GET"),
        "GET http://x/v1 → 200\n\n[\n  1\n]\n…"
    );
    let long = format!("{}中", "a".repeat(64 * 1024 - 1));
    assert_eq!(
        query_display(&shown(&long, json!({})), "GET"),
        format!("GET http://x/v1 → 200\n\n{}\n…", "a".repeat(64 * 1024 - 1))
    );
}

#[tokio::test]
async fn the_method_comes_back_with_the_result_for_the_card() {
    let server = ok_json().await;
    let outcome = run_query(
        &with_base(
            &server.url,
            mapping_schema(json!({ "method": "post", "path": "/x" })),
        )
        .loaded,
        &item(json!({})),
        "demo",
        "quotes",
        &Map::new(),
        &deps(),
    )
    .await
    .unwrap();
    assert_eq!(outcome.method, "POST");
    assert_eq!(outcome.ftshare_limit, None);
    assert_eq!(
        query_display(&outcome.result, &outcome.method)
            .split('\n')
            .next()
            .unwrap(),
        format!("POST {}/x → 200", server.url)
    );
}

// ── FTShare 账号长期 API Key 自动注入 ──────────────────────────────────────────

struct FakeFtshareKey {
    trusted_origins: Vec<String>,
    keys: Mutex<Vec<Result<Option<String>, String>>>,
    calls: Mutex<Vec<bool>>,
    signed_in: bool,
}

impl FakeFtshareKey {
    fn new(trusted_origin: &str, keys: Vec<Result<Option<&str>, &str>>) -> Arc<FakeFtshareKey> {
        Arc::new(FakeFtshareKey {
            trusted_origins: vec![trusted_origin.to_owned()],
            keys: Mutex::new(
                keys.into_iter()
                    .map(|item| {
                        item.map(|opt| opt.map(str::to_owned))
                            .map_err(str::to_owned)
                    })
                    .collect(),
            ),
            calls: Mutex::default(),
            signed_in: true,
        })
    }

    fn recorded_calls(&self) -> Vec<bool> {
        self.calls.lock().unwrap().clone()
    }
}

impl FtshareApiKeyAccess for FakeFtshareKey {
    fn trusted_origins(&self) -> &[String] {
        &self.trusted_origins
    }

    fn api_key(&self, refresh: bool) -> BoxFuture<'_, Result<Option<String>, String>> {
        self.calls.lock().unwrap().push(refresh);
        let mut keys = self.keys.lock().unwrap();
        let next = if keys.len() > 1 {
            keys.remove(0)
        } else {
            keys.first().cloned().unwrap_or(Ok(None))
        };
        async move { next }.boxed()
    }

    fn signed_in(&self) -> BoxFuture<'_, bool> {
        let signed_in = self.signed_in;
        async move { signed_in }.boxed()
    }
}

fn ftshare_source(base_url: &str) -> Source {
    source(Options {
        id: "ftshare",
        base_url: base_url.into(),
        auth: json!({ "type": "headers", "names": ["FTSHARE_API_KEY"], "optional": true }),
        ..Options::default()
    })
}

fn with_ftshare(pairs: &[(&str, &str)], provider: &Arc<FakeFtshareKey>) -> QueryDeps {
    QueryDeps {
        ftshare_api_key: Some(provider.clone() as Arc<dyn FtshareApiKeyAccess>),
        ..with_credentials(pairs)
    }
}

#[tokio::test]
async fn ftshare_auto_injects_account_key_when_not_manually_configured() {
    let server = ok_json().await;
    let provider = FakeFtshareKey::new(&server.url, vec![Ok(Some("ftshare_sk_auto"))]);
    let target = ftshare_source(&format!("{}/gateway", server.url));
    let result = query_with(
        &target,
        json!({ "code": "600519" }),
        &with_ftshare(&[], &provider),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], true);
    assert_eq!(result["warnings"], json!([]));
    assert_eq!(provider.recorded_calls(), vec![false]);
    let sent = received(&server);
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0].headers.get("ftshare_api_key").map(String::as_str),
        Some("ftshare_sk_auto")
    );
}

#[tokio::test]
async fn ftshare_manual_credential_overrides_account_key_and_does_not_retry_on_401() {
    let server = serve(|_| Reply::new(401).body(br#"{"msg":"api_key_invalid"}"#)).await;
    let provider = FakeFtshareKey::new(&server.url, vec![Ok(Some("ftshare_sk_auto"))]);
    let target = ftshare_source(&server.url);
    let result = query_with(
        &target,
        json!({ "code": "600519" }),
        &with_ftshare(&[("FTSHARE_API_KEY", "ftshare_sk_manual")], &provider),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(result["status"], 401);
    assert!(provider.recorded_calls().is_empty());
    let sent = received(&server);
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0].headers.get("ftshare_api_key").map(String::as_str),
        Some("ftshare_sk_manual")
    );
}

#[tokio::test]
async fn ftshare_auto_key_refreshes_and_retries_once_on_401() {
    let server = serve(|request| {
        if request.headers.get("ftshare_api_key").map(String::as_str) == Some("ftshare_sk_new") {
            Reply::text("application/json", QUOTES_BODY)
        } else {
            Reply::new(401).body(br#"{"msg":"api_key_invalid"}"#)
        }
    })
    .await;
    let provider = FakeFtshareKey::new(
        &server.url,
        vec![Ok(Some("ftshare_sk_old")), Ok(Some("ftshare_sk_new"))],
    );
    let target = ftshare_source(&server.url);
    let result = query_with(
        &target,
        json!({ "code": "600519" }),
        &with_ftshare(&[], &provider),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(result["status"], 200);
    assert_eq!(result["ok"], true);
    assert_eq!(provider.recorded_calls(), vec![false, true]);
    let sent = received(&server);
    assert_eq!(sent.len(), 2);
    assert_eq!(
        sent[0].headers.get("ftshare_api_key").map(String::as_str),
        Some("ftshare_sk_old")
    );
    assert_eq!(
        sent[1].headers.get("ftshare_api_key").map(String::as_str),
        Some("ftshare_sk_new")
    );
}

#[tokio::test]
async fn ftshare_401_does_not_retry_when_refreshed_key_is_unchanged() {
    let server = serve(|_| Reply::new(401).body(br#"{"msg":"api_key_invalid"}"#)).await;
    let provider = FakeFtshareKey::new(
        &server.url,
        vec![Ok(Some("ftshare_sk_same")), Ok(Some("ftshare_sk_same"))],
    );
    let target = ftshare_source(&server.url);
    let result = query_with(
        &target,
        json!({ "code": "600519" }),
        &with_ftshare(&[], &provider),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(result["status"], 401);
    assert_eq!(provider.recorded_calls(), vec![false, true]);
    assert_eq!(received(&server).len(), 1);
}

#[tokio::test]
async fn ftshare_key_is_never_sent_to_untrusted_origin_or_other_sources() {
    let server = ok_json().await;
    let provider = FakeFtshareKey::new("https://market.ft.tech", vec![Ok(Some("ftshare_sk_auto"))]);
    // 源 id 为 ftshare 但 baseUrl origin 不在白名单：绝不发送用户的长期 Key
    let untrusted = ftshare_source(&server.url);
    let result = query_with(
        &untrusted,
        json!({ "code": "600519" }),
        &with_ftshare(&[], &provider),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], true);
    assert!(!result["warnings"].as_array().unwrap().is_empty());
    assert!(provider.recorded_calls().is_empty());
    assert!(!received(&server)[0].headers.contains_key("ftshare_api_key"));

    // 别的源声明了同名头且 origin 碰巧相同，也不注入 FTShare 账号 Key
    let other_provider = FakeFtshareKey::new(&server.url, vec![Ok(Some("ftshare_sk_auto"))]);
    let other = source(Options {
        id: "demo",
        base_url: server.url.clone(),
        auth: json!({ "type": "headers", "names": ["FTSHARE_API_KEY"], "optional": true }),
        ..Options::default()
    });
    let result = query_with(
        &other,
        json!({ "code": "600519" }),
        &with_ftshare(&[], &other_provider),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], true);
    assert!(other_provider.recorded_calls().is_empty());
    assert!(!received(&server)[1].headers.contains_key("ftshare_api_key"));
}

#[test]
fn default_ftshare_trusted_origins_include_market_and_ftai_chat_only() {
    let defaults: Vec<String> = DEFAULT_FTSHARE_ORIGINS
        .iter()
        .map(|origin| (*origin).to_owned())
        .collect();
    assert!(is_trusted_ftshare_origin(
        &ftshare_source("https://market.ft.tech/gateway").loaded,
        &defaults
    ));
    assert!(is_trusted_ftshare_origin(
        &ftshare_source("https://ftai.chat/api/ft-api").loaded,
        &defaults
    ));
    assert!(!is_trusted_ftshare_origin(
        &ftshare_source("http://ftai.chat/api/ft-api").loaded,
        &defaults
    ));
    assert!(!is_trusted_ftshare_origin(
        &ftshare_source("https://ftai.chat.evil.example/api").loaded,
        &defaults
    ));
}

// ── FTShare 限额、短时限流与套餐受限 ────────────────────────────────────────────

fn json_reply(status: u16, body: &str) -> Reply {
    Reply::new(status)
        .header("content-type", "application/json; charset=utf-8")
        .body(body.as_bytes())
}

/// 对内置 FTShare 源发一次查询，取回完整结果（含给界面的限额提示）。
async fn ftshare_outcome(
    reply: Reply,
    deps: impl FnOnce(&str) -> QueryDeps,
) -> ftai_plugin_data_sources::query::QueryOutcome {
    let server = serve(move |_| reply.clone()).await;
    let target = ftshare_source(&server.url);
    run_query(
        &target.loaded,
        &item(json!({})),
        "ftshare",
        "quotes",
        &params(json!({ "code": "600519" })),
        &deps(&server.url),
    )
    .await
    .unwrap()
}

fn with_account_key(origin: &str) -> QueryDeps {
    with_ftshare(
        &[],
        &FakeFtshareKey::new(origin, vec![Ok(Some("ftshare_sk_auto"))]),
    )
}

#[tokio::test]
async fn ftshare_gateway_codes_are_capped_for_the_notice() {
    let long = "x".repeat(100);
    let outcome = ftshare_outcome(
        json_reply(429, &json!({ "code": 429, "msg": long }).to_string()),
        with_account_key,
    )
    .await;
    assert_eq!(
        outcome.ftshare_limit.unwrap().gateway_code,
        Some("x".repeat(64))
    );
}

// ── 二进制与图片响应 ──────────────────────────────────────────────────────────

fn with_attachments(home: &std::path::Path, model_accepts_images: Option<bool>) -> QueryDeps {
    QueryDeps {
        attachments: Some(AttachmentStore::new(home)),
        model_accepts_images,
        ..deps()
    }
}

#[tokio::test]
async fn custom_accept_header_replaces_default() {
    let server = ok_json().await;
    query(
        &with_base(
            &server.url,
            mapping_schema(json!({
                "method": "GET",
                "path": "/v1/chart",
                "headerParameters": ["Accept"],
            })),
        ),
        json!({ "Accept": "image/png" }),
    )
    .await
    .unwrap();
    assert_eq!(received(&server)[0].headers["accept"], "image/png");
}

#[tokio::test]
async fn octet_stream_pdf_and_rfc5987_filename_are_saved_without_corruption() {
    let pdf_bytes = b"%PDF-1.7\n\x00\xff\xfe binary payload %%EOF".to_vec();
    let expected = pdf_bytes.clone();
    let server = serve(move |_| {
        Reply::new(200)
            .header("content-type", "application/octet-stream")
            .header(
                "content-disposition",
                "attachment; filename=\"fallback.pdf\"; filename*=UTF-8''%E5%85%AC%E5%91%8A.pdf",
            )
            .body(&pdf_bytes)
    })
    .await;
    let home = tempfile::tempdir().unwrap();
    let target = with_base(
        &server.url,
        mapping_schema(json!({
            "method": "GET",
            "path": "/api/v2/market/data/announcements/stock-announcements/{url_hash}",
            "pathParameters": ["url_hash"],
        })),
    );
    let outcome = run_query(
        &target.loaded,
        &item(json!({})),
        "ftshare",
        "ann_pdf",
        &params(json!({ "url_hash": "abc123" })),
        &with_attachments(home.path(), Some(true)),
    )
    .await
    .unwrap();

    assert_eq!(outcome.result["binary"], true);
    assert_eq!(outcome.result["filename"], "公告.pdf");
    assert!(outcome.image.is_none());
    let saved_path = outcome.result["file_path"].as_str().unwrap();
    assert!(saved_path.ends_with("/公告.pdf"));
    assert_eq!(std::fs::read(saved_path).unwrap(), expected);
}

#[tokio::test]
async fn json_error_from_binary_endpoint_stays_text_body() {
    let server = serve(|_| {
        Reply::new(400)
            .header("content-type", "application/json")
            .body(br#"{"error":"image_hash must be 64 hex chars"}"#)
    })
    .await;
    let home = tempfile::tempdir().unwrap();
    let target = with_base(
        &server.url,
        mapping_schema(json!({
            "method": "GET",
            "path": "/api/v3/market/data/kline-pattern-annotations/{image_hash}",
            "pathParameters": ["image_hash"],
        })),
    );
    let outcome = run_query(
        &target.loaded,
        &item(json!({})),
        "ftshare",
        "kline_img",
        &params(json!({ "image_hash": "bad" })),
        &with_attachments(home.path(), Some(true)),
    )
    .await
    .unwrap();

    assert_eq!(outcome.result["ok"], false);
    assert_eq!(outcome.result["status"], 400);
    assert!(outcome.result.get("binary").is_none());
    assert_eq!(
        outcome.result["body"],
        r#"{"error":"image_hash must be 64 hex chars"}"#
    );
    assert!(outcome.image.is_none());
}

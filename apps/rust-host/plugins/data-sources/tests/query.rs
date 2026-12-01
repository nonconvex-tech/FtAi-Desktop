//! data_query（由 0.12 的 `query.test.ts` 翻译，那份照搬旧版 Rust `tools/query.rs` 的用例，另补重定向、响应上限、SSO 与展示）：
//! 入参子集校验、requestMapping 映射、凭据注入与缺失时的说明、本机 HTTP 服务上的端到端执行。
//!
//! 没有翻译的：「明文 HTTP 对任何主机放行」与「起始是 HTTPS 时不允许降级」（0.12 替换全局 fetch 才测得到；规则见 query.rs 的
//! send）、「调用方中止」（Rust 里取消就是丢掉 future）。

mod common;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use common::{Reply, Request, Server};
use ftai_agent::attachments::AttachmentStore;
use ftai_plugin_data_sources::ftshare_limit::{
    FtshareAuthMode, FtshareLimitKind, FtshareLimitNotice,
};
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

fn rejection(result: Result<Value, QueryError>) -> String {
    result.unwrap_err().0
}

// ── 入参校验 ──────────────────────────────────────────────────────────────────

fn checked_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "code": { "type": "string" },
            "limit": { "type": "integer" },
            "columns": { "anyOf": [{ "type": "array", "items": { "type": "string", "enum": ["a", "b"] } }, { "type": "null" }] },
        },
        "required": ["code"],
        "additionalProperties": false,
        "requestMapping": { "method": "GET", "path": "/v1/quotes", "queryParameters": ["code", "limit", "columns"] },
    })
}

#[tokio::test]
async fn required_type_additional_properties_and_any_of_are_checked_before_sending() {
    let server = ok_json().await;
    let target = with_base(&server.url, checked_schema());
    assert_eq!(
        query(&target, json!({ "code": "600000", "limit": 10 }))
            .await
            .unwrap()["ok"],
        true
    );
    assert_eq!(
        rejection(
            query(
                &target,
                json!({ "limit": "ten", "extra": 1, "columns": ["a", "z"] })
            )
            .await
        ),
        [
            "params do not match the request schema:",
            "- missing required parameter `code`",
            "- unknown parameter `extra`",
            "- parameter `limit` does not match its schema (expects type \"integer\")",
            "- parameter `columns` does not match its schema (see data_read for the full schema)",
        ]
        .join("\n")
    );
    assert_eq!(received(&server).len(), 1);
}

#[tokio::test]
async fn defs_references_and_const() {
    let server = ok_json().await;
    let target = with_base(
        &server.url,
        json!({
            "type": "object",
            "properties": { "asset_id": { "type": "string", "const": "t1" }, "mode": { "$ref": "#/$defs/Mode" } },
            "$defs": { "Mode": { "type": "string", "enum": ["fast", "full"] } },
            "requestMapping": { "method": "GET", "path": "/v1/assets", "queryParameters": ["asset_id", "mode"] },
        }),
    );
    assert_eq!(
        query(&target, json!({ "asset_id": "t1", "mode": "fast" }))
            .await
            .unwrap()["ok"],
        true
    );
    let message = rejection(query(&target, json!({ "asset_id": "t2", "mode": "slow" })).await);
    assert_eq!(
        message.split('\n').skip(1).collect::<Vec<_>>(),
        [
            "- parameter `asset_id` does not match its schema (expects const \"t1\")",
            "- parameter `mode` does not match its schema (see data_read for the full schema)",
        ]
    );
}

#[tokio::test]
async fn unknown_keywords_types_refs_and_deep_nesting_pass_and_fractions_are_not_integers() {
    let server = ok_json().await;
    let mut deep = json!({ "type": "string" });
    for _ in 0..10 {
        deep = json!({ "anyOf": [deep] });
    }
    let target = with_base(
        &server.url,
        json!({
            "type": "object",
            "properties": {
                "pattern": { "type": "string", "pattern": "^[0-9]+$" },
                "custom": { "type": "uuid" },
                "missing": { "$ref": "#/$defs/Nope" },
                "deep": deep,
                "count": { "type": ["integer", "null"] },
            },
            "requestMapping": { "method": "GET", "path": "/v1/x", "queryParameters": ["pattern", "custom", "missing", "deep", "count"] },
        }),
    );
    assert_eq!(
        query(
            &target,
            json!({ "pattern": "abc", "custom": 1, "missing": true, "deep": 1, "count": null })
        )
        .await
        .unwrap()["ok"],
        true
    );
    assert!(
        rejection(query(&target, json!({ "count": 1.5 })).await).contains(
            "parameter `count` does not match its schema (expects type [\"integer\",\"null\"])"
        )
    );
}

// ── 请求映射 ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn get_trims_the_base_url_expands_query_arrays_and_warns_about_unmapped_params() {
    let server = ok_json().await;
    let result = query(
        &with_base(
            &format!("{}/gateway/", server.url),
            mapping_schema(json!({ "method": "get", "path": "/v1/quotes", "queryParameters": ["code", "fields"] })),
        ),
        json!({ "code": "600000", "fields": ["open", "close"], "stray": 1 }),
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
            "GET",
            "/gateway/v1/quotes?code=600000&fields=open&fields=close",
            ""
        )
    );
    assert_eq!(
        result["url"],
        format!(
            "{}/gateway/v1/quotes?code=600000&fields=open&fields=close",
            server.url
        )
    );
    assert_eq!(
        result["warnings"],
        json!(["parameter `stray` is not mapped to the request and was ignored"])
    );
}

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

#[tokio::test]
async fn get_ignores_body_params_and_a_lone_body_property_is_the_whole_body() {
    let server = ok_json().await;
    let ignored = query(
        &with_base(
            &server.url,
            mapping_schema(
                json!({ "method": "GET", "path": "/v1/x", "bodyProperties": ["filter"] }),
            ),
        ),
        json!({ "filter": { "a": 1 } }),
    )
    .await
    .unwrap();
    assert_eq!(
        ignored["warnings"],
        json!(["body parameters are ignored for GET/HEAD requests"])
    );
    assert_eq!(received(&server)[0].body, "");
    let whole = with_base(
        &server.url,
        mapping_schema(json!({ "method": "PUT", "path": "/v1/x", "bodyProperties": ["body"] })),
    );
    query(&whole, json!({ "body": [1, { "b": 2 }] }))
        .await
        .unwrap();
    query(&whole, json!({})).await.unwrap();
    assert_eq!(
        received(&server)[1..]
            .iter()
            .map(|request| (request.method.clone(), request.body.clone()))
            .collect::<Vec<_>>(),
        [
            ("PUT".to_owned(), r#"[1,{"b":2}]"#.to_owned()),
            ("PUT".to_owned(), "{}".to_owned())
        ]
    );
}

#[tokio::test]
async fn bad_schemes_methods_and_path_params_are_refused_before_sending() {
    assert_eq!(
        rejection(
            query(
                &with_base(
                    "ftp://example.com",
                    mapping_schema(json!({ "method": "GET", "path": "/x" }))
                ),
                json!({})
            )
            .await
        ),
        "query provider baseUrl must use HTTP or HTTPS (got `ftp://example.com`)"
    );
    for (mapping, params, expected) in [
        (
            json!({ "method": "GET", "path": "/v1/{id}", "pathParameters": ["id"] }),
            json!({}),
            "path parameter `id` is required",
        ),
        (
            json!({ "method": "GET", "path": "/v1/{id}", "pathParameters": ["id"] }),
            json!({ "id": ["a"] }),
            "path parameter `id` must be a string, number, or boolean",
        ),
        (
            json!({ "method": "GET", "path": "/v1/x", "pathParameters": ["id"] }),
            json!({ "id": "a" }),
            "requestMapping path `/v1/x` has no `{id}` placeholder",
        ),
        (
            json!({ "method": "GET", "path": "/v1/{other}/rows" }),
            json!({}),
            "requestMapping path still contains an unresolved placeholder near `{other}/rows`",
        ),
        (
            json!({ "method": "GET", "path": "v1/x" }),
            json!({}),
            "requestMapping path `v1/x` must start with `/`",
        ),
        (
            json!({ "method": "trace", "path": "/x" }),
            json!({}),
            "requestMapping declares unsupported method `TRACE`",
        ),
        (
            json!({ "method": "GET", "path": "/x", "queryParameters": ["q"] }),
            json!({ "q": { "a": 1 } }),
            "query parameter `q` must be a scalar or array",
        ),
        (
            json!({ "method": "GET", "path": "/x", "queryParameters": ["q"] }),
            json!({ "q": [null] }),
            "query parameter `q` array entries must be scalars",
        ),
        (
            json!({ "method": "GET", "path": "/x", "headerParameters": ["X-A"] }),
            json!({ "X-A": null }),
            "header parameter `X-A` must be a scalar",
        ),
    ] {
        assert_eq!(
            rejection(
                query(
                    &with_base("https://example.com", mapping_schema(mapping)),
                    params
                )
                .await
            ),
            expected
        );
    }
}

// ── 前置条件 ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn static_unsupported_non_interface_unavailable_doc_only_and_schema_problems_explain_themselves()
 {
    let cases = [
        (source(Options { query: "static", ..Options::default() }), item(json!({})), "data source `demo` does not support live queries"),
        (source(Options { query: "unsupported", ..Options::default() }), item(json!({})), "data source `demo` uses a query provider that requires a newer app version"),
        (source(Options::default()), item(json!({ "itemKind": "document" })), "item `quotes` has kind `document` and cannot be queried; only `interface` items support data_query"),
        (source(Options::default()), item(json!({ "available": false })), "item `quotes` is marked unavailable by the source"),
        (source(Options::default()), item(json!({ "requestSchemaPath": null })), "item `quotes` is doc-only (no request schema bundled); data_query is unavailable for it"),
        (source(Options { schema: Some("x".repeat(64 * 1024 + 1)), ..Options::default() }), item(json!({})), "request schema `schemas/quotes.request.json` exceeds the size limit and cannot be used"),
        (source(Options { schema: Some(json!({ "type": "object" }).to_string()), ..Options::default() }), item(json!({})), "request schema `schemas/quotes.request.json` has no requestMapping; the package does not declare how to execute this item"),
        (source(Options { schema: Some(json!({ "requestMapping": { "path": "/x" } }).to_string()), ..Options::default() }), item(json!({})), "request schema has an invalid requestMapping: missing field `method`"),
        (source(Options { schema: Some(json!({ "requestMapping": { "method": "GET", "path": "/x", "queryParameters": "code" } }).to_string()), ..Options::default() }), item(json!({})), "request schema has an invalid requestMapping: invalid type: string \"code\", expected a sequence"),
    ];
    for (target, node, expected) in cases {
        assert_eq!(
            rejection(query_with(&target, json!({}), &deps(), &node).await),
            expected
        );
    }
    let missing = rejection(
        query_with(
            &source(Options::default()),
            json!({}),
            &deps(),
            &item(json!({ "requestSchemaPath": "schemas/missing.json" })),
        )
        .await,
    );
    assert!(
        missing.starts_with("failed to read package file `schemas/missing.json`: "),
        "{missing}"
    );
    let invalid = rejection(
        query(
            &source(Options {
                schema: Some(r#"{"a":"#.into()),
                ..Options::default()
            }),
            json!({}),
        )
        .await,
    );
    assert!(
        invalid.starts_with("request schema `schemas/quotes.request.json` is not valid JSON: "),
        "{invalid}"
    );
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
async fn credential_headers_go_with_the_request_and_the_output_matches_0_12() {
    let server = ok_json().await;
    let result = query_with(
        &authed(&server.url, headers_auth(false)),
        json!({ "code": "600000" }),
        &with_credentials(&[("X-Api-Key", "secret")]),
        &item(json!({})),
    )
    .await
    .unwrap();
    assert_eq!(
        result,
        json!({
            "source_id": "demo",
            "node_id": "quotes",
            "url": format!("{}/v1/quotes?code=600000", server.url),
            "status": 200,
            "ok": true,
            "content_type": "application/json",
            "body": QUOTES_BODY,
            "body_truncated": false,
            "warnings": [],
        })
    );
    assert_eq!(
        result
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>(),
        [
            "source_id",
            "node_id",
            "url",
            "status",
            "ok",
            "content_type",
            "body",
            "body_truncated",
            "warnings"
        ]
    );
    let request = &received(&server)[0];
    assert_eq!(
        (request.method.as_str(), request.target.as_str()),
        ("GET", "/v1/quotes?code=600000")
    );
    assert_eq!(request.headers["x-api-key"], "secret");
}

#[tokio::test]
async fn missing_required_credentials_send_nothing_and_say_where_to_configure_them() {
    let server = ok_json().await;
    assert_eq!(
        rejection(
            query(
                &authed(&server.url, headers_auth(false)),
                json!({ "code": "600000" })
            )
            .await
        ),
        "data source `demo` requires credentials that are not configured (X-Api-Key); ask the user to configure them in Settings → Data → Demo before querying"
    );
    assert!(received(&server).is_empty());
}

#[tokio::test]
async fn missing_optional_credentials_send_without_them_and_warn() {
    let server = ok_json().await;
    let result = query(
        &authed(&server.url, headers_auth(true)),
        json!({ "code": "600000" }),
    )
    .await
    .unwrap();
    assert!(!received(&server)[0].headers.contains_key("x-api-key"));
    assert_eq!(
        result["warnings"],
        json!([
            "credentials for `demo` are not configured (X-Api-Key); the request was sent without them under the source's free quota — if it fails with an auth or quota error, ask the user to configure credentials in Settings → Data → Demo"
        ])
    );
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

#[tokio::test]
async fn unknown_auth_shapes_and_unreadable_credentials() {
    assert_eq!(
        rejection(
            query(
                &authed("http://127.0.0.1:1", json!({ "type": "oauth" })),
                json!({ "code": "1" })
            )
            .await
        ),
        "data source `demo` declares a credential type that requires a newer app version"
    );
    let failing = QueryDeps {
        credentials: Arc::new(|_| async { Err(anyhow::anyhow!("keychain locked")) }.boxed()),
        sso: None,
        ftshare_api_key: None,
        client: client(),
        attachments: None,
        model_accepts_images: None,
    };
    assert_eq!(
        rejection(
            query_with(
                &authed("http://127.0.0.1:1", headers_auth(false)),
                json!({}),
                &failing,
                &item(json!({}))
            )
            .await
        ),
        "failed to read credentials for `demo`: keychain locked"
    );
}

#[tokio::test]
async fn invalid_credential_values_name_the_header_but_not_the_value() {
    assert_eq!(
        rejection(
            query_with(
                &authed("http://127.0.0.1:1", json!({ "type": "bearerToken" })),
                json!({ "code": "1" }),
                &with_credentials(&[("token", "abc\ndef")]),
                &item(json!({}))
            )
            .await
        ),
        "invalid Authorization header: failed to parse header value"
    );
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
async fn unauthorized_origins_take_no_token_and_send_nothing() {
    let client_sso = sso(false, Ok("sso-token"));
    let message = rejection(
        query_with(
            &sso_source("http://ftai-test-unauthorized.invalid:1/api"),
            json!({ "code": "1" }),
            &with_sso(&client_sso),
            &item(json!({})),
        )
        .await,
    );
    assert_eq!(
        message,
        "data source `demo` uses the user's Enterprise SSO identity, but its origin `http://ftai-test-unauthorized.invalid:1` is not authorized for it; ask the user to authorize it under Settings → Data → Demo (or add it to the Enterprise SSO identity under Settings → Account), and do not retry until they confirm"
    );
    assert!(!message.to_lowercase().contains("bearer"));
    assert_eq!(client_sso.tokens.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn without_an_http_provider_there_is_no_origin_check() {
    let client_sso = sso(true, Ok("sso-token"));
    let target = source(Options {
        query: "static",
        auth: json!({ "type": "enterpriseSso" }),
        ..Options::default()
    });
    assert_eq!(
        rejection(query_with(&target, json!({}), &with_sso(&client_sso), &item(json!({}))).await),
        "data source `demo` does not support live queries"
    );
    assert!(client_sso.checked.lock().unwrap().is_empty());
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

#[tokio::test]
async fn token_failures_carry_the_stable_code_and_bad_base_urls_are_refused() {
    let token_message = |code: &str| {
        format!(
            "data source `demo` uses the user's Enterprise SSO identity, but no token could be obtained ({code}); ask the user to connect or reconnect their Enterprise SSO identity under Settings → Account, and do not retry until they confirm"
        )
    };
    let expired = sso(true, Err("enterprise_sso_credential_expired"));
    assert_eq!(
        rejection(
            query_with(
                &sso_source("http://intranet.example:7777"),
                json!({ "code": "1" }),
                &with_sso(&expired),
                &item(json!({}))
            )
            .await
        ),
        token_message("enterprise_sso_credential_expired")
    );
    assert_eq!(
        rejection(
            query(
                &sso_source("http://intranet.example:7777"),
                json!({ "code": "1" })
            )
            .await
        ),
        token_message("enterprise_sso_not_connected")
    );
    assert_eq!(
        rejection(
            query_with(
                &sso_source("not a url"),
                json!({ "code": "1" }),
                &with_sso(&sso(true, Ok("t"))),
                &item(json!({}))
            )
            .await
        ),
        "data source `demo` has an invalid query provider baseUrl `not a url`"
    );
}

// ── HTTP 执行 ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn connection_failures_say_no_response_was_received_and_carry_the_cause() {
    let message = rejection(
        query(
            &with_base("http://127.0.0.1:1", quotes_schema()),
            json!({ "code": "600000" }),
        )
        .await,
    );
    assert!(
        message.contains("data query to http://127.0.0.1:1/v1/quotes failed before any HTTP response was received (could not connect): "),
        "{message}"
    );
    assert!(message.contains(
        "not a parameter error; report it to the user instead of retrying with different params."
    ));
}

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

#[tokio::test]
async fn a_fifth_redirect_is_refused() {
    let server = serve(|request| {
        let next: u32 = request
            .target
            .rsplit('/')
            .next()
            .unwrap()
            .parse::<u32>()
            .unwrap()
            + 1;
        Reply::new(302).header("location", &format!("/loop/{next}"))
    })
    .await;
    let message = rejection(
        query(
            &with_base(
                &server.url,
                mapping_schema(json!({ "method": "GET", "path": "/loop/0" })),
            ),
            json!({}),
        )
        .await,
    );
    assert!(message.contains(&format!(
        "data query to {}/loop/0 failed before any HTTP response was received (redirect rejected): too many data query redirects."
    , server.url)));
    assert_eq!(
        received(&server)
            .iter()
            .map(|request| request.target.clone())
            .collect::<Vec<_>>(),
        ["/loop/0", "/loop/1", "/loop/2", "/loop/3", "/loop/4"]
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

#[tokio::test]
async fn ftshare_falls_back_to_free_quota_when_account_key_unavailable() {
    let server = ok_json().await;
    for provider in [
        FakeFtshareKey::new(&server.url, vec![Ok(None)]),
        FakeFtshareKey::new(&server.url, vec![Err("ftai-account/unreachable".into())]),
    ] {
        let target = ftshare_source(&server.url);
        let result = query_with(
            &target,
            json!({ "code": "600519" }),
            &with_ftshare(&[], &provider),
            &item(json!({})),
        )
        .await
        .unwrap();
        assert_eq!(result["ok"], true);
        assert!(
            result["warnings"][0]
                .as_str()
                .unwrap()
                .contains("free quota")
        );
    }
    for req in received(&server) {
        assert!(!req.headers.contains_key("ftshare_api_key"));
    }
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

// ── FTShare 限额、短时限流与套餐受限（响应取自 2026-11-27 对网关的实测）────────────────

const ANONYMOUS_QUOTA_BODY: &str = r#"{"code":429,"msg":"anonymous_rate_limited","data":{"reason":"［用户通知］最近 1 天最多访问 500 次；请等待 23 小时 54 分钟 18 秒后再试，等待期间不要持续重复请求；注册并使用 API Key 后不受匿名额度限制，请前往官网注册并获取 API Key：https://ftai.chat/ftshare"}}"#;
const ROUTE_NOT_ALLOWED_BODY: &str = r#"{"code":403,"msg":"route_not_allowed","data":{"reason":"［用户通知］当前套餐无权访问该接口；请更换有权限的 访问凭证 或升级套餐：https://ftai.chat/ftshare"}}"#;
const API_KEY_MALFORMED_BODY: &str = r#"{"code":401,"msg":"api_key_malformed","data":{"reason":"［用户通知］API Key 格式非法；请检查 FTSHARE_API_KEY 是否完整且未被修改，如不确定请到官网重新获取：https://ftai.chat/ftshare"}}"#;

fn anonymous_quota_reply() -> Reply {
    Reply::new(429)
        .header("content-type", "application/json; charset=utf-8")
        .header("retry-after", "86058")
        .header("x-ratelimit-limit", "500")
        .header("x-ratelimit-remaining", "0")
        .body(ANONYMOUS_QUOTA_BODY.as_bytes())
}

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

fn signed_in_without_key(origin: &str) -> QueryDeps {
    with_ftshare(&[], &FakeFtshareKey::new(origin, vec![Ok(None)]))
}

fn with_account_key(origin: &str) -> QueryDeps {
    with_ftshare(
        &[],
        &FakeFtshareKey::new(origin, vec![Ok(Some("ftshare_sk_auto"))]),
    )
}

#[tokio::test]
async fn ftshare_anonymous_daily_quota_carries_gateway_headers_and_replaces_the_generic_warning() {
    // 未登录（没有账号插件）也没手填 Key：按匿名额度请求
    let outcome = ftshare_outcome(anonymous_quota_reply(), |_| deps()).await;
    assert_eq!(
        outcome.ftshare_limit,
        Some(FtshareLimitNotice {
            kind: FtshareLimitKind::QuotaLimit,
            auth_mode: FtshareAuthMode::UnauthenticatedSignedOut,
            status: 429,
            gateway_code: Some("anonymous_rate_limited".into()),
            retry_after_seconds: Some(86058),
            rate_limit: Some(500),
        })
    );
    // 原始响应照常交给模型；泛化的「凭据未配置」提示换成这一条
    assert_eq!(outcome.result["status"], 429);
    assert_eq!(outcome.result["ok"], false);
    assert_eq!(outcome.result["body"], ANONYMOUS_QUOTA_BODY);
    assert_eq!(
        outcome.result["warnings"],
        json!([
            "FTShare rejected this query because the anonymous free quota is used up (limit: 500 requests; retry after about 23h 55m). The query was sent without an API key because the user is not signed in to FtAi and has not configured one. Tell the user to add their own FTShare API key under Settings → Data sources → FTShare (register at https://ftai.chat/ftshare), or to sign in to FtAi so the account key is linked automatically. Do not retry the same request or bypass data_query with shell commands or scripts."
        ])
    );
}

#[tokio::test]
async fn ftshare_empty_429_without_rate_limit_headers_is_a_burst_rate_limit() {
    let outcome = ftshare_outcome(
        Reply::new(429).header("cache-control", "private, no-store"),
        with_account_key,
    )
    .await;
    assert_eq!(
        outcome.ftshare_limit,
        Some(FtshareLimitNotice {
            kind: FtshareLimitKind::BurstRateLimit,
            auth_mode: FtshareAuthMode::AccountKey,
            status: 429,
            gateway_code: None,
            retry_after_seconds: None,
            rate_limit: None,
        })
    );
    assert_eq!(
        outcome.result["warnings"],
        json!([
            "FTShare rejected this query because the user's FtAi account sent too many requests in a short time. Tell the user to try again in a moment, or to see plans with higher rate limits at https://ftai.chat/ftshare. Do not burst-retry or bypass data_query with shell commands or scripts."
        ])
    );
}

#[tokio::test]
async fn ftshare_route_not_allowed_tells_a_signed_in_user_without_key_to_add_one() {
    let outcome = ftshare_outcome(
        json_reply(403, ROUTE_NOT_ALLOWED_BODY),
        signed_in_without_key,
    )
    .await;
    let notice = outcome.ftshare_limit.unwrap();
    assert_eq!(notice.kind, FtshareLimitKind::RouteNotAllowed);
    assert_eq!(notice.auth_mode, FtshareAuthMode::UnauthenticatedSignedIn);
    assert_eq!(notice.gateway_code.as_deref(), Some("route_not_allowed"));
    assert_eq!(
        outcome.result["warnings"],
        json!([
            "FTShare rejected this query because anonymous access does not include this endpoint. The query was sent without an API key because no FtAi account key was available and the user has not configured one. Tell the user to get an FTShare API key at https://ftai.chat/ftshare and add it under Settings → Data sources → FTShare. Do not retry the same request or bypass data_query with shell commands or scripts."
        ])
    );
}

#[tokio::test]
async fn ftshare_account_and_manual_keys_are_told_apart_on_quota_limits() {
    // 带 Key 的限额：只有错误壳的 msg、Retry-After 是 HTTP 日期（不认），也按限额归类
    let reply = json_reply(429, r#"{"code":429,"msg":"apikey_rate_limited"}"#)
        .header("retry-after", "Wed, 21 Oct 2026 07:28:00 GMT");
    let account = ftshare_outcome(reply.clone(), with_account_key).await;
    let notice = account.ftshare_limit.unwrap();
    assert_eq!(
        (notice.kind, notice.auth_mode, notice.retry_after_seconds),
        (
            FtshareLimitKind::QuotaLimit,
            FtshareAuthMode::AccountKey,
            None
        )
    );
    assert_eq!(
        account.result["warnings"],
        json!([
            "FTShare rejected this query because the user's FtAi account has used up its FTShare quota. Tell the user to check usage or upgrade the plan at https://ftai.chat/ftshare. Do not retry the same request or bypass data_query with shell commands or scripts."
        ])
    );

    let manual = ftshare_outcome(reply, |origin| {
        with_ftshare(
            &[("FTSHARE_API_KEY", "ftshare_sk_manual")],
            &FakeFtshareKey::new(origin, vec![Ok(Some("ftshare_sk_auto"))]),
        )
    })
    .await;
    assert_eq!(
        manual.ftshare_limit.unwrap().auth_mode,
        FtshareAuthMode::ManualKey
    );
    assert_eq!(
        manual.result["warnings"],
        json!([
            "FTShare rejected this query because the FTShare API key the user configured has used up its quota. Tell the user to upgrade the plan at https://ftai.chat/ftshare, or to switch to another key under Settings → Data sources → FTShare. Do not retry the same request or bypass data_query with shell commands or scripts."
        ])
    );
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

#[tokio::test]
async fn other_ftshare_responses_and_other_sources_are_not_limit_notices() {
    for reply in [
        json_reply(401, API_KEY_MALFORMED_BODY),
        json_reply(403, r#"{"code":403,"msg":"forbidden"}"#),
        Reply::new(403),
        Reply::text("application/json", QUOTES_BODY),
        json_reply(500, r#"{"code":500,"msg":"internal_error"}"#),
    ] {
        let status = reply.status;
        let outcome = ftshare_outcome(reply, |_| deps()).await;
        assert_eq!(outcome.ftshare_limit, None, "HTTP {status}");
        // 没命中时保留原有的可选凭据提示
        let warnings = outcome.result["warnings"].as_array().unwrap().clone();
        assert_eq!(warnings.len(), 1, "HTTP {status}");
        assert!(
            warnings[0]
                .as_str()
                .unwrap()
                .starts_with("credentials for `ftshare` are not configured"),
            "HTTP {status}"
        );
    }

    // 不是内置 FTShare 源的 429 不认，即使响应一模一样
    let server = serve(|_| anonymous_quota_reply()).await;
    let outcome = run_query(
        &with_base(&server.url, quotes_schema()).loaded,
        &item(json!({})),
        "demo",
        "quotes",
        &params(json!({ "code": "600519" })),
        &deps(),
    )
    .await
    .unwrap();
    assert_eq!(outcome.result["status"], 429);
    assert_eq!(outcome.ftshare_limit, None);
    assert_eq!(outcome.result["warnings"], json!([]));
}

// ── 二进制与图片响应 ──────────────────────────────────────────────────────────

/// 最小合法 1×1 PNG 字节，用于端到端验证图片落盘与内联图片附件。
fn tiny_png() -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC")
        .unwrap()
}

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
async fn png_response_saves_file_and_attaches_inline_image_for_vision_models() {
    let png = tiny_png();
    let expected = png.clone();
    let hash = "d2047e6eb2382ceb3ef9c1ba965a364aa0be67f5ee5cfc7697df6c940301305d";
    let server = serve(move |_| {
        Reply::new(200)
            .header("content-type", "image/png")
            .header(
                "content-disposition",
                &format!("attachment; filename=\"{hash}.png\""),
            )
            .body(&png)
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
        &item(json!({ "id": "l31zj3q1--kline_pattern_image" })),
        "ftshare",
        "l31zj3q1--kline_pattern_image",
        &params(json!({ "image_hash": hash })),
        &with_attachments(home.path(), Some(true)),
    )
    .await
    .unwrap();

    assert_eq!(outcome.result["ok"], true);
    assert_eq!(outcome.result["binary"], true);
    assert_eq!(outcome.result["content_type"], "image/png");
    assert_eq!(outcome.result["byte_size"], expected.len());
    assert_eq!(outcome.result["filename"], format!("{hash}.png"));
    assert_eq!(outcome.result["body_truncated"], false);
    assert!(outcome.result.get("body").is_none());
    assert_eq!(outcome.result["width"], 1);
    assert_eq!(outcome.result["height"], 1);
    assert_eq!(outcome.result["warnings"], json!([]));

    let saved_path = outcome.result["file_path"].as_str().unwrap();
    assert!(saved_path.ends_with(&format!("/{hash}.png")));
    assert_eq!(std::fs::read(saved_path).unwrap(), expected);

    let image = outcome
        .image
        .expect("vision model should receive inline ImageRef");
    assert_eq!(image.width, 1);
    assert_eq!(image.height, 1);

    let display = query_display(&outcome.result, &outcome.method);
    assert!(display.contains("[binary image/png,"));
    assert!(display.contains(&format!("{hash}.png")));
    assert!(display.contains("Dimensions: 1×1"));
    assert!(display.contains(&format!("Saved to: {saved_path}")));
}

#[tokio::test]
async fn png_response_saves_file_without_inline_image_when_model_rejects_images() {
    let png = tiny_png();
    let expected = png.clone();
    let server = serve(move |_| {
        Reply::new(200)
            .header("content-type", "image/png")
            .body(&png)
    })
    .await;
    let home = tempfile::tempdir().unwrap();
    let target = with_base(
        &server.url,
        mapping_schema(json!({
            "method": "GET",
            "path": "/v1/images/{id}",
            "pathParameters": ["id"],
        })),
    );
    let outcome = run_query(
        &target.loaded,
        &item(json!({})),
        "demo",
        "quotes",
        &params(json!({ "id": "chart-01" })),
        &with_attachments(home.path(), Some(false)),
    )
    .await
    .unwrap();

    assert_eq!(outcome.result["binary"], true);
    assert_eq!(outcome.result["filename"], "chart-01.png");
    assert!(outcome.image.is_none());
    let saved_path = outcome.result["file_path"].as_str().unwrap();
    assert_eq!(std::fs::read(saved_path).unwrap(), expected);
    assert_eq!(
        outcome.result["warnings"],
        json!([
            "inline image omitted because the current model does not accept images; the original image file is saved on disk"
        ])
    );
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

#[tokio::test]
async fn binary_response_without_attachment_store_warns_instead_of_corrupting_body() {
    let png = tiny_png();
    let server = serve(move |_| {
        Reply::new(200)
            .header("content-type", "image/png")
            .body(&png)
    })
    .await;
    let target = with_base(
        &server.url,
        mapping_schema(json!({ "method": "GET", "path": "/v1/chart.png" })),
    );
    let outcome = run_query(
        &target.loaded,
        &item(json!({})),
        "demo",
        "quotes",
        &params(json!({})),
        &deps(),
    )
    .await
    .unwrap();

    assert_eq!(outcome.result["binary"], true);
    assert!(outcome.result.get("body").is_none());
    assert!(outcome.result.get("file_path").is_none());
    assert_eq!(
        outcome.result["warnings"],
        json!(["binary response could not be saved because no attachment store is available"])
    );
}

//! MCP App 的元数据解析与资源校验，照 0.12 的 tests/mcp-app.test.ts（用例又翻译自旧版 `ftai-mcp/src/mcp_apps.rs`）。

use base64::Engine as _;
use ftai_plugin_mcp::app::{
    MCP_APP_MAX_RESOURCE_BYTES, MCP_APP_RESOURCE_TIMEOUT, McpAppCsp, McpAppResource,
    McpAppToolMeta, Visibility, parse_app_tool_meta, validate_app_resource,
};
use serde_json::{Value, json};

const MIME: &str = "text/html;profile=mcp-app";

fn text_resource(uri: &str, text: &str, meta: Option<Value>, mime: &str) -> Value {
    let mut content = json!({ "uri": uri, "mimeType": mime, "text": text });
    if let Some(meta) = meta {
        content["_meta"] = meta;
    }
    json!({ "contents": [content] })
}

fn validate(uri: &str, result: &Value) -> Result<McpAppResource, String> {
    validate_app_resource(uri, result, MCP_APP_MAX_RESOURCE_BYTES).map_err(|error| error.0)
}

fn meta(value: Value) -> Result<Option<McpAppToolMeta>, String> {
    parse_app_tool_meta(Some(&value)).map_err(|error| error.0)
}

#[test]
fn limits_are_5_mb_and_10_seconds() {
    assert_eq!(MCP_APP_MAX_RESOURCE_BYTES, 5 * 1024 * 1024);
    assert_eq!(MCP_APP_RESOURCE_TIMEOUT.as_millis(), 10_000);
}

#[test]
fn tool_metadata_accepts_the_spec_and_consistent_legacy_fields() {
    assert_eq!(
        meta(json!({
            "ui": { "resourceUri": "ui://weather/dashboard.html", "visibility": ["app", "model"] },
            "ui/resourceUri": "ui://weather/dashboard.html"
        }))
        .unwrap(),
        Some(McpAppToolMeta {
            resource_uri: Some("ui://weather/dashboard.html".into()),
            visibility: Some(vec![Visibility::Model, Visibility::App]),
        })
    );
    assert_eq!(
        meta(json!({ "openai/outputTemplate": "ui://weather/a.html" })).unwrap(),
        Some(McpAppToolMeta {
            resource_uri: Some("ui://weather/a.html".into()),
            visibility: None,
        })
    );
    assert_eq!(meta(json!({ "other": 1 })).unwrap(), None);
    assert_eq!(parse_app_tool_meta(None).unwrap(), None);
}

#[test]
fn conflicting_non_ui_and_unknown_visibility_metadata_is_rejected() {
    let cases = [
        (
            json!({ "ui": { "resourceUri": "ui://weather/a.html" }, "ui/resourceUri": "ui://weather/b.html" }),
            "conflicting resource URIs",
        ),
        (
            json!({ "ui": { "resourceUri": "https://example.com/app.html" } }),
            "resource URI is invalid",
        ),
        (
            json!({ "ui": { "resourceUri": "ui://user@weather/a.html" } }),
            "resource URI is invalid",
        ),
        (
            json!({ "ui": { "visibility": ["admin"] } }),
            "visibility `admin` is unsupported",
        ),
        (json!({ "ui": "x" }), "`ui` must be an object"),
    ];
    for (value, expected) in cases {
        let error = meta(value.clone()).unwrap_err();
        assert!(error.contains(expected), "{value}: {error}");
    }
}

#[test]
fn text_resources_normalize_and_sort_csp_origins_and_read_the_border_preference() {
    let uri = "ui://weather/dashboard.html";
    let resource = validate(
        uri,
        &text_resource(
            uri,
            "<html></html>",
            Some(json!({
                "ui": {
                    "csp": {
                        "connectDomains": ["wss://events.example.com", "https://api.example.com"],
                        "resourceDomains": ["https://*.cdn.example.com"]
                    },
                    "permissions": { "clipboardWrite": {} },
                    "domain": "app.example.com",
                    "prefersBorder": true
                }
            })),
            MIME,
        ),
    )
    .unwrap();
    assert_eq!(
        resource,
        McpAppResource {
            uri: uri.into(),
            html: "<html></html>".into(),
            csp: McpAppCsp {
                connect_domains: vec![
                    "https://api.example.com".into(),
                    "wss://events.example.com".into()
                ],
                resource_domains: vec!["https://*.cdn.example.com".into()],
                frame_domains: vec![],
                base_uri_domains: vec![],
            },
            prefers_border: Some(true),
        }
    );
}

#[test]
fn wildcards_in_connect_domains_from_the_official_map_example_are_accepted() {
    let uri = "ui://cesium-map/mcp-app.html";
    let resource = validate(
        uri,
        &text_resource(
            uri,
            "<html></html>",
            Some(json!({ "ui": { "csp": { "connectDomains": ["https://*.openstreetmap.org", "https://cesium.com", "https://*.cesium.com"] } } })),
            MIME,
        ),
    )
    .unwrap();
    assert_eq!(
        resource.csp.connect_domains,
        [
            "https://*.cesium.com",
            "https://*.openstreetmap.org",
            "https://cesium.com"
        ]
    );
}

#[test]
fn base64_html_is_accepted() {
    let html = "<html>你好</html>";
    let blob = base64::engine::general_purpose::STANDARD.encode(html);
    let result =
        json!({ "contents": [{ "uri": "ui://example/app.html", "mimeType": MIME, "blob": blob }] });
    assert_eq!(
        validate("ui://example/app.html", &result).unwrap().html,
        html
    );
}

#[test]
fn counts_empty_html_mime_size_uri_mismatch_and_encoding_are_rejected() {
    let uri = "ui://example/app.html";
    let blob = |data: &str| json!({ "contents": [{ "uri": uri, "mimeType": MIME, "blob": data }] });
    let invalid_utf8 = base64::engine::general_purpose::STANDARD.encode([0xff, 0xfe]);
    let cases = [
        (json!({ "contents": [] }), "exactly one content item, got 0"),
        (text_resource(uri, "  ", None, MIME), "must not be empty"),
        (text_resource(uri, "html", None, "text/html"), "MIME type"),
        (
            text_resource("ui://example/other.html", "html", None, MIME),
            "does not match",
        ),
        (blob("not base64!"), "not valid base64"),
        (blob(&invalid_utf8), "valid UTF-8"),
    ];
    for (result, expected) in cases {
        let error = validate(uri, &result).unwrap_err();
        assert!(error.contains(expected), "{result}: {error}");
    }
    let error = validate_app_resource(uri, &text_resource(uri, "four", None, MIME), 3).unwrap_err();
    assert!(error.0.contains("3-byte limit"), "{error}");
}

#[test]
fn unsafe_csp_origins_and_malformed_permissions_or_domains_are_rejected() {
    let uri = "ui://example/app.html";
    let cases = [
        (
            json!({ "csp": { "resourceDomains": ["javascript:alert(1)"] } }),
            "invalid origin",
        ),
        (
            json!({ "csp": { "connectDomains": ["https://api.example.com/path"] } }),
            "paths are not allowed",
        ),
        (
            json!({ "csp": { "connectDomains": ["https://api.example.com?"] } }),
            "query parameters are not allowed",
        ),
        (
            json!({ "csp": { "connectDomains": ["https://user@api.example.com"] } }),
            "credentials are not allowed",
        ),
        (
            json!({ "csp": { "resourceDomains": ["wss://cdn.example.com"] } }),
            "scheme is not allowed",
        ),
        (
            json!({ "csp": { "frameDomains": ["https://*.example.com"] } }),
            "wildcard subdomains are not allowed",
        ),
        (
            json!({ "permissions": { "camera": { "unexpected": true } } }),
            "permission `camera` must be an empty object",
        ),
        (
            json!({ "domain": "evil.com/path" }),
            "requested domain is invalid",
        ),
        (json!({ "prefersBorder": "yes" }), "prefersBorder"),
    ];
    for (ui, expected) in cases {
        let error = validate(
            uri,
            &text_resource(uri, "html", Some(json!({ "ui": ui })), MIME),
        )
        .unwrap_err();
        assert!(error.contains(expected), "{ui}: {error}");
    }
}

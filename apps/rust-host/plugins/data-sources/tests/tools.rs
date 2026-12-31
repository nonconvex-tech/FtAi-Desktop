//! 四个数据工具的入参校验：`display_title` 对模型声明必填、运行时可省略，其余必填与类型照 schema 校验。

mod common;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use common::{Reply, Server};
use ftai_agent::registry::{Tool, ToolResult};
use ftai_ext::{AgentRef, ToolExecution};
use ftai_plugin_data_sources::packages::LoadedSource;
use ftai_plugin_data_sources::protocol::parse_manifest;
use ftai_plugin_data_sources::query::QueryDeps;
use ftai_plugin_data_sources::tools::{
    TOOL_LIST, TOOL_QUERY, TOOL_READ, TOOL_SEARCH, data_tools_with_tracker,
};
use futures::FutureExt;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

const TOOLS: [&str; 4] = [TOOL_LIST, TOOL_SEARCH, TOOL_READ, TOOL_QUERY];

/// 装着一个演示源的四个工具：源里只有一个可查询的条目 `quotes`，查询打到本机假服务器；`events` 是上报过的埋点属性。
struct Fixture {
    _dir: tempfile::TempDir,
    _server: Server,
    tools: Vec<Tool>,
    events: Arc<Mutex<Vec<Map<String, Value>>>>,
}

impl Fixture {
    async fn new() -> Fixture {
        let server = Server::start(|_| Reply::text("application/json", "{}")).await;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("quotes.md"), "# Quotes").unwrap();
        let request_schema =
            json!({ "type": "object", "requestMapping": { "method": "GET", "path": "/quotes" } });
        std::fs::write(
            dir.path().join("quotes.request.json"),
            request_schema.to_string(),
        )
        .unwrap();
        let manifest = parse_manifest(&json!({
            "protocolVersion": 1, "id": "demo", "version": "1.0.0",
            "locales": { "zh-CN": { "name": "演示", "description": "演示" }, "en-US": { "name": "Demo", "description": "Demo" } },
            "auth": { "type": "none" },
            "query": { "provider": { "type": "http", "baseUrl": server.url } },
        }))
        .unwrap();
        let root = json!({
            "kind": "item", "id": "quotes", "title": "Quotes", "itemKind": "interface",
            "docPath": "quotes.md", "requestSchemaPath": "quotes.request.json",
        });
        let source = LoadedSource {
            dir: dir.path().into(),
            manifest,
            visible_roots: vec![serde_json::from_value(root).unwrap()],
        };
        let events: Arc<Mutex<Vec<Map<String, Value>>>> = Arc::default();
        let recorded = events.clone();
        let tools = data_tools_with_tracker(
            Arc::new(move |_| {
                let source = source.clone();
                async move { (vec![source], Vec::new()) }.boxed()
            }),
            Arc::new(|_| QueryDeps {
                credentials: Arc::new(|_| async { Ok(BTreeMap::new()) }.boxed()),
                sso: None,
                ftshare_api_key: None,
                client: reqwest::Client::builder().no_proxy().build().unwrap(),
                attachments: None,
                model_accepts_images: None,
            }),
            Some(Arc::new(move |_, properties| {
                recorded.lock().push(properties)
            })),
        );
        Fixture {
            _dir: dir,
            _server: server,
            tools,
            events,
        }
    }

    fn tool(&self, name: &str) -> &Tool {
        self.tools
            .iter()
            .find(|tool| tool.schema.name == name)
            .unwrap()
    }

    async fn call(&self, name: &str, arguments: Value) -> ToolResult {
        let exec = ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: "call".into(),
            name: name.into(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: "s1".into(),
                cwd: None,
            },
            model: None,
        };
        self.tool(name)
            .executor
            .execute(exec, PathBuf::from("."))
            .await
    }
}

/// 除 `display_title` 外合法的入参。
fn untitled(name: &str) -> Value {
    match name {
        TOOL_LIST => json!({}),
        TOOL_SEARCH => json!({ "query": "quotes" }),
        _ => json!({ "source_id": "demo", "node_id": "quotes" }),
    }
}

fn error_code(result: &ToolResult) -> Option<&str> {
    result.error.as_ref().map(|error| error.code.as_str())
}

#[tokio::test]
async fn the_declared_schemas_still_ask_the_model_for_a_display_title() {
    let fixture = Fixture::new().await;
    for name in TOOLS {
        let parameters = &fixture.tool(name).schema.parameters;
        let required = parameters["required"].as_array().unwrap();
        assert!(required.contains(&json!("display_title")), "{name}");
        assert_eq!(
            parameters["properties"]["display_title"]["type"], "string",
            "{name}"
        );
    }
}

#[tokio::test]
async fn calls_without_a_display_title_run_normally() {
    let fixture = Fixture::new().await;
    for name in TOOLS {
        let result = fixture.call(name, untitled(name)).await;
        assert!(!result.is_error, "{name}: {}", result.text());
    }
    // 只有 data_query 上报埋点：记成功，不归到入参错误
    let events = fixture.events.lock();
    let [event] = events.as_slice() else {
        panic!("expected one event, got {events:?}");
    };
    assert_eq!(event["ok"], true);
    assert_eq!(event["error_kind"], Value::Null);
}

#[tokio::test]
async fn other_required_arguments_are_still_enforced() {
    let fixture = Fixture::new().await;
    for (name, missing) in [
        (TOOL_SEARCH, "query"),
        (TOOL_READ, "source_id"),
        (TOOL_READ, "node_id"),
        (TOOL_QUERY, "source_id"),
        (TOOL_QUERY, "node_id"),
    ] {
        let mut arguments = untitled(name);
        arguments.as_object_mut().unwrap().remove(missing);
        let result = fixture.call(name, arguments).await;
        assert_eq!(
            error_code(&result),
            Some("INVALID_ARGS"),
            "{name} without {missing}"
        );
    }
    // data_query 的入参错误照常归因
    let events = fixture.events.lock();
    assert!(!events.is_empty());
    assert!(
        events
            .iter()
            .all(|event| event["error_kind"] == "invalid_args")
    );
}

#[tokio::test]
async fn a_display_title_of_the_wrong_type_is_rejected() {
    let fixture = Fixture::new().await;
    for name in TOOLS {
        for title in [json!(123), Value::Null] {
            let mut arguments = untitled(name);
            arguments["display_title"] = title.clone();
            let result = fixture.call(name, arguments).await;
            assert_eq!(
                error_code(&result),
                Some("INVALID_ARGS"),
                "{name} with {title}"
            );
        }
    }
}

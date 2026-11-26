//! 带界面的工具的结果随 `tool/result.meta` 落盘，照 0.12 的 tools.ts 的 `presentationMeta`：经真的一轮（本机的模型桩调工具）
//! 跑过 Agent 核心的事件与会话日志，界面实时收到的与从日志读回的是同一份。
//! - 调用成功、工具声明了 `ui.resourceUri`：meta 是 `McpAppResultMeta`，`result` 是服务器的完整结果（content、
//!   structuredContent、`_meta`），图片保留原始数据；模型看到的内容不变，structuredContent 与 `_meta` 不进模型。
//! - 调用失败、MCP 的 isError、没有界面声明的工具（含只给模型调的）不写 meta。
//! - 能力包自带的服务器记下所属的能力包。

mod support;

use ftai_plugin_mcp::pack::PackServers;
use ftai_session::SessionStore;
use serde_json::{Map, Value, json};
use support::gateway::{Gateway, gateway, run_turn, text_reply, tool_call};
use support::{Harness, Options, UI, fixture_bin, harness, stdio};

const PACK: &str = "demo@manual-1";

/// 带界面的工具（文本、图片、isError、调用失败）、只给模型调的、普通的工具，行为见 tests/fixture/server.rs。
fn app_spec() -> Value {
    let ui = json!({ "ui": { "resourceUri": UI } });
    let tool = |name: &str, meta: Option<&Value>| {
        let mut tool = json!({ "name": name, "inputSchema": { "type": "object" } });
        if let Some(meta) = meta {
            tool["_meta"] = meta.clone();
        }
        tool
    };
    json!({
        "tools": [
            tool("show-weather", Some(&ui)),
            tool("image", Some(&ui)),
            tool("fail", Some(&ui)),
            tool("crash", Some(&ui)),
            tool("model-only", Some(&json!({ "ui": { "visibility": ["model"] } }))),
            tool("greet", None),
        ]
    })
}

/// 在会话里跑一轮：模型调一次 `tool`，拿到结果后回一句话。返回界面实时收到的事件。这里的服务器都很小，工具不延迟加载
/// （见 tests/deferred.rs）。
async fn call_in_turn(
    h: &Harness,
    gateway: &Gateway,
    session_id: &str,
    call_id: &str,
    tool: &str,
    args: Value,
) -> Vec<Value> {
    run_turn(
        h,
        gateway,
        session_id,
        &format!("req-{call_id}"),
        &format!("call {tool}"),
        [tool_call(call_id, tool, args), text_reply("done")],
    )
    .await
}

/// 这一轮的 tool/result：界面实时收到的，与从会话日志读回的同一行（seq、类型、数据都相同）。
fn tool_result(h: &Harness, session_id: &str, live: &[Value], call_id: &str) -> Value {
    let pushed: Vec<&Value> = live
        .iter()
        .filter(|event| {
            event["type"] == "tool/result" && event["data"]["message"]["toolCallId"] == call_id
        })
        .collect();
    let [pushed] = pushed.as_slice() else {
        panic!("expected one tool/result for {call_id}: {pushed:?}")
    };
    let logged = SessionStore::new(h.dir.path())
        .read(session_id)
        .unwrap()
        .unwrap()
        .events;
    let stored: Vec<_> = logged
        .iter()
        .filter(|event| {
            event.kind == "tool/result" && event.data["message"]["toolCallId"] == call_id
        })
        .collect();
    let [stored] = stored.as_slice() else {
        panic!("expected one logged tool/result for {call_id}")
    };
    assert_eq!(
        (pushed["seq"].as_u64(), &pushed["data"]),
        (Some(stored.seq), &stored.data),
        "the live push and the log differ for {call_id}"
    );
    // 一次调用只记一条调用、一条用户输入：写 meta 不补发调用、不重复记录输入
    let count = |kind: &str, matches: &dyn Fn(&Value) -> bool| {
        logged
            .iter()
            .filter(|event| event.kind == kind && matches(&event.data))
            .count()
    };
    assert_eq!(count("tool/call", &|data| data["callId"] == call_id), 1);
    assert_eq!(
        count("user/message", &|data| data["source"]["kind"] == "user"),
        count("turn/start", &|_| true),
        "one user input per turn"
    );
    stored.data.clone()
}

/// 模型下一次请求里这次调用的工具消息。
fn model_saw(gateway: &Gateway, call_id: &str) -> Value {
    let requests = gateway.requests.lock().unwrap();
    requests
        .iter()
        .rev()
        .flat_map(|request| request["messages"].as_array().cloned().unwrap_or_default())
        .find(|message| message["role"] == "tool" && message["tool_call_id"] == call_id)
        .unwrap_or_else(|| panic!("the model never saw the result of {call_id}"))
}

fn weather_result() -> Value {
    json!({
        "content": [{ "type": "text", "text": "北京: 23°C" }],
        "structuredContent": { "city": "北京", "temperature": 23 },
        "_meta": { "fixture/viewOnly": "北京 的详细预报只给界面" }
    })
}

#[tokio::test]
async fn a_tool_with_a_ui_records_the_full_result_for_the_app_and_the_model_sees_only_text() {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "app": stdio(app_spec()) } })),
        ..Options::default()
    })
    .await;
    h.ready("app").await;
    let gateway = gateway(&h).await;
    let session = "app-session";

    // 文本：完整结果进 meta，模型只看到文本
    let live = call_in_turn(
        &h,
        &gateway,
        session,
        "call-weather",
        "mcp__app__show-weather",
        json!({ "city": "北京" }),
    )
    .await;
    let data = tool_result(&h, session, &live, "call-weather");
    assert_eq!(
        data["meta"],
        json!({
            "server": "app",
            "tool": "show-weather",
            "resourceUri": UI,
            "result": weather_result()
        })
    );
    assert_eq!(data["message"]["isError"], false);
    assert_eq!(
        data["message"]["content"],
        json!([{ "type": "text", "text": "北京: 23°C" }])
    );
    let seen = model_saw(&gateway, "call-weather");
    assert_eq!(seen["content"], "北京: 23°C");
    let requests = json!(*gateway.requests.lock().unwrap()).to_string();
    assert!(!requests.contains("temperature"), "{requests}");
    assert!(!requests.contains("viewOnly"), "{requests}");

    // 图片：meta 存服务器的原始结果（同 0.12 存校验过的原值，图片数据原样），模型看到的照旧是投影
    let live = call_in_turn(
        &h,
        &gateway,
        session,
        "call-image",
        "mcp__app__image",
        json!({}),
    )
    .await;
    let data = tool_result(&h, session, &live, "call-image");
    assert_eq!(
        data["meta"],
        json!({
            "server": "app",
            "tool": "image",
            "resourceUri": UI,
            "result": { "content": [
                { "type": "text", "text": "chart" },
                { "type": "image", "mimeType": "image/png", "data": "AQ==" }
            ] }
        })
    );
    assert_eq!(
        data["message"]["content"],
        json!([
            { "type": "text", "text": "chart" },
            { "type": "text", "text": "[image unavailable: image/png; no attachment store is mounted; raw image data remains available to programmatic callers]" }
        ])
    );
    assert!(
        !model_saw(&gateway, "call-image")
            .to_string()
            .contains("AQ==")
    );

    // 没有界面地址的工具（只给模型调的、普通的）不写 meta
    for (call_id, tool, text) in [
        ("call-model-only", "mcp__app__model-only", "model-only ok"),
        ("call-greet", "mcp__app__greet", "Hello, FtAi!"),
    ] {
        let live = call_in_turn(
            &h,
            &gateway,
            session,
            call_id,
            tool,
            json!({ "name": "FtAi" }),
        )
        .await;
        let data = tool_result(&h, session, &live, call_id);
        assert_eq!(data.get("meta"), None, "{tool}");
        assert_eq!(
            data["message"]["content"],
            json!([{ "type": "text", "text": text }])
        );
    }

    // MCP 的 isError 与调用失败（服务器退出）：记成失败的调用，不写 meta
    for (call_id, tool) in [
        ("call-fail", "mcp__app__fail"),
        ("call-crash", "mcp__app__crash"),
    ] {
        let live = call_in_turn(&h, &gateway, session, call_id, tool, json!({})).await;
        let data = tool_result(&h, session, &live, call_id);
        assert_eq!(data["message"]["isError"], true, "{tool}");
        assert_eq!(data.get("meta"), None, "{tool}");
    }
    let failed = SessionStore::new(h.dir.path())
        .read(session)
        .unwrap()
        .unwrap()
        .events
        .into_iter()
        .find(|event| {
            event.kind == "tool/result" && event.data["message"]["toolCallId"] == "call-fail"
        })
        .unwrap();
    assert_eq!(
        failed.data["message"]["content"],
        json!([{ "type": "text", "text": "Error: it failed" }])
    );
}

#[tokio::test]
async fn a_pack_server_records_its_pack_and_apps_still_reach_only_their_tools() {
    let mut h = harness(Options::default()).await;
    let root = h.dir.path().to_path_buf();
    let mut spec = app_spec();
    spec["tools"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "name": "refresh-weather", "inputSchema": { "type": "object" }, "_meta": { "ui": { "resourceUri": UI, "visibility": ["app"] } } }));
    let server = json!({
        "type": "stdio",
        "command": fixture_bin(),
        "args": [spec.to_string()],
        "cwd": "."
    });
    let servers: Map<String, Value> = [("weather".to_owned(), server)].into_iter().collect();
    h.mcp
        .set_packs(vec![PackServers {
            pack: PACK.into(),
            root,
            servers,
            enabled: true,
        }])
        .await;
    support::wait_until("pack server ready", || {
        h.has_tool("mcp__weather__show-weather")
    })
    .await;
    let gateway = gateway(&h).await;

    let live = call_in_turn(
        &h,
        &gateway,
        "pack-session",
        "call-weather",
        "mcp__weather__show-weather",
        json!({ "city": "北京" }),
    )
    .await;
    let data = tool_result(&h, "pack-session", &live, "call-weather");
    assert_eq!(
        data["meta"],
        json!({
            "server": "weather",
            "pack": PACK,
            "tool": "show-weather",
            "resourceUri": UI,
            "result": weather_result()
        })
    );
    // 只给 App 调的工具照旧不给模型、App 照旧调得到；只给模型调的照旧不给 App
    assert!(!h.has_tool("mcp__weather__refresh-weather"));
    assert!(h.has_tool("mcp__weather__model-only"));
    let refreshed = h
        .call(
            "callAppTool",
            json!({ "server": "weather", "tool": "refresh-weather", "args": { "city": "北京" } }),
        )
        .await;
    assert_eq!(
        refreshed.map(|result| result["structuredContent"]["temperature"].clone()),
        Ok(json!(25))
    );
    let denied = h
        .call(
            "callAppTool",
            json!({ "server": "weather", "tool": "model-only", "args": {} }),
        )
        .await
        .unwrap_err();
    assert_eq!(denied["code"], "ftai-mcp/app-tool-denied");
}

#[tokio::test]
async fn builtin_app_resources_read_from_memory_stay_out_of_server_list_and_retire_with_scope() {
    let mut h = harness(Options::default()).await;
    let uri = "ui://ftai-visualize/widget.html";
    let scope = h.app.context().child("visualize");
    h.mcp
        .register_builtin_app_resource(
            &scope,
            "ftai_visualize",
            uri,
            &json!({
                "contents": [{
                    "uri": uri,
                    "mimeType": "text/html;profile=mcp-app",
                    "text": "<!doctype html><html><body>widget</body></html>",
                    "_meta": {
                        "ui": {
                            "prefersBorder": false,
                            "csp": {
                                "resourceDomains": ["https://cdn.jsdelivr.net"],
                                "connectDomains": ["https://cdn.jsdelivr.net"]
                            }
                        }
                    }
                }]
            }),
        )
        .unwrap();

    // 不进服务器列表，也不允许调 App 工具，但 readAppResource 直接返回校验后的资源
    let servers = h.call("list", json!(null)).await.unwrap();
    assert_eq!(servers, json!([]));
    let resource = h
        .call(
            "readAppResource",
            json!({ "server": "ftai_visualize", "uri": uri }),
        )
        .await
        .unwrap();
    assert_eq!(resource["uri"], uri);
    assert_eq!(resource["prefersBorder"], false);
    assert_eq!(
        resource["csp"]["resourceDomains"],
        json!(["https://cdn.jsdelivr.net"])
    );

    // 登记所在作用域撤销后随即失效
    scope.dispose();
    let missing = h
        .call(
            "readAppResource",
            json!({ "server": "ftai_visualize", "uri": uri }),
        )
        .await
        .unwrap_err();
    assert_eq!(missing["code"], "ftai-mcp/server-not-found");
}

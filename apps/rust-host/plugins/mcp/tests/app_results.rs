//! 带界面的工具的结果随 `tool/result.meta` 落盘，照 0.12 的 tools.ts 的 `presentationMeta`：经真的一轮（本机的模型桩调工具）
//! 跑过 Agent 核心的事件与会话日志，界面实时收到的与从日志读回的是同一份。
//! - 调用成功、工具声明了 `ui.resourceUri`：meta 是 `McpAppResultMeta`，`result` 是服务器的完整结果（content、
//!   structuredContent、`_meta`），图片保留原始数据；模型看到的内容不变，structuredContent 与 `_meta` 不进模型。
//! - 调用失败、MCP 的 isError、没有界面声明的工具（含只给模型调的）不写 meta。
//! - 能力包自带的服务器记下所属的能力包。

mod support;

use serde_json::json;
use support::{Options, harness};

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

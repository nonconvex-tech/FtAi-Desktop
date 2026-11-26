//! 测试用的 MCP 服务器（JSON-RPC 的处理部分）：stdio 的测试二进制（stdio.rs）与进程内的 HTTP 服务器共用，照 0.12 的
//! tests/fixture-server.ts。行为由一份 JSON 规格给出：
//!
//! ```json
//! {
//!   "instructions": "…",
//!   "tools": [{ "name": "add", "description": "…", "inputSchema": { … }, "annotations": { … }, "_meta": { … } }],
//!   "resources": [ … ], "templates": [ … ], "contents": { "<uri>": [ … ] },
//!   "noTools": true,     // 握手时不声明 tools 能力
//!   "silent": true,      // 不回应握手
//!   "stderr": "…", "exit": 3,  // 起来就往 stderr 写这些、以这个码退出（只对 stdio）
//!   "log": "<路径>",      // 收到的每个请求追加一行 JSON
//!   "exitAfterMs": 100   // 起来后过这么久退出（只对 stdio）
//! }
//! ```
//!
//! 工具按名字有固定的行为：`add` 求和、`greet` 打招呼、`echo` 原样回参数、`fail` 回 isError、`crash` 退出进程、
//! `slow` 等 `ms` 毫秒、`change` 加一个工具 `added` 并发 `notifications/tools/list_changed`、`structured` 带结构化结果；
//! 其余回 `<名字> ok`。

#![allow(dead_code)]

use serde_json::{Value, json};

/// 处理一条消息的结果。
pub enum Action {
    /// 发出这些消息（应答与通知）。
    Send(Vec<Value>),
    /// 等这么久再发。
    Delay(u64, Vec<Value>),
    /// 退出进程（只对 stdio）。
    Exit(i32),
}

pub struct Fixture {
    spec: Value,
    tools: Vec<Value>,
    /// 客户端握手时声明的能力（`client-capabilities` 工具原样交回）。
    capabilities: Value,
}

fn text(text: impl Into<String>) -> Value {
    json!({ "content": [{ "type": "text", "text": text.into() }] })
}

/// 带界面的天气工具的结果（同 0.12 的 app-fixture-server.ts）：有结构化结果与只给界面的 `_meta`。
fn weather(city: &str, temperature: i64) -> Value {
    json!({
        "content": [{ "type": "text", "text": format!("{city}: {temperature}°C") }],
        "structuredContent": { "city": city, "temperature": temperature },
        "_meta": { "fixture/viewOnly": format!("{city} 的详细预报只给界面") }
    })
}

impl Fixture {
    pub fn new(spec: Value) -> Fixture {
        let tools = spec["tools"].as_array().cloned().unwrap_or_default();
        Fixture {
            spec,
            tools,
            capabilities: Value::Null,
        }
    }

    pub fn spec(&self) -> &Value {
        &self.spec
    }

    pub fn handle(&mut self, message: &Value) -> Action {
        if let Some(path) = self.spec["log"].as_str() {
            use std::io::Write;
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
            {
                let _ = writeln!(file, "{message}");
            }
        }
        let Some(method) = message["method"].as_str() else {
            return Action::Send(Vec::new());
        };
        let id = message.get("id").cloned();
        let Some(id) = id else {
            // 通知不回
            return Action::Send(Vec::new());
        };
        let reply = |result: Value| json!({ "jsonrpc": "2.0", "id": id, "result": result });
        let error = |code: i64, message: &str| json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } });
        let params = &message["params"];
        match method {
            "initialize" => {
                if self.spec["silent"] == true {
                    return Action::Send(Vec::new());
                }
                self.capabilities = params["capabilities"].clone();
                let mut capabilities = serde_json::Map::new();
                if self.spec["noResources"] != true {
                    capabilities.insert("resources".into(), json!({}));
                }
                if self.spec["noTools"] != true {
                    capabilities.insert("tools".into(), json!({ "listChanged": true }));
                }
                let capabilities = Value::Object(capabilities);
                let mut result = json!({
                    "protocolVersion": params["protocolVersion"],
                    "capabilities": capabilities,
                    "serverInfo": { "name": "fixture", "version": "1.0.0", "title": "Fixture" }
                });
                if let Some(instructions) = self.spec["instructions"].as_str() {
                    result["instructions"] = instructions.into();
                }
                Action::Send(vec![reply(result)])
            }
            "ping" => Action::Send(vec![reply(json!({}))]),
            "tools/list" => Action::Send(vec![reply(json!({ "tools": self.tools }))]),
            "tools/call" => self.call(params, reply),
            "resources/list" => Action::Send(vec![reply(page(
                &self.spec["resources"],
                "resources",
                params,
            ))]),
            "resources/templates/list" => Action::Send(vec![reply(page(
                &self.spec["templates"],
                "resourceTemplates",
                params,
            ))]),
            "resources/read" => {
                let uri = params["uri"].as_str().unwrap_or_default();
                match self.spec["contents"].get(uri) {
                    Some(contents) => Action::Send(vec![reply(json!({ "contents": contents }))]),
                    None => Action::Send(vec![error(-32002, "Resource not found")]),
                }
            }
            _ => Action::Send(vec![error(-32601, "Method not found")]),
        }
    }

    fn call(&mut self, params: &Value, reply: impl Fn(Value) -> Value) -> Action {
        let name = params["name"].as_str().unwrap_or_default();
        let args = &params["arguments"];
        let result = match name {
            "add" => text(
                (args["a"].as_f64().unwrap_or(0.0) + args["b"].as_f64().unwrap_or(0.0)).to_string(),
            ),
            "greet" => text(format!(
                "Hello, {}!",
                args["name"].as_str().unwrap_or_default()
            )),
            "echo" => text(args.to_string()),
            "image" => json!({
                "content": [
                    { "type": "text", "text": "chart" },
                    { "type": "image", "mimeType": "image/png", "data": "AQ==" }
                ]
            }),
            "fail" => {
                json!({ "content": [{ "type": "text", "text": "it failed" }], "isError": true })
            }
            "crash" => return Action::Exit(1),
            "slow" => {
                return Action::Delay(
                    args["ms"].as_u64().unwrap_or(1000),
                    vec![reply(text("done"))],
                );
            }
            "client-capabilities" => text(self.capabilities.to_string()),
            "show-weather" => weather(args["city"].as_str().unwrap_or_default(), 23),
            "refresh-weather" => weather(args["city"].as_str().unwrap_or_default(), 25),
            "structured" => json!({
                "content": [{ "type": "text", "text": "Observed window." }],
                "structuredContent": { "window": 7 }
            }),
            "change" => {
                self.tools
                    .push(json!({ "name": "added", "inputSchema": { "type": "object" } }));
                let changed =
                    json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" });
                return Action::Send(vec![changed, reply(text("changed"))]);
            }
            other => text(format!("{other} ok")),
        };
        Action::Send(vec![reply(result)])
    }
}

/// 两页的列表：没带游标时给第一项与游标 `next`，带了给其余的（测翻页）。只有一项时不分页。
fn page(items: &Value, field: &str, params: &Value) -> Value {
    let items = items.as_array().cloned().unwrap_or_default();
    if items.len() < 2 {
        return json!({ field: items });
    }
    match params["cursor"].as_str() {
        Some("next") => json!({ field: items[1..] }),
        _ => json!({ field: [items[0].clone()], "nextCursor": "next" }),
    }
}

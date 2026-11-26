//! 旧版的工具条目翻译成新版的原生工具调用（同 0.12 导入器的 `session-tools.ts`）。新界面按
//! 工具名认卡片，用原生的工具名，现有卡片直接可用，继续对话时模型看到的历史工具也与现在的一致。纯函数：图片由调用方先存进附件
//! 存储，这里按 data URL 查出存好的引用。
//!
//! 结果按新版的工具自己会写的样子写，导入的会话与新版的会话显示一致：
//! - 参数照搬旧条目的：新界面的卡片沿用旧版的组件，`read`、`web_fetch`、数据工具、浏览器工具读的都是旧的参数名；
//! - 命令同 bash 工具（Windows 上同 pwsh 工具，结果的写法相同）：非零退出不算出错，输出末尾标出退出码，没有输出的写
//!   `(no output)`；没有退出码的失败（没跑起来）才算出错；
//! - 失败同工具注册表的写法：工具抛出的错误写成 `Error: <原因>`；浏览器工具同 browser 插件，原因原样并带上它的错误标识；
//! - 旧条目没留下结果的（网页抓取的正文、文件改动）结果为空；联网搜索写一句结果没有保留：空结果会让继续对话的模型以为当时什么
//!   也没搜到；
//! - 用户拒绝的、没有结束的调用（这一轮被中断）按核心自己的写法：拒绝审批的结果，用户停止或说不清原因的记为已中止，应用重启的
//!   记为结果未知。
//!
//! 新版没有对应工具的条目（计划、审查模式、钩子提示等）不在这里翻译，由调用方写成 `plugin:ftai/legacy/<种类>` 记录。

use ftai_plugin_mcp::app::{McpAppResultMeta, McpAppToolResult};
use ftai_plugin_mcp::tools::public_tool_name;
use indexmap::IndexSet;
use serde_json::{Value, json};

use crate::legacy::js::str_of;

/// 由一次工具调用建出的子 agent 会话（会话一类先写好子会话）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildSession {
    pub id: String,
    pub created_at: u64,
    /// 子 agent 入口胶囊上的名字：旧版取 agent 路径的最后一段。
    pub label: String,
    /// 委派给它的任务：子会话的第一条用户消息。
    pub prompt: String,
}

/// 本机新版的命令工具（Windows 上是 pwsh）。旧数据与新版在同一台机器上，旧版在 Windows 上跑的也是 PowerShell 命令；写成本机的
/// 工具名，继续对话时模型不会去调一个这里没有的工具。
pub const NATIVE_COMMAND_TOOL: &str = if cfg!(windows) { "pwsh" } else { "bash" };

/// 没有结束的调用怎么收尾：这一轮是应用重启时中断的，还是被中止的（用户停止或说不清原因）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unfinished {
    Interrupted,
    Aborted,
}

/// 翻译一次调用要查的东西。
pub struct ToolContext<'a> {
    /// 旧版的命令写成哪个工具的调用。
    pub command_tool: &'a str,
    /// 存进附件存储的图片，按 data URL 查；存不进的没有。
    pub image: &'a dyn Fn(&str) -> Option<Value>,
    /// 子 agent 条目对应的子会话；子 thread 读不出时没有。
    pub child: &'a dyn Fn(&Value) -> Option<ChildSession>,
    pub unfinished: Unfinished,
    /// 旧版会把停止时仍在运行的命令收敛成 failed；仅在这一轮确实中断时恢复其中止语义。
    pub turn_stopped: bool,
}

/// 一次工具调用要写的内容：`tool-call` 块与 `tool/call` 用同一个名称与参数原文。
#[derive(Debug, Clone, PartialEq)]
pub struct ToolCallPlan {
    pub call_id: String,
    pub name: String,
    pub arguments: String,
    pub content: Vec<Value>,
    pub is_error: bool,
    pub error: Option<Value>,
    pub meta: Option<Value>,
    /// 委派子 agent 的调用：`tool/call` 与 `tool/result` 之间记下子会话。
    pub child: Option<ChildSession>,
    /// 旧条目记的耗时（毫秒），没有开始时间时用它算结束时间。
    pub duration_ms: Option<f64>,
}

/// 一次调用的结果。
struct Outcome {
    content: Vec<Value>,
    is_error: bool,
    error: Option<Value>,
}

impl Outcome {
    fn ok(content: Vec<Value>) -> Outcome {
        Outcome {
            content,
            is_error: false,
            error: None,
        }
    }

    fn failed(content: Vec<Value>) -> Outcome {
        Outcome {
            content,
            is_error: true,
            error: None,
        }
    }
}

/// 核心给中止的调用记的结果（工具注册表的 `toolAbortedResult`）。
const ABORTED_TEXT: &str = "Error: tool call aborted";
/// 核心给崩溃时没有结果的调用补记的结果。
const INTERRUPTED_TEXT: &str = "The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.";

fn text_blocks(text: Option<&str>) -> Vec<Value> {
    match text {
        Some(text) if !text.is_empty() => vec![json!({ "type": "text", "text": text })],
        _ => Vec::new(),
    }
}

/// 工具抛出的错误：写成 `Error: <原因>`。
fn error_blocks(reason: Option<&str>) -> Vec<Value> {
    match reason {
        Some(reason) if !reason.is_empty() => {
            vec![json!({ "type": "text", "text": format!("Error: {reason}") })]
        }
        _ => Vec::new(),
    }
}

/// 参数原文：旧条目存的是解析后的值，原样序列化（本来就是字符串的照搬，没有的写 `{}`）。
fn arguments_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        None | Some(Value::Null) => "{}".into(),
        Some(value) => value.to_string(),
    }
}

/// 模型接口的函数名只允许字母、数字、`_` 与 `-`（旧版的 `data.query` 在新版叫 `data_query`）；按 UTF-16 码元替换，同 0.12。
fn tool_name(name: &str) -> String {
    name.encode_utf16()
        .map(|unit| match u8::try_from(unit) {
            Ok(byte) if byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' => {
                char::from(byte)
            }
            _ => '_',
        })
        .collect()
}

/// 用户拒绝、没有结束的调用按核心的写法收尾；其余用这次调用的结果。
fn outcome_of(
    status: Option<&str>,
    name: &str,
    context: &ToolContext<'_>,
    result: Outcome,
) -> Outcome {
    match status {
        Some("inProgress") => {
            let (text, error) = match context.unfinished {
                Unfinished::Aborted => (
                    ABORTED_TEXT,
                    json!({ "name": "AbortError", "code": "ABORTED" }),
                ),
                Unfinished::Interrupted => (
                    INTERRUPTED_TEXT,
                    json!({ "name": "ToolOutcomeUnknownError", "code": "TOOL_OUTCOME_UNKNOWN" }),
                ),
            };
            Outcome {
                content: vec![json!({ "type": "text", "text": text })],
                is_error: true,
                error: Some(error),
            }
        }
        // 同工具注册表在用户拒绝审批时写的结果
        Some("declined") => Outcome::failed(vec![
            json!({ "type": "text", "text": format!("Error: the user rejected tool \"{name}\"") }),
        ]),
        _ => result,
    }
}

/// 跑完了的命令给模型的结果，同 bash 工具：输出（没有时为 `(no output)`），非零退出另起一行标出退出码。
fn command_result(output: &str, exit_code: Option<f64>) -> String {
    let body = if output.is_empty() {
        "(no output)"
    } else {
        output
    };
    match exit_code {
        None => body.to_owned(),
        Some(code) if code == 0.0 => body.to_owned(),
        Some(code) => {
            let separator = if body.ends_with('\n') { "" } else { "\n" };
            format!(
                "{body}{separator}[exit code: {}]",
                crate::legacy::js::number(code)
            )
        }
    }
}

/// 旧的命令执行：输出取界面显示的那份（新旧两个字段，新的优先）。有退出码说明命令跑完了，非零退出也不算出错（同新版）。
fn command_call(item: &Value, context: &ToolContext<'_>) -> (String, String, Outcome) {
    let output = str_of(item, "aggregatedOutput")
        .or_else(|| str_of(item, "output"))
        .unwrap_or("");
    let exit_code = item.get("exitCode").and_then(Value::as_f64);
    let status = str_of(item, "status");
    let ran = exit_code.is_some() || status == Some("completed");
    let result = if ran {
        Outcome::ok(vec![
            json!({ "type": "text", "text": command_result(output, exit_code) }),
        ])
    } else {
        Outcome::failed(error_blocks(Some(output)))
    };
    let name = context.command_tool.to_owned();
    // command 是旧 Rust 的 shell 调用展示串；commandActions 保留了真正的脚本，不能把展示串拿去当下一次调用的范例。多个 action
    // 可能是同一脚本的分类结果，仅在它们给出同一份正文时采用，不拼接或猜测丢失的命令
    let commands: IndexSet<&str> = item
        .get("commandActions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|action| str_of(action, "command"))
        .collect();
    let command = if commands.len() == 1 {
        commands[0].to_owned()
    } else {
        str_of(item, "command").unwrap_or("").to_owned()
    };
    let stopped = context.turn_stopped && !ran && status == Some("failed") && output.is_empty();
    let arguments = json!({ "command": command, "description": command }).to_string();
    let outcome = outcome_of(
        if stopped { Some("inProgress") } else { status },
        &name,
        context,
        result,
    );
    (name, arguments, outcome)
}

fn generic_call(item: &Value, context: &ToolContext<'_>) -> (String, String, Outcome) {
    let name = tool_name(str_of(item, "tool").unwrap_or("unknown"));
    let error = item
        .get("error")
        .filter(|error| error.is_object())
        .and_then(|error| str_of(error, "message"));
    let result = if str_of(item, "status") == Some("failed") {
        Outcome::failed(error_blocks(error.or_else(|| str_of(item, "output"))))
    } else {
        Outcome::ok(text_blocks(str_of(item, "output")))
    };
    let outcome = outcome_of(str_of(item, "status"), &name, context, result);
    (name, arguments_text(item.get("arguments")), outcome)
}

/// 动态工具（浏览器、能力清单等）：新版的工具名不带旧的命名空间；结果的各段原样，截图换成存好的附件。
fn dynamic_call(item: &Value, context: &ToolContext<'_>) -> (String, String, Outcome) {
    let name = tool_name(str_of(item, "tool").unwrap_or("unknown"));
    let mut content = Vec::new();
    for part in item
        .get("contentItems")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if !part.is_object() {
            continue;
        }
        let kind = str_of(part, "type");
        if kind == Some("inputText")
            && let Some(text) = str_of(part, "text")
        {
            content.push(json!({ "type": "text", "text": text }));
        }
        if kind == Some("inputImage")
            && let Some(attachment) = str_of(part, "imageUrl").and_then(|url| (context.image)(url))
        {
            content.push(json!({ "type": "image", "attachment": attachment }));
        }
    }
    let failed = item.get("success") == Some(&Value::Bool(false))
        || str_of(item, "status") == Some("failed");
    let result = if !failed {
        Outcome::ok(content)
    } else if name.starts_with("browser_") {
        // browser 插件的失败（`BrowserToolFailure`）：原因原样，不加 `Error: `
        Outcome {
            content,
            is_error: true,
            error: Some(json!({ "name": "BrowserToolFailure", "code": "FTAI_BROWSER_FAILED" })),
        }
    } else {
        let reason: Vec<&str> = content
            .iter()
            .filter_map(|block| str_of(block, "text"))
            .collect();
        Outcome::failed(error_blocks(Some(&reason.join("\n"))))
    };
    let outcome = outcome_of(str_of(item, "status"), &name, context, result);
    (name, arguments_text(item.get("arguments")), outcome)
}

/// MCP：结果里的文字合成一段（同新版）。带界面的（MCP App）成功调用在 `meta` 里写下新版 MCP App 的格式，新界面据此显示 App。
fn mcp_call(item: &Value, context: &ToolContext<'_>) -> (String, String, Outcome, Option<Value>) {
    let server = str_of(item, "server").unwrap_or("");
    let tool = str_of(item, "tool").unwrap_or("");
    let name = public_tool_name(server, tool);
    let result = item.get("result").filter(|result| result.is_object());
    let parts: Vec<Value> = result
        .and_then(|result| result.get("content"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let texts: Vec<&str> = parts
        .iter()
        .filter(|part| str_of(part, "type") == Some("text"))
        .filter_map(|part| str_of(part, "text"))
        .collect();
    let error = item
        .get("error")
        .filter(|error| error.is_object())
        .and_then(|error| str_of(error, "message"));
    let joined = texts.join("\n");
    let text = if texts.is_empty() {
        error
    } else {
        Some(joined.as_str())
    };
    // 结果标了 isError 的，新版把文字当作错误抛出
    let failed = str_of(item, "status") == Some("failed")
        || result.and_then(|result| result.get("isError")) == Some(&Value::Bool(true));
    let base = if failed {
        Outcome::failed(error_blocks(text))
    } else {
        Outcome::ok(text_blocks(text))
    };
    let outcome = outcome_of(str_of(item, "status"), &name, context, base);
    let app = match (str_of(item, "mcpAppResourceUri"), result) {
        (Some(resource_uri), Some(result)) if !outcome.is_error => {
            let app = McpAppResultMeta {
                server: server.into(),
                pack: str_of(item, "pluginId")
                    .filter(|pack| !pack.is_empty())
                    .map(str::to_owned),
                tool: tool.into(),
                resource_uri: resource_uri.into(),
                result: McpAppToolResult {
                    content: parts,
                    structured_content: result
                        .get("structuredContent")
                        .filter(|value| !value.is_null())
                        .cloned(),
                    is_error: None,
                    meta: result.get("_meta").and_then(Value::as_object).cloned(),
                },
            };
            Some(json!(app))
        }
        _ => None,
    };
    (name, arguments_text(item.get("arguments")), outcome, app)
}

/// 旧版没留下的搜索结果给模型的说明。搜索卡片只显示查询词，界面上看不到这句。
const SEARCH_RESULTS_NOT_KEPT: &str =
    "The search ran, but its results were not kept by the previous version of the app.";

/// 联网搜索：旧条目只有查询词，没有结果。
fn web_search_call(item: &Value, context: &ToolContext<'_>) -> (String, String, Outcome) {
    let action = item.get("action").filter(|action| action.is_object());
    let listed: Vec<&str> = action
        .and_then(|action| action.get("queries"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|query| !query.is_empty())
        .collect();
    let single = action
        .and_then(|action| str_of(action, "query"))
        .filter(|query| !query.is_empty())
        .or_else(|| str_of(item, "query").filter(|query| !query.is_empty()));
    let queries: Vec<&str> = if !listed.is_empty() {
        listed
    } else {
        single.into_iter().collect()
    };
    let result = if str_of(item, "status") == Some("failed") {
        Outcome::failed(Vec::new())
    } else {
        Outcome::ok(text_blocks(Some(SEARCH_RESULTS_NOT_KEPT)))
    };
    let outcome = outcome_of(str_of(item, "status"), "web_search", context, result);
    (
        "web_search".into(),
        json!({ "queries": queries }).to_string(),
        outcome,
    )
}

/// 文件改动：新版没有补丁工具，参数照搬旧条目的改动列表，改了哪些文件由这一轮的改动卡展示。
fn patch_call(item: &Value, context: &ToolContext<'_>) -> (String, String, Outcome) {
    let changes = item
        .get("changes")
        .filter(|changes| !changes.is_null())
        .cloned()
        .unwrap_or_else(|| json!([]));
    let result = Outcome {
        content: Vec::new(),
        is_error: str_of(item, "status") == Some("failed"),
        error: None,
    };
    let outcome = outcome_of(str_of(item, "status"), "apply_patch", context, result);
    (
        "apply_patch".into(),
        json!({ "changes": changes }).to_string(),
        outcome,
    )
}

/// 翻译一个旧的工具条目；新版没有对应工具时为 None（由调用方写成旧内容记录）。
pub fn tool_call_of(item: &Value, context: &ToolContext<'_>) -> Option<ToolCallPlan> {
    let duration_ms = item
        .get("durationMs")
        .and_then(Value::as_f64)
        .filter(|duration| duration.is_finite() && *duration >= 0.0);
    let (name, arguments, outcome, meta, child) = match str_of(item, "type")? {
        "commandExecution" => {
            let (name, arguments, outcome) = command_call(item, context);
            (name, arguments, outcome, None, None)
        }
        "toolCall" => {
            let (name, arguments, outcome) = generic_call(item, context);
            (name, arguments, outcome, None, None)
        }
        "dynamicToolCall" => {
            let (name, arguments, outcome) = dynamic_call(item, context);
            (name, arguments, outcome, None, None)
        }
        "mcpToolCall" => {
            let (name, arguments, outcome, meta) = mcp_call(item, context);
            (name, arguments, outcome, meta, None)
        }
        "webSearch" => {
            let (name, arguments, outcome) = web_search_call(item, context);
            (name, arguments, outcome, None, None)
        }
        "fileChange" => {
            let (name, arguments, outcome) = patch_call(item, context);
            (name, arguments, outcome, None, None)
        }
        // 委派子 agent：写成新版的 `subagent` 工具（参数是委派的描述与任务，结果同 subagent 工具的）
        "subAgentActivity" if str_of(item, "kind") == Some("started") => {
            let child = (context.child)(item)?;
            let arguments =
                json!({ "description": child.label, "prompt": child.prompt }).to_string();
            let outcome = Outcome::ok(vec![
                json!({ "type": "text", "text": format!("started subagent {}", child.id) }),
            ]);
            ("subagent".into(), arguments, outcome, None, Some(child))
        }
        _ => return None,
    };
    Some(ToolCallPlan {
        call_id: str_of(item, "id").unwrap_or("").to_owned(),
        name,
        arguments,
        content: outcome.content,
        is_error: outcome.is_error,
        error: outcome.error,
        meta,
        child,
        duration_ms,
    })
}

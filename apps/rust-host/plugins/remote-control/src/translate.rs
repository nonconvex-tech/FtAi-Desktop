//! 会话事件 → 手机端认的 app-server v2 通知与条目，照 0.12 的 translate.ts（只翻小程序用到的那部分，见 ftai-mini 的
//! `services/remoteControl.ts`）。
//!
//! - 对手机的协议是固定的外部契约，界面的翻译是会继续变的内部模型，所以这里单独写一份，不复用界面的。
//! - 只认用户亲自发出的消息。`bash` / `pwsh` 是命令，`write` / `edit` 是文件改动，`web_search` 是网页搜索，
//!   `mcp__<服务器>__<工具>` 是 MCP 工具，其余是普通工具；向用户提问（`ask_user_question`）以提问卡片呈现，不算步骤。
//! - 回复正文边生成边推（助手流的 `text-delta`），落盘时补发流里没覆盖到的尾部。
//!
//! 与 0.12 的差别：Rust 核心的流式增量由轮次直接发出，会话事件经每个会话的分发任务排队发出，增量可能先于它所在那一轮的
//! `turn/start` 到达。这样的增量先攒着，`turn/start` 到了再一并推出（0.12 里事件与增量在同一条线上按序到达，不会这样）。

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::{Map, Value, json};

pub const COMMAND_TOOLS: [&str; 2] = ["bash", "pwsh"];
pub const FILE_TOOLS: [&str; 2] = ["write", "edit"];
pub const ASK_USER_TOOL: &str = "ask_user_question";
const WEB_SEARCH_TOOL: &str = "web_search";
const MCP_PREFIX: &str = "mcp__";
const CODE_MODE_TOOLS: [&str; 2] = ["exec", "run_code"];
const CODE_MODE_SUB_CALL: &str = "plugin:code-mode/sub-call";
const CODE_MODE_SUB_RESULT: &str = "plugin:code-mode/sub-result";
const CALL_VIEW: &str = "plugin:tool-view/call";

/// 一次工具调用：工具名与模型给出的参数原文。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCall {
    pub name: String,
    pub args: String,
    /// 给用户看的工具名（中文），工具自己给了才有：跨端工具的函数名用户认不出。
    pub title: Option<String>,
}

/// 工具调用的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolOutcome {
    pub output: String,
    pub failed: bool,
}

/// `thread/read` 里的一轮。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Turn {
    pub id: String,
    pub status: &'static str,
    pub error: Value,
    pub items: Vec<Value>,
}

/// 推给手机的一条通知：方法名与参数。
pub type Notification = (&'static str, Value);

/// 手机端的 turn id：轮次只在会话内唯一，加上会话 id（与界面一致）。
pub fn turn_id_of(session_id: &str, turn: u64) -> String {
    format!("{session_id}:{turn}")
}

/// 内容块里某一类（`text`、`reasoning`）的文字连起来。
fn text_of(content: &Value, kind: &str) -> String {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == kind)
        .filter_map(|block| block["text"].as_str())
        .collect()
}

fn parse_args(raw: &str) -> Map<String, Value> {
    match serde_json::from_str(raw) {
        Ok(Value::Object(args)) => args,
        _ => Map::new(),
    }
}

fn string_field<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

/// 命令行取自参数里的 `command`，认不出时用参数原文。
pub fn command_of(call: &ToolCall) -> String {
    string_field(&parse_args(&call.args), "command")
        .unwrap_or(&call.args)
        .to_owned()
}

fn lines(prefix: &str, text: &str) -> String {
    text.split('\n')
        .map(|line| format!("{prefix}{line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 写文件工具改动的文件：路径取 `file_path`；改动内容按参数拼成简单的 diff（edit 为删去的与写入的片段，write 为整份内容），
/// 手机端展开步骤时看。
pub fn file_changes_of(call: &ToolCall) -> Vec<(String, String)> {
    let args = parse_args(&call.args);
    let Some(path) = string_field(&args, "file_path") else {
        return Vec::new();
    };
    let diff = if call.name == "edit" {
        format!(
            "{}\n{}",
            lines("-", string_field(&args, "old_string").unwrap_or("")),
            lines("+", string_field(&args, "new_string").unwrap_or(""))
        )
    } else {
        lines("+", string_field(&args, "content").unwrap_or(""))
    };
    vec![(path.to_owned(), diff)]
}

/// `mcp__<服务器>__<工具>` 拆成服务器与工具；服务器名里不含 `__`（见 mcp 插件的工具名）。
pub(crate) fn mcp_tool_of(name: &str) -> Option<(&str, &str)> {
    let rest = name.strip_prefix(MCP_PREFIX)?;
    match rest.find("__") {
        Some(split) if split > 0 => Some((&rest[..split], &rest[split + 2..])),
        _ => None,
    }
}

/// 剥掉浏览器 / 电脑操控给模型加的最外层不可信边界 `<external_<source>:<hex16+>>\n...\n</external_<source>:<hex16+>>`，
/// 并把 `<browser__truncated />` 换成可读提示。
fn unwrap_external_boundary(text: &str) -> &str {
    let Some(rest) = text.strip_prefix("<external_") else {
        return text;
    };
    let Some(gt) = rest.find('>') else {
        return text;
    };
    let label = &rest[..gt];
    let Some((source, nonce)) = label.split_once(':') else {
        return text;
    };
    let valid_source = !source.is_empty()
        && source
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    let valid_nonce = nonce.len() >= 16 && nonce.bytes().all(|byte| byte.is_ascii_hexdigit());
    if !valid_source || !valid_nonce {
        return text;
    }
    let after_open = &rest[gt + 1..];
    let body_with_close = after_open.strip_prefix('\n').unwrap_or(after_open);
    let close_tag = format!("</external_{label}>");
    let Some(body) = body_with_close.strip_suffix(&close_tag) else {
        return text;
    };
    body.strip_suffix('\n').unwrap_or(body)
}

/// 把 `<tag>inner</tag>` 替换成可读文本；标签不存在时原样返回。
fn replace_simple_tag(input: &str, tag: &str, format_inner: impl Fn(&str) -> String) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find(&open) {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + open.len()..];
        if let Some(end) = after_open.find(&close) {
            let inner = after_open[..end].trim();
            out.push_str(&format_inner(inner));
            rest = &after_open[end + close.len()..];
        } else {
            out.push_str(&open);
            rest = after_open;
        }
    }
    out.push_str(rest);
    out
}

fn clean_tool_text(text: &str) -> String {
    let mut cleaned = unwrap_external_boundary(text).to_owned();
    if cleaned.contains("<browser__document__") {
        cleaned = replace_simple_tag(&cleaned, "browser__document__url", |url| {
            if url.is_empty() {
                String::new()
            } else {
                format!("网址：{url}")
            }
        });
        cleaned = replace_simple_tag(&cleaned, "browser__document__title", |title| {
            if title.is_empty() {
                String::new()
            } else {
                format!("标题：{title}")
            }
        });
        cleaned = replace_simple_tag(&cleaned, "browser__document__content", |body| {
            body.to_owned()
        });
    }
    if cleaned.contains("<browser__truncated />") {
        cleaned = cleaned.replace("<browser__truncated />", "…（页面内容过长已截断）");
    }
    if cleaned.contains("<browser__redacted_form_control />") {
        cleaned = cleaned.replace("<browser__redacted_form_control />", "[已脱敏表单控件]");
    }
    cleaned = unwrap_fs_xml(&cleaned);
    cleaned.trim().to_owned()
}

/// 剥掉内置文件读取工具（`read` / `read_image`）给模型看的外层 `<path>...<type>...<content>...</content>` XML 包装，
/// 只保留可读正文（即使结果被截断丢失闭合 `</content>` 也能干净剥离）。
fn unwrap_fs_xml(text: &str) -> String {
    let trimmed = text.trim();
    if !trimmed.starts_with("<path>") {
        return text.to_owned();
    }
    let Some(after_path) = trimmed.find("</path>").map(|idx| &trimmed[idx + 7..]) else {
        return text.to_owned();
    };
    let after_path = after_path.trim_start();
    let after_type = if after_path.starts_with("<type>") {
        match after_path.find("</type>") {
            Some(idx) => after_path[idx + 7..].trim_start(),
            None => return text.to_owned(),
        }
    } else {
        after_path
    };
    let Some(body) = after_type.strip_prefix("<content>") else {
        return text.to_owned();
    };
    let body = body
        .strip_prefix("\r\n")
        .or_else(|| body.strip_prefix('\n'))
        .unwrap_or(body);
    let body = body.trim_end();
    let body = body.strip_suffix("</content>").unwrap_or(body);
    body.trim().to_owned()
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn file_basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn short_url_host(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_scheme = trimmed.split_once("://").map_or(trimmed, |(_, rest)| rest);
    without_scheme
        .split(['/', '?', '#'])
        .next()
        .filter(|host| !host.is_empty())
        .unwrap_or(trimmed)
        .to_owned()
}

fn short_app_name(bundle_id: &str) -> &str {
    bundle_id.rsplit('.').next().unwrap_or(bundle_id)
}

fn browser_action_title(name: &str, args: &Map<String, Value>) -> String {
    let label = match name {
        "browser_open" => "打开网页",
        "browser_navigate" => "跳转网页",
        "browser_reload" => "刷新网页",
        "browser_snapshot" => "获取页面结构",
        "browser_read" => "读取网页",
        "browser_screenshot" => "网页截图",
        "browser_click" => "网页点击",
        "browser_hover" => "网页悬停",
        "browser_fill" => "网页填表",
        "browser_type" => "网页输入",
        "browser_select" => "网页选择",
        "browser_upload" => "网页上传",
        "browser_press" => "网页按键",
        "browser_scroll" => "网页滚动",
        "browser_drag" => "网页拖拽",
        "browser_wait" => "等待网页",
        "browser_tabs" => "查看浏览器标签页",
        "browser_close" => "关闭网页",
        "browser_dialog" => "处理网页弹窗",
        _ => "使用浏览器",
    };
    if let Some(url) = string_field(args, "url") {
        let host = short_url_host(url);
        if !host.is_empty() {
            return format!("{label} · {host}");
        }
    }
    label.to_owned()
}

fn computer_action_title(name: &str, args: &Map<String, Value>) -> String {
    let label = match name {
        "computer_list_apps" => "列出已运行应用",
        "computer_list_windows" => "列出应用窗口",
        "computer_get_app_state" => "查看应用状态",
        "computer_find" => "查找界面元素",
        "computer_restore_window" => "恢复应用窗口",
        "computer_click" => "点击画面",
        "computer_type_text" => "输入文本",
        "computer_press_key" => "按键",
        "computer_set_value" => "设置控件值",
        "computer_perform_action" => "执行界面动作",
        "computer_menu" => "点击菜单",
        "computer_scroll" => "滚动画面",
        "computer_paste" => "粘贴内容",
        "computer_hover" => "悬停画面",
        "computer_drag" => "拖拽画面",
        _ => "电脑操控",
    };
    if let Some(bundle_id) = string_field(args, "bundle_id") {
        let app = short_app_name(bundle_id);
        if !app.is_empty() {
            return format!("{label} · {app}");
        }
    }
    label.to_owned()
}

fn format_structured_json_output(name: &str, text: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(text).ok()?;
    let obj = parsed.as_object()?;
    let status = obj.get("status").and_then(Value::as_str);

    if name == "browser_screenshot" && status == Some("ok") {
        let dims = match (
            obj.get("width").and_then(Value::as_u64),
            obj.get("height").and_then(Value::as_u64),
        ) {
            (Some(w), Some(h)) => format!("（{w}×{h}，截图仅在桌面端查看）"),
            _ => "（截图仅在桌面端查看）".to_owned(),
        };
        return Some(format!("已完成网页截图{dims}"));
    }

    if name == "send_file" && status == Some("ok") {
        let files = obj.get("files").and_then(Value::as_array)?;
        let lines: Vec<String> = files
            .iter()
            .filter_map(|file| {
                let path = file.get("path").and_then(Value::as_str)?;
                let size = file
                    .get("size")
                    .and_then(Value::as_u64)
                    .map(|bytes| format!(" ({})", format_bytes(bytes)))
                    .unwrap_or_default();
                Some(format!("- {}{size}", file_basename(path)))
            })
            .collect();
        if !lines.is_empty() {
            return Some(format!(
                "已在桌面端发送以下文件（请在桌面端打开）：\n{}",
                lines.join("\n")
            ));
        }
    }

    if name.starts_with("browser_") {
        if let Some(tabs) = obj.get("tabs").and_then(Value::as_array) {
            let lines: Vec<String> = tabs
                .iter()
                .filter_map(|tab| {
                    let title = tab
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    let url = tab.get("url").and_then(Value::as_str).unwrap_or("").trim();
                    match (title.is_empty(), url.is_empty()) {
                        (true, true) => None,
                        (false, true) => Some(format!("- {title}")),
                        (true, false) => Some(format!("- {url}")),
                        (false, false) => Some(format!("- {title} ({url})")),
                    }
                })
                .collect();
            if !lines.is_empty() {
                return Some(lines.join("\n"));
            }
        }
        if let Some(url) = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let mut lines = Vec::new();
            if let Some(title) = obj
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                lines.push(format!("标题：{title}"));
            }
            let status_suffix = obj
                .get("httpStatus")
                .and_then(Value::as_u64)
                .map(|code| format!(" (HTTP {code})"))
                .unwrap_or_default();
            lines.push(format!("网址：{url}{status_suffix}"));
            return Some(lines.join("\n"));
        }
    }

    if matches!(status, Some("error" | "declined" | "not_closed")) {
        let mut lines = Vec::new();
        if status == Some("not_closed") {
            lines.push("网页触发了原生确认弹窗，需在桌面端窗口处理。".to_owned());
            if let Some(dialog) = obj.get("dialog").and_then(Value::as_str) {
                lines.push(clean_tool_text(dialog));
            }
            return Some(lines.join("\n"));
        }
        if let Some(code) = obj.get("code").and_then(Value::as_str) {
            lines.push(format!("错误：{code}"));
        } else if status == Some("declined") {
            lines.push("操作未获允许".to_owned());
        }
        for key in ["message", "reason", "hint", "nextStep"] {
            if let Some(val) = obj.get(key).and_then(Value::as_str)
                && !val.trim().is_empty()
            {
                lines.push(clean_tool_text(val.trim()));
            }
        }
        if !lines.is_empty() {
            return Some(lines.join("\n"));
        }
    }

    None
}

fn format_special_output(
    name: &str,
    args: &Map<String, Value>,
    outcome: Option<&ToolOutcome>,
) -> Option<String> {
    let outcome = outcome?;
    if name == "show_widget" && !outcome.failed {
        let title = string_field(args, "title").unwrap_or("内联可视化");
        return Some(format!(
            "该交互可视化「{title}」仅在桌面端内联渲染，小程序暂不支持画布展示，请在桌面端查看。"
        ));
    }
    if name == "visualize_read_guide" && !outcome.failed {
        return Some("已加载桌面端可视化规范".to_owned());
    }
    if name == "present" && !outcome.failed {
        let lines: Vec<String> = outcome
            .output
            .lines()
            .filter_map(|line| line.strip_prefix("Presented "))
            .map(|path| format!("- {}", file_basename(path.trim())))
            .collect();
        if !lines.is_empty() {
            return Some(format!(
                "已在桌面端交付文件（请在桌面端打开）：\n{}",
                lines.join("\n")
            ));
        }
    }
    if let Some(formatted) = format_structured_json_output(name, &outcome.output) {
        return Some(formatted);
    }
    Some(outcome.output.clone())
}

/// 工具调用在手机端的条目；向用户提问不算步骤，返回 None。`outcome` 为 None 表示还在运行。
pub fn tool_item(
    call_id: &str,
    call: &ToolCall,
    outcome: Option<&ToolOutcome>,
    cwd: &str,
) -> Option<Value> {
    tool_item_with_meta(call_id, call, outcome, cwd, false)
}

pub(crate) fn tool_item_with_meta(
    call_id: &str,
    call: &ToolCall,
    outcome: Option<&ToolOutcome>,
    cwd: &str,
    has_ui: bool,
) -> Option<Value> {
    if call.name == ASK_USER_TOOL {
        return None;
    }
    // Code Mode 编排壳（exec / 历史 run_code）未失败时对手机端隐去，仅内部子调用按原生工具呈现；失败时才透出报错卡片。
    if CODE_MODE_TOOLS.contains(&call.name.as_str()) && !outcome.is_some_and(|o| o.failed) {
        return None;
    }
    let status = match outcome {
        None => "inProgress",
        Some(outcome) if outcome.failed => "failed",
        Some(_) => "completed",
    };
    let output = outcome.map(|outcome| outcome.output.clone());
    if COMMAND_TOOLS.contains(&call.name.as_str()) {
        return Some(json!({
            "type": "commandExecution", "id": call_id, "command": command_of(call), "cwd": cwd,
            "status": status, "aggregatedOutput": output, "exitCode": null,
        }));
    }
    if FILE_TOOLS.contains(&call.name.as_str()) {
        let changes: Vec<Value> = file_changes_of(call)
            .into_iter()
            .map(|(path, diff)| json!({ "path": path, "diff": diff, "kind": { "type": "update" } }))
            .collect();
        return Some(
            json!({ "type": "fileChange", "id": call_id, "status": status, "changes": changes }),
        );
    }
    if call.name == WEB_SEARCH_TOOL {
        let query = parse_args(&call.args)
            .get("queries")
            .and_then(Value::as_array)
            .map(|queries| {
                queries
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" · ")
            })
            .unwrap_or_default();
        return Some(json!({ "type": "webSearch", "id": call_id, "query": query }));
    }
    if let Some((server, tool)) = mcp_tool_of(&call.name) {
        let mut item = json!({
            "type": "mcpToolCall", "id": call_id, "server": server, "tool": tool, "status": status, "result": output,
        });
        if has_ui {
            item["hasUi"] = json!(true);
            if outcome.is_some()
                && item["result"]
                    .as_str()
                    .is_none_or(|text| text.trim().is_empty())
            {
                item["result"] = json!("该 MCP 工具包含桌面端交互界面，小程序暂不支持内嵌显示。");
            }
        }
        return Some(item);
    }

    let args = parse_args(&call.args);
    let formatted_output = format_special_output(&call.name, &args, outcome);
    let mut item = json!({
        "type": "dynamicToolCall",
        "id": call_id,
        "tool": call.name,
        "status": status,
        "output": formatted_output,
    });
    if call.name == "show_widget" {
        let title = string_field(&args, "title").unwrap_or("内联可视化");
        item["kind"] = json!("visualize");
        item["title"] = json!(format!("桌面画布 · {title}"));
    } else if call.name == "visualize_read_guide" {
        item["kind"] = json!("visualize");
        item["title"] = json!("加载可视化规范");
    } else if call.name == "send_file" {
        item["title"] = json!("发送桌面文件");
    } else if call.name == "present" {
        item["title"] = json!("交付桌面文件");
    } else if call.name.starts_with("browser_") {
        item["kind"] = json!("browser");
        item["title"] = json!(browser_action_title(&call.name, &args));
    } else if call.name.starts_with("computer_") {
        item["kind"] = json!("computer");
        item["title"] = json!(computer_action_title(&call.name, &args));
    } else if call.name == "read" || call.name == "read_image" {
        if let Some(path) = string_field(&args, "file_path")
            .or_else(|| string_field(&args, "path"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            item["title"] = json!(format!("读取 {}", file_basename(path)));
        }
    } else if call.name == "glob" || call.name == "grep" {
        if let Some(pattern) = string_field(&args, "pattern")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            item["title"] = json!(format!("搜索 {pattern}"));
        }
    } else if CODE_MODE_TOOLS.contains(&call.name.as_str())
        && let Some(desc) = string_field(&args, "description")
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        item["title"] = json!(desc);
    } else if let Some(title) = &call.title {
        item["title"] = json!(title);
    }
    Some(item)
}

fn outcome_of(data: &Value) -> ToolOutcome {
    let parts: Vec<String> = data["message"]["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .map(clean_tool_text)
        .filter(|text| !text.is_empty())
        .collect();
    ToolOutcome {
        output: parts.join("\n"),
        failed: data["message"]["isError"] == true || data.get("error").is_some(),
    }
}

fn sub_outcome_of(data: &Value) -> ToolOutcome {
    let parts: Vec<String> = data["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .map(clean_tool_text)
        .filter(|text| !text.is_empty())
        .collect();
    ToolOutcome {
        output: parts.join("\n"),
        failed: data["isError"] == true
            || data["errorCode"]
                .as_str()
                .is_some_and(|code| !code.is_empty()),
    }
}

fn has_ui_meta(data: &Value) -> bool {
    data["meta"]["resourceUri"]
        .as_str()
        .is_some_and(|uri| !uri.is_empty())
}

fn call_of(data: &Value) -> ToolCall {
    ToolCall {
        name: data["name"].as_str().unwrap_or_default().to_owned(),
        args: data["arguments"].as_str().unwrap_or_default().to_owned(),
        title: None,
    }
}

/// 工具在待定视图里给的多语言标题：调用 id 与中文标题。视图紧跟在 `tool/call` 之后落盘。
fn call_title_of(data: &Value) -> Option<(&str, &str)> {
    Some((
        data["callId"].as_str()?,
        data["view"]["displayTitle"]["zh"].as_str()?,
    ))
}

/// 一轮的结局：出错为失败；被停止、中断或被拦下为已中断；其余（含输出到上限）为完成。
fn end_of(reason: &Value) -> (&'static str, Value) {
    match reason["kind"].as_str() {
        Some("error") => (
            "failed",
            json!({ "message": reason["error"]["message"].as_str().unwrap_or_default() }),
        ),
        Some("aborted" | "interrupted" | "blocked") => ("interrupted", Value::Null),
        _ => ("completed", Value::Null),
    }
}

/// 尚未落盘、仍在流式输出中的一次助手文本增量。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamAttempt {
    pub id: String,
    pub turn: u64,
    pub step: u64,
    pub text: String,
    pub through_index: Option<u64>,
}

/// 用户亲自发出的消息（压缩检查点、Skill 注入、子 agent 回报、定时提醒等宿主注入的不算）。
fn user_message_item(data: &Value) -> Option<Value> {
    if data["source"]["kind"] != "user" {
        return None;
    }
    let text = text_of(&data["content"], "text");
    let mut item = json!({
        "type": "userMessage",
        "id": data["id"],
        "content": [{ "type": "text", "text": text }],
    });
    if let Some(rpc_id) = data["source"]["rpcId"].as_str().filter(|id| !id.is_empty()) {
        item["clientRequestId"] = json!(rpc_id);
    }
    Some(item)
}

/// 实时推送用的用户消息条目：在文字之外顺带附上文件名与图片占位，方便协同端即时展示附件。
fn user_message_live_item(data: &Value) -> Option<Value> {
    let mut item = user_message_item(data)?;
    if let Some(blocks) = data["content"].as_array()
        && let Some(content) = item["content"].as_array_mut()
    {
        for block in blocks {
            match block["type"].as_str() {
                Some("file") => {
                    let file = &block["attachment"];
                    content.push(json!({
                        "type": "file",
                        "name": file["name"],
                        "bytes": file["bytes"],
                    }));
                }
                Some("image") => {
                    let image = &block["attachment"];
                    content.push(json!({
                        "type": "image",
                        "name": image["name"],
                    }));
                }
                _ => {}
            }
        }
    }
    Some(item)
}

fn turn_of(data: &Value) -> Option<u64> {
    data["turn"].as_u64()
}

/// 这条事件是否替换模型上下文里已有的一段（如压缩时裁剪旧的工具结果），不代表新的执行结果；普通结果是 `"append"`。
fn replaces_surface(event: &Value) -> bool {
    event["surfaceOp"]["op"] == "replace"
}

/// 从会话事件（日志的行）还原手机端 `thread/read` 的各轮。还没结束的那一轮状态为进行中。
pub fn turns_from_events(session_id: &str, cwd: &str, events: &[Value]) -> Vec<Turn> {
    turns_from_events_with_streaming(session_id, cwd, events, &[])
}

/// 从会话事件及此刻尚未落盘的流式正文还原各轮：进行中的工具调用按 `inProgress` 保留，进行中的未落盘文本按 `streaming: true` 附上。
pub fn turns_from_events_with_streaming(
    session_id: &str,
    cwd: &str,
    events: &[Value],
    streaming: &[StreamAttempt],
) -> Vec<Turn> {
    let mut turns: Vec<Turn> = Vec::new();
    let mut calls: HashMap<String, ToolCall> = HashMap::new();
    // callId -> (turn index, item index)，工具出结果时就地替换进行中条目，保持时间序
    let mut call_positions: HashMap<String, (usize, usize)> = HashMap::new();
    let mut settled_steps: HashSet<(u64, u64)> = HashSet::new();
    // 进行中那一轮在 turns 里的 `(index, turn_number)`
    let mut open: Option<(usize, u64)> = None;
    for event in events {
        let data = &event["data"];
        match event["type"].as_str().unwrap_or_default() {
            "turn/start" => {
                let turn_num = turn_of(data).unwrap_or_default();
                turns.push(Turn {
                    id: turn_id_of(session_id, turn_num),
                    status: "inProgress",
                    error: Value::Null,
                    items: Vec::new(),
                });
                open = Some((turns.len() - 1, turn_num));
            }
            "turn/end" => {
                if let Some((index, open_turn)) = open
                    && Some(open_turn) == turn_of(data)
                {
                    let (status, error) = end_of(&data["reason"]);
                    turns[index].status = status;
                    turns[index].error = error;
                }
                open = None;
            }
            "user/message" => {
                if let (Some(item), Some((index, _))) = (user_message_item(data), open) {
                    turns[index].items.push(item);
                }
            }
            "assistant/message" => {
                let text = text_of(&data["message"]["content"], "text");
                let step = data["step"].as_u64();
                if let (Some(turn_num), Some(step_num)) = (turn_of(data), step) {
                    settled_steps.insert((turn_num, step_num));
                }
                if let (false, Some((index, _))) = (text.is_empty(), open) {
                    let mut item = json!({
                        "type": "agentMessage",
                        "id": format!("seq:{}", event["seq"]),
                        "text": text,
                    });
                    if let Some(step_num) = step {
                        item["step"] = json!(step_num);
                    }
                    turns[index].items.push(item);
                }
            }
            "tool/call" | CODE_MODE_SUB_CALL => {
                if let Some(call_id) = data["callId"].as_str() {
                    let call = call_of(data);
                    if let (Some(item), Some((index, _))) =
                        (tool_item(call_id, &call, None, cwd), open)
                    {
                        let pos = turns[index].items.len();
                        turns[index].items.push(item);
                        call_positions.insert(call_id.to_owned(), (index, pos));
                    }
                    calls.insert(call_id.to_owned(), call);
                }
            }
            CALL_VIEW => {
                if let Some((call_id, title)) = call_title_of(data) {
                    if let Some(call) = calls.get_mut(call_id) {
                        call.title = Some(title.to_owned());
                    }
                    if let Some((turn, item)) = call_positions.get(call_id) {
                        turns[*turn].items[*item]["title"] = json!(title);
                    }
                }
            }
            "tool/result" => {
                if replaces_surface(event) {
                    continue;
                }
                let call_id = data["message"]["toolCallId"].as_str().unwrap_or_default();
                let item = calls.remove(call_id).and_then(|call| {
                    tool_item_with_meta(
                        call_id,
                        &call,
                        Some(&outcome_of(data)),
                        cwd,
                        has_ui_meta(data),
                    )
                });
                match (item, call_positions.remove(call_id), open) {
                    (Some(item), Some((t_idx, i_idx)), _) => {
                        turns[t_idx].items[i_idx] = item;
                    }
                    (Some(item), None, Some((index, _))) => {
                        turns[index].items.push(item);
                    }
                    _ => {}
                }
            }
            CODE_MODE_SUB_RESULT => {
                let call_id = data["callId"].as_str().unwrap_or_default();
                let item = calls.remove(call_id).and_then(|call| {
                    tool_item_with_meta(
                        call_id,
                        &call,
                        Some(&sub_outcome_of(data)),
                        cwd,
                        has_ui_meta(data),
                    )
                });
                match (item, call_positions.remove(call_id), open) {
                    (Some(item), Some((t_idx, i_idx)), _) => {
                        turns[t_idx].items[i_idx] = item;
                    }
                    (Some(item), None, Some((index, _))) => {
                        turns[index].items.push(item);
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    if let Some((index, open_turn)) = open {
        for s in streaming {
            if s.turn == open_turn
                && !s.text.is_empty()
                && !settled_steps.contains(&(s.turn, s.step))
            {
                turns[index].items.push(json!({
                    "type": "agentMessage",
                    "id": format!("text:{}", s.id),
                    "step": s.step,
                    "streaming": true,
                    "text": s.text,
                }));
            }
        }
    }
    turns
}

/// 一次模型调用的流式正文。
struct Attempt {
    id: String,
    turn: u64,
    step: u64,
    text: String,
    /// 已经推给手机的字节数。
    sent: usize,
    /// 通过 `seed_streaming` 预填时对应的最后 chunk 序号；小于等于它的帧不重复拼接。
    through_index: Option<u64>,
}

/// 一个被手机端看着的会话：把之后到达的会话事件与助手流翻成通知。开始看之前已经发生的事件经 [`SessionNotifier::seed`]
/// 过一遍，只为知道进行中的那一轮与还在跑的工具调用，不发通知。
pub struct SessionNotifier {
    session_id: String,
    cwd: String,
    turn: Option<u64>,
    calls: HashMap<String, ToolCall>,
    /// 这一轮里的审批：`approval/asked` 的 id → 工具调用。审批有了结论（`approval/decided`）时据此撤回手机端的卡片。
    asked: HashMap<String, String>,
    /// 按开始的先后排。
    attempts: Vec<Attempt>,
}

impl SessionNotifier {
    pub fn new(session_id: &str, cwd: &str) -> SessionNotifier {
        SessionNotifier {
            session_id: session_id.to_owned(),
            cwd: cwd.to_owned(),
            turn: None,
            calls: HashMap::new(),
            asked: HashMap::new(),
            attempts: Vec::new(),
        }
    }

    pub fn cwd(&self) -> &str {
        &self.cwd
    }

    /// 进行中那一轮的 turn id；两轮之间为 None。
    pub fn turn_id(&self) -> Option<String> {
        self.turn.map(|turn| turn_id_of(&self.session_id, turn))
    }

    /// 这一轮里的一次工具调用。
    pub fn call(&self, call_id: &str) -> Option<&ToolCall> {
        self.calls.get(call_id)
    }

    pub fn seed(&mut self, events: &[Value]) {
        for event in events {
            self.track(event);
        }
    }

    /// 接入运行中的会话时把此刻尚未落盘的流式增量填入，避免重推或偏移错位。
    pub fn seed_streaming(&mut self, streaming: &[StreamAttempt]) {
        let Some(turn) = self.turn else {
            return;
        };
        for s in streaming {
            if s.turn != turn {
                continue;
            }
            if let Some(existing) = self.attempts.iter_mut().find(|attempt| attempt.id == s.id) {
                existing.text = s.text.clone();
                existing.sent = existing.text.len();
                existing.through_index = s.through_index;
            } else {
                self.attempts.push(Attempt {
                    id: s.id.clone(),
                    turn: s.turn,
                    step: s.step,
                    text: s.text.clone(),
                    sent: s.text.len(),
                    through_index: s.through_index,
                });
            }
        }
    }

    /// 这条事件让哪次工具调用的审批或提问已经结束：审批记下了结论，或调用有了结果（同界面撤掉别处已答的卡片）。
    pub fn settled_call(&self, event: &Value) -> Option<String> {
        let data = &event["data"];
        match event["type"].as_str()? {
            "tool/result" => {
                if replaces_surface(event) {
                    return None;
                }
                data["message"]["toolCallId"].as_str().map(str::to_owned)
            }
            CODE_MODE_SUB_RESULT => data["callId"].as_str().map(str::to_owned),
            "approval/decided" => self.asked.get(data["id"].as_str()?).cloned(),
            _ => None,
        }
    }

    pub fn event(&mut self, event: &Value) -> Vec<Notification> {
        let thread_id = self.session_id.clone();
        let data = &event["data"];
        let turn = turn_of(data);
        let current = self.turn.is_some() && turn == self.turn;
        let mut notifications = Vec::new();
        match event["type"].as_str().unwrap_or_default() {
            "turn/start" => {
                self.track(event);
                let id = turn_id_of(&thread_id, turn.unwrap_or_default());
                notifications.push((
                    "turn/started",
                    with_seq(
                        json!({ "threadId": thread_id, "turn": { "id": id, "status": "inProgress", "error": null, "items": [] } }),
                        event,
                    ),
                ));
                // 先于这一轮的开始到达的增量
                let turn_id = id;
                for attempt in &mut self.attempts {
                    if Some(attempt.turn) == turn && attempt.sent < attempt.text.len() {
                        let offset = attempt.text[..attempt.sent].encode_utf16().count();
                        notifications.push(delta(
                            &thread_id,
                            &turn_id,
                            &attempt.id,
                            attempt.step,
                            offset,
                            &attempt.text[attempt.sent..],
                        ));
                        attempt.sent = attempt.text.len();
                    }
                }
            }
            "turn/end" => {
                self.attempts.retain(|attempt| Some(attempt.turn) != turn);
                if !current {
                    return notifications;
                }
                self.track(event);
                let (status, error) = end_of(&data["reason"]);
                let id = turn_id_of(&thread_id, turn.unwrap_or_default());
                // 同旧版：先以 error 给出原因，再以 turn/completed(failed) 收束
                if !error.is_null() {
                    notifications.push((
                        "error",
                        json!({ "threadId": thread_id, "turnId": id, "error": error, "willRetry": false }),
                    ));
                }
                notifications.push((
                    "turn/completed",
                    with_seq(
                        json!({ "threadId": thread_id, "turn": { "id": id, "status": status, "error": error, "items": [] } }),
                        event,
                    ),
                ));
            }
            "user/message" => {
                // Engine 写入的 user/message 通常不带 turn 字段，归入当前进行中的 turn；若显式带了则必须匹配
                if self.turn.is_none() || turn.is_some_and(|t| Some(t) != self.turn) {
                    return notifications;
                }
                if let Some(item) = user_message_live_item(data) {
                    let turn_id = self.turn_id().expect("in a turn");
                    notifications.push((
                        "item/completed",
                        with_seq(
                            json!({ "threadId": thread_id, "turnId": turn_id, "item": item }),
                            event,
                        ),
                    ));
                }
            }
            "assistant/message" => {
                if current {
                    notifications.extend(self.settle(event));
                }
            }
            "tool/call" => {
                if !current {
                    return notifications;
                }
                self.track(event);
                let call_id = data["callId"].as_str().unwrap_or_default();
                let turn_id = self.turn_id().expect("in a turn");
                if let Some(item) = tool_item(call_id, &call_of(data), None, &self.cwd) {
                    notifications.push((
                        "item/started",
                        with_seq(
                            json!({ "threadId": thread_id, "turnId": turn_id, "item": item }),
                            event,
                        ),
                    ));
                }
            }
            "tool/result" => {
                if !current || replaces_surface(event) {
                    return notifications;
                }
                let call_id = data["message"]["toolCallId"].as_str().unwrap_or_default();
                let call = self.calls.get(call_id).cloned();
                self.track(event);
                let turn_id = self.turn_id().expect("in a turn");
                if let Some(item) = call.and_then(|call| {
                    tool_item_with_meta(
                        call_id,
                        &call,
                        Some(&outcome_of(data)),
                        &self.cwd,
                        has_ui_meta(data),
                    )
                }) {
                    notifications.push((
                        "item/completed",
                        with_seq(
                            json!({ "threadId": thread_id, "turnId": turn_id, "item": item }),
                            event,
                        ),
                    ));
                }
            }
            CODE_MODE_SUB_CALL => {
                // 插件记录不带 turn 字段，归入当前进行中的 turn；若显式带了则必须匹配
                if self.turn.is_none() || turn.is_some_and(|t| Some(t) != self.turn) {
                    return notifications;
                }
                self.track(event);
                let call_id = data["callId"].as_str().unwrap_or_default();
                let turn_id = self.turn_id().expect("in a turn");
                if let Some(item) = tool_item(call_id, &call_of(data), None, &self.cwd) {
                    notifications.push((
                        "item/started",
                        with_seq(
                            json!({ "threadId": thread_id, "turnId": turn_id, "item": item }),
                            event,
                        ),
                    ));
                }
            }
            CODE_MODE_SUB_RESULT => {
                if self.turn.is_none() || turn.is_some_and(|t| Some(t) != self.turn) {
                    return notifications;
                }
                let call_id = data["callId"].as_str().unwrap_or_default();
                let call = self.calls.get(call_id).cloned();
                self.track(event);
                let turn_id = self.turn_id().expect("in a turn");
                if let Some(item) = call.and_then(|call| {
                    tool_item_with_meta(
                        call_id,
                        &call,
                        Some(&sub_outcome_of(data)),
                        &self.cwd,
                        has_ui_meta(data),
                    )
                }) {
                    notifications.push((
                        "item/completed",
                        with_seq(
                            json!({ "threadId": thread_id, "turnId": turn_id, "item": item }),
                            event,
                        ),
                    ));
                }
            }
            "approval/asked" => self.track(event),
            _ => {}
        }
        notifications
    }

    /// 助手流的一帧（`agent/assistant-stream`）。
    pub fn frame(
        &mut self,
        attempt_id: &str,
        turn: u64,
        step: u64,
        chunk: &Value,
    ) -> Vec<Notification> {
        self.frame_indexed(attempt_id, None, turn, step, chunk)
    }

    /// 带流帧序号的助手流一帧：若该帧已被 `seed_streaming` 覆盖则跳过，避免中途介入重复拼接。
    pub fn frame_indexed(
        &mut self,
        attempt_id: &str,
        index: Option<u64>,
        turn: u64,
        step: u64,
        chunk: &Value,
    ) -> Vec<Notification> {
        let pos = match self
            .attempts
            .iter()
            .position(|attempt| attempt.id == attempt_id)
        {
            Some(pos) => {
                if let (Some(idx), Some(seeded)) = (index, self.attempts[pos].through_index)
                    && idx <= seeded
                {
                    return Vec::new();
                }
                if index.is_some() {
                    self.attempts[pos].through_index = index;
                }
                pos
            }
            None => {
                self.attempts.push(Attempt {
                    id: attempt_id.to_owned(),
                    turn,
                    step,
                    text: String::new(),
                    sent: 0,
                    through_index: index,
                });
                self.attempts.len() - 1
            }
        };
        if chunk["type"] != "text-delta" {
            return Vec::new();
        }
        let attempt = &mut self.attempts[pos];
        attempt
            .text
            .push_str(chunk["text"].as_str().unwrap_or_default());
        if Some(attempt.turn) != self.turn {
            return Vec::new();
        }
        let turn_id = turn_id_of(&self.session_id, attempt.turn);
        let offset = attempt.text[..attempt.sent].encode_utf16().count();
        let notification = delta(
            &self.session_id,
            &turn_id,
            &attempt.id,
            attempt.step,
            offset,
            &attempt.text[attempt.sent..],
        );
        attempt.sent = attempt.text.len();
        vec![notification]
    }

    /// 一次模型调用落盘：补发流里没覆盖到的正文尾部（没有流式输出时就是整段）。失败后重试的那次调用以最后一次为准。
    fn settle(&mut self, event: &Value) -> Vec<Notification> {
        let data = &event["data"];
        let (turn, step) = (turn_of(data), data["step"].as_u64());
        let latest = self
            .attempts
            .iter()
            .rposition(|attempt| Some(attempt.turn) == turn && Some(attempt.step) == step);
        let (item, streamed) = match latest {
            Some(index) => {
                let attempt = &self.attempts[index];
                (attempt.id.clone(), attempt.text[..attempt.sent].to_owned())
            }
            None => (format!("seq:{}", event["seq"]), String::new()),
        };
        self.attempts
            .retain(|attempt| Some(attempt.turn) != turn || Some(attempt.step) != step);
        let text = text_of(&data["message"]["content"], "text");
        // 流式文本是最终文本的前缀时只补尾部；不一致（极少见）时以已经推过的为准，不重复
        if !text.starts_with(&streamed) || text.len() == streamed.len() {
            return Vec::new();
        }
        let turn_id = self.turn_id().expect("in a turn");
        let offset = streamed.encode_utf16().count();
        vec![delta(
            &self.session_id,
            &turn_id,
            &item,
            step.unwrap_or_default(),
            offset,
            &text[streamed.len()..],
        )]
    }

    fn track(&mut self, event: &Value) {
        let data = &event["data"];
        match event["type"].as_str().unwrap_or_default() {
            "turn/start" => {
                self.turn = turn_of(data);
                self.calls.clear();
                self.asked.clear();
            }
            "turn/end" => {
                if turn_of(data) == self.turn {
                    self.turn = None;
                }
            }
            "tool/call" | CODE_MODE_SUB_CALL => {
                if let Some(call_id) = data["callId"].as_str() {
                    self.calls.insert(call_id.to_owned(), call_of(data));
                }
            }
            CALL_VIEW => {
                if let Some((call_id, title)) = call_title_of(data)
                    && let Some(call) = self.calls.get_mut(call_id)
                {
                    call.title = Some(title.to_owned());
                }
            }
            "tool/result" => {
                if replaces_surface(event) {
                    return;
                }
                if let Some(call_id) = data["message"]["toolCallId"].as_str() {
                    self.calls.remove(call_id);
                }
            }
            CODE_MODE_SUB_RESULT => {
                if let Some(call_id) = data["callId"].as_str() {
                    self.calls.remove(call_id);
                }
            }
            "approval/asked" => {
                if let (Some(id), Some(call_id)) = (data["id"].as_str(), data["callId"].as_str()) {
                    self.asked.insert(id.to_owned(), call_id.to_owned());
                }
            }
            _ => {}
        }
    }
}

fn with_seq(mut params: Value, event: &Value) -> Value {
    if let Some(seq) = event.get("seq").filter(|seq| !seq.is_null()) {
        params["seq"] = seq.clone();
    }
    params
}

/// 回复正文的一段增量；条目 id 是 `text:<attempt id>`，没有流式输出时是 `text:seq:<事件 seq>`（同 0.12）。
fn delta(
    thread_id: &str,
    turn_id: &str,
    item: &str,
    step: u64,
    offset: usize,
    text: &str,
) -> Notification {
    (
        "item/agentMessage/delta",
        json!({
            "threadId": thread_id,
            "turnId": turn_id,
            "itemId": format!("text:{item}"),
            "step": step,
            "offset": offset,
            "delta": text,
        }),
    )
}

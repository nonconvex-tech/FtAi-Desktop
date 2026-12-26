//! 审批与向用户提问在手机端的形状，照 0.12 的 interactions.ts 并扩展通用工具审批：
//!
//! - 命令（`bash` / `pwsh`）与写文件（`write` / `edit`）保留原有审批方法；其余需要审批的工具
//!   （浏览器站点/上传授权、电脑操控应用授权、MCP 工具、插件敏感能力等）经 `item/tool/requestApproval`
//!   一并发给手机，避免远程会话因审批只弹桌面端而卡住。
//! - 手机的答复认不出时按拒绝处理（不放行）。
//! - 「先答为准」由核心的挂起表保证：谁先答复谁生效，后答的被忽略（见 [`crate::hub`]）。

use ftai_agent::interactions::{Answer, Outcome, Question};
use serde_json::{Map, Value, json};

use crate::translate::{
    COMMAND_TOOLS, FILE_TOOLS, ToolCall, command_of, file_changes_of, mcp_tool_of,
};

/// 发给手机的一次请求。
#[derive(Debug, Clone, PartialEq)]
pub struct PhoneRequest {
    pub method: &'static str,
    pub params: Value,
}

fn parse_args(raw: &str) -> Map<String, Value> {
    match serde_json::from_str(raw) {
        Ok(Value::Object(args)) => args,
        _ => Map::new(),
    }
}

fn format_tool_approval_detail(call: &ToolCall) -> Option<String> {
    let args = parse_args(&call.args);
    if args.is_empty() {
        let trimmed = call.args.trim();
        return (!trimmed.is_empty() && trimmed != "{}").then(|| trimmed.to_owned());
    }
    // 工具自己给了标题的（跨端工具）字段名不在下面的表里：全部列出，免得只露出一部分参数、用户以为就这些
    if call.title.is_some() {
        let lines: Vec<String> = args
            .iter()
            .map(|(key, value)| match value.as_str() {
                Some(text) => format!("{key}：{text}"),
                None => format!("{key}：{value}"),
            })
            .collect();
        return Some(lines.join("\n"));
    }
    let mut lines = Vec::new();
    for (key, label) in [
        ("url", "地址"),
        ("origin", "站点"),
        ("bundle_id", "应用"),
        ("text", "文本"),
        ("path", "路径"),
        ("file_path", "文件"),
        ("query", "查询"),
    ] {
        if let Some(value) = args.get(key).and_then(Value::as_str)
            && !value.trim().is_empty()
        {
            lines.push(format!("{label}：{value}"));
        }
    }
    if !lines.is_empty() {
        return Some(lines.join("\n"));
    }
    serde_json::to_string_pretty(&Value::Object(args)).ok()
}

fn tool_approval_meta(call: &ToolCall) -> (&'static str, String) {
    if call.name.starts_with("browser_") {
        return ("browser", "浏览器授权".to_owned());
    }
    if call.name.starts_with("computer_") {
        return ("computer", "电脑操控授权".to_owned());
    }
    if let Some((server, tool)) = mcp_tool_of(&call.name) {
        return ("mcp", format!("{server} · {tool}"));
    }
    (
        "tool",
        call.title.clone().unwrap_or_else(|| call.name.clone()),
    )
}

/// 审批在手机端的请求：命令与写文件走专用形状，其余需要授权的工具走通用 `item/tool/requestApproval`。
pub fn approval_request_of(
    thread_id: &str,
    turn_id: &str,
    call_id: &str,
    call: &ToolCall,
    cwd: &str,
    reason: Option<&str>,
) -> Option<PhoneRequest> {
    let mut params = json!({ "threadId": thread_id, "turnId": turn_id, "itemId": call_id });
    if let Some(reason) = reason {
        params["reason"] = reason.into();
    }
    if COMMAND_TOOLS.contains(&call.name.as_str()) {
        params["command"] = command_of(call).into();
        params["cwd"] = cwd.into();
        return Some(PhoneRequest {
            method: "item/commandExecution/requestApproval",
            params,
        });
    }
    if FILE_TOOLS.contains(&call.name.as_str()) {
        params["changes"] = file_changes_of(call)
            .into_iter()
            .map(|(path, diff)| json!({ "path": path, "diff": diff }))
            .collect();
        return Some(PhoneRequest {
            method: "item/fileChange/requestApproval",
            params,
        });
    }
    let (kind, title) = tool_approval_meta(call);
    params["tool"] = call.name.clone().into();
    params["kind"] = kind.into();
    params["title"] = title.into();
    if let Some(detail) = format_tool_approval_detail(call) {
        params["detail"] = detail.into();
    }
    Some(PhoneRequest {
        method: "item/tool/requestApproval",
        params,
    })
}

/// 手机对审批的答复：接受（本次或本会话）放行这一次，其余与认不出的都拒绝。
pub fn approval_outcome_of(result: &Value) -> Outcome {
    match result["decision"].as_str() {
        Some("accept" | "acceptForSession") => Outcome::AllowedOnce,
        _ => Outcome::Rejected,
    }
}

/// 提问在手机端的请求。用户总可以自己写答案，所以每个问题都带「其他」。
pub fn question_request_of(
    thread_id: &str,
    turn_id: &str,
    call_id: &str,
    questions: &[Question],
) -> PhoneRequest {
    let questions: Vec<Value> = questions
        .iter()
        .map(|item| {
            let options: Vec<Value> = item
                .options
                .iter()
                .flatten()
                .map(|option| {
                    let mut entry = json!({ "label": option.label });
                    if let Some(description) = &option.description {
                        entry["description"] = description.clone().into();
                    }
                    entry
                })
                .collect();
            json!({
                "id": item.id,
                "header": item.header.clone().unwrap_or_default(),
                "question": item.question,
                "isOther": true,
                "isSecret": false,
                "isMultiSelect": item.multi_select == Some(true),
                "options": options,
            })
        })
        .collect();
    PhoneRequest {
        method: "item/tool/requestUserInput",
        params: json!({ "threadId": thread_id, "turnId": turn_id, "itemId": call_id, "questions": questions }),
    }
}

/// 手机对提问的答复换成回答：是选项标签的算选中，其余合起来算自己写的内容（与界面的提问卡片一致）。
/// 一个问题都没答（小程序的「继续讨论」）表示不回答，返回 None，按用户关掉提问处理。
pub fn question_answer_of(questions: &[Question], result: &Value) -> Option<Vec<Answer>> {
    let values_of = |id: &str| -> Vec<String> {
        result["answers"][id]["answers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    };
    if questions
        .iter()
        .all(|question| values_of(&question.id).is_empty())
    {
        return None;
    }
    Some(
        questions
            .iter()
            .map(|question| {
                let labels: Vec<&str> = question
                    .options
                    .iter()
                    .flatten()
                    .map(|option| option.label.as_str())
                    .collect();
                let (selected, custom): (Vec<String>, Vec<String>) = values_of(&question.id)
                    .into_iter()
                    .partition(|value| labels.contains(&value.as_str()));
                let custom = custom.join("\n");
                Answer {
                    id: question.id.clone(),
                    selected,
                    custom: (!custom.is_empty()).then_some(custom),
                }
            })
            .collect(),
    )
}

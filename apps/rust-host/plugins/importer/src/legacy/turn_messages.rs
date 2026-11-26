//! 回放出的轮次还原成旧界面的消息（同 0.12 导入器的 `turn-messages.ts`，即旧界面 `chat-history.ts` 的 `messagesFromThreadTurns`
//! 与 `chat-items.ts` 的条目归一），照搬；只有下面几处为了导入结果可重复而改成确定的值，或去掉到不了的分支。
//!
//! - 旧版取当时的时间或随机数的地方：没有开始时间的轮次用调用方给的时间（打开这一轮的那行 rollout 的时间）；思考块的起止都取
//!   这一轮的开始时间（旧版取读取时刻，时长同样为 0）；附件 id 由轮次与位置派生。
//! - 回放不产生失败的轮次（错误事件不落盘），旧版给失败轮次加错误块的分支去掉。
//! - 导入时没有在跑的会话，旧版给仍在运行的子 agent 保留 streaming 的 `live` 读法去掉。

use serde_json::{Map, Value, json};

use super::interruption::mark_message_interrupted;
use super::js::{number, str_of, trim};
use super::thread_history::Turn;

pub struct TurnMessageOptions<'a> {
    pub session_id: &'a str,
    /// 会话的工作目录，补进文件改动条目（界面据此显示相对路径）。
    pub cwd: Option<&'a str>,
    /// 轮次没有开始时间时的创建时间（毫秒）。
    pub fallback_started_at: &'a dyn Fn(&Turn) -> f64,
}

/// 由界面拼进用户输入的补充载荷（引用快照、评论等）的 JSON type；还原用户气泡时剔除。
const SUPPLEMENTAL_TEXT_TYPES: [&str; 4] = [
    "user_quoted_references",
    "user_reference_comments",
    "user_review_comments",
    "user_review_comment_context",
];

/// 补充载荷由 `JSON.stringify` 生成、type 总在首位，先比前缀，免得逐条正文都试着解析。
pub fn is_supplemental_turn_text(text: &str) -> bool {
    if !text.starts_with("{\"type\":\"") {
        return false;
    }
    serde_json::from_str::<Value>(text).is_ok_and(|parsed| {
        parsed
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|kind| SUPPLEMENTAL_TEXT_TYPES.contains(&kind))
    })
}

fn basename(path: &str) -> &str {
    match path.rsplit(['\\', '/']).next() {
        Some(last) if !last.is_empty() => last,
        _ => path,
    }
}

fn is_absolute_local_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('/')
        || path.starts_with("\\\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'))
}

/// 图片与绝对路径的提及还原成附件；相对路径的提及是模型自己引用的文件，不算。
fn attachments_from_inputs(inputs: &[Value], created_at: f64, id_prefix: &str) -> Vec<Value> {
    let mut attachments = Vec::new();
    for input in inputs {
        let id = format!("{id_prefix}:{}", attachments.len());
        let path = str_of(input, "path").unwrap_or("");
        match str_of(input, "type") {
            Some("localImage") => attachments.push(json!({
                "id": id, "kind": "image", "name": basename(path), "path": path, "createdAt": number(created_at),
            })),
            Some("mention") if is_absolute_local_path(path) => {
                let name = str_of(input, "name").filter(|name| !name.is_empty()).unwrap_or(basename(path));
                attachments.push(json!({
                    "id": id, "kind": "file", "name": name, "path": path, "createdAt": number(created_at),
                }));
            }
            _ => {}
        }
    }
    attachments
}

/// 显式选择的 Skill；历史里没有展示名与 scope，用配置名。
fn skills_from_inputs(inputs: &[Value]) -> Vec<Value> {
    inputs
        .iter()
        .filter(|input| str_of(input, "type") == Some("skill"))
        .filter_map(|input| {
            let name = str_of(input, "name").filter(|name| !name.is_empty())?;
            let path = str_of(input, "path").filter(|path| !path.is_empty())?;
            Some(json!({ "id": path, "name": name, "displayName": name, "path": path }))
        })
        .collect()
}

fn file_change_kind(value: Option<&Value>) -> Value {
    let record = value.and_then(Value::as_object);
    let kind = match value {
        Some(Value::String(kind)) => Some(kind.as_str()),
        _ => record
            .and_then(|record| record.get("type"))
            .and_then(Value::as_str),
    };
    match kind {
        Some("delete") => json!({ "type": "delete" }),
        Some("update") => {
            let move_path = record
                .and_then(|record| {
                    record
                        .get("movePath")
                        .and_then(Value::as_str)
                        .or_else(|| record.get("move_path").and_then(Value::as_str))
                })
                .map_or(Value::Null, |path| json!(path));
            json!({ "type": "update", "move_path": move_path })
        }
        _ => json!({ "type": "add" }),
    }
}

fn file_change(path: &str, raw: &Value) -> Option<Value> {
    let change = raw.as_object()?;
    let diff = ["diff", "unified_diff", "content"]
        .iter()
        .find_map(|key| change.get(*key).and_then(Value::as_str))
        .unwrap_or("");
    let kind = match change.get("kind") {
        Some(kind) if !kind.is_null() => Some(kind),
        _ => change.get("type"),
    };
    Some(json!({ "path": path, "kind": file_change_kind(kind), "diff": diff }))
}

/// 文件改动可能是数组（逐条带 path），也可能是 path → 改动的对象，统一成数组。回放出的是前一种，旧版两种都认。
pub fn normalize_file_changes(value: Option<&Value>) -> Vec<Value> {
    let entries: Vec<(String, &Value)> = match value {
        Some(Value::Array(entries)) => entries
            .iter()
            .map(|entry| (str_of(entry, "path").unwrap_or("").to_owned(), entry))
            .collect(),
        Some(Value::Object(entries)) => entries
            .iter()
            .map(|(path, raw)| (path.clone(), raw))
            .collect(),
        _ => Vec::new(),
    };
    entries
        .into_iter()
        .filter_map(|(path, raw)| file_change(&path, raw))
        .collect()
}

const ITEMS_WITH_STATUS: [&str; 6] = [
    "commandExecution",
    "mcpToolCall",
    "fileChange",
    "dynamicToolCall",
    "toolCall",
    "collabAgentToolCall",
];
const INLINE_ITEMS: [&str; 4] = [
    "userMessage",
    "agentMessage",
    "reasoning",
    "stockCardSnapshot",
];

/// 协议条目归一成界面的工具条目；正文类条目与 MCP 资源探测不进工具块。
fn normalize_chat_item(item: &Value, cwd: Option<&str>) -> Option<Value> {
    let kind = str_of(item, "type").unwrap_or("");
    if INLINE_ITEMS.contains(&kind) {
        return None;
    }
    if matches!(kind, "mcpToolCall" | "toolCall")
        && matches!(
            str_of(item, "tool"),
            Some("list_mcp_resources" | "list_mcp_resource_templates")
        )
    {
        return None;
    }
    let mut object = item.as_object().cloned().unwrap_or_default();
    if kind == "fileChange" {
        object.insert(
            "changes".into(),
            Value::Array(normalize_file_changes(item.get("changes"))),
        );
        if let Some(cwd) = cwd {
            object.insert("cwd".into(), json!(cwd));
        } else {
            object.shift_remove("cwd");
        }
        return Some(Value::Object(object));
    }
    if ITEMS_WITH_STATUS.contains(&kind) {
        return Some(item.clone());
    }
    object.insert("status".into(), json!("completed"));
    Some(Value::Object(object))
}

/// 思考块的整段文本：摘要优先，没有摘要用原始思考。
fn reasoning_text(item: &Value) -> String {
    let joined = |key: &str| -> String {
        item.get(key)
            .and_then(Value::as_array)
            .map(|parts| parts.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    };
    let summary = joined("summary");
    let summary = trim(&summary);
    if !summary.is_empty() {
        return summary.to_owned();
    }
    trim(&joined("content")).to_owned()
}

/// 行情卡片快照：rollout 里只存了界面校验过的快照，这里只认版本，结构由新版界面显示时再校验。
fn stock_card_snapshot(item: &Value, turn_id: &str) -> Option<Value> {
    if item.get("schemaVersion").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let mut snapshot = item.get("snapshot")?.as_object()?.clone();
    snapshot.insert("schemaVersion".into(), json!(1));
    snapshot.insert("turnId".into(), json!(turn_id));
    for key in [
        "cardId",
        "cardIndex",
        "capturedAtMillis",
        "quoteUpdatedAtMillis",
    ] {
        snapshot.insert(key.into(), item.get(key).cloned().unwrap_or(Value::Null));
    }
    Some(Value::Object(snapshot))
}

struct Segment<'a> {
    items: &'a [Value],
    response_to_client_user_message_id: Option<String>,
    index: usize,
    multiple: bool,
    last: bool,
}

/// 一轮里一段助手输出（遇到下一条用户输入就分段）；只有最后一段承担这一轮的中断终态。
fn assistant_message(
    turn: &Turn,
    segment: &Segment<'_>,
    created_at: f64,
    options: &TurnMessageOptions<'_>,
) -> Option<Value> {
    let mut blocks: Vec<Value> = Vec::new();
    let mut content = String::new();
    let mut reasoning = String::new();
    let mut snapshots: indexmap::IndexMap<String, Value> = indexmap::IndexMap::new();
    for item in segment.items {
        match str_of(item, "type") {
            Some("agentMessage") => {
                let text = str_of(item, "text").unwrap_or("");
                if text.is_empty() {
                    continue;
                }
                content.push_str(text);
                let item_id = item.get("id").cloned().unwrap_or(Value::Null);
                if let Some(last) = blocks.last_mut()
                    && last["type"] == "text"
                    && last.get("itemId") == Some(&item_id)
                {
                    let joined = format!("{}{text}", str_of(last, "text").unwrap_or(""));
                    last["text"] = json!(joined);
                } else {
                    let mut block = Map::new();
                    block.insert("type".into(), json!("text"));
                    block.insert("text".into(), json!(text));
                    block.insert("itemId".into(), item_id);
                    if let Some(phase) = item.get("phase").filter(|phase| !phase.is_null()) {
                        block.insert("phase".into(), phase.clone());
                    }
                    blocks.push(Value::Object(block));
                }
            }
            Some("stockCardSnapshot") => {
                if let Some(snapshot) = stock_card_snapshot(item, &turn.id) {
                    let card_id = str_of(&snapshot, "cardId").unwrap_or("").to_owned();
                    snapshots.insert(card_id, snapshot);
                }
            }
            Some("reasoning") => {
                let text = reasoning_text(item);
                if text.is_empty() {
                    continue;
                }
                reasoning.push_str(&text);
                if let Some(last) = blocks.last_mut()
                    && last["type"] == "reasoning"
                {
                    let joined = format!("{}{text}", str_of(last, "text").unwrap_or(""));
                    last["text"] = json!(joined);
                } else {
                    blocks.push(json!({
                        "type": "reasoning",
                        "text": text,
                        "startedAt": number(created_at),
                        "endedAt": number(created_at),
                    }));
                }
            }
            _ => {
                let Some(chat_item) = normalize_chat_item(item, options.cwd) else {
                    continue;
                };
                let block = json!({ "type": "tool", "item": chat_item });
                match blocks.iter().position(|block| {
                    block["type"] == "tool" && block["item"]["id"] == chat_item["id"]
                }) {
                    Some(index) => blocks[index] = block,
                    None => blocks.push(block),
                }
            }
        }
    }

    // thread/read 已把未加载会话里进行中的轮次记为中断；inProgress 照旧版按「重启中断」处理
    let interrupted = segment.last && matches!(turn.status, "interrupted" | "inProgress");
    if content.is_empty()
        && reasoning.is_empty()
        && blocks.is_empty()
        && snapshots.is_empty()
        && !interrupted
    {
        return None;
    }

    let ended_at = match turn.completed_at {
        Some(completed) if completed != 0 => Some(completed as f64 * 1000.0),
        _ => match (turn.started_at, turn.duration_ms) {
            (Some(_), Some(duration)) => Some(created_at + duration as f64),
            _ => None,
        },
    };
    let compaction = blocks
        .iter()
        .any(|block| block["type"] == "tool" && block["item"]["type"] == "contextCompaction")
        && content.is_empty();
    let id = if segment.multiple {
        let suffix = segment
            .response_to_client_user_message_id
            .clone()
            .unwrap_or_else(|| segment.index.to_string());
        format!("hist-assistant-{}:{suffix}", turn.id)
    } else {
        format!("hist-assistant-{}", turn.id)
    };
    let mut message = Map::new();
    message.insert("id".into(), json!(id));
    message.insert("turnId".into(), json!(turn.id));
    if let Some(response) = &segment.response_to_client_user_message_id {
        message.insert("responseToClientUserMessageId".into(), json!(response));
    }
    message.insert("sessionId".into(), json!(options.session_id));
    message.insert("role".into(), json!("assistant"));
    message.insert("content".into(), json!(content));
    message.insert("reasoning".into(), json!(reasoning));
    message.insert("blocks".into(), Value::Array(blocks));
    message.insert("createdAt".into(), number(created_at));
    if let Some(ended_at) = ended_at {
        message.insert("endedAt".into(), number(ended_at));
    }
    message.insert(
        "status".into(),
        json!(if interrupted { "stopped" } else { "done" }),
    );
    message.insert(
        "operation".into(),
        json!(if compaction { "compaction" } else { "turn" }),
    );
    if !snapshots.is_empty() {
        let mut sorted: Vec<Value> = snapshots.into_values().collect();
        // 稳定排序，同 JS 的 `sort`
        sorted.sort_by(|a, b| {
            let index = |snapshot: &Value| snapshot["cardIndex"].as_f64().unwrap_or(0.0);
            index(a)
                .partial_cmp(&index(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        message.insert("stockCardSnapshotVersion".into(), json!(1));
        message.insert("stockCardSnapshots".into(), Value::Array(sorted));
    }
    let mut message = Value::Object(message);
    if interrupted {
        let source = if turn.status == "inProgress" {
            "appRestart"
        } else {
            "backend"
        };
        let ended = ended_at.map(number);
        mark_message_interrupted(&mut message, json!(source), ended.as_ref());
    }
    Some(message)
}

/// 轮次还原成消息：每条用户输入一条用户消息，其后的输出各成一条助手消息。
pub fn messages_from_turns(turns: &[Turn], options: &TurnMessageOptions<'_>) -> Vec<Value> {
    let mut messages = Vec::new();
    for turn in turns {
        let started = turn.started_at.unwrap_or(0) as f64 * 1000.0;
        let created_at = if started != 0.0 {
            started
        } else {
            (options.fallback_started_at)(turn)
        };
        let multiple = turn
            .items
            .iter()
            .filter(|item| item["type"] == "userMessage")
            .count()
            > 1;
        let mut pending: Vec<Value> = Vec::new();
        let mut response_to: Option<String> = None;
        let mut index = 0;
        let mut saw_user = false;
        // 收束一段助手输出（只有最后一段承担这一轮的中断终态）
        let flush = |messages: &mut Vec<Value>,
                     pending: &mut Vec<Value>,
                     response_to: &Option<String>,
                     index: &mut usize,
                     last: bool| {
            let segment = Segment {
                items: pending,
                response_to_client_user_message_id: response_to.clone(),
                index: *index,
                multiple,
                last,
            };
            if let Some(message) = assistant_message(turn, &segment, created_at, options) {
                messages.push(message);
            }
            pending.clear();
            *index += 1;
        };
        for item in &turn.items {
            if item["type"] != "userMessage" {
                pending.push(item.clone());
                continue;
            }
            // 同一轮里的补充输入是新的消息边界：先收束上一段助手输出
            if saw_user {
                flush(&mut messages, &mut pending, &response_to, &mut index, false);
            }
            saw_user = true;
            let inputs = item
                .get("content")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            let content: Vec<&str> = inputs
                .iter()
                .filter(|input| str_of(input, "type") == Some("text"))
                .filter_map(|input| str_of(input, "text"))
                .filter(|text| !is_supplemental_turn_text(text) && !text.is_empty())
                .collect();
            let content = content.join("\n");
            let attachments = attachments_from_inputs(
                inputs,
                created_at,
                &format!("hist-attachment-{}:{index}", turn.id),
            );
            let skills = skills_from_inputs(inputs);
            let item_id = str_of(item, "id").filter(|id| !id.is_empty());
            let client_id = str_of(item, "clientId");
            if !content.is_empty() || !attachments.is_empty() || !skills.is_empty() {
                let mut message = Map::new();
                message.insert(
                    "id".into(),
                    json!(
                        item_id.map_or_else(
                            || format!("hist-user-{}:{index}", turn.id),
                            str::to_owned
                        )
                    ),
                );
                if let Some(item_id) = item_id {
                    message.insert("backendItemId".into(), json!(item_id));
                }
                if let Some(client_id) = client_id {
                    message.insert("clientUserMessageId".into(), json!(client_id));
                }
                message.insert("turnId".into(), json!(turn.id));
                message.insert("sessionId".into(), json!(options.session_id));
                message.insert("role".into(), json!("user"));
                message.insert("content".into(), json!(content));
                if !attachments.is_empty() {
                    message.insert("attachments".into(), Value::Array(attachments));
                }
                if !skills.is_empty() {
                    message.insert("skills".into(), Value::Array(skills));
                }
                message.insert("createdAt".into(), number(created_at));
                message.insert("status".into(), json!("done"));
                messages.push(Value::Object(message));
            }
            response_to = client_id.map(str::to_owned);
        }
        flush(&mut messages, &mut pending, &response_to, &mut index, true);
    }
    messages
}

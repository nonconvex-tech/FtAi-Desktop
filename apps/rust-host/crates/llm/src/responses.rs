//! OpenAI Responses（`POST {baseUrl}/responses`）。支持 Responses API 的托管或自定义模型走它。
//! 请求体与流式输出的解读照 pi-ai 1.1.0 的 openai-responses（`buildParams`、`convertResponsesMessages`、
//! `processResponsesStream`），按我们的网关用到的部分实现：不存储（`store: false`），推理要回加密内容，
//! 续聊同一个模型时把推理项、正文的消息 id 与工具调用的 item id 原样写回，这样上游能接着用推理。
//! 会话 id 作提示缓存的键（`prompt_cache_key`）与会话亲和的请求头，同一会话的请求落到同一处缓存。
//!
//! 重放签名的形状同 0.12 写下的会话：推理块的签名是整个 reasoning 项的 JSON（`JSON.stringify(item)`，键序保持服务端的），
//! 正文块的签名是 `{"v":1,"id":…,"phase":…}`，工具调用的 id 是 `call_id|item_id`。

use std::collections::{BTreeMap, HashMap};

use serde_json::{Map, Value, json};

use crate::Request;
use crate::context::{
    Assistant, Block, Content, Message, Part, Target, reserialize_arguments, short_hash, transform,
};
use crate::error::{ErrorCode, LlmError};
use crate::stream::{
    BlockKind, Decoder, FinishReason, Flow, Pending, StreamEvent, Usage, parse_json,
};

/// Responses 不接受小于 16 的 `max_output_tokens`（同 pi-ai）。
const MIN_OUTPUT_TOKENS: u32 = 16;
/// 提示缓存键的最长字符数（同 pi-ai 的 clampOpenAIPromptCacheKey）。
const PROMPT_CACHE_KEY_MAX: usize = 64;
/// pi-ai 会保留跨模型工具调用 item id 的 provider（OpenAI 原厂的几条路由）；其余的只做字符清理。
const TOOL_CALL_PROVIDERS: [&str; 3] = ["openai", "openai-codex", "opencode"];

/// id 的一段：非 `[A-Za-z0-9_-]` 换成 `_`，最长 64 字符，去掉结尾的 `_`。
fn normalize_id_part(part: &str) -> String {
    let sanitized: String = part
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    sanitized.trim_end_matches('_').to_owned()
}

/// 跨模型重放时的工具调用 id 规范化（pi-ai 的 convertResponsesMessages 里的 normalizeToolCallId）。
fn normalize_tool_call_id(id: &str, target: &Target, source: &Assistant) -> String {
    if !TOOL_CALL_PROVIDERS.contains(&target.provider) {
        return normalize_id_part(id);
    }
    let Some((call_id, item_id)) = id.split_once('|') else {
        return normalize_id_part(id);
    };
    // JS 的 split 取前两段：item id 里再有 `|` 时只到下一个 `|`
    let item_id = item_id.split('|').next().unwrap_or_default();
    let foreign = source.provider != target.provider || source.api != target.api;
    let mut item = if foreign {
        let normalized = format!("fc_{}", short_hash(item_id));
        normalized.chars().take(64).collect()
    } else {
        normalize_id_part(item_id)
    };
    if !item.starts_with("fc_") {
        item = normalize_id_part(&format!("fc_{item}"));
    }
    format!("{}|{item}", normalize_id_part(call_id))
}

/// 正文签名里的消息 id 与 phase（pi-ai 的 parseTextSignature）；不是 v1 的 JSON 时整个当作 id（旧格式）。
fn parse_text_signature(signature: &str) -> (String, Option<String>) {
    if signature.starts_with('{')
        && let Ok(parsed) = serde_json::from_str::<Value>(signature)
        && parsed["v"] == 1
        && let Some(id) = parsed["id"].as_str()
    {
        let phase = parsed["phase"]
            .as_str()
            .filter(|phase| matches!(*phase, "commentary" | "final_answer"))
            .map(str::to_owned);
        return (id.to_owned(), phase);
    }
    (signature.to_owned(), None)
}

/// pi-ai 的 encodeTextSignatureV1。
fn text_signature(id: &str, phase: Option<&str>) -> String {
    let mut payload = Map::new();
    payload.insert("v".into(), 1.into());
    payload.insert("id".into(), id.into());
    if let Some(phase) = phase {
        payload.insert("phase".into(), phase.into());
    }
    Value::Object(payload).to_string()
}

/// 转换后的历史变成 Responses 的 `input`。
fn input(request: &Request) -> Vec<Value> {
    let target = Target {
        api: request.model.api.as_str(),
        provider: &request.provider,
        model: &request.model.id,
    };
    // 网关不接受历史中段的 system：全部并进开头那条（pi-ai 的 collapseSystemMessages），推理模型用 developer 角色
    let mut system: Vec<&str> = Vec::new();
    if !request.context.system_prompt.is_empty() {
        system.push(&request.context.system_prompt);
    }
    for message in &request.context.messages {
        if let Message::System { text } = message
            && !text.is_empty()
        {
            system.push(text);
        }
    }
    let history: Vec<Message> = request
        .context
        .messages
        .iter()
        .filter(|message| !matches!(message, Message::System { .. }))
        .cloned()
        .collect();
    let history = transform(&history, &target, |id, source| {
        normalize_tool_call_id(id, &target, source)
    });

    let mut items: Vec<Value> = Vec::new();
    let system = system.join("\n\n");
    if !system.is_empty() {
        let role = if request.model.reasoning_efforts.is_empty() {
            "system"
        } else {
            "developer"
        };
        items.push(json!({ "role": role, "content": system }));
    }
    // 正文没有签名时的消息 id 按消息序号编（pi-ai 的 msgIndex）：没有产出任何项的回复不占序号
    let mut message_index = 0;
    for message in history {
        let produced = items.len();
        let assistant = matches!(message, Message::Assistant(_));
        match message {
            Message::System { .. } => {}
            Message::User {
                content: Content::Text(text),
            } => {
                items.push(
                    json!({ "role": "user", "content": [{ "type": "input_text", "text": text }] }),
                );
            }
            Message::User {
                content: Content::Parts(parts),
            } => {
                let content: Vec<Value> = parts.iter().map(input_part).collect();
                if !content.is_empty() {
                    items.push(json!({ "role": "user", "content": content }));
                }
            }
            Message::ToolResult {
                call_id, content, ..
            } => {
                let call_id = call_id.split('|').next().unwrap_or_default();
                let output = tool_output(&content.tool_parts(), request.model.images);
                items.push(
                    json!({ "type": "function_call_output", "call_id": call_id, "output": output }),
                );
            }
            Message::Assistant(assistant) => {
                let same_api = assistant.provider == target.provider && assistant.api == target.api;
                let different_model = same_api && assistant.model != target.model;
                let mut text_index = 0;
                for block in assistant.blocks {
                    match block {
                        // 只有同模型带签名的推理留到这里：原样写回整个推理项
                        Block::Thinking {
                            signature: Some(signature),
                            ..
                        } => {
                            if let Ok(item) = serde_json::from_str::<Value>(&signature) {
                                items.push(item);
                            }
                        }
                        Block::Thinking { .. } | Block::Redacted { .. } => {}
                        Block::Text { text, signature } => {
                            let (id, phase) = signature
                                .as_deref()
                                .map(parse_text_signature)
                                .unwrap_or_default();
                            let id = if id.is_empty() {
                                if text_index == 0 {
                                    format!("msg_pi_{message_index}")
                                } else {
                                    format!("msg_pi_{message_index}_{text_index}")
                                }
                            } else if id.chars().count() > 64 {
                                format!("msg_{}", short_hash(&id))
                            } else {
                                id
                            };
                            text_index += 1;
                            let mut item = json!({
                                "type": "message",
                                "role": "assistant",
                                "content": [{ "type": "output_text", "text": text, "annotations": [] }],
                                "status": "completed",
                                "id": id,
                            });
                            if let Some(phase) = phase {
                                item["phase"] = phase.into();
                            }
                            items.push(item);
                        }
                        Block::ToolCall {
                            id,
                            name,
                            arguments,
                            ..
                        } => {
                            let mut parts = id.split('|');
                            let call_id = parts.next().unwrap_or_default();
                            // 换了模型或 id 不是 fc_ 开头时不带 item id，免得上游按推理项配对校验
                            let item_id = parts
                                .next()
                                .filter(|item| !different_model && item.starts_with("fc_"));
                            let mut item = Map::new();
                            item.insert("type".into(), "function_call".into());
                            if let Some(item_id) = item_id {
                                item.insert("id".into(), item_id.into());
                            }
                            item.insert("call_id".into(), call_id.into());
                            item.insert("name".into(), name.into());
                            item.insert(
                                "arguments".into(),
                                reserialize_arguments(&arguments).into(),
                            );
                            items.push(Value::Object(item));
                        }
                    }
                }
            }
        }
        if !assistant || items.len() > produced {
            message_index += 1;
        }
    }
    items
}

/// 请求体，字段顺序同 pi-ai 的 buildParams。
pub(crate) fn body(request: &Request, max_tokens: u32) -> Value {
    let mut body = json!({
        "model": request.model.id,
        "input": input(request),
        "stream": true,
    });
    if let Some(session_id) = &request.session_id {
        let key: String = session_id.chars().take(PROMPT_CACHE_KEY_MAX).collect();
        body["prompt_cache_key"] = key.into();
    }
    body["store"] = false.into();
    body["max_output_tokens"] = max_tokens.max(MIN_OUTPUT_TOKENS).into();
    if let Some(temperature) = request.temperature {
        body["temperature"] = temperature.into();
    }
    if !request.context.tools.is_empty() {
        // Responses API 的 function tool 默认 strict=true；显式传 strict=false（同 pi-ai 与 Codex），
        // 避免带可选参数的工具被强行要求填满全部属性。
        body["tools"] = request
            .context
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.parameters(),
                    "strict": false,
                })
            })
            .collect::<Vec<_>>()
            .into();
    }
    if !request.model.reasoning_efforts.is_empty()
        && let Some(effort) = &request.reasoning_effort
    {
        body["reasoning"] = json!({ "effort": effort, "summary": "auto" });
        body["include"] = json!(["reasoning.encrypted_content"]);
    }
    body
}

/// 会话亲和的请求头：同一会话的请求带同一个 id；OpenRouter 用它自己的头（pi-ai 的 sessionAffinityFormat）。
pub(crate) fn session_headers(request: &Request, base_url: &str) -> Vec<(&'static str, String)> {
    let Some(id) = &request.session_id else {
        return Vec::new();
    };
    if base_url.contains("openrouter.ai") {
        vec![("x-session-id", id.clone())]
    } else {
        vec![
            ("session_id", id.clone()),
            ("x-client-request-id", id.clone()),
        ]
    }
}

/// 输出项所在的块。
enum Slot {
    Reasoning {
        index: usize,
        text: String,
    },
    Text {
        index: usize,
    },
    ToolCall {
        index: usize,
        id: String,
        name: String,
        partial: String,
    },
}

/// 逐个事件的解读状态。
#[derive(Default)]
pub(crate) struct ResponsesDecoder {
    next_index: usize,
    /// 按服务端的 `output_index`。
    slots: HashMap<u64, Slot>,
    /// 定稿的推理项：块序号与签名（终态事件里补齐加密内容时要改写）。
    reasoning: BTreeMap<usize, (String, Value)>,
    response_id: Option<String>,
    usage: Option<Usage>,
    /// 终态事件给出的结束原因；None 表示还没收到终态事件。
    status: Option<Result<FinishReason, String>>,
    tool_calls: usize,
    unfinished_calls: usize,
    any_content: bool,
    /// 至少收到过一段非空白可见正文或工具调用（纯思考块不算）。
    has_output: bool,
}

impl ResponsesDecoder {
    fn allocate(&mut self, kind: BlockKind, out: &mut Pending) -> usize {
        let index = self.next_index;
        self.next_index += 1;
        out.push_back(Ok(StreamEvent::BlockStart { index, kind }));
        index
    }

    fn create_slot(&mut self, output_index: u64, item: &Value, out: &mut Pending) {
        let slot = match item["type"].as_str() {
            Some("reasoning") => Slot::Reasoning {
                index: self.allocate(BlockKind::Reasoning, out),
                text: String::new(),
            },
            Some("message") => Slot::Text {
                index: self.allocate(BlockKind::Text, out),
            },
            Some("function_call") => {
                self.tool_calls += 1;
                self.unfinished_calls += 1;
                Slot::ToolCall {
                    index: self.allocate(BlockKind::ToolCall, out),
                    id: format!(
                        "{}|{}",
                        item["call_id"].as_str().unwrap_or_default(),
                        item["id"].as_str().unwrap_or_default()
                    ),
                    name: item["name"].as_str().unwrap_or_default().to_owned(),
                    partial: item["arguments"].as_str().unwrap_or_default().to_owned(),
                }
            }
            _ => return,
        };
        self.slots.insert(output_index, slot);
    }

    fn reasoning_delta(&mut self, output_index: u64, delta: &str, out: &mut Pending) {
        if let Some(Slot::Reasoning { index, text }) = self.slots.get_mut(&output_index) {
            text.push_str(delta);
            self.any_content = true;
            out.push_back(Ok(StreamEvent::ReasoningDelta {
                index: *index,
                text: delta.to_owned(),
            }));
        }
    }

    fn item_done(&mut self, output_index: u64, item: &Value, out: &mut Pending) {
        if !self.slots.contains_key(&output_index) {
            self.create_slot(output_index, item, out);
        }
        let Some(slot) = self.slots.remove(&output_index) else {
            return;
        };
        let joined = |key: &str, field: &str, separator: &str| {
            item[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|part| part[field].as_str())
                .collect::<Vec<_>>()
                .join(separator)
        };
        match slot {
            Slot::Reasoning { index, text } => {
                let summary = joined("summary", "text", "\n\n");
                let content = joined("content", "text", "\n\n");
                let text = [summary, content, text]
                    .into_iter()
                    .find(|text| !text.is_empty())
                    .unwrap_or_default();
                if !text.is_empty() {
                    self.any_content = true;
                }
                self.reasoning
                    .insert(index, (item.to_string(), item.clone()));
                out.push_back(Ok(StreamEvent::BlockEnd {
                    index,
                    text: Some(text),
                    signature: Some(item.to_string()),
                }));
            }
            Slot::Text { index } => {
                let text: String = item["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|part| {
                        if part["type"] == "output_text" {
                            part["text"].as_str()
                        } else {
                            part["refusal"].as_str()
                        }
                    })
                    .collect();
                if !text.is_empty() {
                    self.any_content = true;
                    if !text.trim().is_empty() {
                        self.has_output = true;
                    }
                }
                let signature = text_signature(
                    item["id"].as_str().unwrap_or_default(),
                    item["phase"].as_str(),
                );
                out.push_back(Ok(StreamEvent::BlockEnd {
                    index,
                    text: Some(text),
                    signature: Some(signature),
                }));
            }
            Slot::ToolCall {
                index,
                id,
                name,
                partial,
            } => {
                self.unfinished_calls -= 1;
                self.any_content = true;
                self.has_output = true;
                let arguments = item["arguments"]
                    .as_str()
                    .filter(|arguments| !arguments.is_empty())
                    .map_or(partial, str::to_owned);
                let arguments = if arguments.trim().is_empty() {
                    "{}".to_owned()
                } else {
                    arguments
                };
                out.push_back(Ok(StreamEvent::ToolCall {
                    index,
                    id,
                    name,
                    arguments,
                    signature: None,
                }));
            }
        }
    }

    /// 终态事件（completed、incomplete）：用量、结束原因，补齐只在终态里给出的加密推理内容。
    fn finalize(&mut self, response: &Value, out: &mut Pending) {
        if let Some(id) = response["id"].as_str() {
            self.response_id = Some(id.to_owned());
        }
        for item in response["output"].as_array().into_iter().flatten() {
            let Some(encrypted) = item
                .get("encrypted_content")
                .filter(|value| value.is_string())
            else {
                continue;
            };
            if item["type"] != "reasoning" {
                continue;
            }
            for (index, (signature, stored)) in &mut self.reasoning {
                if stored["id"] != item["id"] || stored.get("encrypted_content").is_some() {
                    continue;
                }
                stored["encrypted_content"] = encrypted.clone();
                *signature = stored.to_string();
                out.push_back(Ok(StreamEvent::BlockEnd {
                    index: *index,
                    text: None,
                    signature: Some(signature.clone()),
                }));
            }
        }
        if let Some(usage) = response.get("usage").filter(|usage| usage.is_object()) {
            let number =
                |pointer: &str| usage.pointer(pointer).and_then(Value::as_u64).unwrap_or(0);
            let cached = number("/input_tokens_details/cached_tokens");
            let cache_write = number("/input_tokens_details/cache_write_tokens");
            self.usage = Some(Usage {
                input_tokens: number("/input_tokens").saturating_sub(cached + cache_write),
                output_tokens: number("/output_tokens"),
                cache_read_tokens: cached,
                cache_write_tokens: cache_write,
                total_tokens: number("/total_tokens"),
            });
        }
        let status = response["status"].as_str();
        let incomplete = response
            .pointer("/incomplete_details/reason")
            .and_then(Value::as_str);
        self.status = Some(match status {
            None | Some("completed" | "in_progress" | "queued") => Ok(FinishReason::Stop),
            Some("incomplete") if incomplete == Some("max_output_tokens") => {
                Ok(FinishReason::MaxTokens)
            }
            Some("incomplete") => Err(incomplete.map_or_else(
                || "Response incomplete without a provider reason".to_owned(),
                |reason| format!("Response incomplete: {reason}"),
            )),
            Some(other) => Err(format!("Response {other}")),
        });
    }
}

impl Decoder for ResponsesDecoder {
    fn data(&mut self, data: &str, out: &mut Pending) -> Flow {
        if data == "[DONE]" {
            return Flow::End;
        }
        let Some(event) = parse_json(data, out) else {
            return Flow::Stop;
        };
        let output_index = event["output_index"].as_u64().unwrap_or(0);
        let delta = event["delta"].as_str().unwrap_or_default();
        match event["type"].as_str().unwrap_or_default() {
            "response.created" => {
                if let Some(id) = event.pointer("/response/id").and_then(Value::as_str) {
                    self.response_id = Some(id.to_owned());
                }
            }
            "response.output_item.added" => self.create_slot(output_index, &event["item"], out),
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                self.reasoning_delta(output_index, delta, out);
            }
            "response.reasoning_summary_part.done" => {
                self.reasoning_delta(output_index, "\n\n", out);
            }
            "response.output_text.delta" | "response.refusal.delta" => {
                if let Some(Slot::Text { index }) = self.slots.get(&output_index) {
                    self.any_content = true;
                    if !delta.trim().is_empty() {
                        self.has_output = true;
                    }
                    out.push_back(Ok(StreamEvent::TextDelta {
                        index: *index,
                        text: delta.to_owned(),
                    }));
                }
            }
            "response.function_call_arguments.delta" => {
                if let Some(Slot::ToolCall {
                    index,
                    id,
                    name,
                    partial,
                }) = self.slots.get_mut(&output_index)
                {
                    partial.push_str(delta);
                    out.push_back(Ok(StreamEvent::ToolCallDelta {
                        index: *index,
                        id: id.clone(),
                        name: name.clone(),
                        arguments_delta: delta.to_owned(),
                    }));
                }
            }
            "response.function_call_arguments.done" => {
                if let Some(Slot::ToolCall {
                    index,
                    id,
                    name,
                    partial,
                }) = self.slots.get_mut(&output_index)
                    && let Some(arguments) = event["arguments"].as_str()
                {
                    // 定稿比增量多出来的部分也作为增量给出（同 pi-ai）；对不上时只换定稿，不补增量
                    if let Some(rest) = arguments.strip_prefix(partial.as_str())
                        && !rest.is_empty()
                    {
                        out.push_back(Ok(StreamEvent::ToolCallDelta {
                            index: *index,
                            id: id.clone(),
                            name: name.clone(),
                            arguments_delta: rest.to_owned(),
                        }));
                    }
                    *partial = arguments.to_owned();
                }
            }
            "response.output_item.done" => self.item_done(output_index, &event["item"], out),
            "response.completed" | "response.incomplete" => {
                self.finalize(&event["response"], out);
            }
            "error" => {
                out.push_back(Err(LlmError::from_stream(&event)));
                return Flow::Stop;
            }
            "response.failed" => {
                let response = &event["response"];
                let error = if response.get("error").is_some_and(Value::is_object) {
                    LlmError::from_stream(response)
                } else if let Some(reason) = response
                    .pointer("/incomplete_details/reason")
                    .and_then(Value::as_str)
                {
                    LlmError::new(ErrorCode::Other, format!("incomplete: {reason}"))
                } else {
                    LlmError::new(
                        ErrorCode::Other,
                        "Unknown error (no error details in response)",
                    )
                };
                out.push_back(Err(error));
                return Flow::Stop;
            }
            _ => {}
        }
        Flow::Continue
    }

    fn finish(&mut self, out: &mut Pending) {
        if let Some(id) = self.response_id.take() {
            out.push_back(Ok(StreamEvent::ResponseId(id)));
        }
        if let Some(usage) = self.usage.take() {
            out.push_back(Ok(StreamEvent::Usage(usage)));
        }
        out.push_back(match self.status.take() {
            None => Err(LlmError::new(
                ErrorCode::Transport,
                "OpenAI Responses stream ended before a terminal response event",
            )),
            Some(Err(message)) => Err(LlmError::new(ErrorCode::Other, message)),
            Some(Ok(_)) if self.unfinished_calls > 0 => Err(LlmError::new(
                ErrorCode::Transport,
                "OpenAI Responses stream completed with an unfinished tool call",
            )),
            Some(Ok(_)) if !self.any_content => {
                Err(LlmError::new(ErrorCode::EmptyResponse, "empty response"))
            }
            // 非 max_tokens 结束却只有思考块或空白正文、没有任何可见输出或工具调用：
            // 归为可重试的 EmptyResponse，避免整轮静默结束。
            Some(Ok(reason)) if reason != FinishReason::MaxTokens && !self.has_output => {
                Err(LlmError::new(
                    ErrorCode::EmptyResponse,
                    "empty response (no visible output or tool calls)",
                ))
            }
            // 有工具调用时按工具调用结束（同 pi-ai 把 stop 改成 toolUse）
            Some(Ok(FinishReason::Stop)) if self.tool_calls > 0 => {
                Ok(StreamEvent::Finish(FinishReason::ToolCalls))
            }
            Some(Ok(reason)) => Ok(StreamEvent::Finish(reason)),
        });
    }
}

/// 用户内容的一块（pi-ai 的 convertResponsesMessages）：图片是 data URL，detail 为 auto。
fn input_part(part: &Part) -> Value {
    match part {
        Part::Text(text) => json!({ "type": "input_text", "text": text }),
        Part::Image { mime_type, data } => json!({
            "type": "input_image",
            "detail": "auto",
            "image_url": format!("data:{mime_type};base64,{data}"),
        }),
    }
}

/// 工具结果的 output（pi-ai 的 convertToolResultOutput）：没有图片或模型不收图时是文本，否则是文本与图片的数组。
fn tool_output(parts: &[Part], images: bool) -> Value {
    let text = parts
        .iter()
        .filter_map(|part| match part {
            Part::Text(text) => Some(text.as_str()),
            Part::Image { .. } => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    let image_parts: Vec<&Part> = parts
        .iter()
        .filter(|part| matches!(part, Part::Image { .. }))
        .collect();
    if image_parts.is_empty() || !images {
        return if !text.is_empty() {
            text.into()
        } else if !image_parts.is_empty() {
            "(see attached image)".into()
        } else {
            "(no tool output)".into()
        };
    }
    let mut output = Vec::new();
    if !text.is_empty() {
        output.push(json!({ "type": "input_text", "text": text }));
    }
    output.extend(image_parts.into_iter().map(input_part));
    output.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target<'a>(provider: &'a str) -> Target<'a> {
        Target {
            api: "openai-responses",
            provider,
            model: "m",
        }
    }

    fn source(provider: &str, api: &str) -> Assistant {
        Assistant {
            api: api.into(),
            provider: provider.into(),
            model: "x".into(),
            stop_reason: "toolUse".into(),
            blocks: Vec::new(),
        }
    }

    #[test]
    fn tool_call_ids_are_normalized_like_pi_ai() {
        let id = "call_00_ET_snHMPypawV0JaNuHhm7G9118|5cbe7831-c087-4504-a86a-4b093c4a647c";
        // 不是 OpenAI 原厂的路由：整段只做字符清理（期望值由 Node 里的同一段规则算出）
        assert_eq!(
            normalize_tool_call_id(
                id,
                &target("managed-ext"),
                &source("managed-ext", "foreign")
            ),
            "call_00_ET_snHMPypawV0JaNuHhm7G9118_5cbe7831-c087-4504-a86a-4b09"
        );
        assert_eq!(normalize_id_part("a.b__"), "a_b");
        // OpenAI 的路由：外来的 item id 换成 fc_ 加哈希
        let normalized = normalize_tool_call_id(
            "call_1|item",
            &target("openai"),
            &source("managed-ext", "x"),
        );
        assert_eq!(normalized, format!("call_1|fc_{}", short_hash("item")));
        assert_eq!(
            normalize_tool_call_id(
                "call_1|fc_1",
                &target("openai"),
                &source("openai", "openai-responses")
            ),
            "call_1|fc_1"
        );
    }

    #[test]
    fn text_signatures_round_trip() {
        let signature = text_signature("msg_1", Some("final_answer"));
        assert_eq!(signature, r#"{"v":1,"id":"msg_1","phase":"final_answer"}"#);
        assert_eq!(
            parse_text_signature(&signature),
            ("msg_1".to_owned(), Some("final_answer".to_owned()))
        );
        assert_eq!(parse_text_signature("legacy"), ("legacy".to_owned(), None));
    }
}

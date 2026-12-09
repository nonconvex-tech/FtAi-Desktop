//! Google Gemini API（`POST {baseUrl}/models/{model}:streamGenerateContent?alt=sse`）：Google AI Studio 官方接口与兼容
//! Gemini 原生协议的第三方网关。请求体与流式解读照 pi-ai 的 `google-generative-ai` / `google-shared`：
//!
//! - 鉴权头为 `x-goog-api-key`（见 [`crate::request_headers`]）；
//! - 历史中段的 system 消息并进顶层 `systemInstruction`（同 Responses、Anthropic Messages）；
//! - 思考控制按模型分：Gemini 3/4、Gemma 4 与 `-latest` 别名用 `thinkingLevel`（其中 Gemini 3.0 Pro 仅支持 `LOW`/`HIGH`，
//!   `medium` 降/升为 `HIGH`），Gemini 2.5 等按 `thinkingBudget`；未开启或未选思考强度时不发 `thinkingConfig`，避免不
//!   支持关闭思考的模型（如 2.5 Pro）报错；
//! - `thoughtSignature` 会在 `text`、`thought` 与 `functionCall` 三类 part 上出现，流式解读按块保留并写进重放状态，
//!   仅同模型且为合法 base64 时原样回放（包含仅有签名的空正文/空推理块）；
//! - 工具参数走 `parametersJsonSchema`，并将字符串/数字 `const` 改写成单值 `enum`（Gemini 在 `parametersJsonSchema` 中
//!   忽略 `const` 但认 `enum`）。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Map, Value, json};

use crate::Request;
use crate::context::{Block, Content, Message, Part, Target, replay_arguments_object, transform};
use crate::error::{ErrorCode, LlmError};
use crate::stream::{
    BlockKind, Decoder, FinishReason, Flow, Pending, StreamEvent, Usage, parse_json,
};

/// 服务端未返回或重复返回 `functionCall.id` 时用来生成唯一调用 id 的自增计数（同 pi-ai 的 `toolCallCounter`）。
static TOOL_CALL_COUNTER: AtomicU64 = AtomicU64::new(0);

/// 请求地址：`baseURL` 照 pi-ai 写法包含版本路径（官方为 `https://generativelanguage.googleapis.com/v1beta`），
/// 模型 id 已带 `models/` 前缀时先去掉，避免拼出重复的 `models/models/...`。
pub(crate) fn endpoint(base_url: &str, model_id: &str) -> String {
    let model = model_id.strip_prefix("models/").unwrap_or(model_id);
    format!("{base_url}/models/{model}:streamGenerateContent?alt=sse")
}

/// 从模型 id 中提取 Gemini 的主版本与可选次版本（不要求在开头，兼容带路由前缀如 `google/gemini-3.1-pro-preview`）。
/// 非 Gemini 或读不出版本号（如 `gemini-flash-latest`）时返回 None。
fn gemini_version(model_id: &str) -> Option<(u32, Option<u32>)> {
    let lower = model_id.to_ascii_lowercase();
    let mut rest = lower.as_str();
    while let Some(pos) = rest.find("gemini-") {
        let after = &rest[pos + "gemini-".len()..];
        let after = after.strip_prefix("live-").unwrap_or(after);
        let major_len = after.bytes().take_while(u8::is_ascii_digit).count();
        if major_len > 0
            && let Ok(major) = after[..major_len].parse::<u32>()
        {
            let tail = &after[major_len..];
            let minor = tail.strip_prefix('.').and_then(|s| {
                let len = s.bytes().take_while(u8::is_ascii_digit).count();
                (len > 0).then(|| s[..len].parse::<u32>().ok()).flatten()
            });
            return Some((major, minor));
        }
        rest = after;
    }
    None
}

/// 是否使用离散的 `thinkingLevel`（而不是按 token 计的 `thinkingBudget`），照 pi-ai 的 `usesGoogleThinkingLevel`。
fn uses_thinking_level(model_id: &str) -> bool {
    let lower = model_id.to_ascii_lowercase();
    if let Some((major, _)) = gemini_version(&lower) {
        if major >= 4 {
            return true;
        }
        if major == 3 && (lower.contains("-pro") || lower.contains("-flash")) {
            return true;
        }
    }
    let bare = lower
        .rsplit('/')
        .next()
        .unwrap_or(&lower)
        .trim_start_matches("models/");
    matches!(
        bare,
        "gemini-flash-latest" | "gemini-flash-lite-latest" | "gemini-pro-latest"
    ) || lower.contains("gemma-4")
        || lower.contains("gemma4")
}

/// Gemini 3.0 Pro（无次版本号，如 `gemini-3-pro-preview`）仅支持 `LOW` 与 `HIGH`，不支持 `MEDIUM` / `MINIMAL`。
fn is_gemini_3_0_pro(model_id: &str) -> bool {
    let lower = model_id.to_ascii_lowercase();
    matches!(gemini_version(&lower), Some((3, None))) && lower.contains("-pro")
}

/// 按模型 id 给 Gemini 2.5 系列的思考预算（照 pi-ai 的 `getGoogleBudget`），其余模型返回 `-1`（动态思考）。
fn thinking_budget(model_id: &str, level: &str) -> i32 {
    let lower = model_id.to_ascii_lowercase();
    if lower.contains("2.5-pro") {
        match level {
            "minimal" => 128,
            "low" => 2048,
            "medium" => 8192,
            _ => 32_768,
        }
    } else if lower.contains("2.5-flash-lite") {
        match level {
            "minimal" => 512,
            "low" => 2048,
            "medium" => 8192,
            _ => 24_576,
        }
    } else if lower.contains("2.5-flash") {
        match level {
            "minimal" => 128,
            "low" => 2048,
            "medium" => 8192,
            _ => 24_576,
        }
    } else {
        -1
    }
}

/// 组装 `generationConfig.thinkingConfig`。未开思考或未选档位时返回 None（省略该字段，避免不支持关闭思考的模型 400）。
fn thinking_config(request: &Request) -> Option<Value> {
    let effort = request
        .reasoning_effort
        .as_deref()
        .filter(|_| !request.model.reasoning_efforts.is_empty())?;
    // Gemini 最高档为 high，xhigh / max 折到 high（同 pi-ai 的 clampThinkingLevel）
    let level = match effort {
        "minimal" => "minimal",
        "low" => "low",
        "medium" => "medium",
        _ => "high",
    };
    if uses_thinking_level(&request.model.id) {
        let api_level = if is_gemini_3_0_pro(&request.model.id) {
            match level {
                "minimal" | "low" => "LOW",
                _ => "HIGH",
            }
        } else {
            match level {
                "minimal" => "MINIMAL",
                "low" => "LOW",
                "medium" => "MEDIUM",
                _ => "HIGH",
            }
        };
        Some(json!({
            "includeThoughts": true,
            "thinkingLevel": api_level,
        }))
    } else {
        Some(json!({
            "includeThoughts": true,
            "thinkingBudget": thinking_budget(&request.model.id, level),
        }))
    }
}

/// Google API 要求显式传递 `functionCall.id` / `functionResponse.id` 的模型（同 pi-ai 的 `requiresToolCallId`）。
fn requires_tool_call_id(model_id: &str) -> bool {
    let lower = model_id.to_ascii_lowercase();
    let bare = lower.strip_prefix("models/").unwrap_or(&lower);
    bare.starts_with("claude-")
        || bare.starts_with("gpt-oss-")
        || gemini_version(&lower).is_some_and(|(major, _)| major >= 3)
}

/// 是否支持在 `functionResponse.parts` 里直接内嵌图片（Gemini 3+ 与非 Gemini 模型支持；Gemini 2.x 需拆到单独的 user 消息）。
fn supports_multimodal_function_response(model_id: &str) -> bool {
    gemini_version(model_id).is_none_or(|(major, _)| major >= 3)
}

/// 跨模型重放时的工具调用 id 规范化（同 pi-ai 的 `convertMessages`）：需要 id 的模型只收 `[A-Za-z0-9_-]`，最长 64 字符。
fn normalize_tool_call_id(model_id: &str, id: &str) -> String {
    if !requires_tool_call_id(model_id) {
        return id.to_owned();
    }
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect()
}

/// 校验 Google API 的 `thoughtSignature`（`TYPE_BYTES` 必须为合法 base64，长度是 4 的倍数）。
fn is_valid_thought_signature(signature: &str) -> bool {
    if signature.is_empty() || !signature.len().is_multiple_of(4) {
        return false;
    }
    let bytes = signature.as_bytes();
    let pad = bytes.iter().rev().take_while(|&&b| b == b'=').count();
    if pad > 2 || pad == bytes.len() {
        return false;
    }
    bytes[..bytes.len() - pad]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

/// 仅在同模型且为合法 base64 时保留 `thoughtSignature`（避免把 OpenAI/Anthropic 签名发给 Gemini 引起 400）。
fn resolve_thought_signature<'a>(same_model: bool, signature: Option<&'a str>) -> Option<&'a str> {
    if !same_model {
        return None;
    }
    signature.filter(|sig| is_valid_thought_signature(sig))
}

/// 工具调用参数：Gemini 要 JSON 对象，解析不了或不是对象时当作空对象（同 pi-ai）。
fn inline_image(mime_type: &str, data: &str) -> Value {
    json!({ "inlineData": { "mimeType": mime_type, "data": data } })
}

/// JSON Schema 里键名映射子 schema 的字段（其键是属性/定义名，不是 schema 关键字）。
const JSON_SCHEMA_NAME_MAPS: [&str; 6] = [
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
    "dependencies",
];

/// JSON Schema 里直接承载子 schema 或子 schema 数组的字段。
const JSON_SCHEMA_SUBSCHEMAS: [&str; 16] = [
    "additionalProperties",
    "unevaluatedProperties",
    "propertyNames",
    "items",
    "prefixItems",
    "additionalItems",
    "unevaluatedItems",
    "contains",
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "if",
    "then",
    "else",
    "contentSchema",
];

/// 把 `parametersJsonSchema` 里的字符串/数字 `const` 改写成单值 `enum`（照 pi-ai 的 `rewriteConstAsEnum`）：
/// Gemini 在 `parametersJsonSchema` 里忽略 `const`，但遵守 `enum`。
fn rewrite_const_as_enum(schema: &Value, is_name_map: bool) -> Value {
    match schema {
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| rewrite_const_as_enum(item, false))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (key, value) in map {
                let rewritten = if is_name_map || JSON_SCHEMA_SUBSCHEMAS.contains(&key.as_str()) {
                    rewrite_const_as_enum(value, false)
                } else if JSON_SCHEMA_NAME_MAPS.contains(&key.as_str()) {
                    rewrite_const_as_enum(value, true)
                } else {
                    value.clone()
                };
                out.insert(key.clone(), rewritten);
            }
            if !is_name_map
                && !out.contains_key("enum")
                && let Some(const_val) = out.get("const")
                && (const_val.is_string() || const_val.is_number())
                && let Some(const_val) = out.remove("const")
            {
                out.insert("enum".to_owned(), Value::Array(vec![const_val]));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// 转换历史消息为 Gemini 的 `(systemInstruction 文本, contents 数组)`。
fn convert_messages(request: &Request) -> (String, Vec<Value>) {
    let target = Target {
        api: request.model.api.as_str(),
        provider: &request.provider,
        model: &request.model.id,
    };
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
    let model_id = &request.model.id;
    let history = transform(&history, &target, |id, _| {
        normalize_tool_call_id(model_id, id)
    });

    let include_id = requires_tool_call_id(model_id);
    let multimodal_fr = supports_multimodal_function_response(model_id);
    // `Message::ToolResult` 不自带工具名，从前面对应的 `Block::ToolCall` 记下 `call_id -> name`
    let mut call_names: HashMap<String, String> = HashMap::new();
    let mut contents: Vec<Value> = Vec::new();
    // Gemini < 3 不支持把图片嵌在 `functionResponse.parts` 里；等同一批连续工具结果全部合进一个 user turn 后再追加图片 turn，
    // 避免把并行的多个 `functionResponse` 拆成多轮 user 消息触发 Gemini 400
    let mut deferred_tool_images: Vec<Value> = Vec::new();
    let flush_tool_images = |contents: &mut Vec<Value>, images: &mut Vec<Value>| {
        if !images.is_empty() {
            let mut parts = Vec::with_capacity(images.len() + 1);
            parts.push(json!({ "text": "Tool result image:" }));
            parts.append(images);
            contents.push(json!({ "role": "user", "parts": parts }));
        }
    };

    for message in history {
        if !matches!(message, Message::ToolResult { .. }) {
            flush_tool_images(&mut contents, &mut deferred_tool_images);
        }
        match message {
            Message::System { .. } => {}
            Message::User {
                content: Content::Text(text),
            } => {
                if !text.is_empty() {
                    contents.push(json!({ "role": "user", "parts": [{ "text": text }] }));
                }
            }
            Message::User {
                content: Content::Parts(parts),
            } => {
                let converted: Vec<Value> = parts
                    .iter()
                    .filter_map(|part| match part {
                        Part::Text(text) if text.is_empty() => None,
                        Part::Text(text) => Some(json!({ "text": text })),
                        Part::Image { mime_type, data } if request.model.images => {
                            Some(inline_image(mime_type, data))
                        }
                        Part::Image { .. } => None,
                    })
                    .collect();
                if !converted.is_empty() {
                    contents.push(json!({ "role": "user", "parts": converted }));
                }
            }
            Message::Assistant(assistant) => {
                let same = assistant.provider == request.provider
                    && assistant.api == request.model.api.as_str()
                    && assistant.model == request.model.id;
                let mut parts: Vec<Value> = Vec::new();
                for block in assistant.blocks {
                    match block {
                        Block::Text { text, signature } => {
                            let sig = resolve_thought_signature(same, signature.as_deref());
                            // 空文本块平时跳过，但带 thoughtSignature 时必须原样回放，否则会破坏 Gemini 的推理链
                            if text.trim().is_empty() && sig.is_none() {
                                continue;
                            }
                            let mut part = json!({ "text": text });
                            if let Some(sig) = sig {
                                part["thoughtSignature"] = sig.into();
                            }
                            parts.push(part);
                        }
                        Block::Thinking { text, signature } => {
                            if same {
                                let sig = resolve_thought_signature(true, signature.as_deref());
                                if text.trim().is_empty() && sig.is_none() {
                                    continue;
                                }
                                let mut part = json!({ "thought": true, "text": text });
                                if let Some(sig) = sig {
                                    part["thoughtSignature"] = sig.into();
                                }
                                parts.push(part);
                            } else if !text.trim().is_empty() {
                                parts.push(json!({ "text": text }));
                            }
                        }
                        // 只有 Anthropic 产生加密推理，跨模型在 transform 已丢弃
                        Block::Redacted { .. } => {}
                        Block::ToolCall {
                            id,
                            name,
                            arguments,
                            signature,
                        } => {
                            call_names.insert(id.clone(), name.clone());
                            let sig = resolve_thought_signature(same, signature.as_deref());
                            let mut fc = json!({
                                "name": name,
                                "args": replay_arguments_object(&arguments),
                            });
                            if include_id {
                                fc["id"] = id.into();
                            }
                            let mut part = json!({ "functionCall": fc });
                            if let Some(sig) = sig {
                                part["thoughtSignature"] = sig.into();
                            }
                            parts.push(part);
                        }
                    }
                }
                if !parts.is_empty() {
                    contents.push(json!({ "role": "model", "parts": parts }));
                }
            }
            Message::ToolResult {
                call_id,
                content,
                is_error,
            } => {
                let tool_name = call_names
                    .get(&call_id)
                    .map(String::as_str)
                    .unwrap_or("unknown");
                let raw_parts = content.tool_parts();
                let mut texts: Vec<&str> = Vec::new();
                let mut images: Vec<Value> = Vec::new();
                for part in &raw_parts {
                    match part {
                        Part::Text(text) => texts.push(text.as_str()),
                        Part::Image { mime_type, data } if request.model.images => {
                            images.push(inline_image(mime_type, data));
                        }
                        Part::Image { .. } => {}
                    }
                }
                let text_result = texts.join("\n");
                let response_value = if !text_result.trim().is_empty() {
                    text_result
                } else if !images.is_empty() {
                    "(see attached image)".to_owned()
                } else {
                    String::new()
                };
                let response_obj = if is_error {
                    json!({ "error": response_value })
                } else {
                    json!({ "output": response_value })
                };
                let mut fr = json!({
                    "name": tool_name,
                    "response": response_obj,
                });
                if include_id {
                    fr["id"] = call_id.into();
                }
                if !images.is_empty() && multimodal_fr {
                    fr["parts"] = images.into();
                } else if !images.is_empty() {
                    deferred_tool_images.extend(images);
                }
                let fr_part = json!({ "functionResponse": fr });
                // 连续工具结果合并到同一条 user 消息中（Gemini 要求每轮 functionCall 对应单条包含全部 functionResponse 的 user turn）
                let append_to_last = contents.last().is_some_and(|last| {
                    last["role"] == "user"
                        && last["parts"].as_array().is_some_and(|parts| {
                            parts.iter().any(|p| p.get("functionResponse").is_some())
                        })
                });
                if append_to_last {
                    if let Some(parts) = contents
                        .last_mut()
                        .and_then(|last| last["parts"].as_array_mut())
                    {
                        parts.push(fr_part);
                    }
                } else {
                    contents.push(json!({ "role": "user", "parts": [fr_part] }));
                }
            }
        }
    }
    flush_tool_images(&mut contents, &mut deferred_tool_images);
    (system.join("\n\n"), contents)
}

/// 构造 Gemini `streamGenerateContent` 请求体。
pub(crate) fn body(request: &Request, max_tokens: u32) -> Value {
    let (system, contents) = convert_messages(request);
    let mut body = json!({ "contents": contents });
    if !system.is_empty() {
        body["systemInstruction"] = json!({ "parts": [{ "text": system }] });
    }
    if !request.context.tools.is_empty() {
        let declarations: Vec<Value> = request
            .context
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "parametersJsonSchema": rewrite_const_as_enum(tool.parameters(), false),
                })
            })
            .collect();
        body["tools"] = json!([{ "functionDeclarations": declarations }]);
    }
    let mut generation = Map::new();
    generation.insert("maxOutputTokens".to_owned(), max_tokens.into());
    if let Some(temperature) = request.temperature {
        generation.insert("temperature".to_owned(), temperature.into());
    }
    if !request.stop.is_empty() {
        generation.insert("stopSequences".to_owned(), request.stop.clone().into());
    }
    if let Some(thinking) = thinking_config(request) {
        generation.insert("thinkingConfig".to_owned(), thinking);
    }
    body["generationConfig"] = Value::Object(generation);
    body
}

/// 当前正在流式拼接的块（正文或思考）。切换到另一类块或遇到工具调用时定稿并下发 `BlockEnd`。
enum CurrentBlock {
    Text {
        index: usize,
        text: String,
        signature: Option<String>,
    },
    Thinking {
        index: usize,
        text: String,
        signature: Option<String>,
    },
}

/// Gemini SSE 流解码器。
pub(crate) struct GeminiDecoder {
    requested_model: String,
    next_index: usize,
    current: Option<CurrentBlock>,
    seen_tool_ids: HashSet<String>,
    has_tool_call: bool,
    any_content: bool,
    /// 至少收到过一段非空白可见正文或工具调用（纯思考块不算）。
    has_output: bool,
    received_chunks: usize,
    response_id: Option<String>,
    response_model: Option<String>,
    usage: Option<Usage>,
    finish: Option<Result<FinishReason, LlmError>>,
    prompt_block_error: Option<String>,
}

impl GeminiDecoder {
    pub(crate) fn new(requested_model: &str) -> GeminiDecoder {
        GeminiDecoder {
            requested_model: requested_model
                .strip_prefix("models/")
                .unwrap_or(requested_model)
                .to_owned(),
            next_index: 0,
            current: None,
            seen_tool_ids: HashSet::new(),
            has_tool_call: false,
            any_content: false,
            has_output: false,
            received_chunks: 0,
            response_id: None,
            response_model: None,
            usage: None,
            finish: None,
            prompt_block_error: None,
        }
    }

    fn allocate(&mut self, kind: BlockKind, out: &mut Pending) -> usize {
        let index = self.next_index;
        self.next_index += 1;
        out.push_back(Ok(StreamEvent::BlockStart { index, kind }));
        index
    }

    fn flush_current(&mut self, out: &mut Pending) {
        let Some(block) = self.current.take() else {
            return;
        };
        match block {
            CurrentBlock::Text {
                index,
                text,
                signature,
            }
            | CurrentBlock::Thinking {
                index,
                text,
                signature,
            } => {
                out.push_back(Ok(StreamEvent::BlockEnd {
                    index,
                    text: Some(text),
                    signature,
                }));
            }
        }
    }

    /// 格式化 `promptFeedback` 拦截说明（同 pi-ai 的 `formatGooglePromptBlockError`）。
    fn format_prompt_block(feedback: &Value) -> Option<String> {
        let reason = feedback.get("blockReason").and_then(Value::as_str)?;
        if reason.is_empty() {
            return None;
        }
        let mut details = vec![format!("Google prompt blocked: {reason}")];
        if let Some(msg) = feedback
            .get("blockReasonMessage")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            details.push(msg.to_owned());
        }
        if let Some(ratings) = feedback.get("safetyRatings").and_then(Value::as_array) {
            let formatted: Vec<String> = ratings
                .iter()
                .filter_map(|rating| {
                    let category = rating.get("category").and_then(Value::as_str)?;
                    match rating.get("probability").and_then(Value::as_str) {
                        Some(prob) if !prob.is_empty() => Some(format!("{category} ({prob})")),
                        _ => Some(category.to_owned()),
                    }
                })
                .collect();
            if !formatted.is_empty() {
                let plural = if formatted.len() == 1 { "" } else { "s" };
                details.push(format!("Safety rating{plural}: {}", formatted.join(", ")));
            }
        }
        Some(details.join(". "))
    }

    /// 映射 Gemini 的 `finishReason`（同 pi-ai 的 `mapStopReason`）。安全/内容拦截归为 `Refused`。
    fn finish_reason(reason: &str) -> Result<FinishReason, LlmError> {
        match reason {
            "STOP" => Ok(FinishReason::Stop),
            "MAX_TOKENS" | "CONTINUATION" => Ok(FinishReason::MaxTokens),
            "SAFETY"
            | "RECITATION"
            | "BLOCKLIST"
            | "PROHIBITED_CONTENT"
            | "SPII"
            | "IMAGE_SAFETY"
            | "IMAGE_PROHIBITED_CONTENT"
            | "IMAGE_RECITATION"
            | "IMAGE_OTHER" => Err(LlmError::unrecoverable(
                ErrorCode::Refused,
                format!("Provider stopped with: {reason}"),
            )),
            other => Err(LlmError::unrecoverable(
                ErrorCode::Other,
                format!("Provider stopped with: {other}"),
            )),
        }
    }

    fn update_usage(&mut self, metadata: &Value) {
        let count = |key: &str| metadata.get(key).and_then(Value::as_u64).unwrap_or(0);
        let prompt = count("promptTokenCount");
        let cached = count("cachedContentTokenCount");
        let candidates = count("candidatesTokenCount");
        let thoughts = count("thoughtsTokenCount");
        let input_tokens = prompt.saturating_sub(cached);
        let output_tokens = candidates + thoughts;
        let total = count("totalTokenCount");
        self.usage = Some(Usage {
            input_tokens,
            output_tokens,
            cache_read_tokens: cached,
            cache_write_tokens: 0,
            total_tokens: if total > 0 {
                total
            } else {
                input_tokens + output_tokens + cached
            },
        });
    }

    fn handle_text_part(
        &mut self,
        text: &str,
        is_thinking: bool,
        incoming_sig: Option<&str>,
        out: &mut Pending,
    ) {
        let matches_current = matches!(
            (&self.current, is_thinking),
            (Some(CurrentBlock::Thinking { .. }), true) | (Some(CurrentBlock::Text { .. }), false)
        );
        if !matches_current {
            self.flush_current(out);
            let kind = if is_thinking {
                BlockKind::Reasoning
            } else {
                BlockKind::Text
            };
            let index = self.allocate(kind, out);
            self.current = Some(if is_thinking {
                CurrentBlock::Thinking {
                    index,
                    text: String::new(),
                    signature: None,
                }
            } else {
                CurrentBlock::Text {
                    index,
                    text: String::new(),
                    signature: None,
                }
            });
        }
        if !text.is_empty() || incoming_sig.is_some() {
            self.any_content = true;
        }
        match self.current.as_mut() {
            Some(CurrentBlock::Thinking {
                index,
                text: buf,
                signature,
            }) => {
                buf.push_str(text);
                if let Some(sig) = incoming_sig {
                    *signature = Some(sig.to_owned());
                }
                if !text.is_empty() {
                    out.push_back(Ok(StreamEvent::ReasoningDelta {
                        index: *index,
                        text: text.to_owned(),
                    }));
                }
            }
            Some(CurrentBlock::Text {
                index,
                text: buf,
                signature,
            }) => {
                buf.push_str(text);
                if let Some(sig) = incoming_sig {
                    *signature = Some(sig.to_owned());
                }
                if !text.is_empty() {
                    if !text.trim().is_empty() {
                        self.has_output = true;
                    }
                    out.push_back(Ok(StreamEvent::TextDelta {
                        index: *index,
                        text: text.to_owned(),
                    }));
                }
            }
            None => {}
        }
    }

    fn handle_function_call(
        &mut self,
        fc: &Map<String, Value>,
        incoming_sig: Option<&str>,
        out: &mut Pending,
    ) {
        self.flush_current(out);
        let name = fc
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let provided = fc
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty());
        let id = match provided {
            Some(id) if !self.seen_tool_ids.contains(id) => id.to_owned(),
            _ => {
                let seq = TOOL_CALL_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
                format!("{name}_{seq}")
            }
        };
        self.seen_tool_ids.insert(id.clone());
        let args = fc
            .get("args")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}))
            .to_string();
        let index = self.allocate(BlockKind::ToolCall, out);
        out.push_back(Ok(StreamEvent::ToolCallDelta {
            index,
            id: id.clone(),
            name: name.clone(),
            arguments_delta: args.clone(),
        }));
        out.push_back(Ok(StreamEvent::ToolCall {
            index,
            id,
            name,
            arguments: args,
            signature: incoming_sig.map(str::to_owned),
        }));
        self.has_tool_call = true;
        self.any_content = true;
        self.has_output = true;
    }
}

impl Decoder for GeminiDecoder {
    fn data(&mut self, data: &str, out: &mut Pending) -> Flow {
        if data.is_empty() {
            return Flow::Continue;
        }
        if data == "[DONE]" {
            return Flow::End;
        }
        let Some(chunk) = parse_json(data, out) else {
            return Flow::Stop;
        };
        // 部分代理在 HTTP 200 的 SSE 流里以内联 error 对象报错
        if chunk.get("error").is_some() {
            out.push_back(Err(LlmError::from_stream(&chunk)));
            return Flow::Stop;
        }
        self.received_chunks += 1;
        if self.prompt_block_error.is_none()
            && let Some(feedback) = chunk.get("promptFeedback")
        {
            self.prompt_block_error = Self::format_prompt_block(feedback);
        }
        if self.response_id.is_none()
            && let Some(id) = chunk
                .get("responseId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        {
            self.response_id = Some(id.to_owned());
        }
        if let Some(model) = chunk
            .get("modelVersion")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            && model != self.requested_model
        {
            self.response_model = Some(model.to_owned());
        }
        if let Some(candidate) = chunk
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
        {
            if let Some(parts) = candidate
                .pointer("/content/parts")
                .and_then(Value::as_array)
            {
                for part in parts {
                    let sig = part
                        .get("thoughtSignature")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                        let is_thinking =
                            part.get("thought").and_then(Value::as_bool) == Some(true);
                        self.handle_text_part(text, is_thinking, sig, out);
                    }
                    if let Some(fc) = part.get("functionCall").and_then(Value::as_object) {
                        self.handle_function_call(fc, sig, out);
                    }
                }
            }
            if let Some(reason) = candidate
                .get("finishReason")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.finish = Some(Self::finish_reason(reason));
            }
        }
        if let Some(usage) = chunk.get("usageMetadata").filter(|value| value.is_object()) {
            self.update_usage(usage);
        }
        Flow::Continue
    }

    fn finish(&mut self, out: &mut Pending) {
        self.flush_current(out);
        if let Some(id) = self.response_id.take() {
            out.push_back(Ok(StreamEvent::ResponseId(id)));
        }
        if let Some(model) = self.response_model.take() {
            out.push_back(Ok(StreamEvent::ResponseModel(model)));
        }
        if let Some(usage) = self.usage.take() {
            out.push_back(Ok(StreamEvent::Usage(usage)));
        }
        out.push_back(match self.finish.take() {
            None => {
                if let Some(message) = self.prompt_block_error.take() {
                    Err(LlmError::unrecoverable(ErrorCode::Refused, message))
                } else {
                    let label = if self.received_chunks == 1 {
                        "chunk"
                    } else {
                        "chunks"
                    };
                    Err(LlmError::new(
                        ErrorCode::Transport,
                        format!(
                            "Google stream ended without a finish reason after receiving {} {label}",
                            self.received_chunks
                        ),
                    ))
                }
            }
            Some(Err(error)) => Err(error),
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
            Some(Ok(FinishReason::Stop)) if self.has_tool_call => {
                Ok(StreamEvent::Finish(FinishReason::ToolCalls))
            }
            Some(Ok(reason)) => Ok(StreamEvent::Finish(reason)),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoints_strip_duplicate_models_prefix() {
        assert_eq!(
            endpoint(
                "https://generativelanguage.googleapis.com/v1beta",
                "gemini-2.5-flash"
            ),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
        );
        assert_eq!(
            endpoint(
                "https://generativelanguage.googleapis.com/v1beta",
                "models/gemini-3.1-pro-preview"
            ),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse"
        );
    }

    #[test]
    fn detects_gemini_versions_and_thinking_mode() {
        assert_eq!(gemini_version("gemini-2.5-pro"), Some((2, Some(5))));
        assert_eq!(gemini_version("gemini-3-pro-preview"), Some((3, None)));
        assert_eq!(gemini_version("gemini-3.1-pro-preview"), Some((3, Some(1))));
        assert_eq!(gemini_version("google/gemini-4-argon"), Some((4, None)));
        assert_eq!(gemini_version("gemini-flash-latest"), None);

        assert!(!uses_thinking_level("gemini-2.5-pro"));
        assert!(!uses_thinking_level("gemini-2.5-flash"));
        assert!(uses_thinking_level("gemini-3-pro-preview"));
        assert!(uses_thinking_level("gemini-3.1-pro-preview"));
        assert!(uses_thinking_level("gemini-3-flash-preview"));
        assert!(uses_thinking_level("gemini-4-argon"));
        assert!(uses_thinking_level("gemini-flash-latest"));
        assert!(uses_thinking_level("gemma-4-27b-it"));
        assert!(is_gemini_3_0_pro("gemini-3-pro-preview"));
        assert!(!is_gemini_3_0_pro("gemini-3.1-pro-preview"));
    }

    #[test]
    fn validates_base64_thought_signatures() {
        assert!(is_valid_thought_signature("YWJj"));
        assert!(is_valid_thought_signature("YQ=="));
        assert!(!is_valid_thought_signature(""));
        assert!(!is_valid_thought_signature("reasoning_content"));
        assert!(!is_valid_thought_signature("{\"type\":\"reasoning\"}"));
        assert!(!is_valid_thought_signature("abc"));
    }

    #[test]
    fn rewrites_const_as_enum_without_touching_property_names() {
        let schema = json!({
            "type": "object",
            "properties": {
                "const": { "type": "string", "const": "fixed" },
                "count": { "type": "number", "const": 42 },
                "flag": { "type": "boolean", "const": true },
                "already": { "type": "string", "const": "a", "enum": ["a", "b"] }
            },
            "anyOf": [
                { "type": "object", "properties": { "mode": { "const": "fast" } } }
            ]
        });
        assert_eq!(
            rewrite_const_as_enum(&schema, false),
            json!({
                "type": "object",
                "properties": {
                    "const": { "type": "string", "enum": ["fixed"] },
                    "count": { "type": "number", "enum": [42] },
                    "flag": { "type": "boolean", "const": true },
                    "already": { "type": "string", "const": "a", "enum": ["a", "b"] }
                },
                "anyOf": [
                    { "type": "object", "properties": { "mode": { "enum": ["fast"] } } }
                ]
            })
        );
    }
}

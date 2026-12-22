//! Anthropic Messages（`POST {baseUrl}/v1/messages`）：Anthropic 官方、OpenRouter 的 Messages 接口与兼容这个协议的第三方服务。
//! 请求体与流式输出的解读照 pi-ai 1.1.0 的 anthropic-messages（`buildParams`、`convertMessages`、`streamAnthropic`）里
//! 用 API key 的那一支；Claude 订阅登录（OAuth）、服务端工具与中途改工具不做。
//!
//! 与 pi-ai 有意不同的几处：
//! - 不发 `temperature`：新的 Claude 模型发了就 400，开着思考时也不许；
//! - 历史中段的 system 消息并进开头的 `system`（同 Responses），不用 Claude 新模型才认的 `role: "system"`；
//! - 加密的推理（`redacted_thinking`）在会话里存空文本，不存 pi-ai 的英文占位。
//!
//! 思考的写法按模型分：Claude 4.6 起用 adaptive 加 effort，并要求服务端在历史被改过时丢掉对不上的思考块而不是报错
//! （[`BINDING_BETA`]）；更早的 Claude 与其他模型按预算（[`budget_tokens`]）。

use std::collections::HashMap;

use serde_json::{Value, json};

use crate::Request;
use crate::context::{Block, Content, Message, Part, Target, replay_arguments_object, transform};
use crate::error::{ErrorCode, LlmError};
use crate::stream::{
    BlockKind, Decoder, FinishReason, Flow, Pending, StreamEvent, Usage, parse_json,
};

/// 请求头 `anthropic-version`：兼容这个协议的第三方服务只认这一版。获取模型清单时也带它（providers 插件）。
pub const ANTHROPIC_VERSION: &str = "2023-06-01";
/// 思考块的绑定检查可以改成丢掉对不上的块（`thinking.block_binding`）。Claude 新模型核对每个思考块之前的 system、tools
/// 与更早的消息是否逐字未变：我们的图片卸载、延迟加载的工具与系统提示的变化都会改前缀，不开它时新账号上整步 400。
const BINDING_BETA: &str = "thinking-binding-controls-2026-08-01";
/// 按预算思考的 Claude 4 系列在工具调用之间也思考（pi-ai 对按预算的模型都加）。
const INTERLEAVED_BETA: &str = "interleaved-thinking-2025-05-14";
/// 思考预算的下限（服务端的要求）；输出上限放不下时这次不思考。
const MIN_BUDGET_TOKENS: u32 = 1024;
/// 按预算思考时至少给回答留的输出（pi-ai 的 MIN_ANSWER_TOKENS）。
const MIN_ANSWER_TOKENS: u32 = 1024;

/// 请求地址：`baseURL` 照 Anthropic SDK 的写法不带 `/v1`；用户填的地址末尾已经是 `/v1` 时不再补。
pub(crate) fn endpoint(base_url: &str) -> String {
    if base_url.ends_with("/v1") {
        format!("{base_url}/messages")
    } else {
        format!("{base_url}/v1/messages")
    }
}

/// 模型的思考写法。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Thinking {
    /// 不发，按模型自己的默认（不能选思考强度或这次没选，又不是默认就思考的 Claude 5 系列）。
    Off,
    /// Claude 4.6 起：`{type: adaptive}`，选了思考强度时加 `output_config.effort`。Claude 5 系列默认就思考，没选强度时
    /// 也这样发：要显示推理摘要，历史被改过时也要丢掉对不上的思考块而不是报错。
    Adaptive { effort: Option<String> },
    /// 更早的 Claude 与其他模型：`{type: enabled, budget_tokens}`。`claude` 表示是 Claude，要开工具调用之间的思考。
    Budget { tokens: u32, claude: bool },
}

/// 模型 id 里的 Claude 版本：从 `claude-` 起读（前面的路由前缀如 `anthropic/`、`us.anthropic.` 不看），点换成连字符，按出现
/// 顺序取前两个数字作主、次版本；第二个数字是日期（如 `claude-sonnet-4-20250514`）时次版本为 0。OpenRouter 的 Messages
/// 接口给的 id 带上下文的后缀（如 `claude-sonnet-4.6[1m]`），方括号也当分隔。不是 Claude 时为 None；是 Claude 而读不出版本（如
/// OpenRouter 的 `claude-sonnet-latest`）时版本为 None，按新模型处理。
fn claude_version(model: &str) -> Option<Option<(u32, u32)>> {
    let lower = model.to_ascii_lowercase().replace('.', "-");
    let start = lower.find("claude-")?;
    let numbers: Vec<u32> = lower[start..]
        .split(['-', '@', ':', '/', '[', ']'])
        .filter_map(|part| part.parse().ok())
        .collect();
    Some(match numbers.as_slice() {
        [] => None,
        [major] => Some((*major, 0)),
        [major, minor, ..] => Some((*major, if *minor < 100 { *minor } else { 0 })),
    })
}

/// 档位对应的思考预算（pi-ai 的 DEFAULT_THINKING_BUDGETS；xhigh 与 max 按 high，同 pi-ai 的 clampReasoning）。
fn budget_tokens(effort: &str) -> u32 {
    match effort {
        "minimal" => 1024,
        "low" => 2048,
        "medium" => 8192,
        _ => 16384,
    }
}

fn thinking(request: &Request, max_tokens: u32) -> Thinking {
    let version = claude_version(&request.model.id);
    // 读不出版本的 Claude（如 OpenRouter 的 latest 别名）按新模型
    let thinks_by_default = version.is_some_and(|version| version.is_none_or(|v| v >= (5, 0)));
    let Some(effort) = request
        .reasoning_effort
        .as_deref()
        .filter(|_| !request.model.reasoning_efforts.is_empty())
    else {
        return if thinks_by_default {
            Thinking::Adaptive { effort: None }
        } else {
            Thinking::Off
        };
    };
    match version {
        // Claude 4.6 起才认 adaptive；4.6 那一代没有 xhigh 档，降为 high
        Some(version) if version.is_none_or(|version| version >= (4, 6)) => Thinking::Adaptive {
            effort: Some(if version == Some((4, 6)) && effort == "xhigh" {
                "high".to_owned()
            } else {
                effort.to_owned()
            }),
        },
        _ => {
            let tokens = budget_tokens(effort).min(max_tokens.saturating_sub(MIN_ANSWER_TOKENS));
            if tokens < MIN_BUDGET_TOKENS {
                Thinking::Off
            } else {
                Thinking::Budget {
                    tokens,
                    claude: version.is_some(),
                }
            }
        }
    }
}

/// 提示缓存的断点：5 分钟有效期（同 pi-ai 的默认 short）。
fn cache_control() -> Value {
    json!({ "type": "ephemeral" })
}

/// 跨模型重放时的工具调用 id 规范化（pi-ai 的 normalizeToolCallId）：服务端只收 `[A-Za-z0-9_-]`，最长 64 字符。
fn normalize_tool_call_id(id: &str) -> String {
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

fn image(mime_type: &str, data: &str) -> Value {
    json!({ "type": "image", "source": { "type": "base64", "media_type": mime_type, "data": data } })
}

/// 工具结果的内容（pi-ai 的 convertContentBlocks）：只有文本时以换行相连成一段；有图片时是块的数组，只有图片时前面补一句
/// 说明。模型不收图时图片不发（Agent 核心通常已经换成了文字说明）。
fn tool_result_content(content: &Content, images: bool) -> Value {
    let parts: Vec<Part> = content
        .tool_parts()
        .into_iter()
        .filter(|part| images || matches!(part, Part::Text(_)))
        .collect();
    let has_image = parts.iter().any(|part| matches!(part, Part::Image { .. }));
    if !has_image {
        return parts
            .iter()
            .filter_map(|part| match part {
                Part::Text(text) => Some(text.as_str()),
                Part::Image { .. } => None,
            })
            .collect::<Vec<_>>()
            .join("\n")
            .into();
    }
    let mut blocks: Vec<Value> = parts
        .iter()
        .map(|part| match part {
            Part::Text(text) => json!({ "type": "text", "text": text }),
            Part::Image { mime_type, data } => image(mime_type, data),
        })
        .collect();
    if !parts.iter().any(|part| matches!(part, Part::Text(_))) {
        blocks.insert(0, json!({ "type": "text", "text": "(see attached image)" }));
    }
    blocks.into()
}

/// 工具调用参数：服务端要 JSON 对象，解析不了或不是对象的当作空对象（同 pi-ai）。
/// 一段助手回复的内容块（pi-ai 的 convertMessages 里 assistant 那一支）。只有同模型带签名的推理与加密推理留到这里
/// （见 [`transform`]）；没有签名的推理（如中断的流）当作正文。
fn assistant_blocks(blocks: Vec<Block>) -> Vec<Value> {
    let mut out = Vec::new();
    for block in blocks {
        match block {
            Block::Text { text, .. } => {
                if !text.trim().is_empty() {
                    out.push(json!({ "type": "text", "text": text }));
                }
            }
            Block::Redacted { data } => {
                out.push(json!({ "type": "redacted_thinking", "data": data }));
            }
            Block::Thinking { text, signature } => {
                match signature.filter(|signature| !signature.trim().is_empty()) {
                    Some(signature) => out.push(
                        json!({ "type": "thinking", "thinking": text, "signature": signature }),
                    ),
                    None if text.trim().is_empty() => {}
                    None => out.push(json!({ "type": "text", "text": text })),
                }
            }
            Block::ToolCall {
                id,
                name,
                arguments,
                ..
            } => out.push(json!({ "type": "tool_use", "id": id, "name": name, "input": replay_arguments_object(&arguments) })),
        }
    }
    out
}

/// 转换后的历史变成 `messages`；中段的 system 消息并进开头，返回合并后的系统提示。
fn messages(request: &Request) -> (String, Vec<Value>) {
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
    let history = transform(&history, &target, |id, _| normalize_tool_call_id(id));

    let mut out: Vec<Value> = Vec::new();
    // 连续的工具结果合成一条 user 消息（pi-ai：有的兼容服务要求这样）
    let mut tool_results: Vec<Value> = Vec::new();
    let flush = |out: &mut Vec<Value>, results: &mut Vec<Value>| {
        if !results.is_empty() {
            out.push(json!({ "role": "user", "content": std::mem::take(results) }));
        }
    };
    for message in history {
        if !matches!(message, Message::ToolResult { .. }) {
            flush(&mut out, &mut tool_results);
        }
        match message {
            Message::System { .. } => {}
            Message::User {
                content: Content::Text(text),
            } => {
                if !text.trim().is_empty() {
                    out.push(json!({ "role": "user", "content": text }));
                }
            }
            Message::User {
                content: Content::Parts(parts),
            } => {
                let content: Vec<Value> = parts
                    .iter()
                    .filter_map(|part| match part {
                        Part::Text(text) if text.trim().is_empty() => None,
                        Part::Text(text) => Some(json!({ "type": "text", "text": text })),
                        Part::Image { mime_type, data } => Some(image(mime_type, data)),
                    })
                    .collect();
                if !content.is_empty() {
                    out.push(json!({ "role": "user", "content": content }));
                }
            }
            Message::ToolResult {
                call_id,
                content,
                is_error,
            } => tool_results.push(json!({
                "type": "tool_result",
                "tool_use_id": call_id,
                "content": tool_result_content(&content, request.model.images),
                "is_error": is_error,
            })),
            Message::Assistant(assistant) => {
                let blocks = assistant_blocks(assistant.blocks);
                if !blocks.is_empty() {
                    out.push(json!({ "role": "assistant", "content": blocks }));
                }
            }
        }
    }
    flush(&mut out, &mut tool_results);

    // 最后一条 user 消息的最后一块标缓存断点，缓存到这里为止的历史（pi-ai 的 convertMessages 末尾）
    if let Some(last) = out.last_mut()
        && last["role"] == "user"
    {
        if let Some(text) = last["content"].as_str() {
            last["content"] =
                json!([{ "type": "text", "text": text, "cache_control": cache_control() }]);
        } else if let Some(block) = last["content"]
            .as_array_mut()
            .and_then(|blocks| blocks.last_mut())
        {
            block["cache_control"] = cache_control();
        }
    }
    (system.join("\n\n"), out)
}

/// 请求体，字段顺序同 pi-ai 的 buildParams。思考要的 beta 由 [`headers`] 按同样的判断加上。
pub(crate) fn body(request: &Request, max_tokens: u32) -> Value {
    let (system, messages) = messages(request);
    let mut body = json!({
        "model": request.model.id,
        "messages": messages,
        "max_tokens": max_tokens,
        "stream": true,
    });
    if let Some(service_tier) = &request.service_tier {
        body["service_tier"] = service_tier.clone().into();
    }
    if !system.is_empty() {
        body["system"] =
            json!([{ "type": "text", "text": system, "cache_control": cache_control() }]);
    }
    if !request.context.tools.is_empty() {
        let last = request.context.tools.len() - 1;
        body["tools"] = request
            .context
            .tools
            .iter()
            .enumerate()
            .map(|(index, tool)| {
                let mut spec = json!({
                    "name": tool.name,
                    "description": tool.description,
                    "input_schema": tool.parameters(),
                });
                if index == last {
                    spec["cache_control"] = cache_control();
                }
                spec
            })
            .collect::<Vec<_>>()
            .into();
    }
    match thinking(request, max_tokens) {
        Thinking::Off => {}
        Thinking::Adaptive { effort } => {
            // 推理默认不显示（omitted）时思考块是空的，界面看不到推理过程
            body["thinking"] = json!({
                "type": "adaptive",
                "display": "summarized",
                "block_binding": { "prefix_mismatch_behavior": "drop_block" },
            });
            if let Some(effort) = effort {
                body["output_config"] = json!({ "effort": effort });
            }
        }
        Thinking::Budget { tokens, .. } => {
            body["thinking"] = json!({ "type": "enabled", "budget_tokens": tokens });
        }
    }
    if !request.stop.is_empty() {
        body["stop_sequences"] = request.stop.clone().into();
    }
    body
}

/// 随请求发的头：协议版本、思考要的 beta，以及 OpenRouter 的会话亲和（pi-ai 的 sessionAffinityFormat）。
pub(crate) fn headers(request: &Request, base_url: &str) -> Vec<(&'static str, String)> {
    let mut headers = vec![("anthropic-version", ANTHROPIC_VERSION.to_owned())];
    match thinking(request, request.max_tokens()) {
        Thinking::Adaptive { .. } => headers.push(("anthropic-beta", BINDING_BETA.to_owned())),
        Thinking::Budget { claude: true, .. } => {
            headers.push(("anthropic-beta", INTERLEAVED_BETA.to_owned()));
        }
        _ => {}
    }
    if let Some(id) = &request.session_id
        && base_url.contains("openrouter.ai")
    {
        headers.push(("x-session-id", id.clone()));
    }
    headers
}

/// 内容块所在的块。
enum Slot {
    Text {
        index: usize,
        text: String,
    },
    Thinking {
        index: usize,
        text: String,
        signature: String,
    },
    Redacted {
        index: usize,
        data: String,
    },
    ToolUse {
        index: usize,
        id: String,
        name: String,
        partial: String,
    },
}

/// 逐个事件的解读状态。
pub(crate) struct MessagesDecoder {
    requested_model: String,
    next_index: usize,
    /// 按服务端的内容块序号。
    slots: HashMap<u64, Slot>,
    response_id: Option<String>,
    response_model: Option<String>,
    usage: Option<Usage>,
    started: bool,
    stopped: bool,
    /// `message_delta` 给出的结束原因；None 表示还没收到。
    finish: Option<Result<FinishReason, LlmError>>,
    any_content: bool,
    /// 至少收到过一段非空白可见正文或工具调用（纯思考/加密思考块不算）。
    has_output: bool,
}

impl MessagesDecoder {
    pub(crate) fn new(requested_model: &str) -> MessagesDecoder {
        MessagesDecoder {
            requested_model: requested_model.to_owned(),
            next_index: 0,
            slots: HashMap::new(),
            response_id: None,
            response_model: None,
            usage: None,
            started: false,
            stopped: false,
            finish: None,
            any_content: false,
            has_output: false,
        }
    }

    fn allocate(&mut self, kind: BlockKind, out: &mut Pending) -> usize {
        let index = self.next_index;
        self.next_index += 1;
        out.push_back(Ok(StreamEvent::BlockStart { index, kind }));
        index
    }

    /// 用量：后到的事件里给了的字段覆盖先到的（pi-ai：有的代理在 message_delta 里不给输入）。
    fn usage(&mut self, usage: &Value) {
        let current = self.usage.get_or_insert_with(Usage::default);
        let number = |key: &str| usage.get(key).and_then(Value::as_u64);
        if let Some(value) = number("input_tokens") {
            current.input_tokens = value;
        }
        if let Some(value) = number("output_tokens") {
            current.output_tokens = value;
        }
        if let Some(value) = number("cache_read_input_tokens") {
            current.cache_read_tokens = value;
        }
        if let Some(value) = number("cache_creation_input_tokens") {
            current.cache_write_tokens = value;
        }
        // 服务端不给总数，按各项加起来（同 pi-ai）
        current.total_tokens = current.input_tokens
            + current.output_tokens
            + current.cache_read_tokens
            + current.cache_write_tokens;
    }

    fn block_start(&mut self, at: u64, block: &Value, out: &mut Pending) {
        let slot = match block["type"].as_str() {
            Some("text") => {
                let index = self.allocate(BlockKind::Text, out);
                let text = block["text"].as_str().unwrap_or_default().to_owned();
                if !text.is_empty() {
                    self.any_content = true;
                    if !text.trim().is_empty() {
                        self.has_output = true;
                    }
                    out.push_back(Ok(StreamEvent::TextDelta {
                        index,
                        text: text.clone(),
                    }));
                }
                Slot::Text { index, text }
            }
            Some("thinking") => {
                let index = self.allocate(BlockKind::Reasoning, out);
                let text = block["thinking"].as_str().unwrap_or_default().to_owned();
                if !text.is_empty() {
                    out.push_back(Ok(StreamEvent::ReasoningDelta {
                        index,
                        text: text.clone(),
                    }));
                }
                Slot::Thinking {
                    index,
                    text,
                    signature: block["signature"].as_str().unwrap_or_default().to_owned(),
                }
            }
            Some("redacted_thinking") => Slot::Redacted {
                index: self.allocate(BlockKind::Reasoning, out),
                data: block["data"].as_str().unwrap_or_default().to_owned(),
            },
            Some("tool_use") => Slot::ToolUse {
                index: self.allocate(BlockKind::ToolCall, out),
                id: block["id"].as_str().unwrap_or_default().to_owned(),
                name: block["name"].as_str().unwrap_or_default().to_owned(),
                partial: String::new(),
            },
            // 服务端工具、换模型的标记等我们不用的块
            _ => return,
        };
        self.slots.insert(at, slot);
    }

    fn block_delta(&mut self, at: u64, delta: &Value, out: &mut Pending) {
        let Some(slot) = self.slots.get_mut(&at) else {
            return;
        };
        let piece = |key: &str| delta[key].as_str().unwrap_or_default().to_owned();
        match (delta["type"].as_str().unwrap_or_default(), slot) {
            ("text_delta", Slot::Text { index, text }) => {
                let piece = piece("text");
                text.push_str(&piece);
                self.any_content = true;
                if !piece.trim().is_empty() {
                    self.has_output = true;
                }
                out.push_back(Ok(StreamEvent::TextDelta {
                    index: *index,
                    text: piece,
                }));
            }
            ("thinking_delta", Slot::Thinking { index, text, .. }) => {
                let piece = piece("thinking");
                text.push_str(&piece);
                out.push_back(Ok(StreamEvent::ReasoningDelta {
                    index: *index,
                    text: piece,
                }));
            }
            ("signature_delta", Slot::Thinking { signature, .. }) => {
                signature.push_str(&piece("signature"));
            }
            (
                "input_json_delta",
                Slot::ToolUse {
                    index,
                    id,
                    name,
                    partial,
                },
            ) => {
                let piece = piece("partial_json");
                partial.push_str(&piece);
                out.push_back(Ok(StreamEvent::ToolCallDelta {
                    index: *index,
                    id: id.clone(),
                    name: name.clone(),
                    arguments_delta: piece,
                }));
            }
            _ => {}
        }
    }

    fn block_stop(&mut self, at: u64, out: &mut Pending) {
        let Some(slot) = self.slots.remove(&at) else {
            return;
        };
        // 推理（含加密的）也算有内容：Claude 新模型默认不显示推理，思考块的文本是空的，但只有签名的块也要写回
        match slot {
            Slot::Text { index, text } => out.push_back(Ok(StreamEvent::BlockEnd {
                index,
                text: Some(text),
                signature: None,
            })),
            Slot::Thinking {
                index,
                text,
                signature,
            } => {
                self.any_content = true;
                out.push_back(Ok(StreamEvent::BlockEnd {
                    index,
                    text: Some(text),
                    signature: (!signature.is_empty()).then_some(signature),
                }));
            }
            Slot::Redacted { index, data } => {
                self.any_content = true;
                out.push_back(Ok(StreamEvent::Redacted { index, data }));
            }
            Slot::ToolUse {
                index,
                id,
                name,
                partial,
            } => {
                self.any_content = true;
                self.has_output = true;
                out.push_back(Ok(StreamEvent::ToolCall {
                    index,
                    id,
                    name,
                    arguments: if partial.trim().is_empty() {
                        "{}".to_owned()
                    } else {
                        partial
                    },
                    signature: None,
                }));
            }
        }
    }

    /// 结束原因（pi-ai 的 mapStopReason）。拒答与内容过滤按失败结束这一步，不重试。
    fn stop_reason(reason: &str, details: &Value) -> Result<FinishReason, LlmError> {
        match reason {
            // pause_turn 只在服务端工具时出现；stop_sequence 是我们给的停止词
            "end_turn" | "pause_turn" | "stop_sequence" => Ok(FinishReason::Stop),
            "max_tokens" => Ok(FinishReason::MaxTokens),
            "tool_use" => Ok(FinishReason::ToolCalls),
            "model_context_window_exceeded" => Err(LlmError::new(
                ErrorCode::ContextWindowExceeded,
                "model_context_window_exceeded",
            )),
            "refusal" => Err(LlmError::unrecoverable(
                ErrorCode::Refused,
                details["explanation"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                    .unwrap_or("The model refused to complete the request"),
            )),
            other => Err(LlmError::unrecoverable(
                ErrorCode::Other,
                format!("Provider stopped with: {other}"),
            )),
        }
    }
}

impl Decoder for MessagesDecoder {
    fn data(&mut self, data: &str, out: &mut Pending) -> Flow {
        let Some(event) = parse_json(data, out) else {
            return Flow::Stop;
        };
        let at = event["index"].as_u64().unwrap_or(0);
        match event["type"].as_str().unwrap_or_default() {
            "message_start" => {
                self.started = true;
                let message = &event["message"];
                if let Some(id) = message["id"].as_str() {
                    self.response_id = Some(id.to_owned());
                }
                if let Some(model) = message["model"].as_str()
                    && model != self.requested_model
                {
                    self.response_model = Some(model.to_owned());
                }
                if let Some(usage) = message.get("usage").filter(|usage| usage.is_object()) {
                    self.usage(usage);
                }
            }
            "content_block_start" => self.block_start(at, &event["content_block"], out),
            "content_block_delta" => self.block_delta(at, &event["delta"], out),
            "content_block_stop" => self.block_stop(at, out),
            "message_delta" => {
                if let Some(reason) = event.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    let details = event
                        .pointer("/delta/stop_details")
                        .cloned()
                        .unwrap_or(Value::Null);
                    self.finish = Some(Self::stop_reason(reason, &details));
                }
                if let Some(usage) = event.get("usage").filter(|usage| usage.is_object()) {
                    self.usage(usage);
                }
            }
            "message_stop" => {
                self.stopped = true;
                return Flow::End;
            }
            "error" => {
                out.push_back(Err(LlmError::from_stream(&event)));
                return Flow::Stop;
            }
            // ping 与以后新加的事件
            _ => {}
        }
        Flow::Continue
    }

    fn finish(&mut self, out: &mut Pending) {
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
            None => Err(LlmError::new(
                ErrorCode::Transport,
                "Anthropic stream ended without a stop reason",
            )),
            Some(_) if self.started && !self.stopped => Err(LlmError::new(
                ErrorCode::Transport,
                "Anthropic stream ended before message_stop",
            )),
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
            Some(Ok(reason)) => Ok(StreamEvent::Finish(reason)),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_versions_are_read_from_the_model_id() {
        for (id, expected) in [
            ("claude-opus-5-5", Some(Some((5, 5)))),
            ("anthropic/claude-sonnet-4.6", Some(Some((4, 6)))),
            ("anthropic/claude-sonnet-4.6[1m]", Some(Some((4, 6)))),
            ("anthropic/claude-haiku-5.5[1m]", Some(Some((5, 5)))),
            ("claude-sonnet-4-20250514", Some(Some((4, 0)))),
            ("claude-opus-4-1-20250805", Some(Some((4, 1)))),
            ("claude-3-5-sonnet-20241022", Some(Some((3, 5)))),
            (
                "us.anthropic.claude-haiku-4-5-20251001-v1:0",
                Some(Some((4, 5))),
            ),
            ("~anthropic/claude-sonnet-latest", Some(None)),
            ("deepseek-v4-flash", None),
        ] {
            assert_eq!(claude_version(id), expected, "{id}");
        }
    }

    #[test]
    fn endpoints_add_v1_once() {
        assert_eq!(
            endpoint("https://api.anthropic.com"),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            endpoint("https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/messages"
        );
    }

    fn request(model: &str, effort: Option<&str>) -> Request {
        Request {
            provider: "p".into(),
            model: ftai_ext::ModelSpec {
                id: model.into(),
                name: model.into(),
                api: ftai_ext::ModelApi::AnthropicMessages,
                context_window: 200_000,
                max_output_tokens: 32_000,
                reasoning_efforts: vec!["low".into(), "high".into()],
                default_reasoning_effort: None,
                images: false,
                hidden: false,
                reserve_output: false,
                compat: None,
            },
            context: crate::context::Context::default(),
            reasoning_effort: effort.map(str::to_owned),
            service_tier: None,
            batch_deadline_minutes: None,
            session_id: Some("s1".into()),
            max_output_tokens: None,
            temperature: None,
            stop: Vec::new(),
        }
    }

    #[test]
    fn headers_carry_the_version_and_the_thinking_beta() {
        let names = |model: &str, effort: Option<&str>, base: &str| {
            headers(&request(model, effort), base)
                .into_iter()
                .map(|(name, value)| format!("{name}={value}"))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names("claude-opus-5-5", Some("high"), "https://api.anthropic.com"),
            [
                "anthropic-version=2023-06-01",
                "anthropic-beta=thinking-binding-controls-2026-08-01"
            ]
        );
        assert_eq!(
            names(
                "anthropic/claude-sonnet-4.5",
                Some("low"),
                "https://openrouter.ai/api"
            ),
            [
                "anthropic-version=2023-06-01",
                "anthropic-beta=interleaved-thinking-2025-05-14",
                "x-session-id=s1"
            ]
        );
        // 不是 Claude、没选思考强度：只有协议版本
        assert_eq!(
            names(
                "deepseek-v4-flash",
                Some("high"),
                "https://api.deepseek.com/anthropic"
            ),
            ["anthropic-version=2023-06-01"]
        );
        // Claude 5 系列默认就思考：没选强度也要绑定检查的 beta；4.6 那一代没选就不思考
        assert_eq!(
            names("claude-opus-5-5", None, "https://api.anthropic.com"),
            [
                "anthropic-version=2023-06-01",
                "anthropic-beta=thinking-binding-controls-2026-08-01"
            ]
        );
        assert_eq!(
            names("claude-sonnet-4-6", None, "https://api.anthropic.com"),
            ["anthropic-version=2023-06-01"]
        );
    }

    #[test]
    fn tool_call_ids_keep_only_allowed_characters() {
        assert_eq!(normalize_tool_call_id("call_1|fc.2"), "call_1_fc_2");
        assert_eq!(normalize_tool_call_id(&"a".repeat(80)).len(), 64);
    }
}

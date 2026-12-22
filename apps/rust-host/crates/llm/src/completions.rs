//! OpenAI Chat Completions（`POST {baseUrl}/chat/completions`）。请求体与流式输出的解读与 0.12 一致（pi-ai 1.1.0 的
//! openai-completions）：推理取 `reasoning_content`、`reasoning`、`reasoning_text` 中先出现的那个，工具调用按 `index`
//! 拼接，用量在最后一个 chunk，没有 finish_reason 就结束算传输错误。

use std::collections::BTreeMap;

use ftai_ext::{CompletionsCompat, MaxTokensField};
use serde_json::{Map, Value, json};

use crate::Request;
use crate::context::{
    Block, Content, Message, Part, Target, reserialize_arguments, short_hash, transform,
};
use crate::error::{ErrorCode, LlmError};
use crate::stream::{
    BlockKind, Decoder, FinishReason, Flow, Pending, StreamEvent, Usage, parse_json,
};

/// pi-ai 认的推理字段名；重放时写回同名字段。
const REASONING_FIELDS: [&str; 3] = ["reasoning_content", "reasoning", "reasoning_text"];

/// 提示缓存键的最长字符数（同 pi-ai 的 clampOpenAIPromptCacheKey）。
const PROMPT_CACHE_KEY_MAX: usize = 64;

/// 思考参数的厂商格式（pi-ai 的 `thinkingFormat` 里按地址检测得出的几种）。只对推理模型生效。pi-ai 给蚂蚁百灵
/// （ant-ling）的格式只在模型带档位映射（`thinkingLevelMap`）时才发参数，我们的模型没有这份映射，所以它和其他
/// 不支持 `reasoning_effort` 的服务一样什么都不发，归入 [`ThinkingFormat::OpenAi`]。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ThinkingFormat {
    /// 顶层 `reasoning_effort`（兼容设置支持时）。
    OpenAi,
    /// `thinking.type` 开关加顶层 `reasoning_effort`；历史里的每条回复都带 `reasoning_content`。
    DeepSeek,
    /// 智谱：`thinking.type` 开关。
    Zai,
    /// `reasoning.enabled` 开关。
    Together,
    /// 只用它自己的嵌套写法 `reasoning.effort`。
    OpenRouter,
}

/// 按地址检测出的格式。
pub(crate) struct Detected {
    /// 注册方显式给了兼容设置时以注册方的为准。
    pub compat: CompletionsCompat,
    /// 兼容设置里没有这一项，始终按地址定。这和 pi-ai 一致：显式设置没写 `thinkingFormat` 时用检测值。
    pub thinking: ThinkingFormat,
}

/// 按地址检测格式（pi-ai 的 detectCompat，只取我们支持的几项）。pi-ai 还按 provider 名认厂商，我们的 provider 是
/// `ftai`、托管扩展路由与 `custom-*`，撞不上它认的名字，所以只看地址。
pub(crate) fn detect_compat(base_url: &str, model_id: &str) -> Detected {
    let has = |part: &str| base_url.contains(part);
    let zai = has("api.z.ai") || has("open.bigmodel.cn");
    let together = has("api.together.ai") || has("api.together.xyz");
    let moonshot = has("api.moonshot.");
    let openrouter = has("openrouter.ai");
    let cloudflare_gateway = has("gateway.ai.cloudflare.com");
    let nvidia = has("integrate.api.nvidia.com");
    let ant_ling = has("api.ant-ling.com");
    let deepseek = base_url.to_lowercase().contains("deepseek.com");
    let grok = has("api.x.ai");
    let non_standard = nvidia
        || has("cerebras.ai")
        || grok
        || together
        || has("chutes.ai")
        || deepseek
        || zai
        || moonshot
        || has("opencode.ai")
        || has("api.cloudflare.com")
        || cloudflare_gateway
        || ant_ling;
    let use_max_tokens = has("chutes.ai")
        || deepseek
        || moonshot
        || cloudflare_gateway
        || together
        || nvidia
        || ant_ling
        || zai;
    let openrouter_developer_role =
        openrouter && (model_id.starts_with("anthropic/") || model_id.starts_with("openai/"));
    let compat = CompletionsCompat {
        supports_store: !non_standard,
        supports_developer_role: openrouter_developer_role || (!non_standard && !openrouter),
        supports_reasoning_effort: !grok
            && !zai
            && !moonshot
            && !together
            && !cloudflare_gateway
            && !nvidia
            && !ant_ling,
        max_tokens_field: if use_max_tokens {
            MaxTokensField::MaxTokens
        } else {
            MaxTokensField::MaxCompletionTokens
        },
    };
    // 判断顺序同 pi-ai
    let thinking = if deepseek {
        ThinkingFormat::DeepSeek
    } else if zai {
        ThinkingFormat::Zai
    } else if together {
        ThinkingFormat::Together
    } else if openrouter {
        ThinkingFormat::OpenRouter
    } else {
        ThinkingFormat::OpenAi
    };
    Detected { compat, thinking }
}

/// 会话亲和的请求头：OpenRouter 与 Finance AI Assistant 路由携带 `x-session-id`，便于上游多轮模型粘性与缓存命中。
pub(crate) fn session_headers(request: &Request, base_url: &str) -> Vec<(&'static str, String)> {
    match &request.session_id {
        Some(id)
            if base_url.contains("openrouter.ai")
                || request.provider == "ftai-finance-assistant" =>
        {
            vec![("x-session-id", id.clone())]
        }
        _ => Vec::new(),
    }
}

/// 跨模型重放时的工具调用 id 规范化（pi-ai 的 normalizeToolCallId，openai-completions 路径）。
fn normalize_tool_call_id(id: &str) -> String {
    let Some(separator) = id.find('|') else {
        return id.to_owned();
    };
    let sanitize = |part: &str| {
        part.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect::<String>()
    };
    let call_id = sanitize(&id[..separator]);
    let item_id = sanitize(&id[separator + 1..]);
    let combined = if item_id.is_empty() {
        call_id.clone()
    } else {
        format!("{call_id}_{item_id}")
    };
    if combined.len() <= 40 {
        return combined;
    }
    let hash: String = short_hash(id).chars().take(8).collect();
    let prefix: String = call_id.chars().take((40 - hash.len() - 1).max(1)).collect();
    format!("{prefix}_{hash}")
}

/// pi-ai 的 convertMessages：转换后的历史变成 Chat Completions 的消息。
fn messages(request: &Request, compat: &CompletionsCompat, format: ThinkingFormat) -> Vec<Value> {
    let target = Target {
        api: request.model.api.as_str(),
        provider: &request.provider,
        model: &request.model.id,
    };
    let history = transform(&request.context.messages, &target, |id, _| {
        normalize_tool_call_id(id)
    });
    let mut params: Vec<Value> = Vec::new();
    if !request.context.system_prompt.is_empty() {
        let reasoning = !request.model.reasoning_efforts.is_empty();
        let role = if reasoning && compat.supports_developer_role {
            "developer"
        } else {
            "system"
        };
        params.push(json!({ "role": role, "content": request.context.system_prompt }));
    }
    // 连续的工具结果里的图片攒起来，放进紧跟其后的一条用户消息（Chat Completions 的工具消息只能是文本）
    let mut tool_images: Vec<Value> = Vec::new();
    for message in history {
        if !matches!(message, Message::ToolResult { .. }) {
            flush_tool_images(&mut params, &mut tool_images);
        }
        match message {
            Message::System { text } => params.push(json!({ "role": "system", "content": text })),
            Message::User {
                content: Content::Text(text),
            } => params.push(json!({ "role": "user", "content": text })),
            Message::User {
                content: Content::Parts(parts),
            } => {
                let content: Vec<Value> = parts
                    .iter()
                    .filter(|part| !matches!(part, Part::Text(text) if text.is_empty()))
                    .map(|part| match part {
                        Part::Text(text) => json!({ "type": "text", "text": text }),
                        Part::Image { .. } => image_url(part),
                    })
                    .collect();
                if !content.is_empty() {
                    params.push(json!({ "role": "user", "content": content }));
                }
            }
            Message::ToolResult {
                call_id, content, ..
            } => {
                let parts = content.tool_parts();
                let text = parts
                    .iter()
                    .filter_map(|part| match part {
                        Part::Text(text) => Some(text.as_str()),
                        Part::Image { .. } => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let images = parts
                    .iter()
                    .filter(|part| matches!(part, Part::Image { .. }));
                let text = if !text.is_empty() {
                    text
                } else if images.clone().next().is_some() {
                    "(see attached image)".to_owned()
                } else {
                    "(no tool output)".to_owned()
                };
                params.push(json!({ "role": "tool", "content": text, "tool_call_id": call_id }));
                if request.model.images {
                    tool_images.extend(images.map(image_url));
                }
            }
            Message::Assistant(assistant) => {
                let mut text = String::new();
                let mut thinking: Vec<(String, Option<String>)> = Vec::new();
                let mut calls: Vec<Value> = Vec::new();
                for block in assistant.blocks {
                    match block {
                        Block::Text { text: part, .. } => {
                            if !part.trim().is_empty() {
                                text.push_str(&part);
                            }
                        }
                        Block::Thinking {
                            text: part,
                            signature,
                        } => thinking.push((part, signature)),
                        // 只有 Anthropic 有，同一个模型才留到这里
                        Block::Redacted { .. } => {}
                        Block::ToolCall {
                            id,
                            name,
                            arguments,
                            ..
                        } => {
                            let arguments = reserialize_arguments(&arguments);
                            calls.push(json!({ "id": id, "type": "function", "function": { "name": name, "arguments": arguments } }));
                        }
                    }
                }
                let mut out = Map::new();
                out.insert("role".into(), "assistant".into());
                out.insert(
                    "content".into(),
                    if text.is_empty() {
                        Value::Null
                    } else {
                        text.into()
                    },
                );
                // 推理按第一段的签名写回原字段，各段以换行相连
                let non_empty: Vec<&(String, Option<String>)> = thinking
                    .iter()
                    .filter(|(part, _)| !part.trim().is_empty())
                    .collect();
                if let Some((_, Some(signature))) = non_empty.first()
                    && REASONING_FIELDS.contains(&signature.as_str())
                {
                    let joined = non_empty
                        .iter()
                        .map(|(part, _)| part.as_str())
                        .collect::<Vec<_>>()
                        .join("\n");
                    out.insert(signature.clone(), joined.into());
                }
                // DeepSeek 的推理模型要求历史里每条回复都带 `reasoning_content`（如换模型前留下的回复），没有推理的
                // 补空串（pi-ai 的 requiresReasoningContentOnAssistantMessages，同样只在地址是 DeepSeek 时开）
                if format == ThinkingFormat::DeepSeek && !request.model.reasoning_efforts.is_empty()
                {
                    out.entry("reasoning_content").or_insert_with(|| "".into());
                }
                let has_calls = !calls.is_empty();
                if has_calls {
                    out.insert("tool_calls".into(), calls.into());
                }
                if out["content"].is_null() && !has_calls {
                    continue;
                }
                params.push(Value::Object(out));
            }
        }
    }
    flush_tool_images(&mut params, &mut tool_images);
    params
}

/// 一张图片的 `image_url` 块：data URL，不带 detail（同 pi-ai）。
fn image_url(part: &Part) -> Value {
    let Part::Image { mime_type, data } = part else {
        unreachable!("only image parts become image_url blocks")
    };
    json!({ "type": "image_url", "image_url": { "url": format!("data:{mime_type};base64,{data}") } })
}

/// 工具结果里攒下的图片作为一条用户消息发出（pi-ai 的 convertMessages）。
fn flush_tool_images(params: &mut Vec<Value>, images: &mut Vec<Value>) {
    if images.is_empty() {
        return;
    }
    let mut content =
        vec![json!({ "type": "text", "text": "Attached image(s) from tool result:" })];
    content.append(images);
    params.push(json!({ "role": "user", "content": content }));
}

/// 历史里有工具调用或结果（pi-ai 的 hasToolHistory）：这时即使这次没有工具也要带空的 `tools`。
fn has_tool_history(messages: &[Message]) -> bool {
    messages.iter().any(|message| match message {
        Message::ToolResult { .. } => true,
        Message::Assistant(assistant) => assistant
            .blocks
            .iter()
            .any(|block| matches!(block, Block::ToolCall { .. })),
        _ => false,
    })
}

/// 请求体，字段顺序同 pi-ai 的 buildParams。`base_url` 决定没有给兼容设置时的格式与是否带提示缓存键。
pub(crate) fn body(request: &Request, max_tokens: u32, base_url: &str) -> Value {
    let detected = detect_compat(base_url, &request.model.id);
    let compat = match request.model.compat {
        Some(ftai_ext::ModelCompat::Completions(compat)) => compat,
        _ => detected.compat,
    };
    let mut body = json!({
        "model": request.model.id,
        "messages": messages(request, &compat, detected.thinking),
        "stream": true,
    });
    // OpenAI 原厂地址才带提示缓存键（pi-ai 的默认缓存保留期 short 下）
    if base_url.contains("api.openai.com")
        && let Some(session_id) = &request.session_id
    {
        let key: String = session_id.chars().take(PROMPT_CACHE_KEY_MAX).collect();
        body["prompt_cache_key"] = key.into();
    }
    body["stream_options"] = json!({ "include_usage": true });
    if let Some(service_tier) = &request.service_tier {
        body["service_tier"] = service_tier.clone().into();
    }
    if compat.supports_store {
        body["store"] = false.into();
    }
    let field = match compat.max_tokens_field {
        MaxTokensField::MaxTokens => "max_tokens",
        MaxTokensField::MaxCompletionTokens => "max_completion_tokens",
    };
    body[field] = max_tokens.into();
    if let Some(temperature) = request.temperature {
        body["temperature"] = temperature.into();
    }
    if !request.stop.is_empty() {
        body["stop"] = request.stop.clone().into();
    }
    let tools = &request.context.tools;
    if !tools.is_empty() {
        body["tools"] = tools
            .iter()
            .map(|tool| json!({ "type": "function", "function": tool }))
            .collect::<Vec<_>>()
            .into();
    } else if has_tool_history(&request.context.messages) {
        body["tools"] = json!([]);
    }
    thinking_params(&mut body, request, &compat, detected.thinking);
    body
}

/// 思考参数（pi-ai 的 buildParams 里按 thinkingFormat 分支的那段）。只有推理模型才带；档位原样发出，因为我们的
/// 模型没有档位映射。没给档位就是这次不思考：有关闭写法的服务明确写上关闭。
fn thinking_params(
    body: &mut Value,
    request: &Request,
    compat: &CompletionsCompat,
    format: ThinkingFormat,
) {
    if request.model.reasoning_efforts.is_empty() {
        return;
    }
    let effort = request.reasoning_effort.as_deref();
    match format {
        ThinkingFormat::OpenAi => {}
        ThinkingFormat::DeepSeek => {
            body["thinking"] = match effort {
                Some(_) => json!({ "type": "enabled" }),
                None => json!({ "type": "disabled" }),
            }
        }
        // 同 pi-ai，开启时带 `clear_thinking: false`，保留历史回复里的推理
        ThinkingFormat::Zai => {
            body["thinking"] = match effort {
                Some(_) => json!({ "type": "enabled", "clear_thinking": false }),
                None => json!({ "type": "disabled" }),
            }
        }
        ThinkingFormat::Together => body["reasoning"] = json!({ "enabled": effort.is_some() }),
        // OpenRouter 只发它自己的嵌套写法，不带顶层的 reasoning_effort
        ThinkingFormat::OpenRouter => {
            body["reasoning"] = json!({ "effort": effort.unwrap_or("none") });
            return;
        }
    }
    if compat.supports_reasoning_effort
        && let Some(effort) = effort
    {
        body["reasoning_effort"] = effort.into();
    }
}

/// 逐个 chunk 的解读状态。
pub(crate) struct CompletionsDecoder {
    /// 请求的模型 id；服务端回的不同时记下实际的。
    requested_model: String,
    next_index: usize,
    text: Option<usize>,
    reasoning: Option<(usize, String)>,
    /// 工具调用按服务端的 `index` 拼接：块序号、id、名字、参数。
    calls: BTreeMap<u64, (usize, String, String, String)>,
    response_id: Option<String>,
    response_model: Option<String>,
    usage: Option<Usage>,
    finish: Option<Result<FinishReason, String>>,
    any_content: bool,
    /// 至少收到过一段非空白可见正文或工具调用（纯思考块不算）。
    has_output: bool,
}

impl CompletionsDecoder {
    pub(crate) fn new(requested_model: &str) -> CompletionsDecoder {
        CompletionsDecoder {
            requested_model: requested_model.to_owned(),
            next_index: 0,
            text: None,
            reasoning: None,
            calls: BTreeMap::new(),
            response_id: None,
            response_model: None,
            usage: None,
            finish: None,
            any_content: false,
            has_output: false,
        }
    }

    fn allocate(next_index: &mut usize, kind: BlockKind, events: &mut Pending) -> usize {
        let index = *next_index;
        *next_index += 1;
        events.push_back(Ok(StreamEvent::BlockStart { index, kind }));
        index
    }

    fn chunk(&mut self, chunk: &Value, out: &mut Pending) {
        if self.response_id.is_none()
            && let Some(id) = chunk.get("id").and_then(Value::as_str)
            && !id.is_empty()
        {
            self.response_id = Some(id.to_owned());
        }
        if self.response_model.is_none()
            && let Some(model) = chunk.get("model").and_then(Value::as_str)
            && !model.is_empty()
            && model != self.requested_model
        {
            self.response_model = Some(model.to_owned());
        }
        if let Some(usage) = chunk
            .get("usage")
            .filter(|usage| usage.is_object())
            .or_else(|| chunk.pointer("/choices/0/usage"))
        {
            self.usage = Some(parse_usage(usage));
        }
        let Some(choice) = chunk.pointer("/choices/0") else {
            return;
        };
        let delta = &choice["delta"];
        let reasoning = REASONING_FIELDS.iter().find_map(|key| {
            delta
                .get(*key)
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(|text| (*key, text))
        });
        if let Some((field, text)) = reasoning {
            let next_index = &mut self.next_index;
            let index = self
                .reasoning
                .get_or_insert_with(|| {
                    (
                        Self::allocate(next_index, BlockKind::Reasoning, out),
                        field.to_owned(),
                    )
                })
                .0;
            self.any_content = true;
            out.push_back(Ok(StreamEvent::ReasoningDelta {
                index,
                text: text.to_owned(),
            }));
        }
        if let Some(text) = delta
            .get("content")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            let next_index = &mut self.next_index;
            let index = *self
                .text
                .get_or_insert_with(|| Self::allocate(next_index, BlockKind::Text, out));
            self.any_content = true;
            if !text.trim().is_empty() {
                self.has_output = true;
            }
            out.push_back(Ok(StreamEvent::TextDelta {
                index,
                text: text.to_owned(),
            }));
        }
        for call in delta
            .get("tool_calls")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let key = call
                .get("index")
                .and_then(Value::as_u64)
                .unwrap_or(self.calls.len() as u64);
            let next_index = &mut self.next_index;
            let entry = self.calls.entry(key).or_insert_with(|| {
                (
                    Self::allocate(next_index, BlockKind::ToolCall, out),
                    String::new(),
                    String::new(),
                    String::new(),
                )
            });
            if entry.1.is_empty()
                && let Some(id) = call.get("id").and_then(Value::as_str)
            {
                entry.1 = id.to_owned();
            }
            if entry.2.is_empty()
                && let Some(name) = call.pointer("/function/name").and_then(Value::as_str)
            {
                entry.2 = name.to_owned();
            }
            let arguments = call
                .pointer("/function/arguments")
                .and_then(Value::as_str)
                .unwrap_or_default();
            entry.3.push_str(arguments);
            self.any_content = true;
            self.has_output = true;
            // 每段都给出，只带名字没有参数的那段也给（同 pi-ai 的 toolcall_delta）
            out.push_back(Ok(StreamEvent::ToolCallDelta {
                index: entry.0,
                id: entry.1.clone(),
                name: entry.2.clone(),
                arguments_delta: arguments.to_owned(),
            }));
        }
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            self.finish = Some(match reason {
                "stop" | "end" => Ok(FinishReason::Stop),
                "length" => Ok(FinishReason::MaxTokens),
                "tool_calls" | "function_call" => Ok(FinishReason::ToolCalls),
                other => Err(format!("Provider finish_reason: {other}")),
            });
        }
    }
}

impl Decoder for CompletionsDecoder {
    fn data(&mut self, data: &str, out: &mut Pending) -> Flow {
        if data == "[DONE]" {
            return Flow::End;
        }
        let Some(chunk) = parse_json(data, out) else {
            return Flow::Stop;
        };
        if chunk.get("error").is_some() {
            out.push_back(Err(LlmError::from_stream(&chunk)));
            return Flow::Stop;
        }
        self.chunk(&chunk, out);
        Flow::Continue
    }

    fn finish(&mut self, out: &mut Pending) {
        // 推理的签名就是它所在的字段名，续聊同一个模型时写回这个字段
        if let Some((index, field)) = self.reasoning.take() {
            out.push_back(Ok(StreamEvent::BlockEnd {
                index,
                text: None,
                signature: Some(field),
            }));
        }
        for (_, (index, id, name, arguments)) in std::mem::take(&mut self.calls) {
            // 参数为空的调用按空对象发出，模型续写时与 0.12 的重新序列化一致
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
                "Stream ended without finish_reason",
            )),
            Some(Err(message)) => Err(LlmError::new(ErrorCode::Other, message)),
            Some(Ok(_)) if !self.any_content => {
                Err(LlmError::new(ErrorCode::EmptyResponse, "empty response"))
            }
            // 非 max_tokens 结束却只有思考块或空白正文、没有任何可见输出或工具调用：
            // 归为可重试的 EmptyResponse，避免模型推理异常停止后整轮静默结束。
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

fn parse_usage(usage: &Value) -> Usage {
    let number = |pointer: &str| usage.pointer(pointer).and_then(Value::as_u64);
    let prompt = number("/prompt_tokens").unwrap_or(0);
    let cache_read = number("/prompt_tokens_details/cached_tokens")
        .or_else(|| number("/prompt_cache_hit_tokens"))
        .or_else(|| number("/cached_tokens"))
        .unwrap_or(0);
    // OpenAI 不给缓存写入；OpenRouter 一类的服务另给 `cache_write_tokens`，与命中的部分互不包含（同 pi-ai 的 parseChunkUsage）
    let cache_write = number("/prompt_tokens_details/cache_write_tokens").unwrap_or(0);
    let output = number("/completion_tokens").unwrap_or(0);
    let input = prompt.saturating_sub(cache_read + cache_write);
    Usage {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        total_tokens: input + output + cache_read + cache_write,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_writes_are_counted_apart_from_hits() {
        // 期望值同 pi-ai 的 parseChunkUsage：命中与写入各算各的，输入只剩两者之外的部分
        let usage = parse_usage(
            &serde_json::json!({ "prompt_tokens": 1000, "completion_tokens": 20,
            "prompt_tokens_details": { "cached_tokens": 600, "cache_write_tokens": 300 } }),
        );
        assert_eq!(
            usage,
            Usage {
                input_tokens: 100,
                output_tokens: 20,
                cache_read_tokens: 600,
                cache_write_tokens: 300,
                total_tokens: 1020,
            }
        );
        assert_eq!(usage.prompt_tokens(), 1000);
    }

    #[test]
    fn compat_is_detected_from_the_address() {
        let local = detect_compat("http://localhost:8317/v1", "m").compat;
        assert!(local.supports_store && local.supports_developer_role);
        assert_eq!(local.max_tokens_field, MaxTokensField::MaxCompletionTokens);
        let deepseek = detect_compat("https://api.DeepSeek.com/v1", "deepseek-chat").compat;
        assert!(!deepseek.supports_store && !deepseek.supports_developer_role);
        assert_eq!(deepseek.max_tokens_field, MaxTokensField::MaxTokens);
        assert!(deepseek.supports_reasoning_effort);
        let moonshot = detect_compat("https://api.moonshot.cn/v1", "kimi").compat;
        assert!(!moonshot.supports_reasoning_effort);
        let openrouter = detect_compat("https://openrouter.ai/api/v1", "anthropic/claude").compat;
        assert!(openrouter.supports_store && openrouter.supports_developer_role);
        assert!(
            !detect_compat("https://openrouter.ai/api/v1", "qwen/qwen3")
                .compat
                .supports_developer_role
        );
    }

    #[test]
    fn thinking_format_is_detected_from_the_address() {
        let format = |base_url: &str| detect_compat(base_url, "m").thinking;
        assert_eq!(
            format("https://api.DeepSeek.com/v1"),
            ThinkingFormat::DeepSeek
        );
        assert_eq!(
            format("https://open.bigmodel.cn/api/paas/v4"),
            ThinkingFormat::Zai
        );
        assert_eq!(format("https://api.z.ai/api/paas/v4"), ThinkingFormat::Zai);
        assert_eq!(
            format("https://api.together.xyz/v1"),
            ThinkingFormat::Together
        );
        assert_eq!(
            format("https://openrouter.ai/api/v1"),
            ThinkingFormat::OpenRouter
        );
        // 蚂蚁百灵、Moonshot 与本机服务都按默认格式
        assert_eq!(
            format("https://api.ant-ling.com/v1"),
            ThinkingFormat::OpenAi
        );
        assert_eq!(format("https://api.moonshot.cn/v1"), ThinkingFormat::OpenAi);
        assert_eq!(format("http://localhost:8317/v1"), ThinkingFormat::OpenAi);
    }

    #[test]
    fn normalizes_piped_tool_call_ids() {
        assert_eq!(normalize_tool_call_id("call_1"), "call_1");
        assert_eq!(normalize_tool_call_id("call_1|item"), "call_1_item");
        let long = "call_00_ET_CqjJdBjcFxW03Gvtrw5s8167|88394acc-349f-418e-b112-2b2d767451e5";
        // 期望值由 pi-ai 的 normalizeToolCallId 在 Node 里算出
        assert_eq!(
            normalize_tool_call_id(long),
            "call_00_ET_CqjJdBjcFxW03Gvtrw5s_1dqu5uc1"
        );
    }
}

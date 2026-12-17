//! 与协议无关的请求上下文（pi-ai 的 `Context`）：系统提示、对话历史与工具。Agent 核心从会话日志重建出它，
//! 各协议再把它转成自己的请求体（completions.rs、responses.rs）。
//!
//! 照 pi-ai 1.1.0 分两步：[`transform`] 是 `transformMessages`（同模型才保留推理与签名，否则推理变正文、规范化工具调用
//! id；跳过出错与中断的回复；给没有结果的工具调用补「No result provided」），协议的转换在它之后；[`estimate_tokens`]
//! 是 `estimateContextTokens`，在转换之前的原始消息上按字符估算，用来裁输出上限。
//!
//! 用户消息与工具结果的内容同 pi-ai 有两种形状（[`Content`]）：全是文本时是一段字符串，带图片时是文本与图片的数组。
//! 附件变成什么文本、图片发哪个版本由 Agent 核心按会话日志与路由决定，到这里已经是要发的文本与 base64。

use std::collections::HashMap;

use crate::stream::ToolSpec;

/// 一次请求的上下文。
#[derive(Debug, Clone, Default)]
pub struct Context {
    /// 开头的系统提示（会话开头连续的 system 消息合并而成）。
    pub system_prompt: String,
    pub messages: Vec<Message>,
    pub tools: Vec<ToolSpec>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    /// 历史中段的 system 消息（开头的已并进系统提示）。
    System {
        text: String,
    },
    User {
        content: Content,
    },
    Assistant(Assistant),
    ToolResult {
        call_id: String,
        content: Content,
        is_error: bool,
    },
}

/// 用户消息与工具结果的内容（pi-ai 的 `string | (TextContent | ImageContent)[]`）。
#[derive(Debug, Clone, PartialEq)]
pub enum Content {
    Text(String),
    Parts(Vec<Part>),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Text(String),
    /// `data` 是 base64。
    Image {
        mime_type: String,
        data: String,
    },
}

impl From<String> for Content {
    fn from(text: String) -> Content {
        Content::Text(text)
    }
}

impl From<&str> for Content {
    fn from(text: &str) -> Content {
        Content::Text(text.to_owned())
    }
}

impl Content {
    /// 工具结果交给协议转换时的样子（0.12 的 `llm-pi-ai` 的 toolResultOf）：字符串变成一段文本，空的写成「(no output)」。
    pub(crate) fn tool_parts(&self) -> Vec<Part> {
        match self {
            Content::Text(text) if text.is_empty() => vec![Part::Text("(no output)".into())],
            Content::Text(text) => vec![Part::Text(text.clone())],
            Content::Parts(parts) => parts.clone(),
        }
    }
}

/// 一段助手回复：产生它的协议、路由与模型决定续聊时是否算同一个模型。
#[derive(Debug, Clone, PartialEq)]
pub struct Assistant {
    /// pi-ai 的 api 名（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`）；外来的回复是 `foreign`。
    pub api: String,
    pub provider: String,
    pub model: String,
    /// pi-ai 的停止原因：stop、length、toolUse、error、aborted。
    pub stop_reason: String,
    pub blocks: Vec<Block>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Block {
    Text {
        text: String,
        signature: Option<String>,
    },
    Thinking {
        text: String,
        signature: Option<String>,
    },
    /// 服务端加密隐去的推理（Anthropic 的 `redacted_thinking`，pi-ai 的 `redacted: true`）：只能原样写回给同一个模型，
    /// 换了模型就丢掉。
    Redacted { data: String },
    ToolCall {
        id: String,
        name: String,
        /// 模型给的参数原文。
        arguments: String,
        /// 同模型重放签名（Gemini 的 `thoughtSignature`，或 Responses 的命名空间和函数名）。
        signature: Option<String>,
    },
}

/// 请求发往的模型。
#[derive(Debug, Clone, Copy)]
pub struct Target<'a> {
    pub api: &'a str,
    pub provider: &'a str,
    pub model: &'a str,
}

impl Assistant {
    fn same_model(&self, target: &Target) -> bool {
        self.provider == target.provider && self.api == target.api && self.model == target.model
    }
}

/// 历史重放时对损坏工具参数原文的截断上限（字符数），既保留排障线索又避免超大截断 JSON 撑爆上下文窗口。
const MAX_MALFORMED_ARGUMENTS_CHARS: usize = 512;

fn truncated_preview(raw: &str) -> String {
    let mut chars = raw.chars();
    let head: String = chars.by_ref().take(MAX_MALFORMED_ARGUMENTS_CHARS).collect();
    if chars.next().is_some() {
        format!("{head}...(truncated)")
    } else {
        head
    }
}

/// 工具调用参数重放：合法 JSON 原样重新序列化，空串按 `{}`；
/// 非空但语法损坏的 JSON（如上游流截断缺少 `}`）包装成合法对象 `{"_malformed_json": ...}`，
/// 既保证上游网关/模板解析不报 HTTP 400，又避免把失败调用静默改写成 `{}` 误导模型以为自己发了空参数。
pub(crate) fn reserialize_arguments(raw: &str) -> String {
    if raw.trim().is_empty() {
        return "{}".to_owned();
    }
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(value) => value.to_string(),
        Err(_) => serde_json::json!({ "_malformed_json": truncated_preview(raw) }).to_string(),
    }
}

/// 要求工具参数必须为 JSON 对象的协议（Anthropic `input`、Gemini `args`）用的重放值：
/// 合法对象原样返回，空串返回 `{}`，非对象或损坏 JSON 包装成合法对象保留原始线索。
pub(crate) fn replay_arguments_object(raw: &str) -> serde_json::Value {
    if raw.trim().is_empty() {
        return serde_json::json!({});
    }
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(value) if value.is_object() => value,
        Ok(_) => serde_json::json!({ "_invalid_arguments": truncated_preview(raw) }),
        Err(_) => serde_json::json!({ "_malformed_json": truncated_preview(raw) }),
    }
}

/// JS 字符串长度（UTF-16 码元数）。
pub(crate) fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// pi-ai 的 shortHash：两路 32 位乘法哈希，结果拼成两段 36 进制。
pub(crate) fn short_hash(text: &str) -> String {
    let mut h1: u32 = 0xdead_beef;
    let mut h2: u32 = 0x41c6_ce57;
    for unit in text.encode_utf16() {
        h1 = (h1 ^ u32::from(unit)).wrapping_mul(2_654_435_761);
        h2 = (h2 ^ u32::from(unit)).wrapping_mul(1_597_334_677);
    }
    let first = (h1 ^ (h1 >> 16)).wrapping_mul(2_246_822_507)
        ^ (h2 ^ (h2 >> 13)).wrapping_mul(3_266_489_909);
    let second = (h2 ^ (h2 >> 16)).wrapping_mul(2_246_822_507)
        ^ (first ^ (first >> 13)).wrapping_mul(3_266_489_909);
    format!("{}{}", radix36(second), radix36(first))
}

fn radix36(mut value: u32) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    loop {
        out.push(DIGITS[(value % 36) as usize]);
        value /= 36;
        if value == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8(out).expect("ascii digits")
}

/// pi-ai 的 `transformMessages`。`normalize_id` 是目标协议的工具调用 id 规范化，只对外来的回复调用。
pub(crate) fn transform(
    messages: &[Message],
    target: &Target,
    normalize_id: impl Fn(&str, &Assistant) -> String,
) -> Vec<Message> {
    let mut id_map: HashMap<String, String> = HashMap::new();
    let transformed: Vec<Message> = messages
        .iter()
        .map(|message| match message {
            Message::ToolResult {
                call_id,
                content,
                is_error,
            } => Message::ToolResult {
                call_id: id_map
                    .get(call_id)
                    .cloned()
                    .unwrap_or_else(|| call_id.clone()),
                content: content.clone(),
                is_error: *is_error,
            },
            Message::Assistant(assistant) => {
                let same = assistant.same_model(target);
                let blocks = assistant
                    .blocks
                    .iter()
                    .filter_map(|block| match block {
                        // 同模型：带签名的推理即使文本为空也保留（加密的推理内容要原样写回）
                        Block::Thinking { signature, .. } if same && signature.is_some() => {
                            Some(block.clone())
                        }
                        Block::Thinking { text, .. } if text.trim().is_empty() => None,
                        Block::Thinking { .. } if same => Some(block.clone()),
                        // 跨模型：推理当作正文
                        Block::Thinking { text, .. } => Some(Block::Text {
                            text: text.clone(),
                            signature: None,
                        }),
                        // 加密的推理别的模型读不了（pi-ai 的 transformMessages 跨模型时丢掉）
                        Block::Redacted { .. } if same => Some(block.clone()),
                        Block::Redacted { .. } => None,
                        Block::Text { .. } if same => Some(block.clone()),
                        Block::Text { text, .. } => Some(Block::Text {
                            text: text.clone(),
                            signature: None,
                        }),
                        Block::ToolCall { .. } if same => Some(block.clone()),
                        Block::ToolCall {
                            id,
                            name,
                            arguments,
                            ..
                        } => {
                            let normalized = normalize_id(id, assistant);
                            if &normalized != id {
                                id_map.insert(id.clone(), normalized.clone());
                            }
                            Some(Block::ToolCall {
                                id: normalized,
                                name: name.clone(),
                                arguments: arguments.clone(),
                                signature: None,
                            })
                        }
                    })
                    .collect();
                Message::Assistant(Assistant {
                    blocks,
                    ..assistant.clone()
                })
            }
            other => other.clone(),
        })
        .collect();

    // 第二遍：没有结果的工具调用在下一条回复或用户消息之前补上结果；system 消息不打断工具调用，挪到结果之后
    let mut out: Vec<Message> = Vec::new();
    let mut pending: Vec<String> = Vec::new();
    let mut answered: Vec<String> = Vec::new();
    let mut held: Vec<Message> = Vec::new();
    let close = |out: &mut Vec<Message>,
                 pending: &mut Vec<String>,
                 answered: &mut Vec<String>,
                 held: &mut Vec<Message>| {
        for id in pending.drain(..) {
            if !answered.contains(&id) {
                out.push(Message::ToolResult {
                    call_id: id,
                    content: "No result provided".into(),
                    is_error: true,
                });
            }
        }
        answered.clear();
        out.append(held);
    };
    for message in transformed {
        match &message {
            Message::Assistant(assistant) => {
                close(&mut out, &mut pending, &mut answered, &mut held);
                if assistant.stop_reason == "error" || assistant.stop_reason == "aborted" {
                    continue;
                }
                let calls: Vec<String> = assistant
                    .blocks
                    .iter()
                    .filter_map(|block| match block {
                        Block::ToolCall { id, .. } => Some(id.clone()),
                        _ => None,
                    })
                    .collect();
                if !calls.is_empty() {
                    pending = calls;
                    answered.clear();
                }
                out.push(message);
            }
            Message::ToolResult { call_id, .. } => {
                answered.push(call_id.clone());
                out.push(message);
            }
            Message::System { .. } if !pending.is_empty() => held.push(message),
            Message::System { .. } => out.push(message),
            Message::User { .. } => {
                close(&mut out, &mut pending, &mut answered, &mut held);
                out.push(message);
            }
        }
    }
    close(&mut out, &mut pending, &mut answered, &mut held);
    out
}

const CHARS_PER_TOKEN: f64 = 3.5;
/// 估算时一张图片算的字符数（pi-ai 的 ESTIMATED_IMAGE_CHARS）。
const ESTIMATED_IMAGE_CHARS: usize = 4800;
/// 估算之外给输出留的余量（同 pi-ai 的 clampMaxTokensToContext）。
const CONTEXT_SAFETY_TOKENS: i64 = 4096;

fn tokens_of_chars(chars: usize) -> i64 {
    (chars as f64 / CHARS_PER_TOKEN).ceil() as i64
}

/// pi-ai 1.1.0 的 `estimateContextTokens`：系统提示与工具定义先并成开头一条 system 消息（`normalizeContext`）
/// 各算一次，再在转换之前的原始消息上逐条按字符估算——出错、中断的回复照算，补上的「No result provided」
/// 还不存在不算，空的工具结果按 0 字算，图片每张按 4800 字。历史里的回复没有用量（0.12 重建时不带），不会走按上次用量
/// 估算的那条路。
pub fn estimate_tokens(context: &Context) -> i64 {
    let tokens = |text: &str| tokens_of_chars(js_len(text));
    let content = |content: &Content| match content {
        Content::Text(text) => tokens(text),
        Content::Parts(parts) => tokens_of_chars(
            parts
                .iter()
                .map(|part| match part {
                    Part::Text(text) => js_len(text),
                    Part::Image { .. } => ESTIMATED_IMAGE_CHARS,
                })
                .sum(),
        ),
    };
    let mut total = tokens(&context.system_prompt);
    if !context.tools.is_empty() {
        total += tokens(&serde_json::to_string(&context.tools).expect("tool specs serialize"));
    }
    for message in &context.messages {
        total += match message {
            Message::System { text } => tokens(text),
            Message::User { content: body } | Message::ToolResult { content: body, .. } => {
                content(body)
            }
            Message::Assistant(assistant) => tokens_of_chars(
                assistant
                    .blocks
                    .iter()
                    .map(|block| match block {
                        Block::Text { text, .. } | Block::Thinking { text, .. } => js_len(text),
                        // 会话里存的是空文本
                        Block::Redacted { .. } => 0,
                        Block::ToolCall {
                            name, arguments, ..
                        } => js_len(name) + js_len(&reserialize_arguments(arguments)),
                    })
                    .sum(),
            ),
        };
    }
    total
}

/// 估算放不下时仍请求的输出上限。与余量取同一个数：估算准确时，占满余量之前不会超出窗口。
const CLAMP_FLOOR_TOKENS: u32 = 4096;

/// 按上下文估算裁过的输出上限（pi-ai 的 clampMaxTokensToContext，下限不同）。
///
/// 估算是按字符数猜的，偏高偏低都可能，所以只裁到 [`CLAMP_FLOOR_TOKENS`]，不像 pi-ai 那样裁到 1：
/// 只给几个 token 的请求必然空着被截断，既不报错也不触发压缩。留着下限，估算偏高时照常回答；
/// 真放不下时由服务端报上下文超限，宿主压缩后重发。模型自己的上限比下限小时以模型的为准。
pub fn clamp_max_tokens(context: &Context, context_window: u32, max_output_tokens: u32) -> u32 {
    let available = i64::from(context_window) - estimate_tokens(context) - CONTEXT_SAFETY_TOKENS;
    let floor = i64::from(max_output_tokens.min(CLAMP_FLOOR_TOKENS));
    i64::from(max_output_tokens).min(available.max(floor)) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_hash_matches_pi_ai() {
        // 期望值由 pi-ai 的 shortHash 在 Node 里算出
        assert_eq!(short_hash(""), "k4n83c7h0j2b");
        assert_eq!(short_hash("call_00_x|abc"), "uydl5uba2ylq");
    }

    fn assistant(api: &str, model: &str, stop: &str, blocks: Vec<Block>) -> Message {
        Message::Assistant(Assistant {
            api: api.into(),
            provider: "managed-ext".into(),
            model: model.into(),
            stop_reason: stop.into(),
            blocks,
        })
    }

    #[test]
    fn transform_keeps_signatures_only_for_the_same_model() {
        let target = Target {
            api: "openai-responses",
            provider: "managed-ext",
            model: "m",
        };
        let reasoning = Block::Thinking {
            text: String::new(),
            signature: Some("{\"type\":\"reasoning\"}".into()),
        };
        let call = Block::ToolCall {
            id: "a|b".into(),
            name: "bash".into(),
            arguments: "{}".into(),
            signature: Some("YWJj".into()),
        };
        let messages = vec![
            assistant(
                "openai-responses",
                "m",
                "toolUse",
                vec![reasoning.clone(), call.clone()],
            ),
            assistant(
                "openai-completions",
                "m",
                "toolUse",
                vec![
                    Block::Thinking {
                        text: "想一想".into(),
                        signature: Some("reasoning_content".into()),
                    },
                    call,
                ],
            ),
            assistant("openai-responses", "m", "aborted", vec![]),
            Message::User {
                content: "继续".into(),
            },
        ];
        let out = transform(&messages, &target, |id, _| id.replace('|', "_"));
        let Message::Assistant(first) = &out[0] else {
            panic!("expected assistant")
        };
        assert_eq!(first.blocks[0], reasoning);
        // 两次调用都没有结果：各补一个；跨模型的那次 id 被规范化，推理变正文
        assert_eq!(
            out[1],
            Message::ToolResult {
                call_id: "a|b".into(),
                content: "No result provided".into(),
                is_error: true
            }
        );
        let Message::Assistant(second) = &out[2] else {
            panic!("expected assistant")
        };
        assert_eq!(
            second.blocks[0],
            Block::Text {
                text: "想一想".into(),
                signature: None
            }
        );
        assert!(matches!(&second.blocks[1], Block::ToolCall { id, .. } if id == "a_b"));
        assert!(matches!(&out[3], Message::ToolResult { call_id, .. } if call_id == "a_b"));
        // 中断的回复不发
        assert!(matches!(&out[4], Message::User { .. }));
        assert_eq!(out.len(), 5);
    }

    #[test]
    fn the_output_limit_is_clamped_to_the_window_but_not_below_the_floor() {
        // 35,000 个 ASCII 字符估算为 10,000 token
        let context = |chars: usize| Context {
            system_prompt: "a".repeat(chars),
            tools: Vec::new(),
            messages: Vec::new(),
        };
        // 放得下：窗口减去估算与余量
        assert_eq!(
            clamp_max_tokens(&context(35_000), 100_000, 200_000),
            100_000 - 10_000 - 4096
        );
        // 模型的上限更小时用模型的
        assert_eq!(clamp_max_tokens(&context(35_000), 100_000, 8_000), 8_000);
        // 估算已经占满窗口：停在下限，不裁到只剩几个 token
        assert_eq!(
            clamp_max_tokens(&context(700_000), 100_000, 200_000),
            CLAMP_FLOOR_TOKENS
        );
        // 模型的上限比下限还小：以模型的为准
        assert_eq!(clamp_max_tokens(&context(700_000), 100_000, 100), 100);
    }

    #[test]
    fn malformed_tool_arguments_are_replayed_as_valid_json_objects() {
        assert_eq!(reserialize_arguments(""), "{}");
        assert_eq!(reserialize_arguments("   "), "{}");
        assert_eq!(
            reserialize_arguments(r#"{"query": "积分架构", "limit": 30}"#),
            r#"{"query":"积分架构","limit":30}"#
        );

        let truncated = r#"{"query": "积分架构", "limit": 30"#;
        let replayed: serde_json::Value =
            serde_json::from_str(&reserialize_arguments(truncated)).expect("must be valid JSON");
        assert_eq!(
            replayed,
            serde_json::json!({ "_malformed_json": truncated })
        );
        assert_eq!(
            replay_arguments_object(truncated),
            serde_json::json!({ "_malformed_json": truncated })
        );
        assert_eq!(
            replay_arguments_object("[1,2]"),
            serde_json::json!({ "_invalid_arguments": "[1,2]" })
        );

        // 超长多字节截断文本按字符数安全截断，不会在 UTF-8 字符中间切开
        let long_cjk = format!("{{\"query\":\"{}\"", "积".repeat(600));
        let wrapped = replay_arguments_object(&long_cjk);
        let preview = wrapped["_malformed_json"].as_str().unwrap();
        assert!(preview.ends_with("...(truncated)"));
        assert_eq!(
            preview.chars().count(),
            MAX_MALFORMED_ARGUMENTS_CHARS + "...(truncated)".chars().count()
        );
    }
}

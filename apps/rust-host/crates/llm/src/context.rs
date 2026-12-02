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
        /// 续聊时要原样写回的重放签名（Gemini 的 `thoughtSignature`）。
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

/// 工具调用参数：pi-ai 先解析再 JSON.stringify，空或解析不了的当作空对象。
pub(crate) fn reserialize_arguments(raw: &str) -> String {
    serde_json::from_str::<serde_json::Value>(raw)
        .map_or_else(|_| "{}".to_owned(), |value| value.to_string())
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

/// ASCII 字符按每 3.5 字符约 1 token 估算（同 pi-ai 的 CHARS_PER_TOKEN）。
const ASCII_CHARS_PER_TOKEN: f64 = 3.5;
/// 非 ASCII 字符（主要是中文/CJK 与全角标点）在主流 BPE 分词器中通常占 0.6–1.5 token，
/// 取偏保守的 1.5 token/字，防止 `max_output_tokens` 接近上下文窗口时低估输入而触发上游超限。
const NON_ASCII_TOKENS_PER_CHAR: f64 = 1.5;
/// 估算时一张图片折算的 ASCII 等效字符数（pi-ai 的 ESTIMATED_IMAGE_CHARS）。
const ESTIMATED_IMAGE_CHARS: usize = 4800;
/// 估算之外给输出留的固定余量（同 pi-ai 的 clampMaxTokensToContext）。
const CONTEXT_SAFETY_TOKENS: i64 = 4096;
/// 除固定余量外，再按估算输入留出约 1/6 的比例缓冲，吸收代码/JSON 密集标点及不同分词器的误差。
const CONTEXT_SAFETY_RATIO_DIVISOR: i64 = 6;

fn raw_tokens_of_text(text: &str) -> f64 {
    let mut ascii = 0usize;
    let mut non_ascii = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii += 1;
        } else {
            non_ascii += 1;
        }
    }
    ascii as f64 / ASCII_CHARS_PER_TOKEN + non_ascii as f64 * NON_ASCII_TOKENS_PER_CHAR
}

fn raw_tokens_of_image() -> f64 {
    ESTIMATED_IMAGE_CHARS as f64 / ASCII_CHARS_PER_TOKEN
}

fn ceil_tokens(raw: f64) -> i64 {
    raw.ceil() as i64
}

/// 估算上下文的输入 token 数：系统提示、工具定义与各条原始消息分别累加。
/// 区分 ASCII（按 3.5 字/token）与非 ASCII（按 1.5 token/字），避免中文长对话严重低估输入；
/// 每张图片按 4800 个 ASCII 等效字符估算。
pub fn estimate_tokens(context: &Context) -> i64 {
    let tokens = |text: &str| ceil_tokens(raw_tokens_of_text(text));
    let content = |content: &Content| match content {
        Content::Text(text) => tokens(text),
        Content::Parts(parts) => ceil_tokens(
            parts
                .iter()
                .map(|part| match part {
                    Part::Text(text) => raw_tokens_of_text(text),
                    Part::Image { .. } => raw_tokens_of_image(),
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
            Message::Assistant(assistant) => ceil_tokens(
                assistant
                    .blocks
                    .iter()
                    .map(|block| match block {
                        Block::Text { text, .. } | Block::Thinking { text, .. } => {
                            raw_tokens_of_text(text)
                        }
                        // 会话里存的是空文本
                        Block::Redacted { .. } => 0.0,
                        Block::ToolCall {
                            name, arguments, ..
                        } => {
                            raw_tokens_of_text(name)
                                + raw_tokens_of_text(&reserialize_arguments(arguments))
                        }
                    })
                    .sum(),
            ),
        };
    }
    total
}

/// 按上下文估算裁过的输出上限：在估算输入之外同时扣掉固定余量与比例缓冲，
/// 避免 `max_output_tokens` 接近或等于 `context_window` 时因启发式低估导致 `input + max_tokens` 超过窗口。
pub fn clamp_max_tokens(context: &Context, context_window: u32, max_output_tokens: u32) -> u32 {
    let estimated = estimate_tokens(context);
    let safety = CONTEXT_SAFETY_TOKENS + estimated / CONTEXT_SAFETY_RATIO_DIVISOR;
    let available = i64::from(context_window) - estimated - safety;
    i64::from(max_output_tokens).min(available.max(1)) as u32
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
    fn cjk_text_is_estimated_conservatively_and_clamped_safely_for_full_window_output() {
        let cjk = "测".repeat(20_000);
        let ctx = Context {
            system_prompt: String::new(),
            tools: Vec::new(),
            messages: vec![Message::User {
                content: Content::Text(cjk),
            }],
        };
        let estimated = estimate_tokens(&ctx);
        // 20,000 个汉字按 1.5 token/字估算为 30,000（旧算法按 3.5 字/token 会低估到 5,715）
        assert_eq!(estimated, 30_000);

        // 当模型 max_output_tokens 等于 context_window（如 1M 窗口）时，裁剪结果同时扣掉估算值与安全余量
        let clamped = clamp_max_tokens(&ctx, 1_048_576, 1_048_576);
        assert_eq!(clamped, 1_048_576 - 30_000 - (4_096 + 30_000 / 6));

        // 即使估算输入已超窗口，返回值仍保底为 1
        assert_eq!(clamp_max_tokens(&ctx, 10_000, 10_000), 1);
    }
}

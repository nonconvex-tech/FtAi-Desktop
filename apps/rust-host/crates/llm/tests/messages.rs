//! Anthropic Messages：请求体照 pi-ai 1.1.0 的 anthropic-messages（API key 那一支），流式输出逐块结束、给出思考签名、
//! 加密推理与带缓存读写的用量。

use std::convert::Infallible;

use ftai_ext::{ModelApi, ModelSpec};
use ftai_llm::context::{Assistant, Block, Content, Context, Message, Part};
use ftai_llm::{
    BlockKind, ErrorCode, FinishReason, LlmError, Request, StreamEvent, ToolSpec, Usage,
    parse_messages,
};
use futures::StreamExt;
use serde_json::{Value, json};

const PROVIDER: &str = "custom-anthropic";

fn spec(id: &str) -> ModelSpec {
    ModelSpec {
        id: id.into(),
        name: id.into(),
        api: ModelApi::AnthropicMessages,
        context_window: 1_000_000,
        max_output_tokens: 32_768,
        reasoning_efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
        default_reasoning_effort: Some("medium".into()),
        images: true,
        hidden: false,
        reserve_output: false,
        compat: None,
    }
}

fn request(model: &str, messages: Vec<Message>, effort: Option<&str>) -> Request {
    Request {
        provider: PROVIDER.into(),
        model: spec(model),
        context: Context {
            system_prompt: "系统提示".into(),
            messages,
            tools: vec![
                ToolSpec::new(
                    "bash",
                    "Run a command",
                    &json!({ "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object",
                        "properties": { "command": { "type": "string" } }, "required": ["command"], "additionalProperties": false }),
                ),
                ToolSpec::new(
                    "read",
                    "Read a file",
                    &json!({ "type": "object", "properties": { "path": { "type": "string" } } }),
                ),
            ],
        },
        reasoning_effort: effort.map(str::to_owned),
        service_tier: None,
        batch_deadline_minutes: None,
        session_id: Some("session-1".into()),
        max_output_tokens: None,
        temperature: Some(0.3),
        stop: vec!["END".into()],
    }
}

fn assistant(model: &str, blocks: Vec<Block>) -> Message {
    Message::Assistant(Assistant {
        api: "anthropic-messages".into(),
        provider: PROVIDER.into(),
        model: model.into(),
        stop_reason: "toolUse".into(),
        blocks,
    })
}

fn result(call_id: &str, content: Content) -> Message {
    Message::ToolResult {
        call_id: call_id.into(),
        content,
        is_error: false,
    }
}

#[test]
fn body_follows_pi_ai_for_claude() {
    let messages = vec![
        Message::User {
            content: Content::Parts(vec![
                Part::Text("看图".into()),
                Part::Image {
                    mime_type: "image/png".into(),
                    data: "aW1n".into(),
                },
            ]),
        },
        assistant(
            "claude-opus-5-5",
            vec![
                Block::Thinking {
                    text: String::new(),
                    signature: Some("sig-1".into()),
                },
                Block::Redacted {
                    data: "secret".into(),
                },
                Block::Text {
                    text: "先看看".into(),
                    signature: None,
                },
                Block::ToolCall {
                    id: "toolu_1".into(),
                    name: "bash".into(),
                    arguments: r#"{"command":"ls"}"#.into(),
                    signature: None,
                },
                Block::ToolCall {
                    id: "toolu_2".into(),
                    name: "read".into(),
                    arguments: "not json".into(),
                    signature: None,
                },
            ],
        ),
        result("toolu_1", "a\nb".into()),
        result(
            "toolu_2",
            Content::Parts(vec![Part::Image {
                mime_type: "image/jpeg".into(),
                data: "anBn".into(),
            }]),
        ),
        Message::System {
            text: "运行环境变了".into(),
        },
        Message::User {
            content: "继续".into(),
        },
    ];
    let body = request("claude-opus-5-5", messages, Some("high")).body("https://api.anthropic.com");
    assert_eq!(
        body,
        json!({
            "model": "claude-opus-5-5",
            "messages": [
                { "role": "user", "content": [
                    { "type": "text", "text": "看图" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "aW1n" } },
                ] },
                { "role": "assistant", "content": [
                    { "type": "thinking", "thinking": "", "signature": "sig-1" },
                    { "type": "redacted_thinking", "data": "secret" },
                    { "type": "text", "text": "先看看" },
                    { "type": "tool_use", "id": "toolu_1", "name": "bash", "input": { "command": "ls" } },
                    { "type": "tool_use", "id": "toolu_2", "name": "read", "input": { "_malformed_json": "not json" } },
                ] },
                // 连续的工具结果合成一条；只有图片的结果前面补一句说明
                { "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": "toolu_1", "content": "a\nb", "is_error": false },
                    { "type": "tool_result", "tool_use_id": "toolu_2", "content": [
                        { "type": "text", "text": "(see attached image)" },
                        { "type": "image", "source": { "type": "base64", "media_type": "image/jpeg", "data": "anBn" } },
                    ], "is_error": false },
                ] },
                // 最后一条 user 消息标缓存断点
                { "role": "user", "content": [{ "type": "text", "text": "继续", "cache_control": { "type": "ephemeral" } }] },
            ],
            "max_tokens": 32768,
            "stream": true,
            // 中段的 system 消息并进开头
            "system": [{ "type": "text", "text": "系统提示\n\n运行环境变了", "cache_control": { "type": "ephemeral" } }],
            // 工具 schema 是构造时规整过的那份（去掉了服务端不收的 `$schema`），与其他协议相同
            "tools": [
                { "name": "bash", "description": "Run a command", "input_schema": { "type": "object",
                    "properties": { "command": { "type": "string" } }, "required": ["command"], "additionalProperties": false } },
                { "name": "read", "description": "Read a file", "input_schema": { "type": "object",
                    "properties": { "path": { "type": "string" } } },
                    "cache_control": { "type": "ephemeral" } },
            ],
            "thinking": { "type": "adaptive", "display": "summarized",
                "block_binding": { "prefix_mismatch_behavior": "drop_block" } },
            "output_config": { "effort": "high" },
            "stop_sequences": ["END"],
        })
    );
    // 不发采样参数
    assert!(body.get("temperature").is_none());
}

#[test]
fn replies_from_other_models_lose_their_signatures() {
    let messages = vec![
        Message::User {
            content: "hi".into(),
        },
        assistant(
            "claude-sonnet-5-5",
            vec![
                Block::Thinking {
                    text: "想一想".into(),
                    signature: Some("sig".into()),
                },
                Block::Redacted {
                    data: "secret".into(),
                },
                Block::ToolCall {
                    id: "call_1|fc.2".into(),
                    name: "bash".into(),
                    arguments: "{}".into(),
                    signature: None,
                },
            ],
        ),
        result("call_1|fc.2", "".into()),
    ];
    let body = request("claude-opus-5-5", messages, None).body("https://api.anthropic.com");
    assert_eq!(
        body["messages"][1],
        json!({ "role": "assistant", "content": [
            { "type": "text", "text": "想一想" },
            { "type": "tool_use", "id": "call_1_fc_2", "name": "bash", "input": {} },
        ] })
    );
    assert_eq!(
        body["messages"][2]["content"][0]["tool_use_id"],
        "call_1_fc_2"
    );
    assert_eq!(body["messages"][2]["content"][0]["content"], "(no output)");
    // 没选思考强度：Claude 5 系列默认就思考，照样要推理摘要与丢块，不带强度
    assert_eq!(body["thinking"]["type"], "adaptive");
    assert!(body.get("output_config").is_none());
    let older = request("claude-opus-4-8", vec![], None).body("https://api.anthropic.com");
    assert!(older.get("thinking").is_none());
}

#[test]
fn thinking_follows_the_model() {
    let messages = || {
        vec![Message::User {
            content: "hi".into(),
        }]
    };
    // 4.6 那一代没有 xhigh，按 high 发
    let sonnet = request("anthropic/claude-sonnet-4.6", messages(), Some("xhigh"))
        .body("https://openrouter.ai/api");
    assert_eq!(sonnet["thinking"]["type"], "adaptive");
    assert_eq!(sonnet["output_config"]["effort"], "high");
    // 4.6 以前的 Claude 与其他模型按预算，不发 display 与 effort
    let haiku =
        request("claude-haiku-4-5", messages(), Some("medium")).body("https://api.anthropic.com");
    assert_eq!(
        haiku["thinking"],
        json!({ "type": "enabled", "budget_tokens": 8192 })
    );
    assert!(haiku.get("output_config").is_none());
    let deepseek = request("deepseek-v4-flash", messages(), Some("xhigh"))
        .body("https://api.deepseek.com/anthropic");
    assert_eq!(
        deepseek["thinking"],
        json!({ "type": "enabled", "budget_tokens": 16384 })
    );
    // 输出上限放不下最低的预算时这次不思考
    let mut small = request("deepseek-v4-flash", messages(), Some("high"));
    small.model.max_output_tokens = 1500;
    assert!(
        small
            .body("https://api.deepseek.com/anthropic")
            .get("thinking")
            .is_none()
    );
    let mut tight = request("deepseek-v4-flash", messages(), Some("high"));
    tight.model.max_output_tokens = 4096;
    assert_eq!(
        tight.body("https://api.deepseek.com/anthropic")["thinking"]["budget_tokens"],
        3072
    );
}

async fn parse(sse: &str, piece: usize) -> Vec<Result<StreamEvent, LlmError>> {
    let pieces: Vec<Result<Vec<u8>, Infallible>> = sse
        .as_bytes()
        .chunks(piece)
        .map(|chunk| Ok(chunk.to_vec()))
        .collect();
    parse_messages(futures::stream::iter(pieces), "claude-opus-5-5")
        .collect()
        .await
}

fn sse(events: &[Value]) -> String {
    events
        .iter()
        .map(|event| {
            format!(
                "event: {}\ndata: {event}\n\n",
                event["type"].as_str().unwrap()
            )
        })
        .collect()
}

fn delta(index: u64, delta: Value) -> Value {
    json!({ "type": "content_block_delta", "index": index, "delta": delta })
}

#[tokio::test]
async fn tool_call_turn_is_decoded_block_by_block() {
    let stream = sse(&[
        json!({ "type": "message_start", "message": { "id": "msg_1", "model": "claude-opus-5-5", "usage": {
            "input_tokens": 20, "output_tokens": 1, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 30 } } }),
        json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "thinking", "thinking": "", "signature": "" } }),
        delta(
            0,
            json!({ "type": "thinking_delta", "thinking": "Let me look." }),
        ),
        delta(0, json!({ "type": "signature_delta", "signature": "sig-" })),
        delta(0, json!({ "type": "signature_delta", "signature": "1" })),
        json!({ "type": "content_block_stop", "index": 0 }),
        json!({ "type": "ping" }),
        json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "redacted_thinking", "data": "secret" } }),
        json!({ "type": "content_block_stop", "index": 1 }),
        json!({ "type": "content_block_start", "index": 2, "content_block": { "type": "text", "text": "" } }),
        delta(2, json!({ "type": "text_delta", "text": "Running it." })),
        json!({ "type": "content_block_stop", "index": 2 }),
        json!({ "type": "content_block_start", "index": 3, "content_block": { "type": "tool_use", "id": "toolu_1", "name": "bash", "input": {} } }),
        delta(
            3,
            json!({ "type": "input_json_delta", "partial_json": "{\"command\":" }),
        ),
        delta(
            3,
            json!({ "type": "input_json_delta", "partial_json": "\"ls\"}" }),
        ),
        json!({ "type": "content_block_stop", "index": 3 }),
        json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 50 } }),
        json!({ "type": "message_stop" }),
    ]);
    for piece in [1, 7, 4096] {
        let events: Vec<StreamEvent> = parse(&stream, piece)
            .await
            .into_iter()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            events,
            vec![
                StreamEvent::BlockStart {
                    index: 0,
                    kind: BlockKind::Reasoning
                },
                StreamEvent::ReasoningDelta {
                    index: 0,
                    text: "Let me look.".into()
                },
                StreamEvent::BlockEnd {
                    index: 0,
                    text: Some("Let me look.".into()),
                    signature: Some("sig-1".into())
                },
                StreamEvent::BlockStart {
                    index: 1,
                    kind: BlockKind::Reasoning
                },
                StreamEvent::Redacted {
                    index: 1,
                    data: "secret".into()
                },
                StreamEvent::BlockStart {
                    index: 2,
                    kind: BlockKind::Text
                },
                StreamEvent::TextDelta {
                    index: 2,
                    text: "Running it.".into()
                },
                StreamEvent::BlockEnd {
                    index: 2,
                    text: Some("Running it.".into()),
                    signature: None
                },
                StreamEvent::BlockStart {
                    index: 3,
                    kind: BlockKind::ToolCall
                },
                StreamEvent::ToolCallDelta {
                    index: 3,
                    id: "toolu_1".into(),
                    name: "bash".into(),
                    arguments_delta: "{\"command\":".into()
                },
                StreamEvent::ToolCallDelta {
                    index: 3,
                    id: "toolu_1".into(),
                    name: "bash".into(),
                    arguments_delta: "\"ls\"}".into()
                },
                StreamEvent::ToolCall {
                    index: 3,
                    id: "toolu_1".into(),
                    name: "bash".into(),
                    arguments: "{\"command\":\"ls\"}".into(),
                    signature: None,
                },
                StreamEvent::ResponseId("msg_1".into()),
                // 输出以 message_delta 的为准，输入沿用 message_start 的
                StreamEvent::Usage(Usage {
                    input_tokens: 20,
                    output_tokens: 50,
                    cache_read_tokens: 100,
                    cache_write_tokens: 30,
                    total_tokens: 200
                }),
                StreamEvent::Finish(FinishReason::ToolCalls),
            ],
            "piece size {piece}"
        );
    }
}

fn last_error(events: Vec<Result<StreamEvent, LlmError>>) -> LlmError {
    events
        .into_iter()
        .last()
        .expect("an event")
        .expect_err("ends with an error")
}

#[tokio::test]
async fn failures_end_the_stream() {
    let start = json!({ "type": "message_start", "message": { "id": "msg_1", "model": "claude-opus-5-5", "usage": { "input_tokens": 5 } } });
    let text = [
        json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
        delta(0, json!({ "type": "text_delta", "text": "No." })),
        json!({ "type": "content_block_stop", "index": 0 }),
    ];
    // 拒答：按失败结束，不重试
    let mut refused = vec![start.clone()];
    refused.extend(text.iter().cloned());
    refused.push(
        json!({ "type": "message_delta", "delta": { "stop_reason": "refusal",
        "stop_details": { "type": "refusal", "category": "cyber", "explanation": "declined" } } }),
    );
    refused.push(json!({ "type": "message_stop" }));
    let error = last_error(parse(&sse(&refused), 4096).await);
    assert_eq!(
        (error.code, error.message.as_str(), error.recoverable),
        (ErrorCode::Refused, "declined", false)
    );
    // 流里的过载错误照服务端错误重试
    let overloaded = sse(&[
        start.clone(),
        json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } }),
    ]);
    let error = last_error(parse(&overloaded, 4096).await);
    assert_eq!(error.code, ErrorCode::Server);
    assert!(error.code.retryable());
    // 输入超出上下文窗口
    let mut overflow = vec![start.clone()];
    overflow.push(json!({ "type": "message_delta", "delta": { "stop_reason": "model_context_window_exceeded" } }));
    overflow.push(json!({ "type": "message_stop" }));
    assert_eq!(
        last_error(parse(&sse(&overflow), 4096).await).code,
        ErrorCode::ContextWindowExceeded
    );
    // 有了结束原因却没等到 message_stop：传输中断
    let mut cut = vec![start];
    cut.extend(text.iter().cloned());
    cut.push(json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" } }));
    assert_eq!(
        last_error(parse(&sse(&cut), 4096).await).code,
        ErrorCode::Transport
    );
    // 什么都没有
    assert_eq!(last_error(parse("", 4096).await).code, ErrorCode::Transport);
}

//! Responses：请求体与 pi-ai 1.1.0 逐字段一致，流式输出按输出项分块、给出重放签名与用量。

use std::convert::Infallible;

use ftai_ext::{ModelApi, ModelSpec};
use ftai_llm::context::{Assistant, Block, Context, Message};
use ftai_llm::{
    BlockKind, ErrorCode, FinishReason, LlmError, Request, StreamEvent, ToolSpec, Usage,
    parse_responses,
};
use futures::StreamExt;
use serde_json::{Value, json};

const MODEL: &str = "managed-ext/deepseek/deepseek-v4.1-flash";

fn spec() -> ModelSpec {
    ModelSpec {
        id: MODEL.into(),
        name: "DeepSeek".into(),
        api: ModelApi::OpenaiResponses,
        context_window: 1_048_576,
        max_output_tokens: 32_768,
        reasoning_efforts: vec!["low".into(), "medium".into()],
        default_reasoning_effort: Some("medium".into()),
        images: true,
        hidden: false,
        reserve_output: false,
        compat: None,
    }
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

fn user(text: &str) -> Message {
    Message::User {
        content: text.into(),
    }
}

fn result(call_id: &str, text: &str) -> Message {
    Message::ToolResult {
        call_id: call_id.into(),
        content: text.into(),
        is_error: false,
    }
}

fn text(text: &str, signature: Option<&str>) -> Block {
    Block::Text {
        text: text.into(),
        signature: signature.map(str::to_owned),
    }
}

fn call(id: &str, arguments: &str) -> Block {
    Block::ToolCall {
        id: id.into(),
        name: "bash".into(),
        arguments: arguments.into(),
        signature: None,
    }
}

#[test]
fn input_matches_pi_ai() {
    let reasoning = r#"{"type":"reasoning","id":"rs_1","status":"completed","content":[{"type":"reasoning_text","text":"想"}],"summary":[],"encrypted_content":"enc-1"}"#;
    let request = Request {
        provider: "managed-ext".into(),
        model: spec(),
        context: Context {
            system_prompt: "系统提示".into(),
            tools: vec![ToolSpec::new("bash", "Run", &json!({ "type": "object" }))],
            messages: vec![
                user("第一问"),
                // 外来的（Chat Completions）回复：推理变正文、id 规范化、正文没有签名
                assistant(
                    "openai-completions",
                    "glm",
                    "toolUse",
                    vec![
                        Block::Thinking {
                            text: "旧推理".into(),
                            signature: Some("reasoning_content".into()),
                        },
                        text("旧正文", None),
                        call("call_00_x|abc.def", r#"{"command": "ls"}"#),
                    ],
                ),
                result("call_00_x|abc.def", ""),
                // 中断的回复：不发，也不占序号
                assistant(
                    "openai-responses",
                    MODEL,
                    "aborted",
                    vec![text("半截", None)],
                ),
                user("第二问"),
                // 同模型：推理项、带签名的正文、带 item id 的工具调用原样写回
                assistant(
                    "openai-responses",
                    MODEL,
                    "toolUse",
                    vec![
                        Block::Thinking {
                            text: "想".into(),
                            signature: Some(reasoning.into()),
                        },
                        text("好的", Some(r#"{"v":1,"id":"msg_1","phase":"commentary"}"#)),
                        call("call_2|fc_2", "{}"),
                        call("call_3|item_3", r#"{"a":1}"#),
                    ],
                ),
                result("call_2|fc_2", "out"),
                user("第三问"),
            ],
        },
        reasoning_effort: Some("medium".into()),
        session_id: Some("session-1".into()),
        temperature: None,
        stop: Vec::new(),
    };
    let body = request.body("http://gateway/api/v1/llm");
    // 期望值由 pi-ai 的 convertResponsesMessages(normalizeContext → resolveTranscript) 在 Node 里算出；空的工具结果在 0.12 交给
    // pi-ai 之前已经写成「(no output)」（`llm-pi-ai` 的 toolResultOf），这里照 0.12 实际发出的
    let expected: Value = serde_json::from_str(r#"[{"role":"developer","content":"系统提示"},{"role":"user","content":[{"type":"input_text","text":"第一问"}]},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"旧推理","annotations":[]}],"status":"completed","id":"msg_pi_1"},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"旧正文","annotations":[]}],"status":"completed","id":"msg_pi_1_1"},{"type":"function_call","call_id":"call_00_x_abc_def","name":"bash","arguments":"{\"command\":\"ls\"}"},{"type":"function_call_output","call_id":"call_00_x_abc_def","output":"(no output)"},{"role":"user","content":[{"type":"input_text","text":"第二问"}]},{"type":"reasoning","id":"rs_1","status":"completed","content":[{"type":"reasoning_text","text":"想"}],"summary":[],"encrypted_content":"enc-1"},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"好的","annotations":[]}],"status":"completed","id":"msg_1","phase":"commentary"},{"type":"function_call","id":"fc_2","call_id":"call_2","name":"bash","arguments":"{}"},{"type":"function_call","call_id":"call_3","name":"bash","arguments":"{\"a\":1}"},{"type":"function_call_output","call_id":"call_2","output":"out"},{"type":"function_call_output","call_id":"call_3","output":"No result provided"},{"role":"user","content":[{"type":"input_text","text":"第三问"}]}]"#).unwrap();
    // 逐字比（键序也要一致：推理项按原样写回）
    assert_eq!(body["input"].to_string(), expected.to_string());
    assert_eq!(body["prompt_cache_key"], "session-1");
    assert_eq!(body["store"], false);
    assert_eq!(
        body["tools"],
        json!([{ "type": "function", "name": "bash", "description": "Run", "parameters": { "type": "object", "properties": {} }, "strict": false }])
    );
    assert_eq!(
        body["reasoning"],
        json!({ "effort": "medium", "summary": "auto" })
    );
    assert_eq!(body["include"], json!(["reasoning.encrypted_content"]));
    let keys: Vec<&str> = body
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "model",
            "input",
            "stream",
            "prompt_cache_key",
            "store",
            "max_output_tokens",
            "tools",
            "reasoning",
            "include"
        ]
    );
}

#[test]
fn no_reasoning_parameters_without_efforts() {
    let mut model = spec();
    model.reasoning_efforts.clear();
    let request = Request {
        provider: "managed-ext".into(),
        model,
        context: Context {
            system_prompt: "s".into(),
            messages: vec![user("hi")],
            tools: Vec::new(),
        },
        reasoning_effort: Some("medium".into()),
        session_id: None,
        temperature: None,
        stop: Vec::new(),
    };
    let body = request.body("http://gateway/api/v1/llm");
    assert!(body.get("reasoning").is_none());
    assert!(body.get("prompt_cache_key").is_none());
    // 不推理的模型用 system 角色
    assert_eq!(body["input"][0]["role"], "system");
}

/// Responses 协议有 temperature，没有 stop：停止词在流里截断（`stop` 模块），不进请求体。
#[test]
fn temperature_is_sent_and_stop_is_not() {
    let request = Request {
        provider: "managed-ext".into(),
        model: spec(),
        context: Context {
            system_prompt: "s".into(),
            messages: vec![user("hi")],
            tools: Vec::new(),
        },
        reasoning_effort: None,
        session_id: None,
        temperature: Some(0.5),
        stop: vec!["END".into()],
    };
    let body = request.body("http://gateway/api/v1/llm");
    assert_eq!(body["temperature"], 0.5);
    assert!(body.get("stop").is_none(), "{body}");
}

async fn parse(sse: &str, piece: usize) -> Vec<Result<StreamEvent, LlmError>> {
    let pieces: Vec<Result<Vec<u8>, Infallible>> = sse
        .as_bytes()
        .chunks(piece)
        .map(|chunk| Ok(chunk.to_vec()))
        .collect();
    parse_responses(futures::stream::iter(pieces))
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

#[tokio::test]
async fn tool_call_turn_is_decoded_in_order() {
    let reasoning_done = json!({ "type": "reasoning", "id": "rs_1", "status": "completed", "content": [{ "type": "reasoning_text", "text": "Let me look." }], "summary": [] });
    let stream = sse(&[
        json!({ "type": "response.created", "response": { "id": "resp_1", "status": "in_progress" } }),
        json!({ "type": "response.output_item.added", "output_index": 0, "item": { "type": "reasoning", "id": "rs_1" } }),
        json!({ "type": "response.reasoning_text.delta", "output_index": 0, "delta": "Let me " }),
        json!({ "type": "response.reasoning_text.delta", "output_index": 0, "delta": "look." }),
        json!({ "type": "response.output_item.done", "output_index": 0, "item": reasoning_done }),
        json!({ "type": "response.output_item.added", "output_index": 1, "item": { "type": "message", "id": "msg_1", "phase": "commentary", "content": [] } }),
        json!({ "type": "response.output_text.delta", "output_index": 1, "delta": "Running it." }),
        json!({ "type": "response.output_item.done", "output_index": 1, "item": { "type": "message", "id": "msg_1", "phase": "commentary", "content": [{ "type": "output_text", "text": "Running it." }] } }),
        json!({ "type": "response.output_item.added", "output_index": 2, "item": { "type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "bash", "arguments": "" } }),
        json!({ "type": "response.function_call_arguments.delta", "output_index": 2, "delta": "{\"command\":" }),
        json!({ "type": "response.function_call_arguments.done", "output_index": 2, "arguments": "{\"command\":\"ls\"}" }),
        json!({ "type": "response.output_item.done", "output_index": 2, "item": { "type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "bash", "arguments": "{\"command\":\"ls\"}" } }),
        // 加密的推理内容只在终态里给出（Azure 的做法）：补进签名
        json!({ "type": "response.completed", "response": { "id": "resp_1", "status": "completed",
            "output": [{ "type": "reasoning", "id": "rs_1", "encrypted_content": "enc" }],
            "usage": { "input_tokens": 120, "output_tokens": 30, "total_tokens": 150, "input_tokens_details": { "cached_tokens": 100 } } } }),
    ]);
    let mut backfilled = reasoning_done.clone();
    backfilled["encrypted_content"] = "enc".into();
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
                    text: "Let me ".into()
                },
                StreamEvent::ReasoningDelta {
                    index: 0,
                    text: "look.".into()
                },
                StreamEvent::BlockEnd {
                    index: 0,
                    text: Some("Let me look.".into()),
                    signature: Some(reasoning_done.to_string())
                },
                StreamEvent::BlockStart {
                    index: 1,
                    kind: BlockKind::Text
                },
                StreamEvent::TextDelta {
                    index: 1,
                    text: "Running it.".into()
                },
                StreamEvent::BlockEnd {
                    index: 1,
                    text: Some("Running it.".into()),
                    signature: Some(r#"{"v":1,"id":"msg_1","phase":"commentary"}"#.into())
                },
                StreamEvent::BlockStart {
                    index: 2,
                    kind: BlockKind::ToolCall
                },
                StreamEvent::ToolCallDelta {
                    index: 2,
                    id: "call_1|fc_1".into(),
                    name: "bash".into(),
                    arguments_delta: "{\"command\":".into()
                },
                // 定稿比增量多出来的部分也作为增量给出
                StreamEvent::ToolCallDelta {
                    index: 2,
                    id: "call_1|fc_1".into(),
                    name: "bash".into(),
                    arguments_delta: "\"ls\"}".into()
                },
                StreamEvent::ToolCall {
                    index: 2,
                    id: "call_1|fc_1".into(),
                    name: "bash".into(),
                    arguments: "{\"command\":\"ls\"}".into(),
                    signature: None,
                },
                StreamEvent::BlockEnd {
                    index: 0,
                    text: None,
                    signature: Some(backfilled.to_string())
                },
                StreamEvent::ResponseId("resp_1".into()),
                StreamEvent::Usage(Usage {
                    input_tokens: 20,
                    output_tokens: 30,
                    cache_read_tokens: 100,
                    cache_write_tokens: 0,
                    total_tokens: 150
                }),
                StreamEvent::Finish(FinishReason::ToolCalls),
            ],
            "piece size {piece}"
        );
    }
}

#[tokio::test]
async fn stream_without_terminal_event_is_transport_error() {
    let stream = sse(&[
        json!({ "type": "response.output_item.added", "output_index": 0, "item": { "type": "message", "id": "m" } }),
        json!({ "type": "response.output_text.delta", "output_index": 0, "delta": "hi" }),
    ]);
    let events = parse(&stream, 64).await;
    let error = events.last().unwrap().as_ref().unwrap_err();
    assert_eq!(error.code, ErrorCode::Transport);
    assert!(error.code.retryable());
}

#[tokio::test]
async fn failures_and_truncation_are_reported() {
    let failed = sse(&[
        json!({ "type": "response.failed", "response": { "status": "failed", "error": { "code": "server_error", "message": "502 bad gateway" } } }),
    ]);
    assert_eq!(
        parse(&failed, 64)
            .await
            .last()
            .unwrap()
            .as_ref()
            .unwrap_err()
            .code,
        ErrorCode::Server
    );
    let error =
        sse(&[json!({ "type": "error", "code": "rate_limit_exceeded", "message": "slow down" })]);
    assert_eq!(
        parse(&error, 64)
            .await
            .last()
            .unwrap()
            .as_ref()
            .unwrap_err()
            .code,
        ErrorCode::RateLimit
    );
    let truncated = sse(&[
        json!({ "type": "response.output_item.added", "output_index": 0, "item": { "type": "message", "id": "m" } }),
        json!({ "type": "response.output_text.delta", "output_index": 0, "delta": "partial" }),
        json!({ "type": "response.incomplete", "response": { "status": "incomplete", "incomplete_details": { "reason": "max_output_tokens" } } }),
    ]);
    assert_eq!(
        parse(&truncated, 64)
            .await
            .last()
            .unwrap()
            .as_ref()
            .unwrap(),
        &StreamEvent::Finish(FinishReason::MaxTokens)
    );
    let empty =
        sse(&[json!({ "type": "response.completed", "response": { "status": "completed" } })]);
    assert_eq!(
        parse(&empty, 64)
            .await
            .last()
            .unwrap()
            .as_ref()
            .unwrap_err()
            .code,
        ErrorCode::EmptyResponse
    );
}

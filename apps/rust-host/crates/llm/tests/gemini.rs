//! Google Gemini API：请求体照 pi-ai 的 google-generative-ai / google-shared，流式解读保留思考与工具调用上的
//! `thoughtSignature`，按不同模型选择 `thinkingLevel` 或 `thinkingBudget`，并核对错误与中断情形。

use ftai_ext::{ModelApi, ModelSpec};
use ftai_llm::context::{Assistant, Block, Content, Context, Message, Part};
use ftai_llm::{
    BlockKind, ErrorCode, FinishReason, Request, StreamEvent, ToolSpec, Usage, parse_gemini,
};
use futures::StreamExt;
use serde_json::{Value, json};

fn gemini_request(model: &str, effort: Option<&str>, images: bool) -> Request {
    Request {
        provider: "custom-gemini".into(),
        model: ModelSpec {
            id: model.into(),
            name: model.into(),
            api: ModelApi::GoogleGenerativeAi,
            context_window: 1_048_576,
            max_output_tokens: 65_536,
            reasoning_efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
            default_reasoning_effort: Some("medium".into()),
            images,
            hidden: false,
            reserve_output: true,
            compat: None,
        },
        context: Context::default(),
        reasoning_effort: effort.map(str::to_owned),
        service_tier: None,
        batch_deadline_minutes: None,
        session_id: None,
        max_output_tokens: None,
        temperature: None,
        stop: Vec::new(),
    }
}

async fn decode(sse: &str, piece: usize, requested: &str) -> Vec<Result<StreamEvent, ErrorCode>> {
    let chunks: Vec<Result<Vec<u8>, std::io::Error>> = sse
        .as_bytes()
        .chunks(piece)
        .map(|chunk| Ok(chunk.to_vec()))
        .collect();
    parse_gemini(futures::stream::iter(chunks), requested)
        .map(|item| item.map_err(|error| error.code))
        .collect()
        .await
}

#[test]
fn gemini_3_request_replays_thought_signatures_and_multimodal_tool_results() {
    let mut request = gemini_request("gemini-3.1-pro-preview", Some("high"), true);
    request.temperature = Some(0.2);
    request.stop = vec!["END".into()];
    request.context = Context {
        system_prompt: "You are FtAi.".into(),
        messages: vec![
            Message::User {
                content: Content::Parts(vec![
                    Part::Text("看一下这张图".into()),
                    Part::Image {
                        mime_type: "image/png".into(),
                        data: "aW1n".into(),
                    },
                ]),
            },
            Message::System {
                text: "Mid-history instruction.".into(),
            },
            Message::Assistant(Assistant {
                api: "google-generative-ai".into(),
                provider: "custom-gemini".into(),
                model: "gemini-3.1-pro-preview".into(),
                stop_reason: "toolUse".into(),
                blocks: vec![
                    Block::Thinking {
                        text: "先查一下目录".into(),
                        signature: Some("dGhpbms=".into()),
                    },
                    // 带签名的空正文块必须原样保留
                    Block::Text {
                        text: String::new(),
                        signature: Some("dGV4dA==".into()),
                    },
                    Block::ToolCall {
                        id: "call_1".into(),
                        name: "bash".into(),
                        arguments: r#"{"command":"ls"}"#.into(),
                        signature: Some("Y2FsbA==".into()),
                    },
                    Block::ToolCall {
                        id: "call_2".into(),
                        name: "screenshot".into(),
                        arguments: "not json".into(),
                        signature: None,
                    },
                ],
            }),
            Message::ToolResult {
                call_id: "call_1".into(),
                content: Content::Text("Cargo.toml".into()),
                is_error: false,
            },
            Message::ToolResult {
                call_id: "call_2".into(),
                content: Content::Parts(vec![Part::Image {
                    mime_type: "image/png".into(),
                    data: "c2hvdA==".into(),
                }]),
                is_error: true,
            },
        ],
        tools: vec![ToolSpec::new(
            "bash",
            "Run shell commands",
            &json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string" },
                    "mode": { "type": "string", "const": "sync" }
                },
                "required": ["command"]
            }),
        )],
    };

    let body = request.body("https://generativelanguage.googleapis.com/v1beta");
    assert_eq!(
        body["systemInstruction"],
        json!({ "parts": [{ "text": "You are FtAi.\n\nMid-history instruction." }] })
    );
    assert_eq!(
        body["generationConfig"],
        json!({
            "maxOutputTokens": 65536,
            "temperature": 0.2,
            "stopSequences": ["END"],
            "thinkingConfig": { "includeThoughts": true, "thinkingLevel": "HIGH" }
        })
    );
    // parametersJsonSchema 将 const 改写为单值 enum
    assert_eq!(
        body["tools"],
        json!([{
            "functionDeclarations": [{
                "name": "bash",
                "description": "Run shell commands",
                "parametersJsonSchema": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string" },
                        "mode": { "type": "string", "enum": ["sync"] }
                    },
                    "required": ["command"]
                }
            }]
        }])
    );
    assert_eq!(
        body["contents"],
        json!([
            {
                "role": "user",
                "parts": [
                    { "text": "看一下这张图" },
                    { "inlineData": { "mimeType": "image/png", "data": "aW1n" } }
                ]
            },
            {
                "role": "model",
                "parts": [
                    { "thought": true, "text": "先查一下目录", "thoughtSignature": "dGhpbms=" },
                    { "text": "", "thoughtSignature": "dGV4dA==" },
                    {
                        "functionCall": { "name": "bash", "args": { "command": "ls" }, "id": "call_1" },
                        "thoughtSignature": "Y2FsbA=="
                    },
                    {
                        "functionCall": { "name": "screenshot", "args": { "_malformed_json": "not json" }, "id": "call_2" }
                    }
                ]
            },
            {
                "role": "user",
                "parts": [
                    {
                        "functionResponse": {
                            "name": "bash",
                            "id": "call_1",
                            "response": { "output": "Cargo.toml" }
                        }
                    },
                    {
                        "functionResponse": {
                            "name": "screenshot",
                            "id": "call_2",
                            "response": { "error": "(see attached image)" },
                            "parts": [{ "inlineData": { "mimeType": "image/png", "data": "c2hvdA==" } }]
                        }
                    }
                ]
            }
        ])
    );
}

#[test]
fn gemini_2_5_splits_tool_images_and_uses_thinking_budget() {
    let mut request = gemini_request("gemini-2.5-pro", Some("medium"), true);
    request.context = Context {
        system_prompt: String::new(),
        messages: vec![
            Message::Assistant(Assistant {
                api: "google-generative-ai".into(),
                provider: "custom-gemini".into(),
                model: "gemini-2.5-pro".into(),
                stop_reason: "toolUse".into(),
                blocks: vec![
                    Block::ToolCall {
                        id: "c1".into(),
                        name: "snap".into(),
                        arguments: "{}".into(),
                        signature: None,
                    },
                    Block::ToolCall {
                        id: "c2".into(),
                        name: "echo".into(),
                        arguments: "{}".into(),
                        signature: None,
                    },
                ],
            }),
            Message::ToolResult {
                call_id: "c1".into(),
                content: Content::Parts(vec![Part::Image {
                    mime_type: "image/png".into(),
                    data: "cG5n".into(),
                }]),
                is_error: false,
            },
            Message::ToolResult {
                call_id: "c2".into(),
                content: Content::Text("ok".into()),
                is_error: false,
            },
        ],
        tools: Vec::new(),
    };
    let body = request.body("https://generativelanguage.googleapis.com/v1beta");
    assert_eq!(
        body["generationConfig"]["thinkingConfig"],
        json!({ "includeThoughts": true, "thinkingBudget": 8192 })
    );
    // Gemini 2.5 不带 functionCall.id / functionResponse.id；所有 functionResponse 留在同一条 user turn，
    // 图片拆到紧随其后的独立 user turn
    assert_eq!(
        body["contents"],
        json!([
            {
                "role": "model",
                "parts": [
                    { "functionCall": { "name": "snap", "args": {} } },
                    { "functionCall": { "name": "echo", "args": {} } }
                ]
            },
            {
                "role": "user",
                "parts": [
                    { "functionResponse": { "name": "snap", "response": { "output": "(see attached image)" } } },
                    { "functionResponse": { "name": "echo", "response": { "output": "ok" } } }
                ]
            },
            {
                "role": "user",
                "parts": [
                    { "text": "Tool result image:" },
                    { "inlineData": { "mimeType": "image/png", "data": "cG5n" } }
                ]
            }
        ])
    );
}

#[test]
fn thinking_config_handles_gemini_3_0_pro_and_disabled_reasoning() {
    // Gemini 3.0 Pro 不支持 MEDIUM，medium / xhigh 映射到 HIGH，low 映射到 LOW
    let req_med = gemini_request("gemini-3-pro-preview", Some("medium"), false);
    assert_eq!(
        req_med.body("https://x")["generationConfig"]["thinkingConfig"],
        json!({ "includeThoughts": true, "thinkingLevel": "HIGH" })
    );
    let req_low = gemini_request("gemini-3-pro-preview", Some("low"), false);
    assert_eq!(
        req_low.body("https://x")["generationConfig"]["thinkingConfig"],
        json!({ "includeThoughts": true, "thinkingLevel": "LOW" })
    );
    // Gemini 3.1 Pro 支持 MEDIUM，xhigh 折到 HIGH
    let req_31 = gemini_request("gemini-3.1-pro-preview", Some("medium"), false);
    assert_eq!(
        req_31.body("https://x")["generationConfig"]["thinkingConfig"],
        json!({ "includeThoughts": true, "thinkingLevel": "MEDIUM" })
    );
    let req_xhigh = gemini_request("gemini-4-argon", Some("xhigh"), false);
    assert_eq!(
        req_xhigh.body("https://x")["generationConfig"]["thinkingConfig"],
        json!({ "includeThoughts": true, "thinkingLevel": "HIGH" })
    );
    // 未选档位或关闭思考开关时省略 thinkingConfig
    let req_none = gemini_request("gemini-2.5-pro", None, false);
    assert!(
        req_none.body("https://x")["generationConfig"]
            .get("thinkingConfig")
            .is_none()
    );
    let mut req_off = gemini_request("gemini-2.5-pro", Some("high"), false);
    req_off.model.reasoning_efforts.clear();
    assert!(
        req_off.body("https://x")["generationConfig"]
            .get("thinkingConfig")
            .is_none()
    );
}

#[test]
fn cross_model_history_strips_foreign_signatures_and_normalizes_tool_ids() {
    let mut request = gemini_request("gemini-3-flash-preview", None, false);
    request.context.messages = vec![
        Message::Assistant(Assistant {
            api: "openai-responses".into(),
            provider: "other".into(),
            model: "gpt-5".into(),
            stop_reason: "toolUse".into(),
            blocks: vec![
                Block::Thinking {
                    text: "别的模型的思考".into(),
                    signature: Some("{\"type\":\"reasoning\"}".into()),
                },
                Block::Redacted {
                    data: "secret".into(),
                },
                Block::ToolCall {
                    id: "call_1|fc.2".into(),
                    name: "bash".into(),
                    arguments: "{}".into(),
                    signature: Some("Y2FsbA==".into()),
                },
            ],
        }),
        Message::ToolResult {
            call_id: "call_1|fc.2".into(),
            content: Content::Text("done".into()),
            is_error: false,
        },
    ];
    let body = request.body("https://x");
    assert_eq!(
        body["contents"],
        json!([
            {
                "role": "model",
                "parts": [
                    { "text": "别的模型的思考" },
                    { "functionCall": { "name": "bash", "args": {}, "id": "call_1_fc_2" } }
                ]
            },
            {
                "role": "user",
                "parts": [
                    { "functionResponse": { "name": "bash", "id": "call_1_fc_2", "response": { "output": "done" } } }
                ]
            }
        ])
    );
}

#[tokio::test]
async fn decodes_streaming_thinking_text_tool_calls_signatures_and_usage() {
    let sse = [
        json!({
            "responseId": "resp_1",
            "modelVersion": "gemini-3.1-pro-preview-001",
            "candidates": [{
                "content": { "role": "model", "parts": [
                    { "thought": true, "text": "先想", "thoughtSignature": "dGhpbms=" }
                ] }
            }]
        }),
        json!({
            "candidates": [{
                "content": { "role": "model", "parts": [
                    { "thought": true, "text": "一下" }
                ] }
            }]
        }),
        json!({
            "candidates": [{
                "content": { "role": "model", "parts": [
                    { "text": "好的，" },
                    { "text": "我来查", "thoughtSignature": "dGV4dA==" }
                ] }
            }]
        }),
        json!({
            "candidates": [{
                "content": { "role": "model", "parts": [
                    {
                        "functionCall": { "id": "fc_1", "name": "bash", "args": { "command": "ls" } },
                        "thoughtSignature": "Y2FsbA=="
                    }
                ] },
                "finishReason": "STOP"
            }],
            "usageMetadata": {
                "promptTokenCount": 120,
                "cachedContentTokenCount": 40,
                "candidatesTokenCount": 30,
                "thoughtsTokenCount": 20,
                "totalTokenCount": 170
            }
        }),
    ]
    .into_iter()
    .map(|chunk: Value| format!("data: {chunk}\n\n"))
    .collect::<String>();

    for piece in [1, 7, 4096] {
        let events = decode(&sse, piece, "gemini-3.1-pro-preview").await;
        assert_eq!(
            events,
            vec![
                Ok(StreamEvent::BlockStart {
                    index: 0,
                    kind: BlockKind::Reasoning,
                }),
                Ok(StreamEvent::ReasoningDelta {
                    index: 0,
                    text: "先想".into(),
                }),
                Ok(StreamEvent::ReasoningDelta {
                    index: 0,
                    text: "一下".into(),
                }),
                Ok(StreamEvent::BlockEnd {
                    index: 0,
                    text: Some("先想一下".into()),
                    signature: Some("dGhpbms=".into()),
                }),
                Ok(StreamEvent::BlockStart {
                    index: 1,
                    kind: BlockKind::Text,
                }),
                Ok(StreamEvent::TextDelta {
                    index: 1,
                    text: "好的，".into(),
                }),
                Ok(StreamEvent::TextDelta {
                    index: 1,
                    text: "我来查".into(),
                }),
                Ok(StreamEvent::BlockEnd {
                    index: 1,
                    text: Some("好的，我来查".into()),
                    signature: Some("dGV4dA==".into()),
                }),
                Ok(StreamEvent::BlockStart {
                    index: 2,
                    kind: BlockKind::ToolCall,
                }),
                Ok(StreamEvent::ToolCallDelta {
                    index: 2,
                    id: "fc_1".into(),
                    name: "bash".into(),
                    arguments_delta: r#"{"command":"ls"}"#.into(),
                }),
                Ok(StreamEvent::ToolCall {
                    index: 2,
                    id: "fc_1".into(),
                    name: "bash".into(),
                    arguments: r#"{"command":"ls"}"#.into(),
                    signature: Some("Y2FsbA==".into()),
                }),
                Ok(StreamEvent::ResponseId("resp_1".into())),
                Ok(StreamEvent::ResponseModel(
                    "gemini-3.1-pro-preview-001".into()
                )),
                Ok(StreamEvent::Usage(Usage {
                    input_tokens: 80,
                    output_tokens: 50,
                    cache_read_tokens: 40,
                    cache_write_tokens: 0,
                    total_tokens: 170,
                })),
                Ok(StreamEvent::Finish(FinishReason::ToolCalls)),
            ],
            "piece size {piece}"
        );
    }
}

#[tokio::test]
async fn decodes_prompt_block_safety_refusal_empty_and_truncated_streams() {
    // promptFeedback 拦截按 Refused 失败
    let blocked = format!(
        "data: {}\n\n",
        json!({
            "promptFeedback": {
                "blockReason": "SAFETY",
                "safetyRatings": [{ "category": "HARM_CATEGORY_DANGEROUS_CONTENT", "probability": "HIGH" }]
            }
        })
    );
    assert_eq!(
        decode(&blocked, 64, "gemini-2.5-flash").await,
        vec![Err(ErrorCode::Refused)]
    );

    // SAFETY finishReason 按 Refused 失败
    let safety = format!(
        "data: {}\n\n",
        json!({ "candidates": [{ "finishReason": "SAFETY" }] })
    );
    assert_eq!(
        decode(&safety, 64, "gemini-2.5-flash").await,
        vec![Err(ErrorCode::Refused)]
    );

    // 正常 STOP 但无任何内容按 EmptyResponse
    let empty = format!(
        "data: {}\n\n",
        json!({ "candidates": [{ "finishReason": "STOP" }] })
    );
    assert_eq!(
        decode(&empty, 64, "gemini-2.5-flash").await,
        vec![Err(ErrorCode::EmptyResponse)]
    );

    // 缺少 finishReason 按 Transport
    let truncated = format!(
        "data: {}\n\n",
        json!({ "candidates": [{ "content": { "role": "model", "parts": [{ "text": "hi" }] } }] })
    );
    assert!(matches!(
        decode(&truncated, 64, "gemini-2.5-flash").await.last(),
        Some(Err(ErrorCode::Transport))
    ));

    // 流内错误对象按服务商类别分类
    let stream_err = format!(
        "data: {}\n\n",
        json!({ "error": { "code": 429, "message": "Resource has been exhausted", "status": "RESOURCE_EXHAUSTED" } })
    );
    assert_eq!(
        decode(&stream_err, 64, "gemini-2.5-flash").await,
        vec![Err(ErrorCode::RateLimit)]
    );

    // 缺 id 或重复 id 的工具调用自动生成唯一 id
    let no_ids = format!(
        "data: {}\n\n",
        json!({
            "candidates": [{
                "content": { "role": "model", "parts": [
                    { "functionCall": { "name": "bash", "args": {} } },
                    { "functionCall": { "name": "bash", "args": {} } }
                ] },
                "finishReason": "STOP"
            }]
        })
    );
    let events = decode(&no_ids, 64, "gemini-2.5-flash").await;
    let ids: Vec<String> = events
        .into_iter()
        .filter_map(|event| match event {
            Ok(StreamEvent::ToolCall { id, .. }) => Some(id),
            _ => None,
        })
        .collect();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
    assert!(ids[0].starts_with("bash_"));
}

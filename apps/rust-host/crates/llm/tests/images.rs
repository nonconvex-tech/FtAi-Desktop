//! 带图片的用户消息与工具结果在两种协议里的样子（pi-ai 1.1.0 的 convertMessages 与 convertResponsesMessages）。

use ftai_ext::{ModelApi, ModelSpec};
use ftai_llm::Request;
use ftai_llm::context::{Assistant, Block, Content, Context, Message, Part};
use serde_json::{Value, json};

fn request(api: ModelApi, images: bool) -> Request {
    let image = |data: &str| Part::Image {
        mime_type: "image/png".into(),
        data: data.into(),
    };
    let call = |id: &str| Block::ToolCall {
        id: id.into(),
        name: "bash".into(),
        arguments: "{}".into(),
        signature: None,
    };
    let result = |id: &str, content: Content| Message::ToolResult {
        call_id: id.into(),
        content,
        is_error: false,
    };
    Request {
        provider: "managed-ext".into(),
        model: ModelSpec {
            id: "m".into(),
            name: "m".into(),
            api,
            context_window: 1_048_576,
            max_output_tokens: 32_768,
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
            images,
            hidden: false,
            reserve_output: false,
            verbosity: None,
            compat: None,
        },
        context: Context {
            system_prompt: String::new(),
            tools: Vec::new(),
            messages: vec![
                Message::User {
                    content: Content::Parts(vec![
                        Part::Text("看图".into()),
                        Part::Text("说明".into()),
                        image("AAAA"),
                    ]),
                },
                Message::Assistant(Assistant {
                    api: api.as_str().into(),
                    provider: "managed-ext".into(),
                    model: "m".into(),
                    stop_reason: "toolUse".into(),
                    blocks: vec![call("c1"), call("c2"), call("c3")],
                }),
                result("c1", "".into()),
                result(
                    "c2",
                    Content::Parts(vec![Part::Text("截图".into()), image("BBBB")]),
                ),
                result("c3", Content::Parts(vec![image("CCCC")])),
                Message::User {
                    content: "继续".into(),
                },
            ],
        },
        reasoning_effort: None,
        session_id: None,
        max_output_tokens: None,
        temperature: None,
        stop: Vec::new(),
    }
}

#[test]
fn completions_moves_tool_images_into_a_user_message() {
    let body = request(ModelApi::OpenaiCompletions, true).body("http://gateway/api/v1/llm");
    let url = |data: &str| json!({ "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{data}") } });
    let expected: Vec<Value> = vec![
        json!({ "role": "user", "content": [{ "type": "text", "text": "看图" }, { "type": "text", "text": "说明" }, url("AAAA")] }),
        json!({ "role": "assistant", "content": null, "tool_calls": [
            { "id": "c1", "type": "function", "function": { "name": "bash", "arguments": "{}" } },
            { "id": "c2", "type": "function", "function": { "name": "bash", "arguments": "{}" } },
            { "id": "c3", "type": "function", "function": { "name": "bash", "arguments": "{}" } },
        ] }),
        json!({ "role": "tool", "content": "(no output)", "tool_call_id": "c1" }),
        json!({ "role": "tool", "content": "截图", "tool_call_id": "c2" }),
        json!({ "role": "tool", "content": "(see attached image)", "tool_call_id": "c3" }),
        // 连续的工具结果里的图片攒在一起，跟在最后一个结果之后
        json!({ "role": "user", "content": [{ "type": "text", "text": "Attached image(s) from tool result:" }, url("BBBB"), url("CCCC")] }),
        json!({ "role": "user", "content": "继续" }),
    ];
    assert_eq!(body["messages"], Value::Array(expected));

    // 不收图的模型：工具结果里的图片不发（用户消息里的图片在 Agent 核心已经换成占位）
    let body = request(ModelApi::OpenaiCompletions, false).body("http://gateway/api/v1/llm");
    let roles: Vec<&str> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["role"].as_str().unwrap())
        .collect();
    assert_eq!(roles, ["user", "assistant", "tool", "tool", "tool", "user"]);
}

#[test]
fn responses_keeps_tool_images_in_the_output() {
    let body = request(ModelApi::OpenaiResponses, true).body("http://gateway/api/v1/llm");
    let image = |data: &str| json!({ "type": "input_image", "detail": "auto", "image_url": format!("data:image/png;base64,{data}") });
    let input = body["input"].as_array().unwrap();
    assert_eq!(
        input[0],
        json!({ "role": "user", "content": [{ "type": "input_text", "text": "看图" }, { "type": "input_text", "text": "说明" }, image("AAAA")] })
    );
    let outputs: Vec<&Value> = input
        .iter()
        .filter(|item| item["type"] == "function_call_output")
        .map(|item| &item["output"])
        .collect();
    assert_eq!(
        outputs,
        [
            &json!("(no output)"),
            &json!([{ "type": "input_text", "text": "截图" }, image("BBBB")]),
            &json!([image("CCCC")]),
        ]
    );

    // 不收图的模型：只有文本，没有文本时写明有图
    let body = request(ModelApi::OpenaiResponses, false).body("http://gateway/api/v1/llm");
    let outputs: Vec<Value> = body["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] == "function_call_output")
        .map(|item| item["output"].clone())
        .collect();
    assert_eq!(
        outputs,
        [
            json!("(no output)"),
            json!("截图"),
            json!("(see attached image)")
        ]
    );
}

#[test]
fn a_new_tool_image_only_appends_to_the_request() {
    // 提示缓存按前缀命中：读一张图不能改写之前已经发过的任何内容，否则整段历史要重算
    for (api, list) in [
        (ModelApi::OpenaiCompletions, "messages"),
        (ModelApi::OpenaiResponses, "input"),
    ] {
        let mut request = request(api, true);
        let before = request.body("http://gateway/api/v1/llm");
        request.context.messages.extend([
            Message::Assistant(Assistant {
                api: api.as_str().into(),
                provider: "managed-ext".into(),
                model: "m".into(),
                stop_reason: "toolUse".into(),
                blocks: vec![Block::ToolCall {
                    id: "c4".into(),
                    name: "read_image".into(),
                    arguments: "{}".into(),
                    signature: None,
                }],
            }),
            Message::ToolResult {
                call_id: "c4".into(),
                content: Content::Parts(vec![
                    Part::Text("截图".into()),
                    Part::Image {
                        mime_type: "image/jpeg".into(),
                        data: "DDDD".into(),
                    },
                ]),
                is_error: false,
            },
        ]);
        let mut after = request.body("http://gateway/api/v1/llm");
        let sent = before[list].as_array().unwrap().len();
        let items = after[list].as_array_mut().unwrap();
        assert!(items.len() > sent, "{list}：新的一步要在后面");
        items.truncate(sent);
        assert_eq!(after, before, "{list}：之前发过的内容与其余字段都不变");
    }
}

#[test]
fn images_count_as_4800_characters_in_the_estimate() {
    let with = request(ModelApi::OpenaiCompletions, true);
    let mut without = request(ModelApi::OpenaiCompletions, true);
    // 去掉三张图片：每张按 4800 字、3.5 字一个 token 估算
    for message in &mut without.context.messages {
        if let Message::User {
            content: Content::Parts(parts),
        }
        | Message::ToolResult {
            content: Content::Parts(parts),
            ..
        } = message
        {
            parts.retain(|part| matches!(part, Part::Text(_)));
        }
    }
    let tokens = |request: &Request| ftai_llm::context::estimate_tokens(&request.context);
    assert_eq!(tokens(&with) - tokens(&without), 1371 + 1371 + 1372);
}

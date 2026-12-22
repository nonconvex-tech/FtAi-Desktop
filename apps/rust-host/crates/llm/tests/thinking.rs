//! Chat Completions 的思考参数在各家服务上的写法（pi-ai 1.1.0 的 buildParams 按 thinkingFormat 分支的那段，以及
//! DeepSeek 要求历史回复带 `reasoning_content`）。期望值由 pi-ai 1.1.0 的 openai-completions 在 Node 里用同样的
//! 地址、档位与历史算出。

use ftai_ext::{ModelApi, ModelSpec};
use ftai_llm::Request;
use ftai_llm::context::{Assistant, Block, Context, Message};
use serde_json::{Map, Value, json};

/// 一问一答（回复来自另一个模型、不带推理）再追问。
fn request(reasoning: bool, effort: Option<&str>) -> Request {
    Request {
        provider: "custom-x".into(),
        model: ModelSpec {
            id: "m".into(),
            name: "m".into(),
            api: ModelApi::OpenaiCompletions,
            context_window: 262_144,
            max_output_tokens: 32_768,
            reasoning_efforts: if reasoning {
                ["low", "medium", "high", "xhigh"].map(Into::into).to_vec()
            } else {
                Vec::new()
            },
            default_reasoning_effort: None,
            images: false,
            hidden: false,
            reserve_output: false,
            compat: None,
        },
        context: Context {
            system_prompt: String::new(),
            tools: Vec::new(),
            messages: vec![
                Message::User {
                    content: "q1".into(),
                },
                Message::Assistant(Assistant {
                    api: "openai-completions".into(),
                    provider: "other".into(),
                    model: "other".into(),
                    stop_reason: "stop".into(),
                    blocks: vec![Block::Text {
                        text: "a1".into(),
                        signature: None,
                    }],
                }),
                Message::User {
                    content: "q2".into(),
                },
            ],
        },
        reasoning_effort: effort.map(Into::into),
        service_tier: None,
        batch_deadline_minutes: None,
        session_id: None,
        max_output_tokens: None,
        temperature: None,
        stop: Vec::new(),
    }
}

/// 请求体里与思考有关的字段，加上那条回复的 `reasoning_content`。
fn thinking_fields(base_url: &str, reasoning: bool, effort: Option<&str>) -> Value {
    let body = request(reasoning, effort).body(base_url);
    let mut picked = Map::new();
    for key in ["thinking", "reasoning", "reasoning_effort"] {
        if let Some(value) = body.get(key) {
            picked.insert(key.into(), value.clone());
        }
    }
    let assistant = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "assistant")
        .unwrap();
    if let Some(content) = assistant.get("reasoning_content") {
        picked.insert("assistant_reasoning_content".into(), content.clone());
    }
    Value::Object(picked)
}

#[test]
fn each_service_gets_its_own_thinking_format() {
    let deepseek = "https://api.deepseek.com/v1";
    let zai = "https://open.bigmodel.cn/api/paas/v4";
    let together = "https://api.together.xyz/v1";
    let openrouter = "https://openrouter.ai/api/v1";
    let local = "http://localhost:8317/v1";
    let cases = [
        (
            deepseek,
            Some("high"),
            json!({ "thinking": { "type": "enabled" }, "reasoning_effort": "high", "assistant_reasoning_content": "" }),
        ),
        (
            deepseek,
            None,
            json!({ "thinking": { "type": "disabled" }, "assistant_reasoning_content": "" }),
        ),
        (
            zai,
            Some("high"),
            json!({ "thinking": { "type": "enabled", "clear_thinking": false } }),
        ),
        (zai, None, json!({ "thinking": { "type": "disabled" } })),
        (
            together,
            Some("high"),
            json!({ "reasoning": { "enabled": true } }),
        ),
        (together, None, json!({ "reasoning": { "enabled": false } })),
        (
            openrouter,
            Some("xhigh"),
            json!({ "reasoning": { "effort": "xhigh" } }),
        ),
        (
            openrouter,
            None,
            json!({ "reasoning": { "effort": "none" } }),
        ),
        // 蚂蚁百灵与 Moonshot 不支持 reasoning_effort，什么都不发
        ("https://api.ant-ling.com/v1", Some("high"), json!({})),
        ("https://api.moonshot.cn/v1", Some("high"), json!({})),
        (local, Some("high"), json!({ "reasoning_effort": "high" })),
        (local, None, json!({})),
    ];
    for (base_url, effort, expected) in cases {
        assert_eq!(
            thinking_fields(base_url, true, effort),
            expected,
            "{base_url} {effort:?}"
        );
    }
}

#[test]
fn models_without_reasoning_get_no_thinking_params() {
    assert_eq!(
        thinking_fields("https://api.deepseek.com/v1", false, Some("high")),
        json!({})
    );
}

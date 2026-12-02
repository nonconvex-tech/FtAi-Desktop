//! 模型看到的工具名与结果交给模型的文本，照 0.12 的 tests/mcp-client.test.ts 里 publicToolName 与工具执行的投影部分。

use ftai_plugin_mcp::tools::{call_tool_result, extract_text, public_tool_name};
use serde_json::json;
use sha2::{Digest, Sha256};

fn hash(server: &str, raw: &str) -> String {
    let digest = Sha256::digest(format!("{server}\0{raw}").as_bytes());
    digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()[..12]
        .to_owned()
}

#[test]
fn clean_names_are_joined_verbatim() {
    assert_eq!(
        public_tool_name("github", "create_issue"),
        "mcp__github__create_issue"
    );
    assert_eq!(
        public_tool_name("my-server", "do-it"),
        "mcp__my-server__do-it"
    );
}

#[test]
fn invalid_characters_are_replaced_and_an_identity_hash_appended() {
    assert_eq!(
        public_tool_name("fixture", "dotted.name"),
        format!(
            "mcp__fixture__dotted_name_{}",
            hash("fixture", "dotted.name")
        )
    );
    // 同 0.12 按 UTF-16 码元替换：非 BMP 字符换成两个 `_`
    assert_eq!(
        public_tool_name("s", "a😀"),
        format!("mcp__s__a___{}", hash("s", "a😀"))
    );
}

#[test]
fn long_names_are_truncated_with_an_identity_hash() {
    let raw = "x".repeat(80);
    let name = public_tool_name("server", &raw);
    assert_eq!(name.len(), 64);
    assert_eq!(
        name,
        format!(
            "{}_{}",
            &format!("mcp__server__{raw}")[..51],
            hash("server", &raw)
        )
    );
}

#[test]
fn names_are_deterministic_and_distinct_identities_do_not_collide() {
    assert_eq!(public_tool_name("a", "b.c"), public_tool_name("a", "b.c"));
    assert_ne!(public_tool_name("a", "b.c"), public_tool_name("a", "b_c"));
    assert_ne!(
        public_tool_name("a_b", "c.d"),
        public_tool_name("a", "b_c.d")
    );
}

#[test]
fn text_blocks_are_joined_with_newlines() {
    let content = [
        json!({ "type": "text", "text": "one" }),
        json!({ "type": "text", "text": "two" }),
    ];
    assert_eq!(extract_text(&content, "tool"), "one\ntwo");
}

#[test]
fn results_for_apps_keep_only_the_four_spec_fields() {
    let raw = json!({
        "content": [{ "type": "text", "text": "ok" }],
        "structuredContent": { "a": 1 },
        "isError": false,
        "_meta": { "x": 1 },
        "extra": true
    });
    let shown = |raw: &serde_json::Value| serde_json::to_value(call_tool_result(raw)).unwrap();
    assert_eq!(
        shown(&raw),
        json!({
            "content": [{ "type": "text", "text": "ok" }],
            "structuredContent": { "a": 1 },
            "isError": false,
            "_meta": { "x": 1 }
        })
    );
    assert_eq!(shown(&json!({})), json!({ "content": [] }));
}

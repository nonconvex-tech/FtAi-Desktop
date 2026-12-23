//! 插件交回的 `agent/pre-step` 结论的核对：宿主自己会给出的消息形状原样交回都要放行，形状不对的说得出原因。

use ftai_ext::{FailClosed, PreStepDecision};
use serde_json::{Value, json};

fn enter(attachment: Value) -> PreStepDecision {
    PreStepDecision::Enter {
        messages: vec![json!({
            "content": [
                { "type": "text", "text": "看看这张表" },
                { "type": "file", "attachment": attachment },
            ],
            "source": { "kind": "user", "rpcId": "m-1" },
            "role": "user",
            "id": "u-1",
        })],
    }
}

#[test]
fn both_kinds_of_file_references_pass_unchanged() {
    for attachment in [
        json!({ "attachmentId": "sha256:a", "name": "a.xlsx", "bytes": 1 }),
        json!({ "path": "/data/a.xlsx", "name": "a.xlsx", "bytes": 1 }),
    ] {
        assert_eq!(enter(attachment.clone()).checked(), Ok(enter(attachment)));
    }
}

#[test]
fn a_file_without_any_reference_is_refused() {
    assert!(
        enter(json!({ "name": "a.xlsx", "bytes": 1 }))
            .checked()
            .is_err()
    );
}

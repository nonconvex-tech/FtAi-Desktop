//! 各测试共用的小工具。
#![allow(dead_code)]

pub mod targets;

use ftai_session::{Event, SurfaceOp};
use serde_json::{Value, json};

/// vitest 的 `toMatchObject`：期望里的每个键在实际值里都有且相符（对象按子集比，数组逐项比且长度相同，其余按值比）。
pub fn matches(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => expected
            .iter()
            .all(|(key, value)| actual.get(key).is_some_and(|actual| matches(actual, value))),
        (Value::Array(actual), Value::Array(expected)) => {
            actual.len() == expected.len()
                && actual.iter().zip(expected).all(|(a, e)| matches(a, e))
        }
        (actual, expected) => actual == expected,
    }
}

#[track_caller]
pub fn assert_matches(actual: &Value, expected: &Value) {
    assert!(
        matches(actual, expected),
        "expected to match\n  actual: {actual:#}\nexpected: {expected:#}"
    );
}

/// 宿主接着写的一轮（0.12 测试的 `withContinuedTurn`）：系统提示在历史之后追加，或替换开头那条。
pub fn with_continued_turn(events: &[Event], replace_seq: Option<u64>) -> Vec<Event> {
    let turn = events
        .iter()
        .filter(|event| event.kind == "turn/start")
        .filter_map(|event| event.data["turn"].as_u64())
        .max()
        .unwrap_or(0)
        + 1;
    let time = events.iter().map(|event| event.time).max().unwrap_or(0);
    let mut out = events.to_vec();
    let mut push = |kind: &str, data: Value, surface: Option<SurfaceOp>, sources: Vec<u64>| {
        out.push(Event {
            kind: kind.into(),
            seq: out.len() as u64,
            time,
            data,
            ignorable: false,
            source_event_seqs: sources,
            surface_op: surface,
        });
    };
    let prompt = json!({ "id": format!("continued-{turn}:system"), "role": "system", "content": [{ "type": "text", "text": "系统提示" }], "source": { "kind": "system-prompt" } });
    push("turn/start", json!({ "turn": turn }), None, Vec::new());
    push(
        "step/start",
        json!({ "turn": turn, "step": 1 }),
        None,
        Vec::new(),
    );
    match replace_seq {
        None => push(
            "system/message",
            json!({ "turn": turn, "step": 1, "message": prompt }),
            Some(SurfaceOp::Append),
            Vec::new(),
        ),
        Some(seq) => push(
            "system/message",
            json!({ "turn": turn, "step": 1, "message": prompt }),
            Some(SurfaceOp::Replace {
                start_seq: seq,
                end_seq: seq,
            }),
            vec![seq],
        ),
    }
    push(
        "user/message",
        json!({ "id": format!("continued-{turn}:user"), "role": "user", "content": [{ "type": "text", "text": "继续" }], "source": { "kind": "user" } }),
        Some(SurfaceOp::Append),
        Vec::new(),
    );
    push(
        "step/end",
        json!({ "turn": turn, "step": 1 }),
        None,
        Vec::new(),
    );
    push(
        "turn/end",
        json!({ "turn": turn, "reason": { "kind": "completed" } }),
        None,
        Vec::new(),
    );
    out
}

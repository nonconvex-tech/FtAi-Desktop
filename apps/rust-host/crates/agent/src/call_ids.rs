//! 工具调用的编号在一个会话里唯一：审批、调用与结果的配对、界面上的每一步都按它认是哪一次调用。编号由模型服务给，
//! 第三方接口可能在不同的请求里给出相同的，或者不给。重复的换成没用过的，没给的补一个，其余原样。

use std::collections::{HashMap, HashSet};

use ftai_llm::StreamEvent;
use ftai_session::Event;
use serde_json::Value;

/// 一次请求的编号：流式增量与定稿给出同一个，写进会话的就是推给界面的。
pub(crate) struct CallIds {
    used: HashSet<String>,
    /// 这次回复里已经定下的编号，按块序号。
    assigned: HashMap<usize, String>,
}

impl CallIds {
    /// `events` 是发请求时的会话日志，其中各条回复里的编号都算用过。
    pub(crate) fn new(events: &[Event]) -> CallIds {
        let used = events
            .iter()
            .filter(|event| event.kind == "assistant/message")
            .filter_map(|event| event.data["message"]["content"].as_array())
            .flatten()
            .filter(|block| block["type"] == "tool-call")
            .filter_map(|block| block["id"].as_str())
            .map(str::to_owned)
            .collect();
        CallIds {
            used,
            assigned: HashMap::new(),
        }
    }

    /// 协议层的事件。
    pub(crate) fn event(&mut self, mut event: StreamEvent) -> StreamEvent {
        match &mut event {
            StreamEvent::ToolCallDelta { index, id, .. } => self.partial(*index, id),
            StreamEvent::ToolCall { index, id, .. } => self.settle(*index, id),
            _ => {}
        }
        event
    }

    /// `llm/stream` 的监听者或自带流式实现的路由给的 StreamChunk。
    pub(crate) fn chunk(&mut self, mut chunk: Value) -> Value {
        let index = chunk["index"].as_u64().unwrap_or_default() as usize;
        let (slot, settled) = match chunk["type"].as_str() {
            Some("tool-call-delta") => (&mut chunk["id"], false),
            Some("block-end") if chunk["block"]["type"] == "tool-call" => {
                (&mut chunk["block"]["id"], true)
            }
            _ => return chunk,
        };
        let mut id = slot.as_str().unwrap_or_default().to_owned();
        if settled {
            self.settle(index, &mut id);
        } else {
            self.partial(index, &mut id);
        }
        *slot = id.into();
        chunk
    }

    /// 增量：服务端还没给编号时留空，等后面的增量或定稿。
    fn partial(&mut self, index: usize, id: &mut String) {
        if !id.is_empty() || self.assigned.contains_key(&index) {
            self.settle(index, id);
        }
    }

    fn settle(&mut self, index: usize, id: &mut String) {
        if let Some(assigned) = self.assigned.get(&index) {
            id.clone_from(assigned);
            return;
        }
        if id.is_empty() || self.used.contains(id.as_str()) {
            let base = if id.is_empty() { "call" } else { id.as_str() };
            *id = (1..)
                .map(|n: u64| format!("{base}_{n}"))
                .find(|candidate| !self.used.contains(candidate))
                .expect("an unbounded counter always finds a free id");
        }
        self.used.insert(id.clone());
        self.assigned.insert(index, id.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 会话里已经有这些编号的调用。
    fn after(ids: &[&str]) -> CallIds {
        let content: Vec<Value> = ids
            .iter()
            .map(|id| json!({ "type": "tool-call", "id": id, "name": "bash", "arguments": "{}" }))
            .collect();
        CallIds::new(&[Event::new(
            "assistant/message",
            json!({ "message": { "content": content } }),
        )])
    }

    fn delta(ids: &mut CallIds, index: usize, id: &str) -> String {
        let event = ids.event(StreamEvent::ToolCallDelta {
            index,
            id: id.into(),
            name: "bash".into(),
            arguments_delta: String::new(),
        });
        match event {
            StreamEvent::ToolCallDelta { id, .. } => id,
            other => panic!("unexpected event {other:?}"),
        }
    }

    fn call(ids: &mut CallIds, index: usize, id: &str) -> String {
        let event = ids.event(StreamEvent::ToolCall {
            index,
            id: id.into(),
            name: "bash".into(),
            arguments: "{}".into(),
            signature: None,
        });
        match event {
            StreamEvent::ToolCall { id, .. } => id,
            other => panic!("unexpected event {other:?}"),
        }
    }

    #[test]
    fn unused_ids_pass_through() {
        let mut ids = after(&["call_a"]);
        assert_eq!(delta(&mut ids, 0, "call_b"), "call_b");
        assert_eq!(call(&mut ids, 0, "call_b"), "call_b");
    }

    #[test]
    fn ids_used_earlier_in_the_session_are_replaced_consistently() {
        let mut ids = after(&["call_0", "call_0_1"]);
        assert_eq!(delta(&mut ids, 0, "call_0"), "call_0_2");
        assert_eq!(delta(&mut ids, 0, "call_0"), "call_0_2");
        assert_eq!(call(&mut ids, 0, "call_0"), "call_0_2");
    }

    #[test]
    fn repeated_ids_within_one_reply_are_told_apart_by_block() {
        let mut ids = after(&[]);
        assert_eq!(call(&mut ids, 0, "call_0"), "call_0");
        assert_eq!(call(&mut ids, 1, "call_0"), "call_0_1");
    }

    #[test]
    fn missing_ids_stay_empty_while_streaming_and_are_filled_in_at_the_end() {
        let mut ids = after(&["call_1"]);
        assert_eq!(delta(&mut ids, 0, ""), "");
        assert_eq!(call(&mut ids, 0, ""), "call_2");
        // 第一段增量没带编号、后面才给的，用服务端的
        assert_eq!(delta(&mut ids, 1, ""), "");
        assert_eq!(delta(&mut ids, 1, "call_x"), "call_x");
    }

    #[test]
    fn stream_chunks_follow_the_same_rules() {
        let mut ids = after(&["call_0"]);
        let delta = ids.chunk(
            json!({ "type": "tool-call-delta", "index": 2, "id": "call_0", "argumentsDelta": "{" }),
        );
        assert_eq!(delta["id"], "call_0_1");
        let end = ids.chunk(json!({ "type": "block-end", "index": 2, "block": { "type": "tool-call", "id": "call_0", "name": "bash", "arguments": "{}" } }));
        assert_eq!(end["block"]["id"], "call_0_1");
        let text =
            json!({ "type": "block-end", "index": 0, "block": { "type": "text", "text": "hi" } });
        assert_eq!(ids.chunk(text.clone()), text);
    }
}

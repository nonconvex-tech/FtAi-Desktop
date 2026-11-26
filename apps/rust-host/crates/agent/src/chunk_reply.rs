//! 流式输出（v4 的 StreamChunk）拼成一步的回复：`llm/stream` 的监听者改写过的流与自带流式实现的路由给的流，都不是协议层的事件。
//! 写进会话的就是这样拼出来的结果，所以回放时对得上（同 0.12 的 `llm` 的 BlockAssembler）：同一块只认第一次结束，结束之后到的
//! 增量不算；只有增量、没有结束的工具调用按增量拼出。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use ftai_llm::{BlockKind, FinishReason, LlmError, StreamEvent, Usage};
use serde_json::Value;

use crate::turn::Reply;

/// 协议层这次请求最后的失败。chunk 里只有错误码与说明，这里留着原样的错误：是否交给重试策略、HTTP 状态都不在 chunk 上。
pub(crate) type ErrorSlot = Arc<Mutex<Option<LlmError>>>;

#[derive(Default)]
pub(crate) struct ChunkReply {
    errors: ErrorSlot,
    closed: BTreeSet<usize>,
    /// 还没结束的工具调用：id、名字与参数。
    calls: BTreeMap<usize, (String, String, String)>,
}

impl ChunkReply {
    pub(crate) fn new(errors: ErrorSlot) -> ChunkReply {
        ChunkReply {
            errors,
            ..ChunkReply::default()
        }
    }

    /// 收下一块（已经核对过形状）。给出 finish 时这次调用结束：正常结束是 `Ok`，`error` 与 `aborted` 换成错误，走既有的失败路径。
    pub(crate) fn push(
        &mut self,
        reply: &mut Reply,
        chunk: &Value,
    ) -> Option<Result<(), LlmError>> {
        let index = chunk["index"].as_u64().unwrap_or_default() as usize;
        let text = || chunk["text"].as_str().unwrap_or_default().to_owned();
        match chunk["type"].as_str()? {
            "block-start" => reply.apply(StreamEvent::BlockStart {
                index,
                kind: block_kind(chunk["blockType"].as_str().unwrap_or_default()),
            }),
            "text-delta" if !self.closed.contains(&index) => {
                reply.apply(StreamEvent::TextDelta {
                    index,
                    text: text(),
                });
            }
            "reasoning-delta" if !self.closed.contains(&index) => {
                reply.apply(StreamEvent::ReasoningDelta {
                    index,
                    text: text(),
                });
            }
            "tool-call-delta" if !self.closed.contains(&index) => {
                reply.apply(StreamEvent::BlockStart {
                    index,
                    kind: BlockKind::ToolCall,
                });
                let call = self.calls.entry(index).or_default();
                call.0 = chunk["id"].as_str().unwrap_or_default().to_owned();
                if let Some(name) = chunk["name"].as_str().filter(|name| !name.is_empty()) {
                    name.clone_into(&mut call.1);
                }
                call.2
                    .push_str(chunk["argumentsDelta"].as_str().unwrap_or_default());
            }
            "block-end" if self.closed.insert(index) => self.close(reply, index, &chunk["block"]),
            "usage" => reply.apply(StreamEvent::Usage(usage(&chunk["usage"]))),
            "finish" => return Some(self.finish(reply, chunk)),
            _ => {}
        }
        None
    }

    fn close(&mut self, reply: &mut Reply, index: usize, block: &Value) {
        let text = || block["text"].as_str().unwrap_or_default().to_owned();
        let field = |key: &str| block[key].as_str().unwrap_or_default().to_owned();
        match block["type"].as_str() {
            Some("tool-call") => {
                self.calls.remove(&index);
                reply.apply(StreamEvent::ToolCall {
                    index,
                    id: field("id"),
                    name: field("name"),
                    arguments: field("arguments"),
                    signature: None,
                });
            }
            kind => {
                reply.apply(StreamEvent::BlockStart {
                    index,
                    kind: block_kind(kind.unwrap_or_default()),
                });
                reply.apply(StreamEvent::BlockEnd {
                    index,
                    text: Some(text()),
                    signature: None,
                });
            }
        }
    }

    fn finish(&mut self, reply: &mut Reply, chunk: &Value) -> Result<(), LlmError> {
        for (index, (id, name, arguments)) in std::mem::take(&mut self.calls) {
            let id = if id.is_empty() {
                format!("call-{index}")
            } else {
                id
            };
            reply.apply(StreamEvent::ToolCall {
                index,
                id,
                name,
                arguments,
                signature: None,
            });
        }
        let reason = &chunk["reason"];
        let finish = match reason["kind"].as_str() {
            Some("stop") => FinishReason::Stop,
            Some("tool-calls") => FinishReason::ToolCalls,
            Some("max-tokens") => FinishReason::MaxTokens,
            _ => return Err(self.failure(&reason["failure"])),
        };
        reply.apply(StreamEvent::Finish(finish));
        reply.carry_replay(chunk.get("replayState").cloned());
        Ok(())
    }

    /// 失败的事实：协议层给的错误透传时用原样的错误，否则按错误码（[`LlmError::from_failure`]）。
    fn failure(&self, failure: &Value) -> LlmError {
        let code = failure["code"].as_str().unwrap_or_default();
        let message = failure["message"].as_str().unwrap_or_default();
        if let Some(original) = self.errors.lock().unwrap().take()
            && original.code_str() == code
            && original.message == message
        {
            return original;
        }
        LlmError {
            retry_after_ms: failure["providerRetryAfterMs"]
                .as_f64()
                .filter(|after| after.is_finite() && *after > 0.0)
                .map(|after| after.ceil() as u64),
            ..LlmError::from_failure(
                code,
                message,
                failure["status"].as_u64().map(|status| status as u16),
                failure["offloadImages"]
                    .as_u64()
                    .map(|count| count as usize),
            )
        }
    }
}

fn block_kind(kind: &str) -> BlockKind {
    match kind {
        "reasoning" => BlockKind::Reasoning,
        "tool-call" => BlockKind::ToolCall,
        _ => BlockKind::Text,
    }
}

/// 会话写法里的用量（同 0.12 的 mapUsage）；总数没给时按各项加起来。
fn usage(value: &Value) -> Usage {
    let count = |key: &str| value[key].as_u64().unwrap_or_default();
    let (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) = (
        count("inputTokens"),
        count("outputTokens"),
        count("cacheReadTokens"),
        count("cacheWriteTokens"),
    );
    Usage {
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens: value["totalTokens"]
            .as_u64()
            .unwrap_or(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn fed(chunks: &[Value]) -> (Reply, Option<Result<(), LlmError>>) {
        let mut reply = Reply::default();
        let mut assembling = ChunkReply::default();
        let mut end = None;
        for chunk in chunks {
            if let Some(outcome) = assembling.push(&mut reply, chunk) {
                end = Some(outcome);
            }
        }
        (reply, end)
    }

    #[test]
    fn first_close_wins_and_later_deltas_do_not_count() {
        let (reply, end) = fed(&[
            json!({ "type": "block-start", "index": 0, "blockType": "text" }),
            json!({ "type": "text-delta", "index": 0, "text": "ab" }),
            json!({ "type": "block-end", "index": 0, "block": { "type": "text", "text": "abc" } }),
            json!({ "type": "text-delta", "index": 0, "text": "late" }),
            json!({ "type": "block-end", "index": 0, "block": { "type": "text", "text": "again" } }),
            json!({ "type": "finish", "reason": { "kind": "stop" } }),
        ]);
        assert!(matches!(end, Some(Ok(()))));
        assert_eq!(reply.content(), [json!({ "type": "text", "text": "abc" })]);
    }

    #[test]
    fn tool_calls_assemble_from_deltas_when_they_never_end() {
        let (reply, _) = fed(&[
            json!({ "type": "tool-call-delta", "index": 2, "id": "c1", "name": "bash", "argumentsDelta": "{\"a\"" }),
            json!({ "type": "tool-call-delta", "index": 2, "id": "c1", "argumentsDelta": ":1}" }),
            json!({ "type": "finish", "reason": { "kind": "tool-calls" } }),
        ]);
        assert_eq!(
            reply.content(),
            [json!({ "type": "tool-call", "id": "c1", "name": "bash", "arguments": "{\"a\":1}" })]
        );
    }

    #[test]
    fn replay_entries_must_align_with_the_blocks() {
        let blocks = [
            json!({ "type": "block-end", "index": 0, "block": { "type": "text", "text": "a" } }),
            json!({ "type": "block-end", "index": 1, "block": { "type": "tool-call", "id": "c", "name": "n", "arguments": "{}" } }),
        ];
        let finish = |kind: &str, replay: Value| {
            let mut chunks = blocks.to_vec();
            chunks.push(
                json!({ "type": "finish", "reason": { "kind": kind }, "replayState": replay }),
            );
            fed(&chunks).0.logged_replay_state("api", "p", "m")
        };
        let whole = json!({ "response": { "id": 1 }, "blocks": [{ "a": 1 }, { "b": 2 }] });
        assert_eq!(finish("stop", whole.clone()), Some(whole.clone()));
        // 截断时工具调用去掉，对应的一项随之去掉
        assert_eq!(
            finish("max-tokens", whole),
            Some(json!({ "response": { "id": 1 }, "blocks": [{ "a": 1 }] }))
        );
        // 块数对不上的整个不要；不带 blocks 的原样
        assert_eq!(
            finish("stop", json!({ "response": 1, "blocks": [{}] })),
            None
        );
        assert_eq!(
            finish("stop", json!({ "response": 1 })),
            Some(json!({ "response": 1 }))
        );
    }

    #[test]
    fn failures_keep_the_original_error_when_it_passed_through() {
        let slot = ErrorSlot::default();
        *slot.lock().unwrap() = Some(LlmError::unrecoverable(
            ftai_llm::ErrorCode::Timeout,
            "stream idle timeout",
        ));
        let mut reply = Reply::default();
        let passed = ChunkReply::new(slot).push(
            &mut reply,
            &json!({ "type": "finish", "reason": { "kind": "error", "failure": { "code": "TIMEOUT", "message": "stream idle timeout" } } }),
        );
        assert!(!passed.unwrap().unwrap_err().recoverable);
        // 插件自己给的按错误码：认识的换回分类，不认识的原样留着
        let own = |code: &str| {
            fed(&[json!({ "type": "finish", "reason": { "kind": "error", "failure": { "code": code, "message": "m" } } })])
                .1
                .unwrap()
                .unwrap_err()
        };
        assert_eq!(own("RATE_LIMIT").code, ftai_llm::ErrorCode::RateLimit);
        assert_eq!(own("MY_OWN").code_str(), "MY_OWN");
    }
}

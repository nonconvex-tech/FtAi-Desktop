//! Chat Completions 流式输出的解读：推理与正文分块、工具调用按 index 拼接、用量、结束原因与错误分类。

use std::convert::Infallible;

use ftai_llm::{
    BlockKind, ErrorCode, FinishReason, LlmError, StreamEvent, Usage, parse_completions,
    retry_delay_ms,
};
use futures::StreamExt;

/// 把一段 SSE 文本切成若干段喂给解析器（故意从行中间切开）。
async fn parse(sse: &str, piece: usize) -> Vec<Result<StreamEvent, LlmError>> {
    let pieces: Vec<Result<Vec<u8>, Infallible>> = sse
        .as_bytes()
        .chunks(piece)
        .map(|chunk| Ok(chunk.to_vec()))
        .collect();
    parse_completions(futures::stream::iter(pieces), "m")
        .collect()
        .await
}

const TOOL_TURN: &str = concat!(
    "data: {\"id\":\"r1\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"reasoning_content\":\"Let me \"}}]}\n\n",
    "data: {\"id\":\"r1\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"look.\"}}]}\n\n",
    "data: {\"id\":\"r1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Running it.\"}}]}\n\n",
    "data: {\"id\":\"r1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"comm\"}}]}}]}\n\n",
    "data: {\"id\":\"r1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"and\\\":\\\"ls\\\"}\"}}]}}]}\n\n",
    "data: {\"id\":\"r1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
    "data: {\"id\":\"r1\",\"choices\":[],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":30,\"prompt_tokens_details\":{\"cached_tokens\":100}}}\n\n",
    "data: [DONE]\n\n",
);

#[tokio::test]
async fn tool_call_turn_is_decoded_in_order() {
    for piece in [1, 7, 4096] {
        let events: Vec<StreamEvent> = parse(TOOL_TURN, piece)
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
                StreamEvent::BlockStart {
                    index: 1,
                    kind: BlockKind::Text
                },
                StreamEvent::TextDelta {
                    index: 1,
                    text: "Running it.".into()
                },
                StreamEvent::BlockStart {
                    index: 2,
                    kind: BlockKind::ToolCall
                },
                // 增量带着此刻已知的 id 与名字
                StreamEvent::ToolCallDelta {
                    index: 2,
                    id: "call_1".into(),
                    name: "bash".into(),
                    arguments_delta: "{\"comm".into()
                },
                StreamEvent::ToolCallDelta {
                    index: 2,
                    id: "call_1".into(),
                    name: "bash".into(),
                    arguments_delta: "and\":\"ls\"}".into()
                },
                // 推理的签名是它所在的字段名
                StreamEvent::BlockEnd {
                    index: 0,
                    text: None,
                    signature: Some("reasoning_content".into())
                },
                StreamEvent::ToolCall {
                    index: 2,
                    id: "call_1".into(),
                    name: "bash".into(),
                    arguments: "{\"command\":\"ls\"}".into(),
                    signature: None,
                },
                StreamEvent::ResponseId("r1".into()),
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

#[tokio::test(start_paused = true)]
async fn stream_times_out_after_ten_idle_minutes_not_ten_minutes_total() {
    use std::time::Duration;
    use tokio::time::advance;

    let (tx, bytes) = futures::channel::mpsc::unbounded::<Result<&str, Infallible>>();
    let mut events = parse_completions(bytes, "m").boxed();
    let mut next = events.next();
    assert!(futures::poll!(&mut next).is_pending());

    // 旧的五分钟上限已过，SSE 心跳即使没有生成正文，也会重置空闲计时。
    advance(Duration::from_secs(599)).await;
    assert!(futures::poll!(&mut next).is_pending());
    tx.unbounded_send(Ok(": keep-alive\n\n")).unwrap();
    assert!(futures::poll!(&mut next).is_pending());
    advance(Duration::from_secs(599)).await;
    assert!(futures::poll!(&mut next).is_pending());
    advance(Duration::from_secs(1)).await;
    assert!(matches!(
        futures::poll!(&mut next),
        std::task::Poll::Ready(Some(Err(error))) if error.code == ErrorCode::Timeout
    ));
    assert!(events.next().await.is_none());
}

#[tokio::test]
async fn stream_without_finish_reason_is_transport_error() {
    let events = parse(
        "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n",
        64,
    )
    .await;
    let error = events.last().unwrap().as_ref().unwrap_err();
    assert_eq!(error.code, ErrorCode::Transport);
    assert!(error.code.retryable());
}

#[tokio::test]
async fn stop_without_content_is_empty_response() {
    let events = parse(
        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n",
        64,
    )
    .await;
    assert_eq!(
        events.last().unwrap().as_ref().unwrap_err().code,
        ErrorCode::EmptyResponse
    );
}

#[tokio::test]
async fn reasoning_only_stop_is_empty_response_but_max_tokens_is_preserved() {
    let stop_events = parse(
        concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"thinking...\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n",
        ),
        64,
    )
    .await;
    assert_eq!(
        stop_events.last().unwrap().as_ref().unwrap_err().code,
        ErrorCode::EmptyResponse
    );

    let whitespace_events = parse(
        concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"  \\n  \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n",
        ),
        64,
    )
    .await;
    assert_eq!(
        whitespace_events.last().unwrap().as_ref().unwrap_err().code,
        ErrorCode::EmptyResponse
    );

    // 思考耗尽输出上限时保留 MaxTokens，不误判为空回复
    let length_events = parse(
        concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"thinking...\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
            "data: [DONE]\n",
        ),
        64,
    )
    .await;
    assert_eq!(
        length_events.last().unwrap().as_ref().unwrap(),
        &StreamEvent::Finish(FinishReason::MaxTokens)
    );
}

#[tokio::test]
async fn error_chunk_is_classified() {
    let events = parse(
        "data: {\"error\":{\"code\":429,\"message\":\"Too Many Requests\"}}\n\n",
        64,
    )
    .await;
    assert_eq!(
        events.last().unwrap().as_ref().unwrap_err().code,
        ErrorCode::RateLimit
    );
}

#[test]
fn retry_backoff_doubles_up_to_ten_seconds() {
    let middle = |retry| retry_delay_ms(retry, 0.5);
    assert_eq!(middle(1), 500.0);
    assert_eq!(middle(2), 1000.0);
    assert_eq!(middle(5), 8000.0);
    assert_eq!(middle(9), 10_000.0);
    assert_eq!(retry_delay_ms(1, 0.0), 450.0);
    // 浮动之后再封顶（同 0.12 的 `llm-retry`）
    assert!((retry_delay_ms(5, 0.99) - 8784.0).abs() < 1e-6);
    assert_eq!(retry_delay_ms(6, 0.99), 10_000.0);
}

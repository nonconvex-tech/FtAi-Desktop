//! Responses 协议的停止词：请求体没有这个字段，宿主在流里截断（产品约束）。正文的增量按最长停止词留一段尾巴，确认没有跨块的
//! 匹配才放出去；匹配到时放出之前的部分、结束这一块，给出 `Finish(Stop)` 并结束流，流被丢掉即断开上游。上游已经生成到断开为止，
//! 省不了 token，这一次没有用量。

use std::collections::{HashMap, HashSet, VecDeque};

use futures::{Stream, StreamExt, stream};

use crate::error::LlmError;
use crate::stream::{BlockKind, FinishReason, StreamEvent};

/// `stops` 为空时原样；否则逐条经 [`Filter`]。
pub(crate) fn truncated<S>(
    events: S,
    stops: &[String],
) -> impl Stream<Item = Result<StreamEvent, LlmError>> + Send + use<S>
where
    S: Stream<Item = Result<StreamEvent, LlmError>> + Send + 'static,
{
    let stops: Vec<String> = stops
        .iter()
        .filter(|stop| !stop.is_empty())
        .cloned()
        .collect();
    if stops.is_empty() {
        return events.left_stream();
    }
    let filter = Filter::new(stops);
    stream::unfold(
        (events.boxed(), filter, VecDeque::new()),
        |(mut events, mut filter, mut pending)| async move {
            loop {
                if let Some(event) = pending.pop_front() {
                    return Some((event, (events, filter, pending)));
                }
                if filter.done {
                    return None;
                }
                match events.next().await? {
                    Ok(event) => pending.extend(filter.apply(event).into_iter().map(Ok)),
                    Err(error) => {
                        // 流里的失败：还没放出去的尾巴先放出去，再是失败
                        pending.extend(filter.flush().into_iter().map(Ok));
                        pending.push_back(Err(error));
                        filter.done = true;
                    }
                }
            }
        },
    )
    .right_stream()
}

#[derive(Default)]
struct Text {
    /// 已经放出去的。
    emitted: String,
    /// 还留着的尾巴。
    held: String,
}

struct Filter {
    stops: Vec<String>,
    /// 留多长的尾巴（字节）：最长的停止词减一。
    keep: usize,
    /// 正文块，按块序号。
    texts: HashMap<usize, Text>,
    /// 推理与工具调用的块：不截。
    others: HashSet<usize>,
    done: bool,
}

impl Filter {
    fn new(stops: Vec<String>) -> Filter {
        let keep = stops.iter().map(String::len).max().unwrap_or(1) - 1;
        Filter {
            stops,
            keep,
            texts: HashMap::new(),
            others: HashSet::new(),
            done: false,
        }
    }

    /// 最早的一处停止词。
    fn find(&self, text: &str) -> Option<usize> {
        self.stops.iter().filter_map(|stop| text.find(stop)).min()
    }

    fn apply(&mut self, event: StreamEvent) -> Vec<StreamEvent> {
        match event {
            StreamEvent::BlockStart { index, kind } => {
                if kind != BlockKind::Text {
                    self.others.insert(index);
                }
                vec![event]
            }
            StreamEvent::TextDelta { index, text } => self.delta(index, text),
            StreamEvent::BlockEnd {
                index,
                text,
                signature,
            } if !self.others.contains(&index) => self.end(index, text, signature),
            // 结束之前把所有尾巴放出去
            StreamEvent::Finish(_) => {
                let mut out = self.flush();
                out.push(event);
                out
            }
            other => vec![other],
        }
    }

    fn delta(&mut self, index: usize, text: String) -> Vec<StreamEvent> {
        let state = self.texts.entry(index).or_default();
        state.held.push_str(&text);
        let held = std::mem::take(&mut state.held);
        let emitted = state.emitted.clone();
        if let Some(at) = self.find(&held) {
            return self.cut(index, &emitted, emitted.clone() + &held[..at]);
        }
        // 留下可能是停止词开头的尾巴，切在字符边界上
        let mut cut = held.len().saturating_sub(self.keep);
        while !held.is_char_boundary(cut) {
            cut -= 1;
        }
        let state = self.texts.get_mut(&index).expect("inserted above");
        state.held = held[cut..].to_owned();
        if cut == 0 {
            return Vec::new();
        }
        state.emitted.push_str(&held[..cut]);
        vec![StreamEvent::TextDelta {
            index,
            text: held[..cut].to_owned(),
        }]
    }

    /// 一块的定稿：服务端给的全文里也可能有停止词。同一块可能给出多次，后到的覆盖先到的。
    fn end(
        &mut self,
        index: usize,
        text: Option<String>,
        signature: Option<String>,
    ) -> Vec<StreamEvent> {
        let state = self.texts.entry(index).or_default();
        let held = std::mem::take(&mut state.held);
        let emitted = state.emitted.clone();
        let whole = text.clone().unwrap_or_else(|| emitted.clone() + &held);
        if let Some(at) = self.find(&whole) {
            return self.cut(index, &emitted, whole[..at].to_owned());
        }
        self.texts.get_mut(&index).expect("inserted above").emitted = whole;
        let mut out = Vec::new();
        if !held.is_empty() {
            out.push(StreamEvent::TextDelta { index, text: held });
        }
        out.push(StreamEvent::BlockEnd {
            index,
            text,
            signature,
        });
        out
    }

    /// 碰到停止词：放出还没放出去的部分，结束这一块与这次回复。`full` 是这一块到停止词为止的全文。
    fn cut(&mut self, index: usize, emitted: &str, full: String) -> Vec<StreamEvent> {
        let mut out = Vec::new();
        let rest = full.strip_prefix(emitted).unwrap_or_default();
        if !rest.is_empty() {
            out.push(StreamEvent::TextDelta {
                index,
                text: rest.to_owned(),
            });
        }
        out.push(StreamEvent::BlockEnd {
            index,
            text: Some(full),
            signature: None,
        });
        out.push(StreamEvent::Finish(FinishReason::Stop));
        self.done = true;
        out
    }

    /// 放出全部尾巴。
    fn flush(&mut self) -> Vec<StreamEvent> {
        let mut indexes: Vec<usize> = self.texts.keys().copied().collect();
        indexes.sort_unstable();
        indexes
            .into_iter()
            .filter_map(|index| {
                let state = self.texts.remove(&index)?;
                (!state.held.is_empty()).then_some(StreamEvent::TextDelta {
                    index,
                    text: state.held,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delta(text: &str) -> StreamEvent {
        StreamEvent::TextDelta {
            index: 0,
            text: text.to_owned(),
        }
    }

    async fn run(stops: &[&str], events: Vec<StreamEvent>) -> (Vec<StreamEvent>, usize) {
        let stops: Vec<String> = stops.iter().map(|stop| (*stop).to_owned()).collect();
        let consumed = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counting = consumed.clone();
        let upstream = stream::iter(events).map(move |event| {
            counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok::<_, LlmError>(event)
        });
        let out: Vec<StreamEvent> = truncated(upstream, &stops)
            .map(|event| event.unwrap())
            .collect()
            .await;
        (out, consumed.load(std::sync::atomic::Ordering::SeqCst))
    }

    fn text_of(events: &[StreamEvent]) -> String {
        events
            .iter()
            .filter_map(|event| match event {
                StreamEvent::TextDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn stops_across_deltas_and_ends_the_upstream() {
        let (out, consumed) = run(
            &["END"],
            vec![
                delta("hello E"),
                delta("ND world"),
                delta("never read"),
                StreamEvent::Finish(FinishReason::ToolCalls),
            ],
        )
        .await;
        assert_eq!(text_of(&out), "hello ");
        // 只读到碰到停止词的那一条，后面的不再读
        assert_eq!(consumed, 2);
        assert_eq!(
            out[out.len() - 2..],
            [
                StreamEvent::BlockEnd {
                    index: 0,
                    text: Some("hello ".into()),
                    signature: None,
                },
                StreamEvent::Finish(FinishReason::Stop),
            ]
        );
    }

    #[tokio::test]
    async fn the_earliest_stop_wins_and_multibyte_text_stays_whole() {
        let (out, _) = run(&["停止了", "止"], vec![delta("你好，停"), delta("止了吧")]).await;
        assert_eq!(text_of(&out), "你好，");
    }

    #[tokio::test]
    async fn text_without_a_stop_comes_through_unchanged() {
        let (out, consumed) = run(
            &["END"],
            vec![
                delta("hello EN"),
                delta(" world"),
                StreamEvent::BlockEnd {
                    index: 0,
                    text: Some("hello EN world".into()),
                    signature: Some("sig".into()),
                },
                StreamEvent::Finish(FinishReason::Stop),
            ],
        )
        .await;
        assert_eq!(consumed, 4);
        assert_eq!(text_of(&out), "hello EN world");
        assert!(out.contains(&StreamEvent::BlockEnd {
            index: 0,
            text: Some("hello EN world".into()),
            signature: Some("sig".into()),
        }));
    }

    #[tokio::test]
    async fn reasoning_is_not_cut() {
        let (out, _) = run(
            &["END"],
            vec![
                StreamEvent::BlockStart {
                    index: 0,
                    kind: BlockKind::Reasoning,
                },
                StreamEvent::ReasoningDelta {
                    index: 0,
                    text: "END of thought".into(),
                },
                StreamEvent::BlockEnd {
                    index: 0,
                    text: Some("END of thought".into()),
                    signature: None,
                },
                delta("visible"),
                StreamEvent::Finish(FinishReason::Stop),
            ],
        )
        .await;
        assert_eq!(text_of(&out), "visible");
        assert_eq!(out.last(), Some(&StreamEvent::Finish(FinishReason::Stop)));
        assert!(out.contains(&StreamEvent::BlockEnd {
            index: 0,
            text: Some("END of thought".into()),
            signature: None,
        }));
    }

    #[tokio::test]
    async fn the_final_text_is_checked_too() {
        let (out, _) = run(
            &["END"],
            vec![
                StreamEvent::BlockEnd {
                    index: 0,
                    text: Some("abc END def".into()),
                    signature: None,
                },
                StreamEvent::Finish(FinishReason::Stop),
            ],
        )
        .await;
        assert_eq!(
            out,
            [
                delta("abc "),
                StreamEvent::BlockEnd {
                    index: 0,
                    text: Some("abc ".into()),
                    signature: None,
                },
                StreamEvent::Finish(FinishReason::Stop),
            ]
        );
    }
}

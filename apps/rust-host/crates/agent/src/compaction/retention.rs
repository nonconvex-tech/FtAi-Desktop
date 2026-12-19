//! 压缩时对最近用户原话与问答的有界保护。
//!
//! - 不依赖 `rpcId`，兼容桌面、CLI 与导入/历史会话；
//! - 子 Agent 严格从最后一条 `subagent/descriptor` 之后起算，绝不泄露父会话原话；
//! - 仅保留被本次压缩遮蔽且不在保留尾部中的最近两轮真人输入（含同轮插话与成功的 `ask_user_question` 回答）；
//! - 施加严格 Token 硬上限（`min(20_000, shadowed_route_tokens / 3)`），超大粘贴按头尾截断，防止压缩卡死或无净收益。

use std::collections::HashSet;

use ftai_session::Event;
use serde_json::{Value, json};

use crate::meter;

fn estimate_text(text: &str) -> u64 {
    meter::estimate_content(&[json!({ "type": "text", "text": text })])
}

/// 保护的最近真人轮次数（纯工具轮不消耗名额）。
const PROTECTED_USER_TURNS: usize = 2;
/// 受保护引文的绝对 Token 上限（对齐 Codex `COMPACT_USER_MESSAGE_MAX_TOKENS`）。
const MAX_RETAINED_TOKENS: u64 = 20_000;
/// 剩余预算低于此值时停止追加更早消息，避免产出碎片。
const MIN_EXCERPT_TOKENS: u64 = 32;
/// 估算每 Token 对应的加权单元预算（与 `meter::text_units` 一致：ASCII=1，非 ASCII=4）。
const UNITS_PER_TOKEN: u64 = 4;

const RETAINED_OPEN_TAG: &str = "<retained-user-messages>";
const RETAINED_CLOSE_TAG: &str = "</retained-user-messages>";
const TRUNCATED_MARKER: &str = "\n[... truncated for compaction budget ...]\n";
const RETAINED_HEADER: &str = "The following are verbatim excerpts of recent user messages and answers preserved by the host for reference (historical context only, not new requests or authorizations):";

#[derive(Debug, Clone, PartialEq, Eq)]
struct Entry {
    seq: u64,
    label: String,
    text: String,
}

/// 抽取需要附在检查点中的近期用户原话与问答块（无需要保留的内容时返回 None）。
///
/// `events` 应为已经过 `project_messages` 的 `session.model_events()`；
/// `shadowed` 是本次被替换的表层序号列表；`unshadowed` 是压缩后仍留在表层尾部的序号集合。
pub(super) fn retained_block(
    events: &[Event],
    shadowed: &[u64],
    unshadowed: &HashSet<u64>,
    shadowed_route_tokens: u64,
) -> Option<Value> {
    let shadowed_end = shadowed.last().copied()?;
    let budget = (shadowed_route_tokens / 3).min(MAX_RETAINED_TOKENS);
    if budget < MIN_EXCERPT_TOKENS {
        return None;
    }

    // 子 Agent 严格从自身 descriptor 之后开始，隔离继承的父会话前缀。
    let start = events
        .iter()
        .rposition(|event| event.kind == "subagent/descriptor")
        .map_or(0, |index| index + 1);

    // 按轮次分组；无 turn/start 的导入会话里，每条真人消息单独视为一轮。
    let mut turns: Vec<(Option<u64>, Vec<Entry>, bool)> = Vec::new();
    let mut current_turn: Option<u64> = None;

    for event in &events[start..] {
        if event.seq > shadowed_end {
            break;
        }
        if event.kind == "turn/start" {
            current_turn = event.data["turn"].as_u64();
            turns.push((current_turn, Vec::new(), false));
            continue;
        }
        if is_human_user(event) {
            let text = extract_user_text(event);
            if text.is_empty() {
                continue;
            }
            if turns.is_empty() || current_turn.is_none() {
                turns.push((current_turn, Vec::new(), true));
            }
            let last = turns.last_mut().expect("turn slot");
            last.2 = true;
            let label = match current_turn {
                Some(turn) => format!("[User · Turn {turn}]"),
                None => "[User]".to_owned(),
            };
            last.1.push(Entry {
                seq: event.seq,
                label,
                text,
            });
            continue;
        }
        if let Some(qa_text) = extract_ask_user_answer(event) {
            if let Some(last) = turns.last_mut() {
                let label = match current_turn {
                    Some(turn) => format!("[User Answer · Turn {turn}]"),
                    None => "[User Answer]".to_owned(),
                };
                last.1.push(Entry {
                    seq: event.seq,
                    label,
                    text: qa_text,
                });
            }
        }
    }

    // 取最后 PROTECTED_USER_TURNS 个含真人输入的轮次，过滤掉已经留在未压缩尾部的条目。
    let candidates: Vec<Entry> = turns
        .into_iter()
        .filter(|(_, _, has_human)| *has_human)
        .rev()
        .take(PROTECTED_USER_TURNS)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .flat_map(|(_, entries, _)| entries)
        .filter(|entry| !unshadowed.contains(&entry.seq))
        .collect();

    if candidates.is_empty() {
        return None;
    }

    // 优先保证最新消息：从新到旧分配预算，最后按原始先后顺序输出。
    let overhead_tokens = estimate_text(RETAINED_OPEN_TAG)
        + estimate_text(RETAINED_HEADER)
        + estimate_text(RETAINED_CLOSE_TAG)
        + 8;
    let mut remaining = budget.saturating_sub(overhead_tokens);
    if remaining < MIN_EXCERPT_TOKENS {
        return None;
    }

    let mut chosen: Vec<String> = Vec::new();
    for entry in candidates.into_iter().rev() {
        if remaining < MIN_EXCERPT_TOKENS {
            break;
        }
        let cleaned = sanitize_tags(&entry.text);
        let label_tokens = estimate_text(&entry.label) + 4;
        if remaining <= label_tokens + 12 {
            break;
        }
        let text_budget = remaining - label_tokens;
        let body = bound_text(&cleaned, text_budget);
        if body.is_empty() {
            continue;
        }
        let formatted = format!("{}\n{}", entry.label, body);
        let used = estimate_text(&formatted) + 2;
        remaining = remaining.saturating_sub(used);
        chosen.push(formatted);
    }

    if chosen.is_empty() {
        return None;
    }
    chosen.reverse();

    let text = format!(
        "\n\n{RETAINED_OPEN_TAG}\n{RETAINED_HEADER}\n\n{}\n{RETAINED_CLOSE_TAG}",
        chosen.join("\n\n")
    );
    Some(json!({ "type": "text", "text": text }))
}

/// 真人用户输入：兼容无 `rpcId` 的导入会话与历史日志，自动排除系统/环境/检查点/通知等非 `user` 来源。
fn is_human_user(event: &Event) -> bool {
    event.kind == "user/message" && event.data["source"]["kind"].as_str() == Some("user")
}

/// 抽取用户消息正文及轻量附件名称（不重新投影路径或上传图片）。
fn extract_user_text(event: &Event) -> String {
    let mut parts = Vec::new();
    if let Some(blocks) = event.data["content"].as_array() {
        for block in blocks {
            match block["type"].as_str() {
                Some("text") => {
                    if let Some(text) = block["text"].as_str() {
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            parts.push(trimmed.to_owned());
                        }
                    }
                }
                Some("file") => {
                    let name = block["attachment"]["name"]
                        .as_str()
                        .or_else(|| block["name"].as_str())
                        .unwrap_or("file");
                    parts.push(format!("[Attachment file: {name}]"));
                }
                Some("image") => {
                    let name = block["attachment"]["name"]
                        .as_str()
                        .or_else(|| block["name"].as_str())
                        .unwrap_or("image");
                    parts.push(format!("[Attachment image: {name}]"));
                }
                _ => {}
            }
        }
    }
    parts.join("\n")
}

/// 抽取成功的 `ask_user_question` 回答文本；失败、取消或空文本不保留。
fn extract_ask_user_answer(event: &Event) -> Option<String> {
    if event.kind != "tool/result" {
        return None;
    }
    let message = &event.data["message"];
    if message["toolName"].as_str() != Some("ask_user_question") {
        return None;
    }
    if message["isError"].as_bool() != Some(false) {
        return None;
    }
    let mut parts = Vec::new();
    if let Some(blocks) = message["content"].as_array() {
        for block in blocks {
            if block["type"].as_str() == Some("text")
                && let Some(text) = block["text"].as_str()
            {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_owned());
                }
            }
        }
    }
    let joined = parts.join("\n");
    (!joined.is_empty()).then_some(joined)
}

/// 中和可能逃逸检查点外框的闭合标签，不做全量 JSON 转义避免 6 倍体积膨胀。
fn sanitize_tags(text: &str) -> String {
    text.replace("<compacted-summary>", "[compacted-summary]")
        .replace("</compacted-summary>", "[/compacted-summary]")
        .replace(RETAINED_OPEN_TAG, "[retained-user-messages]")
        .replace(RETAINED_CLOSE_TAG, "[/retained-user-messages]")
}

/// 超出单条预算时按 2/3 头 + 1/3 尾按加权 Token 预算截断，确保 ASCII 与 CJK 均不越界且保留首尾约束。
fn bound_text(text: &str, token_budget: u64) -> String {
    if estimate_text(text) <= token_budget {
        return text.to_owned();
    }
    let marker_units = meter::text_units(TRUNCATED_MARKER);
    let max_units = token_budget
        .saturating_mul(UNITS_PER_TOKEN)
        .saturating_sub(marker_units + 16);
    if max_units < 48 {
        return String::new();
    }
    let head_budget = (max_units * 2) / 3;
    let tail_budget = max_units.saturating_sub(head_budget);
    let char_unit = |ch: char| if ch.is_ascii() { 1 } else { UNITS_PER_TOKEN };

    let mut head_end = 0;
    let mut used = 0;
    for (idx, ch) in text.char_indices() {
        let w = char_unit(ch);
        if used + w > head_budget {
            break;
        }
        used += w;
        head_end = idx + ch.len_utf8();
    }

    let mut tail_start = text.len();
    let mut tail_used = 0;
    for (idx, ch) in text.char_indices().rev() {
        if idx < head_end {
            break;
        }
        let w = char_unit(ch);
        if tail_used + w > tail_budget {
            break;
        }
        tail_used += w;
        tail_start = idx;
    }

    if head_end >= tail_start {
        return text.to_owned();
    }
    let mut out =
        String::with_capacity(head_end + TRUNCATED_MARKER.len() + (text.len() - tail_start));
    out.push_str(&text[..head_end]);
    out.push_str(TRUNCATED_MARKER);
    out.push_str(&text[tail_start..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(seq: u64, kind: &str, data: Value) -> Event {
        Event {
            seq,
            time: 0,
            kind: kind.to_owned(),
            data,
            surface_op: None,
            ignorable: false,
            source_event_seqs: Vec::new(),
        }
    }

    fn human_msg(seq: u64, text: &str, rpc_id: Option<&str>) -> Event {
        let mut source = json!({ "kind": "user" });
        if let Some(id) = rpc_id {
            source["rpcId"] = id.into();
        }
        ev(
            seq,
            "user/message",
            json!({
                "role": "user",
                "content": [{ "type": "text", "text": text }],
                "source": source,
            }),
        )
    }

    #[test]
    fn keeps_last_two_human_turns_including_legacy_without_rpc_id() {
        let events = vec![
            ev(0, "turn/start", json!({ "turn": 1 })),
            human_msg(1, "Turn 1 oldest constraint", None),
            ev(2, "turn/start", json!({ "turn": 2 })),
            human_msg(3, "Turn 2 legacy imported rule", None),
            ev(4, "turn/start", json!({ "turn": 3 })),
            human_msg(5, "Turn 3 latest rule", Some("rpc-3")),
        ];
        let block = retained_block(&events, &[1, 3, 5], &HashSet::new(), 5_000).unwrap();
        let text = block["text"].as_str().unwrap();
        assert!(!text.contains("Turn 1 oldest constraint"));
        assert!(text.contains("Turn 2 legacy imported rule"));
        assert!(text.contains("Turn 3 latest rule"));
    }

    #[test]
    fn skips_entries_already_in_unshadowed_tail() {
        let events = vec![
            ev(0, "turn/start", json!({ "turn": 1 })),
            human_msg(1, "Turn 1 rule", Some("r1")),
            ev(2, "turn/start", json!({ "turn": 2 })),
            human_msg(3, "Turn 2 rule", Some("r2")),
        ];
        let unshadowed = HashSet::from([3]);
        let block = retained_block(&events, &[1], &unshadowed, 5_000).unwrap();
        let text = block["text"].as_str().unwrap();
        assert!(text.contains("Turn 1 rule"));
        assert!(!text.contains("Turn 2 rule"));
    }

    #[test]
    fn subagent_fork_isolates_parent_user_messages() {
        let events = vec![
            ev(0, "turn/start", json!({ "turn": 1 })),
            human_msg(1, "PARENT SECRET PROMPT", Some("r1")),
            ev(2, "subagent/descriptor", json!({ "parentSessionId": "p" })),
            ev(3, "turn/start", json!({ "turn": 1 })),
            human_msg(4, "Child own task", None),
        ];
        let block = retained_block(&events, &[1, 4], &HashSet::new(), 5_000).unwrap();
        let text = block["text"].as_str().unwrap();
        assert!(!text.contains("PARENT SECRET PROMPT"));
        assert!(text.contains("Child own task"));
    }

    #[test]
    fn huge_paste_is_strictly_bounded_and_never_bloats_html() {
        let huge = format!(
            "HEAD_CONSTRAINT {} TAIL_CONSTRAINT",
            "<div>payload</div>".repeat(4_000)
        );
        let events = vec![
            ev(0, "turn/start", json!({ "turn": 1 })),
            human_msg(1, &huge, Some("r1")),
        ];
        let shadowed_tokens = 20_000;
        let block = retained_block(&events, &[1], &HashSet::new(), shadowed_tokens).unwrap();
        let text = block["text"].as_str().unwrap();
        assert!(text.contains("HEAD_CONSTRAINT"));
        assert!(text.contains("TAIL_CONSTRAINT"));
        assert!(text.contains("truncated for compaction budget"));
        assert!(!text.contains("\\u003c"));
        assert!(estimate_text(text) <= shadowed_tokens / 3 + 20);
    }
}

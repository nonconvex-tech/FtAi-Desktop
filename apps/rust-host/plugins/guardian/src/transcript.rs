//! 把会话历史整理成送审的对话记录（照 0.12 的 transcript.ts）。条目划分、可信来源与裁剪预算沿用旧版 Guardian：只有用户
//! 消息、项目指令（AGENTS.md）和用户对提问工具的回答能证明授权；助手消息、工具调用与输出只作为不可信的上下文。

use std::collections::HashMap;

use serde_json::Value;

use crate::redaction::redact_text;

/// 用户回答会以这个工具的结果出现在历史里（tool-ask-user）。
const ASK_USER_TOOL: &str = "ask_user_question";

const MAX_MESSAGE_TRANSCRIPT_TOKENS: usize = 10_000;
const MAX_TOOL_TRANSCRIPT_TOKENS: usize = 10_000;
const MAX_MESSAGE_ENTRY_TOKENS: usize = 2_000;
const MAX_TOOL_ENTRY_TOKENS: usize = 1_000;
const RECENT_ENTRY_LIMIT: usize = 40;
const BYTES_PER_TOKEN: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptEntry {
    /// 渲染时的角色标签，如 `user`、`tool bash call`。
    pub role: String,
    /// 可作为授权证据。
    pub trusted: bool,
    /// 工具调用或工具输出，单独计预算，避免挤掉人的对话。
    pub tool: bool,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedTranscript {
    pub lines: Vec<String>,
    /// 有条目因预算被略去时的提示。
    pub omission_note: Option<&'static str>,
}

fn blocks(message: &Value) -> impl Iterator<Item = &Value> {
    message["content"].as_array().into_iter().flatten()
}

fn text_of(message: &Value) -> String {
    blocks(message)
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

/// 从模型可见的会话历史（会话格式 v4 的消息，按时间顺序）提取送审条目，文本已脱敏。注入的上下文消息（来源不是用户、也
/// 不是项目指令的 user 消息）和 system / developer 消息不进入记录。
pub fn collect_entries(messages: &[Value]) -> Vec<TranscriptEntry> {
    let mut entries = Vec::new();
    let mut tool_names: HashMap<String, String> = HashMap::new();
    let mut push = |role: String, text: String, trusted: bool, tool: bool| {
        if !text.trim().is_empty() {
            entries.push(TranscriptEntry {
                role,
                trusted,
                tool,
                text: redact_text(&text),
            });
        }
    };
    for message in messages {
        match message["role"].as_str() {
            Some("user") => match message["source"]["kind"].as_str() {
                Some("user") => push("user".into(), text_of(message), true, false),
                Some("agent-instructions") => {
                    push("project instructions".into(), text_of(message), true, false)
                }
                _ => {}
            },
            Some("assistant") => {
                push("assistant".into(), text_of(message), false, false);
                for block in blocks(message).filter(|block| block["type"] == "tool-call") {
                    let id = block["id"].as_str().unwrap_or_default();
                    let name = block["name"].as_str().unwrap_or_default();
                    tool_names.insert(id.to_owned(), name.to_owned());
                    let arguments = block["arguments"].as_str().unwrap_or_default();
                    push(
                        format!("tool {name} call"),
                        arguments.to_owned(),
                        false,
                        true,
                    );
                }
            }
            Some("tool") => {
                let id = message["toolCallId"].as_str().unwrap_or_default();
                let name = tool_names.get(id).map_or("unknown", String::as_str);
                if name == ASK_USER_TOOL {
                    push(
                        format!("user answer to {ASK_USER_TOOL}"),
                        text_of(message),
                        true,
                        false,
                    );
                } else {
                    push(format!("tool {name} result"), text_of(message), false, true);
                }
            }
            _ => {}
        }
    }
    entries
}

/// 粗略估算 token 数，与旧版一致按 4 字节一个 token。
pub fn approx_tokens(text: &str) -> usize {
    text.len().div_ceil(BYTES_PER_TOKEN)
}

/// 按 UTF-8 字节数从头或从尾截取，不切断字符。
fn slice_by_bytes(text: &str, max_bytes: usize, from_end: bool) -> &str {
    let mut bytes = 0;
    if from_end {
        let start = text
            .char_indices()
            .rev()
            .take_while(|(_, c)| {
                bytes += c.len_utf8();
                bytes <= max_bytes
            })
            .last()
            .map_or(text.len(), |(index, _)| index);
        &text[start..]
    } else {
        let end = text
            .char_indices()
            .take_while(|(_, c)| {
                bytes += c.len_utf8();
                bytes <= max_bytes
            })
            .last()
            .map_or(0, |(index, c)| index + c.len_utf8());
        &text[..end]
    }
}

/// 超出上限的文本保留首尾、中间换成省略标记，审查模型能看到命令开头与输出结尾。未超限时原样返回。
pub fn truncate_middle(text: &str, token_cap: usize) -> String {
    let max_bytes = token_cap * BYTES_PER_TOKEN;
    let bytes = text.len();
    if bytes <= max_bytes {
        return text.to_owned();
    }
    let marker = format!(
        "<truncated omitted_approx_tokens=\"{}\" />",
        (bytes - max_bytes).div_ceil(BYTES_PER_TOKEN)
    );
    let Some(budget) = max_bytes
        .checked_sub(marker.len())
        .filter(|budget| *budget > 0)
    else {
        return marker;
    };
    format!(
        "{}{marker}{}",
        slice_by_bytes(text, budget / 2, false),
        slice_by_bytes(text, budget.div_ceil(2), true)
    )
}

/// 渲染时已选入的条目与两份预算的用量。
struct Budget {
    included: Vec<bool>,
    message_tokens: usize,
    tool_tokens: usize,
}

impl Budget {
    fn include(&mut self, entries: &[TranscriptEntry], index: usize, tokens: usize) {
        self.included[index] = true;
        if entries[index].tool {
            self.tool_tokens += tokens;
        } else {
            self.message_tokens += tokens;
        }
    }

    fn fits_messages(&self, tokens: usize) -> bool {
        self.message_tokens + tokens <= MAX_MESSAGE_TRANSCRIPT_TOKENS
    }
}

/// 按预算挑选并渲染条目，选择规则简单可预测：
/// - 每条先按自身上限截断；人的对话与工具证据各有一份总预算；
/// - 可信条目优先：先保首条与末条，再从新到旧补入其余可信条目；
/// - 然后从新到旧补入最近的不可信条目，最多 40 条、不超预算。
pub fn render_entries(entries: &[TranscriptEntry], empty_placeholder: &str) -> RenderedTranscript {
    if entries.is_empty() {
        return RenderedTranscript {
            lines: vec![empty_placeholder.to_owned()],
            omission_note: None,
        };
    }
    let rendered: Vec<(String, usize)> = entries
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            let cap = if entry.tool {
                MAX_TOOL_ENTRY_TOKENS
            } else {
                MAX_MESSAGE_ENTRY_TOKENS
            };
            let line = format!(
                "[{}] {}: {}",
                index + 1,
                entry.role,
                truncate_middle(&entry.text, cap)
            );
            let tokens = approx_tokens(&line);
            (line, tokens)
        })
        .collect();
    let mut budget = Budget {
        included: vec![false; entries.len()],
        message_tokens: 0,
        tool_tokens: 0,
    };
    let tokens = |index: usize| rendered[index].1;

    let trusted: Vec<usize> = (0..entries.len())
        .filter(|&index| entries[index].trusted)
        .collect();
    if let Some(&first) = trusted.first() {
        budget.include(entries, first, tokens(first));
    }
    if let Some(&last) = trusted.last()
        && !budget.included[last]
        && budget.fits_messages(tokens(last))
    {
        budget.include(entries, last, tokens(last));
    }
    for &index in trusted.iter().rev() {
        if !budget.included[index] && budget.fits_messages(tokens(index)) {
            budget.include(entries, index, tokens(index));
        }
    }

    let mut recent = 0;
    for index in (0..entries.len()).rev() {
        if recent >= RECENT_ENTRY_LIMIT {
            break;
        }
        let entry = &entries[index];
        if entry.trusted {
            continue;
        }
        let fits = if entry.tool {
            budget.tool_tokens + tokens(index) <= MAX_TOOL_TRANSCRIPT_TOKENS
        } else {
            budget.fits_messages(tokens(index))
        };
        if !fits {
            continue;
        }
        budget.include(entries, index, tokens(index));
        recent += 1;
    }

    let lines: Vec<String> = rendered
        .into_iter()
        .zip(&budget.included)
        .filter(|(_, included)| **included)
        .map(|((line, _), _)| line)
        .collect();
    let omission_note =
        (lines.len() != entries.len()).then_some("Some conversation entries were omitted.");
    RenderedTranscript {
        lines,
        omission_note,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 用例移植自 0.12 的 guardian.test.ts

    #[test]
    fn labels_entries_and_trusts_only_user_content() {
        let messages = [
            json!({ "role": "user", "source": { "kind": "agent-instructions" }, "content": [{ "type": "text", "text": "Project rules" }] }),
            json!({ "role": "user", "source": { "kind": "session-context" }, "content": [{ "type": "text", "text": "injected context" }] }),
            json!({ "role": "user", "source": { "kind": "user" }, "content": [{ "type": "text", "text": "Fetch example.com" }] }),
            json!({ "role": "assistant", "source": { "kind": "model" }, "content": [{ "type": "text", "text": "Sure." }, { "type": "tool-call", "id": "c1", "name": "bash", "arguments": "{\"command\":\"curl example.com\"}" }] }),
            json!({ "role": "tool", "source": { "kind": "tool" }, "toolCallId": "c1", "content": [{ "type": "text", "text": "Could not resolve host" }] }),
            json!({ "role": "assistant", "source": { "kind": "model" }, "content": [{ "type": "tool-call", "id": "c2", "name": "ask_user_question", "arguments": "{}" }] }),
            json!({ "role": "tool", "source": { "kind": "tool" }, "toolCallId": "c2", "content": [{ "type": "text", "text": "Yes, go ahead" }] }),
        ];
        let entries: Vec<(String, bool)> = collect_entries(&messages)
            .into_iter()
            .map(|entry| (entry.role, entry.trusted))
            .collect();
        let expected = [
            ("project instructions", true),
            ("user", true),
            ("assistant", false),
            ("tool bash call", false),
            ("tool bash result", false),
            ("tool ask_user_question call", false),
            ("user answer to ask_user_question", true),
        ]
        .map(|(role, trusted)| (role.to_owned(), trusted));
        assert_eq!(entries, expected);
    }

    #[test]
    fn keeps_first_and_last_trusted_and_recent_context_within_budget() {
        let filler = |index: usize| TranscriptEntry {
            role: "assistant".into(),
            trusted: false,
            tool: false,
            text: format!("{index} {}", "x".repeat(1_600)),
        };
        let user = |text: &str| TranscriptEntry {
            role: "user".into(),
            trusted: true,
            tool: false,
            text: text.into(),
        };
        let mut entries = vec![user("first request")];
        entries.extend((0..30).map(filler));
        entries.push(user("latest request"));
        let rendered = render_entries(&entries, "<empty>");
        assert_eq!(rendered.lines[0], "[1] user: first request");
        assert_eq!(rendered.lines.last().unwrap(), "[32] user: latest request");
        assert!(
            !rendered
                .lines
                .contains(&format!("[2] assistant: 0 {}", "x".repeat(1_600)))
        );
        assert_eq!(
            rendered.omission_note,
            Some("Some conversation entries were omitted.")
        );
    }

    #[test]
    fn truncates_the_middle() {
        let text = format!("{}{}", "a".repeat(100), "b".repeat(100));
        let truncated = truncate_middle(&text, 25);
        assert!(truncated.starts_with('a') && truncated.ends_with('b'));
        assert!(truncated.contains("<truncated omitted_approx_tokens=\"25\" />"));
        // 不切断多字节字符
        let wide = "中".repeat(100);
        let truncated = truncate_middle(&wide, 20);
        assert!(truncated.starts_with('中') && truncated.ends_with('中'));
    }
}

//! 从会话事件里取出要进索引的消息。口径与界面显示的对话一致（界面的 services/rust/chat-history.ts）：用户亲自发出的消息
//! （来源是 `user`）与助手的正文；思考、工具调用与结果，以及宿主注入给模型的消息（运行环境、压缩、Goal、Skill、子 agent 回报、
//! Orchestrator 交接等）都不收。

use ftai_session::{Event, format::line_kind};
use serde::{Deserialize, Deserializer};

use super::text::truncate;

/// 一条消息进索引的正文上限：异常巨大的消息（整份日志粘进来）不拖慢事务，也不撑大磁盘。
const MAX_TEXT_BYTES: usize = 32 * 1024;

/// 随正文一起发给模型的引用与行评论（界面的 lib/chat-turn-text.ts）：序列化成 JSON 的单独文本块，`type` 总在首位。
/// 它们在界面上是引用卡片，不是正文。
const SUPPLEMENTAL_TYPES: [&str; 4] = [
    "user_quoted_references",
    "user_reference_comments",
    "user_review_comments",
    "user_review_comment_context",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Role {
    User,
    Assistant,
}

/// 要进索引的一条消息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Message {
    pub seq: u64,
    pub time: u64,
    pub role: Role,
    pub text: String,
}

#[derive(Deserialize)]
struct Block {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    attachment: Option<Attachment>,
}

#[derive(Deserialize)]
struct Attachment {
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct Source {
    kind: String,
}

#[derive(Deserialize)]
struct UserData {
    content: Vec<Block>,
    source: Source,
}

/// 只取正文：流式记录、用量等字段反序列化时直接跳过，不建对象。
#[derive(Deserialize)]
struct AssistantData {
    message: AssistantContent,
}

#[derive(Deserialize)]
struct AssistantContent {
    content: Vec<Block>,
}

#[derive(Deserialize)]
struct Line<T> {
    time: u64,
    data: T,
}

fn supplemental(text: &str) -> bool {
    text.strip_prefix(r#"{"type":""#).is_some_and(|rest| {
        SUPPLEMENTAL_TYPES.iter().any(|kind| {
            rest.strip_prefix(kind)
                .is_some_and(|rest| rest.starts_with('"'))
        })
    })
}

/// 一条消息的几段正文各占一行，否则相邻两段的字词会粘在一起；空的不算。
fn joined(texts: impl Iterator<Item = String>) -> String {
    texts
        .filter(|text| !text.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn bounded(mut text: String) -> Option<String> {
    truncate(&mut text, MAX_TEXT_BYTES);
    (!text.trim().is_empty()).then_some(text)
}

impl UserData {
    /// 正文，以及附件的文件名各一行。
    fn text(self) -> Option<String> {
        if self.source.kind != "user" {
            return None;
        }
        let mut texts = Vec::new();
        let mut names = String::new();
        for block in self.content {
            if block.kind == "text" {
                texts.extend(block.text.filter(|text| !supplemental(text)));
            } else if let Some(name) = block.attachment.and_then(|attachment| attachment.name) {
                names.push('\n');
                names.push_str(&name);
            }
        }
        let mut body = joined(texts.into_iter());
        // 只截正文：很长的消息也能按附件名找到
        truncate(&mut body, MAX_TEXT_BYTES.saturating_sub(names.len()));
        bounded(body + &names)
    }
}

impl AssistantData {
    fn text(self) -> Option<String> {
        let blocks = self.message.content.into_iter();
        bounded(joined(
            blocks
                .filter(|block| block.kind == "text")
                .filter_map(|block| block.text),
        ))
    }
}

/// 形状不认识的事件当没有正文，不影响其余的。
fn user_text<'de, D: Deserializer<'de>>(data: D) -> Option<String> {
    UserData::deserialize(data).ok()?.text()
}

fn assistant_text<'de, D: Deserializer<'de>>(data: D) -> Option<String> {
    AssistantData::deserialize(data).ok()?.text()
}

/// 本进程刚记下的事件里的消息。
pub(super) fn message_of(event: &Event) -> Option<Message> {
    let (role, text) = match event.kind.as_str() {
        "user/message" => (Role::User, user_text(&event.data)?),
        "assistant/message" => (Role::Assistant, assistant_text(&event.data)?),
        _ => return None,
    };
    Some(Message {
        seq: event.seq,
        time: event.time,
        role,
        text,
    })
}

/// 日志里一行的消息：先看行首的类型，不要的行不解析。
pub(super) fn message_in_line(seq: u64, line: &str) -> Option<Message> {
    let (role, time, text) = match line_kind(line) {
        Some("user/message") => {
            let row: Line<UserData> = serde_json::from_str(line).ok()?;
            (Role::User, row.time, row.data.text()?)
        }
        Some("assistant/message") => {
            let row: Line<AssistantData> = serde_json::from_str(line).ok()?;
            (Role::Assistant, row.time, row.data.text()?)
        }
        Some(_) => return None,
        None => return message_of(&Event::from_line(line).ok()?),
    };
    Some(Message {
        seq,
        time,
        role,
        text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// 两条路径（内存里的事件、日志里的一行）给出同样的结果。
    fn extracted(kind: &str, data: Value) -> Option<(Role, String)> {
        let mut event = Event::new(kind, data);
        event.seq = 7;
        event.time = 100;
        let message = message_of(&event);
        assert_eq!(message, message_in_line(7, &event.to_line()));
        message.map(|message| (message.role, message.text))
    }

    fn user(source: Value, content: Value) -> Option<(Role, String)> {
        extracted(
            "user/message",
            json!({ "role": "user", "content": content, "source": source }),
        )
    }

    #[test]
    fn only_messages_the_user_sent_are_kept() {
        let content = json!([{ "type": "text", "text": "看看茅台" }]);
        assert_eq!(
            user(json!({ "kind": "user", "rpcId": "r" }), content.clone()),
            Some((Role::User, "看看茅台".into()))
        );
        for kind in [
            "runtime-context",
            "compaction",
            "goal",
            "skill-invocation",
            "agent-message",
            "subagent-settled",
            "orchestrator",
            "schedule",
        ] {
            assert_eq!(
                user(json!({ "kind": kind }), content.clone()),
                None,
                "{kind}"
            );
        }
    }

    #[test]
    fn attachment_names_are_kept_and_quoted_payloads_are_not() {
        let quoted = json!({ "type": "user_quoted_references", "references": ["被引用的话"] });
        // 键的顺序按界面写出的（type 在首位）
        let quoted = format!(
            r#"{{"type":"user_quoted_references","references":{}}}"#,
            quoted["references"]
        );
        let content = json!([
            { "type": "text", "text": "看这份" },
            { "type": "text", "text": quoted },
            { "type": "file", "attachment": { "attachmentId": "a", "name": "三季报.pdf", "bytes": 1 } },
            { "type": "image", "attachment": { "attachmentId": "b", "bytes": 1 } },
        ]);
        assert_eq!(
            user(json!({ "kind": "user" }), content),
            Some((Role::User, "看这份\n三季报.pdf".into()))
        );
        // 用户自己写的 JSON 是正文
        let own = r#"{"type":"object"}"#;
        assert_eq!(
            user(
                json!({ "kind": "user" }),
                json!([{ "type": "text", "text": own }])
            ),
            Some((Role::User, own.into()))
        );
    }

    #[test]
    fn separate_text_blocks_stay_on_separate_lines() {
        let content = json!([
            { "type": "text", "text": "deep" },
            { "type": "text", "text": "" },
            { "type": "text", "text": "\n" },
            { "type": "text", "text": "seek" },
        ]);
        assert_eq!(
            user(json!({ "kind": "user" }), content.clone()),
            Some((Role::User, "deep\nseek".into()))
        );
        assert_eq!(
            extracted(
                "assistant/message",
                json!({ "message": { "content": content } })
            ),
            Some((Role::Assistant, "deep\nseek".into()))
        );
    }

    #[test]
    fn assistant_messages_keep_text_without_reasoning_or_tool_calls() {
        let data = json!({
            "turn": 1, "step": 1,
            "message": { "role": "assistant", "content": [
                { "type": "reasoning", "text": "先想想" },
                { "type": "text", "text": "营收" },
                { "type": "tool-call", "id": "c", "name": "read", "arguments": "{}" },
                { "type": "text", "text": "增长" },
            ] },
            "stream": [{ "type": "chunk" }],
        });
        assert_eq!(
            extracted("assistant/message", data),
            Some((Role::Assistant, "营收\n增长".into()))
        );
        let silent = json!({ "message": { "content": [{ "type": "reasoning", "text": "想" }] } });
        assert_eq!(extracted("assistant/message", silent), None);
        assert_eq!(
            extracted(
                "tool/result",
                json!({ "message": { "content": [{ "type": "text", "text": "x" }] } })
            ),
            None
        );
        assert_eq!(
            extracted("assistant/message", json!({ "message": "?" })),
            None
        );
    }

    #[test]
    fn oversized_messages_are_cut() {
        let content = json!([
            { "type": "text", "text": "长".repeat(MAX_TEXT_BYTES) },
            { "type": "file", "attachment": { "name": "a.txt" } },
        ]);
        let (_, text) = user(json!({ "kind": "user" }), content).unwrap();
        assert!(text.len() <= MAX_TEXT_BYTES && text.ends_with("\na.txt"));
    }
}

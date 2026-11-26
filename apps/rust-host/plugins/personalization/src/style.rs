//! 回复风格段：按设置拼出系统提示词里的一段，全部为默认时为空串（不出现这一段）。
//!
//! 只写模型能照做的写法要求；不碰回复语言（由宿主固定的回复语言规则决定）、准确性与安全规则。只管给用户看的消息，
//! 不管模型写进文件、代码与提交信息里的内容：表情符号、标题等不该因为偏好出现在那些地方。

use crate::settings::{BaseStyle, Personalization, TraitLevel};

const HEADER: &str = "## Response style\n\nThe user set these preferences for how you write messages to them. Follow them unless the user asks for something else in the conversation. They apply to your messages only, not to files, code, or commit messages you write, and they never override accuracy, safety, or the reply language rules.";

fn base_style(style: BaseStyle) -> Option<&'static str> {
    match style {
        BaseStyle::Default => None,
        BaseStyle::Professional => {
            Some("Use a polished, professional tone: precise wording, no slang or jokes.")
        }
        BaseStyle::Friendly => {
            Some("Use a friendly, conversational tone, like a helpful colleague.")
        }
        BaseStyle::Candid => Some(
            "Be candid: give your honest assessment plainly, including disagreement and risks, without hedging.",
        ),
        BaseStyle::Efficient => {
            Some("Be efficient: lead with the answer, keep replies short, and skip pleasantries.")
        }
    }
}

/// 一项特征在「更多」「更少」时的写法；「默认」不写。
fn level(level: TraitLevel, more: &'static str, less: &'static str) -> Option<&'static str> {
    match level {
        TraitLevel::Default => None,
        TraitLevel::More => Some(more),
        TraitLevel::Less => Some(less),
    }
}

pub fn render(settings: &Personalization) -> String {
    let lines: Vec<&str> = [
        base_style(settings.base_style),
        level(
            settings.warmth,
            "Be warm and caring; acknowledge how the user feels when it matters.",
            "Keep a neutral, matter-of-fact tone; skip expressions of empathy and encouragement.",
        ),
        level(
            settings.enthusiasm,
            "Show energy and enthusiasm when the content allows it.",
            "Keep a calm, even tone; avoid exclamation marks and excited phrasing.",
        ),
        level(
            settings.headers_and_lists,
            "Structure longer replies with Markdown headings and bulleted or numbered lists.",
            "Write in plain paragraphs; use Markdown headings or lists only when the user asks for them.",
        ),
        level(
            settings.emoji,
            "Use emoji in your replies where they fit, for example to mark key points or set a friendly tone.",
            "Do not use emoji.",
        ),
    ]
    .into_iter()
    .flatten()
    .collect();
    if lines.is_empty() {
        return String::new();
    }
    let items: Vec<String> = lines.iter().map(|line| format!("- {line}")).collect();
    format!("{HEADER}\n\n{}", items.join("\n"))
}

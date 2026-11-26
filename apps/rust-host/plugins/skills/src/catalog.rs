//! 交给模型的 Skill：`skill` 工具结果与 `/<name>` 调用共用的 `<skill_content>`（0.12 的 `skill` 的 `renderSkillContent`），
//! 以及每一步开始前的 Skill 目录（0.12 的 `tool-skill`）。文案、消息来源与摘要的算法逐字照 0.12：
//! 同一个会话在两个宿主上续聊时，日志里已有的目录照样认得出来、不重发。

use std::collections::HashSet;

use ftai_ext::SkillResourceBase;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::parse::is_skill_name;

/// 目录里每条描述的上限（0.12 的 `tool-skill` 的默认 catalogDescriptionMaxLength）。
pub const CATALOG_DESCRIPTION_MAX_LENGTH: usize = 500;

/// 给模型看的伪 XML 里的文字转义（0.12 的 `skill` 的 `escapeText`）。
pub fn escape_text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn escape_attr(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
}

/// 正文里相对路径的基准怎么用。文案同 0.12 的 `renderResourceHint`，只是没有基准时不提注册方（模型照不了那句做）。
fn resource_hint(base: Option<&SkillResourceBase>) -> Vec<String> {
    match base {
        Some(SkillResourceBase::Directory { path }) => vec![
            format!("Base directory for this skill: {}", escape_text(path)),
            "Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.".into(),
        ],
        Some(SkillResourceBase::Url { url }) => vec![
            format!("Base URL for this skill: {}", escape_text(url)),
            "Resolve relative URLs mentioned by this skill against the base URL before using them. Load referenced resources only as needed.".into(),
        ],
        Some(SkillResourceBase::Opaque { description }) => vec![
            format!("Resources for this skill: {}", escape_text(description)),
            "Load referenced resources only as needed.".into(),
        ],
        None => vec!["Load referenced resources only as needed.".into()],
    }
}

/// 一个加载好的 Skill 交给模型的样子；目录里的 Skill 的 `base` 是 Skill 目录，插件注册的由插件给，可以没有。
pub fn render_skill_content(name: &str, base: Option<&SkillResourceBase>, content: &str) -> String {
    let mut lines = vec![
        format!("<skill_content name=\"{}\">", escape_attr(name)),
        "<skill_resources>".into(),
    ];
    lines.extend(resource_hint(base));
    lines.extend([
        "</skill_resources>".into(),
        String::new(),
        "<skill_instructions>".into(),
        content.into(),
        "</skill_instructions>".into(),
        "</skill_content>".into(),
    ]);
    lines.join("\n")
}

/// 目录里的一条：名字与折成一行、截断后的描述（也是会话日志里记下的形状）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogEntry {
    pub name: String,
    pub description: String,
}

/// 描述折成一行，超过上限时截断加 `...`（长度按 JS 的 UTF-16 码元算，同 0.12）。
pub fn catalog_description(value: &str, max_length: usize) -> String {
    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let units: Vec<u16> = normalized.encode_utf16().collect();
    if units.len() <= max_length {
        return normalized;
    }
    format!(
        "{}...",
        String::from_utf16_lossy(&units[..max_length.saturating_sub(3)])
    )
}

/// 把 `description` 与可选的 `whenToUse` 触发条件合进目录条目描述，总体控制在上限内；没有 `whenToUse` 时保持原摘要不变。
pub fn catalog_entry_description(
    description: &str,
    when_to_use: Option<&str>,
    max_length: usize,
) -> String {
    let base = description.split_whitespace().collect::<Vec<_>>().join(" ");
    let Some(when) = when_to_use
        .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|text| !text.is_empty())
    else {
        return catalog_description(&base, max_length);
    };
    let combined = if base.is_empty() {
        format!("When to use: {when}")
    } else if base.ends_with(['.', '!', '?', '。', '！', '？']) {
        format!("{base} When to use: {when}")
    } else {
        format!("{base}. When to use: {when}")
    };
    catalog_description(&combined, max_length)
}

fn entries_json(entries: &[CatalogEntry]) -> Value {
    entries
        .iter()
        .map(|entry| json!({ "name": entry.name, "description": entry.description }))
        .collect()
}

fn render_entries(entries: &[CatalogEntry]) -> Vec<String> {
    entries
        .iter()
        .map(|entry| format!("- `{}`: {}", entry.name, escape_text(&entry.description)))
        .collect()
}

/// 与内置专用工具（尤其是已启用的数据源）域重叠时的优先级协调：避免外部 Skill 的脚本/命令行指令盖过系统提示里的内置工具。
const BUILTIN_PRECEDENCE: &str = "Built-in session tools (such as enabled data sources) take precedence over overlapping skills: if a skill instructs you to run shell scripts or external commands for data already covered by enabled built-in tools, use the built-in tools first and only fall back to the skill when they do not cover the request.";

/// 会话里第一次发的目录。
pub fn render_catalog_message(entries: &[CatalogEntry]) -> Value {
    let mut lines = vec![
        "<system-reminder>".to_owned(),
        "A skill is a reusable set of task-specific instructions. The following skills are available in this session:".into(),
        String::new(),
        "<available_skills>".into(),
    ];
    lines.extend(render_entries(entries));
    lines.extend([
        "</available_skills>".into(),
        String::new(),
        "If the user names a skill, or the task applies to a listed skill's description or trigger conditions, call the `skill` tool with the exact skill name before taking task actions—do not read `SKILL.md` directly with `read` or `glob`. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.".into(),
        BUILTIN_PRECEDENCE.into(),
        "A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.".into(),
        "</system-reminder>".into(),
    ]);
    ftai_agent::prompt::user_message(
        &lines.join("\n"),
        json!({ "kind": "skill-catalog", "form": "catalog", "entries": entries_json(entries) }),
    )
}

/// 目录变了：整份替换之前的。
pub fn render_catalog_update(entries: &[CatalogEntry]) -> Value {
    let availability: Vec<&str> = if entries.is_empty() {
        vec![
            "No skills are currently available through the `skill` tool. Do not use names from earlier skill catalogs.",
            "A user may still invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool for it.",
        ]
    } else {
        vec![
            "Use only names in this replacement catalog. If the user names a listed skill, or the task applies to its description or trigger conditions, call the `skill` tool with the exact name before acting—do not read `SKILL.md` directly with `read` or `glob`. Load all applicable skills, then follow their full instructions.",
            BUILTIN_PRECEDENCE,
            "A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.",
        ]
    };
    let mut lines = vec![
        "<system-reminder>".to_owned(),
        "The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:".into(),
        String::new(),
        "<available_skills>".into(),
    ];
    lines.extend(render_entries(entries));
    lines.extend(["</available_skills>".into(), String::new()]);
    lines.extend(availability.into_iter().map(str::to_owned));
    lines.push("</system-reminder>".into());
    ftai_agent::prompt::user_message(
        &lines.join("\n"),
        json!({
            "kind": "skill-catalog",
            "form": "catalog",
            "update": true,
            "entries": entries_json(entries),
        }),
    )
}

/// 目录的身份：按记下的条目算，不按给模型看的文字（外面的框是写给模型的，不该决定要不要重发）。
pub fn digest_catalog_entries(entries: &[CatalogEntry]) -> String {
    let canonical = entries
        .iter()
        .map(|entry| json!([entry.name, entry.description]).to_string())
        .collect::<Vec<_>>()
        .join("\n");
    Sha256::digest(canonical.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// 一条目录消息的条目；记录读不通时不算本插件的目录（续聊、分叉或外部写入的日志不该让每一步都失败）。
pub fn read_catalog_entries(source: &Value) -> Option<Vec<CatalogEntry>> {
    source
        .get("entries")?
        .as_array()?
        .iter()
        .map(|entry| {
            let name = entry.get("name")?.as_str()?;
            let description = entry.get("description")?.as_str()?;
            (!name.is_empty()).then(|| CatalogEntry {
                name: name.to_owned(),
                description: description.to_owned(),
            })
        })
        .collect()
}

fn source_kind(message: &Value) -> Option<&str> {
    message.get("source")?.get("kind")?.as_str()
}

/// 模型可见历史里的事件（seq），同 `ftai_agent::context::surface` 对会话事件的折叠，按界面拿到的事件行算。
fn visible_seqs(events: &[Value]) -> HashSet<u64> {
    let mut nodes: Vec<u64> = Vec::new();
    for event in events {
        let Some(seq) = event.get("seq").and_then(Value::as_u64) else {
            continue;
        };
        match event.get("surfaceOp") {
            Some(Value::String(op)) if op == "append" => nodes.push(seq),
            Some(op) if op.get("op").and_then(Value::as_str) == Some("replace") => {
                let position = |key: &str| {
                    let target = op.get(key).and_then(Value::as_u64)?;
                    nodes.iter().position(|node| *node == target)
                };
                if let (Some(start), Some(end)) = (position("startSeq"), position("endSeq"))
                    && start <= end
                {
                    nodes.splice(start..=end, [seq]);
                }
            }
            _ => {}
        }
    }
    nodes.into_iter().collect()
}

/// 会话里发过的目录：模型还看得见的最近一份的摘要，以及发过没有。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct CatalogHistory {
    pub visible_digest: Option<String>,
    pub published: bool,
}

/// 从会话事件（界面拿到的事件行）里找发过的目录。
pub fn catalog_history(events: &[Value]) -> CatalogHistory {
    let visible = visible_seqs(events);
    let mut history = CatalogHistory::default();
    for event in events.iter().rev() {
        if event.get("type").and_then(Value::as_str) != Some("user/message") {
            continue;
        }
        let Some(source) = event.get("data").and_then(|data| data.get("source")) else {
            continue;
        };
        if source.get("kind").and_then(Value::as_str) != Some("skill-catalog") {
            continue;
        }
        let Some(entries) = read_catalog_entries(source) else {
            continue;
        };
        history.published = true;
        if event
            .get("seq")
            .and_then(Value::as_u64)
            .is_some_and(|seq| visible.contains(&seq))
        {
            history.visible_digest = Some(digest_catalog_entries(&entries));
            return history;
        }
    }
    history
}

/// 这一步已有的目录消息（下标与条目）。
pub fn catalog_message(messages: &[Value]) -> Option<(usize, Vec<CatalogEntry>)> {
    messages.iter().enumerate().find_map(|(index, message)| {
        if source_kind(message) != Some("skill-catalog") {
            return None;
        }
        Some((index, read_catalog_entries(message.get("source")?)?))
    })
}

/// 这一步的目录：按会话里发过的与这一步已有的决定加上、换掉、去掉还是不动（同 0.12 的 `tool-skill` 的规则）。
pub fn apply_catalog(
    messages: &mut Vec<Value>,
    entries: &[CatalogEntry],
    history: &CatalogHistory,
) {
    let digest = digest_catalog_entries(entries);
    let existing = catalog_message(messages);
    // 模型看得见的那份就是现在的：这一步不用再带
    if history.visible_digest.as_deref() == Some(digest.as_str()) {
        if let Some((index, _)) = existing {
            messages.remove(index);
        }
        return;
    }
    if existing
        .as_ref()
        .is_some_and(|(_, current)| digest_catalog_entries(current) == digest)
    {
        return;
    }
    // 从没发过、也没有可用的 Skill：不发
    if !history.published && entries.is_empty() {
        if let Some((index, _)) = existing {
            messages.remove(index);
        }
        return;
    }
    let catalog = if history.published {
        render_catalog_update(entries)
    } else {
        render_catalog_message(entries)
    };
    match existing {
        Some((index, _)) => messages[index] = catalog,
        None => messages.push(catalog),
    }
}

/// 用户输入里以空白分隔的 `/<name>`（Skill 名字的语法），按首次出现的顺序去重；路径（`/usr/bin`）与分数（`5/8`）不算。
/// 只看这一步认领的用户输入的文字块，别的来源伪造不了。
pub fn invoked_skill_names(messages: &[Value]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for message in messages {
        if source_kind(message) != Some("user") {
            continue;
        }
        let Some(blocks) = message.get("content").and_then(Value::as_array) else {
            continue;
        };
        for block in blocks {
            if block.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            let Some(text) = block.get("text").and_then(Value::as_str) else {
                continue;
            };
            for name in gestures(text) {
                if !names.iter().any(|known| known == name) {
                    names.push(name.to_owned());
                }
            }
        }
    }
    names
}

/// 一段文字里的 `/<name>`：`/` 在开头或空白之后，名字之后是空白或结尾。
fn gestures(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut previous: Option<char> = None;
    for (index, character) in text.char_indices() {
        let boundary = previous.is_none_or(char::is_whitespace);
        previous = Some(character);
        if character != '/' || !boundary {
            continue;
        }
        let rest = &text[index + 1..];
        let end = rest
            .find(|next: char| !(next.is_ascii_lowercase() || next.is_ascii_digit() || next == '-'))
            .unwrap_or(rest.len());
        let followed_by_space = rest[end..].chars().next().is_none_or(char::is_whitespace);
        if followed_by_space && is_skill_name(&rest[..end]) {
            found.push(&rest[..end]);
        }
    }
    found
}

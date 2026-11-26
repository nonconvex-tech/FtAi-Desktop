//! 消息里 @ 提到能力包（照 0.12 的 mention.ts）：界面的 @ 菜单插入 `[@<显示名>](plugin://<id>)`，宿主在这一轮里补一段说明，
//! 列出这个能力包生效的 Skill 与已连上的 MCP 服务器（翻译自旧版 `core/src/plugins/render.rs` 的
//! `render_explicit_plugin_instructions`；新版的 Skill 不加前缀，直接列出名字）。只认用户自己发的消息。

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

/// 提到能力包的链接；id 是 `<名字>@<命名空间>`。
static MENTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[@[^\]\n]*\]\(plugin://([A-Za-z0-9_-]+@[A-Za-z0-9_-]+)\)").expect("valid regex")
});

/// 这一步认领的用户消息里提到的能力包 id，按出现顺序去重。
pub fn mentioned_packs(messages: &[Value]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for message in messages {
        if message["source"]["kind"] != "user" {
            continue;
        }
        let blocks = message["content"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        for block in blocks {
            if block["type"] != "text" {
                continue;
            }
            let Some(text) = block["text"].as_str() else {
                continue;
            };
            for capture in MENTION.captures_iter(text) {
                let id = &capture[1];
                if !ids.iter().any(|known| known == id) {
                    ids.push(id.to_owned());
                }
            }
        }
    }
    ids
}

/// 给模型的说明（英文，同旧版）；什么都没有时为 None（同旧版不补）。
pub fn render_mention_hint(
    display_name: &str,
    skills: &[String],
    servers: &[String],
) -> Option<String> {
    if skills.is_empty() && servers.is_empty() {
        return None;
    }
    let quote = |names: &[String]| {
        names
            .iter()
            .map(|name| format!("`{name}`"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let mut lines = vec![format!("Capabilities from the `{display_name}` plugin:")];
    if !skills.is_empty() {
        lines.push(format!("- Skills from this plugin: {}.", quote(skills)));
    }
    if !servers.is_empty() {
        lines.push(format!(
            "- MCP servers from this plugin available in this session: {}.",
            quote(servers)
        ));
    }
    lines.push("Use these plugin-associated capabilities to help solve the task.".into());
    Some(lines.join("\n"))
}

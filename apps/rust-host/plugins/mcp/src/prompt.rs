//! MCP 服务器给模型的说明。服务器的工具一律按需加载（见 ftai_agent::deferred）：每个服务器是索引表里的一组，组的用途是
//! 服务器名与一句话介绍（[`tool_group`]），服务器的说明（不超过 [`MAX_INSTRUCTIONS_CHARS`]）在它有工具加载之后才接在
//! 索引表后面。没有给模型的工具、只有资源的服务器不进索引表，照旧在自己那一节给说明（[`server_section`]）。

use ftai_agent::registry::ToolGroup;

use crate::connection::ServerInfo;

/// 一句话介绍最多这么多个字符。
const MAX_SUMMARY_CHARS: usize = 200;
/// 写进系统提示词的服务器说明上限，防止把整段 32 KiB 说明塞进上下文。
const MAX_INSTRUCTIONS_CHARS: usize = 1_000;

/// 把服务器说明限制在 [`MAX_INSTRUCTIONS_CHARS`] 个字符以内，超出时在末尾标出原始长度。
fn bound_instructions(instructions: &str) -> String {
    let total = instructions.chars().count();
    if total <= MAX_INSTRUCTIONS_CHARS {
        return instructions.to_owned();
    }
    let marker = format!("\n… [truncated, {total} chars total]");
    let keep = MAX_INSTRUCTIONS_CHARS.saturating_sub(marker.chars().count());
    let prefix: String = instructions.chars().take(keep).collect();
    format!("{}{marker}", prefix.trim_end())
}

/// 服务器在索引表里的一组：用途是服务器名加一句话介绍，用法说明是标题加受限长度的说明原文（`instructions` 已去掉末尾空白）。
pub fn tool_group(server: &str, instructions: &str, info: Option<&ServerInfo>) -> ToolGroup {
    let summary = summary(instructions, info);
    ToolGroup {
        purpose: if summary.is_empty() {
            format!("MCP server `{server}`")
        } else {
            format!("MCP server `{server}`: {summary}")
        },
        instructions: if instructions.is_empty() {
            String::new()
        } else {
            format!(
                "### MCP server: {server}\n\n{}",
                bound_instructions(instructions)
            )
        },
    }
}

/// 一个服务器自己的一节：只有没给模型工具的服务器（只有资源）才有，给受限长度的说明；有工具的服务器的说明随工具加载出现
/// （见 [`tool_group`]）。`has_tools` 是它有没有注册给模型的工具。
pub fn server_section(server: &str, instructions: &str, has_tools: bool) -> String {
    if has_tools || instructions.is_empty() {
        return String::new();
    }
    format!(
        "### MCP server: {server}\n\n{}",
        bound_instructions(instructions)
    )
}

/// 一句话介绍：说明的第一句；没有说明时取服务器自报的 description，再没有取 title。超长时截断。
fn summary(instructions: &str, info: Option<&ServerInfo>) -> String {
    let source = [
        Some(instructions),
        info.and_then(|info| info.description.as_deref()),
        info.and_then(|info| info.title.as_deref()),
    ]
    .into_iter()
    .flatten()
    .map(first_sentence)
    .find(|sentence| !sentence.is_empty())
    .unwrap_or_default();
    if source.chars().count() <= MAX_SUMMARY_CHARS {
        return source.to_owned();
    }
    let mut cut: String = source.chars().take(MAX_SUMMARY_CHARS - 1).collect();
    cut.push('…');
    cut
}

/// 第一个非空行里的第一句：到中文的句号、叹号、问号为止，或到后面跟着空白（或行尾）的英文句号、叹号、问号为止。
fn first_sentence(text: &str) -> &str {
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    let mut chars = line.char_indices().peekable();
    while let Some((index, c)) = chars.next() {
        let end = index + c.len_utf8();
        let ends = match c {
            '。' | '！' | '？' => true,
            '.' | '!' | '?' => chars.peek().is_none_or(|(_, next)| next.is_whitespace()),
            _ => false,
        };
        if ends {
            return &line[..end];
        }
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_sentences_end_at_chinese_or_spaced_english_stops() {
        assert_eq!(
            first_sentence("\n FTShare 是只读的金融数据服务。调用时遵守 schema。"),
            "FTShare 是只读的金融数据服务。"
        );
        assert_eq!(
            first_sentence("Wraps the v1.2 API. Use it for backtests."),
            "Wraps the v1.2 API."
        );
        assert_eq!(
            first_sentence("No stop at all\nsecond line."),
            "No stop at all"
        );
    }
}

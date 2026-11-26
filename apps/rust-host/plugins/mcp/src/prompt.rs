//! MCP 服务器在系统提示词里的一节（docs/rust-host/tool-loading.md）。服务器的工具按服务器登记为可延迟（见
//! ftai_agent::deferred），太大的服务器被延迟：没加载时它那一节只给一句话介绍与全部工具名，有工具加载之后换成服务器的完整
//! 说明，工具名照列，索引在会话里不变。没被延迟的服务器与只有资源的服务器照旧给完整说明，与没有延迟加载时逐字相同。

use std::collections::HashSet;

use ftai_agent::registry::Assemble;

use crate::connection::ServerInfo;

/// 一句话介绍最多这么多个字符。
const MAX_SUMMARY_CHARS: usize = 200;
/// 写入系统提示词的服务器说明上限，防止未延迟或首次加载工具后把整段 32 KiB 说明塞进上下文。
const MAX_INSTRUCTIONS_CHARS: usize = 1_000;

/// 有服务器被延迟时排在各服务器那几节之前的说明；没有时为空，系统提示词与没有延迟加载时相同。
pub fn deferred_section(deferred: bool) -> String {
    if !deferred {
        return String::new();
    }
    // 明确提示等 tool_search 返回后再在下一步调用已加载工具，与内置 deferred.rs 对齐
    "## Deferred MCP tools\n\nSome MCP servers below list their tools by name only, on a \"Deferred tools:\" line. Load the ones you need with tool_search before calling them. Wait for tool_search to return before calling loaded tools in a later step. Once a server has a loaded tool, its instructions (up to 1,000 characters) replace its one-line summary.".to_owned()
}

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

/// 一个服务器的一节。`own` 是它注册给模型的工具名；`instructions` 是服务器的说明原文（已去掉末尾空白）。它的工具不在
/// 这一步的延迟工具里（没被延迟、被收起，或只有资源）时给受限长度的说明。
pub fn server_section(
    server: &str,
    instructions: &str,
    info: Option<&ServerInfo>,
    own: &HashSet<&str>,
    input: &Assemble<'_>,
) -> String {
    let heading = format!("### MCP server: {server}");
    let names: Vec<&str> = input
        .deferred
        .iter()
        .map(|tool| tool.schema.name.as_str())
        .filter(|name| own.contains(name))
        .collect();
    if names.is_empty() {
        return if instructions.is_empty() {
            String::new()
        } else {
            format!("{heading}\n\n{}", bound_instructions(instructions))
        };
    }
    let loaded = input
        .tools
        .iter()
        .any(|tool| own.contains(tool.schema.name.as_str()));
    let body = if loaded && !instructions.is_empty() {
        bound_instructions(instructions)
    } else {
        summary(instructions, info)
    };
    let tools = format!("Deferred tools: {}", names.join(", "));
    if body.is_empty() {
        format!("{heading}\n\n{tools}")
    } else {
        format!("{heading}\n\n{body}\n\n{tools}")
    }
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
    use std::path::Path;
    use std::sync::Arc;

    use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
    use ftai_ext::{ToolExecution, ToolSchema};
    use futures::future::BoxFuture;

    use super::*;

    struct Never;
    impl ToolExecutor for Never {
        fn execute(
            &self,
            _exec: ToolExecution,
            _cwd: std::path::PathBuf,
        ) -> BoxFuture<'static, ToolResult> {
            unreachable!()
        }
    }

    fn tool(name: &str) -> Tool {
        Tool {
            schema: ToolSchema {
                name: name.into(),
                description: String::new(),
                parameters: serde_json::json!({}),
            },
            executor: Arc::new(Never),
            needs_approval: false,
        }
    }

    fn section(
        instructions: &str,
        info: Option<&ServerInfo>,
        tools: &[Tool],
        deferred: &[Tool],
    ) -> String {
        let own: HashSet<&str> = ["mcp__fin__a", "mcp__fin__b"].into_iter().collect();
        server_section(
            "fin",
            instructions,
            info,
            &own,
            &Assemble {
                session_id: "s1",
                cwd: Path::new("/w"),
                events: &[],
                tools,
                deferred,
            },
        )
    }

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

    #[test]
    fn unloaded_servers_show_a_summary_and_names_then_full_instructions() {
        let deferred = [
            tool("mcp__fin__a"),
            tool("mcp__fin__b"),
            tool("mcp__other__c"),
        ];
        let instructions = "Finance data. Resolve a symbol first.";
        assert_eq!(
            section(instructions, None, &[tool("read")], &deferred),
            "### MCP server: fin\n\nFinance data.\n\nDeferred tools: mcp__fin__a, mcp__fin__b"
        );
        assert_eq!(
            section(
                instructions,
                None,
                &[tool("read"), tool("mcp__fin__b")],
                &deferred
            ),
            "### MCP server: fin\n\nFinance data. Resolve a symbol first.\n\nDeferred tools: mcp__fin__a, mcp__fin__b"
        );
        // 没有说明时用服务器自报的介绍；什么都没有时只列工具
        let info = ServerInfo {
            name: "fin".into(),
            version: "1".into(),
            title: Some("Fin".into()),
            description: None,
        };
        assert_eq!(
            section("", Some(&info), &[], &deferred),
            "### MCP server: fin\n\nFin\n\nDeferred tools: mcp__fin__a, mcp__fin__b"
        );
        assert_eq!(
            section("", None, &[], &deferred),
            "### MCP server: fin\n\nDeferred tools: mcp__fin__a, mcp__fin__b"
        );
        let long = "长".repeat(300);
        let shown = section(&long, None, &[], &deferred);
        assert!(shown.contains(&format!("{}…\n\nDeferred tools:", "长".repeat(199))));
    }

    #[test]
    fn servers_without_deferred_tools_keep_their_instructions() {
        assert_eq!(
            section("Resources only.", None, &[], &[tool("mcp__other__c")]),
            "### MCP server: fin\n\nResources only."
        );
        assert_eq!(section("", None, &[], &[]), "");
    }

    #[test]
    fn long_instructions_stay_bounded_for_non_deferred_and_loaded_deferred_servers() {
        let deferred = [tool("mcp__fin__a"), tool("mcp__fin__b")];
        let long = "x".repeat(2500);
        // 未延迟的服务器说明同样受 1000 字符上限约束
        let non_deferred = section(&long, None, &[], &[]);
        let body = non_deferred
            .strip_prefix("### MCP server: fin\n\n")
            .unwrap();
        assert!(body.chars().count() <= MAX_INSTRUCTIONS_CHARS, "{body}");
        assert!(body.ends_with("[truncated, 2500 chars total]"), "{body}");

        // 延迟服务器加载了一个工具之后也不再展开超过 1000 字符的全文
        let loaded = section(&long, None, &[tool("mcp__fin__a")], &deferred);
        let loaded_body = loaded
            .strip_prefix("### MCP server: fin\n\n")
            .unwrap()
            .split("\n\nDeferred tools:")
            .next()
            .unwrap();
        assert!(
            loaded_body.chars().count() <= MAX_INSTRUCTIONS_CHARS,
            "{loaded_body}"
        );
        assert!(
            loaded_body.ends_with("[truncated, 2500 chars total]"),
            "{loaded_body}"
        );
    }

    #[test]
    fn the_loading_note_appears_only_when_something_is_deferred() {
        assert_eq!(deferred_section(false), "");
        let section = deferred_section(true);
        assert!(section.starts_with("## Deferred MCP tools\n\nSome MCP servers below"));
        assert!(section.contains(
            "Wait for tool_search to return before calling loaded tools in a later step."
        ));
    }
}

//! 按需加载的工具。核心清单里的工具常驻，每一步都交给模型；其余的（插件的全局工具、MCP 服务器的工具、不常用的内置工具）
//! 按需加载：平时只在系统提示词的索引表里出现，模型经 `tool_search` 加载之后，它的完整定义从下一步起交给模型，一直到会话
//! 结束。哪些按需加载在注册时定下（[`ToolRegistry::register_deferred`]），只看注册着的工具，会话中途不变。
//!
//! - 索引表（[`index_text`]，系统提示词段 `tool:deferred`）：按组列出这个 agent 看得到的按需加载工具，一组一行写「什么时候用」
//!   与工具名；没有登记说明的组按工具各列一行，取各自描述的第一句。表不随加载变化。组里有工具加载之后，组的用法说明
//!   （[`ToolGroup::instructions`]）接在表后：加载的那一步工具清单本来就变了，请求前缀的缓存要重算，所以说明随加载出现不多花
//!   一次缓存。
//! - 这一步交给模型的工具：常驻的，有按需加载的工具时加上 `tool_search`（一起按名字排，命令行工具排在它们最后，见
//!   [`SHELL_TOOLS`]），之后是已加载的工具。已加载的按首次加载的先后排在最后，新加载只在末尾追加。
//! - 已加载集合只从会话日志推出，不另存状态：`tool_search` 结果的 `meta.loadedTools`，加上调用过的按需加载工具
//!   （`tool/call.name`，含旧会话里工具还常驻时直接调用过的）。扫整份日志而不是压缩后的表层，压缩不会让工具掉出去；分叉照抄
//!   日志，随之继承。
//! - 直接调用还没加载的工具：不执行，按 `TOOL_NOT_LOADED` 失败；这次 `tool/call` 本身就让它进了已加载集合。
//! - `tool_search` 不经注册表，不受收起影响；agent 看不到按需加载的工具时没有它。名字保留，注册表不许别人用。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Weak};

use ftai_ext::{ToolExecution, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use ftai_session::Event;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::args;
use crate::registry::{
    Assemble, TOOLS, Tool, ToolExecutor, ToolGroup, ToolRegistry, ToolResult, Toolset,
};

pub const TOOL_SEARCH: &str = "tool_search";
/// 直接调用还没加载的工具时的错误码，界面与模型都按它认。
pub const NOT_LOADED_CODE: &str = "TOOL_NOT_LOADED";
/// `tool_search` 结果的 meta 里记下加载了哪些工具的键（模型看不到）。
const LOADED_KEY: &str = "loadedTools";
/// 关键词检索默认与最多加载几个。
const DEFAULT_RESULTS: usize = 5;
const MAX_RESULTS: usize = 20;
/// 索引表的段名与位置：排在各工具的用法段（1000～2800）之后、插件与 MCP 的段（3100 起）之前。
const INDEX_SECTION: &str = "tool:deferred";
const INDEX_ORDER: i32 = 3000;
/// 没有登记说明的组按工具各列一行时，从描述里取的第一句最多这么多个字符。
const SUMMARY_CHARS: usize = 120;

/// 排在常驻工具最后的命令行工具。工具表里排得越靠前的工具，模型越常先选它：工具发现回归集（DeepSeek Flash）里，延迟加载
/// 让 bash 按名字排到前面后，读、改文件更常先用 bash、少用 read 与 edit；挪到最后就回到专用工具优先。提示词要模型优先用
/// read、glob、grep、edit 这些专用工具，顺序与它一致。顺序固定，不影响请求前缀的缓存。
const SHELL_TOOLS: [&str; 2] = ["bash", "pwsh"];

/// 常驻部分（常驻工具、`tool_search`、动态提供者给的工具）的顺序：按名字，命令行工具排在最后（见 [`SHELL_TOOLS`]）。
/// 组装这一步的工具（[`step_tools`]）与动态提供者参与组装时（`ToolRegistry::propose`）都按它排；已加载的工具不参与，
/// 照首次加载的先后接在后面。
pub fn resident_order(a: &str, b: &str) -> std::cmp::Ordering {
    let shell = |name: &str| SHELL_TOOLS.contains(&name);
    (shell(a), a).cmp(&(shell(b), b))
}

/// 这一步交给模型的工具（见模块说明）。
pub fn step_tools(toolset: &Toolset, events: &[Event]) -> Vec<Tool> {
    let mut tools = toolset.resident.clone();
    if !toolset.deferred.is_empty() {
        tools.push(search_tool(&toolset.resident, &toolset.deferred));
    }
    tools.sort_by(|a, b| resident_order(&a.schema.name, &b.schema.name));
    tools.extend(loaded(events, &toolset.deferred).into_iter().cloned());
    tools
}

/// 已加载的工具，按首次加载的先后；此刻看不到的（服务器断开、被收起）不算。
pub fn loaded<'a>(events: &[Event], deferred: &'a [Tool]) -> Vec<&'a Tool> {
    let mut seen = HashSet::new();
    let mut loaded = Vec::new();
    for event in events {
        let names: Vec<&str> = match event.kind.as_str() {
            "tool/call" => event.data["name"].as_str().into_iter().collect(),
            "tool/result" => event.data["meta"][LOADED_KEY]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect(),
            _ => continue,
        };
        for name in names {
            if let Some(tool) = deferred.iter().find(|tool| tool.schema.name == name)
                && seen.insert(name)
            {
                loaded.push(tool);
            }
        }
    }
    loaded
}

/// 索引表与已加载组的用法说明（见模块说明）。`members` 是工具名 → 组名，`groups` 是组名 → 说明（都来自
/// [`ToolRegistry::deferred_index`]）。这个 agent 看不到按需加载的工具时为空。行按组名排，组内工具按名字排，所以同一份
/// 注册每一步结果相同。
pub fn index_text(
    input: &Assemble<'_>,
    members: &HashMap<String, String>,
    groups: &HashMap<String, ToolGroup>,
) -> String {
    if input.deferred.is_empty() {
        return String::new();
    }
    // 不在 `members` 里的（注册表在这一步之间变了）归入没有说明的空组，照样按工具列出
    let mut by_group: BTreeMap<&str, Vec<&Tool>> = BTreeMap::new();
    for tool in input.deferred {
        let group = members.get(&tool.schema.name).map_or("", String::as_str);
        by_group.entry(group).or_default().push(tool);
    }
    let mut rows = Vec::new();
    let mut instructions = Vec::new();
    for (group, tools) in &by_group {
        let described = groups
            .get(*group)
            .filter(|info| !info.purpose.trim().is_empty());
        match described {
            Some(info) => {
                let names: Vec<&str> = tools.iter().map(|tool| tool.schema.name.as_str()).collect();
                rows.push(format!(
                    "| {} | {} |",
                    cell(&info.purpose),
                    names.join(", ")
                ));
            }
            None => rows.extend(tools.iter().map(|tool| {
                format!(
                    "| {} | {} |",
                    cell(&first_sentence(&tool.schema.description)),
                    tool.schema.name
                )
            })),
        }
        let loaded = tools.iter().any(|tool| {
            input
                .tools
                .iter()
                .any(|active| active.schema.name == tool.schema.name)
        });
        if let Some(info) = groups.get(*group)
            && loaded
            && !info.instructions.trim().is_empty()
        {
            instructions.push(info.instructions.trim().to_owned());
        }
    }
    let mut text = format!(
        "## Deferred tools\n\nThe tools below are not loaded. Load the ones you need with tool_search (`select:name1,name2`) before calling them, wait for tool_search to return, then call them in a later step. Loaded tools stay available for the rest of the session.\n\n| Use for | Tools |\n| --- | --- |\n{}",
        rows.join("\n")
    );
    for block in instructions {
        text.push_str("\n\n");
        text.push_str(&block);
    }
    text
}

/// 表格的一格：去掉换行，竖线转义。
fn cell(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace('|', "\\|")
}

/// 描述的第一句（到第一个句号、问号、叹号或换行为止），超过 [`SUMMARY_CHARS`] 个字符时截断。
fn first_sentence(description: &str) -> String {
    let text = description.trim();
    let mut end = text.len();
    for (index, c) in text.char_indices() {
        let next = text[index + c.len_utf8()..].chars().next();
        let ends = match c {
            '\n' | '。' | '！' | '？' => true,
            '.' | '!' | '?' => next.is_none_or(char::is_whitespace),
            _ => false,
        };
        if ends {
            end = index + c.len_utf8();
            break;
        }
    }
    let sentence = text[..end].trim();
    if sentence.chars().count() <= SUMMARY_CHARS {
        return sentence.to_owned();
    }
    let kept: String = sentence.chars().take(SUMMARY_CHARS - 1).collect();
    format!("{}…", kept.trim_end())
}

/// 索引表作为一个核心插件注册（段 `tool:deferred`）。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-search", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        // 段挂在注册表上，取值时再找注册表：持弱引用，不让注册表经自己的段留住自己
        let weak: Weak<ToolRegistry> = Arc::downgrade(&registry);
        registry.section_with(
            &ctx,
            None,
            INDEX_SECTION,
            INDEX_ORDER,
            Arc::new(move |input: &Assemble<'_>| {
                let Some(registry) = weak.upgrade() else {
                    return String::new();
                };
                let (members, groups) = registry.deferred_index(input.session_id);
                index_text(input, &members, &groups)
            }),
        );
        Ok(())
    })
    .inject(&[TOOLS.name()])
}

/// 直接调用还没加载的延迟工具时的结果。
pub fn not_loaded(name: &str) -> ToolResult {
    ToolResult::failed(
        &format!(
            "`{name}` was not loaded, so the call did not run. It is loaded now and its definition is in your tool list: call it again with arguments that follow that definition."
        ),
        "ToolNotLoadedError",
        NOT_LOADED_CODE,
    )
}

fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": "`select:` followed by space- or comma-separated tool names, or keywords (>= 2 ASCII chars or CJK characters)."
            },
            "max_results": {
                "type": "integer",
                "description": "How many keyword matches to load: 1 to 20, default 5. Ignored with select:."
            }
        },
        "required": ["query"]
    })
}

/// 这一步的 `tool_search`：带着此刻 agent 看得到的延迟工具，以及已常驻在工具列表里的工具（避免模型误搜常驻工具时被报 `Not found`）。
fn search_tool(resident: &[Tool], deferred: &[Tool]) -> Tool {
    let collect = |items: &[Tool]| {
        let mut entries: Vec<(String, String)> = items
            .iter()
            .map(|tool| (tool.schema.name.clone(), tool.schema.description.clone()))
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        entries
    };
    Tool {
        schema: ToolSchema {
            name: TOOL_SEARCH.into(),
            description: "Load deferred tools so you can call them. Deferred tools are listed in the Deferred tools table of the system prompt; their definitions reach your tool list only after loading. Wait for tool_search to return before calling loaded tools in a later step. Use `select:name1,name2` (space- or comma-separated) for exact names, or keywords (>= 2 ASCII chars or CJK characters) to load the best matches by name and description. Loaded tools stay available for the rest of the session.".into(),
            parameters: parameters(),
        },
        executor: Arc::new(ToolSearch {
            tools: collect(deferred),
            resident: collect(resident),
        }),
        needs_approval: false,
    }
}

struct ToolSearch {
    /// 延迟工具 (名字, 描述)，按名字排好。
    tools: Vec<(String, String)>,
    /// 已常驻在工具列表中的工具 (名字, 描述)，按名字排好；仅用于准确提示模型“已可用”，不进入 `loadedTools`。
    resident: Vec<(String, String)>,
}

impl ToolExecutor for ToolSearch {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let result = self.run(&exec.arguments);
        async move { result }.boxed()
    }

    fn concurrency_safe(&self, _arguments: &str) -> bool {
        true
    }
}

impl ToolSearch {
    fn run(&self, arguments: &str) -> ToolResult {
        let value = args::parse(arguments);
        let violations = args::violations(&parameters(), &value);
        if !violations.is_empty() {
            return ToolResult::failed(
                &format!("invalid arguments: {}", violations.join("; ")),
                "ToolArgsError",
                "INVALID_ARGS",
            );
        }
        let query = args::js_trim(value["query"].as_str().unwrap_or_default());
        if let Some(names) = query.strip_prefix("select:") {
            let (found, already_loaded, missing) = self.select(names);
            if found.is_empty() {
                if !already_loaded.is_empty() {
                    let mut text = format!(
                        "Already in your tool list (call directly): {}.",
                        already_loaded.join(", ")
                    );
                    if !missing.is_empty() {
                        text.push_str(&format!("\nNot found: {}.", missing.join(", ")));
                    }
                    return ToolResult::ok(text);
                }
                // `select:` 后没有给出任何名字时给出格式提示，避免返回空名字报错。
                if missing.is_empty() {
                    return ToolResult::ok(
                        "Provide at least one tool name after `select:` (for example, `select:name1,name2`), using names listed in the system prompt.".to_owned(),
                    );
                }
                return ToolResult::ok(format!(
                    "No deferred tools are named {}. Use names listed in the system prompt.",
                    missing.join(", ")
                ));
            }
            return loaded_result(&found, &already_loaded, &missing);
        }
        let limit = value["max_results"]
            .as_f64()
            .map_or(DEFAULT_RESULTS, |limit| {
                limit.clamp(1.0, MAX_RESULTS as f64) as usize
            });
        let found = search_in(&self.tools, query, limit, false);
        if found.is_empty() {
            let already_loaded = search_in(&self.resident, query, limit, false);
            if !already_loaded.is_empty() {
                return ToolResult::ok(format!(
                    "No deferred tools match \"{query}\". Already in your tool list (call directly): {}.",
                    already_loaded.join(", ")
                ));
            }
            return ToolResult::ok(format!(
                "No deferred tools match \"{query}\". Try other keywords, or select: with names listed in the system prompt."
            ));
        }
        // 延迟工具已有命中时，仅补充“名字命中检索词”的常驻工具，避免通用描述词把无关常驻工具带进结果。
        let already_loaded = search_in(&self.resident, query, limit, true);
        loaded_result(&found, &already_loaded, &[])
    }

    /// 按完整名字取；逗号或空白分隔，重复的只算一次。分别归入延迟命中、已常驻、未知三类。
    fn select<'a>(&self, names: &'a str) -> (Vec<&str>, Vec<&str>, Vec<&'a str>) {
        let (mut found, mut already_loaded, mut missing) = (Vec::new(), Vec::new(), Vec::new());
        for name in names
            .split(|c: char| c == ',' || args::is_js_whitespace(c))
            .filter(|name| !name.is_empty())
        {
            if let Some((tool, _)) = self.tools.iter().find(|(tool, _)| tool == name) {
                if !found.contains(&tool.as_str()) {
                    found.push(tool.as_str());
                }
            } else if let Some((tool, _)) = self.resident.iter().find(|(tool, _)| tool == name) {
                if !already_loaded.contains(&tool.as_str()) {
                    already_loaded.push(tool.as_str());
                }
            } else if !missing.contains(&name) {
                missing.push(name);
            }
        }
        (found, already_loaded, missing)
    }
}

/// 关键词检索：每个词在名字里出现记 2 分、在描述里出现记 1 分（不分大小写），按分数、再按名字排，取前 `limit` 个。
/// `name_only` 为 true 时只计名字命中，用于在不干扰延迟检索的前提下提醒模型同名常驻工具已可用。
fn search_in<'a>(
    candidates: &'a [(String, String)],
    query: &str,
    limit: usize,
    name_only: bool,
) -> Vec<&'a str> {
    let terms = terms(query);
    let mut scored: Vec<(u32, &str)> = candidates
        .iter()
        .filter_map(|(name, description)| {
            let name_lower = name.to_lowercase();
            let description = (!name_only).then(|| description.to_lowercase());
            let score: u32 = terms
                .iter()
                .map(|term| {
                    let in_name = 2 * u32::from(name_lower.contains(term.as_str()));
                    let in_desc = description
                        .as_deref()
                        .map_or(0, |text| u32::from(text.contains(term.as_str())));
                    in_name + in_desc
                })
                .sum();
            (score > 0).then_some((score, name.as_str()))
        })
        .collect();
    // 名字已经排好，稳定排序后同分的仍按名字
    scored.sort_by(|a, b| b.0.cmp(&a.0));
    scored
        .into_iter()
        .take(limit)
        .map(|(_, name)| name)
        .collect()
}

/// 加载了这些工具的结果；`already_loaded` 是已常驻在工具列表里的工具，`missing` 是 `select:` 里不存在的名字。
fn loaded_result(names: &[&str], already_loaded: &[&str], missing: &[&str]) -> ToolResult {
    let mut text = format!(
        "Loaded: {}. Their definitions are in your tool list now; call the one you need.",
        names.join(", ")
    );
    if !already_loaded.is_empty() {
        text.push_str(&format!(
            "\nAlready in your tool list (call directly): {}.",
            already_loaded.join(", ")
        ));
    }
    if !missing.is_empty() {
        text.push_str(&format!("\nNot found: {}.", missing.join(", ")));
    }
    ToolResult::ok(text).with_meta(json!({ LOADED_KEY: names }))
}

/// 汉字（中日韩统一表意文字的基本区、扩展 A 区与兼容区）。中文没有词间空格，按相邻两字切开检索。
fn is_han(c: char) -> bool {
    matches!(c, '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}')
}

/// 检索词：小写；字母与数字连成的一段是一个词（至少两个字符，单个字母太宽泛），汉字连成的一段按相邻两字切开（只有一个
/// 字时就是这个字）；其余字符都是分隔。去掉重复。
fn terms(query: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut push = |term: String| {
        if !terms.contains(&term) {
            terms.push(term);
        }
    };
    let chars: Vec<char> = query.to_lowercase().chars().collect();
    let mut index = 0;
    while index < chars.len() {
        let start = index;
        if is_han(chars[index]) {
            while index < chars.len() && is_han(chars[index]) {
                index += 1;
            }
            let run = &chars[start..index];
            if run.len() == 1 {
                push(run.iter().collect());
            }
            for pair in run.windows(2) {
                push(pair.iter().collect());
            }
        } else if chars[index].is_alphanumeric() {
            while index < chars.len() && chars[index].is_alphanumeric() && !is_han(chars[index]) {
                index += 1;
            }
            if index - start >= 2 {
                push(chars[start..index].iter().collect());
            }
        } else {
            index += 1;
        }
    }
    terms
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Never;
    impl ToolExecutor for Never {
        fn execute(&self, _exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
            unreachable!("deferred tools are not executed here")
        }
    }

    fn tool(name: &str, description: &str) -> Tool {
        Tool {
            schema: ToolSchema {
                name: name.into(),
                description: description.into(),
                parameters: json!({ "type": "object" }),
            },
            executor: Arc::new(Never),
            needs_approval: false,
        }
    }

    fn assemble<'a>(tools: &'a [Tool], deferred: &'a [Tool]) -> Assemble<'a> {
        Assemble {
            session_id: "s",
            cwd: std::path::Path::new("/w"),
            events: &[],
            tools,
            deferred,
        }
    }

    /// 登记了说明的组一行；没有说明的组按工具各列一行、取描述第一句；用法说明在组里有工具加载之后才出现，表本身不变。
    #[test]
    fn index_groups_rows_and_shows_instructions_once_a_member_is_loaded() {
        let deferred = vec![
            tool("note_create", ""),
            tool("note_list", ""),
            tool(
                "acme_forecast",
                "Forecast sales | by region. Uses the acme API.",
            ),
        ];
        let members: HashMap<String, String> = [
            ("note_create", "notes"),
            ("note_list", "notes"),
            ("acme_forecast", "acme"),
        ]
        .into_iter()
        .map(|(tool, group)| (tool.to_owned(), group.to_owned()))
        .collect();
        let groups: HashMap<String, ToolGroup> = [(
            "notes".to_owned(),
            ToolGroup {
                purpose: "Manage notes".into(),
                instructions: "### Notes\n\nKeep notes short.".into(),
            },
        )]
        .into_iter()
        .collect();
        let before = index_text(&assemble(&[], &deferred), &members, &groups);
        assert!(before.contains("| Manage notes | note_create, note_list |"));
        assert!(before.contains("| Forecast sales \\| by region. | acme_forecast |"));
        assert!(!before.contains("Keep notes short."));

        let loaded = [tool("note_list", "")];
        let after = index_text(&assemble(&loaded, &deferred), &members, &groups);
        assert!(after.starts_with(&before));
        assert!(after.ends_with("### Notes\n\nKeep notes short."));

        assert_eq!(index_text(&assemble(&[], &[]), &members, &groups), "");
    }

    #[test]
    fn first_sentence_stops_at_the_first_sentence_end_and_bounds_its_length() {
        assert_eq!(
            first_sentence("Run v1.2 tasks. Then more."),
            "Run v1.2 tasks."
        );
        assert_eq!(
            first_sentence("查询基金净值。返回日收益率。"),
            "查询基金净值。"
        );
        assert_eq!(first_sentence("  one line\nsecond line"), "one line");
        let long = "x".repeat(200);
        let bounded = first_sentence(&long);
        assert_eq!(bounded.chars().count(), SUMMARY_CHARS);
        assert!(bounded.ends_with('…'));
    }

    fn deferred() -> Vec<Tool> {
        vec![
            tool("mcp__fin__fund_nav", "查询基金的历史净值与日收益率。"),
            tool("mcp__fin__stock_quote", "Latest stock quote for a symbol."),
            tool("mcp__fin__stock_search", "按名称或代码搜索股票。"),
            tool("mcp__wiki__search_pages", "Search wiki pages by title."),
        ]
    }

    fn event(kind: &str, data: Value) -> Event {
        Event::new(kind, data)
    }

    fn names(tools: &[Tool]) -> Vec<&str> {
        tools.iter().map(|tool| tool.schema.name.as_str()).collect()
    }

    #[test]
    fn terms_split_words_and_pair_han_characters() {
        assert_eq!(terms("Fund NAV, ft_v1"), ["fund", "nav", "ft", "v1"]);
        assert_eq!(
            terms("基金收益率 x 金"),
            ["基金", "金收", "收益", "益率", "金"]
        );
        assert_eq!(terms("基金 基金"), ["基金"]);
    }

    #[test]
    fn loaded_tools_come_from_search_results_and_calls_in_log_order() {
        let deferred = deferred();
        let events = vec![
            // 旧会话里直接调用过的
            event(
                "tool/call",
                json!({ "name": "mcp__wiki__search_pages", "callId": "c1" }),
            ),
            event("tool/call", json!({ "name": "read", "callId": "c2" })),
            event(
                "tool/result",
                json!({ "meta": { LOADED_KEY: ["mcp__fin__fund_nav", "mcp__wiki__search_pages", "mcp__gone__x"] } }),
            ),
            // MCP App 的 meta 不相干
            event("tool/result", json!({ "meta": { "server": "fin" } })),
            event(
                "tool/call",
                json!({ "name": "mcp__fin__stock_quote", "callId": "c3" }),
            ),
        ];
        let toolset = Toolset {
            resident: vec![tool("read", ""), tool("write", "")],
            deferred,
        };
        assert_eq!(
            names(&step_tools(&toolset, &events)),
            [
                "read",
                "tool_search",
                "write",
                "mcp__wiki__search_pages",
                "mcp__fin__fund_nav",
                "mcp__fin__stock_quote"
            ]
        );
        // 没有延迟工具时没有 tool_search
        let resident = Toolset {
            resident: vec![tool("read", "")],
            deferred: Vec::new(),
        };
        assert_eq!(names(&step_tools(&resident, &events)), ["read"]);
    }

    #[test]
    fn select_separates_deferred_resident_and_missing_tools() {
        let search = ToolSearch {
            tools: vec![
                ("browser_screenshot".into(), "Take a screenshot.".into()),
                ("browser_snapshot".into(), "Inspect page structure.".into()),
            ],
            resident: vec![
                ("bash".into(), "Run shell commands.".into()),
                ("browser_open".into(), "Open a URL in the browser.".into()),
            ],
        };
        // 混合查询：延迟工具进 found（写入 loadedTools），常驻工具归 already_loaded，未知的才归 missing
        assert_eq!(
            search.select("browser_open,browser_screenshot,ghost_tool,browser_open"),
            (
                vec!["browser_screenshot"],
                vec!["browser_open"],
                vec!["ghost_tool"],
            )
        );
        let mixed = search.run(r#"{"query":"select:browser_open,browser_screenshot,ghost_tool"}"#);
        assert!(!mixed.is_error);
        assert_eq!(
            mixed.meta,
            Some(json!({ LOADED_KEY: ["browser_screenshot"] }))
        );
        let text = match &mixed.content[0] {
            ftai_ext::ToolContent::Text { text } => text.as_str(),
            _ => panic!("expected text content"),
        };
        assert!(text.contains("browser_open"));
        assert!(!text.contains("Not found: browser_open"));
        assert!(text.contains("Not found: ghost_tool"));

        // 只查常驻工具时：不写入 loadedTools，也不把常驻工具误报为缺失
        let resident_only = search.run(r#"{"query":"select:browser_open"}"#);
        assert!(!resident_only.is_error);
        assert_eq!(resident_only.meta, None);
        let text = match &resident_only.content[0] {
            ftai_ext::ToolContent::Text { text } => text.as_str(),
            _ => panic!("expected text content"),
        };
        assert!(text.contains("browser_open"));
        assert!(!text.contains("No deferred tools"));
        assert!(!text.contains("Not found"));
    }

    #[test]
    fn keyword_search_surfaces_resident_tools_without_description_noise() {
        let search = ToolSearch {
            tools: vec![
                ("browser_type".into(), "Type text or command input.".into()),
                ("mcp__fin__stock_quote".into(), "Latest stock quote.".into()),
            ],
            resident: vec![
                ("bash".into(), "Run shell commands.".into()),
                (
                    "read_file".into(),
                    "Read a file from disk (mentions quote and command).".into(),
                ),
            ],
        };
        // 延迟工具无命中时，常驻工具按名字/描述命中并提示可直接调用
        let no_deferred = search.run(r#"{"query":"shell"}"#);
        assert_eq!(no_deferred.meta, None);
        let text = match &no_deferred.content[0] {
            ftai_ext::ToolContent::Text { text } => text.as_str(),
            _ => panic!("expected text content"),
        };
        assert!(text.contains("bash"));

        // 延迟工具已有命中时，只补充名字命中的常驻工具，不带出仅描述碰词的常驻工具
        assert_eq!(
            search_in(&search.resident, "bash command", DEFAULT_RESULTS, true),
            vec!["bash"]
        );
        let mixed = search.run(r#"{"query":"bash command"}"#);
        assert_eq!(mixed.meta, Some(json!({ LOADED_KEY: ["browser_type"] })));
        let text = match &mixed.content[0] {
            ftai_ext::ToolContent::Text { text } => text.as_str(),
            _ => panic!("expected text content"),
        };
        assert!(text.contains("bash"));
        assert!(!text.contains("read_file"));

        // 仅命中延迟工具且无常驻工具名字命中时，不额外附带常驻提示
        assert!(search_in(&search.resident, "stock quote", DEFAULT_RESULTS, true).is_empty());
        let deferred_only = search.run(r#"{"query":"stock quote"}"#);
        assert_eq!(
            deferred_only.meta,
            Some(json!({ LOADED_KEY: ["mcp__fin__stock_quote"] }))
        );
        let text = match &deferred_only.content[0] {
            ftai_ext::ToolContent::Text { text } => text.as_str(),
            _ => panic!("expected text content"),
        };
        assert!(!text.contains("read_file"));
        assert!(!text.contains("bash"));
    }
}

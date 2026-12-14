//! 延迟加载的工具。可延迟的工具（MCP 服务器的）按组（服务器）登记；组太大时延迟加载：
//! 平时只以名字出现在注册者自己写的索引里（系统提示词），模型经 `tool_search` 加载之后，它的完整定义从下一步起交给模型，
//! 一直到会话结束。
//!
//! - 哪些组延迟（[`deferred_groups`]）：可延迟的工具加起来不超过 [`TOTAL_THRESHOLD`] 时一个都不延迟；超过时只延迟定义超过
//!   [`GROUP_QUOTA`] 的组，其余照常每一步交给模型。只看注册着的完整工具清单（与收起、已加载无关），清单不变时每一步结果
//!   相同；同一组要么整组延迟，要么整组直接交给模型。体积是定义紧凑序列化后的字符数（[`definition_chars`]）。
//! - 这一步交给模型的工具：常驻的（含没被延迟的组），有延迟工具时加上 `tool_search`（一起按名字排，命令行工具排在它们
//!   最后，见 [`SHELL_TOOLS`]），之后是已加载的延迟工具。已加载的按首次加载的先后排在最后，新加载只在末尾追加，请求前缀尽量不动。没有组被延迟时与没有这套机制时一样。
//! - 已加载集合只从会话日志推出，不另存状态：`tool_search` 结果的 `meta.loadedTools`，加上调用过的延迟工具
//!   （`tool/call.name`，含旧会话里直接调用过的 MCP 工具，以及组还没被延迟时直接调用过的）。扫整份日志而不是压缩后的表层，
//!   压缩不会让工具掉出去；分叉照抄日志，随之继承。
//! - 直接调用还没加载的延迟工具：不执行，按 `TOOL_NOT_LOADED` 失败；这次 `tool/call` 本身就让它进了已加载集合。
//! - `tool_search` 不经注册表，不受收起影响；agent 看不到延迟工具时没有它。名字保留，注册表不许别人用。

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use ftai_ext::{ToolExecution, ToolSchema};
use ftai_session::Event;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::args;
use crate::registry::{Assemble, TextFn, Tool, ToolExecutor, ToolResult, Toolset};

pub const TOOL_SEARCH: &str = "tool_search";
/// 直接调用还没加载的延迟工具时的错误码，界面与模型都按它认。
pub const NOT_LOADED_CODE: &str = "TOOL_NOT_LOADED";
/// `tool_search` 结果的 meta 里记下加载了哪些工具的键（模型看不到）。
const LOADED_KEY: &str = "loadedTools";
/// 关键词检索默认与最多加载几个。
const DEFAULT_RESULTS: usize = 5;
const MAX_RESULTS: usize = 20;
/// 可延迟的工具加起来不超过这么多字符（约 1 万 token）时一个都不延迟：Anthropic 建议工具定义超过约 1 万 token 才用
/// tool search，量小时多一次检索不划算。
pub const TOTAL_THRESHOLD: usize = 40_000;
/// 总量超过门槛时只延迟定义超过这么多字符的组，小服务器照常直接交给模型，不必先检索。
pub const GROUP_QUOTA: usize = 20_000;

/// 一个工具定义的体积：`{name, description, parameters}` 紧凑序列化（同 `request/header` 里记下的那一项）后的字符数。
pub fn definition_chars(schema: &ToolSchema) -> usize {
    json!({ "name": schema.name, "description": schema.description, "parameters": schema.parameters })
        .to_string()
        .chars()
        .count()
}

/// 要延迟的组：`sizes` 是每组工具定义的体积之和。等于门槛、等于额度都不算超过。
pub fn deferred_groups<'a>(sizes: &BTreeMap<&'a str, usize>) -> HashSet<&'a str> {
    if sizes.values().sum::<usize>() <= TOTAL_THRESHOLD {
        return HashSet::new();
    }
    sizes
        .iter()
        .filter(|(_, size)| **size > GROUP_QUOTA)
        .map(|(group, _)| *group)
        .collect()
}

/// 排在常驻工具最后的命令行工具。工具表里排得越靠前的工具，模型越常先选它：工具发现回归集（DeepSeek Flash）里，延迟加载
/// 让 bash 按名字排到前面后，读、改文件更常先用 bash、少用 read 与 edit；挪到最后就回到专用工具优先。提示词要模型优先用
/// read、glob、grep、edit 这些专用工具，顺序与它一致。顺序固定，不影响请求前缀的缓存。
const SHELL_TOOLS: [&str; 2] = ["bash", "pwsh"];

/// 常驻部分（常驻工具、`tool_search`、动态提供者给的工具）的顺序：按名字，命令行工具排在最后（见 [`SHELL_TOOLS`]）。
/// 组装这一步的工具（[`step_tools`]）与动态提供者参与组装时（`ToolRegistry::propose`）都按它排；已加载的延迟工具不参与，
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

/// 已加载的延迟工具，按首次加载的先后；此刻看不到的（服务器断开、被收起）不算。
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

/// 注册者给自己始终延迟的工具写的索引段（`register_deferred`）：模型只能从注册者的提示词段里知道有这些工具。只列这个 agent
/// 看得到的（被收起的不列，一个都看不到时为空），写成「To <purpose>, load <工具名> with tool_search before calling it.」。
/// 看得到与否不论加载：加载前后列出的工具不变，系统提示词不随加载而变，请求前缀照常命中缓存。
pub fn index_section(names: &'static [&'static str], purpose: &'static str) -> TextFn {
    Arc::new(move |input: &Assemble<'_>| {
        let visible: Vec<&str> = names
            .iter()
            .copied()
            .filter(|name| {
                input
                    .tools
                    .iter()
                    .chain(input.deferred)
                    .any(|tool| tool.schema.name == *name)
            })
            .collect();
        if visible.is_empty() {
            return String::new();
        }
        format!(
            "To {purpose}, load {} with tool_search before calling it.",
            alternatives(&visible)
        )
    })
}

/// 「a」「a or b」「a, b, or c」。
fn alternatives(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [only] => (*only).to_owned(),
        [first, second] => format!("{first} or {second}"),
        [rest @ .., last] => format!("{}, or {last}", rest.join(", ")),
    }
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
            description: "Load deferred tools so you can call them. Deferred tools are listed by name in the system prompt; their definitions reach your tool list only after loading. Wait for tool_search to return before calling loaded tools in a later step. Use `select:name1,name2` (space- or comma-separated) for exact names, or keywords (>= 2 ASCII chars or CJK characters) to load the best matches by name and description. Loaded tools stay available for the rest of the session.".into(),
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

    /// 只看得到组里部分工具（收起了其余的）时只列看得到的；一个都看不到时为空；加载之后列出的不变。
    #[test]
    fn index_lists_only_visible_tools_and_stays_the_same_once_loaded() {
        const NAMES: [&str; 3] = ["note_create", "note_list", "note_delete"];
        let index = index_section(&NAMES, "manage notes");
        let render = |tools: &[Tool], deferred: &[Tool]| {
            index(&Assemble {
                session_id: "s",
                cwd: std::path::Path::new("/w"),
                events: &[],
                tools,
                deferred,
            })
        };
        let all: Vec<Tool> = NAMES.iter().map(|name| tool(name, "")).collect();
        let full = render(&[], &all);
        assert!(NAMES.iter().all(|name| full.contains(name)));

        let only_list = [tool("note_list", "")];
        let partial = render(&[], &only_list);
        assert!(partial.contains("note_list"));
        assert!(!partial.contains("note_create") && !partial.contains("note_delete"));

        assert_eq!(render(&[], &[]), "");
        assert_eq!(render(&[tool("note_list", "")], &all), full);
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
    fn groups_are_deferred_only_past_the_total_and_their_own_quota() {
        let groups = |sizes: &[(&'static str, usize)]| {
            let sizes: BTreeMap<&str, usize> = sizes.iter().copied().collect();
            let mut deferred: Vec<&str> = deferred_groups(&sizes).into_iter().collect();
            deferred.sort();
            deferred
        };
        // 总量不超过门槛：都不延迟，哪怕某一组超过额度
        assert!(groups(&[("small", 3_000), ("medium", 9_000)]).is_empty());
        assert!(groups(&[("big", 30_000), ("small", 10_000)]).is_empty());
        // 恰好等于门槛也不延迟
        assert!(groups(&[("a", 20_000), ("b", 20_000)]).is_empty());
        // 超过门槛：只延迟超过额度的；恰好等于额度的不延迟
        assert_eq!(groups(&[("a", 20_000), ("b", 20_001)]), ["b"]);
        assert_eq!(groups(&[("big", 190_000), ("small", 2_000)]), ["big"]);
        // 超过门槛但每组都在额度内：都不延迟
        assert!(groups(&[("a", 15_000), ("b", 15_000), ("c", 15_000)]).is_empty());
    }

    #[test]
    fn definition_size_counts_characters_of_the_compact_definition() {
        let schema = ToolSchema {
            name: "t".into(),
            description: "查询".into(),
            parameters: json!({ "type": "object" }),
        };
        let expected = r#"{"description":"查询","name":"t","parameters":{"type":"object"}}"#;
        assert_eq!(definition_chars(&schema), expected.chars().count());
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

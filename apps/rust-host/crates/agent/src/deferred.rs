//! 延迟加载的工具（docs/rust-host/tool-loading.md）。可延迟的工具（MCP 服务器的）按组（服务器）登记；组太大时延迟加载：
//! 平时只以名字出现在注册者自己写的索引里（系统提示词），模型经 `tool_search` 加载之后，它的完整定义从下一步起交给模型，
//! 一直到会话结束。
//!
//! - 哪些组延迟（[`deferred_groups`]）：可延迟的工具加起来不超过 [`TOTAL_THRESHOLD`] 时一个都不延迟；超过时只延迟定义超过
//!   [`GROUP_QUOTA`] 的组，其余照常每一步交给模型。只看注册着的完整工具清单（与收起、已加载无关），清单不变时每一步结果
//!   相同；同一组要么整组延迟，要么整组直接交给模型。体积是定义紧凑序列化后的字符数（[`definition_chars`]）。
//! - 这一步交给模型的工具：常驻的（含没被延迟的组），有延迟工具时加上 `tool_search`（一起按名字排），之后是已加载的延迟
//!   工具。已加载的按首次加载的先后排在最后，新加载只在末尾追加，请求前缀尽量不动。没有组被延迟时与没有这套机制时一样。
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
use crate::registry::{Tool, ToolExecutor, ToolResult, Toolset};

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

/// 这一步交给模型的工具（见模块说明）。
pub fn step_tools(toolset: &Toolset, events: &[Event]) -> Vec<Tool> {
    let mut tools = toolset.resident.clone();
    if !toolset.deferred.is_empty() {
        tools.push(search_tool(&toolset.deferred));
        tools.sort_by(|a, b| a.schema.name.cmp(&b.schema.name));
    }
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

/// 这一步的 `tool_search`：带着此刻 agent 看得到的延迟工具。
fn search_tool(deferred: &[Tool]) -> Tool {
    Tool {
        schema: ToolSchema {
            name: TOOL_SEARCH.into(),
            description: "Load deferred tools so you can call them. Deferred tools are listed by name in the system prompt; their definitions reach your tool list only after loading. Wait for tool_search to return before calling loaded tools in a later step. Use `select:name1,name2` (space- or comma-separated) for exact names, or keywords (>= 2 ASCII chars or CJK characters) to load the best matches by name and description. Loaded tools stay available for the rest of the session.".into(),
            parameters: parameters(),
        },
        executor: Arc::new(ToolSearch {
            tools: deferred
                .iter()
                .map(|tool| (tool.schema.name.clone(), tool.schema.description.clone()))
                .collect(),
        }),
        needs_approval: false,
    }
}

struct ToolSearch {
    /// (名字, 描述)，按名字排好。
    tools: Vec<(String, String)>,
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
            let (found, missing) = self.select(names);
            if found.is_empty() {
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
            return loaded_result(&found, &missing);
        }
        let limit = value["max_results"]
            .as_f64()
            .map_or(DEFAULT_RESULTS, |limit| {
                limit.clamp(1.0, MAX_RESULTS as f64) as usize
            });
        let found = self.search(query, limit);
        if found.is_empty() {
            return ToolResult::ok(format!(
                "No deferred tools match \"{query}\". Try other keywords, or select: with names listed in the system prompt."
            ));
        }
        loaded_result(&found, &[])
    }

    /// 按完整名字取；逗号或空白分隔，重复的只算一次。
    fn select<'a>(&self, names: &'a str) -> (Vec<&str>, Vec<&'a str>) {
        let (mut found, mut missing) = (Vec::new(), Vec::new());
        for name in names
            .split(|c: char| c == ',' || args::is_js_whitespace(c))
            .filter(|name| !name.is_empty())
        {
            match self.tools.iter().find(|(tool, _)| tool == name) {
                Some((tool, _)) if !found.contains(&tool.as_str()) => found.push(tool.as_str()),
                Some(_) => {}
                None if !missing.contains(&name) => missing.push(name),
                None => {}
            }
        }
        (found, missing)
    }

    /// 关键词检索：每个词在名字里出现记 2 分、在描述里出现记 1 分（不分大小写），按分数、再按名字排，取前 `limit` 个。
    fn search(&self, query: &str, limit: usize) -> Vec<&str> {
        let terms = terms(query);
        let mut scored: Vec<(u32, &str)> = self
            .tools
            .iter()
            .filter_map(|(name, description)| {
                let (name_lower, description) = (name.to_lowercase(), description.to_lowercase());
                let score: u32 = terms
                    .iter()
                    .map(|term| {
                        2 * u32::from(name_lower.contains(term.as_str()))
                            + u32::from(description.contains(term.as_str()))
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
}

/// 加载了这些工具的结果；`missing` 是 `select:` 里没有的名字。
fn loaded_result(names: &[&str], missing: &[&str]) -> ToolResult {
    let mut text = format!(
        "Loaded: {}. Their definitions are in your tool list now; call the one you need.",
        names.join(", ")
    );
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

    fn deferred() -> Vec<Tool> {
        vec![
            tool("mcp__fin__fund_nav", "查询基金的历史净值与日收益率。"),
            tool("mcp__fin__stock_quote", "Latest stock quote for a symbol."),
            tool("mcp__fin__stock_search", "按名称或代码搜索股票。"),
            tool("mcp__wiki__search_pages", "Search wiki pages by title."),
        ]
    }

    fn search() -> ToolSearch {
        ToolSearch {
            tools: deferred()
                .iter()
                .map(|tool| (tool.schema.name.clone(), tool.schema.description.clone()))
                .collect(),
        }
    }

    fn run(arguments: Value) -> ToolResult {
        search().run(&arguments.to_string())
    }

    fn loaded_names(result: &ToolResult) -> Value {
        result
            .meta
            .as_ref()
            .map_or(Value::Null, |meta| meta[LOADED_KEY].clone())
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
    fn keywords_match_names_and_chinese_descriptions() {
        let result = run(json!({ "query": "基金收益率" }));
        assert_eq!(loaded_names(&result), json!(["mcp__fin__fund_nav"]));
        assert_eq!(
            result.text(),
            "Loaded: mcp__fin__fund_nav. Their definitions are in your tool list now; call the one you need."
        );
        // 名字里出现的分高；同分按名字
        let result = run(json!({ "query": "stock search" }));
        assert_eq!(
            loaded_names(&result),
            json!([
                "mcp__fin__stock_search",
                "mcp__fin__stock_quote",
                "mcp__wiki__search_pages"
            ])
        );
        // 名字与描述都出现的排在前面
        let result = run(json!({ "query": "search", "max_results": 1 }));
        assert_eq!(loaded_names(&result), json!(["mcp__wiki__search_pages"]));
        let result = run(json!({ "query": "天气" }));
        assert!(!result.is_error);
        assert_eq!(result.meta, None);
        assert!(
            result
                .text()
                .starts_with("No deferred tools match \"天气\".")
        );
    }

    #[test]
    fn select_loads_several_exact_names() {
        let result = run(
            json!({ "query": "select:mcp__fin__stock_quote, mcp__wiki__search_pages,mcp__fin__stock_quote" }),
        );
        assert_eq!(
            loaded_names(&result),
            json!(["mcp__fin__stock_quote", "mcp__wiki__search_pages"])
        );
        let result = run(json!({ "query": "select:mcp__fin__fund_nav,mcp__fin__nope" }));
        assert_eq!(loaded_names(&result), json!(["mcp__fin__fund_nav"]));
        assert!(result.text().ends_with("\nNot found: mcp__fin__nope."));
        let result = run(json!({ "query": "select:nope" }));
        assert_eq!(result.meta, None);
        assert_eq!(
            result.text(),
            "No deferred tools are named nope. Use names listed in the system prompt."
        );
        // 空的 select: 或仅含分隔符时给出格式提示，支持空白分隔
        for empty_select in ["select:", "select: , ", "select:   "] {
            let result = run(json!({ "query": empty_select }));
            assert!(!result.is_error, "{empty_select}");
            assert_eq!(result.meta, None, "{empty_select}");
            assert_eq!(
                result.text(),
                "Provide at least one tool name after `select:` (for example, `select:name1,name2`), using names listed in the system prompt."
            );
        }
        let spaced =
            run(json!({ "query": "select: mcp__fin__stock_quote   mcp__wiki__search_pages" }));
        assert_eq!(
            loaded_names(&spaced),
            json!(["mcp__fin__stock_quote", "mcp__wiki__search_pages"])
        );
        let schema = search_tool(&deferred()).schema;
        assert!(schema.description.contains(
            "Wait for tool_search to return before calling loaded tools in a later step."
        ));
        assert!(schema.description.contains(">= 2 ASCII chars or CJK"));
        let result = run(json!({}));
        assert!(result.is_error);
        assert_eq!(result.error.unwrap().code, "INVALID_ARGS");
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
    fn calling_a_tool_that_is_not_loaded_fails_with_a_stable_code() {
        let result = not_loaded("mcp__fin__fund_nav");
        assert!(result.is_error);
        assert_eq!(result.error.as_ref().unwrap().code, NOT_LOADED_CODE);
        assert_eq!(
            result.text(),
            "Error: `mcp__fin__fund_nav` was not loaded, so the call did not run. It is loaded now and its definition is in your tool list: call it again with arguments that follow that definition."
        );
    }
}

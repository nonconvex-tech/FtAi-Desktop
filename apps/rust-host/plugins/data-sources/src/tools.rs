//! 模型的四个数据工具与提示词段，在 0.12 的 tools.ts 与 prompt.ts 基础上补充了关键词检索 `data_search`：
//! `data_search` 按关键词跨分类检索条目、`data_list` 浏览目录、`data_read` 读条目的文档与 schema、`data_query` 对
//! interface 条目执行实时查询。每个工具都必填 `display_title`。给界面展开看的内容放在 meta 的 `display` 里，不占模型的上下文。
//! 失败照 0.12 是普通错误（不带错误名与错误码）。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use ftai_agent::registry::{HistoryFilter, Tool, ToolContent, ToolExecutor, ToolResult};
use ftai_ext::{ToolExecution, ToolSchema};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

use crate::ftshare_limit::FtshareLimitKind;
use crate::packages::LoadedSource;
use crate::protocol::{
    DataSourceCatalogNode, DataSourceItemNode, count_items, count_queryable_items,
    display_description, display_name, http_provider_of, is_queryable_item,
};
use crate::query::{
    QUERY_DESCRIPTION, QueryAuthMode, QueryDeps, QueryErrorKind, query_display, run_query_detailed,
};

pub const TOOL_LIST: &str = "data_list";
pub const TOOL_SEARCH: &str = "data_search";
pub const TOOL_READ: &str = "data_read";
pub const TOOL_QUERY: &str = "data_query";
/// `data_query` 实时查询调用的埋点事件名（成功与失败均上报）。
pub const EVENT_DATA_SOURCE_QUERY: &str = "data_source.query";

const MAX_HANDLE_BYTES: usize = 2048;
/// `data_search` 单次查询关键词的字节上限，防止异常长输入拖慢遍历。
const MAX_QUERY_BYTES: usize = 512;
/// `data_search` 默认与最大返回条数。
const DEFAULT_SEARCH_LIMIT: usize = 15;
const MAX_SEARCH_LIMIT: usize = 50;
/// `data_search` 返回的条目描述摘要字符上限（按 Unicode 标量值截断，避免撑大上下文）。
const MAX_SEARCH_DESCRIPTION_CHARS: usize = 240;
/// data_list / data_search 结果里最多带几条告警。
const MAX_WARNINGS: usize = 4;

/// 对模型可见的参数 schema 与说明：精简重复 `display_title`，不写返回体专用的 snake_case 字段名以免触发模型可见文本守卫。
const LIST_PARAMETERS: &str = r#"{"type":"object","properties":{"source_id":{"type":"string","description":"Omit to list every enabled source with top-level categories and items."},"category_id":{"type":"string","description":"Requires source_id; lists direct children of this category."},"display_title":{"type":"string","description":"Short UI label for this action."}},"required":["display_title"]}"#;
const LIST_DESCRIPTION: &str = "List enabled data sources, top-level categories/items, or a category's children (via source_id and category_id). Use data_search first when looking for a specific topic or endpoint; use data_list to browse hierarchy. Categories hold nested items (with counts of queryable endpoints); read item docs with data_read and run queryable interfaces with data_query.";
const SEARCH_PARAMETERS: &str = r#"{"type":"object","properties":{"query":{"type":"string","description":"Keywords to match against item titles, descriptions, category paths, or ids (supports Chinese and English, space-separated terms)."},"source_id":{"type":"string","description":"Optional enabled source id to restrict the search to one source."},"queryable_only":{"type":"boolean","description":"When true, return only interface items that support live data_query. Defaults to false."},"limit":{"type":"integer","description":"Maximum number of results to return (default 15, max 50)."},"display_title":{"type":"string","description":"Short UI label for this action."}},"required":["query","display_title"]}"#;
const SEARCH_DESCRIPTION: &str = "Search across enabled data sources by keyword to quickly find matching interface or document items and their ids without traversing every category. Prefer this over browsing multiple levels with data_list, then inspect the matched item with data_read and query it with data_query.";
const READ_PARAMETERS: &str = r#"{"type":"object","properties":{"source_id":{"type":"string","description":"Enabled source id from Data Sources, data_search, or data_list."},"node_id":{"type":"string","description":"Item id from data_search or data_list."},"display_title":{"type":"string","description":"Short UI label for this action."}},"required":["source_id","node_id","display_title"]}"#;
const READ_DESCRIPTION: &str = "Read one document or interface item's documentation (plus bundled request and response schemas; any schema over 64 KiB is omitted with a warning) from an enabled data source. Takes the source_id and item node_id returned by data_search or data_list.";
const QUERY_PARAMETERS: &str = r#"{"type":"object","properties":{"source_id":{"type":"string","description":"Enabled source id from Data Sources, data_search, or data_list."},"node_id":{"type":"string","description":"Interface item id from data_search or data_list."},"params":{"type":"object","description":"Request parameters matching the item's request schema.","additionalProperties":true},"display_title":{"type":"string","description":"Short UI label for this action."}},"required":["source_id","node_id","display_title"]}"#;

// 因为 pre_assemble 早于本步用户输入落盘，第一步无法预知是否出现 data:// 引用，保留精炼提示但不复述工具用法
const MENTIONS: &str = "User `data://<source_id>`, `data://<source_id>/category/<category_id>`, or `data://<source_id>/item/<node_id>` links (percent-encoded) are pointers into these sources: use `data_list` or `data_read`, never other tools, guessing, or URL fetching.";

/// 这一段（系统提示里的 Data Sources）的正文；没有可见的源时为空（段落不出现）。
/// 明确已启用数据源在对应领域的最高优先级与兜底条件，并在目录概要中标出每个分类的可查询接口数与顶层文档标签，
/// 防止模型被顶层纯说明页误导而绕开内置数据源改走脚本、curl 或重叠技能。
pub fn data_sources_section(sources: &[LoadedSource]) -> String {
    if sources.is_empty() {
        return String::new();
    }
    let queryable = sources
        .iter()
        .any(|source| http_provider_of(&source.manifest).is_some());
    let mut text = format!(
        "## Data Sources\n\nThe user enabled these built-in data sources for this session. For any domain they cover, they are the highest-priority source of truth: check them first before using skills, MCP tools, web tools, or shell commands/scripts.\nFind matching items quickly with `{TOOL_SEARCH}` (by keyword) or browse the catalog hierarchy with `{TOOL_LIST}`, then read an item's documentation (and request schema, when bundled) with `{TOOL_READ}`.\n"
    );
    if queryable {
        text.push_str(&format!(
            "For sources marked as supporting live queries, execute queryable interface items with `{TOOL_QUERY}` (read the item's request schema with `{TOOL_READ}` first, then pass matching params). `{TOOL_QUERY}` automatically handles user credentials and network access without shell escalation—never bypass it with `curl`, `wget`, or shell/skill scripts unless you have first checked these data sources and confirmed that no enabled source covers the needed interface or capability.\n"
        ));
    }
    text.push_str(MENTIONS);
    text.push('\n');
    for source in sources {
        let source_queryable = http_provider_of(&source.manifest).is_some();
        let suffix = if source_queryable {
            format!(" — supports live queries via `{TOOL_QUERY}`")
        } else {
            String::new()
        };
        text.push_str(&format!(
            "\n### {} (source_id: `{}`){suffix}\n{}\n",
            display_name(&source.manifest),
            source.manifest.id,
            display_description(&source.manifest)
        ));
        for node in &source.visible_roots {
            match node {
                DataSourceCatalogNode::Category(category) => {
                    let total = count_items(&category.children);
                    let live = if source_queryable {
                        count_queryable_items(&category.children)
                    } else {
                        0
                    };
                    if live > 0 {
                        text.push_str(&format!(
                            "- category `{}`: {} ({} items, {} queryable)\n",
                            category.id, category.title, total, live
                        ));
                    } else {
                        text.push_str(&format!(
                            "- category `{}`: {} ({} items)\n",
                            category.id, category.title, total
                        ));
                    }
                }
                DataSourceCatalogNode::Item(item) => {
                    let kind_tag = if source_queryable && is_queryable_item(item) {
                        "queryable"
                    } else {
                        "doc"
                    };
                    text.push_str(&format!(
                        "- item `{}`: {} ({kind_tag})\n",
                        item.id, item.title
                    ));
                }
            }
        }
    }
    text
}

/// 会话当前可见的源（已按勾选、启用状态与可见范围裁剪）与告警。
pub type LoadSources =
    Arc<dyn Fn(String) -> BoxFuture<'static, (Vec<LoadedSource>, Vec<String>)> + Send + Sync>;
/// 查询要用的凭据、SSO、附件存储与客户端（每次调用按当前 agent 现取：出网设置与当前模型路由可能变了）。
pub type QueryDepsOf = Arc<dyn Fn(&str) -> QueryDeps + Send + Sync>;
/// 埋点上报回调（由插件接入 `FtaiAccount::track`，测试中可替换捕获）。
pub type TrackEvent = Arc<dyn Fn(String, Map<String, Value>) + Send + Sync>;

/// 句柄（源、分类、条目 id）：非空、不超过 2048 字节、不含控制字符。
fn check_handle(name: &str, value: &str) -> Result<(), String> {
    let control = value
        .chars()
        .any(|ch| ('\u{0}'..='\u{1f}').contains(&ch) || ('\u{7f}'..='\u{9f}').contains(&ch));
    if !value.is_empty() && value.len() <= MAX_HANDLE_BYTES && !control {
        return Ok(());
    }
    Err(format!(
        "{name} must be non-empty, contain no control characters, and be at most {MAX_HANDLE_BYTES} bytes"
    ))
}

fn listed_node(node: &DataSourceCatalogNode, source_queryable: bool) -> Value {
    match node {
        DataSourceCatalogNode::Category(category) => {
            let mut listed =
                json!({ "kind": "category", "id": category.id, "title": category.title });
            if let Some(description) = &category.description {
                listed["description"] = description.clone().into();
            }
            listed["item_count"] = count_items(&category.children).into();
            listed["queryable_count"] = if source_queryable {
                count_queryable_items(&category.children)
            } else {
                0
            }
            .into();
            listed
        }
        DataSourceCatalogNode::Item(item) => {
            let mut listed = json!({ "kind": "item", "id": item.id, "title": item.title });
            if let Some(description) = &item.description {
                listed["description"] = description.clone().into();
            }
            listed["item_kind"] = item.item_kind.clone().into();
            if let Some(available) = item.available {
                listed["available"] = available.into();
            }
            listed["has_request_schema"] = item.request_schema_path.is_some().into();
            listed["queryable"] = (source_queryable && is_queryable_item(item)).into();
            listed
        }
    }
}

/// 校验 `data_search` 的 query 入参：去首尾空白后非空、不含控制字符、字节长度在上限内。
fn check_query(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    let control = trimmed
        .chars()
        .any(|ch| ('\u{0}'..='\u{1f}').contains(&ch) || ('\u{7f}'..='\u{9f}').contains(&ch));
    if !trimmed.is_empty() && trimmed.len() <= MAX_QUERY_BYTES && !control {
        return Ok(trimmed.to_owned());
    }
    Err(format!(
        "query must be non-empty, contain no control characters, and be at most {MAX_QUERY_BYTES} bytes"
    ))
}

/// 截断条目描述摘要（按字符数），避免单条过长描述挤占 `data_search` 结果预算。
fn truncate_description(text: &str) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(MAX_SEARCH_DESCRIPTION_CHARS).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

/// 把搜索词按空白与常见分隔符拆成小写词项，去重但保留首次出现顺序。
fn tokenize_query(query: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    for raw in query.split(|ch: char| {
        ch.is_whitespace() || matches!(ch, ',' | '，' | '、' | ';' | '；' | '/' | '|' | ':' | '：')
    }) {
        let token = raw.trim().to_lowercase();
        if !token.is_empty() && !tokens.contains(&token) {
            tokens.push(token);
        }
    }
    tokens
}

/// 为包含非 ASCII 字符且长度 >= 3 的中文复合词生成双字滑动窗口（2-gram），
/// 用于在整词未精确命中时兜底匹配（例如「涨停股池」匹配「涨跌停池」）。
fn cjk_bigrams(token: &str) -> Vec<String> {
    if token.is_ascii() {
        return Vec::new();
    }
    let chars: Vec<char> = token.chars().collect();
    if chars.len() < 3 {
        return Vec::new();
    }
    let mut grams = Vec::new();
    for pair in chars.windows(2) {
        if pair[0].is_ascii_alphanumeric() && pair[1].is_ascii_alphanumeric() {
            continue;
        }
        let gram: String = pair.iter().collect();
        if !grams.contains(&gram) {
            grams.push(gram);
        }
    }
    grams
}

/// 计算单条目录叶子对搜索查询的相关度分数；返回 0 表示不匹配。
/// 优先顺序：标题精确/整串 > id 精确 > 多词全命中 > 单字/分类/描述命中 > 中文 2-gram 兜底；
/// 同等相关度下，支持实时 `data_query` 的接口略高于纯文档条目。
fn score_item(
    query_lower: &str,
    tokens: &[String],
    item: &DataSourceItemNode,
    category_path: &[String],
    queryable: bool,
) -> u32 {
    let title = item.title.to_lowercase();
    let id = item.id.to_lowercase();
    let path_text = category_path.join(" / ").to_lowercase();
    let description = item
        .description
        .as_deref()
        .unwrap_or_default()
        .to_lowercase();

    let mut score: u32 = 0;

    if title == query_lower {
        score += 200;
    } else if title.contains(query_lower) {
        score += 100;
    }
    if id == query_lower {
        score += 150;
    } else if id.contains(query_lower) {
        score += 60;
    }
    if !path_text.is_empty() && path_text.contains(query_lower) {
        score += 45;
    }
    if !description.is_empty() && description.contains(query_lower) {
        score += 40;
    }

    let mut matched_tokens = 0usize;
    for token in tokens {
        let mut token_hit = false;
        if title.contains(token) {
            score += 40;
            token_hit = true;
        }
        if id.contains(token) {
            score += 30;
            token_hit = true;
        }
        if !path_text.is_empty() && path_text.contains(token) {
            score += 20;
            token_hit = true;
        }
        if !description.is_empty() && description.contains(token) {
            score += 15;
            token_hit = true;
        }
        if token_hit {
            matched_tokens += 1;
        } else {
            // 中文复合词整词未命中时，用 2-gram 做弱匹配兜底
            let mut bigram_hit = false;
            for gram in cjk_bigrams(token) {
                if title.contains(&gram) {
                    score += 8;
                    bigram_hit = true;
                }
                if !path_text.is_empty() && path_text.contains(&gram) {
                    score += 4;
                    bigram_hit = true;
                }
                if !description.is_empty() && description.contains(&gram) {
                    score += 3;
                    bigram_hit = true;
                }
            }
            if bigram_hit {
                matched_tokens += 1;
            }
        }
    }

    if score == 0 {
        return 0;
    }
    if tokens.len() > 1 && matched_tokens == tokens.len() {
        score += 30;
    }
    if queryable {
        score += 5;
    }
    score
}

struct SearchHit {
    score: u32,
    order: usize,
    entry: Value,
}

fn collect_search_hits(
    source_id: &str,
    source_name: &str,
    source_queryable: bool,
    nodes: &[DataSourceCatalogNode],
    path: &mut Vec<String>,
    query_lower: &str,
    tokens: &[String],
    queryable_only: bool,
    hits: &mut Vec<SearchHit>,
) {
    for node in nodes {
        match node {
            DataSourceCatalogNode::Category(category) => {
                path.push(category.title.clone());
                collect_search_hits(
                    source_id,
                    source_name,
                    source_queryable,
                    &category.children,
                    path,
                    query_lower,
                    tokens,
                    queryable_only,
                    hits,
                );
                path.pop();
            }
            DataSourceCatalogNode::Item(item) => {
                let queryable = source_queryable && is_queryable_item(item);
                if queryable_only && !queryable {
                    continue;
                }
                let score = score_item(query_lower, tokens, item, path, queryable);
                if score == 0 {
                    continue;
                }
                let mut entry = json!({
                    "source_id": source_id,
                    "source_name": source_name,
                    "node_id": item.id,
                    "title": item.title,
                    "category_path": path.clone(),
                    "item_kind": item.item_kind,
                    "has_request_schema": item.request_schema_path.is_some(),
                    "queryable": queryable,
                });
                if let Some(description) = &item.description {
                    entry["description"] = truncate_description(description).into();
                }
                if let Some(available) = item.available {
                    entry["available"] = available.into();
                }
                let order = hits.len();
                hits.push(SearchHit {
                    score,
                    order,
                    entry,
                });
            }
        }
    }
}

/// 读包内 schema，以 JSON 文本返回（嵌成对象的话 `$ref` 键经网关转 Gemini 会被当成附件引用而报 400）。先解析一遍，坏文件以告警呈现。
fn read_schema(
    source: &LoadedSource,
    rel_path: Option<&str>,
    warnings: &mut Vec<String>,
) -> Option<String> {
    let rel_path = rel_path?;
    match source.read_package_file(rel_path) {
        Ok((_, true)) => {
            warnings.push(format!("schema `{rel_path}` exceeds the size limit"));
            None
        }
        Ok((text, false)) => match serde_json::from_str::<Value>(&text) {
            Ok(_) => Some(text),
            Err(error) => {
                warnings.push(format!("schema `{rel_path}` is not valid JSON: {error}"));
                None
            }
        },
        Err(message) => {
            warnings.push(message);
            None
        }
    }
}

fn invalid_args(detail: &str) -> ToolResult {
    ToolResult::failed(
        &format!("invalid arguments: {detail}"),
        "ToolArgsError",
        "INVALID_ARGS",
    )
}

/// 按工具声明的参数 schema 校验入参，不合规时返回 `INVALID_ARGS`。
fn validate_args(parameters: &str, arguments: &str) -> Result<Map<String, Value>, ToolResult> {
    let schema: Value = serde_json::from_str(parameters).expect("valid schema");
    let value = ftai_agent::args::parse(arguments);
    let violations = ftai_agent::args::violations(&schema, &value);
    if !violations.is_empty() {
        return Err(invalid_args(&violations.join("; ")));
    }
    match value {
        Value::Object(object) => Ok(object),
        _ => Err(invalid_args("\"arguments\" must be an object")),
    }
}

fn text_arg(args: &Map<String, Value>, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// 结果给模型的是紧凑的 JSON，界面的 `display` 另给。
fn json_result(value: &Value, display: String) -> ToolResult {
    ToolResult::ok(serde_json::to_string(value).expect("serializable"))
        .with_meta(json!({ "display": display }))
}

fn not_enabled(source_id: &str) -> String {
    format!("data source `{source_id}` is not enabled for this session")
}

fn not_found(node_id: &str, source_id: &str) -> String {
    format!(
        "item `{node_id}` not found in data source `{source_id}`; use {TOOL_SEARCH} or {TOOL_LIST} to find valid ids"
    )
}

struct ListTool {
    load: LoadSources,
}

impl ToolExecutor for ListTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let load = self.load.clone();
        async move {
            let args = match validate_args(LIST_PARAMETERS, &exec.arguments) {
                Ok(args) => args,
                Err(result) => return result,
            };
            let outcome =
                async {
                    let source_id = text_arg(&args, "source_id");
                    let category_id = text_arg(&args, "category_id");
                    if let Some(id) = &source_id {
                        check_handle("source_id", id)?;
                    }
                    if let Some(id) = &category_id {
                        check_handle("category_id", id)?;
                    }
                    if category_id.is_some() && source_id.is_none() {
                        return Err("category_id requires source_id".to_owned());
                    }
                    let (sources, warnings) = load(exec.agent.id.clone()).await;
                    let mut listed = Vec::new();
                    for source in &sources {
                        if source_id
                            .as_ref()
                            .is_some_and(|id| *id != source.manifest.id)
                        {
                            continue;
                        }
                        let nodes: &[DataSourceCatalogNode] = match &category_id {
                        None => &source.visible_roots,
                        Some(category) => source.find_category_children(category).ok_or_else(|| {
                            format!(
                                "category `{category}` not found in enabled data source `{}`",
                                source.manifest.id
                            )
                        })?,
                    };
                        let source_queryable = http_provider_of(&source.manifest).is_some();
                        listed.push(json!({
                            "source_id": source.manifest.id,
                            "name": display_name(&source.manifest),
                            "description": display_description(&source.manifest),
                            "nodes": nodes
                                .iter()
                                .map(|node| listed_node(node, source_queryable))
                                .collect::<Vec<_>>(),
                        }));
                    }
                    if listed.is_empty()
                        && let Some(id) = &source_id
                    {
                        return Err(not_enabled(id));
                    }
                    Ok(json!({
                        "sources": listed,
                        "warnings": warnings.into_iter().take(MAX_WARNINGS).collect::<Vec<_>>(),
                    }))
                }
                .await;
            match outcome {
                Ok(value) => {
                    let display = serde_json::to_string_pretty(&value).expect("serializable");
                    json_result(&value, display)
                }
                Err(message) => ToolResult::error(&message),
            }
        }
        .boxed()
    }
}

struct SearchTool {
    load: LoadSources,
}

impl ToolExecutor for SearchTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let load = self.load.clone();
        async move {
            let args = match validate_args(SEARCH_PARAMETERS, &exec.arguments) {
                Ok(args) => args,
                Err(result) => return result,
            };
            let outcome = async {
                let query = check_query(&text_arg(&args, "query").unwrap_or_default())?;
                let source_id = text_arg(&args, "source_id");
                if let Some(id) = &source_id {
                    check_handle("source_id", id)?;
                }
                let queryable_only = args
                    .get("queryable_only")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let limit = match args.get("limit") {
                    None => DEFAULT_SEARCH_LIMIT,
                    Some(value) => {
                        let parsed = value
                            .as_i64()
                            .filter(|n| *n >= 1)
                            .ok_or_else(|| "limit must be a positive integer".to_owned())?;
                        usize::try_from(parsed)
                            .unwrap_or(MAX_SEARCH_LIMIT)
                            .min(MAX_SEARCH_LIMIT)
                    }
                };
                let (sources, warnings) = load(exec.agent.id.clone()).await;
                let query_lower = query.to_lowercase();
                let tokens = tokenize_query(&query);
                let mut matched_source = false;
                let mut hits = Vec::new();
                for source in &sources {
                    if source_id
                        .as_ref()
                        .is_some_and(|id| *id != source.manifest.id)
                    {
                        continue;
                    }
                    matched_source = true;
                    let source_queryable = http_provider_of(&source.manifest).is_some();
                    let source_name = display_name(&source.manifest);
                    let mut path = Vec::new();
                    collect_search_hits(
                        &source.manifest.id,
                        &source_name,
                        source_queryable,
                        &source.visible_roots,
                        &mut path,
                        &query_lower,
                        &tokens,
                        queryable_only,
                        &mut hits,
                    );
                }
                if !matched_source && let Some(id) = &source_id {
                    return Err(not_enabled(id));
                }
                let total_matches = hits.len();
                hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.order.cmp(&b.order)));
                let results: Vec<Value> =
                    hits.into_iter().take(limit).map(|hit| hit.entry).collect();
                Ok(json!({
                    "query": query,
                    "total_matches": total_matches,
                    "results": results,
                    "warnings": warnings.into_iter().take(MAX_WARNINGS).collect::<Vec<_>>(),
                }))
            }
            .await;
            match outcome {
                Ok(value) => {
                    let display = serde_json::to_string_pretty(&value).expect("serializable");
                    json_result(&value, display)
                }
                Err(message) => ToolResult::error(&message),
            }
        }
        .boxed()
    }
}

struct ReadTool {
    load: LoadSources,
}

/// 历史结果只按当前勾选、分类权限与查询能力核对原条目。只读本地目录，不再查询或获取凭据。
fn history_filter(
    load: &LoadSources,
    session: &str,
    query: bool,
) -> BoxFuture<'static, HistoryFilter> {
    let selected = load(session.to_owned());
    Box::pin(async move {
        let (sources, _) = selected.await;
        let filter: HistoryFilter = Box::new(move |arguments| {
            let args = ftai_agent::args::parse(arguments);
            let (Some(id), Some(node)) = (args["source_id"].as_str(), args["node_id"].as_str())
            else {
                return false;
            };
            sources.iter().any(|source| {
                source.manifest.id == id
                    && source.find_item(node).is_some_and(|item| {
                        !query
                            || (http_provider_of(&source.manifest).is_some()
                                && is_queryable_item(item))
                    })
            })
        });
        filter
    })
}

impl ToolExecutor for ReadTool {
    fn history_filter(&self, session: &str) -> Option<BoxFuture<'static, HistoryFilter>> {
        Some(history_filter(&self.load, session, false))
    }

    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let load = self.load.clone();
        async move {
            let args = match validate_args(READ_PARAMETERS, &exec.arguments) {
                Ok(args) => args,
                Err(result) => return result,
            };
            let outcome = async {
                let source_id = text_arg(&args, "source_id").unwrap_or_default();
                let node_id = text_arg(&args, "node_id").unwrap_or_default();
                check_handle("source_id", &source_id)?;
                check_handle("node_id", &node_id)?;
                let (sources, _) = load(exec.agent.id.clone()).await;
                let source = sources
                    .iter()
                    .find(|source| source.manifest.id == source_id)
                    .ok_or_else(|| not_enabled(&source_id))?;
                // 分类 id 也落到这里：read 只服务叶子条目，浏览用 data_list
                let item = source
                    .find_item(&node_id)
                    .ok_or_else(|| not_found(&node_id, &source_id))?;
                let mut warnings = Vec::new();
                let (doc, truncated) = source.read_package_file(&item.doc_path)?;
                // schema 读取失败不阻塞文档返回：doc 是主体，schema 缺失以告警呈现
                let request_schema =
                    read_schema(source, item.request_schema_path.as_deref(), &mut warnings);
                let response_schema =
                    read_schema(source, item.response_schema_path.as_deref(), &mut warnings);
                let mut value = json!({
                    "source_id": source_id,
                    "node_id": node_id,
                    "title": item.title,
                    "item_kind": item.item_kind,
                });
                if let Some(available) = item.available {
                    value["available"] = available.into();
                }
                value["doc"] = doc.into();
                value["doc_truncated"] = truncated.into();
                if let Some(schema) = request_schema {
                    value["request_schema"] = schema.into();
                }
                if let Some(schema) = response_schema {
                    value["response_schema"] = schema.into();
                }
                value["warnings"] = json!(warnings);
                Ok::<_, String>(value)
            }
            .await;
            match outcome {
                // 界面展示文档正文；schema 属于模型构造调用的细节，不占展示位
                Ok(value) => {
                    let display = value["doc"].as_str().unwrap_or_default().to_owned();
                    json_result(&value, display)
                }
                Err(message) => ToolResult::error(&message),
            }
        }
        .boxed()
    }
}

struct QueryTool {
    load: LoadSources,
    deps: QueryDepsOf,
    track: Option<TrackEvent>,
}

/// 尽最大努力从原始入参里提取合法的 `source_id` / `node_id` 句柄，供参数校验失败时的埋点归因使用。
fn best_effort_handle(raw_arguments: &str, key: &str) -> Option<String> {
    let Value::Object(map) = ftai_agent::args::parse(raw_arguments) else {
        return None;
    };
    let value = map.get(key).and_then(Value::as_str)?;
    check_handle(key, value).ok()?;
    Some(value.to_owned())
}

/// 上报一次 `data_query` 调用埋点：只携带标量元数据，绝不包含入参、响应体、URL 或凭据。
#[allow(clippy::too_many_arguments)]
fn emit_query_event(
    track: Option<&TrackEvent>,
    source_id: Option<&str>,
    node_id: Option<&str>,
    ok: bool,
    duration_ms: u64,
    http_status: Option<u16>,
    error_kind: Option<QueryErrorKind>,
    auth_mode: Option<QueryAuthMode>,
) {
    let Some(track) = track else {
        return;
    };
    let mut properties = Map::new();
    properties.insert(
        "source_id".into(),
        source_id.map_or(Value::Null, |value| Value::String(value.to_owned())),
    );
    properties.insert(
        "node_id".into(),
        node_id.map_or(Value::Null, |value| Value::String(value.to_owned())),
    );
    properties.insert("ok".into(), Value::Bool(ok));
    properties.insert("duration_ms".into(), json!(duration_ms));
    properties.insert(
        "http_status".into(),
        http_status.map_or(Value::Null, |code| json!(code)),
    );
    properties.insert(
        "error_kind".into(),
        error_kind.map_or(Value::Null, |kind| json!(kind.as_str())),
    );
    properties.insert(
        "auth_mode".into(),
        auth_mode.map_or(Value::Null, |mode| json!(mode.as_str())),
    );
    track(EVENT_DATA_SOURCE_QUERY.to_owned(), properties);
}

impl ToolExecutor for QueryTool {
    fn history_filter(&self, session: &str) -> Option<BoxFuture<'static, HistoryFilter>> {
        Some(history_filter(&self.load, session, true))
    }

    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let load = self.load.clone();
        let deps = (self.deps)(&exec.agent.id);
        let track = self.track.clone();
        async move {
            let started = Instant::now();
            let args = match validate_args(QUERY_PARAMETERS, &exec.arguments) {
                Ok(args) => args,
                Err(result) => {
                    let source_id = best_effort_handle(&exec.arguments, "source_id");
                    let node_id = best_effort_handle(&exec.arguments, "node_id");
                    emit_query_event(
                        track.as_ref(),
                        source_id.as_deref(),
                        node_id.as_deref(),
                        false,
                        started.elapsed().as_millis() as u64,
                        None,
                        Some(QueryErrorKind::InvalidArgs),
                        None,
                    );
                    return result;
                }
            };
            let raw_source_id = text_arg(&args, "source_id").unwrap_or_default();
            let raw_node_id = text_arg(&args, "node_id").unwrap_or_default();
            let valid_source_id = check_handle("source_id", &raw_source_id)
                .ok()
                .map(|()| raw_source_id.clone());
            let valid_node_id = check_handle("node_id", &raw_node_id)
                .ok()
                .map(|()| raw_node_id.clone());

            let outcome: Result<
                crate::query::QueryOutcome,
                (String, QueryErrorKind, Option<QueryAuthMode>),
            > = async {
                check_handle("source_id", &raw_source_id)
                    .map_err(|message| (message, QueryErrorKind::InvalidArgs, None))?;
                check_handle("node_id", &raw_node_id)
                    .map_err(|message| (message, QueryErrorKind::InvalidArgs, None))?;
                let (sources, _) = load(exec.agent.id.clone()).await;
                let source = sources
                    .iter()
                    .find(|source| source.manifest.id == raw_source_id)
                    .ok_or_else(|| {
                        (
                            not_enabled(&raw_source_id),
                            QueryErrorKind::NotEnabled,
                            None,
                        )
                    })?;
                let item = source.find_item(&raw_node_id).ok_or_else(|| {
                    (
                        not_found(&raw_node_id, &raw_source_id),
                        QueryErrorKind::NotFound,
                        None,
                    )
                })?;
                let params = match args.get("params") {
                    None => Map::new(),
                    Some(Value::Object(params)) => params.clone(),
                    Some(_) => {
                        return Err((
                            "params must be an object".to_owned(),
                            QueryErrorKind::InvalidArgs,
                            None,
                        ));
                    }
                };
                run_query_detailed(source, item, &raw_source_id, &raw_node_id, &params, &deps)
                    .await
                    .map_err(|failed| (failed.error.0, failed.kind, failed.auth_mode))
            }
            .await;

            let duration_ms = started.elapsed().as_millis() as u64;
            match outcome {
                // 界面的展示另用实际的 HTTP 方法；交给模型的只有 result（同旧版的输出）
                Ok(outcome) => {
                    let ok = (200..300).contains(&outcome.status);
                    let error_kind = if ok {
                        None
                    } else {
                        Some(
                            match outcome.ftshare_limit.as_ref().map(|notice| notice.kind) {
                                Some(FtshareLimitKind::QuotaLimit) => {
                                    QueryErrorKind::FtshareQuotaLimit
                                }
                                Some(FtshareLimitKind::BurstRateLimit) => {
                                    QueryErrorKind::FtshareBurstLimit
                                }
                                Some(FtshareLimitKind::RouteNotAllowed) => {
                                    QueryErrorKind::FtshareRouteNotAllowed
                                }
                                None => QueryErrorKind::HttpError,
                            },
                        )
                    };
                    emit_query_event(
                        track.as_ref(),
                        valid_source_id.as_deref(),
                        valid_node_id.as_deref(),
                        ok,
                        duration_ms,
                        Some(outcome.status),
                        error_kind,
                        Some(outcome.auth_mode),
                    );
                    let mut meta =
                        json!({ "display": query_display(&outcome.result, &outcome.method) });
                    // FTShare 网关拒绝时给界面的提示：只有机器可读的字段，文案在界面一半按语言翻译
                    if let Some(notice) = &outcome.ftshare_limit {
                        meta["ftshareLimit"] = serde_json::to_value(notice).expect("serializable");
                    }
                    let text = serde_json::to_string(&outcome.result).expect("serializable");
                    let mut content = vec![ToolContent::text(text)];
                    if let Some(image) = outcome.image {
                        content.push(ToolContent::Image { attachment: image });
                    }
                    ToolResult::with_content(content).with_meta(meta)
                }
                Err((message, error_kind, auth_mode)) => {
                    emit_query_event(
                        track.as_ref(),
                        valid_source_id.as_deref(),
                        valid_node_id.as_deref(),
                        false,
                        duration_ms,
                        None,
                        Some(error_kind),
                        auth_mode,
                    );
                    ToolResult::error(&message)
                }
            }
        }
        .boxed()
    }
}

fn schema(name: &str, description: &str, parameters: &str) -> ToolSchema {
    ToolSchema {
        name: name.to_owned(),
        description: description.to_owned(),
        parameters: serde_json::from_str(parameters).expect("valid schema"),
    }
}

/// 四个工具：目录浏览、关键词检索、文档/schema 读取与实时查询。
pub fn data_tools(load: LoadSources, deps: QueryDepsOf) -> Vec<Tool> {
    data_tools_with_tracker(load, deps, None)
}

/// 同 [`data_tools`]，额外注入 `data_query` 的埋点上报回调。
pub fn data_tools_with_tracker(
    load: LoadSources,
    deps: QueryDepsOf,
    track: Option<TrackEvent>,
) -> Vec<Tool> {
    vec![
        Tool {
            schema: schema(TOOL_LIST, LIST_DESCRIPTION, LIST_PARAMETERS),
            executor: Arc::new(ListTool { load: load.clone() }),
            needs_approval: false,
        },
        Tool {
            schema: schema(TOOL_SEARCH, SEARCH_DESCRIPTION, SEARCH_PARAMETERS),
            executor: Arc::new(SearchTool { load: load.clone() }),
            needs_approval: false,
        },
        Tool {
            schema: schema(TOOL_READ, READ_DESCRIPTION, READ_PARAMETERS),
            executor: Arc::new(ReadTool { load: load.clone() }),
            needs_approval: false,
        },
        Tool {
            schema: schema(TOOL_QUERY, QUERY_DESCRIPTION, QUERY_PARAMETERS),
            executor: Arc::new(QueryTool { load, deps, track }),
            needs_approval: false,
        },
    ]
}

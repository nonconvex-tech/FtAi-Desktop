//! 在 htmd 上补齐 0.12 那套 turndown 配置里与它不同的规则：@joplin/turndown-plugin-gfm 的表格、删除线、任务列表与高亮
//! 代码块，0.12 的 `tool-web` 改写的单元格与行（不展开合并单元格），turndown 的 `_` 强调与「没有 href 的 a 不是链接」。
//! 只改结构；空白与转义上的差异不追。

use std::rc::Rc;

use htmd::Element;
use htmd::element_handler::{HandlerResult, Handlers};
use markup5ever_rcdom::{Handle, Node, NodeData, SerializableHandle};

fn tag(node: &Node) -> Option<&str> {
    match &node.data {
        NodeData::Element { name, .. } => Some(name.local.as_ref()),
        _ => None,
    }
}

fn attr(node: &Node, name: &str) -> Option<String> {
    match &node.data {
        NodeData::Element { attrs, .. } => attrs
            .borrow()
            .iter()
            .find(|attribute| attribute.name.local.as_ref() == name)
            .map(|attribute| attribute.value.to_string()),
        _ => None,
    }
}

fn parent(node: &Node) -> Option<Handle> {
    let weak = node.parent.take();
    let parent = weak.as_ref().and_then(|weak| weak.upgrade());
    node.parent.set(weak);
    parent
}

fn element_children(node: &Node) -> Vec<Handle> {
    node.children
        .borrow()
        .iter()
        .filter(|child| tag(child).is_some())
        .cloned()
        .collect()
}

fn text_content(node: &Node, out: &mut String) {
    match &node.data {
        NodeData::Text { contents } => out.push_str(&contents.borrow()),
        _ => {
            for child in node.children.borrow().iter() {
                text_content(child, out);
            }
        }
    }
}

/// 子孙里有这些元素（不含自己）。
fn contains(node: &Node, tags: &[&str]) -> bool {
    node.children
        .borrow()
        .iter()
        .any(|child| tag(child).is_some_and(|name| tags.contains(&name)) || contains(child, tags))
}

/// 前后的空白挪到标记外面；只有空白时整个不要（turndown 把空白元素当作空）。
fn wrap(content: &str, marker: &str) -> Option<HandlerResult> {
    let rest = content.trim_start();
    let lead = &content[..content.len() - rest.len()];
    let core = rest.trim_end();
    let trail = &rest[core.len()..];
    if core.is_empty() {
        return None;
    }
    Some(format!("{lead}{marker}{core}{marker}{trail}").into())
}

/// `<em>`、`<i>`：turndown 默认的 `_`。
pub fn emphasis(handlers: &dyn Handlers, element: Element) -> Option<HandlerResult> {
    wrap(&handlers.walk_children(element.node).content, "_")
}

/// `<del>`、`<s>`、`<strike>`：gfm 的删除线。
pub fn strikethrough(handlers: &dyn Handlers, element: Element) -> Option<HandlerResult> {
    wrap(&handlers.walk_children(element.node).content, "~~")
}

/// `<a>`：href 为空时不是链接，只留文字（turndown 的 inlineLink 只认非空的 href）。
pub fn anchor(handlers: &dyn Handlers, element: Element) -> Option<HandlerResult> {
    if attr(element.node, "href").is_some_and(|href| href.is_empty()) {
        return Some(handlers.walk_children(element.node));
    }
    handlers.fallback(element)
}

/// turndown 的空白节点：没有文字，也没有空元素（图片、换行等）与「空着也有意义」的元素。
fn is_blank(node: &Node) -> bool {
    const VOID: &[&str] = &[
        "area", "base", "br", "col", "command", "embed", "hr", "img", "input", "keygen", "link",
        "meta", "param", "source", "track", "wbr",
    ];
    const MEANINGFUL: &[&str] = &[
        "a", "table", "thead", "tbody", "tfoot", "th", "td", "iframe", "script", "audio", "video",
    ];
    let mut text = String::new();
    text_content(node, &mut text);
    text.trim().is_empty() && !contains(node, VOID) && !contains(node, MEANINGFUL)
}

/// 空白的列表项不出 `-`（turndown 把空白节点换成空行）。
pub fn list_item(handlers: &dyn Handlers, element: Element) -> Option<HandlerResult> {
    if is_blank(element.node) {
        return None;
    }
    handlers.fallback(element)
}

/// 列表项里的复选框：gfm 的任务列表。
pub fn checkbox(_handlers: &dyn Handlers, element: Element) -> Option<HandlerResult> {
    let node = element.node;
    if !attr(node, "type").is_some_and(|kind| kind.eq_ignore_ascii_case("checkbox")) {
        return None;
    }
    let parent = parent(node)?;
    let in_item = match tag(&parent) {
        Some("li") => true,
        Some("label" | "span") => parent_is(&parent, "li"),
        _ => false,
    };
    if !in_item {
        return None;
    }
    Some(
        if attr(node, "checked").is_some() {
            "[x] "
        } else {
            "[ ] "
        }
        .into(),
    )
}

fn parent_is(node: &Node, name: &str) -> bool {
    parent(node).is_some_and(|parent| tag(&parent) == Some(name))
}

/// `<div class="highlight-source-xxx"><pre>`：gfm 的高亮代码块，带上语言。
pub fn highlighted_code_block(handlers: &dyn Handlers, element: Element) -> Option<HandlerResult> {
    let node = element.node;
    let language = attr(node, "class").and_then(|class| {
        class.split_whitespace().find_map(|name| {
            let rest = name
                .find("highlight-text-")
                .map(|at| &name[at + "highlight-text-".len()..])
                .or_else(|| {
                    name.find("highlight-source-")
                        .map(|at| &name[at + "highlight-source-".len()..])
                })?;
            let language: String = rest
                .chars()
                .take_while(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
                .collect();
            (!language.is_empty()).then_some(language)
        })
    });
    let first = node
        .children
        .borrow()
        .iter()
        .find(|child| !matches!(&child.data, NodeData::Text { contents } if contents.borrow().trim().is_empty()))
        .cloned();
    match (language, first) {
        (Some(language), Some(pre)) if tag(&pre) == Some("pre") => {
            let mut code = String::new();
            text_content(&pre, &mut code);
            Some(format!("\n\n```{language}\n{code}\n```\n\n").into())
        }
        _ => handlers.fallback(element),
    }
}

// ── 表格 ─────────────────────────────────────────────────────────────────────

/// `table.rows` 的顺序：thead 的行、table 与 tbody 的行、tfoot 的行。
fn rows(table: &Node) -> Vec<Handle> {
    let (mut head, mut body, mut foot) = (Vec::new(), Vec::new(), Vec::new());
    for child in element_children(table) {
        match tag(&child) {
            Some("tr") => body.push(child),
            Some(section @ ("thead" | "tbody" | "tfoot")) => {
                let list = match section {
                    "thead" => &mut head,
                    "tbody" => &mut body,
                    _ => &mut foot,
                };
                list.extend(
                    element_children(&child)
                        .into_iter()
                        .filter(|row| tag(row) == Some("tr")),
                );
            }
            _ => {}
        }
    }
    head.extend(body);
    head.extend(foot);
    head
}

fn cells(row: &Node) -> Vec<Handle> {
    element_children(row)
        .into_iter()
        .filter(|cell| matches!(tag(cell), Some("td" | "th")))
        .collect()
}

/// 单元格的对齐：`align` 属性或样式里的 `text-align`。
fn alignment(cell: &Node) -> String {
    if let Some(align) = attr(cell, "align").filter(|align| !align.is_empty()) {
        return align.to_ascii_lowercase();
    }
    attr(cell, "style")
        .and_then(|style| {
            style.split(';').find_map(|declaration| {
                let (property, value) = declaration.split_once(':')?;
                (property.trim().eq_ignore_ascii_case("text-align"))
                    .then(|| value.trim().to_ascii_lowercase())
            })
        })
        .unwrap_or_default()
}

fn border(alignment: &str) -> &'static str {
    match alignment {
        "left" => ":---",
        "right" => "---:",
        "center" => ":---:",
        _ => "---",
    }
}

/// 一个单元格（0.12 的 renderTableCell）：不按 colspan 展开。
fn render_cell(content: &str, index: usize) -> String {
    let filtered = content.trim().replace("\n\r", "<br>").replace('\n', "<br>");
    let mut escaped = String::with_capacity(filtered.len());
    let mut in_pipes = false;
    for ch in filtered.chars() {
        if ch == '|' {
            if !in_pipes {
                escaped.push_str("\\|");
            }
            in_pipes = true;
        } else {
            in_pipes = false;
            escaped.push(ch);
        }
    }
    let prefix = if index == 0 { "| " } else { " " };
    format!("{prefix}{escaped:<3} |")
}

/// 一行（0.12 的 tableRowWithoutSpanExpansion）：表头行（在 thead 里或是第一行，且全是 th）下面跟分隔行。
fn render_row(handlers: &dyn Handlers, row: &Handle, first_row: Option<&Handle>) -> String {
    let cells = cells(row);
    let content: String = cells
        .iter()
        .enumerate()
        .map(|(index, cell)| render_cell(&handlers.walk_children(cell).content, index))
        .collect();
    let in_head = parent(row).is_some_and(|section| tag(&section) == Some("thead"));
    let first = first_row.is_some_and(|first| Rc::ptr_eq(first, row));
    let heading = (in_head || first) && cells.iter().all(|cell| tag(cell) == Some("th"));
    let separator: String = if heading {
        cells
            .iter()
            .enumerate()
            .map(|(index, cell)| render_cell(border(&alignment(cell)), index))
            .collect()
    } else {
        String::new()
    };
    if separator.is_empty() {
        format!("\n{content}")
    } else {
        format!("\n{content}\n{separator}")
    }
}

fn outer_html(node: &Handle) -> String {
    let mut out = Vec::new();
    let serializable: SerializableHandle = node.clone().into();
    let _ = html5ever::serialize(
        &mut out,
        &serializable,
        html5ever::serialize::SerializeOpts {
            traversal_scope: html5ever::serialize::TraversalScope::IncludeNode,
            ..Default::default()
        },
    );
    String::from_utf8_lossy(&out).into_owned()
}

/// gfm 的列数：各行子节点数的最大值。
fn column_count(rows: &[Handle]) -> usize {
    rows.iter().map(|row| cells(row).len()).max().unwrap_or(0)
}

/// gfm 按多数决定一列的对齐。
fn column_alignment(rows: &[Handle], column: usize) -> String {
    let mut votes: Vec<(String, usize)> = vec![(String::new(), 0)];
    let mut chosen = String::new();
    for row in rows {
        let Some(cell) = cells(row).get(column).cloned() else {
            continue;
        };
        let alignment = alignment(&cell);
        let count = match votes.iter_mut().find(|(name, _)| *name == alignment) {
            Some((_, count)) => {
                *count += 1;
                *count
            }
            None => {
                votes.push((alignment.clone(), 1));
                1
            }
        };
        let current = votes
            .iter()
            .find(|(name, _)| *name == chosen)
            .map_or(0, |(_, count)| *count);
        if count > current {
            chosen = alignment;
        }
    }
    chosen
}

/// `<table>`：含列表、标题、分隔线或引用块的表格原样保留成 HTML（gfm 的 tableShouldBeHtml）；只有一个单元格或嵌套了
/// 表格的只留各行（tableShouldBeSkipped）；其余转成 GFM 表格，没有表头行时补一行空表头，标题放在表格前面。
pub fn table(handlers: &dyn Handlers, element: Element) -> Option<HandlerResult> {
    let node = element.node;
    if contains(
        node,
        &[
            "ul",
            "ol",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "hr",
            "blockquote",
        ],
    ) {
        return Some(
            format!(
                "\n\n<div class=\"joplin-table-wrapper\">{}</div>\n\n",
                outer_html(node)
            )
            .into(),
        );
    }
    let rows = rows(node);
    let content: String = rows
        .iter()
        .map(|row| render_row(handlers, row, rows.first()))
        .collect();
    let single_cell = rows.len() == 1 && element_children(&rows[0]).len() <= 1;
    if single_cell || contains(node, &["table"]) {
        return Some(content.into());
    }
    let mut collapsed = String::with_capacity(content.len());
    for ch in content.chars() {
        if ch == '\n' && collapsed.ends_with('\n') {
            continue;
        }
        collapsed.push(ch);
    }
    let second_line = collapsed.trim().split('\n').nth(1).unwrap_or_default();
    let second_is_divider = second_line.contains("| ---") || second_line.contains("| :---");
    let columns = column_count(&rows);
    let mut header = String::new();
    if columns > 0 && !second_is_divider {
        header.push('|');
        header.push_str(&"     |".repeat(columns));
        header.push_str("\n|");
        for column in 0..columns {
            header.push_str(&format!(" {} |", border(&column_alignment(&rows, column))));
        }
    }
    let caption = first_caption(node)
        .map(|caption| {
            let mut text = String::new();
            text_content(&caption, &mut text);
            text
        })
        .filter(|text| !text.is_empty())
        .map(|text| format!("{text}\n\n"))
        .unwrap_or_default();
    let table = format!("{header}{collapsed}");
    Some(format!("\n\n{caption}{}\n\n", table.trim_start()).into())
}

fn first_caption(node: &Node) -> Option<Handle> {
    for child in node.children.borrow().iter() {
        if tag(child) == Some("caption") {
            return Some(child.clone());
        }
        if let Some(found) = first_caption(child) {
            return Some(found);
        }
    }
    None
}

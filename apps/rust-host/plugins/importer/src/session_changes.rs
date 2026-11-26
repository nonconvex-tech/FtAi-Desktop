//! 每轮改动（同 0.12 导入器的 `session-changes.ts`）：旧版助手消息上的改动摘要（还原出的 `turnChanges`）写成新版
//! workspace-changes 的记录，两侧内容先存成它的整文件副本（`WorkspaceChanges::save_content`），日志里写位置（[`crate::session_log`]）。
//!
//! 新界面的对比由两侧全文算出，旧版却只留下每个文件的 diff（不超过 64KB，更大的只标 tooLarge）和轮次结束时的文件快照（只有改后
//! 一侧，只在 `local-changes.json` 里有），所以按 diff 还原两侧：
//! - 新增：改前没有文件，改后是 diff 的 `+` 行；删除反过来，改前是 `-` 行，改后没有文件；
//! - 修改：在改后的快照上反向应用 diff 得到改前。没有快照、快照与 diff 对不上（之后又被改过）、diff 不是逐行的，两侧都标为还原
//!   不出，界面显示对比不可用；
//! - 二进制的、diff 太大没留下的，同新版的记录标出，界面直接提示，不读内容。
//!
//! 文件列表、顺序与行数照旧摘要（旧界面显示的就是它们）。路径按新版记录的写法：工作目录内的换成相对路径（旧版逐次记录里是绝对
//! 路径），两边界面显示的一样。副本按内容寻址，重跑存同样的内容得到同样的位置。

use std::collections::HashMap;

use ftai_plugin_workspace_changes::WorkspaceChanges;
use serde_json::{Map, Value, json};

use crate::errors::ImportError;
use crate::legacy::js::{self, number, str_of, truthy};
use crate::legacy::path_uri::{is_absolute_native, relative_inside, resolve_native_from};

/// 还原出的一侧：没有文件、全文，或还原不出。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Side {
    Absent,
    Text(String),
    Unavailable,
}

/// 一个文件的两侧，与要在记录里标出的二进制、超限。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileSides {
    pub before: Side,
    pub after: Side,
    pub binary: bool,
    pub oversized: bool,
}

impl FileSides {
    fn unavailable() -> FileSides {
        FileSides {
            before: Side::Unavailable,
            after: Side::Unavailable,
            binary: false,
            oversized: false,
        }
    }
}

/// diff 里文件末尾没有换行的标记。
const NO_NEWLINE: &str = "\\ No newline at end of file";

#[derive(Debug, Clone)]
struct Hunk {
    /// 改后一侧的起始行（从 1 起；改后为空时是 0）。
    new_start: usize,
    /// 带前缀（` `、`+`、`-`、`\`）的行。
    lines: Vec<String>,
}

/// 一个文件的 diff：逐行的块、是不是二进制、有没有 unified 结构（新增与删除的逐次记录里 diff 可能就是全文）。
struct ParsedDiff {
    hunks: Vec<Hunk>,
    binary: bool,
    unified: bool,
}

/// 块头 `@@ -<旧起>[,<行数>] +<新起>[,<行数>] @@` 里改后一侧的起始行。
fn hunk_start(line: &str) -> Option<usize> {
    let rest = line.strip_prefix("@@ -")?;
    let range = |text: &str| -> Option<usize> {
        let (start, count) = text
            .split_once(',')
            .map_or((text, None), |(start, count)| (start, Some(count)));
        let digits =
            |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
        (digits(start) && count.is_none_or(digits))
            .then(|| start.parse().ok())
            .flatten()
    };
    let (old, rest) = rest.split_once(" +")?;
    range(old)?;
    let (new, _) = rest.split_once(" @@")?;
    range(new)
}

/// 拆一个文件的 diff。块之外的行（`diff --git`、`---`、`+++`、模式变化等）不要。
fn parse_file_diff(diff: &str) -> ParsedDiff {
    let mut lines: Vec<&str> = diff.split('\n').collect();
    // 末尾的换行拆出的空串不是一行
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let mut parsed = ParsedDiff {
        hunks: Vec::new(),
        binary: false,
        unified: false,
    };
    for line in lines {
        if let Some(new_start) = hunk_start(line) {
            parsed.hunks.push(Hunk {
                new_start,
                lines: Vec::new(),
            });
            parsed.unified = true;
            continue;
        }
        if line.starts_with("diff --git ") || line.starts_with("--- ") || line.starts_with("+++ ") {
            parsed.unified = true;
            continue;
        }
        if line.starts_with("Binary files ") || line == "GIT binary patch" {
            parsed.binary = true;
            continue;
        }
        // 有的工具去掉了空上下文行的前导空格：块内的空行按空的上下文行算
        if let Some(hunk) = parsed.hunks.last_mut() {
            hunk.lines.push(if line.is_empty() {
                " ".into()
            } else {
                line.to_owned()
            });
        }
    }
    parsed
}

/// 行的前缀与正文。
fn split_prefix(line: &str) -> (Option<char>, &str) {
    let mut chars = line.chars();
    let prefix = chars.next();
    (prefix, chars.as_str())
}

/// 一侧的全文：块里属于这一侧的行（上下文与 `+` 或 `-`）连起来。新增与删除的文件只有一个覆盖全文的块。最后一行之后跟着「没有
/// 换行」标记的，这一侧末尾不加换行。
fn side_of(hunks: &[Hunk], marker: char) -> String {
    let mut lines: Vec<&str> = Vec::new();
    let mut newline = true;
    for hunk in hunks {
        let mut previous = None;
        for line in &hunk.lines {
            if line == NO_NEWLINE {
                if previous == Some(' ') || previous == Some(marker) {
                    newline = false;
                }
                continue;
            }
            let (prefix, body) = split_prefix(line);
            previous = prefix;
            if prefix == Some(' ') || prefix == Some(marker) {
                lines.push(body);
            }
        }
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!("{}{}", lines.join("\n"), if newline { "\n" } else { "" })
    }
}

/// 在改后的全文上反向应用 diff，得到改前的全文。每个块的上下文与 `+` 行都要与改后的对应行逐字相同，否则对不上（None）。
fn reverse_apply(after: &str, hunks: &[Hunk]) -> Option<String> {
    let after_newline = after.ends_with('\n');
    let after_lines: Vec<&str> = if after.is_empty() {
        Vec::new()
    } else {
        after
            .strip_suffix('\n')
            .unwrap_or(after)
            .split('\n')
            .collect()
    };
    let mut before: Vec<&str> = Vec::new();
    let mut position = 0;
    // diff 标出改前、改后的最后一行没有换行（标记跟在那一侧的最后一行之后）
    let (mut before_marked, mut after_marked) = (false, false);
    for hunk in hunks {
        let start = hunk.new_start.saturating_sub(1);
        if start < position || start > after_lines.len() {
            return None;
        }
        before.extend_from_slice(&after_lines[position..start]);
        position = start;
        let mut previous = None;
        for line in &hunk.lines {
            if line == NO_NEWLINE {
                if matches!(previous, Some('-' | ' ')) {
                    before_marked = true;
                }
                if matches!(previous, Some('+' | ' ')) {
                    after_marked = true;
                }
                continue;
            }
            let (prefix, body) = split_prefix(line);
            previous = prefix;
            match prefix {
                Some(' ' | '+') => {
                    if after_lines.get(position) != Some(&body) {
                        return None;
                    }
                    position += 1;
                }
                Some('-') => {}
                _ => return None,
            }
            if matches!(prefix, Some(' ' | '-')) {
                before.push(body);
            }
        }
    }
    // 块碰到了文件末尾：两侧末尾有没有换行由标记决定，快照的要与 diff 说的一致；没碰到时尾部原样，与改后相同
    let reached_end = position == after_lines.len();
    let mismatch = if reached_end {
        !after_lines.is_empty() && after_marked == after_newline
    } else {
        after_marked || before_marked
    };
    if mismatch {
        return None;
    }
    before.extend_from_slice(&after_lines[position..]);
    let before_newline = if reached_end {
        !before_marked
    } else {
        after_newline
    };
    Some(if before.is_empty() {
        String::new()
    } else {
        format!(
            "{}{}",
            before.join("\n"),
            if before_newline { "\n" } else { "" }
        )
    })
}

/// 还原一个文件的两侧。`after` 是这个文件在这一轮结束时的快照全文（修改的文件用得到）。
pub fn file_sides(file: &Value, after: Option<&str>) -> FileSides {
    if file.get("tooLarge") == Some(&Value::Bool(true)) {
        return FileSides {
            oversized: true,
            ..FileSides::unavailable()
        };
    }
    let diff = match str_of(file, "diff") {
        Some(diff) if !diff.is_empty() => diff,
        _ => return FileSides::unavailable(),
    };
    let parsed = parse_file_diff(diff);
    if parsed.binary {
        return FileSides {
            binary: true,
            ..FileSides::unavailable()
        };
    }
    let text = |marker| {
        if parsed.unified {
            side_of(&parsed.hunks, marker)
        } else {
            diff.to_owned()
        }
    };
    match str_of(file, "kind") {
        Some("add") => FileSides {
            before: Side::Absent,
            after: Side::Text(text('+')),
            binary: false,
            oversized: false,
        },
        Some("delete") => FileSides {
            before: Side::Text(text('-')),
            after: Side::Absent,
            binary: false,
            oversized: false,
        },
        _ => {
            let before = after
                .filter(|_| !parsed.hunks.is_empty())
                .and_then(|after| reverse_apply(after, &parsed.hunks));
            match (after, before) {
                (Some(after), Some(before)) => FileSides {
                    before: Side::Text(before),
                    after: Side::Text(after.to_owned()),
                    binary: false,
                    oversized: false,
                },
                _ => FileSides::unavailable(),
            }
        }
    }
}

/// 旧摘要里的文件在这一轮结束时的快照：快照的路径是绝对路径或相对工作目录的路径。
fn snapshot_of<'a>(snapshots: &[&'a Value], cwd: &str, path: &str) -> Option<&'a str> {
    // 旧记录可能混用 / 与 Windows 的反斜杠，也可能一侧绝对、一侧相对：两侧都按工作目录规范化再比较，不比原始字符串（同 main 的
    // acbc75dc）
    let absolute = resolve_native_from(cwd, path);
    let snapshot = snapshots.iter().find(|candidate| {
        str_of(candidate, "path")
            .is_some_and(|candidate| resolve_native_from(cwd, candidate) == absolute)
    })?;
    (snapshot.get("exists") == Some(&Value::Bool(true))
        && snapshot.get("tooLarge") != Some(&Value::Bool(true)))
    .then(|| str_of(snapshot, "text"))
    .flatten()
}

/// 记录里的路径：工作目录内为相对路径（斜杠分隔），其余照旧。
fn durable_path_of(path: &str, cwd: &str) -> String {
    if !is_absolute_native(path) {
        return path.to_owned();
    }
    relative_inside(cwd, path).unwrap_or_else(|| path.to_owned())
}

/// 写一侧：全文存成副本，其余照写。
fn source_of(
    changes: &WorkspaceChanges,
    session_id: &str,
    side: &Side,
) -> Result<Value, ImportError> {
    match side {
        Side::Absent => Ok(json!({ "kind": "absent" })),
        Side::Unavailable => Ok(json!({ "kind": "unavailable" })),
        Side::Text(text) => {
            let source = changes
                .save_content(session_id, text.as_bytes())
                .map_err(|error| ImportError::unexpected(format!("{error:#}")))?;
            serde_json::to_value(source).map_err(ImportError::unexpected)
        }
    }
}

/// 保存每轮改动用到的东西。
pub struct SaveTurnChanges<'a> {
    /// 记录所属的会话：副本存在它的存储下。
    pub session_id: &'a str,
    /// 旧摘要没记工作目录时用会话的。
    pub cwd: &'a str,
    pub local_changes: &'a [Value],
    pub store: &'a WorkspaceChanges,
}

/// 一轮的记录（不含轮号）：两侧内容存进副本。
fn turn_changes_of(
    summary: &Value,
    files: &[Value],
    context: &SaveTurnChanges<'_>,
) -> Result<Value, ImportError> {
    let cwd = str_of(summary, "cwd").unwrap_or(context.cwd);
    // 这一轮的快照：同一轮可能记了多次，新的在前
    let mut records: Vec<&Value> = context
        .local_changes
        .iter()
        .filter(|record| {
            record.get("threadId") == summary.get("threadId")
                && record.get("turnId") == summary.get("turnId")
        })
        .collect();
    let created = |record: &Value| {
        record
            .get("createdAt")
            .and_then(Value::as_f64)
            .filter(|value| *value != 0.0)
            .unwrap_or(0.0)
    };
    records.sort_by(|a, b| created(b).total_cmp(&created(a)));
    let snapshots: Vec<&Value> = records
        .iter()
        .flat_map(|record| {
            record
                .get("snapshots")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .collect();
    let mut listed = Vec::new();
    let (mut added, mut deleted) = (0.0, 0.0);
    for file in files {
        let kind = str_of(file, "kind");
        let path = str_of(file, "path").unwrap_or("");
        let after = if kind == Some("update") {
            snapshot_of(&snapshots, cwd, path)
        } else {
            None
        };
        let sides = file_sides(file, after);
        let before = source_of(context.store, context.session_id, &sides.before)?;
        let after = source_of(context.store, context.session_id, &sides.after)?;
        let oversized =
            sides.oversized || before["kind"] == "oversized" || after["kind"] == "oversized";
        let durable = durable_path_of(path, cwd);
        let old_path = str_of(file, "oldPath").filter(|old| !old.is_empty());
        let status = match kind {
            Some("update") if old_path.is_some() => "renamed",
            Some("add") => "added",
            Some("delete") => "deleted",
            _ => "modified",
        };
        let mut entry = Map::new();
        entry.insert("path".into(), durable.clone().into());
        entry.insert("display".into(), durable.replace('\\', "/").into());
        entry.insert("status".into(), status.into());
        if let Some(old_path) = old_path {
            entry.insert("oldPath".into(), durable_path_of(old_path, cwd).into());
        }
        js::set(&mut entry, "added", file.get("added").cloned());
        js::set(&mut entry, "deleted", file.get("removed").cloned());
        if sides.binary {
            entry.insert("binary".into(), true.into());
        }
        if oversized {
            entry.insert("oversized".into(), true.into());
        }
        entry.insert("before".into(), before);
        entry.insert("after".into(), after);
        added += file.get("added").and_then(Value::as_f64).unwrap_or(0.0);
        deleted += file.get("removed").and_then(Value::as_f64).unwrap_or(0.0);
        listed.push(Value::Object(entry));
    }
    let total = listed.len();
    let mut record = Map::new();
    record.insert("cwd".into(), cwd.into());
    record.insert("files".into(), Value::Array(listed));
    record.insert("total".into(), total.into());
    record.insert("added".into(), number(added));
    record.insert("deleted".into(), number(deleted));
    record.insert("store".into(), json!({ "session": context.session_id }));
    Ok(Value::Object(record))
}

/// 存好会话里每轮改动的两侧内容，建好记录。旧界面只在助手消息上显示改动卡，用户消息上同一轮的摘要不算。返回按助手消息 id 查的
/// 记录（不含轮号）。
pub fn save_turn_changes(
    messages: &[Value],
    context: &SaveTurnChanges<'_>,
) -> Result<HashMap<String, Value>, ImportError> {
    let mut changes = HashMap::new();
    for message in messages {
        let Some(summary) = message
            .get("turnChanges")
            .filter(|summary| summary.is_object())
        else {
            continue;
        };
        let files = summary
            .get("files")
            .and_then(Value::as_array)
            .filter(|files| !files.is_empty());
        if str_of(message, "role") != Some("assistant") || !truthy(Some(summary)) {
            continue;
        }
        let Some(files) = files else {
            continue;
        };
        let id = str_of(message, "id").unwrap_or("").to_owned();
        changes.insert(id, turn_changes_of(summary, files, context)?);
    }
    Ok(changes)
}

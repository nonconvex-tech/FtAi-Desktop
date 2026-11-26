//! 每轮的文件改动摘要（同 0.12 导入器的 `turn-changes.ts`，即旧界面 `src/lib/change-display.ts` 里构造与清洗摘要的部分），照搬。
//! 摘要只留路径、增删行数与不超过 64KB 的单文件 diff，挂在助手消息的 `turnChanges` 上。长度按 JS 字符串（UTF-16 码元）算。

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use super::js::{set, str_of, trim, trim_end, utf16_len, utf16_prefix};

/// 超过它的 diff 不逐行统计，只扫前面这一段。
const MAX_DIFF_PARSE_BYTES: usize = 512 * 1024;
/// 消息里内联保留的单文件 / 聚合 diff 上限。
const MAX_INLINE_DIFF_BYTES: usize = 64 * 1024;

struct DisplayFileChange {
    path: String,
    old_path: Option<String>,
    kind: String,
    diff: String,
    too_large: bool,
}

fn kind_type(change: &Value) -> Option<&str> {
    change.get("kind").and_then(|kind| str_of(kind, "type"))
}

fn move_path(change: &Value) -> Option<&str> {
    change
        .get("kind")
        .and_then(|kind| str_of(kind, "move_path"))
}

fn file_change_key(change: &Value) -> String {
    match (kind_type(change), move_path(change)) {
        (Some("update"), Some(target)) if !target.is_empty() => target.to_owned(),
        _ => str_of(change, "path").unwrap_or("").to_owned(),
    }
}

/// 同一文件的多次操作按发生顺序合并（diff 首尾相接）；聚合 diff 失效或净零时用它展示。
pub fn merge_file_change_history(current: &[Value], incoming: &[Value]) -> Vec<Value> {
    let mut merged: IndexMap<String, Value> = IndexMap::new();
    for change in current.iter().chain(incoming) {
        let key = file_change_key(change);
        let value = match merged.get(&key) {
            None => change.clone(),
            Some(previous) => {
                let parts: Vec<&str> = [
                    trim_end(str_of(previous, "diff").unwrap_or("")),
                    trim_end(str_of(change, "diff").unwrap_or("")),
                ]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect();
                let mut object = change.as_object().cloned().unwrap_or_default();
                object.insert("diff".into(), json!(parts.join("\n")));
                Value::Object(object)
            }
        };
        merged.insert(key, value);
    }
    merged.into_values().collect()
}

fn clean_patch_path(path: &str) -> String {
    let trimmed = trim(path);
    let trimmed = trimmed.strip_prefix('"').unwrap_or(trimmed);
    let trimmed = trimmed.strip_suffix('"').unwrap_or(trimmed);
    if trimmed == "/dev/null" {
        return trimmed.to_owned();
    }
    trimmed
        .strip_prefix("a/")
        .or_else(|| trimmed.strip_prefix("b/"))
        .unwrap_or(trimmed)
        .to_owned()
}

/// 补丁头的路径只在开头几行，只扫前 4KB。
fn patch_header_path(chunk: &str, marker: &str) -> Option<String> {
    let header = utf16_prefix(chunk, 4096);
    let line = header.split('\n').find(|line| line.starts_with(marker))?;
    let rest = &line[marker.len()..];
    Some(clean_patch_path(rest.split('\t').next().unwrap_or("")))
}

/// `(^|\n)<pattern>`：在开头或某行开头出现。
fn at_line_start(text: &str, pattern: &str) -> bool {
    text.starts_with(pattern) || text.contains(&format!("\n{pattern}"))
}

/// `/(^|\n)(Binary files .* differ|GIT binary patch)(\n|$)/`：整行是二进制补丁的说明。
fn is_binary_header(header: &str) -> bool {
    header.split('\n').any(|line| {
        line == "GIT binary patch"
            || (line.starts_with("Binary files ")
                && line.ends_with(" differ")
                && line.len() >= "Binary files  differ".len())
    })
}

/// 多文件 unified diff 拆成文件级的项，各自保留原始补丁。
fn split_unified_diff(diff: &str, include_binary: bool) -> Vec<DisplayFileChange> {
    if trim(diff).is_empty() {
        return Vec::new();
    }
    let mut starts: Vec<usize> = Vec::new();
    if diff.starts_with("diff --git ") {
        starts.push(0);
    }
    starts.extend(
        diff.match_indices("\ndiff --git ")
            .map(|(index, _)| index + 1),
    );
    let chunks: Vec<&str> = if starts.is_empty() {
        vec![trim_end(diff)]
    } else {
        starts
            .iter()
            .enumerate()
            .map(|(index, start)| {
                let end = starts.get(index + 1).copied().unwrap_or(diff.len());
                trim_end(&diff[*start..end])
            })
            .collect()
    };
    chunks
        .into_iter()
        .filter_map(|chunk| {
            let header = utf16_prefix(chunk, 4096);
            if is_binary_header(header) && !include_binary {
                return None;
            }
            let old_path = patch_header_path(chunk, "--- ");
            let new_path = patch_header_path(chunk, "+++ ");
            let deleted = new_path.as_deref() == Some("/dev/null")
                || at_line_start(header, "deleted file mode ");
            let added =
                old_path.as_deref() == Some("/dev/null") || at_line_start(header, "new file mode ");
            let path = if deleted {
                old_path.clone()
            } else {
                new_path.clone()
            };
            let path = path.filter(|path| !path.is_empty() && path != "/dev/null")?;
            let old_path =
                old_path.filter(|old| !old.is_empty() && old != "/dev/null" && *old != path);
            Some(DisplayFileChange {
                path,
                old_path,
                kind: if added {
                    "add"
                } else if deleted {
                    "delete"
                } else {
                    "update"
                }
                .to_owned(),
                diff: format!("{chunk}\n"),
                too_large: utf16_len(chunk) > MAX_DIFF_PARSE_BYTES,
            })
        })
        .collect()
}

/// 聚合 diff 优先；没有时把逐次的文件记录折叠成每个最终路径一项。
fn display_file_changes(unified_diff: Option<&str>, changes: &[Value]) -> Vec<DisplayFileChange> {
    if let Some(diff) = unified_diff.filter(|diff| !trim(diff).is_empty()) {
        return split_unified_diff(diff, true);
    }
    let mut latest: IndexMap<String, DisplayFileChange> = IndexMap::new();
    for change in changes {
        let path = str_of(change, "path").unwrap_or("").to_owned();
        let target = if kind_type(change) == Some("update") {
            move_path(change).map(str::to_owned)
        } else {
            None
        };
        let key = target.clone().unwrap_or_else(|| path.clone());
        latest.insert(
            key.clone(),
            DisplayFileChange {
                path: key,
                old_path: target
                    .filter(|target| !target.is_empty())
                    .map(|_| path.clone()),
                kind: kind_type(change).unwrap_or("").to_owned(),
                diff: str_of(change, "diff").unwrap_or("").to_owned(),
                too_large: false,
            },
        );
    }
    latest.into_values().collect()
}

/// 聚合补丁转成协议的逐文件结构，供失效的聚合与逐文件记录合并兜底。
pub fn file_changes_from_unified_diff(diff: &str) -> Vec<Value> {
    split_unified_diff(diff, false)
        .into_iter()
        .map(|change| {
            let moved = change.kind == "update" && change.old_path.is_some();
            let kind = if change.kind == "update" {
                json!({ "type": "update", "move_path": if moved { Some(change.path.clone()) } else { None } })
            } else {
                json!({ "type": change.kind })
            };
            json!({
                "path": if moved { change.old_path.clone().unwrap_or_default() } else { change.path.clone() },
                "kind": kind,
                "diff": change.diff,
            })
        })
        .collect()
}

/// 增删行数。没有 unified 结构的新增 / 删除文件，整段内容都算。
pub fn diff_stats(diff: &str, file_kind: Option<&str>) -> (u64, u64) {
    if diff.is_empty() {
        return (0, 0);
    }
    let scanned = utf16_prefix(diff, MAX_DIFF_PARSE_BYTES);
    let mut lines: Vec<&str> = scanned.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let unified = lines.iter().any(|line| {
        line.starts_with("diff --git ")
            || line.starts_with("@@ ")
            || line.starts_with("--- ")
            || line.starts_with("+++ ")
    });
    if !unified && matches!(file_kind, Some("add" | "delete")) {
        let count = lines.len() as u64;
        return if file_kind == Some("add") {
            (count, 0)
        } else {
            (0, count)
        };
    }
    let (mut added, mut removed, mut in_hunk) = (0, 0, false);
    for line in lines {
        if line.starts_with("@@ ") {
            in_hunk = true;
            continue;
        }
        if !in_hunk
            && (line.starts_with('+') || line.starts_with('-'))
            && !line.starts_with("+++ ")
            && !line.starts_with("--- ")
        {
            in_hunk = true;
        }
        if !in_hunk {
            continue;
        }
        if line.starts_with('+') && !line.starts_with("+++ ") {
            added += 1;
        } else if line.starts_with('-') && !line.starts_with("--- ") {
            removed += 1;
        }
    }
    (added, removed)
}

fn file_summaries(unified_diff: Option<&str>, changes: &[Value]) -> Vec<Value> {
    display_file_changes(unified_diff, changes)
        .into_iter()
        .map(|change| {
            let (added, removed) = diff_stats(&change.diff, Some(&change.kind));
            let too_large = change.too_large || utf16_len(&change.diff) > MAX_INLINE_DIFF_BYTES;
            let mut summary = Map::new();
            summary.insert("path".into(), json!(change.path));
            summary.insert("oldPath".into(), json!(change.old_path));
            summary.insert("kind".into(), json!(change.kind));
            summary.insert("added".into(), json!(added));
            summary.insert("removed".into(), json!(removed));
            if !too_large && !change.diff.is_empty() {
                summary.insert("diff".into(), json!(change.diff));
            }
            if too_large {
                summary.insert("tooLarge".into(), json!(true));
            }
            Value::Object(summary)
        })
        .collect()
}

fn summary(
    thread_id: Option<Value>,
    turn_id: Option<Value>,
    cwd: Option<Value>,
    files: Vec<Value>,
    unified_diff: Option<Value>,
) -> Value {
    let mut object = Map::new();
    set(&mut object, "threadId", thread_id);
    set(&mut object, "turnId", turn_id);
    set(&mut object, "cwd", cwd);
    object.insert("files".into(), Value::Array(files));
    set(&mut object, "unifiedDiff", unified_diff);
    Value::Object(object)
}

/// 构造一轮的摘要：可用的聚合 diff 优先，否则用逐文件记录；没有任何文件时为 None。
pub fn build_turn_change_summary(
    thread_id: &str,
    turn_id: &str,
    cwd: Option<&str>,
    diff: Option<&str>,
    is_valid: Option<bool>,
    fallback_changes: &[Value],
) -> Option<Value> {
    let usable = diff.filter(|diff| !trim(diff).is_empty());
    if is_valid != Some(false)
        && let Some(diff) = usable
    {
        let files = file_summaries(Some(diff), &[]);
        if files.is_empty() {
            return None;
        }
        let inline = (utf16_len(diff) <= MAX_INLINE_DIFF_BYTES).then(|| json!(diff));
        return Some(summary(
            Some(json!(thread_id)),
            Some(json!(turn_id)),
            cwd.map(|cwd| json!(cwd)),
            files,
            inline,
        ));
    }
    let changes = match (is_valid, usable) {
        (Some(false), Some(diff)) => {
            merge_file_change_history(fallback_changes, &file_changes_from_unified_diff(diff))
        }
        _ => fallback_changes.to_vec(),
    };
    if changes.is_empty() {
        return None;
    }
    Some(summary(
        Some(json!(thread_id)),
        Some(json!(turn_id)),
        cwd.map(|cwd| json!(cwd)),
        file_summaries(None, &changes),
        None,
    ))
}

/// 清洗缓存里的摘要：已有文件摘要的去掉超大的聚合 diff 与逐文件改动；旧格式的换算成文件摘要。
pub fn normalize_turn_change_summary(summary_value: Option<&Value>) -> Option<Value> {
    let source = summary_value?;
    let unified = source.get("unifiedDiff").filter(|value| !value.is_null());
    let unified_diff = match unified {
        Some(Value::String(diff)) if utf16_len(diff) > MAX_INLINE_DIFF_BYTES => None,
        other => other.cloned(),
    };
    let files = match source.get("files") {
        Some(Value::Array(files)) if !files.is_empty() => files.clone(),
        _ => {
            let changes = source
                .get("changes")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            file_summaries(unified.and_then(Value::as_str), changes)
        }
    };
    if files.is_empty() {
        return None;
    }
    let cwd = source.get("cwd").cloned();
    Some(summary(
        source.get("threadId").cloned(),
        source.get("turnId").cloned(),
        cwd,
        files,
        unified_diff,
    ))
}

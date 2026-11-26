//! 两份整文件文本的行对比，同 0.12 的 `compare.ts`（jsdiff 的 structuredPatch）：超时就退化成整份替换。

use std::time::{Duration, Instant};

use similar::{Algorithm, DiffOp, TextDiff};

/// 每处改动前后的上下文行数（unified diff 的默认值）。
const CONTEXT_LINES: usize = 3;

/// 一个 unified diff 段；每行带 `+`、`-` 或空格前缀。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hunk {
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<String>,
}

/// 各段、是否因超时退化，以及改动的行数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Comparison {
    pub hunks: Vec<Hunk>,
    pub coarse: bool,
    pub added: usize,
    pub deleted: usize,
}

/// 每行都带结尾换行：最后一行只按内容比较，空文本是零行而不是一个空行。
fn terminated(text: &str) -> String {
    if text.is_empty() || text.ends_with('\n') {
        text.to_owned()
    } else {
        format!("{text}\n")
    }
}

fn lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        Vec::new()
    } else {
        text[..text.len() - 1].split('\n').collect()
    }
}

/// 逐行对比；None 表示文件不存在。超过 `timeout` 时给出删掉全部旧行、加上全部新行的一段。
pub fn compare_text(before: Option<&str>, after: Option<&str>, timeout: Duration) -> Comparison {
    let old_text = terminated(before.unwrap_or(""));
    let new_text = terminated(after.unwrap_or(""));
    let old_lines = lines(&old_text);
    let new_lines = lines(&new_text);
    let started = Instant::now();
    let diff = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .timeout(timeout)
        .diff_slices(&old_lines, &new_lines);
    let coarse = started.elapsed() >= timeout;
    let hunks = if coarse {
        let mut body: Vec<String> = old_lines.iter().map(|line| format!("-{line}")).collect();
        body.extend(new_lines.iter().map(|line| format!("+{line}")));
        vec![Hunk {
            old_start: 1,
            old_lines: old_lines.len(),
            new_start: 1,
            new_lines: new_lines.len(),
            lines: body,
        }]
    } else {
        diff.grouped_ops(CONTEXT_LINES)
            .into_iter()
            .map(|group| hunk(&group, &old_lines, &new_lines))
            .collect()
    };
    let mut added = 0;
    let mut deleted = 0;
    for line in hunks.iter().flat_map(|hunk| &hunk.lines) {
        if line.starts_with('+') {
            added += 1;
        } else if line.starts_with('-') {
            deleted += 1;
        }
    }
    Comparison {
        hunks,
        coarse,
        added,
        deleted,
    }
}

fn hunk(group: &[DiffOp], old_lines: &[&str], new_lines: &[&str]) -> Hunk {
    let first = group.first().expect("groups are never empty");
    let last = group.last().expect("groups are never empty");
    let old_range = first.old_range().start..last.old_range().end;
    let new_range = first.new_range().start..last.new_range().end;
    let mut body = Vec::new();
    for op in group {
        match *op {
            DiffOp::Equal { old_index, len, .. } => {
                body.extend(
                    old_lines[old_index..old_index + len]
                        .iter()
                        .map(|line| format!(" {line}")),
                );
            }
            DiffOp::Delete {
                old_index, old_len, ..
            } => {
                body.extend(
                    old_lines[old_index..old_index + old_len]
                        .iter()
                        .map(|line| format!("-{line}")),
                );
            }
            DiffOp::Insert {
                new_index, new_len, ..
            } => {
                body.extend(
                    new_lines[new_index..new_index + new_len]
                        .iter()
                        .map(|line| format!("+{line}")),
                );
            }
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                body.extend(
                    old_lines[old_index..old_index + old_len]
                        .iter()
                        .map(|line| format!("-{line}")),
                );
                body.extend(
                    new_lines[new_index..new_index + new_len]
                        .iter()
                        .map(|line| format!("+{line}")),
                );
            }
        }
    }
    Hunk {
        // 同 jsdiff：起始行号从 1 起，即使这一侧没有行
        old_start: old_range.start + 1,
        old_lines: old_range.len(),
        new_start: new_range.start + 1,
        new_lines: new_range.len(),
        lines: body,
    }
}

//! 工作区全文内容搜索：沿用 `walk.rs` 同一套 ripgrep (`ignore` crate) 忽略规则，
//! 跳过二进制文件与超限大文件，按文件分组返回裁剪后的行上下文与 UTF-16 匹配区间。

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use ignore::WalkBuilder;

use crate::entries::absolute_path;
use crate::types::{ContentSearchFile, ContentSearchMatch, ContentSearchResult};

/// 单文件参与全文检索的体积上限（1 MB），避免大构建产物拖慢检索。
pub const CONTENT_SEARCH_MAX_FILE_BYTES: u64 = 1024 * 1024;
/// 默认返回上限与绝对硬上限。
pub const CONTENT_SEARCH_DEFAULT_MAX_MATCHES: usize = 200;
pub const CONTENT_SEARCH_HARD_MAX_MATCHES: usize = 500;
/// 单文件最多返回条数，防止单个大文件吃满全部配额。
const MAX_MATCHES_PER_FILE: usize = 20;
/// 单行预览裁剪目标长度（按字符数计）。
const PREVIEW_MAX_CHARS: usize = 200;
const BINARY_SAMPLE_BYTES: usize = 4096;

/// 在一组搜索根下执行全文关键词搜索（默认不区分大小写）。
pub fn search_content(
    roots: &[String],
    query: &str,
    case_sensitive: bool,
    max_matches: Option<usize>,
) -> Result<ContentSearchResult, RemoteError> {
    let needle = query.trim();
    if needle.is_empty() || roots.is_empty() {
        return Ok(ContentSearchResult {
            files: Vec::new(),
            total_matches: 0,
            truncated: false,
        });
    }

    let limit = max_matches
        .unwrap_or(CONTENT_SEARCH_DEFAULT_MAX_MATCHES)
        .clamp(1, CONTENT_SEARCH_HARD_MAX_MATCHES);

    let mut normalized_roots: Vec<(String, PathBuf)> = Vec::with_capacity(roots.len());
    for root in roots {
        let abs = absolute_path(root)?;
        if abs.is_dir() {
            normalized_roots.push((root.clone(), abs));
        }
    }
    if normalized_roots.is_empty() {
        return Ok(ContentSearchResult {
            files: Vec::new(),
            total_matches: 0,
            truncated: false,
        });
    }

    let lowered_needle = if case_sensitive {
        None
    } else {
        Some(needle.to_lowercase())
    };

    let mut grouped: BTreeMap<(String, String), Vec<ContentSearchMatch>> = BTreeMap::new();
    let mut total_matches: usize = 0;
    let mut truncated = false;

    for (raw_root, root_path) in &normalized_roots {
        if total_matches >= limit {
            truncated = true;
            break;
        }
        let mut builder = WalkBuilder::new(root_path);
        builder
            .hidden(false)
            .follow_links(true)
            .add_custom_ignore_filename(".rgignore");
        let mut overrides = ignore::overrides::OverrideBuilder::new(root_path);
        let _ = overrides.add("!.git");
        if let Ok(built) = overrides.build() {
            builder.overrides(built);
        }

        for entry in builder.build().flatten() {
            if total_matches >= limit {
                truncated = true;
                break;
            }
            let Some(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_file() {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() == 0 || meta.len() > CONTENT_SEARCH_MAX_FILE_BYTES {
                continue;
            }
            let Some(text) = read_searchable_text(path, meta.len() as usize) else {
                continue;
            };
            let rel = relative_slash_path(root_path, path);
            if rel.is_empty() {
                continue;
            }
            let remaining = limit - total_matches;
            let file_cap = remaining.min(MAX_MATCHES_PER_FILE);
            let (matches, hit_cap) =
                find_line_matches(&text, needle, lowered_needle.as_deref(), file_cap);
            if !matches.is_empty() {
                total_matches += matches.len();
                if hit_cap && total_matches >= limit {
                    truncated = true;
                }
                grouped
                    .entry((raw_root.clone(), rel))
                    .or_default()
                    .extend(matches);
            }
        }
    }

    let files = grouped
        .into_iter()
        .map(|((root, path), matches)| ContentSearchFile {
            root,
            path,
            matches,
        })
        .collect();

    Ok(ContentSearchResult {
        files,
        total_matches: total_matches as u32,
        truncated,
    })
}

fn read_searchable_text(path: &Path, expected_len: usize) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut bytes = Vec::with_capacity(expected_len);
    file.read_to_end(&mut bytes).ok()?;
    let sample = bytes.len().min(BINARY_SAMPLE_BYTES);
    if bytes[..sample].contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn relative_slash_path(root: &Path, path: &Path) -> String {
    let Ok(rel) = path.strip_prefix(root) else {
        return String::new();
    };
    rel.components()
        .filter_map(|c| match c {
            std::path::Component::Normal(os) => Some(os.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// 按行匹配首个命中（避免同一长行产生重复噪音），并计算预览裁剪后的 UTF-16 下标。
fn find_line_matches(
    text: &str,
    needle: &str,
    lowered_needle: Option<&str>,
    max_for_file: usize,
) -> (Vec<ContentSearchMatch>, bool) {
    let mut out = Vec::new();
    let needle_utf16_len = needle.encode_utf16().count() as u32;
    for (idx, raw_line) in text.lines().enumerate() {
        let line = raw_line.trim_end_matches('\r');
        let byte_pos = match lowered_needle {
            Some(low) => find_case_insensitive_byte_offset(line, low),
            None => line.find(needle),
        };
        let Some(match_byte) = byte_pos else {
            continue;
        };
        if out.len() >= max_for_file {
            return (out, true);
        }
        let col_utf16 = line[..match_byte].encode_utf16().count() as u32;
        let (preview, match_start) = build_preview(line, match_byte);
        out.push(ContentSearchMatch {
            line: (idx + 1) as u32,
            column: col_utf16 + 1,
            match_start,
            match_length: needle_utf16_len,
            preview,
        });
    }
    (out, false)
}

/// 不区分大小写查找在原字符串中的字节偏移（正确处理大小写展开长度不同的 Unicode 字符）。
fn find_case_insensitive_byte_offset(haystack: &str, lowered_needle: &str) -> Option<usize> {
    if haystack.is_ascii() && lowered_needle.is_ascii() {
        let lower = haystack.to_ascii_lowercase();
        return lower.find(lowered_needle);
    }
    let lowered_haystack = haystack.to_lowercase();
    let lower_byte = lowered_haystack.find(lowered_needle)?;
    // 映射回原字符串的字符边界
    let char_index = lowered_haystack[..lower_byte].chars().count();
    haystack
        .char_indices()
        .nth(char_index)
        .map(|(byte_idx, _)| byte_idx)
        .or(Some(0))
}

/// 去掉前导空白并在超长行时以命中位置为中心裁剪预览，返回 `(preview, match_start_utf16)`。
fn build_preview(line: &str, match_byte: usize) -> (String, u32) {
    let trimmed = line.trim_start();
    let leading_bytes = line.len() - trimmed.len();
    let rel_byte = match_byte.saturating_sub(leading_bytes);
    let chars: Vec<(usize, char)> = trimmed.char_indices().collect();
    if chars.len() <= PREVIEW_MAX_CHARS {
        let start_utf16 = trimmed[..rel_byte.min(trimmed.len())]
            .encode_utf16()
            .count() as u32;
        return (trimmed.to_string(), start_utf16);
    }
    let match_char_idx = chars
        .iter()
        .position(|(b, _)| *b >= rel_byte)
        .unwrap_or(chars.len());
    let window_start = match_char_idx.saturating_sub(40);
    let window_end = (window_start + PREVIEW_MAX_CHARS).min(chars.len());
    let start_byte = chars[window_start].0;
    let end_byte = if window_end < chars.len() {
        chars[window_end].0
    } else {
        trimmed.len()
    };
    let prefix = if window_start > 0 { "…" } else { "" };
    let suffix = if window_end < chars.len() { "…" } else { "" };
    let slice = &trimmed[start_byte..end_byte];
    let preview = format!("{prefix}{slice}{suffix}");
    let match_offset_in_slice = rel_byte.saturating_sub(start_byte).min(slice.len());
    let start_utf16 = (prefix.encode_utf16().count()
        + slice[..match_offset_in_slice].encode_utf16().count()) as u32;
    (preview, start_utf16)
}

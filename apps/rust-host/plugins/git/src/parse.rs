//! git 输出的纯解析：不起进程、不读文件，便于逐项单测。照 0.12 的 `parse.ts`（移植自 0.11 的 `git-utils/workspace/parse.rs`）。

use std::path::Path;

use base64::Engine;

use crate::types::{GitChangeEntry, GitComparisonEntry, GitFileContent};

/// 按 NUL 切分 `-z` 输出并丢弃空段。
pub fn nul_separated(bytes: &[u8]) -> Vec<&[u8]> {
    bytes
        .split(|byte| *byte == 0)
        .filter(|part| !part.is_empty())
        .collect()
}

/// 同 [`nul_separated`]，各段按 UTF-8 宽松解码；供 status / name-status 这类「一段一个字段」的格式使用。
fn nul_fields(bytes: &[u8]) -> Vec<String> {
    nul_separated(bytes)
        .into_iter()
        .map(|part| String::from_utf8_lossy(part).into_owned())
        .collect()
}

/// 保留空行与末尾空段，行尾的 `\r` 去掉。
pub fn split_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// 取开头的十进制数字（容许前导空白）；numstat 的二进制文件写作 `-`，此时没有数值。
pub fn parse_leading_int(text: &str) -> Option<u64> {
    let digits: String = text
        .trim_start()
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
}

/// 冲突的两侧状态组合，同 `git status` 文档的 unmerged 表。
const CONFLICTED: [&str; 7] = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"];

/// 解析 `git status --porcelain=v1 -z`。重命名 / 复制条目后紧跟一段原路径。
pub fn parse_porcelain_status(bytes: &[u8]) -> Vec<GitChangeEntry> {
    let fields = nul_fields(bytes);
    let mut entries = Vec::new();
    let mut index = 0;
    while index < fields.len() {
        let item = &fields[index];
        index += 1;
        // 两位状态码加一个空格，之后是路径
        let mut chars = item.chars();
        let (Some(index_status), Some(worktree_status), Some(_)) =
            (chars.next(), chars.next(), chars.next())
        else {
            continue;
        };
        let path = chars.as_str().to_owned();
        let renamed = "RC".contains(index_status) || "RC".contains(worktree_status);
        let mut old_path = None;
        if renamed && index < fields.len() {
            old_path = Some(fields[index].clone());
            index += 1;
        }
        let untracked = index_status == '?' && worktree_status == '?';
        entries.push(GitChangeEntry {
            path,
            old_path,
            index_status: index_status.to_string(),
            worktree_status: worktree_status.to_string(),
            staged: index_status != ' ' && index_status != '?',
            unstaged: worktree_status != ' ' || untracked,
            untracked,
            conflicted: CONFLICTED.contains(&format!("{index_status}{worktree_status}").as_str()),
        });
    }
    entries
}

/// 解析 `git diff --name-status -z`：状态码一段、路径一段，重命名 / 复制多一段新路径。
pub fn parse_name_status(bytes: &[u8]) -> Vec<GitComparisonEntry> {
    let fields = nul_fields(bytes);
    let mut entries = Vec::new();
    let mut index = 0;
    while index + 1 < fields.len() {
        let code = &fields[index];
        let first_path = fields[index + 1].clone();
        index += 2;
        let status = code.chars().next().unwrap_or('M').to_string();
        if (code.starts_with('R') || code.starts_with('C')) && index < fields.len() {
            entries.push(GitComparisonEntry {
                path: fields[index].clone(),
                old_path: Some(first_path),
                status,
            });
            index += 1;
        } else {
            entries.push(GitComparisonEntry {
                path: first_path,
                old_path: None,
                status,
            });
        }
    }
    entries
}

/// 超过字节上限时截到 UTF-8 字符边界。
pub fn truncate_diff(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_owned(), false);
    }
    let mut end = max_bytes;
    // 落在多字节字符中间时退到这个字符的起点
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_owned(), true)
}

/// checkout 被本地改动阻止时，git 在 stderr 里以制表符缩进逐行列出受影响的文件。
pub fn parse_checkout_blocked_files(stderr: &str) -> Vec<String> {
    if !stderr.contains("would be overwritten by checkout") {
        return Vec::new();
    }
    split_lines(stderr)
        .into_iter()
        .filter(|line| line.starts_with('\t'))
        .map(|line| line.trim().to_owned())
        .filter(|line| !line.is_empty())
        .collect()
}

/// 界面能直接预览的类型；其余文件只按文本或二进制区分。
pub fn mime_type_for_path(path: &str) -> Option<&'static str> {
    // `.md` 这类只有前导点的文件名没有扩展名（同 Node 的 extname）
    let extension = Path::new(path).extension()?.to_str()?.to_lowercase();
    Some(match extension.as_str() {
        "md" | "mdx" | "markdown" => "text/markdown",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        _ => return None,
    })
}

/// 把某个版本的文件字节整理成界面的内容描述：图片 / PDF 给 base64，文本给 UTF-8，其他二进制只标记存在；
/// 超过上限只回 `tooLarge`，不把大文件塞进宿主协议。
pub fn file_content(path: &str, bytes: Option<&[u8]>, max_bytes: usize) -> GitFileContent {
    let mime_type = mime_type_for_path(path);
    let mut content = GitFileContent {
        exists: false,
        text: None,
        base64: None,
        mime_type: mime_type.map(str::to_owned),
        too_large: false,
    };
    let Some(bytes) = bytes else {
        return content;
    };
    content.exists = true;
    if bytes.len() > max_bytes {
        content.too_large = true;
    } else if mime_type.is_some_and(|mime| mime.starts_with("image/") || mime == "application/pdf")
    {
        content.base64 = Some(base64::engine::general_purpose::STANDARD.encode(bytes));
    } else if !bytes.contains(&0) {
        content.text = Some(String::from_utf8_lossy(bytes).into_owned());
    }
    content
}

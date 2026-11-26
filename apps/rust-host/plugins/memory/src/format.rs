//! 记忆库的文件格式，逐字照旧版 `ext/memories/src/local/{index,format}.rs`（0.12 的 format.ts 同），新旧版本共用：
//!
//! ```markdown
//! # Memory index
//!
//! - [Package manager](package-manager.md) — Use pnpm for JavaScript dependencies.
//! ```
//!
//! 每条记忆是 `<名字>.md`：YAML 头（`name`、`description`、`metadata.type`）加正文，feedback 与 project 类型在正文后
//! 接上 `**Why:**` 与 `**How to apply:**`。索引是严格格式：写坏了时写入拒绝，等模型或用户修好（同旧版）。
//! 错误说明与旧版相同，交给模型看。

pub const INDEX_FILENAME: &str = "MEMORY.md";
pub const INDEX_HEADER: &str = "# Memory index\n\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryType {
    User,
    Feedback,
    Project,
    Reference,
}

impl MemoryType {
    pub fn as_str(self) -> &'static str {
        match self {
            MemoryType::User => "user",
            MemoryType::Feedback => "feedback",
            MemoryType::Project => "project",
            MemoryType::Reference => "reference",
        }
    }
}

/// 交给模型的错误：输入不合规、索引写坏了、找不到等。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryError(pub String);

impl std::fmt::Display for MemoryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for MemoryError {}

pub fn error(message: impl Into<String>) -> MemoryError {
    MemoryError(message.into())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexEntry {
    pub name: String,
    pub title: String,
    pub description: String,
}

/// 名字（文件名去掉 `.md`）：1 到 80 个小写 ASCII 字母、数字与单个 `-`，不以 `-` 开头或结尾；`memory` 留给索引。
pub fn validate_memory_name(name: &str) -> Result<(), MemoryError> {
    let valid = !name.is_empty()
        && name != "memory"
        && name.len() <= 80
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.contains("--")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    if valid {
        Ok(())
    } else {
        Err(error(format!(
            "memory name '{name}' must be 1-80 bytes of lowercase ASCII letters, digits, and single hyphens"
        )))
    }
}

fn invalid_index(reason: &str) -> MemoryError {
    error(format!("MEMORY.md is invalid: {reason}"))
}

fn validate_index_field(value: &str, field: &str, line_number: usize) -> Result<(), MemoryError> {
    if value.is_empty() || value.trim() != value || value.contains(['\r', '\n']) {
        return Err(invalid_index(&format!(
            "line {line_number} has an invalid {field}"
        )));
    }
    Ok(())
}

/// 读严格格式的索引。
pub fn parse_index(content: &str) -> Result<Vec<IndexEntry>, MemoryError> {
    let Some(body) = content.strip_prefix(INDEX_HEADER) else {
        return Err(invalid_index(
            "must start with `# Memory index` and one blank line",
        ));
    };
    // 同 Rust 的 `lines()`（旧版）：末尾的换行不算一行，行尾的 `\r` 去掉
    let mut entries: Vec<IndexEntry> = Vec::new();
    for (offset, line) in body.lines().enumerate() {
        let line_number = offset + 3;
        if line.is_empty() {
            return Err(invalid_index(&format!(
                "line {line_number} must not be blank"
            )));
        }
        let Some(link) = line.strip_prefix("- [") else {
            return Err(invalid_index(&format!(
                "line {line_number} must start with `- [`"
            )));
        };
        let Some((title, rest)) = link.split_once("](") else {
            return Err(invalid_index(&format!(
                "line {line_number} must contain a Markdown link"
            )));
        };
        let Some((target, description)) = rest.split_once(") — ") else {
            return Err(invalid_index(&format!(
                "line {line_number} must use `) — ` before the description"
            )));
        };
        let Some(name) = target.strip_suffix(".md") else {
            return Err(invalid_index(&format!(
                "line {line_number} must link to `<name>.md`"
            )));
        };
        validate_memory_name(name)?;
        validate_index_field(title, "title", line_number)?;
        validate_index_field(description, "description", line_number)?;
        if entries.iter().any(|entry| entry.name == name) {
            return Err(invalid_index(&format!(
                "line {line_number} duplicates `{name}.md`"
            )));
        }
        entries.push(IndexEntry {
            name: name.to_owned(),
            title: title.to_owned(),
            description: description.to_owned(),
        });
    }
    Ok(entries)
}

/// 写出索引，按名字排序（旧版每次读写前按目录重建索引，稳定下来就是这个顺序）。
pub fn render_index(entries: &[IndexEntry]) -> String {
    let mut sorted: Vec<&IndexEntry> = entries.iter().collect();
    sorted.sort_by(|left, right| left.name.cmp(&right.name));
    let mut out = INDEX_HEADER.to_owned();
    for entry in sorted {
        out.push_str(&format!(
            "- [{}]({}.md) — {}\n",
            entry.title, entry.name, entry.description
        ));
    }
    out
}

/// 一条记忆的内容。
#[derive(Debug, Clone)]
pub struct MemoryDocument<'a> {
    pub name: &'a str,
    pub description: &'a str,
    pub memory_type: MemoryType,
    pub content: &'a str,
    pub why: Option<&'a str>,
    pub how_to_apply: Option<&'a str>,
}

/// YAML 里的一个字符串标量：安全时写成普通标量，否则写成双引号标量（JSON 字符串即合法的 YAML 双引号标量）。
/// 0.12 用 yaml 库的默认规则，两者写出的引号可能不同，读出来的值相同；不折行（描述最长 512 字节，折成多行虽然仍是
/// 合法 YAML，但与旧版写出的不一样）。
fn yaml_scalar(value: &str) -> String {
    if is_plain_safe(value) {
        value.to_owned()
    } else {
        serde_json::to_string(value).expect("strings serialize")
    }
}

/// 能写成普通标量、读回来仍是同一个字符串：不以指示符或空白开头结尾、不含 `: ` 与 ` #`、没有控制字符，
/// 也不会被读成空值、布尔或数字（YAML 1.1 与 1.2 的写法都避开）。
fn is_plain_safe(value: &str) -> bool {
    const INDICATORS: &[char] = &[
        '-', '?', ':', ',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', '\'', '"', '%', '@',
        '`',
    ];
    let Some(first) = value.chars().next() else {
        return false;
    };
    if INDICATORS.contains(&first)
        || value.trim() != value
        || value.ends_with(':')
        || value.contains(": ")
        || value.contains(" #")
        || value.chars().any(char::is_control)
    {
        return false;
    }
    let lowered = value.to_ascii_lowercase();
    if matches!(
        lowered.as_str(),
        "~" | "null" | "true" | "false" | "yes" | "no" | "on" | "off" | "y" | "n"
    ) {
        return false;
    }
    // 数字的各种写法（十进制、十六进制、八进制、浮点、.inf、.nan、带下划线的 1.1 写法）一律加引号
    let numeric = lowered.trim_start_matches(['+', '-']);
    let looks_numeric = numeric.starts_with(|ch: char| ch.is_ascii_digit() || ch == '.')
        && numeric.chars().all(|ch| {
            ch.is_ascii_hexdigit() || matches!(ch, '.' | '_' | 'x' | 'o' | 'e' | '+' | '-' | ':')
        });
    !(looks_numeric || numeric == ".inf" || numeric == ".nan")
}

/// 写出一条记忆的文件内容。
pub fn render_memory(memory: &MemoryDocument<'_>) -> String {
    let mut output = format!(
        "---\nname: {}\ndescription: {}\nmetadata:\n  type: {}\n---\n\n{}",
        yaml_scalar(memory.name),
        yaml_scalar(memory.description),
        memory.memory_type.as_str(),
        memory.content.trim()
    );
    if let Some(why) = memory.why.map(str::trim).filter(|why| !why.is_empty()) {
        output.push_str(&format!("\n\n**Why:** {why}"));
    }
    if let Some(how) = memory
        .how_to_apply
        .map(str::trim)
        .filter(|how| !how.is_empty())
    {
        output.push_str(&format!("\n\n**How to apply:** {how}"));
    }
    output.push('\n');
    output
}

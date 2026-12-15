//! 一个项目记忆库的读写，规则照旧版 `ext/memories/src/local/{read,write}.rs`（0.12 的 store.ts 同）：
//! - 只认记忆目录里扁平的 `MEMORY.md` 与 `<名字>.md`：含路径分隔、隐藏文件、符号链接一律拒绝；
//! - 写入（新建、替换、删除）同一目录串行，先写记忆文件再写索引，索引写不进去时把记忆文件退回原样；
//! - 正文 32 KiB、why 与 how 各 8 KiB、全库（不含索引）256 KiB；
//! - 读按行偏移与行数取，超过约 2 万 token（旧版按 4 字节一个 token 估）时截断并标出。
//!
//! 与旧版不同（同 0.12）：索引只由写入维护，不按目录重建；目录不预先建，第一次写入时才建；读超长时截掉尾部。
//! 串行只在本进程里：别的进程写同一个项目的记忆时不互相排斥（同 0.12 在两个窗口之间）。
//!
//! 文件操作是同步的，由调用方放到阻塞线程上（[`MemoryStore`] 的异步方法）。

use std::collections::HashMap;
use std::fs::{self, Metadata};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::Serialize;

use crate::format::{
    INDEX_FILENAME, INDEX_HEADER, IndexEntry, MemoryDocument, MemoryError, MemoryType, error,
    parse_index, render_index, render_memory, validate_memory_name,
};
use crate::redact::redact_secrets;

const MAX_TITLE_BYTES: usize = 200;
const MAX_DESCRIPTION_BYTES: usize = 512;
const MAX_CONTENT_BYTES: usize = 32 * 1024;
const MAX_CONTEXT_BYTES: usize = 8 * 1024;
const MAX_STORE_BYTES: u64 = 256 * 1024;
/// 读的上限：旧版是 2 万 token，按 4 字节一个 token 估。
pub const MAX_READ_BYTES: usize = 20_000 * 4;

/// 记忆文件私有：别的用户读不到。
const FILE_MODE: u32 = 0o600;
const DIRECTORY_MODE: u32 = 0o700;
const WRITE: WriteOptions = WriteOptions {
    mode: FILE_MODE,
    dir_mode: Some(DIRECTORY_MODE),
};

pub struct ReadMemoryRequest {
    pub path: String,
    /// 从第几行开始（从 1 起）。
    pub line_offset: i64,
    pub max_lines: Option<i64>,
}

/// 字段名与顺序即交给模型的 JSON（同旧版）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReadMemoryResult {
    pub path: String,
    pub start_line_number: i64,
    pub content: String,
    pub truncated: bool,
}

pub enum WriteMemoryRequest {
    Upsert {
        name: String,
        title: String,
        description: String,
        memory_type: MemoryType,
        content: String,
        why: Option<String>,
        how_to_apply: Option<String>,
    },
    Delete {
        name: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WriteAction {
    Created,
    Updated,
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WriteMemoryResult {
    pub path: String,
    pub action: WriteAction,
    pub redacted: bool,
    /// 触发脱敏时向模型提示占位符含义，避免模型误以为写入原文
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

fn byte_limit(field: &str, value: &str, max_bytes: usize) -> Result<(), MemoryError> {
    if value.len() > max_bytes {
        return Err(error(format!(
            "memory field '{field}' exceeds {max_bytes} bytes"
        )));
    }
    Ok(())
}

/// 拆分标题校验分支，便于模型准确修正换行、Markdown 链接冲突字符或字节超限问题。
fn validate_title(title: &str) -> Result<(), MemoryError> {
    if title.is_empty() || title.trim() != title || title.contains(['\r', '\n']) {
        return Err(error("memory title must be a non-empty single line"));
    }
    if title.contains(['[', ']']) {
        return Err(error("memory title must not contain '[' or ']'"));
    }
    byte_limit("title", title, MAX_TITLE_BYTES)
}

fn validate_description(description: &str) -> Result<(), MemoryError> {
    if description.is_empty()
        || description.trim() != description
        || description.contains(['\r', '\n'])
    {
        return Err(error("memory description must be a non-empty single line"));
    }
    byte_limit("description", description, MAX_DESCRIPTION_BYTES)
}

fn lstat_optional(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn reject_symlink(shown: &str, metadata: &Metadata) -> Result<(), MemoryError> {
    if metadata.file_type().is_symlink() {
        return Err(error(format!("path '{shown}' must not be a symlink")));
    }
    Ok(())
}

fn shown(path: &Path) -> String {
    path.display().to_string()
}

/// 读一个文件；不存在时为 None，是符号链接时拒绝。不是合法 UTF-8 的部分换成替换字符（同 Node 按 utf8 读）。
fn read_optional(path: &Path) -> anyhow::Result<Option<String>> {
    let Some(metadata) = lstat_optional(path)? else {
        return Ok(None);
    };
    reject_symlink(&shown(path), &metadata)?;
    if !metadata.is_file() {
        return Err(error(format!("path '{}' is not a file", shown(path))).into());
    }
    Ok(Some(String::from_utf8_lossy(&fs::read(path)?).into_owned()))
}

/// 替换文件；目标是符号链接时拒绝（不替换链接本身，也不写到它指向的地方）。
fn replace_file(path: &Path, content: &str) -> anyhow::Result<()> {
    if let Some(metadata) = lstat_optional(path)? {
        reject_symlink(&shown(path), &metadata)?;
    }
    write_file_atomic(path, content.as_bytes(), WRITE)?;
    Ok(())
}

fn remove_file_if_exists(path: &Path) -> anyhow::Result<()> {
    let Some(metadata) = lstat_optional(path)? else {
        return Ok(());
    };
    reject_symlink(&shown(path), &metadata)?;
    if !metadata.is_file() {
        return Err(error(format!("path '{}' is not a file", shown(path))).into());
    }
    fs::remove_file(path)?;
    Ok(())
}

/// 把文件退回原样：原来没有的删掉。
fn restore_file(path: &Path, content: Option<&str>) -> anyhow::Result<()> {
    match content {
        None => remove_file_if_exists(path),
        Some(content) => replace_file(path, content),
    }
}

/// 记忆目录不能是符号链接，也不能是文件（同旧版）。返回目录在不在。
pub fn check_root(root: &Path) -> anyhow::Result<bool> {
    let Some(metadata) = lstat_optional(root)? else {
        return Ok(false);
    };
    reject_symlink(&shown(root), &metadata)?;
    if !metadata.is_dir() {
        return Err(error(format!("path '{}' must be a directory", shown(root))).into());
    }
    Ok(true)
}

/// 读索引；没有时是空的。
pub(crate) fn read_entries(root: &Path) -> anyhow::Result<(Vec<IndexEntry>, Option<String>)> {
    let original = read_optional(&root.join(INDEX_FILENAME))?;
    let entries = match &original {
        None => Vec::new(),
        Some(text) => parse_index(text)?,
    };
    Ok((entries, original))
}

/// 全库不超过 256 KiB：别的记忆文件加上这次要写的记忆与索引（同旧版的算法）。
fn enforce_store_size(root: &Path, replaced: &str, replacement_bytes: usize) -> anyhow::Result<()> {
    let mut total = replacement_bytes as u64;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == replaced || name == INDEX_FILENAME || !name.ends_with(".md") {
            continue;
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        reject_symlink(&shown(&path), &metadata)?;
        if metadata.is_file() {
            total += metadata.len();
        }
    }
    if total > MAX_STORE_BYTES {
        return Err(error(format!("memory store would exceed {MAX_STORE_BYTES} bytes")).into());
    }
    Ok(())
}

/// 解析读的路径：只能是 `MEMORY.md` 或一个扁平的 `<名字>.md`。
fn resolve_memory_path(root: &Path, path: &str) -> Result<PathBuf, MemoryError> {
    if path.contains(['/', '\\']) || path.starts_with('.') || !path.ends_with(".md") {
        return Err(error(format!(
            "path '{path}' must be MEMORY.md or one flat <name>.md memory file"
        )));
    }
    if path != INDEX_FILENAME {
        validate_memory_name(&path[..path.len() - 3])?;
    }
    Ok(root.join(path))
}

/// 从第 `line_offset` 行起的字节位置；超出文件时拒绝。
fn line_start(content: &str, line_offset: i64) -> Result<usize, MemoryError> {
    if line_offset == 1 {
        return Ok(0);
    }
    let mut line = 1;
    for (index, byte) in content.bytes().enumerate() {
        if byte != b'\n' {
            continue;
        }
        line += 1;
        if line == line_offset {
            return Ok(index + 1);
        }
    }
    Err(error("line_offset exceeds file length"))
}

/// 取 `max_lines` 行之后的位置（含行尾的换行）。
fn line_end(content: &str, start: usize, max_lines: Option<i64>) -> usize {
    let Some(max_lines) = max_lines else {
        return content.len();
    };
    let mut seen = 1;
    for (index, byte) in content.bytes().enumerate().skip(start) {
        if byte != b'\n' {
            continue;
        }
        if seen == max_lines {
            return index + 1;
        }
        seen += 1;
    }
    content.len()
}

/// 截到 `max_bytes` 字节以内，不切开一个字符。
pub fn truncate_utf8(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut end = max_bytes;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

/// 读记忆文件或索引。
pub fn read(root: &Path, request: &ReadMemoryRequest) -> anyhow::Result<ReadMemoryResult> {
    if request.line_offset < 1 {
        return Err(error("line_offset must be a 1-indexed line number").into());
    }
    if request.max_lines.is_some_and(|max| max < 1) {
        return Err(error("max_lines must be a positive integer").into());
    }
    let path = resolve_memory_path(root, &request.path)?;
    check_root(root)?;
    let original = match lstat_optional(&path)? {
        Some(metadata) => {
            reject_symlink(&request.path, &metadata)?;
            if !metadata.is_file() {
                return Err(error(format!("path '{}' is not a file", request.path)).into());
            }
            String::from_utf8_lossy(&fs::read(&path)?).into_owned()
        }
        // 首次写入前记忆目录和索引都不存在：读索引返回空索引头，与运行环境展示的一致，
        // 不把“还没有记忆”报成调用失败；具名记忆缺失仍如实报错。
        None if request.path == INDEX_FILENAME => INDEX_HEADER.to_owned(),
        None => return Err(error(format!("path '{}' was not found", request.path)).into()),
    };
    let start = line_start(&original, request.line_offset)?;
    let end = line_end(&original, start, request.max_lines);
    let selected = &original[start..end];
    let content = truncate_utf8(selected, MAX_READ_BYTES);
    Ok(ReadMemoryResult {
        path: request.path.clone(),
        start_line_number: request.line_offset,
        content: content.to_owned(),
        truncated: end < original.len() || content.len() != selected.len(),
    })
}

/// 新建、替换或删除一条记忆，索引随之更新。调用方负责同一目录串行。
pub fn write(root: &Path, request: &WriteMemoryRequest) -> anyhow::Result<WriteMemoryResult> {
    let exists = check_root(root)?;
    match request {
        WriteMemoryRequest::Delete { name } => remove(root, name),
        WriteMemoryRequest::Upsert { .. } => {
            // 同 0.12：先建目录再校验输入
            if !exists {
                create_root(root)?;
            }
            upsert(root, request)
        }
    }
}

fn create_root(root: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, DIRECTORY_MODE);
    builder.create(root)
}

fn upsert(root: &Path, request: &WriteMemoryRequest) -> anyhow::Result<WriteMemoryResult> {
    let WriteMemoryRequest::Upsert {
        name,
        title,
        description,
        memory_type,
        content,
        why,
        how_to_apply,
    } = request
    else {
        unreachable!("upsert only");
    };
    validate_memory_name(name)?;
    validate_title(title)?;
    validate_description(description)?;
    byte_limit("content", content, MAX_CONTENT_BYTES)?;
    if content.trim().is_empty() {
        return Err(error("memory content must not be empty").into());
    }
    let blank =
        |value: &Option<String>| value.as_deref().is_none_or(|value| value.trim().is_empty());
    if matches!(memory_type, MemoryType::Feedback | MemoryType::Project)
        && (blank(why) || blank(how_to_apply))
    {
        let label = if *memory_type == MemoryType::Feedback {
            "Feedback"
        } else {
            "Project"
        };
        return Err(error(format!(
            "{label} memories require non-empty why and how_to_apply fields"
        ))
        .into());
    }
    if let Some(why) = why {
        byte_limit("why", why, MAX_CONTEXT_BYTES)?;
    }
    if let Some(how) = how_to_apply {
        byte_limit("how_to_apply", how, MAX_CONTEXT_BYTES)?;
    }

    let (title, title_redacted) = redact_secrets(title);
    let (description, description_redacted) = redact_secrets(description);
    let (content, content_redacted) = redact_secrets(content);
    let why = why.as_deref().map(redact_secrets);
    let how_to_apply = how_to_apply.as_deref().map(redact_secrets);
    // 去密钥可能改变长度与字符，再校验一次
    validate_title(&title)?;
    validate_description(&description)?;

    let (mut entries, _) = read_entries(root)?;
    let file_name = format!("{name}.md");
    let memory_path = root.join(&file_name);
    let previous = read_optional(&memory_path)?;
    let existing = entries.iter().position(|entry| entry.name == *name);
    let action = if previous.is_some() || existing.is_some() {
        WriteAction::Updated
    } else {
        WriteAction::Created
    };
    let entry = IndexEntry {
        name: name.clone(),
        title,
        description: description.clone(),
    };
    match existing {
        Some(index) => entries[index] = entry,
        None => entries.push(entry),
    }
    let index = render_index(&entries);
    let memory = render_memory(&MemoryDocument {
        name,
        description: &description,
        memory_type: *memory_type,
        content: &content,
        why: why.as_ref().map(|(text, _)| text.as_str()),
        how_to_apply: how_to_apply.as_ref().map(|(text, _)| text.as_str()),
    });
    enforce_store_size(root, &file_name, index.len() + memory.len())?;

    replace_file(&memory_path, &memory)?;
    if let Err(error) = replace_file(&root.join(INDEX_FILENAME), &index) {
        restore_file(&memory_path, previous.as_deref())?;
        return Err(error);
    }
    let redacted = title_redacted
        || description_redacted
        || content_redacted
        || why.is_some_and(|(_, redacted)| redacted)
        || how_to_apply.is_some_and(|(_, redacted)| redacted);
    Ok(WriteMemoryResult {
        path: file_name,
        action,
        redacted,
        notice: redacted.then(|| {
            "Secret-like values were replaced with [REDACTED_SECRET]. Do not store secrets in memory."
                .to_owned()
        }),
    })
}

fn remove(root: &Path, name: &str) -> anyhow::Result<WriteMemoryResult> {
    validate_memory_name(name)?;
    let (entries, original) = read_entries(root)?;
    let file_name = format!("{name}.md");
    let memory_path = root.join(&file_name);
    let previous = read_optional(&memory_path)?;
    let remaining: Vec<IndexEntry> = entries
        .iter()
        .filter(|entry| entry.name != name)
        .cloned()
        .collect();
    if previous.is_none() && remaining.len() == entries.len() {
        return Err(error(format!("memory '{name}' does not exist")).into());
    }
    let index_path = root.join(INDEX_FILENAME);
    replace_file(&index_path, &render_index(&remaining))?;
    if let Err(error) = remove_file_if_exists(&memory_path) {
        restore_file(&index_path, original.as_deref())?;
        return Err(error);
    }
    Ok(WriteMemoryResult {
        path: file_name,
        action: WriteAction::Deleted,
        redacted: false,
        notice: None,
    })
}

/// 记忆库的读写；同一目录的写入在本对象里串行（旧版是进程内每个目录一把锁）。
#[derive(Default)]
pub struct MemoryStore {
    locks: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
}

/// 记忆库当前容量统计（供定期整理门禁判断）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StoreStats {
    pub entry_count: usize,
    pub total_bytes: u64,
}

/// 统计一个记忆库的索引条数与 `.md` 总字节数；目录不存在返回全 0。
pub fn store_stats(root: &Path) -> anyhow::Result<StoreStats> {
    if !check_root(root)? {
        return Ok(StoreStats::default());
    }
    let (entries, _) = read_entries(root)?;
    let mut total_bytes = 0u64;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".md") {
            continue;
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        if !metadata.file_type().is_symlink() && metadata.is_file() {
            total_bytes += metadata.len();
        }
    }
    Ok(StoreStats {
        entry_count: entries.len(),
        total_bytes,
    })
}

impl MemoryStore {
    fn root_lock(&self, root: &Path) -> Arc<tokio::sync::Mutex<()>> {
        self.locks
            .lock()
            .unwrap()
            .entry(root.to_path_buf())
            .or_default()
            .clone()
    }

    pub async fn read(
        &self,
        root: PathBuf,
        request: ReadMemoryRequest,
    ) -> anyhow::Result<ReadMemoryResult> {
        tokio::task::spawn_blocking(move || read(&root, &request)).await?
    }

    pub async fn write(
        &self,
        root: PathBuf,
        request: WriteMemoryRequest,
    ) -> anyhow::Result<WriteMemoryResult> {
        let lock = self.root_lock(&root);
        let _held = lock.lock().await;
        tokio::task::spawn_blocking(move || write(&root, &request)).await?
    }

    /// 持有目录串行锁在阻塞线程里执行一组读写操作（用于整理落盘时的指纹核对、备份与批量应用）。
    pub async fn with_root_lock<T, F>(&self, root: PathBuf, task: F) -> anyhow::Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Path) -> anyhow::Result<T> + Send + 'static,
    {
        let lock = self.root_lock(&root);
        let _held = lock.lock().await;
        tokio::task::spawn_blocking(move || task(&root)).await?
    }
}

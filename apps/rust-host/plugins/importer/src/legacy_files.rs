//! 旧版数据的只读访问层（同 0.12 的 `LegacyFiles`）：导入器读旧数据只经这里。
//!
//! 旧数据只读是用户能回退旧版本的前提，所以这里只有读的方法（SQLite 库拷到系统临时目录再读，见 `query_rows`）。
//! 读取限定在配置给出的来源里（`FTAI_HOME` 与旧版的偏好文件，另查本地项目配置、读消息明确引用的本机图片），导入器读了哪些旧数据
//! 一处可查。这是约束导入器自己的边界，不是安全边界（旧数据本就是用户自己的），所以只按路径字面判断，不跟随符号链接核对真实位置。
//!
//! 文件不存在是正常情况（没装过旧版，或旧版没写过这个文件）：返回 None 或空列表。存在却读不了、或内容不是合法 JSON 时返回
//! [`ImportError`]，由执行器记为这一项（或这一类）失败。文本按 0.12（Node）读不出的大小算作 `legacy-too-large`：旧版读同一个
//! 文件时同样读不出，调用方照旧版的做法处理。

use std::path::{Component, Path, PathBuf};

use serde_json::{Map, Value};

use crate::errors::{ImportError, is_missing_path};
use crate::legacy::js::normalize_numbers;

/// V8 的字符串长度上限（UTF-16 码元，64 位平台）：0.12 与旧版读超过它的文本时报错。
const MAX_STRING_LENGTH: usize = (1 << 29) - 24;
/// Node 的 `readFile` 一次最多读 2 GiB。
const MAX_READ_BYTES: u64 = (1 << 31) - 1;
/// 旧版用户图片的大小上限。
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

fn unreadable(path: &str, cause: impl std::fmt::Display) -> ImportError {
    ImportError::new("legacy-unreadable", format!("cannot read {path}: {cause}"))
}

fn too_large(label: &str) -> ImportError {
    ImportError::new("legacy-too-large", format!("{label} is too large to read"))
}

fn malformed_json(label: &str, cause: impl std::fmt::Display) -> ImportError {
    ImportError::new(
        "legacy-malformed",
        format!("{label} is not valid JSON: {cause}"),
    )
}

/// 按 UTF-8 解码（不合法的字节换成 U+FFFD，同 Node 的 `readFile(path, 'utf8')`），超过 V8 字符串上限时为 None。
fn decode(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes).into_owned();
    // UTF-16 码元数不超过 UTF-8 字节数（替换字符也是一个字节换一个码元），字节数在上限以内时不必数
    if bytes.len() > MAX_STRING_LENGTH && text.encode_utf16().count() > MAX_STRING_LENGTH {
        return None;
    }
    Some(text)
}

pub struct LegacyFiles {
    root: PathBuf,
    preferences_file: Option<PathBuf>,
}

impl LegacyFiles {
    /// `ftai_home` 是旧版的数据目录（`~/.ftai`）；`preferences_file` 是旧版 Electron userData 下的 `preferences.json`，不给出时不读偏好。
    pub fn new(ftai_home: &Path, preferences_file: Option<&Path>) -> LegacyFiles {
        LegacyFiles {
            root: ftai_home.to_path_buf(),
            preferences_file: preferences_file.map(Path::to_path_buf),
        }
    }

    /// 旧版的数据目录（`FTAI_HOME`）。
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// `FTAI_HOME` 下的相对路径转成绝对路径；绝对路径或越出 `FTAI_HOME` 的路径报错（导入器的编程错误）。`""` 是 `FTAI_HOME` 本身。
    /// 按字面规整 `.` 与 `..`（同 Node 的 `path.resolve`），不访问文件系统。
    pub fn path(&self, relative: &str) -> Result<PathBuf, ImportError> {
        let outside = || {
            ImportError::new(
                "legacy-path",
                format!("not a path under FTAI_HOME: {relative}"),
            )
        };
        let mut parts: Vec<&std::ffi::OsStr> = Vec::new();
        for component in Path::new(relative).components() {
            match component {
                Component::Normal(part) => parts.push(part),
                Component::CurDir => {}
                Component::ParentDir => {
                    parts.pop().ok_or_else(outside)?;
                }
                Component::RootDir | Component::Prefix(_) => return Err(outside()),
            }
        }
        Ok(parts
            .iter()
            .fold(self.root.clone(), |path, part| path.join(part)))
    }

    /// 读文本文件；不存在时为 None。
    pub async fn read_text(&self, relative: &str) -> Result<Option<String>, ImportError> {
        read_text_at(&self.path(relative)?, relative).await
    }

    /// 读二进制文件（用户附件旧版暂存的副本）；不存在时为 None。
    pub async fn read_bytes(&self, relative: &str) -> Result<Option<Vec<u8>>, ImportError> {
        match tokio::fs::read(self.path(relative)?).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(unreadable(relative, error)),
        }
    }

    /// 旧版用户图片没有暂存副本，只能读消息里记录的本机绝对路径（包括剪贴板的临时 PNG，`file:` URL 也认）。这是旧数据读取范围的
    /// 明确例外：不接受网络 URL 或相对路径，不下载，也不改原文件。图片已经不在或超过 20 MiB 时为 None（留作旧内容记录）；
    /// 其他读错误照实报出，交给导入报告。
    pub async fn read_image_attachment(&self, path: &str) -> Result<Option<Vec<u8>>, ImportError> {
        let absolute = if path.starts_with("file:") {
            match file_url_path(path) {
                Some(absolute) => absolute,
                None => return Ok(None),
            }
        } else {
            PathBuf::from(path)
        };
        if !absolute.is_absolute() {
            return Ok(None);
        }
        let metadata = match tokio::fs::metadata(&absolute).await {
            Ok(metadata) => metadata,
            Err(error) if is_missing_path(&error) => return Ok(None),
            Err(error) => return Err(unreadable(path, error)),
        };
        if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES {
            return Ok(None);
        }
        match tokio::fs::read(&absolute).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if is_missing_path(&error) => Ok(None),
            Err(error) => Err(unreadable(path, error)),
        }
    }

    /// 读一个 rollout：同名的明文与 `.zst` 都在时以明文为准（旧版的读取顺序），只有压缩版时解压。带不带 `.zst` 后缀都可以；
    /// 两种都不在时为 None。
    pub async fn read_rollout(&self, relative: &str) -> Result<Option<String>, ImportError> {
        let plain = relative.strip_suffix(".zst").unwrap_or(relative);
        if let Some(text) = self.read_text(plain).await? {
            return Ok(Some(text));
        }
        let compressed = format!("{plain}.zst");
        let Some(bytes) = self.read_bytes(&compressed).await? else {
            return Ok(None);
        };
        let decompressed = tokio::task::spawn_blocking(move || zstd::decode_all(bytes.as_slice()))
            .await
            .map_err(|error| unreadable(&compressed, error))?
            .map_err(|error| unreadable(&compressed, error))?;
        decode(&decompressed)
            .map(Some)
            .ok_or_else(|| too_large(&compressed))
    }

    /// 读 JSON 文件（不校验形状，由调用方校验）；不存在时为 None。
    pub async fn read_json(&self, relative: &str) -> Result<Option<Value>, ImportError> {
        match self.read_text(relative).await? {
            None => Ok(None),
            Some(text) => {
                let mut value: Value =
                    serde_json::from_str(&text).map_err(|error| malformed_json(relative, error))?;
                normalize_numbers(&mut value);
                Ok(Some(value))
            }
        }
    }

    /// 列出目录里的条目名（顺序不定）；目录不存在时为空列表。
    pub async fn list(&self, relative: &str) -> Result<Vec<String>, ImportError> {
        let mut entries = match tokio::fs::read_dir(self.path(relative)?).await {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(unreadable(relative, error)),
        };
        let mut names = Vec::new();
        while let Some(entry) = entries
            .next_entry()
            .await
            .map_err(|error| unreadable(relative, error))?
        {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
        Ok(names)
    }

    /// 递归列出目录下的文件（不跟随符号链接），返回相对 `FTAI_HOME`、以 `/` 分隔的路径，顺序不定；目录不存在时为空列表。
    pub async fn list_files(&self, relative: &str) -> Result<Vec<String>, ImportError> {
        let (root, start) = (self.root.clone(), self.path(relative)?);
        let label = relative.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut files = Vec::new();
            let mut pending = vec![start.clone()];
            while let Some(dir) = pending.pop() {
                let entries = match std::fs::read_dir(&dir) {
                    Ok(entries) => entries,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound && dir == start => {
                        return Ok(Vec::new());
                    }
                    Err(error) => return Err(unreadable(&label, error)),
                };
                for entry in entries {
                    let entry = entry.map_err(|error| unreadable(&label, error))?;
                    let kind = entry
                        .file_type()
                        .map_err(|error| unreadable(&label, error))?;
                    if kind.is_dir() {
                        pending.push(entry.path());
                    } else if kind.is_file() {
                        let path = entry.path();
                        let relative = path.strip_prefix(&root).unwrap_or(&path);
                        let parts: Vec<String> = relative
                            .components()
                            .map(|part| part.as_os_str().to_string_lossy().into_owned())
                            .collect();
                        files.push(parts.join("/"));
                    }
                }
            }
            Ok(files)
        })
        .await
        .map_err(|error| unreadable(relative, error))?
    }

    /// 本地项目里有没有旧版的项目配置（`<项目目录>/.ftai/config.toml`）。新版不导入它，只在报告里列出，所以只查在不在。
    /// 项目目录不是绝对路径时当作没有。
    pub async fn project_config_exists(&self, folder: &str) -> Result<bool, ImportError> {
        if !Path::new(folder).is_absolute() {
            return Ok(false);
        }
        let path = Path::new(folder).join(".ftai").join("config.toml");
        match tokio::fs::metadata(&path).await {
            Ok(_) => Ok(true),
            Err(error) if is_missing_path(&error) => Ok(false),
            Err(error) => Err(unreadable(&path.to_string_lossy(), error)),
        }
    }

    /// 只读地查旧版的一个 SQLite 库（goal）。
    ///
    /// 旧版的库是 WAL 模式：最近的写入可能还在旁边的 `-wal` 里没合并回库文件（旧版被强制结束时不合并），旧版还在运行时库文件也可能
    /// 正合并到一半，单读库文件会漏数据或读到损坏的页。所以不打开原文件：把库文件连同 `-wal` 拷到临时目录，打开副本时 SQLite 会把
    /// WAL 合并进来，原目录里也不会多出 `-shm` 之类的文件。拷贝前后库文件或 WAL 变了，说明旧版正在写：按读不了处理（下次再读），
    /// 不把拷到一半的副本当成损坏。返回结果行（列名 → 值）；库文件不存在时为空列表。库已损坏时为 `legacy-malformed`，其他读不了的
    /// 情况为 `legacy-unreadable`。
    pub async fn query_rows(
        &self,
        relative: &str,
        sql: &str,
    ) -> Result<Vec<Map<String, Value>>, ImportError> {
        let (path, label, sql) = (self.path(relative)?, relative.to_owned(), sql.to_owned());
        tokio::task::spawn_blocking(move || query_copy(&path, &label, &sql))
            .await
            .map_err(|error| unreadable(relative, error))?
    }

    /// 读旧版的偏好（Electron 主进程的 `preferences.json`，顶层是键值对象）；没给出偏好文件或文件不存在时为 None。
    pub async fn read_preferences(&self) -> Result<Option<Map<String, Value>>, ImportError> {
        let Some(file) = &self.preferences_file else {
            return Ok(None);
        };
        let Some(text) = read_text_at(file, "preferences.json").await? else {
            return Ok(None);
        };
        match serde_json::from_str(&text)
            .map_err(|error| malformed_json("preferences.json", error))?
        {
            Value::Object(preferences) => Ok(Some(preferences)),
            _ => Err(ImportError::new(
                "legacy-malformed",
                "preferences.json is not a JSON object",
            )),
        }
    }
}

/// 读文本文件；不存在时为 None，超过 0.12 读得出的大小时为 `legacy-too-large`。
async fn read_text_at(path: &Path, label: &str) -> Result<Option<String>, ImportError> {
    let size = match tokio::fs::metadata(path).await {
        Ok(metadata) => metadata.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(unreadable(label, error)),
    };
    if size > MAX_READ_BYTES {
        return Err(too_large(label));
    }
    let bytes = match tokio::fs::read(path).await {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(unreadable(label, error)),
    };
    decode(&bytes).map(Some).ok_or_else(|| too_large(label))
}

/// `file:` URL 转成本机路径，同 Node 的 `fileURLToPath`：转不了（不是合法 URL、带主机名、路径里编码了分隔符）时为 None。
fn file_url_path(url: &str) -> Option<PathBuf> {
    let parsed = url::Url::parse(url).ok()?;
    if parsed.scheme() != "file" {
        return None;
    }
    let encoded_separator = parsed.path().to_ascii_lowercase().contains("%2f")
        || (cfg!(windows) && parsed.path().to_ascii_lowercase().contains("%5c"));
    if encoded_separator {
        return None;
    }
    parsed.to_file_path().ok()
}

/// 文件的大小与修改时间，拷贝前后比对用；不存在时为 None。
fn file_state(path: &Path) -> std::io::Result<Option<(u64, std::time::SystemTime)>> {
    match std::fs::metadata(path) {
        Ok(metadata) => Ok(Some((metadata.len(), metadata.modified()?))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn query_copy(path: &Path, label: &str, sql: &str) -> Result<Vec<Map<String, Value>>, ImportError> {
    let wal = PathBuf::from(format!("{}-wal", path.display()));
    let states = || -> std::io::Result<_> { Ok((file_state(path)?, file_state(&wal)?)) };
    let before = states().map_err(|error| unreadable(label, error))?;
    if before.0.is_none() {
        return Ok(Vec::new());
    }
    // 同一进程里可能同时读几次（并发的导入单元、并行的测试）：时间戳在 macOS 上只到微秒、会重复，所以名字带进程内的序号
    static COPIES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "ftai-import-{}-{}-{}",
        std::process::id(),
        COPIES.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos())
    ));
    std::fs::create_dir(&dir).map_err(|error| unreadable(label, error))?;
    let result = (|| {
        let copy = dir.join(path.file_name().unwrap_or_default());
        std::fs::copy(path, &copy).map_err(|error| unreadable(label, error))?;
        if before.1.is_some() {
            std::fs::copy(&wal, format!("{}-wal", copy.display()))
                .map_err(|error| unreadable(label, error))?;
        }
        let after = states().map_err(|error| unreadable(label, error))?;
        if after != before {
            return Err(unreadable(
                label,
                "changed while being copied, the previous version may still be running",
            ));
        }
        let fail = |error: rusqlite::Error| {
            let corrupt = matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
            );
            if corrupt {
                ImportError::new("legacy-malformed", format!("{label} is damaged: {error}"))
            } else {
                unreadable(label, error)
            }
        };
        let connection = rusqlite::Connection::open(&copy).map_err(fail)?;
        // 先读一次库结构：不是库或已损坏的文件在这里就报出来（同 0.12 打开库时），不等查询碰到它
        connection
            .query_row("PRAGMA schema_version", [], |row| row.get::<_, i64>(0))
            .map_err(fail)?;
        let mut statement = connection.prepare(sql).map_err(fail)?;
        let columns: Vec<String> = statement
            .column_names()
            .into_iter()
            .map(str::to_owned)
            .collect();
        let rows = statement
            .query_map([], |row| {
                let mut values = Map::new();
                for (index, column) in columns.iter().enumerate() {
                    let value = match row.get_ref(index)? {
                        rusqlite::types::ValueRef::Null => Value::Null,
                        rusqlite::types::ValueRef::Integer(number) => Value::from(number),
                        rusqlite::types::ValueRef::Real(number) => {
                            serde_json::Number::from_f64(number).map_or(Value::Null, Value::Number)
                        }
                        rusqlite::types::ValueRef::Text(text) => {
                            Value::String(String::from_utf8_lossy(text).into_owned())
                        }
                        rusqlite::types::ValueRef::Blob(bytes) => {
                            Value::Array(bytes.iter().map(|byte| Value::from(*byte)).collect())
                        }
                    };
                    values.insert(column.clone(), value);
                }
                Ok(values)
            })
            .map_err(fail)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(fail)
    })();
    // 临时副本删不掉不影响导入，留在系统临时目录里由系统清理
    let _ = std::fs::remove_dir_all(&dir);
    result
}

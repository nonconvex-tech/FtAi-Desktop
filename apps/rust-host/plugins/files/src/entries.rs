//! 按绝对路径列目录、取元数据、读写文件，行为同 0.12 的 `entries.ts`（旧版 app-server 的 `fs/*`）。
//! 不限制范围：调用方是本机的界面，旧版同样能读写任意路径。

use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use ftai_remote::RemoteError;
use serde_json::json;

use crate::types::{DirectoryEntry, FileMetadata};

/// 单次读取上限，同旧版。界面自己另有更小的上限（文件查看 10MB），这里只防止误读超大文件。
pub const MAX_READ_BYTES: u64 = 512 * 1024 * 1024;

fn unreadable(path: &Path, message: impl std::fmt::Display) -> RemoteError {
    let message = message.to_string();
    RemoteError::new(
        "ftai-files/unreadable",
        format!("cannot read \"{}\": {message}", path.display()),
    )
    .with_details(json!({ "path": path.to_string_lossy(), "message": message }))
}

/// 要求绝对路径，按词法规范化（折叠 `.` 与 `..`，不解析符号链接），同 Node 的 `path.resolve`。
pub fn absolute_path(path: &str) -> Result<PathBuf, RemoteError> {
    let raw = Path::new(path);
    if !raw.is_absolute() {
        return Err(RemoteError::new(
            "ftai-files/invalid-path",
            format!("path must be absolute: \"{path}\""),
        )
        .with_details(json!({ "path": path })));
    }
    let mut normalized = PathBuf::new();
    for component in raw.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Ok(normalized)
}

/// 真实路径（解析符号链接），同 Node 的 `fs.realpath`：Windows 上 `canonicalize` 给的是 `\\?\C:\…` 形式，
/// 盘符路径去掉这个前缀，界面上显示与 0.12 相同。
pub fn real_path(path: &Path) -> std::io::Result<PathBuf> {
    let real = std::fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        let text = real.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\")
            && rest.as_bytes().get(1) == Some(&b':')
        {
            return Ok(PathBuf::from(rest));
        }
    }
    Ok(real)
}

/// 列出目录的直接子项，顺序是系统返回的原始顺序（排序由界面做）。读不到元数据的项（断开的符号链接等）不列出，同旧版。
pub fn list_directory(path: &str) -> Result<Vec<DirectoryEntry>, RemoteError> {
    let directory = absolute_path(path)?;
    let entries = std::fs::read_dir(&directory).map_err(|error| unreadable(&directory, error))?;
    Ok(entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let info = std::fs::metadata(entry.path()).ok()?;
            Some(DirectoryEntry {
                name: entry.file_name().to_string_lossy().into_owned(),
                is_directory: info.is_dir(),
                is_file: info.is_file(),
            })
        })
        .collect())
}

/// 毫秒时间取整；取不到或早于 1970 的记为 0，同旧版。
fn epoch_ms(time: std::io::Result<std::time::SystemTime>) -> u64 {
    time.ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// 取元数据。断开的符号链接读不到目标，按读不到处理。
pub fn file_metadata(path: &str) -> Result<FileMetadata, RemoteError> {
    let target = absolute_path(path)?;
    let info = std::fs::metadata(&target).map_err(|error| unreadable(&target, error))?;
    let link = std::fs::symlink_metadata(&target).map_err(|error| unreadable(&target, error))?;
    Ok(FileMetadata {
        is_directory: info.is_dir(),
        is_file: info.is_file(),
        is_symlink: link.file_type().is_symlink(),
        size: info.len(),
        created_at_ms: epoch_ms(info.created()),
        modified_at_ms: epoch_ms(info.modified()),
    })
}

/// 读出普通文件的全部字节。以非阻塞方式打开：路径是 FIFO 时不会卡住，随后按「不是普通文件」拒绝。
pub fn read_file_bytes(path: &str) -> Result<Vec<u8>, RemoteError> {
    use std::io::Read;
    let target = absolute_path(path)?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut file = options
        .open(&target)
        .map_err(|error| unreadable(&target, error))?;
    let info = file
        .metadata()
        .map_err(|error| unreadable(&target, error))?;
    if !info.is_file() {
        return Err(unreadable(&target, "not a file"));
    }
    if info.len() > MAX_READ_BYTES {
        return Err(unreadable(
            &target,
            format!("file is too large to read: limit is {MAX_READ_BYTES} bytes"),
        ));
    }
    let mut data = Vec::with_capacity(info.len() as usize);
    file.read_to_end(&mut data)
        .map_err(|error| unreadable(&target, error))?;
    Ok(data)
}

/// 以 UTF-8 写入文本，规则同 [`write_file_bytes`]。报告导出与表格导出 CSV 用它。
pub fn write_text_file(path: &str, text: &str) -> Result<(), RemoteError> {
    write_file_bytes(path, text.as_bytes())
}

/// 写入字节：不存在就创建、存在就覆盖，不创建上级目录，同旧版的写文本。表格导出 Excel 用它。
pub fn write_file_bytes(path: &str, bytes: &[u8]) -> Result<(), RemoteError> {
    let target = absolute_path(path)?;
    std::fs::write(&target, bytes).map_err(|error| {
        let message = error.to_string();
        RemoteError::new(
            "ftai-files/write-failed",
            format!("cannot write \"{}\": {message}", target.display()),
        )
        .with_details(json!({ "path": target.to_string_lossy(), "message": message }))
    })
}

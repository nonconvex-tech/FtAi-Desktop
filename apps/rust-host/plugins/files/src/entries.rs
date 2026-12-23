//! 按绝对路径列目录、取元数据、读写文件，行为同 0.12 的 `entries.ts`（旧版 app-server 的 `fs/*`）。
//! 不限制范围：调用方是本机的界面，旧版同样能读写任意路径。

use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::UNIX_EPOCH;

use ftai_remote::RemoteError;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::types::{CheckedTextRead, DirectoryEntry, FileMetadata, WriteTextCheckedResult};

/// 单次读取上限，同旧版。界面自己另有更小的上限（文件查看 10MB），这里只防止误读超大文件。
pub const MAX_READ_BYTES: u64 = 512 * 1024 * 1024;

/// 轻量代码编辑器允许在线编辑的文本体积上限（2 MB）；超出退回只读预览。
pub const EDITABLE_TEXT_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// 判定二进制文件的采样字节数：前 8 KB 含 NUL 字节即按二进制处理。
const BINARY_SAMPLE_BYTES: usize = 8192;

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

/// 计算字节切片的 SHA-256 十六进制小写摘要。
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// 受保护的 Agent / Git 钩子配置文件不启用自动保存，须用户显式点击「保存」以防误改立即生效。
pub fn is_protected_config_path(path: &Path) -> bool {
    let parts: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(os) => Some(os.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect();
    let Some(file_name) = parts.last().map(String::as_str) else {
        return false;
    };
    if file_name == ".mcp.json" {
        return true;
    }
    if parts
        .iter()
        .any(|segment| segment == ".claude" || segment == ".husky")
    {
        return true;
    }
    for pair in parts.windows(2) {
        if pair[0] == ".git" && pair[1] == "hooks" {
            return true;
        }
        if (pair[0] == ".ftai" || pair[0] == ".cursor")
            && matches!(
                pair[1].as_str(),
                "mcp.json" | "settings.json" | "config.json"
            )
        {
            return true;
        }
    }
    false
}

/// 打开普通文件（Unix 上带 O_NONBLOCK 防止 FIFO 阻塞）并读取其字节。
fn open_regular_file(target: &Path) -> std::io::Result<(std::fs::File, std::fs::Metadata)> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(target)?;
    let info = file.metadata()?;
    Ok((file, info))
}

/// 读取供轻量编辑器使用的文本快照：返回 SHA-256 哈希、超限/二进制标记及是否禁用自动保存。
pub fn read_text_checked(path: &str) -> Result<CheckedTextRead, RemoteError> {
    let target = absolute_path(path)?;
    let protected = is_protected_config_path(&target);
    let info = match std::fs::metadata(&target) {
        Ok(info) => info,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(CheckedTextRead {
                exists: false,
                is_directory: false,
                too_large: false,
                binary: false,
                text: None,
                hash: None,
                size_bytes: 0,
                has_replacement_chars: false,
                saves_only_on_press: protected,
            });
        }
        Err(error) => return Err(unreadable(&target, error)),
    };
    if info.is_dir() {
        return Ok(CheckedTextRead {
            exists: true,
            is_directory: true,
            too_large: false,
            binary: false,
            text: None,
            hash: None,
            size_bytes: 0,
            has_replacement_chars: false,
            saves_only_on_press: false,
        });
    }
    if !info.is_file() {
        return Err(unreadable(&target, "not a file"));
    }
    let size_bytes = info.len();
    if size_bytes > EDITABLE_TEXT_MAX_BYTES {
        return Ok(CheckedTextRead {
            exists: true,
            is_directory: false,
            too_large: true,
            binary: false,
            text: None,
            hash: None,
            size_bytes,
            has_replacement_chars: false,
            saves_only_on_press: protected,
        });
    }
    let (mut file, opened_info) =
        open_regular_file(&target).map_err(|error| unreadable(&target, error))?;
    if !opened_info.is_file() {
        return Err(unreadable(&target, "not a file"));
    }
    let mut bytes = Vec::with_capacity(opened_info.len() as usize);
    file.read_to_end(&mut bytes)
        .map_err(|error| unreadable(&target, error))?;
    let sample_len = bytes.len().min(BINARY_SAMPLE_BYTES);
    if bytes[..sample_len].contains(&0) {
        return Ok(CheckedTextRead {
            exists: true,
            is_directory: false,
            too_large: false,
            binary: true,
            text: None,
            hash: None,
            size_bytes: bytes.len() as u64,
            has_replacement_chars: false,
            saves_only_on_press: protected,
        });
    }
    let hash = sha256_hex(&bytes);
    let actual_size = bytes.len() as u64;
    let (text, has_replacement_chars) = match String::from_utf8(bytes) {
        Ok(valid) => {
            let has_replacement = valid.contains('\u{FFFD}');
            (valid, has_replacement)
        }
        Err(err) => {
            let lossy = String::from_utf8_lossy(err.as_bytes()).into_owned();
            (lossy, true)
        }
    };
    Ok(CheckedTextRead {
        exists: true,
        is_directory: false,
        too_large: false,
        binary: false,
        text: Some(text),
        hash: Some(hash),
        size_bytes: actual_size,
        has_replacement_chars,
        saves_only_on_press: protected || has_replacement_chars,
    })
}

/// 带校验的写入按文件排队用的锁。按路径散列到固定几把，不同文件偶尔共用一把只是多等一次写入，不必记录和回收。
static WRITE_LOCKS: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];

/// 占住一个文件的写入，直到返回值释放。以解析后的真实路径为准：符号链接、Windows 的大小写与斜杠写法都落到同一把锁；
/// 文件不存在时解析不了，用传入的路径。
fn lock_writes(target: &Path) -> MutexGuard<'static, ()> {
    let real = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let slot = BuildHasherDefault::<DefaultHasher>::default().hash_one(&real);
    WRITE_LOCKS[slot as usize % WRITE_LOCKS.len()]
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// 带 `expected_hash` 乐观并发校验的文本写入：磁盘内容变化或文件消失时拒绝覆盖并交由前端冲突横幅决策。
///
/// 请求在各自的线程上执行，「核对哈希」到「写完」必须整段占住这个文件：否则两次写入会都通过核对，
/// 再交错着写，磁盘上留下两份内容的混合。
pub fn write_text_checked(
    path: &str,
    text: &str,
    expected_hash: Option<&str>,
) -> Result<WriteTextCheckedResult, RemoteError> {
    let target = absolute_path(path)?;
    let _writing = lock_writes(&target);
    if let Some(expected) = expected_hash {
        match open_regular_file(&target) {
            Ok((mut file, info)) => {
                if !info.is_file() {
                    return Ok(WriteTextCheckedResult::Denied {
                        reason: "target is not a regular file".to_string(),
                    });
                }
                let mut current_bytes = Vec::with_capacity(info.len() as usize);
                if let Err(error) = file.read_to_end(&mut current_bytes) {
                    if error.kind() == std::io::ErrorKind::PermissionDenied {
                        return Ok(WriteTextCheckedResult::Denied {
                            reason: error.to_string(),
                        });
                    }
                    return Err(unreadable(&target, error));
                }
                let current_hash = sha256_hex(&current_bytes);
                if current_hash != expected {
                    return Ok(WriteTextCheckedResult::Conflict { current_hash });
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(WriteTextCheckedResult::Missing);
            }
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                return Ok(WriteTextCheckedResult::Denied {
                    reason: error.to_string(),
                });
            }
            Err(error) => return Err(unreadable(&target, error)),
        }
    }
    let bytes = text.as_bytes();
    if let Err(error) = std::fs::write(&target, bytes) {
        if error.kind() == std::io::ErrorKind::PermissionDenied {
            return Ok(WriteTextCheckedResult::Denied {
                reason: error.to_string(),
            });
        }
        let message = error.to_string();
        return Err(RemoteError::new(
            "ftai-files/write-failed",
            format!("cannot write \"{}\": {message}", target.display()),
        )
        .with_details(json!({ "path": target.to_string_lossy(), "message": message })));
    }
    Ok(WriteTextCheckedResult::Ok {
        hash: sha256_hex(bytes),
        size_bytes: bytes.len() as u64,
    })
}

/// 新建文件：若目标已存在则拒绝，避免误覆盖；上级目录不存在时自动创建。
pub fn create_file(path: &str, text: &str) -> Result<(), RemoteError> {
    let target = absolute_path(path)?;
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(RemoteError::new(
            "ftai-files/already-exists",
            format!("path already exists: \"{}\"", target.display()),
        )
        .with_details(json!({ "path": target.to_string_lossy() })));
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            RemoteError::new(
                "ftai-files/write-failed",
                format!(
                    "cannot create parent directory \"{}\": {error}",
                    parent.display()
                ),
            )
        })?;
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|error| {
            let code = if error.kind() == std::io::ErrorKind::AlreadyExists {
                "ftai-files/already-exists"
            } else {
                "ftai-files/write-failed"
            };
            RemoteError::new(
                code,
                format!("cannot create \"{}\": {error}", target.display()),
            )
            .with_details(json!({ "path": target.to_string_lossy(), "message": error.to_string() }))
        })?;
    use std::io::Write;
    file.write_all(text.as_bytes()).map_err(|error| {
        RemoteError::new(
            "ftai-files/write-failed",
            format!("cannot write \"{}\": {error}", target.display()),
        )
    })
}

/// 新建目录：若目标已存在则拒绝。
pub fn create_dir(path: &str) -> Result<(), RemoteError> {
    let target = absolute_path(path)?;
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(RemoteError::new(
            "ftai-files/already-exists",
            format!("path already exists: \"{}\"", target.display()),
        )
        .with_details(json!({ "path": target.to_string_lossy() })));
    }
    std::fs::create_dir_all(&target).map_err(|error| {
        RemoteError::new(
            "ftai-files/write-failed",
            format!("cannot create directory \"{}\": {error}", target.display()),
        )
        .with_details(json!({ "path": target.to_string_lossy(), "message": error.to_string() }))
    })
}

/// 重命名或移动文件/目录：不允许覆盖已存在的无关目标，允许大小写敏感度不同的同名改大小写。
pub fn rename_entry(from: &str, to: &str) -> Result<(), RemoteError> {
    let src = absolute_path(from)?;
    let dst = absolute_path(to)?;
    if src == dst {
        return Ok(());
    }
    if std::fs::symlink_metadata(&src).is_err() {
        return Err(RemoteError::new(
            "ftai-files/not-found",
            format!("source path does not exist: \"{}\"", src.display()),
        ));
    }
    let case_only = src
        .to_string_lossy()
        .eq_ignore_ascii_case(&dst.to_string_lossy());
    if !case_only && std::fs::symlink_metadata(&dst).is_ok() {
        return Err(RemoteError::new(
            "ftai-files/already-exists",
            format!("target path already exists: \"{}\"", dst.display()),
        ));
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            RemoteError::new(
                "ftai-files/write-failed",
                format!(
                    "cannot create parent directory \"{}\": {error}",
                    parent.display()
                ),
            )
        })?;
    }
    std::fs::rename(&src, &dst).map_err(|error| {
        RemoteError::new(
            "ftai-files/write-failed",
            format!(
                "cannot rename \"{}\" to \"{}\": {error}",
                src.display(),
                dst.display()
            ),
        )
    })
}

/// 跨目录递归拷贝（用于跨卷移入回收站时的降级路径）。
fn copy_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(src)?;
    if meta.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        std::fs::copy(src, dst)?;
    }
    Ok(())
}

/// 为回收站目标挑选不冲突的文件名。
fn unique_trash_target(trash_dir: &Path, file_name: &std::ffi::OsStr) -> PathBuf {
    let candidate = trash_dir.join(file_name);
    if std::fs::symlink_metadata(&candidate).is_err() {
        return candidate;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let raw = file_name.to_string_lossy();
    let (stem, ext) = match raw.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, Some(e)),
        _ => (raw.as_ref(), None),
    };
    for attempt in 0..1000u32 {
        let suffix = if attempt == 0 {
            format!("-{stamp}")
        } else {
            format!("-{stamp}-{attempt}")
        };
        let next_name = match ext {
            Some(e) => format!("{stem}{suffix}.{e}"),
            None => format!("{stem}{suffix}"),
        };
        let next = trash_dir.join(next_name);
        if std::fs::symlink_metadata(&next).is_err() {
            return next;
        }
    }
    trash_dir.join(format!("{raw}-{stamp}"))
}

/// 将文件或目录移入系统回收站（禁止默认永久删除）：
/// - macOS：移至 `$HOME/.Trash`（同卷原子 rename，跨卷拷贝成功后移除源）；
/// - Linux：移至 `$XDG_DATA_HOME/Trash/files`（回退 `$HOME/.local/share/Trash/files`）；
/// - Windows：调用系统 Recycle Bin（PowerShell VisualBasic FileIO）。
pub fn trash_entry(path: &str) -> Result<(), RemoteError> {
    let target = absolute_path(path)?;
    let meta = std::fs::symlink_metadata(&target).map_err(|error| {
        let code = if error.kind() == std::io::ErrorKind::NotFound {
            "ftai-files/not-found"
        } else {
            "ftai-files/write-failed"
        };
        RemoteError::new(
            code,
            format!("cannot trash \"{}\": {error}", target.display()),
        )
    })?;
    #[cfg(windows)]
    {
        let _ = meta;
        let escaped = target.to_string_lossy().replace('\'', "''");
        let method = if target.is_dir() {
            "DeleteDirectory"
        } else {
            "DeleteFile"
        };
        let script = format!(
            "Add-Type -AssemblyName Microsoft.VisualBasic; \
             [Microsoft.VisualBasic.FileIO.FileSystem]::{method}('{escaped}', \
             [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, \
             [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)"
        );
        let status = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .status()
            .map_err(|error| {
                RemoteError::new("ftai-files/write-failed", format!("cannot trash: {error}"))
            })?;
        if !status.success() {
            return Err(RemoteError::new(
                "ftai-files/write-failed",
                format!("cannot move \"{}\" to Recycle Bin", target.display()),
            ));
        }
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| RemoteError::internal("cannot locate HOME for Trash"))?;
        #[cfg(target_os = "macos")]
        let trash_dir = home.join(".Trash");
        #[cfg(not(target_os = "macos"))]
        let trash_dir = std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"))
            .join("Trash/files");

        std::fs::create_dir_all(&trash_dir).map_err(|error| {
            RemoteError::new(
                "ftai-files/write-failed",
                format!("cannot prepare trash directory: {error}"),
            )
        })?;
        let file_name = target.file_name().ok_or_else(|| {
            RemoteError::new(
                "ftai-files/invalid-path",
                format!("cannot trash root path: \"{}\"", target.display()),
            )
        })?;
        let destination = unique_trash_target(&trash_dir, file_name);
        if std::fs::rename(&target, &destination).is_err() {
            copy_recursive(&target, &destination).map_err(|error| {
                RemoteError::new(
                    "ftai-files/write-failed",
                    format!("cannot move \"{}\" to trash: {error}", target.display()),
                )
            })?;
            let remove_result = if meta.is_dir() {
                std::fs::remove_dir_all(&target)
            } else {
                std::fs::remove_file(&target)
            };
            remove_result.map_err(|error| {
                RemoteError::new(
                    "ftai-files/write-failed",
                    format!(
                        "copied to trash but cannot remove \"{}\": {error}",
                        target.display()
                    ),
                )
            })?;
        }
        Ok(())
    }
}

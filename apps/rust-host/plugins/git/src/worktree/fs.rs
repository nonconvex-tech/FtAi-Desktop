//! worktree 用到的文件系统操作，照 0.12 的 `worktree/fs.ts`。凡是要在 worktree 里写入的路径都逐级检查：
//! 任何一级是符号链接就不跟随，避免写到 worktree 之外。

use std::fs::Metadata;
use std::io;
use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde_json::json;

use crate::paths;

pub fn lstat(path: &Path) -> Option<Metadata> {
    std::fs::symlink_metadata(path).ok()
}

/// 路径（跟随符号链接）是否存在；读不了也按不存在处理（同旧版 Rust 的 `exists()`）。
pub fn exists(path: &Path) -> bool {
    std::fs::metadata(path).is_ok()
}

/// 路径（跟随符号链接）是不是普通文件。
pub fn is_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|info| info.is_file())
}

/// 宿主内部的失败：界面只看 `detail`（即说明）。
pub fn other(message: impl Into<String>) -> RemoteError {
    RemoteError::internal(message.into())
}

/// 单个文件读写失败的原因：只留错误码与说明，如 `EACCES: permission denied`（同 0.12 在 Node 里给出的写法）。
/// 界面已另行显示是哪个文件，这里不带路径（复制时还有临时文件的路径）。
pub fn file_error_text(error: &io::Error) -> String {
    let code = match error.kind() {
        io::ErrorKind::PermissionDenied => Some("EACCES: permission denied"),
        io::ErrorKind::NotFound => Some("ENOENT: no such file or directory"),
        io::ErrorKind::AlreadyExists => Some("EEXIST: file already exists"),
        io::ErrorKind::NotADirectory => Some("ENOTDIR: not a directory"),
        io::ErrorKind::IsADirectory => Some("EISDIR: illegal operation on a directory"),
        io::ErrorKind::StorageFull => Some("ENOSPC: no space left on device"),
        io::ErrorKind::ReadOnlyFilesystem => Some("EROFS: read-only file system"),
        _ => None,
    };
    code.map_or_else(|| error.to_string(), str::to_owned)
}

pub fn io_failed(error: impl std::fmt::Display) -> RemoteError {
    let detail = error.to_string();
    RemoteError::new("ftai-worktree/io-failed", detail.clone())
        .with_details(json!({ "detail": detail }))
}

/// git 给出的仓库相对路径按 `/` 分段（Windows 上 `\` 也算）。
fn segments(path: &str) -> impl Iterator<Item = &str> {
    path.split(['/', '\\'])
}

/// 仓库相对路径是否只由普通段组成：不是绝对路径，也没有空段、`.`、`..`。
/// git 的输出理论上不会逃出仓库，写入前仍显式校验。
pub fn is_plain_relative(path: &str) -> bool {
    !path.is_empty()
        && !Path::new(path).is_absolute()
        && segments(path).all(|part| !part.is_empty() && part != "." && part != "..")
}

/// 会话工作目录相对 worktree 根的路径；两者都要是绝对路径，含 `..` 段或不在根下时为 None。
/// 只做词法比较，不访问文件系统（目录可能已被删除）。根本身对应空路径。
pub fn relative_inside(root: &str, path: &str) -> Option<PathBuf> {
    if !Path::new(root).is_absolute() || !Path::new(path).is_absolute() {
        return None;
    }
    if segments(root).any(|part| part == "..") || segments(path).any(|part| part == "..") {
        return None;
    }
    paths::relative_within(Path::new(root), Path::new(path))
}

/// 逐级建目录的结果：建好（或已存在）、某一级是符号链接、某一级是文件。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectoryChain {
    Ready,
    Symlink,
    NotDirectory,
}

/// 在 `base` 下逐级建出 `inside`（相对路径）。已有的一级是符号链接或文件时停下并报告，不跟随、不覆盖；
/// 并发创建时按实际类型重新判断。
pub fn ensure_directory_chain(base: &Path, inside: &Path) -> io::Result<DirectoryChain> {
    let mut current = base.to_path_buf();
    for part in inside.components() {
        current.push(part.as_os_str());
        let info = match std::fs::symlink_metadata(&current) {
            Ok(info) => info,
            Err(_) => {
                if let Err(error) = std::fs::create_dir(&current) {
                    // 被并发建出来时按它的实际类型判断；仍不存在才是真的失败
                    if lstat(&current).is_none() {
                        return Err(error);
                    }
                }
                std::fs::symlink_metadata(&current)?
            }
        };
        if info.file_type().is_symlink() {
            return Ok(DirectoryChain::Symlink);
        }
        if !info.is_dir() {
            return Ok(DirectoryChain::NotDirectory);
        }
    }
    Ok(DirectoryChain::Ready)
}

/// 复制一个未跟踪条目：符号链接按链接本身复刻（不读目标），普通文件复制内容；
/// 其他类型（fifo、socket、未跟踪的嵌套仓库目录）拒绝，宁可让创建失败也不静默遗漏用户的文件。
pub fn copy_entry(source: &Path, destination: &Path) -> io::Result<()> {
    let info = std::fs::symlink_metadata(source)?;
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if info.file_type().is_symlink() {
        let target = std::fs::read_link(source)?;
        symlink(source, &target, destination)
    } else if info.is_file() {
        std::fs::copy(source, destination).map(|_| ())
    } else {
        Err(io::Error::other(format!(
            "unsupported untracked entry: {}",
            source.display()
        )))
    }
}

#[cfg(unix)]
fn symlink(_source: &Path, target: &Path, destination: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, destination)
}

/// Windows 上目录链接与文件链接是两种：按链接目标的实际类型选；目标不存在时按文件链接建。
#[cfg(windows)]
fn symlink(source: &Path, target: &Path, destination: &Path) -> io::Result<()> {
    if std::fs::metadata(source).is_ok_and(|info| info.is_dir()) {
        std::os::windows::fs::symlink_dir(target, destination)
    } else {
        std::os::windows::fs::symlink_file(target, destination)
    }
}

/// 两个条目是否相同：都是指向同一目标的符号链接，或都是内容逐字节相同的普通文件。
pub fn same_entry(left: &Path, right: &Path) -> bool {
    let (Some(a), Some(b)) = (lstat(left), lstat(right)) else {
        return false;
    };
    if a.file_type().is_symlink() || b.file_type().is_symlink() {
        return a.file_type().is_symlink()
            && b.file_type().is_symlink()
            && std::fs::read_link(left).ok() == std::fs::read_link(right).ok();
    }
    if !a.is_file() || !b.is_file() || a.len() != b.len() {
        return false;
    }
    same_contents(left, right).unwrap_or(false)
}

fn same_contents(left: &Path, right: &Path) -> io::Result<bool> {
    use std::io::Read;
    let mut first = io::BufReader::new(std::fs::File::open(left)?);
    let mut second = io::BufReader::new(std::fs::File::open(right)?);
    let mut buffer_a = vec![0; 64 * 1024];
    let mut buffer_b = vec![0; 64 * 1024];
    loop {
        let read_a = read_full(&mut first, &mut buffer_a)?;
        let read_b = read_full(&mut second, &mut buffer_b)?;
        if read_a != read_b || buffer_a[..read_a] != buffer_b[..read_b] {
            return Ok(false);
        }
        if read_a == 0 {
            return Ok(true);
        }
    }

    fn read_full(reader: &mut impl Read, buffer: &mut [u8]) -> io::Result<usize> {
        let mut filled = 0;
        while filled < buffer.len() {
            match reader.read(&mut buffer[filled..])? {
                0 => break,
                read => filled += read,
            }
        }
        Ok(filled)
    }
}

/// 8 位小写十六进制随机串，用于目录名与恢复分支名。
pub fn short_hash() -> String {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).expect("system random source is unavailable");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

//! 解开下载的 zip，翻译自旧版 `plugin_source.rs` 的 `extract_zip`（0.12 的 archive.ts）：
//! - 条目不超过 1 万个、解开后合计不超过 256 MiB；
//! - 路径不能是绝对路径或跳出目标目录（同 0.12 用的 yauzl 解码文件名时的校验）；
//! - 包里的符号链接不建成链接。默认（[`ArchiveLinks::Materialize`]）目标必须在包内、不能指向自己的上级，解完后把目标
//!   复制到链接的位置（GitHub 等导出的 zip 里常有指向同仓库文件的链接，安装时又不收链接）；数据源包按协议不该有链接，
//!   用 [`ArchiveLinks::Reject`] 整包拒绝。
//!
//! npm 包（`.tgz`）见 [`extract_npm_tarball`]：条目数、解开后的总量与路径规则同 zip；只收普通文件与目录。

use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

use flate2::read::GzDecoder;
use tar::EntryType;
use zip::ZipArchive;

const MAX_ARCHIVE_ENTRIES: usize = 10_000;
const MAX_EXTRACTED_BYTES: u64 = 256 * 1024 * 1024;
/// 链接本身的内容（目标路径）读这么多就够了。
const MAX_LINK_TARGET_BYTES: u64 = 4096;

/// 包里的符号链接怎么处理，见模块说明。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveLinks {
    Materialize,
    Reject,
}

/// zip 不合规或解不开；内容是技术说明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveError(pub String);

impl std::fmt::Display for ArchiveError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for ArchiveError {}

fn io_error(error: std::io::Error) -> ArchiveError {
    ArchiveError(error.to_string())
}

/// 以 `盘符:` 开头（Windows 的绝对路径）。
fn has_drive(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// 链接目标按包内的相对路径解析（同旧版 `resolve_archive_link_target`）：返回包内的相对路径（`/` 分隔）；
/// 绝对路径、跳出包外或为空时为 None。
pub fn resolve_archive_link_target(link_parent: &str, target: &str) -> Option<String> {
    if target.is_empty() || target.starts_with(['/', '\\']) || has_drive(target) {
        return None;
    }
    let mut resolved: Vec<&str> = Vec::new();
    for part in link_parent.split('/').chain(target.split(['/', '\\'])) {
        match part {
            "" | "." => {}
            ".." => {
                resolved.pop()?;
            }
            _ => resolved.push(part),
        }
    }
    (!resolved.is_empty()).then(|| resolved.join("/"))
}

/// 条目名的校验，同 yauzl 的 `validateFileName`：不能有反斜杠、不能是绝对路径、不能有 `..`。
fn validate_name(name: &str) -> Result<(), ArchiveError> {
    if name.contains('\\') {
        return Err(ArchiveError(format!(
            "invalid characters in fileName: {name}"
        )));
    }
    if name.starts_with('/') || has_drive(name) {
        return Err(ArchiveError(format!("absolute path: {name}")));
    }
    if name.split('/').any(|part| part == "..") {
        return Err(ArchiveError(format!("invalid relative path: {name}")));
    }
    Ok(())
}

/// 包内的相对路径（`/` 分隔）在 `destination` 下的位置。
fn output_path(destination: &Path, relative: &str) -> PathBuf {
    relative
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .fold(destination.to_path_buf(), |path, part| path.join(part))
}

fn copy_dir(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let to = destination.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

/// 把链接目标复制到链接的位置；目标本身也是链接时等它先被复制出来，直到不再有进展。
fn materialize_links(
    destination: &Path,
    pending: Vec<(String, String)>,
) -> Result<(), ArchiveError> {
    let mut remaining = pending;
    while !remaining.is_empty() {
        let mut next = Vec::new();
        let count = remaining.len();
        for (link, target) in remaining {
            let source = output_path(destination, &target);
            let output = output_path(destination, &link);
            let Ok(info) = fs::metadata(&source) else {
                next.push((link, target));
                continue;
            };
            if let Some(parent) = output.parent() {
                fs::create_dir_all(parent).map_err(io_error)?;
            }
            if info.is_dir() {
                copy_dir(&source, &output).map_err(io_error)?;
            } else {
                fs::copy(&source, &output).map_err(io_error)?;
            }
        }
        if let Some((link, target)) = next.first()
            && next.len() == count
        {
            return Err(ArchiveError(format!(
                "unresolved symbolic link in archive: {link} -> {target}"
            )));
        }
        remaining = next;
    }
    Ok(())
}

/// 解开整个 zip 到 `destination`（不存在时建出来）。
pub fn extract_zip(
    bytes: &[u8],
    destination: &Path,
    links: ArchiveLinks,
) -> Result<(), ArchiveError> {
    fs::create_dir_all(destination).map_err(io_error)?;
    let mut zip = ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| ArchiveError(format!("not a valid ZIP archive: {error}")))?;
    if zip.len() > MAX_ARCHIVE_ENTRIES {
        return Err(ArchiveError("archive contains too many entries".into()));
    }
    let mut pending: Vec<(String, String)> = Vec::new();
    let mut extracted: u64 = 0;
    for index in 0..zip.len() {
        let mut entry = zip
            .by_index(index)
            .map_err(|error| ArchiveError(format!("cannot read entry {index}: {error}")))?;
        let name = entry.name().to_owned();
        validate_name(&name)?;
        // 目录条目以 `/` 结尾
        let relative = name.trim_end_matches('/').to_owned();
        extracted += entry.size();
        if extracted > MAX_EXTRACTED_BYTES {
            return Err(ArchiveError(
                "archive exceeds the 256 MiB extraction limit".into(),
            ));
        }
        let output = output_path(destination, &relative);
        // 高 16 位是 Unix 的 st_mode（由 Unix 上的工具打包时才有）
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            if links == ArchiveLinks::Reject {
                return Err(ArchiveError(format!(
                    "archive entry is a symbolic link: {name}"
                )));
            }
            let mut raw = Vec::new();
            (&mut entry)
                .take(MAX_LINK_TARGET_BYTES + 1)
                .read_to_end(&mut raw)
                .map_err(|error| ArchiveError(format!("cannot read {name}: {error}")))?;
            if raw.len() as u64 > MAX_LINK_TARGET_BYTES {
                return Err(ArchiveError("symbolic link target is too long".into()));
            }
            let target = String::from_utf8_lossy(&raw).trim().to_owned();
            let parent = relative.rsplit_once('/').map_or("", |(parent, _)| parent);
            let Some(resolved) = resolve_archive_link_target(parent, &target) else {
                return Err(ArchiveError(format!(
                    "unsafe symbolic link in archive: {name} -> {target}"
                )));
            };
            if relative == resolved || relative.starts_with(&format!("{resolved}/")) {
                return Err(ArchiveError(format!(
                    "cyclic symbolic link in archive: {name} -> {target}"
                )));
            }
            pending.push((relative, resolved));
            continue;
        }
        if name.ends_with('/') {
            fs::create_dir_all(&output).map_err(io_error)?;
            continue;
        }
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent).map_err(io_error)?;
        }
        let mut file = fs::File::create(&output).map_err(io_error)?;
        std::io::copy(&mut entry, &mut file)
            .map_err(|error| ArchiveError(format!("cannot read {name}: {error}")))?;
    }
    materialize_links(destination, pending)
}

/// 解开一个 npm 包（gzip 压缩的 tar）到 `destination`（不存在时建出来）。
///
/// npm 包的内容都在第一层目录下（`npm pack` 写的是 `package/`），同 npm 自己解包时去掉第一层，所以解开后 `destination`
/// 就是包根目录；不在任何目录下的条目说明不是 npm 打的包，整包拒绝。只收普通文件与目录：符号链接、硬链接与设备文件都拒绝，
/// 调用方（数据源）按协议本来就不该有这些。PAX 与 GNU 的长文件名由 tar 库自己处理，全局 PAX 头不是文件，跳过。
pub fn extract_npm_tarball(bytes: &[u8], destination: &Path) -> Result<(), ArchiveError> {
    fs::create_dir_all(destination).map_err(io_error)?;
    let mut archive = tar::Archive::new(GzDecoder::new(bytes));
    let entries = archive
        .entries()
        .map_err(|error| ArchiveError(format!("not a valid npm tarball: {error}")))?;
    let mut count = 0usize;
    let mut extracted: u64 = 0;
    for entry in entries {
        let mut entry =
            entry.map_err(|error| ArchiveError(format!("not a valid npm tarball: {error}")))?;
        let kind = entry.header().entry_type();
        if kind == EntryType::XGlobalHeader {
            continue;
        }
        count += 1;
        if count > MAX_ARCHIVE_ENTRIES {
            return Err(ArchiveError("archive contains too many entries".into()));
        }
        let raw = entry.path_bytes();
        let name = std::str::from_utf8(&raw)
            .map_err(|_| ArchiveError("archive entry name is not UTF-8".into()))?
            .to_owned();
        validate_name(&name)?;
        let trimmed = name.trim_end_matches('/');
        let Some((_, relative)) = trimmed.split_once('/') else {
            // 只有第一层目录本身时没有内容，跳过；第一层就是文件说明不是 npm 打的包
            if kind == EntryType::Directory {
                continue;
            }
            return Err(ArchiveError(format!(
                "archive entry is outside the package directory: {name}"
            )));
        };
        let output = output_path(destination, relative);
        match kind {
            EntryType::Directory => fs::create_dir_all(&output).map_err(io_error)?,
            EntryType::Regular | EntryType::Continuous => {
                extracted += entry.size();
                if extracted > MAX_EXTRACTED_BYTES {
                    return Err(ArchiveError(
                        "archive exceeds the 256 MiB extraction limit".into(),
                    ));
                }
                if let Some(parent) = output.parent() {
                    fs::create_dir_all(parent).map_err(io_error)?;
                }
                let mut file = fs::File::create(&output).map_err(io_error)?;
                std::io::copy(&mut entry, &mut file)
                    .map_err(|error| ArchiveError(format!("cannot read {name}: {error}")))?;
            }
            EntryType::Symlink | EntryType::Link => {
                return Err(ArchiveError(format!("archive entry is a link: {name}")));
            }
            _ => {
                return Err(ArchiveError(format!(
                    "archive entry is not a regular file or directory: {name}"
                )));
            }
        }
    }
    Ok(())
}

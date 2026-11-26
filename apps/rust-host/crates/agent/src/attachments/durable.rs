//! 不可变对象的发布（0.12 的 `attachment-local` 的 store.js）：两个宿主可能同时往同一个 `attachments/v1` 里写同样的内容，
//! 写入方要保证报告引用之前对象与目录项都已落盘，撞上已存在的目标时只认摘要一致的。
//!
//! - 暂存：`tmp/<uuid>`（0600）写完、fsync，再以硬链接发布到内容寻址的位置；硬链接不覆盖已有的目标（EEXIST 时核对摘要），
//!   不像改名那样替换掉别人刚发布的对象。发布后删掉暂存名，对象设为 0400。
//! - 目录：新建的一级级目录（0700）连同父目录项一并落盘到 `FTAI_HOST_HOME` 为止；只靠 mkdir 报告「已存在」不够，并发的第一次
//!   写入可能只是看到别人建了、还没落盘的目录。重复落盘无害，漏掉才有害。
//! - Windows 打不开目录句柄，目录项的持久由 NTFS 的元数据日志负责（同 0.12）。

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::{AttachmentError, hex};

/// 已落盘的暂存文件。
pub(super) struct Staged {
    pub temporary: Temporary,
    pub sha256: String,
    pub bytes: u64,
}

/// 暂存文件的名字：丢掉时删掉，发布成功后它已不在，删除时的不存在不算错。
pub(super) struct Temporary(pub PathBuf);

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// 发布暂存文件到 `target`。
pub(super) fn publish(
    home: &Path,
    root: &Path,
    staged: Staged,
    target: &Path,
) -> Result<(), AttachmentError> {
    let parent = target.parent().expect("object paths are below the root");
    ensure_durable_directory(parent, home).map_err(AttachmentError::write_failed)?;
    link_or_verify(&staged.temporary.0, target, &staged.sha256)?;
    fs::remove_file(&staged.temporary.0).map_err(AttachmentError::write_failed)?;
    set_mode(target, 0o400).map_err(AttachmentError::write_failed)?;
    sync_below(parent, root).map_err(AttachmentError::write_failed)
}

/// 给已发布的对象再加一个硬链接名（文件的 `files/<前两位>/<hex>/<名字>`）。
pub(super) fn publish_alias(
    home: &Path,
    root: &Path,
    source: &Path,
    target: &Path,
    sha256: &str,
) -> Result<(), AttachmentError> {
    let parent = target.parent().expect("alias paths are below the root");
    ensure_durable_directory(parent, home).map_err(AttachmentError::write_failed)?;
    link_or_verify(source, target, sha256)?;
    set_mode(target, 0o400).map_err(AttachmentError::write_failed)?;
    sync_below(parent, root).map_err(AttachmentError::write_failed)
}

/// 独占地建硬链接；目标已存在时（并发或另一个宿主写了同样的内容）摘要一致就算成功。
fn link_or_verify(source: &Path, target: &Path, sha256: &str) -> Result<(), AttachmentError> {
    match fs::hard_link(source, target) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if digest_file(target).map_err(AttachmentError::write_failed)? == sha256 {
                Ok(())
            } else {
                Err(AttachmentError::corrupt(
                    "Stored attachment failed integrity verification.",
                ))
            }
        }
        Err(error) => Err(AttachmentError::write_failed(error)),
    }
}

fn digest_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(hex(&hash.finalize()));
        }
        hash.update(&buffer[..read]);
    }
}

/// 建目录（0700，缺的上级一并建），再把它到 `boundary` 之间每一级的父目录项落盘，`boundary` 本身的目录项也落盘。
pub(super) fn ensure_durable_directory(path: &Path, boundary: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)?;
    set_mode(path, 0o700)?;
    let mut level = path;
    while level != boundary {
        let Some(parent) = level.parent() else {
            return Ok(());
        };
        sync_directory(parent)?;
        level = parent;
    }
    Ok(())
}

/// 文件系统的根（`FTAI_HOST_HOME` 第一次逐级落盘到这里）。
pub(super) fn filesystem_root(path: &Path) -> &Path {
    path.ancestors().last().unwrap_or(path)
}

/// 落盘 `level` 与它的上级，到 `root` 为止（不含 `root`）。
fn sync_below(mut level: &Path, root: &Path) -> io::Result<()> {
    while level != root {
        sync_directory(level)?;
        match level.parent() {
            Some(parent) => level = parent,
            None => break,
        }
    }
    Ok(())
}

fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// 同 Node 的 chmod：Windows 上只有写位，没有写位时设只读属性。
fn set_mode(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let mut permissions = fs::metadata(path)?.permissions();
        permissions.set_readonly(mode & 0o200 == 0);
        fs::set_permissions(path, permissions)
    }
}

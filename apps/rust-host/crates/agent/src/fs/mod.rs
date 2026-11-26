//! 文件服务（0.12 的 `fs` 与本机后端 `fs-local`）：把模型与插件给的路径定位成稳定的目标，读出 UTF-8 文本或原始字节，原子地
//! 整份写入，按字面替换编辑。读取的窗口与给模型看的格式在 [`tools`]，「先读后改」的条件在 [`observation`]；编辑留在这里，
//! 核对版本、匹配与改写因此在同一段临界区里完成。
//!
//! - 定位：相对路径按调用方给的目录（会话的工作目录），身份是 realpath；路径还不存在时解析最深的已有祖先再接上缺的部分，
//!   新建前后身份不变。POSIX 上带 `..` 的路径按物理路径走上级（交给 realpath），不按字面消去。
//! - 版本：设备号、inode、大小与纳秒级的修改、变更时间拼成的不透明标记（Windows 上是大小与修改、创建时间）。
//! - 文本：前 8192 字节里有 NUL 按二进制拒绝，不是合法 UTF-8 拒绝，开头的 BOM 去掉（同 TextDecoder）；不做换行转换。
//!   编辑与改动前后的对照按 LF 进行，写回时恢复文件原来的换行风格。
//! - 写入：在目标的目录里建一个只有自己能进的暂存目录，写好、落盘后改名发布；带条件的新建用硬链接发布，不覆盖并发新建的
//!   文件。替换时沿用原文件的权限位（Windows 上是 ACL）。同一个目标的写入与编辑依次进行。
//! - 沙箱（0.12 的 `fs-sandbox`）：三种写入都按调用方给的策略围住（规则在 crate::sandbox）；读取不围，读取范围由执行前的围栏管。
//! - 取消：工具调用被取消时丢掉 future，进行中的读在块与块之间停下，写在发布之前停下（0.12 在这两处检查 signal）。
//! - 给 TS 插件的 `ctx.fs`（含 0.12 没有的写二进制）见 [`api`]。整份文本、按偏移读与列目录是给它的：0.12 不设上限，这里跨一次进程
//!   就要把结果放进一条协议消息，所以都带上限，超过时报 `FS_TOO_LARGE`，不返回截断的内容。

mod api;
pub mod observation;
pub mod tools;

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use ftai_ext::{
    FS_API, FsApi, FsDirEntry, FsError, FsErrorCode, FsFileType, FsInfo, FsPathInfo, FsTarget,
    FsTextChunk, FsWriteIntent, FsWriteOperation, FsWritten,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};

use crate::permissions::SandboxMode;
use crate::sandbox::Policy;

pub const FS: ServiceKey<FileSystem> = ServiceKey::new("fs");

/// 判断二进制时看的前缀（0.12 的 `fs-local` 的 BINARY_SAMPLE_BYTES）。
const BINARY_SAMPLE_BYTES: usize = 8192;
const READ_CHUNK_BYTES: usize = 64 * 1024;
/// 整份写入时为改动对照读出原文的上限（0.12 的 `fs-local` 的 diffBasisMaxBytes 默认值）；新旧任一边到了上限就不对照。
const DIFF_BASIS_MAX_BYTES: usize = 10 * 1024 * 1024;
/// 插件读整份文本与一段字节的上限，同整份写入能对照的上限；更大的文件用 `streamText` 或分几段读。
const READ_MAX_BYTES: u64 = DIFF_BASIS_MAX_BYTES as u64;
/// 插件列一个目录的条目上限：一条占几百字节，放得进一条协议消息；每条要解析一次路径，也不让一次调用占着阻塞线程太久。
const LIST_DIR_MAX_ENTRIES: usize = 10_000;

/// 整份写入的结果（0.12 的 `fs` 的 `FsWriteOutcome`）。`before` 是写入前的文本（按 LF），新建、原文件不是文本或太大时没有；
/// `after` 是写入的文本（按 LF）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteOutcome {
    pub created: bool,
    pub version: String,
    pub before: Option<String>,
    pub after: String,
}

/// 按字面替换的编辑（0.12 的 `fs` 的 `FsEditRequest`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextEdit {
    pub old_string: String,
    pub new_string: String,
    pub replace_all: bool,
}

/// 编辑的结果（0.12 的 `fs` 的 `FsEditOutcome`），前后的文本都按 LF。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditOutcome {
    pub version: String,
    pub before: String,
    pub after: String,
}

/// 路径本身的类型（0.12 的 `fs` 的 `FsPathInfo.type`）：比目标的类型多一种符号链接。
pub use ftai_ext::FsPathType as PathKind;

/// 本机文件服务。
pub struct FileSystem {
    /// 调用方不给目录时相对路径的基准（宿主的当前目录，同 0.12 的 `fs-local` 的 `cwd` 默认值）。只是解析的默认值，不是边界。
    default_cwd: PathBuf,
    /// 每个目标一把锁：读出、核对、写入之间不与同一目标的其他改动交错（0.12 的 `fs-local` 的 withLock），并发的改动一个先成，
    /// 其余看到新版本按过期拒绝。锁在阻塞任务里持有，调用方被取消时不会提前放开。
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl FileSystem {
    pub fn new(default_cwd: PathBuf) -> Arc<FileSystem> {
        Arc::new(FileSystem {
            default_cwd,
            locks: Mutex::new(HashMap::new()),
        })
    }

    /// 定位路径（0.12 的 `fs` 的 `resolve`）：相对路径按 `cwd`，不给时按宿主的默认目录；同一个文件的不同写法得到同一个
    /// `targetKey`。空路径报 `FS_NOT_FOUND`。
    pub async fn resolve(&self, path: &str, cwd: Option<&Path>) -> Result<FsTarget, FsError> {
        resolve_in(path, cwd.unwrap_or(&self.default_cwd)).await
    }

    /// 子进程打开这个目标用的绝对路径（0.12 的 `fs` 的 `processPath`）。
    pub fn process_path(&self, target: &FsTarget) -> PathBuf {
        PathBuf::from(&target.target_key)
    }

    /// 元数据，不存在时为 None（0.12 的 `fs` 的 `stat`，跟随符号链接）。
    pub async fn stat(&self, target: &FsTarget) -> Result<Option<FsInfo>, FsError> {
        let target = target.clone();
        blocking(move |_| {
            probe(Path::new(&target.target_key))
                .map(|found| {
                    found.map(|found| FsInfo {
                        version: found.version,
                        kind: found.kind,
                        size: found.size,
                    })
                })
                .map_err(|error| io_error("stat", &target.display_path, error))
        })
        .await
    }

    /// 路径本身的元数据，不跟随最后一段的符号链接，不存在时为 None（0.12 的 `fs` 的 `lstat`）。相对路径按 `cwd`，规则同
    /// [`FileSystem::resolve`]。用来在定位（跟随链接）之前拒绝链接本身。
    pub async fn lstat(
        &self,
        path: &str,
        cwd: Option<&Path>,
    ) -> Result<Option<FsPathInfo>, FsError> {
        if path.trim().is_empty() {
            return Err(FsError::new(
                FsErrorCode::NotFound,
                "file_path must be a non-empty string",
            ));
        }
        let display = display_path(cwd.unwrap_or(&self.default_cwd), path);
        blocking(move |_| {
            let metadata = match fs::symlink_metadata(&display) {
                Ok(metadata) => metadata,
                Err(error) if is_missing(&error) => return Ok(None),
                Err(error) => return Err(io_error("lstat", &display.to_string_lossy(), error)),
            };
            let kind = metadata.file_type();
            Ok(Some(FsPathInfo {
                version: version_of(&metadata),
                kind: if kind.is_symlink() {
                    PathKind::Symlink
                } else if kind.is_file() {
                    PathKind::File
                } else if kind.is_dir() {
                    PathKind::Directory
                } else {
                    PathKind::Other
                },
                size: metadata.len(),
            }))
        })
        .await
    }

    /// 逐块读出整份 UTF-8 文本交给 `each`（0.12 的 `fs` 的 `readText` 与 `streamText`）：块的边界没有含义，大文件不整份留在内存里。
    /// 不是普通文件、按二进制或不是合法 UTF-8 时失败。
    pub async fn scan_text<S, F>(&self, target: &FsTarget, state: S, each: F) -> Result<S, FsError>
    where
        S: Send + 'static,
        F: FnMut(&mut S, &str) + Send + 'static,
    {
        let target = target.clone();
        blocking(move |cancelled| scan_text(&target, state, each, cancelled)).await
    }

    /// 读出整份 UTF-8 文本（0.12 的 `fs` 的 `readText`，规则同 [`FileSystem::scan_text`]）。超过 [`READ_MAX_BYTES`] 时报
    /// `FS_TOO_LARGE`：先看大小，读的过程中文件变大也不多留。
    pub async fn read_text(&self, target: &FsTarget) -> Result<String, FsError> {
        let too_large = || {
            FsError::new(
                FsErrorCode::TooLarge,
                format!(
                    "cannot read \"{}\": content exceeds the {READ_MAX_BYTES}-byte limit",
                    target.display_path
                ),
            )
        };
        if self
            .stat(target)
            .await?
            .is_some_and(|info| info.kind == FsFileType::File && info.size > READ_MAX_BYTES)
        {
            return Err(too_large());
        }
        let (text, over) = self
            .scan_text(target, (String::new(), false), |(text, over), chunk| {
                if text.len() + chunk.len() > READ_MAX_BYTES as usize {
                    *over = true;
                } else if !*over {
                    text.push_str(chunk);
                }
            })
            .await?;
        if over {
            return Err(too_large());
        }
        Ok(text)
    }

    /// 从字节偏移 `offset` 读一块 UTF-8 文本（0.12 的 `fs` 的 `streamText` 的一块）。一块一次调用：读的人不要下一块时这边不往下读，
    /// 大文件不会积压在宿主与插件进程之间。判断规则同 [`FileSystem::scan_text`]：只在文件的前 8192 字节里找 NUL，开头的 BOM
    /// 去掉；末尾不完整的 UTF-8 不算在这一块里，从它开始读下一块。
    pub async fn read_text_chunk(
        &self,
        target: &FsTarget,
        offset: u64,
    ) -> Result<FsTextChunk, FsError> {
        let target = target.clone();
        blocking(move |cancelled| {
            let display = &target.display_path;
            let bytes = read_window(&target, offset, READ_CHUNK_BYTES as u64, cancelled)?;
            if bytes.is_empty() {
                return Ok(FsTextChunk {
                    text: String::new(),
                    next_offset: None,
                });
            }
            let sample = usize::try_from(offset)
                .map_or(0, |offset| BINARY_SAMPLE_BYTES.saturating_sub(offset))
                .min(bytes.len());
            if bytes[..sample].contains(&0) {
                return Err(not_text("read", display, true));
            }
            let valid = match std::str::from_utf8(&bytes) {
                Ok(text) => text.len(),
                Err(error) if error.error_len().is_none() => error.valid_up_to(),
                Err(_) => return Err(not_text("read", display, false)),
            };
            // 一块比一个字符长：一个完整字符也没有，说明不完整的字节已经到了文件末尾
            if valid == 0 {
                return Err(not_text("read", display, false));
            }
            let text = std::str::from_utf8(&bytes[..valid]).expect("validated above");
            let text = if offset == 0 {
                text.strip_prefix('\u{feff}').unwrap_or(text)
            } else {
                text
            };
            Ok(FsTextChunk {
                text: text.to_owned(),
                next_offset: Some(offset + valid as u64),
            })
        })
        .await
    }

    /// 按偏移读一段原始字节（0.12 的 `fs` 的 `readByteRange`）：文件在这一段里结束时短一些，`offset` 在文件末尾之后时为空。
    /// `length` 超过 [`READ_MAX_BYTES`] 时报 `FS_TOO_LARGE`。
    pub async fn read_byte_range(
        &self,
        target: &FsTarget,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, FsError> {
        if length > READ_MAX_BYTES {
            return Err(FsError::new(
                FsErrorCode::TooLarge,
                format!(
                    "cannot read \"{}\": {length} bytes exceeds the {READ_MAX_BYTES}-byte limit",
                    target.display_path
                ),
            ));
        }
        let target = target.clone();
        blocking(move |cancelled| read_window(&target, offset, length, cancelled)).await
    }

    /// 列目录的直接子项（0.12 的 `fs-local` 的 listDirectory），只取元数据、不读内容，不保证顺序。超过
    /// [`LIST_DIR_MAX_ENTRIES`] 时报 `FS_TOO_LARGE`，不返回截断的清单。
    pub async fn list_dir(&self, target: &FsTarget) -> Result<Vec<FsDirEntry>, FsError> {
        let target = target.clone();
        blocking(move |cancelled| list_dir(&target, cancelled)).await
    }

    /// 读整份文件的原始字节（0.12 的 `fs` 的 `readBytes`），不解码、不判断二进制；超过 `max_bytes` 时报 `FS_TOO_LARGE`，
    /// 读的过程中文件变大也最多多读一个字节。
    pub async fn read_bytes(&self, target: &FsTarget, max_bytes: u64) -> Result<Vec<u8>, FsError> {
        let target = target.clone();
        blocking(move |cancelled| {
            let (file, size) = open_regular(&target, "read")?;
            if size > max_bytes {
                return Err(FsError::new(
                    FsErrorCode::TooLarge,
                    format!(
                        "cannot read \"{}\": {size} bytes exceeds the {max_bytes}-byte limit",
                        target.display_path
                    ),
                ));
            }
            let mut bytes = Vec::new();
            file.take(max_bytes.saturating_add(1))
                .read_to_end(&mut bytes)
                .map_err(|error| io_error("read", &target.display_path, error))?;
            check(cancelled, "read")?;
            if bytes.len() as u64 > max_bytes {
                return Err(FsError::new(
                    FsErrorCode::TooLarge,
                    format!(
                        "cannot read \"{}\": content exceeds the {max_bytes}-byte limit",
                        target.display_path
                    ),
                ));
            }
            Ok(bytes)
        })
        .await
    }

    /// 原子地新建或替换整份文本（0.12 的 `fs` 的 `writeText`），缺的父目录一并建。`expected` 给出写入条件，不给即无条件。
    /// 先按 `policy` 围住（[`FileSystem::checked_target`]）。
    pub async fn write_text(
        &self,
        target: &FsTarget,
        content: &str,
        expected: Option<FsWriteIntent>,
        policy: &Policy,
    ) -> Result<WriteOutcome, FsError> {
        let (target, content) = (
            self.checked_target(target, policy).await?,
            content.to_owned(),
        );
        let lock = self.lock(&target.target_key);
        let outcome = blocking(move |cancelled| {
            let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            write_text(&target, &content, expected, cancelled)
        })
        .await;
        self.release();
        outcome
    }

    /// 原子地新建或替换整份二进制（插件的 `fs.writeBytes`，0.12 没有），条件、锁与发布同 [`FileSystem::write_text`]，
    /// 不做改动前后的对照。
    pub async fn write_bytes(
        &self,
        target: &FsTarget,
        data: Vec<u8>,
        expected: Option<FsWriteIntent>,
        policy: &Policy,
    ) -> Result<FsWritten, FsError> {
        let target = self.checked_target(target, policy).await?;
        let lock = self.lock(&target.target_key);
        let outcome = blocking(move |cancelled| {
            let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            write_bytes(&target, &data, expected, cancelled)
        })
        .await;
        self.release();
        outcome
    }

    /// 按字面替换编辑（0.12 的 `fs` 的 `editText`）：先核对 `expected` 版本（过期报 `FS_STALE_VERSION`），再匹配；默认要求恰好
    /// 出现一次。不给版本即不核对。先按 `policy` 围住。
    pub async fn edit_text(
        &self,
        target: &FsTarget,
        edit: TextEdit,
        expected: Option<String>,
        policy: &Policy,
    ) -> Result<EditOutcome, FsError> {
        let target = self.checked_target(target, policy).await?;
        let lock = self.lock(&target.target_key);
        let outcome = blocking(move |cancelled| {
            let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            edit_text(&target, &edit, expected, cancelled)
        })
        .await;
        self.release();
        outcome
    }

    /// 按这次操作的策略围住写入，返回实际要写的目标（0.12 的 `fs-sandbox` 的 checkedTarget）。完全访问照原目标；只读一律拒绝；
    /// 工作区可写时现在重新定位（反映刚被换掉的符号链接），新目标在可写根下面才放行，写的就是这个新目标，检查的与写的是同一个。
    /// 拒绝报 `FS_SANDBOX_DENIED`，给模型看的标记与提权提示由工具一层换上。
    async fn checked_target(
        &self,
        target: &FsTarget,
        policy: &Policy,
    ) -> Result<FsTarget, FsError> {
        let denied = |mode: SandboxMode| {
            FsError::new(
                FsErrorCode::SandboxDenied,
                format!(
                    "cannot write \"{}\": file access denied under {} mode",
                    target.display_path,
                    mode.as_str()
                ),
            )
        };
        match policy.mode {
            SandboxMode::DangerFullAccess => Ok(target.clone()),
            SandboxMode::ReadOnly => Err(denied(SandboxMode::ReadOnly)),
            SandboxMode::WorkspaceWrite => {
                let fresh = self.resolve(&target.display_path, None).await?;
                let (key, policy) = (PathBuf::from(&fresh.target_key), policy.clone());
                let inside = blocking(move |_| {
                    Ok(crate::sandbox::contained(
                        &key,
                        &crate::sandbox::writable_roots(&policy),
                    ))
                })
                .await?;
                if inside {
                    Ok(fresh)
                } else {
                    Err(denied(SandboxMode::WorkspaceWrite))
                }
            }
        }
    }

    fn lock(&self, key: &str) -> Arc<Mutex<()>> {
        self.locks
            .lock()
            .unwrap()
            .entry(key.to_owned())
            .or_default()
            .clone()
    }

    /// 去掉没人再用的锁：表里只剩自己那一份引用的就是。
    fn release(&self) {
        self.locks
            .lock()
            .unwrap()
            .retain(|_, lock| Arc::strong_count(lock) > 1);
    }
}

/// 定位路径（[`FileSystem::resolve`]），相对路径按 `cwd`。执行前的围栏（crate::sandbox::fence）用它，与工具定位到同一个目标。
pub(crate) async fn resolve_in(path: &str, cwd: &Path) -> Result<FsTarget, FsError> {
    if path.trim().is_empty() {
        return Err(FsError::new(
            FsErrorCode::NotFound,
            "file_path must be a non-empty string",
        ));
    }
    let display = display_path(cwd, path);
    blocking(move |_| resolve_target(display)).await
}

/// 文件服务作为一个核心插件（0.12 组合里的 fs-sandbox / fs-local 那一行）。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("fs", |ctx: Context, (): ()| async move {
        // 同宿主的默认工作目录（主进程按此拉起宿主）
        let fs = FileSystem::new(std::env::current_dir()?);
        ctx.provide(FS, fs.clone())?;
        // 给 TS 插件的 `ctx.fs`
        ctx.provide(
            FS_API,
            Arc::new(api::Fs {
                fs,
                ctx: ctx.clone(),
            }) as Arc<dyn FsApi>,
        )?;
        Ok(())
    })
}

/// 调用方丢掉 future 时置位；阻塞任务在块与块之间、发布之前查看（0.12 的 AbortSignal）。
struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// 在阻塞线程上做一次文件操作。
async fn blocking<T, F>(operation: F) -> Result<T, FsError>
where
    T: Send + 'static,
    F: FnOnce(&AtomicBool) -> Result<T, FsError> + Send + 'static,
{
    let cancelled = Arc::new(AtomicBool::new(false));
    let _guard = CancelOnDrop(cancelled.clone());
    tokio::task::spawn_blocking(move || operation(&cancelled))
        .await
        .unwrap_or_else(|error| {
            Err(FsError::new(
                FsErrorCode::IoError,
                format!("file operation failed: {error}"),
            ))
        })
}

fn check(cancelled: &AtomicBool, verb: &str) -> Result<(), FsError> {
    if cancelled.load(Ordering::Relaxed) {
        return Err(FsError::new(
            FsErrorCode::Aborted,
            format!("{verb} aborted"),
        ));
    }
    Ok(())
}

/// 意料之外的 IO 失败。0.12 把这类原样抛出（不带错误码）；这里统一带上 `FS_PERMISSION_DENIED` 或 `FS_IO_ERROR`。
fn io_error(verb: &str, display: &str, error: io::Error) -> FsError {
    if error.kind() == io::ErrorKind::PermissionDenied {
        return FsError::new(
            FsErrorCode::PermissionDenied,
            format!("cannot {verb} \"{display}\": permission denied"),
        );
    }
    FsError::new(
        FsErrorCode::IoError,
        format!("cannot {verb} \"{display}\": {error}"),
    )
}

fn is_missing(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

/// 给模型看的绝对写法（0.12 的 `fs-local` 的 localDisplayPath）。POSIX 上带 `..` 段时保留原样，按物理路径走上级；否则按字面
/// 规整（去掉 `.`、重复与末尾的分隔符）。Windows 一律按字面规整（同 Node 的 path.resolve）。
fn display_path(cwd: &Path, path: &str) -> PathBuf {
    let joined = cwd.join(path);
    let parent_segments = joined
        .components()
        .any(|component| component == Component::ParentDir);
    if parent_segments && !cfg!(windows) {
        return joined;
    }
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn last_component(path: &Path) -> std::ffi::OsString {
    path.components()
        .next_back()
        .map(|component| component.as_os_str().to_owned())
        .unwrap_or_default()
}

fn parent_of(path: &Path) -> PathBuf {
    path.parent().unwrap_or(path).to_path_buf()
}

fn target_of(key: &Path, display: &str) -> FsTarget {
    FsTarget {
        target_key: key.to_string_lossy().into_owned(),
        display_path: display.to_owned(),
    }
}

/// realpath 得到身份；不存在时解析最深的已有祖先再接上缺的部分（0.12 的 `fs-local` 的 resolveLocalTarget）。
fn resolve_target(display: PathBuf) -> Result<FsTarget, FsError> {
    let shown = display.to_string_lossy().into_owned();
    match dunce::canonicalize(&display) {
        Ok(real) => return Ok(target_of(&real, &shown)),
        Err(error) if error.kind() == io::ErrorKind::NotADirectory => {
            return Err(FsError::new(
                FsErrorCode::NotFound,
                format!("cannot resolve \"{shown}\": a parent path segment is not a directory"),
            ));
        }
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            return Err(io_error("resolve", &shown, error));
        }
        Err(_) => {}
    }
    let mut missing = vec![last_component(&display)];
    let mut ancestor = parent_of(&display);
    loop {
        match dunce::canonicalize(&ancestor) {
            Ok(real) => {
                // 缺的部分里有 `..` 时没法按物理路径走上级（同 POSIX 的 realpath 也会失败）
                if missing.iter().any(|part| part == "..") {
                    return Err(FsError::new(
                        FsErrorCode::NotFound,
                        format!(
                            "cannot resolve \"{shown}\": parent traversal crosses a missing directory"
                        ),
                    ));
                }
                // Windows 的 realpath 不会对「文件下面的路径」报不是目录，这里补上
                if cfg!(windows) && !real.is_dir() {
                    return Err(FsError::new(
                        FsErrorCode::NotFound,
                        format!(
                            "cannot resolve \"{shown}\": a parent path segment is not a directory"
                        ),
                    ));
                }
                let mut key = real;
                key.extend(&missing);
                return Ok(target_of(&key, &shown));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let next = parent_of(&ancestor);
                // 根目录总能解析，走到这里只是兜底
                if next == ancestor {
                    return Ok(target_of(&display, &shown));
                }
                missing.insert(0, last_component(&ancestor));
                ancestor = next;
            }
            Err(error) => return Err(io_error("resolve", &shown, error)),
        }
    }
}

struct Probe {
    version: String,
    kind: FsFileType,
    size: u64,
    /// POSIX 的权限位，替换时沿用；Windows 上没有。
    mode: Option<u32>,
}

/// 跟随符号链接取元数据；不存在（或路径中间是文件）时为 None。
fn probe(path: &Path) -> io::Result<Option<Probe>> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if is_missing(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    let kind = if metadata.is_file() {
        FsFileType::File
    } else if metadata.is_dir() {
        FsFileType::Directory
    } else {
        FsFileType::Other
    };
    Ok(Some(Probe {
        version: version_of(&metadata),
        kind,
        size: metadata.len(),
        mode: mode_of(&metadata),
    }))
}

#[cfg(unix)]
fn version_of(metadata: &fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let nanos = |seconds: i64, nanos: i64| i128::from(seconds) * 1_000_000_000 + i128::from(nanos);
    format!(
        "{}:{}:{}:{}:{}",
        metadata.dev(),
        metadata.ino(),
        metadata.size(),
        nanos(metadata.mtime(), metadata.mtime_nsec()),
        nanos(metadata.ctime(), metadata.ctime_nsec())
    )
}

/// Windows 上 std 拿不到卷序号与文件号；改名替换会换掉创建时间，内容变了会换掉修改时间，足以当新鲜度标记。
#[cfg(windows)]
fn version_of(metadata: &fs::Metadata) -> String {
    use std::os::windows::fs::MetadataExt;
    format!(
        "{}:{}:{}",
        metadata.file_size(),
        metadata.last_write_time(),
        metadata.creation_time()
    )
}

#[cfg(unix)]
fn mode_of(metadata: &fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(metadata.permissions().mode() & 0o777)
}

#[cfg(windows)]
fn mode_of(_metadata: &fs::Metadata) -> Option<u32> {
    None
}

/// 打开一个普通文件来读，返回它与当时的大小（0.12 的 `fs-local` 的 statRegularFile）。
fn open_regular(target: &FsTarget, verb: &str) -> Result<(File, u64), FsError> {
    let display = &target.display_path;
    let metadata = match fs::metadata(&target.target_key) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(FsError::new(
                FsErrorCode::NotFound,
                format!("cannot {verb} \"{display}\": not found"),
            ));
        }
        Err(error) => return Err(io_error(verb, display, error)),
    };
    if !metadata.is_file() {
        return Err(FsError::new(
            FsErrorCode::NotRegularFile,
            format!("cannot {verb} \"{display}\": not a regular file"),
        ));
    }
    let file = File::open(&target.target_key).map_err(|error| io_error(verb, display, error))?;
    Ok((file, metadata.len()))
}

fn not_text(verb: &str, display: &str, binary: bool) -> FsError {
    let reason = if binary {
        "binary file"
    } else {
        "invalid UTF-8 text"
    };
    FsError::new(
        FsErrorCode::NotText,
        format!("cannot {verb} \"{display}\": {reason}"),
    )
}

/// 严格按 UTF-8 解码并去掉开头的 BOM（同 `new TextDecoder('utf-8', { fatal: true })`）。
fn decode(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes).ok()?;
    Some(text.strip_prefix('\u{feff}').unwrap_or(text))
}

fn scan_text<S, F>(
    target: &FsTarget,
    mut state: S,
    mut each: F,
    cancelled: &AtomicBool,
) -> Result<S, FsError>
where
    F: FnMut(&mut S, &str),
{
    let display = &target.display_path;
    let (mut file, _) = open_regular(target, "read")?;
    let mut buffer = vec![0u8; READ_CHUNK_BYTES];
    // 跨块的 UTF-8：上一块末尾不完整的字节留到下一块
    let mut pending: Vec<u8> = Vec::new();
    let mut sampled = 0;
    let mut started = false;
    loop {
        check(cancelled, "read")?;
        let read = file
            .read(&mut buffer)
            .map_err(|error| io_error("read", display, error))?;
        if read == 0 {
            break;
        }
        let chunk = &buffer[..read];
        if sampled < BINARY_SAMPLE_BYTES {
            let sample = &chunk[..read.min(BINARY_SAMPLE_BYTES - sampled)];
            if sample.contains(&0) {
                return Err(not_text("read", display, true));
            }
            sampled += sample.len();
        }
        pending.extend_from_slice(chunk);
        let valid = match std::str::from_utf8(&pending) {
            Ok(text) => text.len(),
            Err(error) if error.error_len().is_none() => error.valid_up_to(),
            Err(_) => return Err(not_text("read", display, false)),
        };
        let text = std::str::from_utf8(&pending[..valid]).expect("validated above");
        let text = if started {
            text
        } else {
            text.strip_prefix('\u{feff}').unwrap_or(text)
        };
        if !text.is_empty() {
            started = true;
            each(&mut state, text);
        }
        pending.drain(..valid);
    }
    if !pending.is_empty() {
        return Err(not_text("read", display, false));
    }
    Ok(state)
}

/// 打开普通文件，从 `offset` 读最多 `length` 字节。
fn read_window(
    target: &FsTarget,
    offset: u64,
    length: u64,
    cancelled: &AtomicBool,
) -> Result<Vec<u8>, FsError> {
    let display = &target.display_path;
    let (mut file, _) = open_regular(target, "read")?;
    check(cancelled, "read")?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| io_error("read", display, error))?;
    let mut bytes = Vec::new();
    file.take(length)
        .read_to_end(&mut bytes)
        .map_err(|error| io_error("read", display, error))?;
    check(cancelled, "read")?;
    Ok(bytes)
}

/// 列目录时出错：目录刚好不在了按找不到（0.12 的 `fs-local` 的 listingIoError）。
fn listing_error(display: &str, error: io::Error) -> FsError {
    if is_missing(&error) {
        return FsError::new(
            FsErrorCode::NotFound,
            format!("cannot list \"{display}\": not found"),
        );
    }
    io_error("list", display, error)
}

fn list_dir(target: &FsTarget, cancelled: &AtomicBool) -> Result<Vec<FsDirEntry>, FsError> {
    let display = &target.display_path;
    let key = Path::new(&target.target_key);
    let found = probe(key)
        .map_err(|error| listing_error(display, error))?
        .ok_or_else(|| {
            FsError::new(
                FsErrorCode::NotFound,
                format!("cannot list \"{display}\": not found"),
            )
        })?;
    if found.kind != FsFileType::Directory {
        return Err(FsError::new(
            FsErrorCode::NotDirectory,
            format!("cannot list \"{display}\": not a directory"),
        ));
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(key).map_err(|error| listing_error(display, error))? {
        let entry = entry.map_err(|error| listing_error(display, error))?;
        if names.len() == LIST_DIR_MAX_ENTRIES {
            return Err(FsError::new(
                FsErrorCode::TooLarge,
                format!("cannot list \"{display}\": more than {LIST_DIR_MAX_ENTRIES} entries"),
            ));
        }
        names.push(entry.file_name());
    }
    let mut entries = Vec::with_capacity(names.len());
    for name in names {
        check(cancelled, "list")?;
        let shown = name.to_string_lossy().into_owned();
        // 子项按它的路径定位：符号链接的身份是它指向的文件，同 [`FileSystem::resolve`]
        let child = resolve_target(key.join(&name))?;
        let target = target_of(
            Path::new(&child.target_key),
            &display_path(Path::new(display), &shown).to_string_lossy(),
        );
        let info = probe(Path::new(&target.target_key))
            .map_err(|error| listing_error(&target.display_path, error))?;
        entries.push(FsDirEntry {
            name: shown,
            kind: info.as_ref().map_or(FsFileType::Other, |info| info.kind),
            version: info.as_ref().map(|info| info.version.clone()),
            size: info
                .filter(|info| info.kind == FsFileType::File)
                .map(|info| info.size),
            target,
        });
    }
    Ok(entries)
}

/// CRLF 收成 LF（单独的 `\r` 不动），编辑与对照都在这个形式上做。
fn normalize_line_endings(text: &str) -> String {
    text.replace("\r\n", "\n")
}

/// 文件原来的换行风格：看开头 4096 个 UTF-16 单元（同 JS 的 `slice(0, 4096)`），CRLF 比单独的 LF 多时按 CRLF。
fn uses_crlf(raw: &str) -> bool {
    let mut units = 0;
    let end = raw
        .char_indices()
        .find(|(_, ch)| {
            units += ch.len_utf16();
            units > 4096
        })
        .map_or(raw.len(), |(index, _)| index);
    let sample = &raw[..end];
    let crlf = sample.matches("\r\n").count();
    crlf > sample.matches('\n').count() - crlf
}

/// 改动对照用的原文（0.12 的 `fs-local` 的 readTextForDiff）：不是普通文件、到了上限、二进制、不是 UTF-8、读的过程中大小变了
/// 或读不了时为 None，写入照常进行、对照退回整份。
fn read_text_for_diff(path: &Path, cancelled: &AtomicBool) -> Result<Option<String>, FsError> {
    check(cancelled, "read")?;
    let Ok(file) = File::open(path) else {
        return Ok(None);
    };
    let Ok(metadata) = file.metadata() else {
        return Ok(None);
    };
    if !metadata.is_file() || metadata.len() >= DIFF_BASIS_MAX_BYTES as u64 {
        return Ok(None);
    }
    let size = metadata.len();
    let mut bytes = Vec::new();
    if file.take(size + 1).read_to_end(&mut bytes).is_err() {
        return Ok(None);
    }
    check(cancelled, "read")?;
    if bytes.len() as u64 != size || bytes.contains(&0) {
        return Ok(None);
    }
    Ok(decode(&bytes).map(normalize_line_endings))
}

fn write_text(
    target: &FsTarget,
    content: &str,
    expected: Option<FsWriteIntent>,
    cancelled: &AtomicBool,
) -> Result<WriteOutcome, FsError> {
    let key = Path::new(&target.target_key);
    let existing = writable(target, &expected)?;
    let before = match existing {
        Some(_) if content.len() < DIFF_BASIS_MAX_BYTES => read_text_for_diff(key, cancelled)?,
        _ => None,
    };
    let create = matches!(expected, Some(FsWriteIntent::CreateIfAbsent));
    publish(
        key,
        &target.display_path,
        content.as_bytes(),
        existing.as_ref(),
        create,
        cancelled,
    )?;
    Ok(WriteOutcome {
        created: existing.is_none(),
        version: version_after(key),
        before,
        after: normalize_line_endings(content),
    })
}

fn write_bytes(
    target: &FsTarget,
    data: &[u8],
    expected: Option<FsWriteIntent>,
    cancelled: &AtomicBool,
) -> Result<FsWritten, FsError> {
    let key = Path::new(&target.target_key);
    let existing = writable(target, &expected)?;
    let create = matches!(expected, Some(FsWriteIntent::CreateIfAbsent));
    publish(
        key,
        &target.display_path,
        data,
        existing.as_ref(),
        create,
        cancelled,
    )?;
    Ok(FsWritten {
        operation: if existing.is_none() {
            FsWriteOperation::Create
        } else {
            FsWriteOperation::Update
        },
        version: version_after(key),
    })
}

/// 整份写入之前的核对：目标是普通文件或还不存在，且满足写入条件。给出现在的样子（不存在时为 None）。
fn writable(target: &FsTarget, expected: &Option<FsWriteIntent>) -> Result<Option<Probe>, FsError> {
    let display = &target.display_path;
    let key = Path::new(&target.target_key);
    let existing = probe(key).map_err(|error| io_error("write", display, error))?;
    if existing
        .as_ref()
        .is_some_and(|found| found.kind != FsFileType::File)
    {
        return Err(FsError::new(
            FsErrorCode::NotRegularFile,
            format!("cannot write \"{display}\": not a regular file"),
        ));
    }
    match (expected, &existing) {
        (Some(FsWriteIntent::ReplaceIfVersion { .. }), None) => {
            return Err(FsError::new(
                FsErrorCode::StaleVersion,
                format!("cannot write \"{display}\": file no longer exists"),
            ));
        }
        (Some(FsWriteIntent::ReplaceIfVersion { version }), Some(found))
            if *version != found.version =>
        {
            return Err(FsError::new(
                FsErrorCode::StaleVersion,
                format!("cannot write \"{display}\": file changed since it was read"),
            ));
        }
        (Some(FsWriteIntent::CreateIfAbsent), Some(_)) => {
            return Err(not_observed(display));
        }
        _ => {}
    }
    Ok(existing)
}

fn not_observed(display: &str) -> FsError {
    FsError::new(
        FsErrorCode::NotObserved,
        format!("cannot overwrite existing \"{display}\" without reading it first"),
    )
}

fn edit_text(
    target: &FsTarget,
    edit: &TextEdit,
    expected: Option<String>,
    cancelled: &AtomicBool,
) -> Result<EditOutcome, FsError> {
    let display = &target.display_path;
    let key = Path::new(&target.target_key);
    let stale = || {
        FsError::new(
            FsErrorCode::StaleVersion,
            format!("cannot edit \"{display}\": file changed since it was read"),
        )
    };
    let existing = probe(key)
        .map_err(|error| io_error("edit", display, error))?
        // 已读过的文件若在 edit 前被外部删除，应报 FS_NOT_FOUND，避免误导模型「重读已删除的文件」。
        .ok_or_else(|| {
            FsError::new(
                FsErrorCode::NotFound,
                format!("cannot edit \"{display}\": not found"),
            )
        })?;
    if existing.kind != FsFileType::File {
        return Err(FsError::new(
            FsErrorCode::NotRegularFile,
            format!("cannot edit \"{display}\": not a regular file"),
        ));
    }
    if expected.is_some_and(|version| version != existing.version) {
        return Err(stale());
    }
    check(cancelled, "edit")?;
    let bytes = fs::read(key).map_err(|error| io_error("edit", display, error))?;
    check(cancelled, "edit")?;
    if bytes.contains(&0) {
        return Err(not_text("edit", display, true));
    }
    let raw = decode(&bytes).ok_or_else(|| not_text("edit", display, false))?;
    let before = normalize_line_endings(raw);
    let after = apply_literal_edit(&before, edit, display)?;
    let written = if uses_crlf(raw) {
        after.split('\n').collect::<Vec<_>>().join("\r\n")
    } else {
        after.clone()
    };
    publish(
        key,
        display,
        written.as_bytes(),
        Some(&existing),
        false,
        cancelled,
    )?;
    Ok(EditOutcome {
        version: version_after(key),
        before,
        after,
    })
}

/// 在按 LF 的内容上做字面替换（0.12 的 `fs-local` 的 applyLiteralEdit）：查找与替换的文本也先把 CRLF 收成 LF。
fn apply_literal_edit(content: &str, edit: &TextEdit, display: &str) -> Result<String, FsError> {
    let old = normalize_line_endings(&edit.old_string);
    if old.is_empty() {
        return Err(FsError::new(
            FsErrorCode::EditNotFound,
            "old_string must be a non-empty string",
        ));
    }
    let new = normalize_line_endings(&edit.new_string);
    let matches = content.matches(old.as_str()).count();
    if matches == 0 {
        return Err(FsError::new(
            FsErrorCode::EditNotFound,
            format!("old_string was not found in \"{display}\""),
        ));
    }
    if !edit.replace_all && matches > 1 {
        return Err(FsError::new(
            FsErrorCode::AmbiguousEdit,
            format!(
                "old_string matched {matches} times in \"{display}\"; provide a more specific old_string or set replace_all to true"
            ),
        ));
    }
    Ok(content.replace(old.as_str(), &new))
}

/// 写入之后的版本；改名之后文件又被删掉时用一个不会与任何版本相同的标记。
fn version_after(key: &Path) -> String {
    match probe(key) {
        Ok(Some(found)) => found.version,
        _ => format!("missing:{}", key.to_string_lossy()),
    }
}

/// 经暂存文件原子地发布内容（0.12 的 `fs-local` 的 writeFileAtomic）。暂存目录在目标的目录里（同一个卷，改名是原子的），
/// POSIX 上目录 0700、文件 0600，写完落盘再改成原文件的权限位，新建的改成系统默认（umask；0.12 的 `fs-local` 与核心 write
/// 留着 0600，这里改成跟随 umask）；Windows 上替换时先把原文件的 ACL 抄到空的暂存文件上，
/// 发布用 ReplaceFileW 保留原文件的安全描述。`create` 时用硬链接发布：目标已经有了（并发新建）就失败，不覆盖。
fn publish(
    path: &Path,
    display: &str,
    content: &[u8],
    existing: Option<&Probe>,
    create: bool,
    cancelled: &AtomicBool,
) -> Result<(), FsError> {
    check(cancelled, "write")?;
    let directory = parent_of(path);
    fs::create_dir_all(&directory).map_err(|error| io_error("write", display, error))?;
    check(cancelled, "write")?;
    let name = last_component(path).to_string_lossy().into_owned();
    let staging = directory.join(format!(
        ".{name}.{}.{}.tmpdir",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    create_private_dir(&staging).map_err(|error| io_error("write", display, error))?;
    let temp = staging.join(format!("{name}.tmp"));
    let published = stage(path, &temp, content, existing, cancelled)
        .map_err(|error| match error {
            Staged::Fs(error) => error,
            Staged::Io(error) => io_error("write", display, error),
        })
        .and_then(|()| {
            check(cancelled, "write")?;
            if create {
                return fs::hard_link(&temp, path)
                    .map_err(|error| guarded_create_failure(error, path, display));
            }
            replace(path, &temp, existing.is_some())
                .map_err(|error| io_error("write", display, error))
        });
    let cleaned = fs::remove_dir_all(&staging);
    match (published, cleaned) {
        (Ok(()), _) => Ok(()),
        (Err(error), Ok(())) => Err(error),
        (Err(error), Err(cleanup)) => Err(FsError::new(
            FsErrorCode::NotFound,
            format!("write failed ({error}) and temp cleanup failed ({cleanup})"),
        )),
    }
}

enum Staged {
    Fs(FsError),
    Io(io::Error),
}

impl From<io::Error> for Staged {
    fn from(error: io::Error) -> Staged {
        Staged::Io(error)
    }
}

/// 写暂存文件：独占新建、只有自己能读写，写完落盘后换成最终的权限：替换时是原文件的，新建时是系统默认的。
fn stage(
    path: &Path,
    temp: &Path,
    content: &[u8],
    existing: Option<&Probe>,
    cancelled: &AtomicBool,
) -> Result<(), Staged> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(temp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(windows)]
    if existing.is_some() {
        windows::copy_dacl(path, temp)?;
    }
    #[cfg(not(windows))]
    let _ = path;
    check(cancelled, "write").map_err(Staged::Fs)?;
    file.write_all(content)?;
    file.sync_all()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // 暂存文件在私有目录里，换权限之后到发布之前别人也打不开
        let mode = match existing.and_then(|found| found.mode) {
            Some(mode) => mode,
            None => default_file_mode(temp.parent().expect("the staging file has a directory"))?,
        };
        file.set_permissions(fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = existing;
    Ok(())
}

/// 这个进程新建文件的默认权限（0o666 去掉 umask，同 `node:fs` 与 shell 新建的文件）：在私有的暂存目录里按 0o666 新建一个
/// 空文件，读出它实际得到的权限。不用 `umask(2)` 读：读它要先改掉整个进程的 umask，其他线程这时新建的文件会拿错权限。
#[cfg(unix)]
fn default_file_mode(directory: &Path) -> io::Result<u32> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let probe = directory.join(".mode");
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o666)
        .open(&probe)?;
    let mode = file.metadata()?.permissions().mode() & 0o777;
    drop(file);
    fs::remove_file(&probe)?;
    Ok(mode)
}

/// 用暂存文件替换（或新建）目标。Windows 上替换已有文件用 ReplaceFileW（保留原文件的 ACL 等），目标刚好不在了再改名。
fn replace(path: &Path, temp: &Path, replacing: bool) -> io::Result<()> {
    #[cfg(windows)]
    if replacing {
        return match windows::replace_file(path, temp) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => fs::rename(temp, path),
            other => other,
        };
    }
    #[cfg(not(windows))]
    let _ = replacing;
    fs::rename(temp, path)
}

/// 带条件的新建没能发布：目标已经有了按「没读过不能覆盖」拒绝（不是普通文件另报），否则是 IO 失败。
fn guarded_create_failure(error: io::Error, path: &Path, display: &str) -> FsError {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.is_file() => FsError::new(
            FsErrorCode::NotRegularFile,
            format!("cannot write \"{display}\": not a regular file"),
        ),
        Ok(_) => not_observed(display),
        Err(probe) if !is_missing(&probe) => FsError::new(
            FsErrorCode::IoError,
            format!("cannot write \"{display}\": {probe}"),
        ),
        Err(_) if error.kind() == io::ErrorKind::AlreadyExists => not_observed(display),
        Err(_) => FsError::new(
            FsErrorCode::IoError,
            format!("cannot write \"{display}\": {error}"),
        ),
    }
}

#[cfg(unix)]
fn create_private_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    fs::DirBuilder::new().mode(0o700).create(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

#[cfg(windows)]
fn create_private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir(path)
}

/// Windows 的安全描述（0.12 的 `fs-local` 的 win32.js）：抄 DACL 与保留安全描述的替换。
#[cfg(windows)]
mod windows {
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows_sys::Win32::Security::{
        DACL_SECURITY_INFORMATION, GetFileSecurityW, PROTECTED_DACL_SECURITY_INFORMATION,
        SetFileSecurityW,
    };
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain([0]).collect()
    }

    /// 把 `source` 的 DACL 抄到 `destination` 上，并挡住从暂存目录继承的权限。抄的时候 `destination` 必须还是空的。
    pub(super) fn copy_dacl(source: &Path, destination: &Path) -> io::Result<()> {
        let source = wide(source);
        let mut needed = 0u32;
        // SAFETY: 先以空缓冲取所需大小，再按这个大小分配后读出；路径是以 0 结尾的 UTF-16
        unsafe {
            GetFileSecurityW(
                source.as_ptr(),
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                0,
                &mut needed,
            );
        }
        if needed == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut descriptor = vec![0u8; needed as usize];
        let read = unsafe {
            GetFileSecurityW(
                source.as_ptr(),
                DACL_SECURITY_INFORMATION,
                descriptor.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        };
        if read == 0 {
            return Err(io::Error::last_os_error());
        }
        let destination = wide(destination);
        // SAFETY: descriptor 是上面读出的自相对安全描述
        let written = unsafe {
            SetFileSecurityW(
                destination.as_ptr(),
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                descriptor.as_mut_ptr().cast(),
            )
        };
        if written == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// 用 `replacement`（已关闭、同一个卷）替换 `replaced`，保留被替换文件的 ACL 与其余替换时保留的属性。
    pub(super) fn replace_file(replaced: &Path, replacement: &Path) -> io::Result<()> {
        let (replaced, replacement) = (wide(replaced), wide(replacement));
        // SAFETY: 两个路径是以 0 结尾的 UTF-16，其余参数按文档传空
        let done = unsafe {
            ReplaceFileW(
                replaced.as_ptr(),
                replacement.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if done == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fs_at(dir: &Path) -> Arc<FileSystem> {
        FileSystem::new(dir.to_path_buf())
    }

    /// 不围的策略：这些用例只看文件服务自己的行为。
    fn full() -> Policy {
        Policy {
            mode: SandboxMode::DangerFullAccess,
            workspace_root: PathBuf::from("/"),
        }
    }

    fn real(path: &Path) -> String {
        dunce::canonicalize(path)
            .unwrap()
            .to_string_lossy()
            .into_owned()
    }

    #[tokio::test]
    async fn resolve_keeps_identity_across_aliases_and_creation() {
        let dir = tempfile::tempdir().unwrap();
        let root = real(dir.path());
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        let fs = fs_at(dir.path());
        let target = fs.resolve("sub/./new.txt", None).await.unwrap();
        assert_eq!(target.target_key, format!("{root}/sub/new.txt"));
        assert_eq!(
            target.display_path,
            dir.path().join("sub/new.txt").to_string_lossy()
        );
        // 新建之后身份不变；`..` 按物理路径走
        std::fs::write(dir.path().join("sub/new.txt"), "x").unwrap();
        let again = fs.resolve("sub/../sub/new.txt", None).await.unwrap();
        assert_eq!(again.target_key, target.target_key);
        // 缺的目录里有 `..`、路径中间是文件、空路径
        let crossing = fs.resolve("missing/../x", None).await.unwrap_err();
        assert_eq!(crossing.code, FsErrorCode::NotFound);
        let under_file = fs.resolve("sub/new.txt/x", None).await.unwrap_err();
        assert_eq!(under_file.code, FsErrorCode::NotFound);
        assert_eq!(
            fs.resolve("  ", None).await.unwrap_err().message,
            "file_path must be a non-empty string"
        );
    }

    #[tokio::test]
    async fn scan_rejects_binary_and_invalid_text_and_strips_the_bom() {
        let dir = tempfile::tempdir().unwrap();
        let fs = fs_at(dir.path());
        let collect = |name: &'static str| {
            let fs = fs.clone();
            async move {
                let target = fs.resolve(name, None).await.unwrap();
                fs.scan_text(&target, String::new(), |text, chunk| text.push_str(chunk))
                    .await
            }
        };
        std::fs::write(dir.path().join("bom.txt"), "\u{feff}héllo").unwrap();
        assert_eq!(collect("bom.txt").await.unwrap(), "héllo");
        std::fs::write(dir.path().join("bin"), b"a\0b").unwrap();
        assert_eq!(
            collect("bin").await.unwrap_err().message,
            format!(
                "cannot read \"{}\": binary file",
                dir.path().join("bin").display()
            )
        );
        std::fs::write(dir.path().join("bad"), b"ok\xff").unwrap();
        assert_eq!(collect("bad").await.unwrap_err().code, FsErrorCode::NotText);
        // 多字节字符跨过读取的块
        let long = format!("{}é", "a".repeat(READ_CHUNK_BYTES - 1));
        std::fs::write(dir.path().join("long"), &long).unwrap();
        assert_eq!(collect("long").await.unwrap(), long);
        assert_eq!(
            collect("missing").await.unwrap_err().code,
            FsErrorCode::NotFound
        );
    }

    #[tokio::test]
    async fn write_guards_and_reports_the_diff_basis() {
        let dir = tempfile::tempdir().unwrap();
        let fs = fs_at(dir.path());
        let target = fs.resolve("deep/a.txt", None).await.unwrap();
        let created = fs
            .write_text(
                &target,
                "one\r\n",
                Some(FsWriteIntent::CreateIfAbsent),
                &full(),
            )
            .await
            .unwrap();
        assert!(created.created);
        assert_eq!(created.before, None);
        assert_eq!(created.after, "one\n");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("deep/a.txt")).unwrap(),
            "one\r\n"
        );
        // 已有的文件：只许新建时拒绝；按版本替换时版本要对
        let refused = fs
            .write_text(&target, "x", Some(FsWriteIntent::CreateIfAbsent), &full())
            .await
            .unwrap_err();
        assert_eq!(refused.code, FsErrorCode::NotObserved);
        let stale = fs
            .write_text(
                &target,
                "x",
                Some(FsWriteIntent::ReplaceIfVersion {
                    version: "old".into(),
                }),
                &full(),
            )
            .await
            .unwrap_err();
        assert_eq!(stale.code, FsErrorCode::StaleVersion);
        let replaced = fs
            .write_text(
                &target,
                "two",
                Some(FsWriteIntent::ReplaceIfVersion {
                    version: created.version.clone(),
                }),
                &full(),
            )
            .await
            .unwrap();
        assert!(!replaced.created);
        assert_eq!(replaced.before.as_deref(), Some("one\n"));
        assert_ne!(replaced.version, created.version);
        // 暂存目录不留下
        let names: Vec<_> = std::fs::read_dir(dir.path().join("deep"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["a.txt"]);
    }

    /// 这个进程新建文件得到的权限（0o666 去掉 umask），按 `File::create` 实际得到的取，不改进程的 umask（会影响并行的测试）。
    #[cfg(unix)]
    fn umask_mode(dir: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        let probe = dir.join("umask-probe");
        std::fs::File::create(&probe).unwrap();
        let mode = std::fs::metadata(&probe).unwrap().permissions().mode() & 0o777;
        std::fs::remove_file(&probe).unwrap();
        mode
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn new_files_follow_the_umask_and_rewrites_keep_their_bits() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let expected = umask_mode(dir.path());
        let fs = fs_at(dir.path());
        let mode = |name: &str| {
            std::fs::metadata(dir.path().join(name))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        };
        // 新建：文本、二进制、只许新建的二进制（硬链接发布），以及缺父目录的
        let text = fs.resolve("a.txt", None).await.unwrap();
        fs.write_text(&text, "x", None, &full()).await.unwrap();
        for (name, expected_write) in [
            ("b.bin", None),
            ("c.bin", Some(FsWriteIntent::CreateIfAbsent)),
            ("d/e.bin", None),
        ] {
            let target = fs.resolve(name, None).await.unwrap();
            fs.write_bytes(&target, b"x".to_vec(), expected_write, &full())
                .await
                .unwrap();
        }
        for name in ["a.txt", "b.bin", "c.bin", "d/e.bin"] {
            assert_eq!(mode(name), expected, "{name}");
        }
        // 改写已有文件保持原权限，包括比默认更严与更宽的
        for (name, bits) in [("private.txt", 0o600), ("tool.sh", 0o755)] {
            let path = dir.path().join(name);
            std::fs::write(&path, "old").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(bits)).unwrap();
            let target = fs.resolve(name, None).await.unwrap();
            fs.write_text(&target, "new", None, &full()).await.unwrap();
            assert_eq!(mode(name), bits, "{name} (text)");
            fs.write_bytes(&target, b"newer".to_vec(), None, &full())
                .await
                .unwrap();
            assert_eq!(mode(name), bits, "{name} (bytes)");
        }
        // 暂存目录与探测用的空文件都不留下
        let mut names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            ["a.txt", "b.bin", "c.bin", "d", "private.txt", "tool.sh"]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn replacing_keeps_the_permission_bits() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("script.sh");
        std::fs::write(&path, "echo 1").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o751)).unwrap();
        let fs = fs_at(dir.path());
        let target = fs.resolve("script.sh", None).await.unwrap();
        fs.write_text(&target, "echo 2", None, &full())
            .await
            .unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o751);
    }

    #[tokio::test]
    async fn edit_matches_literally_and_keeps_crlf() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.txt");
        std::fs::write(&path, "a\r\nb\r\na\r\n").unwrap();
        let fs = fs_at(dir.path());
        let target = fs.resolve("a.txt", None).await.unwrap();
        let edit = |old: &str, new: &str, all: bool| TextEdit {
            old_string: old.into(),
            new_string: new.into(),
            replace_all: all,
        };
        let ambiguous = fs
            .edit_text(&target, edit("a", "c", false), None, &full())
            .await
            .unwrap_err();
        assert_eq!(ambiguous.code, FsErrorCode::AmbiguousEdit);
        let missing = fs
            .edit_text(&target, edit("zzz", "c", false), None, &full())
            .await
            .unwrap_err();
        assert_eq!(missing.code, FsErrorCode::EditNotFound);
        let stale = fs
            .edit_text(&target, edit("b", "c", false), Some("old".into()), &full())
            .await
            .unwrap_err();
        assert_eq!(stale.code, FsErrorCode::StaleVersion);
        let edited = fs
            .edit_text(&target, edit("a\r\nb", "x\ny", false), None, &full())
            .await
            .unwrap();
        assert_eq!(edited.before, "a\nb\na\n");
        assert_eq!(edited.after, "x\ny\na\n");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "x\r\ny\r\na\r\n");
        let all = fs
            .edit_text(
                &target,
                edit("\n", "\n\n", true),
                Some(edited.version),
                &full(),
            )
            .await
            .unwrap();
        assert_eq!(all.after, "x\n\ny\n\na\n\n");
        std::fs::remove_file(&path).unwrap();
        let removed = fs
            .edit_text(&target, edit("x", "z", false), Some(all.version), &full())
            .await
            .unwrap_err();
        assert_eq!(removed.code, FsErrorCode::NotFound);
    }

    #[tokio::test]
    async fn read_bytes_is_bounded() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("b"), [1u8, 0, 2]).unwrap();
        let fs = fs_at(dir.path());
        let target = fs.resolve("b", None).await.unwrap();
        assert_eq!(fs.read_bytes(&target, 3).await.unwrap(), [1, 0, 2]);
        assert_eq!(
            fs.read_bytes(&target, 2).await.unwrap_err().code,
            FsErrorCode::TooLarge
        );
    }

    #[tokio::test]
    async fn read_text_is_bounded_and_keeps_the_text_rules() {
        let dir = tempfile::tempdir().unwrap();
        let fs = fs_at(dir.path());
        std::fs::write(dir.path().join("bom.txt"), "\u{feff}héllo").unwrap();
        let target = fs.resolve("bom.txt", None).await.unwrap();
        assert_eq!(fs.read_text(&target).await.unwrap(), "héllo");
        std::fs::write(dir.path().join("bin"), b"a\0b").unwrap();
        let binary = fs.resolve("bin", None).await.unwrap();
        assert_eq!(
            fs.read_text(&binary).await.unwrap_err().code,
            FsErrorCode::NotText
        );
        let big = dir.path().join("big");
        std::fs::write(&big, vec![b'a'; READ_MAX_BYTES as usize + 1]).unwrap();
        let big = fs.resolve("big", None).await.unwrap();
        assert_eq!(
            fs.read_text(&big).await.unwrap_err().code,
            FsErrorCode::TooLarge
        );
    }

    /// 逐块读到文件末尾。
    async fn chunks(fs: &FileSystem, target: &FsTarget) -> Result<Vec<String>, FsError> {
        let (mut offset, mut chunks) = (0, Vec::new());
        loop {
            let chunk = fs.read_text_chunk(target, offset).await?;
            let Some(next) = chunk.next_offset else {
                return Ok(chunks);
            };
            chunks.push(chunk.text);
            offset = next;
        }
    }

    #[tokio::test]
    async fn text_chunks_keep_characters_whole() {
        let dir = tempfile::tempdir().unwrap();
        let fs = fs_at(dir.path());
        // 多字节字符跨过块的边界：一块在字符之前结束，下一块从它开始
        let long = format!(
            "\u{feff}{}é{}",
            "a".repeat(READ_CHUNK_BYTES - 4),
            "b".repeat(10)
        );
        std::fs::write(dir.path().join("long"), &long).unwrap();
        let target = fs.resolve("long", None).await.unwrap();
        let read = chunks(&fs, &target).await.unwrap();
        assert_eq!(read.len(), 2);
        assert_eq!(read.concat(), long.trim_start_matches('\u{feff}'));
        // 前 8192 字节里的 NUL 是二进制；之后的只要是合法 UTF-8 就照样读（同 scan_text）
        std::fs::write(dir.path().join("bin"), b"a\0b").unwrap();
        let binary = fs.resolve("bin", None).await.unwrap();
        assert_eq!(
            chunks(&fs, &binary).await.unwrap_err().code,
            FsErrorCode::NotText
        );
        let mut late = vec![b'a'; BINARY_SAMPLE_BYTES];
        late.push(0);
        std::fs::write(dir.path().join("late"), &late).unwrap();
        let late_nul = fs.resolve("late", None).await.unwrap();
        assert_eq!(
            chunks(&fs, &late_nul).await.unwrap().concat().len(),
            late.len()
        );
        // 不合法的字节，与文件在半个字符处结束
        for (name, bytes) in [("bad", &b"ok\xff!"[..]), ("cut", &b"ok\xc3"[..])] {
            std::fs::write(dir.path().join(name), bytes).unwrap();
            let target = fs.resolve(name, None).await.unwrap();
            assert_eq!(
                chunks(&fs, &target).await.unwrap_err().code,
                FsErrorCode::NotText,
                "{name}"
            );
        }
        std::fs::write(dir.path().join("empty"), b"").unwrap();
        let empty = fs.resolve("empty", None).await.unwrap();
        assert!(chunks(&fs, &empty).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn byte_ranges_stop_at_the_end_of_the_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("b"), [1u8, 0, 2, 3]).unwrap();
        let fs = fs_at(dir.path());
        let target = fs.resolve("b", None).await.unwrap();
        assert_eq!(fs.read_byte_range(&target, 1, 2).await.unwrap(), [0, 2]);
        assert_eq!(fs.read_byte_range(&target, 3, 5).await.unwrap(), [3]);
        assert!(fs.read_byte_range(&target, 9, 5).await.unwrap().is_empty());
        assert!(fs.read_byte_range(&target, 0, 0).await.unwrap().is_empty());
        assert_eq!(
            fs.read_byte_range(&target, 0, READ_MAX_BYTES + 1)
                .await
                .unwrap_err()
                .code,
            FsErrorCode::TooLarge
        );
        let missing = fs.resolve("missing", None).await.unwrap();
        assert_eq!(
            fs.read_byte_range(&missing, 0, 1).await.unwrap_err().code,
            FsErrorCode::NotFound
        );
    }

    #[tokio::test]
    async fn list_dir_gives_metadata_and_refuses_too_many_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = real(dir.path());
        let fs = fs_at(dir.path());
        std::fs::write(dir.path().join("file.txt"), "abc").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        let target = fs.resolve(".", None).await.unwrap();
        let mut entries = fs.list_dir(&target).await.unwrap();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(entries[0].name, "file.txt");
        assert_eq!(entries[0].kind, FsFileType::File);
        assert_eq!(entries[0].size, Some(3));
        assert!(entries[0].version.is_some());
        let file_key = Path::new(&root)
            .join("file.txt")
            .to_string_lossy()
            .into_owned();
        assert_eq!(entries[0].target.target_key, file_key);
        assert_eq!(entries[1].kind, FsFileType::Directory);
        assert_eq!(entries[1].size, None);
        // 列目录不读内容：子项的目标可以直接用
        assert_eq!(fs.stat(&entries[0].target).await.unwrap().unwrap().size, 3);
        #[cfg(unix)]
        {
            // 符号链接的身份是它指向的文件；断掉的链接没有元数据
            std::os::unix::fs::symlink(dir.path().join("file.txt"), dir.path().join("link"))
                .unwrap();
            std::os::unix::fs::symlink(dir.path().join("gone"), dir.path().join("broken")).unwrap();
            let entries = fs.list_dir(&target).await.unwrap();
            let entry = |name: &str| entries.iter().find(|entry| entry.name == name).unwrap();
            assert_eq!(entry("link").target.target_key, file_key);
            assert_eq!(entry("link").kind, FsFileType::File);
            assert_eq!(entry("broken").kind, FsFileType::Other);
            assert_eq!(entry("broken").version, None);
        }
        let file = fs.resolve("file.txt", None).await.unwrap();
        assert_eq!(
            fs.list_dir(&file).await.unwrap_err().code,
            FsErrorCode::NotDirectory
        );
        let missing = fs.resolve("missing", None).await.unwrap();
        assert_eq!(
            fs.list_dir(&missing).await.unwrap_err().code,
            FsErrorCode::NotFound
        );
        let many = tempfile::tempdir().unwrap();
        for index in 0..=LIST_DIR_MAX_ENTRIES {
            std::fs::File::create(many.path().join(index.to_string())).unwrap();
        }
        let crowded = fs
            .resolve(&many.path().to_string_lossy(), None)
            .await
            .unwrap();
        assert_eq!(
            fs.list_dir(&crowded).await.unwrap_err().code,
            FsErrorCode::TooLarge
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn lstat_does_not_follow_the_last_link() {
        let dir = tempfile::tempdir().unwrap();
        let fs = fs_at(dir.path());
        std::fs::write(dir.path().join("file"), "abc").unwrap();
        std::os::unix::fs::symlink(dir.path().join("file"), dir.path().join("link")).unwrap();
        let file = fs.lstat("file", None).await.unwrap().unwrap();
        assert_eq!((file.kind, file.size), (PathKind::File, 3));
        let link = fs.lstat("link", None).await.unwrap().unwrap();
        assert_eq!(link.kind, PathKind::Symlink);
        assert_ne!(link.version, file.version);
        assert_eq!(fs.lstat("missing", None).await.unwrap(), None);
        assert_eq!(
            fs.lstat(" ", None).await.unwrap_err().code,
            FsErrorCode::NotFound
        );
    }

    #[test]
    fn line_endings_follow_the_majority_of_the_sample() {
        assert!(uses_crlf("a\r\nb\r\nc\n"));
        assert!(!uses_crlf("a\r\nb\nc\n"));
        assert!(!uses_crlf("no newline"));
    }

    #[tokio::test]
    async fn writes_are_fenced_by_the_policy() {
        let dir = tempfile::tempdir().unwrap();
        let fs = fs_at(dir.path());
        let policy = |mode| Policy {
            mode,
            workspace_root: dir.path().to_path_buf(),
        };
        let inside = fs.resolve("a.txt", None).await.unwrap();
        let denied = fs
            .write_text(&inside, "x", None, &policy(SandboxMode::ReadOnly))
            .await
            .unwrap_err();
        assert_eq!(denied.code, FsErrorCode::SandboxDenied);
        assert_eq!(
            denied.message,
            format!(
                "cannot write \"{}\": file access denied under read-only mode",
                inside.display_path
            )
        );
        fs.write_text(&inside, "x", None, &policy(SandboxMode::WorkspaceWrite))
            .await
            .unwrap();
        // 临时目录以外、工作区以外（写不成，拒绝发生在写之前）
        let away = fs.resolve("/ftai-fence-test/b.txt", None).await.unwrap();
        for denied in [
            fs.write_text(&away, "x", None, &policy(SandboxMode::WorkspaceWrite))
                .await
                .unwrap_err(),
            fs.write_bytes(
                &away,
                b"x".to_vec(),
                None,
                &policy(SandboxMode::WorkspaceWrite),
            )
            .await
            .unwrap_err(),
        ] {
            assert_eq!(denied.code, FsErrorCode::SandboxDenied);
            assert!(
                denied
                    .message
                    .ends_with("denied under workspace-write mode")
            );
        }
        // 定位之后链接被换到别处：写之前重新定位，按新的目标拒绝
        #[cfg(unix)]
        {
            std::fs::create_dir(dir.path().join("real")).unwrap();
            std::fs::write(dir.path().join("real/c.txt"), "a").unwrap();
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(dir.path().join("real"), &link).unwrap();
            let through = fs.resolve("link/c.txt", None).await.unwrap();
            std::fs::remove_file(&link).unwrap();
            std::os::unix::fs::symlink("/usr", &link).unwrap();
            let denied = fs
                .edit_text(
                    &through,
                    TextEdit {
                        old_string: "a".into(),
                        new_string: "b".into(),
                        replace_all: false,
                    },
                    None,
                    &policy(SandboxMode::WorkspaceWrite),
                )
                .await
                .unwrap_err();
            assert_eq!(denied.code, FsErrorCode::SandboxDenied);
            assert_eq!(
                std::fs::read_to_string(dir.path().join("real/c.txt")).unwrap(),
                "a"
            );
        }
    }
}

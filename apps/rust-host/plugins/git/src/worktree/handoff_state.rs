//! 交接时跨工作区搬运的精确未提交状态，照 0.12 的 `worktree/handoff-state.ts`（移植自 0.11 的 `capture_worktree_handoff_state` 等）。
//!
//! 暂存区补丁与工作区最终补丁分开保存（都相对同一个 HEAD），应用后 `M `、` M`、`MM`、改名与二进制内容都能复原；
//! 未被忽略的未跟踪文件单独复制，被忽略的文件永远留在源侧。另存一份 `status --porcelain=v2` 作为指纹，
//! 应用、清空与回滚前后都逐字节核对：状态码相同而内容被外部改过的情况也能拦下。
//!
//! 事务开始改动 git 之前，快照完整写进事务目录（见 handoff_journal.rs），崩溃后的恢复复用同一套 apply / clear / verify。
//! 写下的文件与 0.12 相同，两个宿主并存时任一方都能恢复对方中断的交接。

use std::collections::BTreeSet;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde::{Deserialize, Serialize};
use tempfile::TempDir;

use crate::parse::nul_separated;
use crate::runner::{RunOptions, command_failed};
use crate::worktree::fs::{
    copy_entry, file_error_text, is_plain_relative, lstat, other, same_entry,
};
use crate::worktree::git::{git, git_bytes, git_with, head_commit};
use crate::worktree::local_state::{patch_diff, utf8_path};

const VERSION: u32 = 1;
const MANIFEST: &str = "snapshot.json";
const STAGED_PATCH: &str = "staged.patch";
const WORKTREE_PATCH: &str = "worktree.patch";
const STATUS_FINGERPRINT: &str = "status.bin";
const UNTRACKED_DIR: &str = "untracked";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    base_commit: String,
    untracked_paths: Vec<String>,
}

pub struct HandoffState {
    /// 两份补丁共同的基准：目标必须检出这个提交才能应用。
    pub base_commit: String,
    pub staged_patch: Vec<u8>,
    pub worktree_patch: Vec<u8>,
    /// 未跟踪文件副本所在的目录。
    pub untracked_root: PathBuf,
    pub untracked_paths: Vec<String>,
    pub status_fingerprint: Vec<u8>,
    /// 捕获时建的临时副本，随值释放删除；从事务目录读回的快照没有。
    _copies: Option<TempDir>,
}

impl HandoffState {
    /// 有没有任何未提交的内容（含未跟踪文件）。
    pub fn has_changes(&self) -> bool {
        !self.status_fingerprint.is_empty()
    }
}

/// 某个未跟踪文件读写失败；带上它的仓库相对路径。
fn file_failed(operation: &str, path: &str, error: &io::Error) -> RemoteError {
    other(format!("{operation} {path}: {}", file_error_text(error)))
}

fn mismatch(worktree: &Path) -> RemoteError {
    other(format!(
        "{} no longer matches the captured handoff state",
        worktree.display()
    ))
}

fn non_ignored_untracked(worktree: &Path) -> Result<Vec<String>, RemoteError> {
    let listed = git_bytes(
        worktree,
        ["ls-files", "--others", "--exclude-standard", "-z", "--"],
    )?;
    let paths = nul_separated(&listed)
        .into_iter()
        .map(utf8_path)
        .collect::<Result<Vec<_>, _>>()
        .map_err(other)?;
    for path in &paths {
        // 未跟踪的嵌套仓库以 `dir/` 列出：去掉结尾的 `/` 后照常复制，由 copy_entry 按「不支持的类型」报出
        if !is_plain_relative(path.trim_end_matches('/')) {
            return Err(other(format!("path escapes the repository: {path}")));
        }
    }
    Ok(paths)
}

fn status_fingerprint(worktree: &Path) -> Result<Vec<u8>, RemoteError> {
    git_bytes(
        worktree,
        [
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=none",
            "--",
        ],
    )
}

fn staged_patch(worktree: &Path, base: &str) -> Result<Vec<u8>, RemoteError> {
    let mut args = patch_diff();
    args.extend(["--cached", base, "--"]);
    git_bytes(worktree, args)
}

fn worktree_patch(worktree: &Path, base: &str) -> Result<Vec<u8>, RemoteError> {
    let mut args = patch_diff();
    args.extend([base, "--"]);
    git_bytes(worktree, args)
}

/// 只读捕获源工作区的状态，不改它的 index、分支或文件。
pub fn capture_handoff_state(worktree: &Path) -> Result<HandoffState, RemoteError> {
    let head = git(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if !head.succeeded() {
        return Err(other(format!(
            "worktree has no HEAD commit: {}",
            worktree.display()
        )));
    }
    let base_commit = head.stdout_text().trim().to_owned();
    let staged = staged_patch(worktree, &base_commit)?;
    let unstaged = worktree_patch(worktree, &base_commit)?;
    let untracked_paths = non_ignored_untracked(worktree)?;
    let copies = tempfile::Builder::new()
        .prefix("ftai-handoff-")
        .tempdir()
        .map_err(|error| other(error.to_string()))?;
    for path in &untracked_paths {
        copy_entry(&worktree.join(path), &copies.path().join(path))
            .map_err(|error| file_failed("capture", path, &error))?;
    }
    let fingerprint = status_fingerprint(worktree)?;
    Ok(HandoffState {
        base_commit,
        staged_patch: staged,
        worktree_patch: unstaged,
        untracked_root: copies.path().to_path_buf(),
        untracked_paths,
        status_fingerprint: fingerprint,
        _copies: Some(copies),
    })
}

fn ensure_base(worktree: &Path, state: &HandoffState) -> Result<(), RemoteError> {
    let actual = head_commit(worktree)?;
    if actual != state.base_commit {
        return Err(other(format!(
            "{} is at {actual}, expected {}",
            worktree.display(),
            state.base_commit
        )));
    }
    Ok(())
}

fn apply_patch(worktree: &Path, cached: bool, patch: &[u8]) -> Result<(), RemoteError> {
    let mut args = vec!["apply"];
    if cached {
        args.push("--cached");
    }
    args.extend(["--binary", "--whitespace=nowarn", "-"]);
    let applied = git_with(
        worktree,
        args,
        &RunOptions {
            input: Some(patch.to_vec()),
            ..RunOptions::default()
        },
    );
    if !applied.succeeded() {
        return Err(command_failed(&applied));
    }
    Ok(())
}

/// 在与快照同一 HEAD 的干净工作区上复原状态：先写工作区最终内容，再单独写 index，最后复制未跟踪文件，
/// 完成后逐字节核对。
pub fn apply_handoff_state(worktree: &Path, state: &HandoffState) -> Result<(), RemoteError> {
    ensure_base(worktree, state)?;
    if !state.worktree_patch.is_empty() {
        apply_patch(worktree, false, &state.worktree_patch)?;
    }
    if !state.staged_patch.is_empty() {
        apply_patch(worktree, true, &state.staged_patch)?;
    }
    for path in &state.untracked_paths {
        let target = worktree.join(path);
        if lstat(&target).is_some() {
            return Err(other(format!("apply {path}: target already exists")));
        }
        copy_entry(&state.untracked_root.join(path), &target)
            .map_err(|error| file_failed("apply", path, &error))?;
    }
    verify_handoff_state(worktree, state)
}

/// 清掉快照覆盖的已跟踪与未跟踪内容。先核对源侧自捕获后没有再变化，才做 `reset --hard`；
/// 只删清单里的文件或符号链接，父目录只在已经空了时删除，不碰与它们同处的被忽略文件。
pub fn clear_handoff_state(worktree: &Path, state: &HandoffState) -> Result<(), RemoteError> {
    verify_handoff_state(worktree, state)?;
    let reset = git(
        worktree,
        ["reset", "--hard", state.base_commit.as_str(), "--"],
    );
    if !reset.succeeded() {
        return Err(command_failed(&reset));
    }

    let mut parents = BTreeSet::new();
    for path in &state.untracked_paths {
        let target = worktree.join(path);
        if let Some(info) = lstat(&target) {
            if !info.is_file() && !info.file_type().is_symlink() {
                return Err(other(format!(
                    "clear {path}: captured entry is no longer a file or symlink"
                )));
            }
            remove_entry(&target).map_err(|error| file_failed("clear", path, &error))?;
        }
        let mut parent = Path::new(path).parent();
        while let Some(directory) = parent.filter(|directory| !directory.as_os_str().is_empty()) {
            parents.insert(directory.to_path_buf());
            parent = directory.parent();
        }
    }
    // 深的先删；非空或已不在的跳过
    let mut parents: Vec<PathBuf> = parents.into_iter().collect();
    parents.sort_by_key(|parent| std::cmp::Reverse(parent.as_os_str().len()));
    for parent in parents {
        if let Err(error) = std::fs::remove_dir(worktree.join(&parent))
            && error.kind() != io::ErrorKind::NotFound
            && error.kind() != io::ErrorKind::DirectoryNotEmpty
            && error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(file_failed(
                "clear directory",
                &parent.to_string_lossy(),
                &error,
            ));
        }
    }
    Ok(())
}

/// 删一个文件或符号链接。Windows 上指向目录的符号链接要按目录删。
fn remove_entry(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Err(error)
            if cfg!(windows)
                && std::fs::symlink_metadata(path)
                    .is_ok_and(|info| info.file_type().is_symlink()) =>
        {
            std::fs::remove_dir(path).map_err(|_| error)
        }
        result => result,
    }
}

/// 工作区是否正好是快照的状态：HEAD、两份补丁、未跟踪文件的清单与内容、状态指纹全部一致。
pub fn verify_handoff_state(worktree: &Path, state: &HandoffState) -> Result<(), RemoteError> {
    ensure_base(worktree, state)?;
    if staged_patch(worktree, &state.base_commit)? != state.staged_patch {
        return Err(mismatch(worktree));
    }
    if worktree_patch(worktree, &state.base_commit)? != state.worktree_patch {
        return Err(mismatch(worktree));
    }
    let untracked = non_ignored_untracked(worktree)?;
    if untracked != state.untracked_paths {
        return Err(mismatch(worktree));
    }
    for path in &untracked {
        if !same_entry(&worktree.join(path), &state.untracked_root.join(path)) {
            return Err(mismatch(worktree));
        }
    }
    if status_fingerprint(worktree)? != state.status_fingerprint {
        return Err(mismatch(worktree));
    }
    Ok(())
}

// ── 持久化 ──────────────────────────────────────────────────────────────────

/// 目录项落盘。Windows 上打不开目录做 fsync，跳过（同旧版）。
pub fn sync_directory(path: &Path) -> io::Result<()> {
    if cfg!(windows) {
        return Ok(());
    }
    std::fs::File::open(path)?.sync_all()
}

/// 文件内容落盘。Windows 的 FlushFileBuffers 要求写权限，以读方式打开会报拒绝访问；
/// 复制来的只读文件临时去掉只读属性再同步，之后恢复。
fn sync_file(path: &Path) -> io::Result<()> {
    if !cfg!(windows) {
        return std::fs::File::open(path)?.sync_all();
    }
    let flush = || {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)?
            .sync_all()
    };
    match flush() {
        Ok(()) => Ok(()),
        Err(error) => {
            let permissions = std::fs::metadata(path)?.permissions();
            if error.kind() != io::ErrorKind::PermissionDenied || !permissions.readonly() {
                return Err(error);
            }
            let mut writable = permissions.clone();
            writable.set_readonly(false);
            std::fs::set_permissions(path, writable)?;
            let flushed = flush();
            std::fs::set_permissions(path, permissions)?;
            flushed
        }
    }
}

/// 写入并落盘一个新文件；已存在时失败。
pub fn write_synced(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(data)?;
    file.sync_all()
}

/// 把快照完整写进 `root`（必须还不存在）。清单最后写：它存在即表示补丁与未跟踪文件的副本都已落盘；
/// 中途失败时删掉整个目录，恢复时缺清单的目录按交接还没开始处理。
pub fn persist_handoff_state(state: &HandoffState, root: &Path) -> Result<(), RemoteError> {
    std::fs::create_dir(root).map_err(|error| other(error.to_string()))?;
    let written = (|| -> Result<(), RemoteError> {
        let io = |error: io::Error| other(error.to_string());
        let untracked_root = root.join(UNTRACKED_DIR);
        std::fs::create_dir(&untracked_root).map_err(io)?;
        write_synced(&root.join(STAGED_PATCH), &state.staged_patch).map_err(io)?;
        write_synced(&root.join(WORKTREE_PATCH), &state.worktree_patch).map_err(io)?;
        write_synced(&root.join(STATUS_FINGERPRINT), &state.status_fingerprint).map_err(io)?;
        for path in &state.untracked_paths {
            let copy = untracked_root.join(path);
            let persist = |error: io::Error| file_failed("persist", path, &error);
            copy_entry(&state.untracked_root.join(path), &copy).map_err(persist)?;
            // 复制返回不代表已经落盘：符号链接只同步目录项，普通文件连内容一起，沿途目录逐级同步
            if std::fs::symlink_metadata(&copy).map_err(persist)?.is_file() {
                sync_file(&copy).map_err(persist)?;
            }
            let mut parent = copy.parent();
            while let Some(directory) =
                parent.filter(|directory| directory.starts_with(&untracked_root))
            {
                sync_directory(directory).map_err(io)?;
                parent = directory.parent();
            }
        }
        let manifest = Manifest {
            version: VERSION,
            base_commit: state.base_commit.clone(),
            untracked_paths: state.untracked_paths.clone(),
        };
        let json =
            serde_json::to_string_pretty(&manifest).map_err(|error| other(error.to_string()))?;
        write_synced(&root.join(MANIFEST), json.as_bytes()).map_err(io)?;
        sync_directory(root).map_err(io)
    })();
    if written.is_err() {
        let _ = std::fs::remove_dir_all(root);
    }
    written
}

/// 读回快照失败：还没写完整（没有清单），或其余原因。
#[derive(Debug)]
pub enum LoadError {
    Incomplete,
    Other(RemoteError),
}

/// 从事务目录读回快照；未跟踪文件直接用目录里的副本。
pub fn load_handoff_state(root: &Path) -> Result<HandoffState, LoadError> {
    let failed = |error: String| LoadError::Other(other(error));
    let raw = match std::fs::read_to_string(root.join(MANIFEST)) {
        Ok(raw) => raw,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(LoadError::Incomplete),
        Err(error) => return Err(failed(error.to_string())),
    };
    let unsupported = || failed(format!("unsupported handoff snapshot: {}", root.display()));
    let manifest: Manifest = serde_json::from_str(&raw).map_err(|_| unsupported())?;
    if manifest.version != VERSION {
        return Err(unsupported());
    }
    if manifest
        .untracked_paths
        .iter()
        .any(|path| !is_plain_relative(path.trim_end_matches('/')))
    {
        return Err(failed(format!(
            "handoff snapshot has an unsafe path: {}",
            root.display()
        )));
    }
    let read =
        |name: &str| std::fs::read(root.join(name)).map_err(|error| failed(error.to_string()));
    Ok(HandoffState {
        base_commit: manifest.base_commit,
        staged_patch: read(STAGED_PATCH)?,
        worktree_patch: read(WORKTREE_PATCH)?,
        untracked_root: root.join(UNTRACKED_DIR),
        untracked_paths: manifest.untracked_paths,
        status_fingerprint: read(STATUS_FINGERPRINT)?,
        _copies: None,
    })
}

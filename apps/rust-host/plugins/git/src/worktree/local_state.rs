//! 把项目目录里未提交的改动带进新 worktree（新建对话时勾选「带上本地改动」），照 0.12 的 `worktree/local-state.ts`
//! （移植自 0.11 的 `capture_worktree_local_state` / `apply_worktree_local_state`）。
//!
//! 不用 stash，也不改项目的 index、分支或文件：已跟踪文件的暂存与未暂存改动合成一份相对 HEAD 的补丁，
//! 未被忽略的未跟踪文件复制到临时目录。被忽略的文件不在这里处理，由 `.worktreeinclude` 负责（见 include.rs）。

use std::path::Path;

use ftai_remote::RemoteError;
use tempfile::TempDir;

use crate::parse::nul_separated;
use crate::repo::DIFF_PREFIXES;
use crate::runner::{RunOptions, command_failed};
use crate::worktree::fs::{copy_entry, file_error_text, is_plain_relative, lstat, other};
use crate::worktree::git::{git, git_bytes, git_with};

/// 补丁用的 diff 参数：二进制、完整 SHA，且不受用户的外部 diff、textconv、颜色与路径前缀配置影响。
pub fn patch_diff() -> Vec<&'static str> {
    let mut args = vec![
        "diff",
        "--binary",
        "--full-index",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
    ];
    args.extend(DIFF_PREFIXES);
    args
}

/// git 给出的路径字节解成字符串；不是合法 UTF-8 的无法原样还原成文件名，按失败处理。
pub fn utf8_path(raw: &[u8]) -> Result<String, String> {
    String::from_utf8(raw.to_vec())
        .map_err(|_| format!("path is not valid UTF-8: {}", String::from_utf8_lossy(raw)))
}

/// 带上本地改动时的失败：某个未跟踪文件读写失败（界面带上它的路径展示），或其余失败。
#[derive(Debug)]
pub enum LocalStateError {
    File { path: String, detail: String },
    Other(RemoteError),
}

impl From<RemoteError> for LocalStateError {
    fn from(error: RemoteError) -> LocalStateError {
        LocalStateError::Other(error)
    }
}

pub struct LocalState {
    /// 新 worktree 必须从这个提交出发，不能再解析一次可能已经移动的分支名。
    pub base_commit: String,
    pub tracked_patch: Vec<u8>,
    pub untracked_paths: Vec<String>,
    /// 未跟踪文件的副本，随值释放删除。
    untracked: TempDir,
}

pub fn capture_local_state(repo: &Path) -> Result<LocalState, LocalStateError> {
    let head = git(repo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if !head.succeeded() {
        return Err(other(format!(
            "git repository has no HEAD commit: {}",
            repo.display()
        ))
        .into());
    }
    let base_commit = head.stdout_text().trim().to_owned();
    let mut args = patch_diff();
    args.extend([base_commit.as_str(), "--"]);
    let tracked_patch = git_bytes(repo, args)?;
    let listed = git_bytes(
        repo,
        ["ls-files", "--others", "--exclude-standard", "-z", "--"],
    )?;
    let untracked_paths = nul_separated(&listed)
        .into_iter()
        .map(utf8_path)
        .collect::<Result<Vec<_>, _>>()
        .map_err(other)?;
    let untracked = tempfile::Builder::new()
        .prefix("ftai-worktree-local-")
        .tempdir()
        .map_err(|error| other(error.to_string()))?;
    for path in &untracked_paths {
        // 未跟踪的嵌套仓库以 `dir/` 列出：去掉结尾的 `/` 后照常复制，由 copy_entry 按「不支持的类型」报出
        if !is_plain_relative(path.trim_end_matches('/')) {
            return Err(other(format!("path escapes the repository: {path}")).into());
        }
        copy_entry(&repo.join(path), &untracked.path().join(path)).map_err(|error| {
            LocalStateError::File {
                path: path.clone(),
                detail: file_error_text(&error),
            }
        })?;
    }
    Ok(LocalState {
        base_commit,
        tracked_patch,
        untracked_paths,
        untracked,
    })
}

/// 应用到刚建好的 worktree。普通的 `git apply` 不碰目标的 index，所以项目里暂存与未暂存的区分不会带过去，
/// 目标只得到相同的最终文件状态（同旧版）。
pub fn apply_local_state(worktree: &Path, state: &LocalState) -> Result<(), LocalStateError> {
    if !state.tracked_patch.is_empty() {
        let applied = git_with(
            worktree,
            ["apply", "--binary", "--whitespace=nowarn", "-"],
            &RunOptions {
                input: Some(state.tracked_patch.clone()),
                ..RunOptions::default()
            },
        );
        if !applied.succeeded() {
            return Err(command_failed(&applied).into());
        }
    }
    for path in &state.untracked_paths {
        let target = worktree.join(path);
        if lstat(&target).is_some() {
            return Err(other(format!(
                "snapshot target already exists: {}",
                target.display()
            ))
            .into());
        }
        copy_entry(&state.untracked.path().join(path), &target).map_err(|error| {
            LocalStateError::File {
                path: path.clone(),
                detail: file_error_text(&error),
            }
        })?;
    }
    Ok(())
}

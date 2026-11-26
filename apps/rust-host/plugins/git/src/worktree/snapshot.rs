//! worktree 的持久快照，照 0.12 的 `worktree/snapshot.ts`（移植自 0.11 的 `create_persistent_worktree_snapshot` 等）：
//! 自动清理删掉 worktree 之前，把它最终的文件状态写成一个 git 提交，挂在主仓库的私有引用 `refs/ftai/snapshots/<worktreeId>` 上；
//! 恢复时从原 HEAD 重建 worktree，再把快照里的改动作为未提交改动放回去。
//!
//! 快照含已跟踪文件的最终状态（含删除）与未被忽略的未跟踪文件；被忽略的文件（含 `.worktreeinclude` 复制进来的）不在快照里，
//! 恢复时重新复制。快照引用不回收（同旧版）。

use std::path::Path;

use ftai_remote::RemoteError;
use serde_json::json;

use crate::runner::{RunOptions, command_failed};
use crate::worktree::fs::other;
use crate::worktree::git::{git, git_bytes, git_text, git_text_with, git_with, head_commit};
use crate::worktree::local_state::patch_diff;

/// 快照提交的身份：不依赖用户是否配置了 git 身份；提交只由私有引用保活，不进任何业务分支。
const SNAPSHOT_IDENTITY: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "FtAi"),
    ("GIT_AUTHOR_EMAIL", "snapshot@ftai.local"),
    ("GIT_COMMITTER_NAME", "FtAi"),
    ("GIT_COMMITTER_EMAIL", "snapshot@ftai.local"),
];

/// 工作树身份对应的快照引用名。身份只能是一个引用段：即使持久数据被改过，也跳不出快照的命名空间、覆盖不了别的引用。
/// 不合规时为 None。
pub fn snapshot_reference(worktree_id: &str) -> Option<String> {
    let invalid = worktree_id.is_empty()
        || worktree_id == "@"
        || worktree_id.starts_with('.')
        || worktree_id.ends_with('.')
        || worktree_id.ends_with(".lock")
        || worktree_id.contains('/')
        || worktree_id.contains("..")
        || worktree_id.contains("@{")
        // 控制字符、空白与 git 引用名禁用的符号
        || worktree_id
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\".contains(c));
    (!invalid).then(|| format!("refs/ftai/snapshots/{worktree_id}"))
}

pub fn require_reference(worktree_id: &str) -> Result<String, RemoteError> {
    snapshot_reference(worktree_id).ok_or_else(|| {
        RemoteError::new(
            "ftai-worktree/snapshot-invalid",
            format!("invalid worktree snapshot id: {worktree_id}"),
        )
        .with_details(json!({}))
    })
}

#[derive(Debug, Clone)]
pub struct PersistentSnapshot {
    pub reference: String,
    pub commit: String,
    pub head_commit: String,
    pub has_changes: bool,
}

pub fn create_snapshot(
    worktree: &Path,
    worktree_id: &str,
    reason: &str,
) -> Result<PersistentSnapshot, RemoteError> {
    let reference = require_reference(worktree_id)?;
    let head = head_commit(worktree)?;
    // 用临时 index 建树，不碰真实的 index。index 文件不能预先建出来：空文件会被 git 当成损坏的 index
    let index_dir = tempfile::Builder::new()
        .prefix("ftai-worktree-snapshot-")
        .tempdir()
        .map_err(|error| other(error.to_string()))?;
    let index_env = RunOptions::env("GIT_INDEX_FILE", index_dir.path().join("index"));
    git_text_with(worktree, ["read-tree", head.as_str()], &index_env)?;
    git_text_with(worktree, ["add", "-A", "--", "."], &index_env)?;
    let tree = git_text_with(worktree, ["write-tree"], &index_env)?;
    let head_tree = git_text(worktree, ["rev-parse", &format!("{head}^{{tree}}")])?;
    let has_changes = tree != head_tree;
    // 有改动时是以原 HEAD 为唯一父提交的合成提交，恢复时据此核对；没有改动时快照就是 HEAD
    let commit = if has_changes {
        let identity = RunOptions {
            env: SNAPSHOT_IDENTITY
                .iter()
                .map(|(name, value)| ((*name).to_owned(), (*value).into()))
                .collect(),
            ..RunOptions::default()
        };
        git_text_with(
            worktree,
            [
                "commit-tree",
                tree.as_str(),
                "-p",
                head.as_str(),
                "-m",
                &format!("FtAi worktree snapshot: {reason}"),
            ],
            &identity,
        )?
    } else {
        head.clone()
    };
    // 最后一步才更新引用：前面任一步失败都不会覆盖上一个可恢复的快照
    git_text(
        worktree,
        ["update-ref", reference.as_str(), commit.as_str()],
    )?;
    Ok(PersistentSnapshot {
        reference,
        commit,
        head_commit: head,
        has_changes,
    })
}

/// 快照引用当前指向的提交；没有快照是正常状态，为 None。
pub fn resolve_snapshot(repo: &Path, worktree_id: &str) -> Result<Option<String>, RemoteError> {
    let reference = require_reference(worktree_id)?;
    let output = git(
        repo,
        ["rev-parse", "--verify", "--quiet", reference.as_str()],
    );
    if output.succeeded() {
        return Ok(Some(output.stdout_text().trim().to_owned()));
    }
    // `--quiet` 下引用不存在以 1 退出且没有输出
    if output.exit_code == 1 && output.stderr.is_empty() {
        return Ok(None);
    }
    Err(command_failed(&output))
}

fn base_mismatch(snapshot: &str, expected_head: &str) -> RemoteError {
    RemoteError::new(
        "ftai-worktree/snapshot-invalid",
        format!("worktree snapshot {snapshot} does not start from {expected_head}"),
    )
    .with_details(json!({}))
}

/// 把快照放回刚从 `expected_head` 建好的干净 worktree：结果全是未暂存的改动，index 保持干净（同旧版）。
/// 快照不是以 `expected_head` 为父提交时拒绝，损坏或被改过的私有引用不会把无关的历史带进来。
pub fn apply_snapshot(
    worktree: &Path,
    expected_head: &str,
    snapshot_commit: &str,
) -> Result<(), RemoteError> {
    let head = git_text(
        worktree,
        [
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{expected_head}^{{commit}}"),
        ],
    )?;
    let snapshot = git_text(
        worktree,
        [
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{snapshot_commit}^{{commit}}"),
        ],
    )?;
    if head_commit(worktree)? != head {
        return Err(base_mismatch(&snapshot, &head));
    }
    if snapshot == head {
        return Ok(());
    }
    let parent = git_text(
        worktree,
        [
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{snapshot}^"),
        ],
    )?;
    if parent != head {
        return Err(base_mismatch(&snapshot, &head));
    }
    let mut args = patch_diff();
    args.extend([head.as_str(), snapshot.as_str(), "--"]);
    let patch = git_bytes(worktree, args)?;
    if patch.is_empty() {
        return Ok(());
    }
    let applied = git_with(
        worktree,
        ["apply", "--binary", "--whitespace=nowarn", "-"],
        &RunOptions {
            input: Some(patch),
            ..RunOptions::default()
        },
    );
    if !applied.succeeded() {
        return Err(command_failed(&applied));
    }
    Ok(())
}

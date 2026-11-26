//! 应用托管的 worktree：创建、查询、快照与恢复、删除与列表，照 0.12 的 `worktree/manager.ts`（移植自 0.11 的 `worktree_manager.rs`）。
//!
//! 托管目录下的每个直接子目录是一个 worktree，目录名就是它稳定的工作树身份；磁盘上没有别的记录，
//! 会话与 worktree 的绑定、清理时留下的恢复锚点都在界面那边。判定一个目录是不是托管的、属于哪个仓库，只看
//! 「是托管目录的直接子目录」与 git 自身的状态。
//!
//! 仓库根按 `--show-toplevel` 解析并拒绝用户主目录，项目本身是 linked worktree 时按共用的 git 目录判定归属；
//! 结果里的路径一律是托管目录拼目录名的形式，界面记下的工作树路径前后一致。

use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde_json::json;

use crate::paths::{self, display, realpath};
use crate::repo::{repository_root, resolve_commit};
use crate::runner::{GitOutput, command_failed, error_detail};
use crate::types::{
    ManagedWorktree, WorktreeAvailability, WorktreeConversationCwdAvailability,
    WorktreeConversationCwdState, WorktreeConversationCwdStateParams, WorktreeCreateParams,
    WorktreeCreateResult, WorktreeCreateStage, WorktreeCreateStatus, WorktreeEligibility,
    WorktreeEnsureConversationCwdParams, WorktreeIssue, WorktreeIssueCode, WorktreeRef,
    WorktreeRemoveParams, WorktreeRestoreParams, WorktreeRestoreResult, WorktreeRetryCopyParams,
    WorktreeSnapshot, WorktreeSnapshotParams, WorktreeSnapshotState, WorktreeSnapshotStateParams,
    WorktreeState, WorktreeStateParams,
};
use crate::worktree::fs::{
    DirectoryChain, ensure_directory_chain, exists, io_failed, lstat, relative_inside, short_hash,
};
use crate::worktree::git::{
    add_worktree, add_worktree_for_branch, branch_exists, branch_head, branch_name_valid,
    checked_out_branches, common_git_dir, common_git_dir_with, current_branch, current_branch_with,
    delete_branch, git, has_uncommitted_changes, has_uncommitted_changes_with, head_commit, prune,
    remove_worktree, unmerged_commits, within_only,
};
use crate::worktree::include::copy_include_files;
use crate::worktree::local_state::{
    LocalState, LocalStateError, apply_local_state, capture_local_state,
};
use crate::worktree::snapshot::{
    apply_snapshot, create_snapshot, require_reference, resolve_snapshot, snapshot_reference,
};

/// 自动取名撞上已有目录或分支时最多换几次。
const NAME_ATTEMPTS: usize = 5;

/// 项目目录名转成引用名里安全的部分：只留 ASCII 字母数字、`-`、`_`，其余换成 `-`；中文名因此是 `project`（同旧版）。
pub fn sanitize_ref_name(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    match replaced.trim_matches('-') {
        "" => "project".to_owned(),
        trimmed => trimmed.to_owned(),
    }
}

/// 重试时沿用的目录名必须是本应用取的形状：`<项目名>-<8 位十六进制>`。
pub fn is_managed_worktree_name(project_name: &str, name: &str) -> bool {
    name.strip_prefix(project_name)
        .and_then(|rest| rest.strip_prefix('-'))
        .is_some_and(|hash| hash.len() == 8 && hash.chars().all(|c| c.is_ascii_hexdigit()))
}

fn create_failed(
    stage: WorktreeCreateStage,
    worktree_name: Option<&str>,
    detail: &str,
) -> RemoteError {
    let message = if detail.is_empty() {
        "worktree creation failed"
    } else {
        detail
    };
    RemoteError::new("ftai-worktree/create-failed", message)
        .with_details(json!({ "stage": stage, "worktreeName": worktree_name, "detail": detail }))
}

/// 带上本地改动的两个阶段里，单个文件的读写失败带上路径，其余按创建失败。
fn local_state_failed(
    error: LocalStateError,
    stage: WorktreeCreateStage,
    worktree_name: &str,
) -> RemoteError {
    match error {
        LocalStateError::File { path, detail } => RemoteError::new(
            "ftai-worktree/local-state-file-failed",
            format!("{path}: {detail}"),
        )
        .with_details(json!({
            "stage": stage,
            "worktreeName": worktree_name,
            "path": path,
            "detail": detail,
        })),
        LocalStateError::Other(error) => {
            create_failed(stage, Some(worktree_name), &error_detail(&error))
        }
    }
}

fn code_error(code: &str, message: String) -> RemoteError {
    RemoteError::new(code, message).with_details(json!({}))
}

fn named_error(code: &str, message: String, worktree_name: &str) -> RemoteError {
    RemoteError::new(code, message).with_details(json!({ "worktreeName": worktree_name }))
}

fn cwd_error(code: &str, message: String, path: &str) -> RemoteError {
    RemoteError::new(code, message).with_details(json!({ "path": path }))
}

fn git_detail(output: &GitOutput) -> String {
    let stderr = output.stderr_text();
    match stderr.trim() {
        "" => output.stdout_text().trim().to_owned(),
        stderr => stderr.to_owned(),
    }
}

fn issue(code: WorktreeIssueCode, detail: impl Into<String>, path: Option<&str>) -> WorktreeIssue {
    WorktreeIssue {
        code,
        detail: detail.into(),
        path: path.map(str::to_owned),
    }
}

/// 仓库根解析失败的错误码就是状态查询里的原因。
fn repository_issue(error: &RemoteError, path: &str) -> WorktreeIssue {
    let code = match error.code.as_str() {
        "ftai-git/cwd-missing" => WorktreeIssueCode::CwdMissing,
        "ftai-git/protected-cwd" => WorktreeIssueCode::ProtectedCwd,
        _ => WorktreeIssueCode::NotRepository,
    };
    issue(code, error.message.clone(), Some(path))
}

fn parent_of(path: &Path) -> Option<&Path> {
    path.parent()
}

#[derive(Debug, Clone)]
pub struct WorktreeManager {
    root: PathBuf,
    protected_root: Option<PathBuf>,
}

impl WorktreeManager {
    /// `root` 是托管目录（`FTAI_HOST_HOME/worktrees`），`protected_root` 是不允许当作项目仓库的目录（用户主目录）。
    pub fn new(root: PathBuf, protected_root: Option<PathBuf>) -> WorktreeManager {
        WorktreeManager {
            root,
            protected_root,
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn repository_root(&self, project_path: &str) -> Result<PathBuf, RemoteError> {
        repository_root(project_path, self.protected_root.as_deref()).map(PathBuf::from)
    }

    /// 确认 `worktree_path` 是托管目录下、属于这个仓库、检出着 `branch` 的 worktree，返回它的真实路径。
    /// 三者有一处对不上就不当作托管的：防止持久数据被改过后删到别的目录或分支。
    fn validate_managed(
        &self,
        repo: &Path,
        worktree_path: &str,
        branch: &str,
    ) -> Result<PathBuf, RemoteError> {
        let info = std::fs::symlink_metadata(worktree_path).map_err(|error| {
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) {
                code_error(
                    "ftai-worktree/missing",
                    format!("worktree not found: {worktree_path}"),
                )
            } else {
                io_failed(error)
            }
        })?;
        let not_managed = || {
            code_error(
                "ftai-worktree/not-managed",
                format!("not a managed worktree: {worktree_path}"),
            )
        };
        if info.file_type().is_symlink() || !info.is_dir() {
            return Err(not_managed());
        }
        let (Some(canonical), Some(managed_root)) =
            (realpath(Path::new(worktree_path)), realpath(&self.root))
        else {
            return Err(not_managed());
        };
        if parent_of(&canonical) != Some(managed_root.as_path()) {
            return Err(not_managed());
        }
        let own = common_git_dir_with(&canonical, &within_only(&canonical));
        if own.is_none() || own != common_git_dir(repo) {
            return Err(not_managed());
        }
        if current_branch(&canonical)?.as_deref() != Some(branch) {
            return Err(not_managed());
        }
        Ok(canonical)
    }

    pub fn create(
        &self,
        params: &WorktreeCreateParams,
    ) -> Result<WorktreeCreateResult, RemoteError> {
        let repo = self.repository_root(&params.project_path)?;
        let project_name = sanitize_ref_name(
            &repo
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
        );
        std::fs::create_dir_all(&self.root).map_err(|error| {
            create_failed(WorktreeCreateStage::Prepare, None, &error.to_string())
        })?;

        let named = params.worktree_name.as_deref();
        let requested_branch = params.branch_name.as_deref().map(str::trim);
        let mut chosen = None;
        let attempts = if named.is_none() { NAME_ATTEMPTS } else { 1 };
        for _ in 0..attempts {
            let id =
                named.map_or_else(|| format!("{project_name}-{}", short_hash()), str::to_owned);
            if named.is_some() && !is_managed_worktree_name(&project_name, &id) {
                return Err(named_error(
                    "ftai-worktree/name-invalid",
                    format!("invalid worktree name: {id}"),
                    &id,
                ));
            }
            let path = self.root.join(&id);
            let unavailable = || {
                named_error(
                    "ftai-worktree/name-unavailable",
                    format!("worktree name is taken: {id}"),
                    &id,
                )
            };
            if lstat(&path).is_some() {
                if named.is_some() {
                    return Err(unavailable());
                }
                continue;
            }
            let branch = requested_branch.unwrap_or(&id).to_owned();
            if !branch_name_valid(&repo, &branch) {
                return Err(named_error(
                    "ftai-worktree/branch-invalid",
                    format!("invalid branch name: {branch}"),
                    &id,
                ));
            }
            if branch_exists(&repo, &branch) {
                if requested_branch.is_some() {
                    return Err(named_error(
                        "ftai-worktree/branch-exists",
                        format!("branch already exists: {branch}"),
                        &id,
                    ));
                }
                if named.is_some() {
                    return Err(unavailable());
                }
                continue;
            }
            chosen = Some((id, path, branch));
            break;
        }
        let Some((id, path, branch)) = chosen else {
            return Err(create_failed(
                WorktreeCreateStage::Prepare,
                named,
                "no unused worktree name",
            ));
        };

        // 临时副本随 local 释放删除（同 0.12 的 finally dispose）
        let local: Option<LocalState> = if params.include_local_changes == Some(true) {
            let current = current_branch(&repo).map_err(|error| {
                create_failed(
                    WorktreeCreateStage::CaptureLocalState,
                    Some(&id),
                    &error_detail(&error),
                )
            })?;
            if current.as_deref().unwrap_or("HEAD") != params.base_branch {
                return Err(named_error(
                    "ftai-worktree/local-state-branch-changed",
                    format!("project is no longer on {}", params.base_branch),
                    &id,
                ));
            }
            Some(capture_local_state(&repo).map_err(|error| {
                local_state_failed(error, WorktreeCreateStage::CaptureLocalState, &id)
            })?)
        } else {
            None
        };

        // 带上本地改动时从捕获时的提交出发，分支名可能已经移动。
        // 其余情况先把起点解析成提交 SHA 再交给 worktree add：旧版 git 的 worktree add 把起点原样转给内部的
        // git branch 子进程，--end-of-options 管不到那里，以 - 开头的起点会被当成选项。解析不出来就不建目录与分支。
        let start_point = match &local {
            Some(local) => local.base_commit.clone(),
            None => resolve_commit(&repo, &params.base_branch).map_err(|_| {
                create_failed(
                    WorktreeCreateStage::CreateWorktree,
                    Some(&id),
                    &format!("invalid reference: {}", params.base_branch),
                )
            })?,
        };
        let added = add_worktree(&repo, &path, &branch, &start_point);
        if !added.succeeded() {
            let created = lstat(&path).is_some();
            if created {
                let _ = std::fs::remove_dir_all(&path);
            }
            prune(&repo);
            if created {
                delete_branch(&repo, &branch, true);
            }
            return Err(create_failed(
                WorktreeCreateStage::CreateWorktree,
                Some(&id),
                &git_detail(&added),
            ));
        }
        if let Some(local) = &local
            && let Err(error) = apply_local_state(&path, local)
        {
            remove_worktree(&repo, &path, true);
            delete_branch(&repo, &branch, true);
            return Err(local_state_failed(
                error,
                WorktreeCreateStage::ApplyLocalState,
                &id,
            ));
        }
        drop(local);

        let head = head_commit(&path).map_err(|error| {
            remove_worktree(&repo, &path, true);
            delete_branch(&repo, &branch, true);
            let _ = std::fs::remove_dir_all(&path);
            prune(&repo);
            create_failed(
                WorktreeCreateStage::CreateWorktree,
                Some(&id),
                &error_detail(&error),
            )
        })?;
        Ok(self.finish_creation(&repo, &path, &id, &branch, &params.base_branch, &head))
    }

    /// 复制本地配置并给出创建结果；复制有失败时状态为 `copyFailed`，worktree 保留。
    fn finish_creation(
        &self,
        repo: &Path,
        path: &Path,
        worktree_id: &str,
        branch: &str,
        base_branch: &str,
        head: &str,
    ) -> WorktreeCreateResult {
        let report = copy_include_files(repo, path);
        WorktreeCreateResult {
            status: if report.failures.is_empty() {
                WorktreeCreateStatus::Created
            } else {
                WorktreeCreateStatus::CopyFailed
            },
            worktree_id: worktree_id.to_owned(),
            worktree_path: display(path),
            branch: branch.to_owned(),
            base_branch: base_branch.to_owned(),
            project_path: display(repo),
            copied_files: report.copied_paths.len(),
            head_commit: head.to_owned(),
            copied_paths: report.copied_paths,
            copy_failures: report.failures,
        }
    }

    /// 本地配置复制失败后只重试复制：沿用已有目录与分支，已存在的文件跳过，只补上缺的。
    /// 结果里的路径沿用调用方给的（不换成真实路径），界面记下的工作树路径不变。
    pub fn retry_copy(
        &self,
        params: &WorktreeRetryCopyParams,
    ) -> Result<WorktreeCreateResult, RemoteError> {
        let worktree = &params.worktree;
        let repo = self.repository_root(&worktree.project_path)?;
        let canonical = self.validate_managed(&repo, &worktree.worktree_path, &worktree.branch)?;
        let head = head_commit(&canonical)?;
        let id = canonical
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        Ok(self.finish_creation(
            &repo,
            Path::new(&worktree.worktree_path),
            &id,
            &worktree.branch,
            &params.base_branch,
            &head,
        ))
    }

    /// 目录是否存在、有无未提交改动、分支上还没合入起点分支的提交数；不校验是否托管（同旧版）。
    pub fn state(&self, params: &WorktreeStateParams) -> Result<WorktreeState, RemoteError> {
        let worktree = &params.worktree;
        if !exists(Path::new(&worktree.worktree_path)) {
            return Ok(WorktreeState {
                exists: false,
                dirty: false,
                unmerged_commits: 0,
            });
        }
        let repo = self.repository_root(&worktree.project_path)?;
        // 删到一半的残留目录里没有 `.git`，不能问 git；里面还有东西算有改动，分支还在时照常数未合并的提交
        if let Some(residual) = self.residual_dir(&worktree.worktree_path) {
            let unmerged = if branch_exists(&repo, &worktree.branch) {
                unmerged_commits(&repo, &worktree.branch, &params.base_branch)?
            } else {
                0
            };
            return Ok(WorktreeState {
                exists: true,
                dirty: !dir_is_empty(&residual),
                unmerged_commits: unmerged,
            });
        }
        let dirty = has_uncommitted_changes(Path::new(&worktree.worktree_path))?;
        Ok(WorktreeState {
            exists: true,
            dirty,
            unmerged_commits: unmerged_commits(&repo, &worktree.branch, &params.base_branch)?,
        })
    }

    /// 项目能否建 worktree；判定与 `create` 的前置一致，界面据此提前标出不可选的项目。
    pub fn eligibility(&self, project_path: &str) -> Result<WorktreeEligibility, RemoteError> {
        let Ok(repo) = self.repository_root(project_path) else {
            return Ok(WorktreeEligibility {
                is_repository: false,
                has_commits: false,
                current_branch: None,
            });
        };
        let branch = current_branch(&repo)?;
        let head = git(&repo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
        Ok(WorktreeEligibility {
            is_repository: true,
            has_commits: head.succeeded(),
            current_branch: Some(branch.unwrap_or_else(|| "HEAD".to_owned())),
        })
    }

    pub fn snapshot(
        &self,
        params: &WorktreeSnapshotParams,
    ) -> Result<WorktreeSnapshot, RemoteError> {
        let worktree = &params.worktree;
        let repo = self.repository_root(&worktree.project_path)?;
        let canonical = self.validate_managed(&repo, &worktree.worktree_path, &worktree.branch)?;
        let snapshot = create_snapshot(&canonical, &params.worktree_id, params.reason.as_str())?;
        Ok(WorktreeSnapshot {
            worktree_id: params.worktree_id.clone(),
            snapshot_ref: snapshot.reference,
            snapshot_commit: snapshot.commit,
            head_commit: snapshot.head_commit,
            has_changes: snapshot.has_changes,
        })
    }

    /// 目录与快照共同决定的状态。目录在、且就是托管目录下这个身份的目录时为 `available`；
    /// 否则有快照就是 `restorable`，都没有是 `gone`。查询本身出错不报错，以 `unavailable` 加原因返回。
    pub fn snapshot_state(&self, params: &WorktreeSnapshotStateParams) -> WorktreeSnapshotState {
        let unavailable = |issue| WorktreeSnapshotState {
            status: WorktreeAvailability::Unavailable,
            snapshot_ref: None,
            snapshot_commit: None,
            issue: Some(issue),
        };
        let repo = match self.repository_root(&params.project_path) {
            Ok(repo) => repo,
            Err(error) => return unavailable(repository_issue(&error, &params.project_path)),
        };
        let commit = match resolve_snapshot(&repo, &params.worktree_id) {
            Ok(commit) => commit,
            Err(error) => {
                return unavailable(issue(
                    WorktreeIssueCode::SnapshotReadFailed,
                    error_detail(&error),
                    Some(&params.worktree_path),
                ));
            }
        };
        let reference = snapshot_reference(&params.worktree_id);
        // 托管目录整个不在时目标自然不存在，有快照仍可恢复
        if let (Some(managed_root), Some(canonical)) = (
            realpath(&self.root),
            realpath(Path::new(&params.worktree_path)),
        ) && canonical == managed_root.join(&params.worktree_id)
        {
            return WorktreeSnapshotState {
                status: WorktreeAvailability::Available,
                snapshot_ref: reference,
                snapshot_commit: commit,
                issue: None,
            };
        }
        match commit {
            Some(commit) => WorktreeSnapshotState {
                status: WorktreeAvailability::Restorable,
                snapshot_ref: reference,
                snapshot_commit: Some(commit),
                issue: None,
            },
            None => WorktreeSnapshotState {
                status: WorktreeAvailability::Gone,
                snapshot_ref: None,
                snapshot_commit: None,
                issue: None,
            },
        }
    }

    /// 会话工作目录现在能不能用：存在且是目录、不存在、或无法使用（不在 worktree 里、位置上是文件）。
    pub fn conversation_cwd_state(
        &self,
        params: &WorktreeConversationCwdStateParams,
    ) -> WorktreeConversationCwdState {
        let Some(inside) = relative_inside(&params.worktree_path, &params.conversation_cwd) else {
            return WorktreeConversationCwdState {
                status: WorktreeConversationCwdAvailability::Unavailable,
                issue: Some(issue(
                    WorktreeIssueCode::CwdInvalid,
                    "conversation cwd is outside the worktree",
                    Some(&params.conversation_cwd),
                )),
            };
        };
        match std::fs::metadata(Path::new(&params.worktree_path).join(inside)) {
            Err(_) => WorktreeConversationCwdState {
                status: WorktreeConversationCwdAvailability::Missing,
                issue: None,
            },
            Ok(info) if !info.is_dir() => WorktreeConversationCwdState {
                status: WorktreeConversationCwdAvailability::Unavailable,
                issue: Some(issue(
                    WorktreeIssueCode::CwdNotDirectory,
                    "conversation cwd is not a directory",
                    Some(&params.conversation_cwd),
                )),
            },
            Ok(_) => WorktreeConversationCwdState {
                status: WorktreeConversationCwdAvailability::Available,
                issue: None,
            },
        }
    }

    /// worktree 还在、只缺会话所在的子目录时补建它，返回会话工作目录。
    pub fn ensure_conversation_cwd(
        &self,
        params: &WorktreeEnsureConversationCwdParams,
    ) -> Result<String, RemoteError> {
        let worktree = &params.worktree;
        let repo = self.repository_root(&worktree.project_path)?;
        self.validate_managed(&repo, &worktree.worktree_path, &worktree.branch)?;
        create_conversation_cwd(&worktree.worktree_path, &params.conversation_cwd)
    }

    /// 从快照重建已被清理的 worktree：在原位置按快照时的 HEAD 建出来，放回快照里的改动，重新复制本地配置，补建会话工作目录。
    /// 原分支仍指向快照时的 HEAD 且没被占用时直接复用；否则另建 `<worktreeId>-restore-<hash>`，原分支不移动、不重置、不删除。
    /// 任何一步失败都撤掉这次建出的目录与分支，可以再次恢复。
    pub fn restore(
        &self,
        params: &WorktreeRestoreParams,
    ) -> Result<WorktreeRestoreResult, RemoteError> {
        let worktree = &params.worktree;
        if relative_inside(&worktree.worktree_path, &params.conversation_cwd).is_none() {
            return Err(cwd_error(
                "ftai-worktree/cwd-invalid",
                format!(
                    "conversation cwd is outside the worktree: {}",
                    params.conversation_cwd
                ),
                &params.conversation_cwd,
            ));
        }
        let repo = self.repository_root(&worktree.project_path)?;
        let target = Path::new(&worktree.worktree_path);
        if exists(target) {
            return Err(code_error(
                "ftai-worktree/restore-target-exists",
                format!("restore target already exists: {}", worktree.worktree_path),
            ));
        }
        if target != self.root.join(&params.worktree_id) {
            return Err(code_error(
                "ftai-worktree/restore-target-mismatch",
                format!(
                    "restore target is not the managed worktree: {}",
                    worktree.worktree_path
                ),
            ));
        }
        if !branch_name_valid(&repo, &worktree.branch) {
            return Err(code_error(
                "ftai-worktree/restore-branch-invalid",
                format!("invalid branch name: {}", worktree.branch),
            ));
        }
        let reference = require_reference(&params.worktree_id)?;
        let Some(commit) = resolve_snapshot(&repo, &params.worktree_id)? else {
            return Err(code_error(
                "ftai-worktree/snapshot-missing",
                format!("no snapshot for {}", params.worktree_id),
            ));
        };

        prune(&repo);
        let occupied = checked_out_branches(&repo)?;
        let original_head = branch_head(&repo, &worktree.branch)?;
        let mut branch = worktree.branch.clone();
        let mut creates_branch = true;
        if let Some(original_head) = original_head {
            if original_head == params.snapshot_head_commit && !occupied.contains(&worktree.branch)
            {
                creates_branch = false;
            } else {
                branch = unused_restore_branch(&repo, &params.worktree_id)?;
            }
        }

        let added = if creates_branch {
            add_worktree(&repo, target, &branch, &params.snapshot_head_commit)
        } else {
            add_worktree_for_branch(&repo, target, &branch)
        };
        let rollback = || {
            if lstat(target).is_some() {
                remove_worktree(&repo, target, true);
                let _ = std::fs::remove_dir_all(target);
            }
            prune(&repo);
            if creates_branch && branch_exists(&repo, &branch) {
                delete_branch(&repo, &branch, true);
            }
        };
        if !added.succeeded() {
            // 确认过目标原本不存在，这里建出来的都是这次的残留
            rollback();
            return Err(command_failed(&added));
        }

        let restored = (|| {
            apply_snapshot(target, &params.snapshot_head_commit, &commit)?;
            // 本地配置被忽略，不在快照里；与创建时一样尽力而为，失败不影响恢复
            let copied = copy_include_files(&repo, target).copied_paths.len();
            let conversation_cwd =
                create_conversation_cwd(&worktree.worktree_path, &params.conversation_cwd)?;
            Ok(WorktreeRestoreResult {
                worktree_id: params.worktree_id.clone(),
                worktree_path: worktree.worktree_path.clone(),
                branch: branch.clone(),
                snapshot_ref: reference,
                snapshot_commit: commit,
                head_commit: params.snapshot_head_commit.clone(),
                copied_files: copied,
                conversation_cwd,
            })
        })();
        if restored.is_err() {
            rollback();
        }
        restored
    }

    /// 删除 worktree 及其分支。不强制时有未提交改动就拒绝（`dirty`），由界面确认后强制重试；
    /// git 删除失败时如实报错，不退回直接删目录（失败可能来自占用或权限，直接删等于把非强制升级成强制）。
    ///
    /// 目录被占用时（Windows 上删不掉进程的当前目录，如开在里面的终端）git 删掉了内容与登记、目录本身留了下来
    /// （Windows 上 git 仍报成功，其他平台报删不掉）：照样清掉登记与分支，最后报 `remove-failed`，界面提示关掉占用的
    /// 程序后重试，同 0.12。不替用户结束终端：占用的可能是任何程序，终端里在跑的东西也不该被悄悄结束。重试时目录里
    /// 已没有 `.git`，按残留目录收尾（[`remove_residual`]）。
    pub fn remove(&self, params: &WorktreeRemoveParams) -> Result<(), RemoteError> {
        let WorktreeRef {
            project_path,
            worktree_path,
            branch,
        } = &params.worktree;
        let repo = self.repository_root(project_path)?;
        let force = params.force == Some(true);
        if let Some(residual) = self.residual_dir(worktree_path) {
            return remove_residual(&repo, &residual, branch, force);
        }
        let canonical = self.validate_managed(&repo, worktree_path, branch)?;
        if !force && has_uncommitted_changes(&canonical)? {
            return Err(dirty_error(&canonical));
        }
        let removed = remove_worktree(&repo, &canonical, force);
        // git 已删掉 `.git` 与内容、只剩目录时（不论它报成功与否），git 这一步算完成，接着按残留收尾
        if let Some(residual) = self.residual_dir(worktree_path) {
            return remove_residual(&repo, &residual, branch, force);
        }
        if !removed.succeeded() {
            return Err(command_failed(&removed));
        }
        if lstat(&canonical).is_some() {
            return Err(remove_failed(&canonical));
        }
        delete_branch_checked(&repo, branch, force)?;
        prune(&repo);
        Ok(())
    }

    /// 删到一半留下的目录：托管目录的直接子目录（不跟随符号链接），里面已经没有 `.git`。git 认不出它，
    /// 只能按目录收尾；带 `.git` 的照常经 git 校验与删除。
    fn residual_dir(&self, worktree_path: &str) -> Option<PathBuf> {
        let info = lstat(Path::new(worktree_path))?;
        if info.file_type().is_symlink() || !info.is_dir() {
            return None;
        }
        let canonical = realpath(Path::new(worktree_path))?;
        let managed_root = realpath(&self.root)?;
        (parent_of(&canonical) == Some(managed_root.as_path())
            && lstat(&canonical.join(".git")).is_none())
        .then_some(canonical)
    }

    /// 主仓库已不可访问时直接删掉托管目录下的 worktree 目录（不经 git，未提交的改动无法保留）。
    /// 主仓库还能访问时拒绝，应当经 `remove`；符号链接拒绝，不跟随删到托管目录之外。
    pub fn force_remove_dir(&self, worktree_path: &str) -> Result<(), RemoteError> {
        let Some(info) = lstat(Path::new(worktree_path)) else {
            return Ok(());
        };
        let not_managed = || {
            code_error(
                "ftai-worktree/not-managed",
                format!("not a managed worktree: {worktree_path}"),
            )
        };
        if info.file_type().is_symlink() || !info.is_dir() {
            return Err(not_managed());
        }
        let (Some(canonical), Some(managed_root)) =
            (realpath(Path::new(worktree_path)), realpath(&self.root))
        else {
            return Err(not_managed());
        };
        if parent_of(&canonical) != Some(managed_root.as_path()) {
            return Err(not_managed());
        }
        if repository_reachable(&canonical) {
            return Err(code_error(
                "ftai-worktree/repository-reachable",
                format!(
                    "main repository is still reachable: {}",
                    canonical.display()
                ),
            ));
        }
        remove_dir_with_retries(&canonical).map_err(io_failed)
    }

    /// 托管目录下的全部 worktree（设置页与配额清理用）。只认带 `.git` 的直接子目录，不跟随符号链接，
    /// git 只在目录自身找仓库：被 dotfiles 仓库管着的主目录不会让残留目录被认成那个仓库的 worktree。
    /// 路径与 `create` 给出的同一形式（托管目录拼目录名），界面按它找绑定的会话。
    pub fn list_managed(&self) -> Result<Vec<ManagedWorktree>, RemoteError> {
        let entries = match std::fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(io_failed(error)),
        };
        let managed_root = realpath(&self.root);
        let mut names: Vec<_> = entries
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| entry.file_name())
            .collect();
        // 同 Node 的 readdir：按名字排序
        names.sort();
        let mut worktrees = Vec::new();
        for name in names {
            let path = self.root.join(&name);
            if lstat(&path.join(".git")).is_none() {
                continue;
            }
            let Some(canonical) = realpath(&path) else {
                continue;
            };
            if parent_of(&canonical) != managed_root.as_deref() {
                continue;
            }
            let scoped = within_only(&canonical);
            let common = common_git_dir_with(&canonical, &scoped);
            let branch = current_branch_with(&canonical, &scoped).ok().flatten();
            let dirty = has_uncommitted_changes_with(&canonical, &scoped).unwrap_or(true);
            let modified = std::fs::metadata(&canonical)
                .and_then(|info| info.modified())
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |since| since.as_millis() as i64);
            worktrees.push(ManagedWorktree {
                path: display(&path),
                branch: branch.unwrap_or_else(|| "HEAD".to_owned()),
                project_path: common.as_deref().and_then(Path::parent).map(display),
                is_dirty: dirty,
                modified_ms: modified,
            });
        }
        Ok(worktrees)
    }
}

/// 在 worktree 里逐级建出会话工作目录；路径不在 worktree 里、某一级是符号链接或文件时拒绝。
fn create_conversation_cwd(
    worktree_path: &str,
    conversation_cwd: &str,
) -> Result<String, RemoteError> {
    let Some(inside) = relative_inside(worktree_path, conversation_cwd) else {
        return Err(cwd_error(
            "ftai-worktree/cwd-invalid",
            format!("conversation cwd is outside the worktree: {conversation_cwd}"),
            conversation_cwd,
        ));
    };
    match ensure_directory_chain(Path::new(worktree_path), &inside).map_err(io_failed)? {
        DirectoryChain::Symlink => Err(cwd_error(
            "ftai-worktree/cwd-invalid",
            format!("conversation cwd passes through a symlink: {conversation_cwd}"),
            conversation_cwd,
        )),
        DirectoryChain::NotDirectory => Err(cwd_error(
            "ftai-worktree/cwd-not-directory",
            format!("conversation cwd is not a directory: {conversation_cwd}"),
            conversation_cwd,
        )),
        // 就是 worktree 根时原样给出（`join` 一个空路径会多出结尾的分隔符）
        DirectoryChain::Ready if inside.as_os_str().is_empty() => Ok(worktree_path.to_owned()),
        DirectoryChain::Ready => Ok(display(&Path::new(worktree_path).join(inside))),
    }
}

fn unused_restore_branch(repo: &Path, worktree_id: &str) -> Result<String, RemoteError> {
    for _ in 0..NAME_ATTEMPTS {
        let candidate = format!("{worktree_id}-restore-{}", short_hash());
        if !branch_exists(repo, &candidate) {
            return Ok(candidate);
        }
    }
    Err(code_error(
        "ftai-worktree/restore-branch-unavailable",
        format!("no unused restore branch for {worktree_id}"),
    ))
}

/// worktree 的主仓库还能不能访问：共用的 git 目录能解析出来且是目录。只看它自己，不向上找到别的仓库。
fn repository_reachable(canonical: &Path) -> bool {
    if lstat(&canonical.join(".git")).is_none() {
        return false;
    }
    common_git_dir_with(canonical, &within_only(canonical))
        .is_some_and(|common| paths::realpath(&common).is_some_and(|common| common.is_dir()))
}

fn dirty_error(path: &Path) -> RemoteError {
    code_error(
        "ftai-worktree/dirty",
        format!("worktree has uncommitted changes: {}", path.display()),
    )
}

fn remove_failed(path: &Path) -> RemoteError {
    code_error(
        "ftai-worktree/remove-failed",
        format!("worktree directory still exists: {}", path.display()),
    )
}

fn delete_branch_checked(repo: &Path, branch: &str, force: bool) -> Result<(), RemoteError> {
    let deleted = delete_branch(repo, branch, force);
    if deleted.succeeded() {
        return Ok(());
    }
    let detail = git_detail(&deleted);
    let message = if detail.is_empty() {
        "branch delete failed".to_owned()
    } else {
        detail.clone()
    };
    Err(
        RemoteError::new("ftai-worktree/branch-delete-failed", message)
            .with_details(json!({ "detail": detail })),
    )
}

fn dir_is_empty(path: &Path) -> bool {
    std::fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_none())
}

/// 收尾删到一半的 worktree：清掉指向它的登记，分支还在时删分支，最后删残留目录。git 删不掉的通常只剩空目录；
/// 里面还有东西时同未提交改动，不强制就拒绝。先清登记与分支：目录仍被占用、报 `remove-failed` 时只剩一个空目录，
/// 设置页刷新后不再列出它（列表只认带 `.git` 的目录）也不留下分支。
/// 分支名来自会话或设置页的记录，残留目录已说不出它原来的分支；别的 worktree 检出着的分支 git 会拒绝删除。
fn remove_residual(
    repo: &Path,
    residual: &Path,
    branch: &str,
    force: bool,
) -> Result<(), RemoteError> {
    if !force && !dir_is_empty(residual) {
        return Err(dirty_error(residual));
    }
    prune(repo);
    if branch_exists(repo, branch) {
        delete_branch_checked(repo, branch, force)?;
    }
    if remove_dir_with_retries(residual).is_err() || lstat(residual).is_some() {
        return Err(remove_failed(residual));
    }
    Ok(())
}

/// 删目录，偶发的占用（Windows 上杀毒或索引正读着文件）重试几次（同 Node 的 `rm` 的 `maxRetries: 3`）。
fn remove_dir_with_retries(path: &Path) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match std::fs::remove_dir_all(path) {
            Ok(()) => return Ok(()),
            Err(error) if attempt < 3 && error.kind() != std::io::ErrorKind::NotFound => {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(100 * attempt));
            }
            Err(error) => return Err(error),
        }
    }
}

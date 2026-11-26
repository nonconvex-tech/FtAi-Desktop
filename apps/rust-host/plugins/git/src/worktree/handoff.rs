//! 工作区交接：把任务分支连同未提交的改动在会话绑定的托管工作树与一个本地工作区之间搬移，
//! 照 0.12 的 `worktree/handoff.ts`（移植自 Tauri 版 `git_worktree.rs`）。
//!
//! 一次交接：只读预检 → 捕获源的精确状态并写进事务记录 → 目标检出任务分支 → 在目标上复原状态并逐字节核对 →
//! 清空源（清空前再核对源自捕获后没变）→ 源切到释放位置 → 校验后置条件。任何一步失败都回滚：先把源复原成完整副本，
//! 确认之后才动目标；源没能确认完整时不碰目标，目标此刻可能是唯一完整的副本。
//!
//! 托管中枢由调用方给出并核对拓扑；成功与恢复为「已完成」时事务记录保留到界面确认；恢复时核对记录的版本与 ID、
//! 快照没写完的事务按已回滚处理、回滚失败单独报出。仓库归属按共用的 git 目录判断（项目本身是 linked worktree
//! 时也成立），git 列出的路径换成本机格式，结果里的源与目标路径沿用调用方的写法。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ftai_remote::RemoteError;

use crate::parse::nul_separated;
use crate::paths::{display, same_path};
use crate::repo::repository_root;
use crate::runner::error_detail;
use crate::types::{
    WorktreeHandoffCheckout, WorktreeHandoffContext, WorktreeHandoffDirection,
    WorktreeHandoffExecuteParams, WorktreeHandoffFailure, WorktreeHandoffFailureReason,
    WorktreeHandoffIssue, WorktreeHandoffIssueCode, WorktreeHandoffPreflight,
    WorktreeHandoffPreflightParams, WorktreeHandoffRecovery, WorktreeHandoffRecoveryStatus,
    WorktreeHandoffResult, WorktreeHandoffRollback, WorktreeHandoffStage, WorktreeHandoffTarget,
    WorktreeHandoffTargets, WorktreeHandoffWorkspace, WorktreeOperation,
};
use crate::worktree::fs::lstat;
use crate::worktree::git::{
    RegisteredWorktree, branch_exists, branch_head, commit_exists, common_git_dir,
    common_git_dir_with, current_branch, git_bytes, git_text, has_uncommitted_changes, head_commit,
    list_worktrees, switch_to, within_only,
};
use crate::worktree::handoff_journal::{
    HandoffJournal, HandoffTransactions, JOURNAL_VERSION, JournalStage, snapshot_dir,
    valid_transaction_id,
};
use crate::worktree::handoff_state::{
    HandoffState, LoadError, apply_handoff_state, capture_handoff_state, clear_handoff_state,
    load_handoff_state, verify_handoff_state,
};
use crate::worktree::local_state::utf8_path;

/// 交接或恢复失败；`0` 原样交给界面。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffFailed(pub WorktreeHandoffFailure);

/// 某一步失败（尚未回滚）。
struct StepFailed {
    stage: WorktreeHandoffStage,
    detail: String,
    issue: Option<WorktreeHandoffIssue>,
}

impl StepFailed {
    fn new(stage: WorktreeHandoffStage, detail: impl Into<String>) -> StepFailed {
        StepFailed {
            stage,
            detail: detail.into(),
            issue: None,
        }
    }
}

fn no_rollback() -> WorktreeHandoffRollback {
    WorktreeHandoffRollback {
        attempted: false,
        succeeded: true,
        errors: Vec::new(),
    }
}

fn not_rolled_back() -> WorktreeHandoffRollback {
    WorktreeHandoffRollback {
        attempted: false,
        succeeded: false,
        errors: Vec::new(),
    }
}

fn failed(
    reason: WorktreeHandoffFailureReason,
    stage: WorktreeHandoffStage,
    detail: impl Into<String>,
    rollback: WorktreeHandoffRollback,
    issue: Option<WorktreeHandoffIssue>,
) -> HandoffFailed {
    HandoffFailed(WorktreeHandoffFailure {
        reason,
        stage,
        detail: detail.into(),
        issue,
        rollback,
    })
}

fn rejected(issue: WorktreeHandoffIssue) -> HandoffFailed {
    let detail = issue
        .detail
        .clone()
        .unwrap_or_else(|| code_name(issue.code));
    failed(
        WorktreeHandoffFailureReason::Rejected,
        WorktreeHandoffStage::Preflight,
        detail,
        no_rollback(),
        Some(issue),
    )
}

fn issue_of(code: WorktreeHandoffIssueCode) -> WorktreeHandoffIssue {
    WorktreeHandoffIssue {
        code,
        path: None,
        paths: None,
        branch: None,
        operation: None,
        detail: None,
    }
}

/// 原因码的线上写法（kebab-case），没有 `detail` 时当作说明。
fn code_name(code: WorktreeHandoffIssueCode) -> String {
    serde_json::to_value(code)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

fn at_path(code: WorktreeHandoffIssueCode, path: &str) -> WorktreeHandoffIssue {
    WorktreeHandoffIssue {
        path: Some(path.to_owned()),
        ..issue_of(code)
    }
}

fn on_branch(code: WorktreeHandoffIssueCode, branch: &str) -> WorktreeHandoffIssue {
    WorktreeHandoffIssue {
        branch: Some(branch.to_owned()),
        ..issue_of(code)
    }
}

fn inspection_failed(path: &str, detail: impl Into<String>) -> WorktreeHandoffIssue {
    WorktreeHandoffIssue {
        detail: Some(detail.into()),
        ..at_path(WorktreeHandoffIssueCode::InspectionFailed, path)
    }
}

fn stage_name(stage: WorktreeHandoffStage) -> String {
    serde_json::to_value(stage)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// 交接执行中各步骤开始与完成的通知。
pub type Progress<'a> = &'a mut (dyn FnMut(WorktreeHandoffStage, bool, Option<bool>) + Send);

#[derive(Default)]
pub struct HandoffRunOptions<'a> {
    pub on_progress: Option<Progress<'a>>,
    /// 只供测试：这一步完成后模拟失败，验证回滚。
    pub fail_after: Option<WorktreeHandoffStage>,
}

// ── 路径 ────────────────────────────────────────────────────────────────────

fn find_registered<'a>(
    worktrees: &'a [RegisteredWorktree],
    path: &Path,
) -> Option<&'a RegisteredWorktree> {
    worktrees
        .iter()
        .find(|worktree| same_path(&worktree.path, path))
}

fn unregistered(path: &str) -> RegisteredWorktree {
    RegisteredWorktree {
        path: PathBuf::from(path),
        branch: None,
        head: None,
    }
}

fn is_directory(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|info| info.is_dir())
}

// ── 只读探测 ─────────────────────────────────────────────────────────────────

const OPERATION_MARKERS: [(&str, WorktreeOperation); 7] = [
    ("MERGE_HEAD", WorktreeOperation::Merge),
    ("rebase-merge", WorktreeOperation::Rebase),
    ("rebase-apply", WorktreeOperation::Rebase),
    ("CHERRY_PICK_HEAD", WorktreeOperation::CherryPick),
    ("REVERT_HEAD", WorktreeOperation::Revert),
    ("BISECT_START", WorktreeOperation::Bisect),
    // 兜底多提交 cherry-pick / revert 两步之间的状态
    ("sequencer", WorktreeOperation::Sequencer),
];

/// 只属于这个检出的 git 进行中操作（标记在它自己的 git 目录里，搬文件或分支都没法让它在别处继续）。
pub fn operation_in_progress(dir: &Path) -> Result<Option<WorktreeOperation>, RemoteError> {
    let mut args = vec!["rev-parse"];
    for (marker, _) in OPERATION_MARKERS {
        args.extend(["--git-path", marker]);
    }
    let output = git_text(dir, args)?;
    let paths: Vec<&str> = output.split('\n').collect();
    for (index, (_, operation)) in OPERATION_MARKERS.iter().enumerate() {
        let Some(path) = paths
            .get(index)
            .map(|path| path.trim())
            .filter(|path| !path.is_empty())
        else {
            continue;
        };
        let path = Path::new(path);
        let absolute = if path.is_absolute() {
            path.to_path_buf()
        } else {
            dir.join(path)
        };
        if lstat(&absolute).is_some() {
            return Ok(Some(*operation));
        }
    }
    Ok(None)
}

/// index 里有没有未解决的冲突条目：快照与回滚都要求普通的 stage 0 index。
fn has_unmerged_entries(dir: &Path) -> Result<bool, RemoteError> {
    Ok(!git_bytes(dir, ["ls-files", "--unmerged", "-z", "--"])?.is_empty())
}

/// 有没有留在子模块里、没法随超级项目搬走的改动或未跟踪文件。porcelain v2 的 `<sub>` 为 `N...` 或 `S<c><m><u>`：
/// 提交指针的变化（c）能随超级项目的 index 搬，m、u 才是留在嵌套仓库里的。
pub fn porcelain_has_dirty_submodule(output: &[u8]) -> bool {
    nul_separated(output).into_iter().any(|record| {
        let text = String::from_utf8_lossy(record);
        if !text.starts_with("1 ") && !text.starts_with("2 ") {
            return false;
        }
        let Some(submodule) = text.split(' ').nth(2) else {
            return false;
        };
        let bytes = submodule.as_bytes();
        bytes.len() == 4 && bytes[0] == b'S' && (bytes[2] != b'.' || bytes[3] != b'.')
    })
}

fn has_dirty_submodules(dir: &Path) -> Result<bool, RemoteError> {
    Ok(porcelain_has_dirty_submodule(&git_bytes(
        dir,
        [
            "status",
            "--porcelain=v2",
            "-z",
            "--ignore-submodules=none",
            "--",
        ],
    )?))
}

/// 检出 `revision` 时会被覆盖、或文件与目录层级冲突的现存被忽略文件。git 默认让已跟踪文件静默覆盖被忽略文件，
/// 普通的改动检查拦不住。一方是另一方的祖先也算冲突；macOS 与 Windows 按不区分大小写比较，贴合常见的文件系统。
pub fn ignored_checkout_conflicts(dir: &Path, revision: &str) -> Result<Vec<String>, RemoteError> {
    let decode = |raw: &[u8]| utf8_path(raw).map_err(crate::worktree::fs::other);
    let ignored = nul_separated(&git_bytes(
        dir,
        [
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
            "--",
        ],
    )?)
    .into_iter()
    .map(|raw| decode(raw).map(|path| path.trim_end_matches('/').to_owned()))
    .collect::<Result<Vec<_>, _>>()?;
    if ignored.is_empty() {
        return Ok(Vec::new());
    }
    // `--end-of-options` 之后不能再跟 `--`：ls-tree 会把它当成路径，结果为空
    let tracked = nul_separated(&git_bytes(
        dir,
        [
            "ls-tree",
            "-r",
            "-z",
            "--name-only",
            "--end-of-options",
            revision,
        ],
    )?)
    .into_iter()
    .map(decode)
    .collect::<Result<Vec<_>, _>>()?;
    let fold = |path: &str| {
        if cfg!(any(target_os = "macos", windows)) {
            path.to_lowercase()
        } else {
            path.to_owned()
        }
    };
    // 按集合比对：被忽略的目录（如 node_modules）可能有几十万个文件，不能逐对比较
    let tracked_files: std::collections::HashSet<String> =
        tracked.iter().map(|path| fold(path)).collect();
    let mut tracked_dirs = std::collections::HashSet::new();
    for path in &tracked {
        for (index, _) in path.match_indices('/') {
            tracked_dirs.insert(fold(&path[..index]));
        }
    }
    let mut conflicts: Vec<String> = ignored
        .into_iter()
        .filter(|path| {
            let folded = fold(path);
            if tracked_files.contains(&folded) || tracked_dirs.contains(&folded) {
                return true;
            }
            folded
                .match_indices('/')
                .any(|(index, _)| tracked_files.contains(&folded[..index]))
        })
        .collect();
    conflicts.sort();
    Ok(conflicts)
}

fn ignored_conflict_issue(
    dir: &str,
    revision: &str,
    code: WorktreeHandoffIssueCode,
) -> Option<WorktreeHandoffIssue> {
    match ignored_checkout_conflicts(Path::new(dir), revision) {
        Ok(paths) if paths.is_empty() => None,
        Ok(paths) => Some(WorktreeHandoffIssue {
            path: paths.first().cloned(),
            paths: Some(paths),
            ..issue_of(code)
        }),
        Err(error) => Some(inspection_failed(dir, error_detail(&error))),
    }
}

fn checkout_of(workspace: &WorktreeHandoffWorkspace) -> Option<WorktreeHandoffCheckout> {
    if let Some(branch) = &workspace.branch {
        return Some(WorktreeHandoffCheckout::Branch {
            branch: branch.clone(),
        });
    }
    workspace
        .head
        .clone()
        .map(|head| WorktreeHandoffCheckout::Detached { head })
}

fn checkout_revision(checkout: &WorktreeHandoffCheckout) -> String {
    match checkout {
        WorktreeHandoffCheckout::Branch { branch } => format!("refs/heads/{branch}"),
        WorktreeHandoffCheckout::Detached { head } => head.clone(),
    }
}

fn checkout_matches(dir: &Path, checkout: &WorktreeHandoffCheckout) -> Result<bool, RemoteError> {
    let branch = current_branch(dir)?;
    Ok(match checkout {
        WorktreeHandoffCheckout::Branch { branch: expected } => {
            branch.as_deref() == Some(expected.as_str())
        }
        WorktreeHandoffCheckout::Detached { head } => {
            branch.is_none() && head_commit(dir)? == *head
        }
    })
}

/// 交接的拓扑：会话绑定的托管工作树是中枢，源与目标恰好有一个是它。
fn topology_valid(params: &WorktreeHandoffPreflightParams) -> bool {
    let hub = Path::new(&params.context.managed_worktree_path);
    let source_is_hub = same_path(Path::new(&params.context.source_path), hub);
    let target_is_hub = same_path(Path::new(&params.target_path), hub);
    match params.direction {
        WorktreeHandoffDirection::ManagedToLocal => source_is_hub && !target_is_hub,
        WorktreeHandoffDirection::LocalToManaged => !source_is_hub && target_is_hub,
    }
}

/// 目录是不是只读的（写位全无）：只读的工作区既清不掉也写不进。
fn read_only(info: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        info.permissions().mode() & 0o222 == 0
    }
    #[cfg(not(unix))]
    {
        info.permissions().readonly()
    }
}

fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|value| !value.is_empty())
}

fn is_full_sha(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.chars().all(|c| c.is_ascii_hexdigit())
}

// ── 交接 ────────────────────────────────────────────────────────────────────

pub struct WorktreeHandoff {
    managed_root: PathBuf,
    pub transactions: HandoffTransactions,
    protected_root: Option<PathBuf>,
    /// 交接、恢复、确认与清理串行执行，同一进程里两个会话不会同时释放或接管分支；外部的 git 操作由每步前后的核对拦下。
    queue: Mutex<()>,
}

/// 推进一笔交接的各步：记下阶段、报进度、按测试要求注入失败。
struct Steps<'a, 'b> {
    transactions: &'a HandoffTransactions,
    dir: &'a Path,
    journal: HandoffJournal,
    report: &'a mut Progress<'b>,
    fail_after: Option<WorktreeHandoffStage>,
}

impl Steps<'_, '_> {
    fn reached(
        &mut self,
        stage: WorktreeHandoffStage,
        journal_stage: JournalStage,
    ) -> Result<(), StepFailed> {
        self.journal = self
            .transactions
            .advance(self.dir, &self.journal, journal_stage)
            .map_err(|error| StepFailed::new(stage, error_detail(&error)))?;
        (self.report)(stage, true, None);
        if self.fail_after == Some(stage) {
            return Err(StepFailed::new(
                stage,
                format!("injected handoff failure after {}", stage_name(stage)),
            ));
        }
        Ok(())
    }

    fn start(&mut self, stage: WorktreeHandoffStage) {
        (self.report)(stage, false, None);
    }
}

fn step<T>(stage: WorktreeHandoffStage, result: Result<T, RemoteError>) -> Result<T, StepFailed> {
    result.map_err(|error| StepFailed::new(stage, error_detail(&error)))
}

fn ensure_no_ignored_conflict(
    dir: &str,
    revision: &str,
    code: WorktreeHandoffIssueCode,
    stage: WorktreeHandoffStage,
) -> Result<(), StepFailed> {
    match ignored_conflict_issue(dir, revision, code) {
        None => Ok(()),
        Some(issue) => Err(StepFailed {
            stage,
            detail: issue
                .detail
                .clone()
                .unwrap_or_else(|| code_name(issue.code)),
            issue: Some(issue),
        }),
    }
}

impl WorktreeHandoff {
    /// `managed_root` 是托管目录（`FTAI_HOST_HOME/worktrees`），`transactions_root` 是事务记录的根目录
    /// （`FTAI_HOST_HOME/worktree-handoffs`），`protected_root` 是不允许当作项目仓库的目录（用户主目录）。
    pub fn new(
        managed_root: PathBuf,
        transactions_root: PathBuf,
        protected_root: Option<PathBuf>,
    ) -> WorktreeHandoff {
        WorktreeHandoff {
            managed_root,
            transactions: HandoffTransactions::new(transactions_root),
            protected_root,
            queue: Mutex::new(()),
        }
    }

    fn serial(&self) -> std::sync::MutexGuard<'_, ()> {
        // 前一笔在持锁时 panic 不影响后面的：锁只用来排队，不保护数据
        self.queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn repository_root(&self, project_path: &str) -> Result<PathBuf, RemoteError> {
        repository_root(project_path, self.protected_root.as_deref()).map(PathBuf::from)
    }

    fn workspace_of(
        &self,
        repo: &Path,
        worktree: &RegisteredWorktree,
        path: &str,
    ) -> WorktreeHandoffWorkspace {
        let exists = is_directory(&worktree.path);
        let name = Path::new(path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| path.to_owned());
        WorktreeHandoffWorkspace {
            path: path.to_owned(),
            name,
            branch: worktree.branch.clone(),
            head: worktree.head.clone(),
            is_main: same_path(repo, &worktree.path),
            is_managed: worktree
                .path
                .parent()
                .is_some_and(|parent| same_path(parent, &self.managed_root)),
            exists,
            dirty: if exists {
                has_uncommitted_changes(&worktree.path).ok()
            } else {
                None
            },
        }
    }

    /// 源或目标工作区本身能否参与交接；目标还要求没有未提交的改动。
    fn inspect(
        &self,
        repo: &Path,
        worktrees: &[RegisteredWorktree],
        workspace: &WorktreeHandoffWorkspace,
        side: &str,
    ) -> Option<WorktreeHandoffIssue> {
        let path = workspace.path.as_str();
        // 同一项检查在源与目标两侧各有一个码
        let code = |source: WorktreeHandoffIssueCode, target: WorktreeHandoffIssueCode| {
            if side == "target" { target } else { source }
        };
        if find_registered(worktrees, Path::new(path)).is_none() {
            return Some(at_path(
                code(
                    WorktreeHandoffIssueCode::SourceNotRegistered,
                    WorktreeHandoffIssueCode::TargetNotRegistered,
                ),
                path,
            ));
        }
        let info = match std::fs::metadata(path) {
            Ok(info) => info,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Some(at_path(
                    code(
                        WorktreeHandoffIssueCode::SourceMissing,
                        WorktreeHandoffIssueCode::TargetMissing,
                    ),
                    path,
                ));
            }
            Err(error) => return Some(inspection_failed(path, error.to_string())),
        };
        if !info.is_dir() {
            return Some(at_path(
                code(
                    WorktreeHandoffIssueCode::SourceNotDirectory,
                    WorktreeHandoffIssueCode::TargetNotDirectory,
                ),
                path,
            ));
        }
        let checked = (|| -> Result<Option<WorktreeHandoffIssue>, RemoteError> {
            let own = common_git_dir_with(Path::new(path), &within_only(Path::new(path)));
            let Some(own) = own else {
                return Ok(Some(inspection_failed(path, "not a git working tree")));
            };
            if Some(own) != common_git_dir(repo) {
                return Ok(Some(at_path(
                    code(
                        WorktreeHandoffIssueCode::SourceRepositoryMismatch,
                        WorktreeHandoffIssueCode::TargetRepositoryMismatch,
                    ),
                    path,
                )));
            }
            if read_only(&info) {
                return Ok(Some(at_path(
                    code(
                        WorktreeHandoffIssueCode::SourceReadOnly,
                        WorktreeHandoffIssueCode::TargetReadOnly,
                    ),
                    path,
                )));
            }
            if let Some(operation) = operation_in_progress(Path::new(path))? {
                return Ok(Some(WorktreeHandoffIssue {
                    operation: Some(operation),
                    ..at_path(
                        code(
                            WorktreeHandoffIssueCode::SourceOperationInProgress,
                            WorktreeHandoffIssueCode::TargetOperationInProgress,
                        ),
                        path,
                    )
                }));
            }
            if has_unmerged_entries(Path::new(path))? {
                return Ok(Some(at_path(
                    code(
                        WorktreeHandoffIssueCode::SourceUnmerged,
                        WorktreeHandoffIssueCode::TargetUnmerged,
                    ),
                    path,
                )));
            }
            if has_dirty_submodules(Path::new(path))? {
                return Ok(Some(at_path(
                    code(
                        WorktreeHandoffIssueCode::SourceDirtySubmodule,
                        WorktreeHandoffIssueCode::TargetDirtySubmodule,
                    ),
                    path,
                )));
            }
            if side == "target" && has_uncommitted_changes(Path::new(path))? {
                return Ok(Some(at_path(WorktreeHandoffIssueCode::TargetDirty, path)));
            }
            Ok(None)
        })();
        checked.unwrap_or_else(|error| Some(inspection_failed(path, error_detail(&error))))
    }

    /// 当前工作区可以交接到的其他工作区。托管目录下只列会话自己的中枢，别的托管工作树即使同属这个仓库也不列；
    /// 目录已不在的登记仍列出，由 `issue` 说明为什么不可用。
    pub fn targets(
        &self,
        params: &WorktreeHandoffContext,
    ) -> Result<WorktreeHandoffTargets, RemoteError> {
        let repo = self.repository_root(&params.project_path)?;
        let worktrees = list_worktrees(&repo)?;
        let source_path = Path::new(&params.source_path);
        let source_info = find_registered(&worktrees, source_path)
            .cloned()
            .unwrap_or_else(|| unregistered(&params.source_path));
        let source = self.workspace_of(&repo, &source_info, &params.source_path);
        let source_issue = self.inspect(&repo, &worktrees, &source, "source");
        let mut targets = Vec::new();
        for candidate in &worktrees {
            if same_path(&candidate.path, source_path) {
                continue;
            }
            let workspace = self.workspace_of(&repo, candidate, &display(&candidate.path));
            let owned_or_external = workspace.is_main
                || !workspace.is_managed
                || same_path(&candidate.path, Path::new(&params.managed_worktree_path));
            if !owned_or_external {
                continue;
            }
            let issue = source_issue
                .clone()
                .or_else(|| self.inspect(&repo, &worktrees, &workspace, "target"));
            targets.push(WorktreeHandoffTarget {
                available: issue.is_none(),
                workspace,
                issue,
            });
        }
        Ok(WorktreeHandoffTargets {
            source,
            source_issue,
            targets,
        })
    }

    /// 权威的只读预检；执行前会用同一逻辑再查一次，用户打开对话框之后别处对检出的改动也拦得住。
    pub fn preflight(
        &self,
        params: &WorktreeHandoffPreflightParams,
    ) -> Result<WorktreeHandoffPreflight, RemoteError> {
        let repo = self.repository_root(&params.context.project_path)?;
        let worktrees = list_worktrees(&repo)?;
        Ok(self.preflight_in(&repo, &worktrees, params))
    }

    fn preflight_in(
        &self,
        repo: &Path,
        worktrees: &[RegisteredWorktree],
        params: &WorktreeHandoffPreflightParams,
    ) -> WorktreeHandoffPreflight {
        let source_path = &params.context.source_path;
        let target_path = &params.target_path;
        let source_info = find_registered(worktrees, Path::new(source_path))
            .cloned()
            .unwrap_or_else(|| unregistered(source_path));
        let target_info = find_registered(worktrees, Path::new(target_path))
            .cloned()
            .unwrap_or_else(|| unregistered(target_path));
        let source = self.workspace_of(repo, &source_info, source_path);
        let target = self.workspace_of(repo, &target_info, target_path);
        let issue = self.first_issue(repo, worktrees, params, &source, &target);
        WorktreeHandoffPreflight {
            ready: issue.is_none(),
            direction: params.direction,
            source,
            target,
            issue,
        }
    }

    fn first_issue(
        &self,
        repo: &Path,
        worktrees: &[RegisteredWorktree],
        params: &WorktreeHandoffPreflightParams,
        source: &WorktreeHandoffWorkspace,
        target: &WorktreeHandoffWorkspace,
    ) -> Option<WorktreeHandoffIssue> {
        let context = &params.context;
        let source_path = context.source_path.as_str();
        let target_path = params.target_path.as_str();
        let task_branch = context.task_branch.as_str();
        if !topology_valid(params) {
            return Some(at_path(
                WorktreeHandoffIssueCode::InvalidTopology,
                &context.managed_worktree_path,
            ));
        }
        if let Some(issue) = self.inspect(repo, worktrees, source, "source") {
            return Some(issue);
        }
        if let Some(issue) = self.inspect(repo, worktrees, target, "target") {
            return Some(issue);
        }
        if source.branch.as_deref() != Some(task_branch) {
            return Some(on_branch(
                WorktreeHandoffIssueCode::SourceBranchMismatch,
                task_branch,
            ));
        }
        match branch_head(repo, task_branch) {
            Ok(None) => {
                return Some(on_branch(
                    WorktreeHandoffIssueCode::TaskBranchMissing,
                    task_branch,
                ));
            }
            Ok(Some(task_head)) if Some(&task_head) != source.head.as_ref() => {
                return Some(on_branch(
                    WorktreeHandoffIssueCode::TaskBranchMoved,
                    task_branch,
                ));
            }
            Ok(Some(_)) => {}
            Err(error) => return Some(inspection_failed(source_path, error_detail(&error))),
        }
        for candidate in worktrees {
            if candidate.branch.as_deref() == Some(task_branch)
                && !same_path(&candidate.path, Path::new(source_path))
                && !same_path(&candidate.path, Path::new(target_path))
            {
                return Some(on_branch(
                    WorktreeHandoffIssueCode::TaskBranchOccupied,
                    task_branch,
                ));
            }
        }
        if let Some(issue) = ignored_conflict_issue(
            target_path,
            &format!("refs/heads/{task_branch}"),
            WorktreeHandoffIssueCode::TargetIgnoredConflict,
        ) {
            return Some(issue);
        }
        if params.direction == WorktreeHandoffDirection::ManagedToLocal {
            return None;
        }

        // 从本地交回：本地工作区要切回它原来的分支或提交，两者必须恰好给出一个
        match (
            non_empty(&context.release_branch),
            non_empty(&context.release_head),
        ) {
            (None, None) => Some(issue_of(WorktreeHandoffIssueCode::ReleaseBranchRequired)),
            (Some(_), Some(_)) => {
                Some(issue_of(WorktreeHandoffIssueCode::ReleaseCheckoutAmbiguous))
            }
            (Some(release_branch), None) => {
                if !branch_exists(repo, release_branch) {
                    return Some(on_branch(
                        WorktreeHandoffIssueCode::ReleaseBranchMissing,
                        release_branch,
                    ));
                }
                for candidate in worktrees {
                    if candidate.branch.as_deref() == Some(release_branch)
                        && !same_path(&candidate.path, Path::new(source_path))
                    {
                        return Some(on_branch(
                            WorktreeHandoffIssueCode::ReleaseBranchOccupied,
                            release_branch,
                        ));
                    }
                }
                ignored_conflict_issue(
                    source_path,
                    &format!("refs/heads/{release_branch}"),
                    WorktreeHandoffIssueCode::ReleaseIgnoredConflict,
                )
            }
            (None, Some(release_head)) => {
                if !is_full_sha(release_head) {
                    return Some(at_path(
                        WorktreeHandoffIssueCode::ReleaseHeadInvalid,
                        source_path,
                    ));
                }
                if !commit_exists(repo, release_head) {
                    return Some(at_path(
                        WorktreeHandoffIssueCode::ReleaseHeadMissing,
                        source_path,
                    ));
                }
                ignored_conflict_issue(
                    source_path,
                    release_head,
                    WorktreeHandoffIssueCode::ReleaseIgnoredConflict,
                )
            }
        }
    }

    /// 执行一次交接。界面的写前意图已先落盘；这里再把快照与拓扑写进同名的事务记录，之后才改动 git。
    /// 成功时事务记录保留到界面确认；失败时回滚，回滚成功才删除记录。
    pub fn execute(
        &self,
        params: &WorktreeHandoffExecuteParams,
        options: HandoffRunOptions<'_>,
    ) -> Result<WorktreeHandoffResult, HandoffFailed> {
        let _queued = self.serial();
        self.run(params, options)
    }

    fn run(
        &self,
        params: &WorktreeHandoffExecuteParams,
        options: HandoffRunOptions<'_>,
    ) -> Result<WorktreeHandoffResult, HandoffFailed> {
        let mut silent = |_: WorktreeHandoffStage, _: bool, _: Option<bool>| {};
        let mut report: Progress<'_> = match options.on_progress {
            Some(report) => report,
            None => &mut silent,
        };
        let preflight_params = &params.preflight;
        let context = &preflight_params.context;
        let source_path = context.source_path.as_str();
        let target_path = preflight_params.target_path.as_str();
        let task_branch = context.task_branch.as_str();
        let direction = preflight_params.direction;
        report(WorktreeHandoffStage::Preflight, false, None);
        if !valid_transaction_id(&params.transaction_id) {
            return Err(failed(
                WorktreeHandoffFailureReason::TransactionInvalid,
                WorktreeHandoffStage::Preflight,
                format!("invalid handoff transaction id: {}", params.transaction_id),
                no_rollback(),
                None,
            ));
        }
        let preflight_failed = |error: RemoteError| {
            failed(
                WorktreeHandoffFailureReason::StepFailed,
                WorktreeHandoffStage::Preflight,
                error_detail(&error),
                no_rollback(),
                None,
            )
        };
        let repo = self
            .repository_root(&context.project_path)
            .map_err(preflight_failed)?;
        let worktrees = list_worktrees(&repo).map_err(preflight_failed)?;
        let preflight = self.preflight_in(&repo, &worktrees, preflight_params);
        if let Some(issue) = preflight.issue {
            return Err(rejected(issue));
        }
        report(WorktreeHandoffStage::Preflight, true, None);

        let Some(task_head) = preflight.source.head.clone() else {
            return Err(rejected(at_path(
                WorktreeHandoffIssueCode::SourceHeadMissing,
                source_path,
            )));
        };
        let released_checkout = match (direction, non_empty(&context.release_branch)) {
            (WorktreeHandoffDirection::ManagedToLocal, _) => WorktreeHandoffCheckout::Detached {
                head: task_head.clone(),
            },
            (WorktreeHandoffDirection::LocalToManaged, Some(branch)) => {
                WorktreeHandoffCheckout::Branch {
                    branch: branch.to_owned(),
                }
            }
            (WorktreeHandoffDirection::LocalToManaged, None) => WorktreeHandoffCheckout::Detached {
                head: context.release_head.clone().unwrap_or_default(),
            },
        };
        let Some(target_checkout_before) = checkout_of(&preflight.target) else {
            return Err(rejected(at_path(
                WorktreeHandoffIssueCode::TargetHeadMissing,
                target_path,
            )));
        };
        // 目标若已被外部方式检出着任务分支，不能把同一分支当作它日后的释放位置；记成任务提交上的游离 HEAD，交回时才真正让出
        let displaced_checkout = if preflight.target.branch.as_deref() == Some(task_branch) {
            WorktreeHandoffCheckout::Detached {
                head: task_head.clone(),
            }
        } else {
            target_checkout_before.clone()
        };

        report(WorktreeHandoffStage::CaptureSource, false, None);
        // 捕获时建的临时副本随 state 释放删除（同 0.12 的 finally dispose）
        let state = capture_handoff_state(Path::new(source_path)).map_err(|error| {
            failed(
                WorktreeHandoffFailureReason::StepFailed,
                WorktreeHandoffStage::CaptureSource,
                error_detail(&error),
                no_rollback(),
                None,
            )
        })?;
        if state.base_commit != task_head {
            return Err(rejected(on_branch(
                WorktreeHandoffIssueCode::TaskBranchMoved,
                task_branch,
            )));
        }
        let journal = HandoffJournal {
            version: JOURNAL_VERSION,
            transaction_id: params.transaction_id.clone(),
            project_path: display(&repo),
            managed_worktree_path: context.managed_worktree_path.clone(),
            source_path: source_path.to_owned(),
            target_path: target_path.to_owned(),
            task_branch: task_branch.to_owned(),
            direction,
            released_checkout: released_checkout.clone(),
            target_checkout_before: target_checkout_before.clone(),
            displaced_checkout: displaced_checkout.clone(),
            moved_changes: state.has_changes(),
            stage: JournalStage::Captured,
        };
        let transaction_dir = self
            .transactions
            .create(&journal, &state)
            .map_err(|error| {
                failed(
                    WorktreeHandoffFailureReason::StepFailed,
                    WorktreeHandoffStage::CaptureSource,
                    error_detail(&error),
                    no_rollback(),
                    None,
                )
            })?;
        report(
            WorktreeHandoffStage::CaptureSource,
            true,
            Some(state.has_changes()),
        );

        let rollback = || {
            rollback_handoff(&RollbackInput {
                source_path,
                target_path,
                task_branch,
                state: &state,
                released_checkout: &released_checkout,
                target_checkout_before: &target_checkout_before,
            })
        };
        let mut steps = Steps {
            transactions: &self.transactions,
            dir: &transaction_dir,
            journal,
            report: &mut report,
            fail_after: options.fail_after,
        };
        if let Err(failure) = drive(
            &mut steps,
            source_path,
            target_path,
            task_branch,
            &state,
            &released_checkout,
        ) {
            let result = rollback();
            if result.succeeded {
                let _ = self.transactions.remove(&transaction_dir);
            }
            return Err(failed(
                WorktreeHandoffFailureReason::StepFailed,
                failure.stage,
                failure.detail,
                result,
                failure.issue,
            ));
        }

        let finish = (|| -> Result<WorktreeHandoffResult, RemoteError> {
            let worktrees = list_worktrees(&repo)?;
            let (Some(source_info), Some(target_info)) = (
                find_registered(&worktrees, Path::new(source_path)),
                find_registered(&worktrees, Path::new(target_path)),
            ) else {
                return Err(crate::worktree::fs::other(
                    "worktree disappeared after handoff",
                ));
            };
            let result = WorktreeHandoffResult {
                direction,
                source: self.workspace_of(&repo, source_info, source_path),
                target: self.workspace_of(&repo, target_info, target_path),
                task_branch: task_branch.to_owned(),
                released_checkout: released_checkout.clone(),
                displaced_checkout: displaced_checkout.clone(),
                moved_changes: state.has_changes(),
            };
            steps.journal = self.transactions.advance(
                &transaction_dir,
                &steps.journal,
                JournalStage::Completed,
            )?;
            Ok(result)
        })();
        match finish {
            Ok(result) => {
                (steps.report)(
                    WorktreeHandoffStage::VerifyResult,
                    true,
                    Some(state.has_changes()),
                );
                Ok(result)
            }
            Err(error) => {
                let result = rollback();
                if result.succeeded {
                    let _ = self.transactions.remove(&transaction_dir);
                }
                Err(failed(
                    WorktreeHandoffFailureReason::StepFailed,
                    WorktreeHandoffStage::VerifyResult,
                    error_detail(&error),
                    result,
                    None,
                ))
            }
        }
    }

    /// 按事务记录收敛一次中断的交接（界面启动时、或用户在阻塞卡上重试）。后置条件都已成立时报告已完成，
    /// 记录保留到界面确认；否则回滚到交接前并删除记录。没法安全回滚时如实报错，记录保留。
    pub fn recover(&self, transaction_id: &str) -> Result<WorktreeHandoffRecovery, HandoffFailed> {
        let _queued = self.serial();
        let stage = WorktreeHandoffStage::VerifyResult;
        if !valid_transaction_id(transaction_id) {
            return Err(failed(
                WorktreeHandoffFailureReason::TransactionInvalid,
                stage,
                format!("invalid handoff transaction id: {transaction_id}"),
                not_rolled_back(),
                None,
            ));
        }
        let recovery_failed = |detail: String, rollback: WorktreeHandoffRollback| {
            failed(
                WorktreeHandoffFailureReason::RecoveryFailed,
                stage,
                detail,
                rollback,
                None,
            )
        };
        let transaction_dir = self
            .transactions
            .dir(transaction_id)
            .map_err(|error| recovery_failed(error.message, not_rolled_back()))?;
        if lstat(&transaction_dir).is_none() {
            return Ok(WorktreeHandoffRecovery {
                status: WorktreeHandoffRecoveryStatus::Missing,
                result: None,
            });
        }

        let journal = self
            .transactions
            .load(&transaction_dir)
            .map_err(|error| recovery_failed(error_detail(&error), not_rolled_back()))?;
        let Some(journal) = journal else {
            // 快照写到一半就退出了，git 还没改动
            self.transactions
                .remove(&transaction_dir)
                .map_err(|error| recovery_failed(error_detail(&error), not_rolled_back()))?;
            return Ok(WorktreeHandoffRecovery {
                status: WorktreeHandoffRecoveryStatus::RolledBack,
                result: None,
            });
        };
        if journal.version != JOURNAL_VERSION || journal.transaction_id != transaction_id {
            return Err(failed(
                WorktreeHandoffFailureReason::TransactionInvalid,
                stage,
                format!("handoff transaction record does not match {transaction_id}"),
                not_rolled_back(),
                None,
            ));
        }
        let snapshot = snapshot_dir(&transaction_dir);
        let state = load_handoff_state(&snapshot).map_err(|error| match error {
            LoadError::Incomplete => recovery_failed(
                format!("handoff snapshot is incomplete: {}", snapshot.display()),
                not_rolled_back(),
            ),
            LoadError::Other(error) => recovery_failed(error_detail(&error), not_rolled_back()),
        })?;
        let repo = self
            .repository_root(&journal.project_path)
            .map_err(|error| recovery_failed(error_detail(&error), not_rolled_back()))?;

        let completed = self
            .completed_result(&repo, &journal, &state)
            .and_then(|completed| {
                if completed.is_some() {
                    self.transactions.advance(
                        &transaction_dir,
                        &journal,
                        JournalStage::Completed,
                    )?;
                }
                Ok(completed)
            })
            .map_err(|error| recovery_failed(error_detail(&error), not_rolled_back()))?;
        if let Some(result) = completed {
            return Ok(WorktreeHandoffRecovery {
                status: WorktreeHandoffRecoveryStatus::Completed,
                result: Some(result),
            });
        }

        let rollback = rollback_handoff(&RollbackInput {
            source_path: &journal.source_path,
            target_path: &journal.target_path,
            task_branch: &journal.task_branch,
            state: &state,
            released_checkout: &journal.released_checkout,
            target_checkout_before: &journal.target_checkout_before,
        });
        if !rollback.succeeded {
            return Err(failed(
                WorktreeHandoffFailureReason::RollbackFailed,
                stage,
                "worktree handoff recovery rollback failed",
                rollback,
                None,
            ));
        }
        self.transactions
            .remove(&transaction_dir)
            .map_err(|error| recovery_failed(error_detail(&error), rollback.clone()))?;
        Ok(WorktreeHandoffRecovery {
            status: WorktreeHandoffRecoveryStatus::RolledBack,
            result: None,
        })
    }

    /// 交接的后置条件是否都已成立：源已切到释放位置且干净，目标检出任务分支且正好是快照的状态。
    fn completed_result(
        &self,
        repo: &Path,
        journal: &HandoffJournal,
        state: &HandoffState,
    ) -> Result<Option<WorktreeHandoffResult>, RemoteError> {
        let source = Path::new(&journal.source_path);
        let target = Path::new(&journal.target_path);
        if !checkout_matches(source, &journal.released_checkout)? {
            return Ok(None);
        }
        if has_uncommitted_changes(source)? {
            return Ok(None);
        }
        if current_branch(target)?.as_deref() != Some(journal.task_branch.as_str()) {
            return Ok(None);
        }
        if verify_handoff_state(target, state).is_err() {
            return Ok(None);
        }
        let worktrees = list_worktrees(repo)?;
        let (Some(source_info), Some(target_info)) = (
            find_registered(&worktrees, source),
            find_registered(&worktrees, target),
        ) else {
            return Err(crate::worktree::fs::other(
                "worktree handoff recovery source or target is not registered",
            ));
        };
        Ok(Some(WorktreeHandoffResult {
            direction: journal.direction,
            source: self.workspace_of(repo, source_info, &journal.source_path),
            target: self.workspace_of(repo, target_info, &journal.target_path),
            task_branch: journal.task_branch.clone(),
            released_checkout: journal.released_checkout.clone(),
            displaced_checkout: journal.displaced_checkout.clone(),
            moved_changes: journal.moved_changes,
        }))
    }

    /// 界面已把新的绑定落盘：删除事务记录（其中有未提交内容的副本）。
    pub fn acknowledge(&self, transaction_id: &str) -> Result<(), RemoteError> {
        let _queued = self.serial();
        self.transactions
            .remove(&self.transactions.dir(transaction_id)?)
    }

    /// 启动收敛完成后，删除没有任何会话写前意图引用的事务记录。
    pub fn prune(&self, known_transaction_ids: &[String]) -> Result<(), RemoteError> {
        let _queued = self.serial();
        self.transactions.prune(known_transaction_ids)
    }
}

/// 交接的执行段：检出目标、应用到目标、清空源、释放源、校验。任一步失败交回调用方回滚。
fn drive(
    steps: &mut Steps<'_, '_>,
    source_path: &str,
    target_path: &str,
    task_branch: &str,
    state: &HandoffState,
    released_checkout: &WorktreeHandoffCheckout,
) -> Result<(), StepFailed> {
    use WorktreeHandoffStage::{
        ApplyTarget, CheckoutTarget, ClearSource, ReleaseSource, VerifyResult,
    };
    let source = Path::new(source_path);
    let target = Path::new(target_path);

    steps.start(CheckoutTarget);
    ensure_no_ignored_conflict(
        target_path,
        &format!("refs/heads/{task_branch}"),
        WorktreeHandoffIssueCode::TargetIgnoredConflict,
        CheckoutTarget,
    )?;
    // 源还检出着任务分支：目标暂时与它同时检出，等源释放后只剩目标
    let task = WorktreeHandoffCheckout::Branch {
        branch: task_branch.to_owned(),
    };
    step(CheckoutTarget, switch_to(target, &task, true))?;
    steps.reached(CheckoutTarget, JournalStage::TargetCheckedOut)?;

    steps.start(ApplyTarget);
    step(ApplyTarget, apply_handoff_state(target, state))?;
    steps.reached(ApplyTarget, JournalStage::TargetApplied)?;

    ensure_no_ignored_conflict(
        source_path,
        &checkout_revision(released_checkout),
        WorktreeHandoffIssueCode::ReleaseIgnoredConflict,
        ReleaseSource,
    )?;
    // 目标的完整副本已逐字节核对过才动源；清空前还会再核对源，捕获之后若被外部改过就中止，目标随之回滚，源保持新状态
    steps.start(ClearSource);
    step(ClearSource, clear_handoff_state(source, state))?;
    steps.reached(ClearSource, JournalStage::SourceCleared)?;

    steps.start(ReleaseSource);
    step(ReleaseSource, switch_to(source, released_checkout, false))?;
    steps.reached(ReleaseSource, JournalStage::SourceReleased)?;

    steps.start(VerifyResult);
    step(
        VerifyResult,
        (|| {
            verify_handoff_state(target, state)?;
            let released = checkout_matches(source, released_checkout)?;
            let source_clean = !has_uncommitted_changes(source)?;
            if !released || !source_clean || current_branch(target)?.as_deref() != Some(task_branch)
            {
                return Err(crate::worktree::fs::other(
                    "worktree handoff postcondition mismatch",
                ));
            }
            Ok(())
        })(),
    )
}

struct RollbackInput<'a> {
    source_path: &'a str,
    target_path: &'a str,
    task_branch: &'a str,
    state: &'a HandoffState,
    released_checkout: &'a WorktreeHandoffCheckout,
    target_checkout_before: &'a WorktreeHandoffCheckout,
}

/// 回到交接前：源检出任务分支并复原完整副本，目标清掉复原的状态并切回原来的位置。
/// 只认两种已知现场（干净，或正好是快照的状态），别的一律拒绝并记下原因，不猜。
fn rollback_handoff(input: &RollbackInput<'_>) -> WorktreeHandoffRollback {
    let source = Path::new(input.source_path);
    let target = Path::new(input.target_path);
    let state = input.state;
    let mut errors = Vec::new();
    let task = WorktreeHandoffCheckout::Branch {
        branch: input.task_branch.to_owned(),
    };
    let clean = |dir: &Path| has_uncommitted_changes(dir).is_ok_and(|dirty| !dirty);
    let exact = |dir: &Path| verify_handoff_state(dir, state).is_ok();

    let mut source_known = false;
    match checkout_matches(source, &task) {
        Ok(true) => source_known = true,
        Ok(false) => match checkout_matches(source, input.released_checkout) {
            Ok(true) => match switch_to(source, &task, false) {
                Ok(()) => source_known = true,
                // 目标仍占着任务分支时允许暂时重复检出：必须先复原源侧的完整副本，再清理目标，
                // 崩溃恢复才不会先删掉最后一份已核对的数据
                Err(error) => match switch_to(source, &task, true) {
                    Ok(()) => source_known = true,
                    Err(fallback) => errors.push(format!(
                        "source checkout rollback failed: {}; fallback failed: {}",
                        error_detail(&error),
                        error_detail(&fallback)
                    )),
                },
            },
            Ok(false) => errors.push("source rollback refused unexpected checkout".to_owned()),
            Err(error) => errors.push(format!(
                "source rollback inspection failed: {}",
                error_detail(&error)
            )),
        },
        Err(error) => errors.push(format!(
            "source rollback inspection failed: {}",
            error_detail(&error)
        )),
    }

    let mut source_restored = false;
    if source_known {
        if exact(source) {
            source_restored = true;
        } else if clean(source) {
            match apply_handoff_state(source, state) {
                Ok(()) => source_restored = true,
                Err(error) => errors.push(format!(
                    "source state restore failed: {}",
                    error_detail(&error)
                )),
            }
        } else {
            errors.push(
                "source rollback refused state that differs from both clean and captured handoff state"
                    .to_owned(),
            );
        }
    }

    // 源侧没确认完整之前绝不碰目标：目标此刻可能是唯一完整的副本
    if source_restored {
        let checked = (|| -> Result<(), RemoteError> {
            if checkout_matches(target, input.target_checkout_before)? {
                if !clean(target) && clear_handoff_state(target, state).is_err() {
                    errors.push(
                        "target rollback refused modified original checkout state".to_owned(),
                    );
                }
                return Ok(());
            }
            let head = head_commit(target)?;
            if head != state.base_commit {
                errors.push(format!(
                    "target rollback refused unexpected HEAD {head}; expected {}",
                    state.base_commit
                ));
            } else if clean(target) || (exact(target) && clear_handoff_state(target, state).is_ok())
            {
                if let Err(error) = switch_to(target, input.target_checkout_before, false) {
                    errors.push(format!(
                        "target checkout rollback failed: {}",
                        error_detail(&error)
                    ));
                }
            } else {
                errors.push(
                    "target rollback refused state that differs from both clean and captured handoff state"
                        .to_owned(),
                );
            }
            Ok(())
        })();
        if let Err(error) = checked {
            errors.push(format!(
                "target rollback inspection failed: {}",
                error_detail(&error)
            ));
        }
    }
    WorktreeHandoffRollback {
        attempted: true,
        succeeded: errors.is_empty(),
        errors,
    }
}

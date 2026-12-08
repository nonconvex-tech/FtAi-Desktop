//! 宿主协议的边界类型，字段与 0.12 的 `@ftai/plugin-git` 的 `types.ts` 相同（界面一半照旧读这些字段）。界面的类型由它们生成
//! （tests/typescript.rs）。
//!
//! 0.12 只有一个路径的方法直接收它（`probe(cwd)`），这里按名字收（`{ cwd }`），其余收同名的请求对象。
//! 文案码是枚举或错误码，由界面本地化。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

// ── 工作区 git（`ftaiGit`）────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum GitStatusScope {
    Staged,
    Unstaged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum GitComparisonScope {
    Commit,
    Branch,
    /// 未提交更改（HEAD → 工作树，合并已暂存、未暂存与未跟踪文件）。
    Uncommitted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum GitDiffScope {
    Staged,
    Unstaged,
    /// 未提交更改（HEAD → 工作树）。
    Uncommitted,
    Commit,
    Branch,
}

/// 目录不能展示 git 面板的原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum GitUnavailableReason {
    /// 目录不存在。
    CwdMissing,
    /// 用户主目录（默认会话目录）：在那里初始化或提交会把整个主目录纳入版本控制。
    ProtectedCwd,
    /// 不在仓库里，或所在仓库的根是用户主目录：可以把当前目录初始化成独立仓库。
    NotInitialized,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitProbe {
    pub available: bool,
    pub can_initialize: bool,
    pub reason: Option<GitUnavailableReason>,
    pub repo_root: Option<String>,
    /// 需要监听变化的目录：仓库根，以及不在仓库根下的 git 目录（如 linked worktree）。
    pub watch_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflicted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub repo_root: String,
    /// 当前分支；游离 HEAD 时为 `HEAD`。
    pub branch: String,
    pub changes: Vec<GitChangeEntry>,
    /// 变更超过单次上限（1000 条），`changes` 只含前一部分。
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusPageParams {
    pub cwd: String,
    pub scope: GitStatusScope,
    pub offset: i64,
    /// 单页条数，限制在 1..=200。
    pub limit: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusPage {
    pub repo_root: String,
    pub branch: String,
    pub changes: Vec<GitChangeEntry>,
    pub total: usize,
    pub next_offset: Option<usize>,
}

#[derive(Debug, Clone, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffParams {
    pub cwd: String,
    pub path: String,
    /// 重命名前的路径；与 `path` 一起交给 git，diff 覆盖改名两端。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub old_path: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub staged: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub hide_whitespace: Option<bool>,
}

/// 单个文件的 unified diff。超过上限（512KB）时截到字符边界，`truncated` 为 true；
/// 未跟踪的二进制文件没有可读的 diff，为 `binary`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum GitDiff {
    Text { text: String, truncated: bool },
    Binary,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitFileVersionsParams {
    pub cwd: String,
    pub path: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub old_path: Option<String>,
    pub scope: GitDiffScope,
    /// 提交或分支比对的另一端；缺省为 HEAD / 默认分支。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reference: Option<String>,
}

/// 某个版本的文件内容：图片与 PDF 给 base64，文本给 `text`，其他二进制只标记存在。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitFileContent {
    pub exists: bool,
    pub text: Option<String>,
    pub base64: Option<String>,
    pub mime_type: Option<String>,
    /// 超过预览上限（2MB），内容不回传。
    pub too_large: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct GitFileVersions {
    pub old: GitFileContent,
    pub new: GitFileContent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitOption {
    pub id: String,
    pub short_id: String,
    pub subject: String,
    /// 作者时间（Unix 秒）。
    pub authored_at: i64,
    /// 是否有父提交。仓库首个提交没有，不能作为「从此提交起」的起点。
    pub has_parent: bool,
    pub author: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitComparisonOptions {
    pub current_branch: String,
    /// 最近 50 个提交。
    pub commits: Vec<GitCommitOption>,
    /// 本地与远端分支，按名称排序。
    pub branches: Vec<String>,
    /// 仅本地分支：默认分支置顶，其余按最近提交时间倒序。
    pub local_branches: Vec<String>,
    /// 默认分支，可能带 `origin/` 前缀。
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitComparisonStatusPageParams {
    pub cwd: String,
    pub scope: GitComparisonScope,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reference: Option<String>,
    pub offset: i64,
    pub limit: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitComparisonEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
}

/// 没有可比对象：仓库还没有提交，或分支比对找不到默认分支。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum GitComparisonEmptyReason {
    NoCommits,
    NoBaseBranch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitComparisonStatusPage {
    pub repo_root: String,
    pub branch: String,
    /// 实际比对的另一端（提交为 `%h %s`，分支为分支名）。
    pub reference: Option<String>,
    /// 没有可比对象时的原因，此时 `changes` 为空。
    pub empty_reason: Option<GitComparisonEmptyReason>,
    pub changes: Vec<GitComparisonEntry>,
    pub total: usize,
    pub next_offset: Option<usize>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitComparisonDiffParams {
    pub cwd: String,
    pub path: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub old_path: Option<String>,
    pub scope: GitComparisonScope,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reference: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub hide_whitespace: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitPatchParams {
    pub cwd: String,
    pub scope: GitDiffScope,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reference: Option<String>,
}

/// 单文件暂存 / 取消暂存。
#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitPathParams {
    pub cwd: String,
    pub path: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub old_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitDiscardParams {
    pub cwd: String,
    pub path: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub staged: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, TS)]
pub struct GitCommitParams {
    pub cwd: String,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize, TS)]
pub struct GitCheckoutParams {
    pub cwd: String,
    pub branch: String,
}

#[derive(Debug, Clone, Deserialize, TS)]
pub struct GitBranchCreateParams {
    pub cwd: String,
    pub name: String,
}

/// checkout 被本地改动阻止的单个文件及其增删行数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct BlockedFileStat {
    pub path: String,
    pub additions: u64,
    pub deletions: u64,
}

// ── worktree（`ftaiWorktree`）─────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreateParams {
    /// 项目目录；worktree 建在它所在仓库上。
    pub project_path: String,
    /// 新分支的起点。
    pub base_branch: String,
    /// 带上项目目录里未提交的改动（要求项目当前就在 `baseBranch` 上）。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub include_local_changes: Option<bool>,
    /// 失败后重试时沿用上次的目录名（形如 `<项目名>-<8 位十六进制>`）；不给时自动取名。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_name: Option<String>,
    /// 任务分支名；不给时与目录名相同。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub branch_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeCreateStatus {
    Created,
    CopyFailed,
}

/// 按 `.worktreeinclude` 复制本地配置时的单项失败；`scan` 是候选扫描本身失败。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeCopyFailure {
    pub kind: WorktreeCopyFailureKind,
    pub path: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum WorktreeCopyFailureKind {
    File,
    Scan,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreateResult {
    /// 本地配置有复制失败时为 `copyFailed`：worktree 已建好，可以只重试复制。
    pub status: WorktreeCreateStatus,
    /// 稳定的工作树身份，即托管目录下的目录名，与可编辑的分支名无关。
    pub worktree_id: String,
    pub worktree_path: String,
    pub branch: String,
    pub base_branch: String,
    /// 仓库根；之后的查询、清理都按它定位，不依赖项目记录。
    pub project_path: String,
    pub copied_files: usize,
    pub head_commit: String,
    /// 实际复制成功的仓库相对路径。
    pub copied_paths: Vec<String>,
    pub copy_failures: Vec<WorktreeCopyFailure>,
}

/// 创建失败时所处的阶段。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeCreateStage {
    Prepare,
    CaptureLocalState,
    CreateWorktree,
    ApplyLocalState,
}

/// 定位一个托管 worktree：仓库、目录与它检出的分支（三者对不上就不当作托管的）。
#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRef {
    pub project_path: String,
    pub worktree_path: String,
    pub branch: String,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRetryCopyParams {
    #[serde(flatten)]
    pub worktree: WorktreeRef,
    /// 原样带回结果，供界面重建绑定。
    pub base_branch: String,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStateParams {
    #[serde(flatten)]
    pub worktree: WorktreeRef,
    /// 统计 `branch` 上还没合入它的提交数。
    pub base_branch: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeState {
    pub exists: bool,
    pub dirty: bool,
    pub unmerged_commits: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeEligibility {
    pub is_repository: bool,
    pub has_commits: bool,
    /// 游离 HEAD 时为 `HEAD`；不是仓库时为 null。
    pub current_branch: Option<String>,
}

/// 快照的触发原因，写进快照提交的说明。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeSnapshotReason {
    ArchiveCleanup,
    QuotaCleanup,
    OrphanCleanup,
}

impl WorktreeSnapshotReason {
    pub fn as_str(self) -> &'static str {
        match self {
            WorktreeSnapshotReason::ArchiveCleanup => "archiveCleanup",
            WorktreeSnapshotReason::QuotaCleanup => "quotaCleanup",
            WorktreeSnapshotReason::OrphanCleanup => "orphanCleanup",
        }
    }
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSnapshotParams {
    #[serde(flatten)]
    pub worktree: WorktreeRef,
    pub worktree_id: String,
    pub reason: WorktreeSnapshotReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSnapshot {
    pub worktree_id: String,
    pub snapshot_ref: String,
    /// 工作区干净时就是 `headCommit`。
    pub snapshot_commit: String,
    pub head_commit: String,
    pub has_changes: bool,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSnapshotStateParams {
    pub project_path: String,
    pub worktree_path: String,
    pub worktree_id: String,
}

/// 目录与快照共同决定的状态：目录还在、可从快照恢复、都没有了、无法判断。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum WorktreeAvailability {
    Available,
    Restorable,
    Gone,
    Unavailable,
}

/// 状态查询给出 `unavailable` 的原因，只用于诊断日志。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum WorktreeIssueCode {
    CwdMissing,
    NotRepository,
    ProtectedCwd,
    SnapshotReadFailed,
    CwdInvalid,
    CwdNotDirectory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeIssue {
    pub code: WorktreeIssueCode,
    pub detail: String,
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSnapshotState {
    pub status: WorktreeAvailability,
    pub snapshot_ref: Option<String>,
    pub snapshot_commit: Option<String>,
    pub issue: Option<WorktreeIssue>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeConversationCwdStateParams {
    pub worktree_path: String,
    /// 会话在 worktree 里的工作目录（可能是子目录）。
    pub conversation_cwd: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum WorktreeConversationCwdAvailability {
    Available,
    Missing,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeConversationCwdState {
    pub status: WorktreeConversationCwdAvailability,
    pub issue: Option<WorktreeIssue>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeEnsureConversationCwdParams {
    #[serde(flatten)]
    pub worktree: WorktreeRef,
    pub conversation_cwd: String,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRestoreParams {
    #[serde(flatten)]
    pub worktree: WorktreeRef,
    pub worktree_id: String,
    /// 快照时的 HEAD；原分支仍指向它且没被占用时直接复用，否则另建恢复分支。
    pub snapshot_head_commit: String,
    pub conversation_cwd: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRestoreResult {
    pub worktree_id: String,
    pub worktree_path: String,
    /// 实际检出的分支：原分支，或另建的 `<worktreeId>-restore-<8 位十六进制>`。
    pub branch: String,
    pub snapshot_ref: String,
    pub snapshot_commit: String,
    pub head_commit: String,
    /// 按 `.worktreeinclude` 重新复制进来的本地配置文件数。
    pub copied_files: usize,
    /// 补建后的会话工作目录。
    pub conversation_cwd: String,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoveParams {
    #[serde(flatten)]
    pub worktree: WorktreeRef,
    /// 有未提交改动也删，分支用 `-D` 删。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub force: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorktree {
    pub path: String,
    /// 游离 HEAD 或读不到时为 `HEAD`。
    pub branch: String,
    /// 主仓库根；主仓库已经找不到时为 null。
    pub project_path: Option<String>,
    pub is_dirty: bool,
    pub modified_ms: i64,
}

// ── worktree 交接（同在 `ftaiWorktree`）─────────────────────────────────────────
// 把任务分支连同未提交的改动在托管工作树与一个本地工作区之间搬移。托管工作树是中枢：
// 只在「托管 → 本地」与「本地 → 托管」两个方向上交接，本地之间不直达。

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeHandoffDirection {
    ManagedToLocal,
    LocalToManaged,
}

/// 一个工作区检出的位置：分支，或游离在某个提交上。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WorktreeHandoffCheckout {
    Branch { branch: String },
    Detached { head: String },
}

/// 交接的步骤，按执行顺序：预检、捕获源、检出目标、应用到目标、清空源、释放源、校验。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeHandoffStage {
    Preflight,
    CaptureSource,
    CheckoutTarget,
    ApplyTarget,
    ClearSource,
    ReleaseSource,
    VerifyResult,
}

/// 不能跨工作区继续的 git 进行中操作。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeOperation {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
    Sequencer,
}

/// 预检拦下交接的原因码（同 0.12 的 `WorktreeHandoffIssueCode`），界面按码本地化。`source-*`、`target-*` 是源或目标
/// 工作区本身不能参与交接；`inspection-failed` 是探测本身失败（`detail` 为原始报错）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum WorktreeHandoffIssueCode {
    SourceNotRegistered,
    TargetNotRegistered,
    SourceMissing,
    TargetMissing,
    SourceNotDirectory,
    TargetNotDirectory,
    SourceRepositoryMismatch,
    TargetRepositoryMismatch,
    SourceReadOnly,
    TargetReadOnly,
    SourceOperationInProgress,
    TargetOperationInProgress,
    SourceUnmerged,
    TargetUnmerged,
    SourceDirtySubmodule,
    TargetDirtySubmodule,
    TargetDirty,
    InvalidTopology,
    SourceBranchMismatch,
    TaskBranchMissing,
    TaskBranchMoved,
    TaskBranchOccupied,
    TargetIgnoredConflict,
    ReleaseBranchRequired,
    ReleaseCheckoutAmbiguous,
    ReleaseBranchMissing,
    ReleaseBranchOccupied,
    ReleaseIgnoredConflict,
    ReleaseHeadInvalid,
    ReleaseHeadMissing,
    SourceHeadMissing,
    TargetHeadMissing,
    InspectionFailed,
}

/// 预检拦下交接的原因。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeHandoffIssue {
    pub code: WorktreeHandoffIssueCode,
    pub path: Option<String>,
    /// 忽略文件冲突时的全部仓库相对路径。
    pub paths: Option<Vec<String>>,
    pub branch: Option<String>,
    pub operation: Option<WorktreeOperation>,
    pub detail: Option<String>,
}

/// 交接涉及的一个工作区。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeHandoffWorkspace {
    pub path: String,
    pub name: String,
    /// 游离 HEAD 时为 null。
    pub branch: Option<String>,
    pub head: Option<String>,
    /// 是项目自己的检出（项目目录所在的那个工作区）。
    pub is_main: bool,
    /// 在托管目录下。
    pub is_managed: bool,
    pub exists: bool,
    /// 读不了状态时为 null。
    pub dirty: Option<bool>,
}

/// 定位一次交接的会话事实：仓库、会话绑定的托管工作树、当前在用的工作区与任务分支。
#[derive(Debug, Clone, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeHandoffContext {
    pub project_path: String,
    /// 会话绑定的托管工作树（中枢）。
    pub managed_worktree_path: String,
    /// 当前在用的工作区：托管工作树，或此前交接到的本地工作区。
    pub source_path: String,
    pub task_branch: String,
    /// 本地工作区交回任务分支后切回的分支；与 `releaseHead` 二选一，从本地交回时必填。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub release_branch: Option<String>,
    /// 本地工作区交回任务分支后游离到的提交（完整 SHA）。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub release_head: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeHandoffTarget {
    pub workspace: WorktreeHandoffWorkspace,
    pub available: bool,
    pub issue: Option<WorktreeHandoffIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeHandoffTargets {
    pub source: WorktreeHandoffWorkspace,
    /// 源工作区本身不能交接的原因；有值时所有目标都不可用。
    pub source_issue: Option<WorktreeHandoffIssue>,
    pub targets: Vec<WorktreeHandoffTarget>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeHandoffPreflightParams {
    #[serde(flatten)]
    pub context: WorktreeHandoffContext,
    pub target_path: String,
    pub direction: WorktreeHandoffDirection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeHandoffPreflight {
    pub ready: bool,
    pub direction: WorktreeHandoffDirection,
    pub source: WorktreeHandoffWorkspace,
    pub target: WorktreeHandoffWorkspace,
    pub issue: Option<WorktreeHandoffIssue>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeHandoffExecuteParams {
    #[serde(flatten)]
    pub preflight: WorktreeHandoffPreflightParams,
    /// 界面先落盘的写前意图的 ID，宿主的事务记录同名；字母数字、`-`、`_`，最长 128。
    pub transaction_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeHandoffRollback {
    pub attempted: bool,
    pub succeeded: bool,
    /// 回滚中每一处没能完成的原因（原始说明）。
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeHandoffResult {
    pub direction: WorktreeHandoffDirection,
    pub source: WorktreeHandoffWorkspace,
    pub target: WorktreeHandoffWorkspace,
    pub task_branch: String,
    /// 源工作区交出任务分支后的位置。
    pub released_checkout: WorktreeHandoffCheckout,
    /// 目标工作区接过任务分支前的位置；它原本就检出着任务分支时为任务提交上的游离 HEAD。
    pub displaced_checkout: WorktreeHandoffCheckout,
    /// 有没有未提交的改动随之搬过去。
    pub moved_changes: bool,
}

/// 交接失败的原因：`rejected` 预检拦下（见 `issue`），git 没有改动；`step-failed` 执行到 `stage` 失败，已尝试回滚；
/// `transaction-invalid` 事务记录不是这一笔或格式不对；`recovery-failed` 恢复时读不了事务记录或核对不了现场；
/// `rollback-failed` 恢复时回滚没能完成，事务记录保留。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum WorktreeHandoffFailureReason {
    Rejected,
    StepFailed,
    TransactionInvalid,
    RecoveryFailed,
    RollbackFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeHandoffFailure {
    pub reason: WorktreeHandoffFailureReason,
    pub stage: WorktreeHandoffStage,
    /// 原始报错。
    pub detail: String,
    pub issue: Option<WorktreeHandoffIssue>,
    pub rollback: WorktreeHandoffRollback,
}

/// `handoffExecute` 流里的一帧：各步骤的开始与完成，最后是结果或失败。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WorktreeHandoffFrame {
    #[serde(rename_all = "camelCase")]
    Progress {
        stage: WorktreeHandoffStage,
        completed: bool,
        moved_changes: Option<bool>,
    },
    Completed {
        result: WorktreeHandoffResult,
    },
    Failed {
        failure: WorktreeHandoffFailure,
    },
}

/// 按事务记录收敛一次中断的交接：`completed` 后置条件都已成立（结果见 `result`）；`rolledBack` 已回到交接前；
/// `missing` 没有这笔事务记录（交接还没开始，或界面已确认过）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorktreeHandoffRecovery {
    pub status: WorktreeHandoffRecoveryStatus,
    pub result: Option<WorktreeHandoffResult>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeHandoffRecoveryStatus {
    Completed,
    RolledBack,
    Missing,
}

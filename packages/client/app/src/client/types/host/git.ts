// 由 Rust 宿主 ftai-plugin-git 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-git --test typescript

/**
 * checkout 被本地改动阻止的单个文件及其增删行数。
 */
export type BlockedFileStat = { path: string, additions: number, deletions: number, };

export type GitBranchCreateParams = { cwd: string, name: string, };

export type GitCheckoutParams = { cwd: string, branch: string, };

export type GitCommitParams = { cwd: string, message: string, };

export type GitComparisonDiffParams = { cwd: string, path: string, oldPath?: string | null, scope: GitComparisonScope, reference?: string | null, hideWhitespace?: boolean | null, };

export type GitComparisonScope = "commit" | "branch" | "uncommitted";

/**
 * 没有可比对象：仓库还没有提交，或分支比对找不到默认分支。
 */
export type GitComparisonEmptyReason = "no-commits" | "no-base-branch";

export type GitComparisonOptions = { currentBranch: string, 
/**
 * 最近 50 个提交。
 */
commits: Array<GitCommitOption>, 
/**
 * 本地与远端分支，按名称排序。
 */
branches: Array<string>, 
/**
 * 仅本地分支：默认分支置顶，其余按最近提交时间倒序。
 */
localBranches: Array<string>, 
/**
 * 默认分支，可能带 `origin/` 前缀。
 */
defaultBranch: string | null, };

export type GitCommitOption = { id: string, shortId: string, subject: string, 
/**
 * 作者时间（Unix 秒）。
 */
authoredAt: number, 
/**
 * 是否有父提交。仓库首个提交没有，不能作为「从此提交起」的起点。
 */
hasParent: boolean, author: string, };

export type GitComparisonStatusPage = { repoRoot: string, branch: string, 
/**
 * 实际比对的另一端（提交为 `%h %s`，分支为分支名）。
 */
reference: string | null, 
/**
 * 没有可比对象时的原因，此时 `changes` 为空。
 */
emptyReason: GitComparisonEmptyReason | null, changes: Array<GitComparisonEntry>, total: number, nextOffset: number | null, };

export type GitComparisonEntry = { path: string, oldPath: string | null, status: string, };

export type GitComparisonStatusPageParams = { cwd: string, scope: GitComparisonScope, reference?: string | null, offset: number, limit: number, };

/**
 * 单个文件的 unified diff。超过上限（512KB）时截到字符边界，`truncated` 为 true；
 * 未跟踪的二进制文件没有可读的 diff，为 `binary`。
 */
export type GitDiff = { "kind": "text", text: string, truncated: boolean, } | { "kind": "binary" };

export type GitDiffParams = { cwd: string, path: string, 
/**
 * 重命名前的路径；与 `path` 一起交给 git，diff 覆盖改名两端。
 */
oldPath?: string | null, staged?: boolean | null, hideWhitespace?: boolean | null, };

export type GitDiffScope = "staged" | "unstaged" | "uncommitted" | "commit" | "branch";

export type GitDiscardParams = { cwd: string, path: string, staged?: boolean | null, };

export type GitFileVersions = { old: GitFileContent, new: GitFileContent, };

/**
 * 某个版本的文件内容：图片与 PDF 给 base64，文本给 `text`，其他二进制只标记存在。
 */
export type GitFileContent = { exists: boolean, text: string | null, base64: string | null, mimeType: string | null, 
/**
 * 超过预览上限（2MB），内容不回传。
 */
tooLarge: boolean, };

export type GitFileVersionsParams = { cwd: string, path: string, oldPath?: string | null, scope: GitDiffScope, 
/**
 * 提交或分支比对的另一端；缺省为 HEAD / 默认分支。
 */
reference?: string | null, };

export type GitPatchParams = { cwd: string, scope: GitDiffScope, reference?: string | null, };

/**
 * 单文件暂存 / 取消暂存。
 */
export type GitPathParams = { cwd: string, path: string, oldPath?: string | null, };

export type GitProbe = { available: boolean, canInitialize: boolean, reason: GitUnavailableReason | null, repoRoot: string | null, 
/**
 * 需要监听变化的目录：仓库根，以及不在仓库根下的 git 目录（如 linked worktree）。
 */
watchPaths: Array<string>, };

/**
 * 目录不能展示 git 面板的原因。
 */
export type GitUnavailableReason = "cwd-missing" | "protected-cwd" | "not-initialized";

export type GitStatus = { repoRoot: string, 
/**
 * 当前分支；游离 HEAD 时为 `HEAD`。
 */
branch: string, changes: Array<GitChangeEntry>, 
/**
 * 变更超过单次上限（1000 条），`changes` 只含前一部分。
 */
truncated: boolean, };

export type GitChangeEntry = { path: string, oldPath: string | null, indexStatus: string, worktreeStatus: string, staged: boolean, unstaged: boolean, untracked: boolean, conflicted: boolean, };

export type GitStatusPage = { repoRoot: string, branch: string, changes: Array<GitChangeEntry>, total: number, nextOffset: number | null, };

export type GitStatusPageParams = { cwd: string, scope: GitStatusScope, offset: number, 
/**
 * 单页条数，限制在 1..=200。
 */
limit: number, };

export type GitStatusScope = "staged" | "unstaged";

export type ManagedWorktree = { path: string, 
/**
 * 游离 HEAD 或读不到时为 `HEAD`。
 */
branch: string, 
/**
 * 主仓库根；主仓库已经找不到时为 null。
 */
projectPath: string | null, isDirty: boolean, modifiedMs: number, };

export type WorktreeConversationCwdState = { status: WorktreeConversationCwdAvailability, issue: WorktreeIssue | null, };

export type WorktreeConversationCwdAvailability = "available" | "missing" | "unavailable";

export type WorktreeIssue = { code: WorktreeIssueCode, detail: string, path: string | null, };

/**
 * 状态查询给出 `unavailable` 的原因，只用于诊断日志。
 */
export type WorktreeIssueCode = "cwd-missing" | "not-repository" | "protected-cwd" | "snapshot-read-failed" | "cwd-invalid" | "cwd-not-directory";

export type WorktreeConversationCwdStateParams = { worktreePath: string, 
/**
 * 会话在 worktree 里的工作目录（可能是子目录）。
 */
conversationCwd: string, };

export type WorktreeCreateParams = { 
/**
 * 项目目录；worktree 建在它所在仓库上。
 */
projectPath: string, 
/**
 * 新分支的起点。
 */
baseBranch: string, 
/**
 * 带上项目目录里未提交的改动（要求项目当前就在 `baseBranch` 上）。
 */
includeLocalChanges?: boolean | null, 
/**
 * 失败后重试时沿用上次的目录名（形如 `<项目名>-<8 位十六进制>`）；不给时自动取名。
 */
worktreeName?: string | null, 
/**
 * 任务分支名；不给时与目录名相同。
 */
branchName?: string | null, };

export type WorktreeCreateResult = { 
/**
 * 本地配置有复制失败时为 `copyFailed`：worktree 已建好，可以只重试复制。
 */
status: WorktreeCreateStatus, 
/**
 * 稳定的工作树身份，即托管目录下的目录名，与可编辑的分支名无关。
 */
worktreeId: string, worktreePath: string, branch: string, baseBranch: string, 
/**
 * 仓库根；之后的查询、清理都按它定位，不依赖项目记录。
 */
projectPath: string, copiedFiles: number, headCommit: string, 
/**
 * 实际复制成功的仓库相对路径。
 */
copiedPaths: Array<string>, copyFailures: Array<WorktreeCopyFailure>, };

/**
 * 按 `.worktreeinclude` 复制本地配置时的单项失败；`scan` 是候选扫描本身失败。
 */
export type WorktreeCopyFailure = { kind: WorktreeCopyFailureKind, path: string | null, detail: string, };

export type WorktreeCopyFailureKind = "file" | "scan";

export type WorktreeCreateStatus = "created" | "copyFailed";

/**
 * 创建失败时所处的阶段。
 */
export type WorktreeCreateStage = "prepare" | "captureLocalState" | "createWorktree" | "applyLocalState";

export type WorktreeEligibility = { isRepository: boolean, hasCommits: boolean, 
/**
 * 游离 HEAD 时为 `HEAD`；不是仓库时为 null。
 */
currentBranch: string | null, };

export type WorktreeEnsureConversationCwdParams = { conversationCwd: string, projectPath: string, worktreePath: string, branch: string, };

/**
 * 定位一次交接的会话事实：仓库、会话绑定的托管工作树、当前在用的工作区与任务分支。
 */
export type WorktreeHandoffContext = { projectPath: string, 
/**
 * 会话绑定的托管工作树（中枢）。
 */
managedWorktreePath: string, 
/**
 * 当前在用的工作区：托管工作树，或此前交接到的本地工作区。
 */
sourcePath: string, taskBranch: string, 
/**
 * 本地工作区交回任务分支后切回的分支；与 `releaseHead` 二选一，从本地交回时必填。
 */
releaseBranch?: string | null, 
/**
 * 本地工作区交回任务分支后游离到的提交（完整 SHA）。
 */
releaseHead?: string | null, };

export type WorktreeHandoffExecuteParams = { 
/**
 * 界面先落盘的写前意图的 ID，宿主的事务记录同名；字母数字、`-`、`_`，最长 128。
 */
transactionId: string, targetPath: string, direction: WorktreeHandoffDirection, projectPath: string, 
/**
 * 会话绑定的托管工作树（中枢）。
 */
managedWorktreePath: string, 
/**
 * 当前在用的工作区：托管工作树，或此前交接到的本地工作区。
 */
sourcePath: string, taskBranch: string, 
/**
 * 本地工作区交回任务分支后切回的分支；与 `releaseHead` 二选一，从本地交回时必填。
 */
releaseBranch?: string | null, 
/**
 * 本地工作区交回任务分支后游离到的提交（完整 SHA）。
 */
releaseHead?: string | null, };

export type WorktreeHandoffDirection = "managedToLocal" | "localToManaged";

export type WorktreeHandoffFailure = { reason: WorktreeHandoffFailureReason, stage: WorktreeHandoffStage, 
/**
 * 原始报错。
 */
detail: string, issue: WorktreeHandoffIssue | null, rollback: WorktreeHandoffRollback, };

/**
 * 交接失败的原因：`rejected` 预检拦下（见 `issue`），git 没有改动；`step-failed` 执行到 `stage` 失败，已尝试回滚；
 * `transaction-invalid` 事务记录不是这一笔或格式不对；`recovery-failed` 恢复时读不了事务记录或核对不了现场；
 * `rollback-failed` 恢复时回滚没能完成，事务记录保留。
 */
export type WorktreeHandoffFailureReason = "rejected" | "step-failed" | "transaction-invalid" | "recovery-failed" | "rollback-failed";

/**
 * 预检拦下交接的原因。
 */
export type WorktreeHandoffIssue = { code: WorktreeHandoffIssueCode, path: string | null, 
/**
 * 忽略文件冲突时的全部仓库相对路径。
 */
paths: Array<string> | null, branch: string | null, operation: WorktreeOperation | null, detail: string | null, };

/**
 * 预检拦下交接的原因码（同 0.12 的 `WorktreeHandoffIssueCode`），界面按码本地化。`source-*`、`target-*` 是源或目标
 * 工作区本身不能参与交接；`inspection-failed` 是探测本身失败（`detail` 为原始报错）。
 */
export type WorktreeHandoffIssueCode = "source-not-registered" | "target-not-registered" | "source-missing" | "target-missing" | "source-not-directory" | "target-not-directory" | "source-repository-mismatch" | "target-repository-mismatch" | "source-read-only" | "target-read-only" | "source-operation-in-progress" | "target-operation-in-progress" | "source-unmerged" | "target-unmerged" | "source-dirty-submodule" | "target-dirty-submodule" | "target-dirty" | "invalid-topology" | "source-branch-mismatch" | "task-branch-missing" | "task-branch-moved" | "task-branch-occupied" | "target-ignored-conflict" | "release-branch-required" | "release-checkout-ambiguous" | "release-branch-missing" | "release-branch-occupied" | "release-ignored-conflict" | "release-head-invalid" | "release-head-missing" | "source-head-missing" | "target-head-missing" | "inspection-failed";

/**
 * 不能跨工作区继续的 git 进行中操作。
 */
export type WorktreeOperation = "merge" | "rebase" | "cherryPick" | "revert" | "bisect" | "sequencer";

export type WorktreeHandoffRollback = { attempted: boolean, succeeded: boolean, 
/**
 * 回滚中每一处没能完成的原因（原始说明）。
 */
errors: Array<string>, };

/**
 * 交接的步骤，按执行顺序：预检、捕获源、检出目标、应用到目标、清空源、释放源、校验。
 */
export type WorktreeHandoffStage = "preflight" | "captureSource" | "checkoutTarget" | "applyTarget" | "clearSource" | "releaseSource" | "verifyResult";

/**
 * `handoffExecute` 流里的一帧：各步骤的开始与完成，最后是结果或失败。
 */
export type WorktreeHandoffFrame = { "kind": "progress", stage: WorktreeHandoffStage, completed: boolean, movedChanges: boolean | null, } | { "kind": "completed", result: WorktreeHandoffResult, } | { "kind": "failed", failure: WorktreeHandoffFailure, };

export type WorktreeHandoffResult = { direction: WorktreeHandoffDirection, source: WorktreeHandoffWorkspace, target: WorktreeHandoffWorkspace, taskBranch: string, 
/**
 * 源工作区交出任务分支后的位置。
 */
releasedCheckout: WorktreeHandoffCheckout, 
/**
 * 目标工作区接过任务分支前的位置；它原本就检出着任务分支时为任务提交上的游离 HEAD。
 */
displacedCheckout: WorktreeHandoffCheckout, 
/**
 * 有没有未提交的改动随之搬过去。
 */
movedChanges: boolean, };

/**
 * 一个工作区检出的位置：分支，或游离在某个提交上。
 */
export type WorktreeHandoffCheckout = { "kind": "branch", branch: string, } | { "kind": "detached", head: string, };

/**
 * 交接涉及的一个工作区。
 */
export type WorktreeHandoffWorkspace = { path: string, name: string, 
/**
 * 游离 HEAD 时为 null。
 */
branch: string | null, head: string | null, 
/**
 * 是项目自己的检出（项目目录所在的那个工作区）。
 */
isMain: boolean, 
/**
 * 在托管目录下。
 */
isManaged: boolean, exists: boolean, 
/**
 * 读不了状态时为 null。
 */
dirty: boolean | null, };

export type WorktreeHandoffPreflight = { ready: boolean, direction: WorktreeHandoffDirection, source: WorktreeHandoffWorkspace, target: WorktreeHandoffWorkspace, issue: WorktreeHandoffIssue | null, };

export type WorktreeHandoffPreflightParams = { targetPath: string, direction: WorktreeHandoffDirection, projectPath: string, 
/**
 * 会话绑定的托管工作树（中枢）。
 */
managedWorktreePath: string, 
/**
 * 当前在用的工作区：托管工作树，或此前交接到的本地工作区。
 */
sourcePath: string, taskBranch: string, 
/**
 * 本地工作区交回任务分支后切回的分支；与 `releaseHead` 二选一，从本地交回时必填。
 */
releaseBranch?: string | null, 
/**
 * 本地工作区交回任务分支后游离到的提交（完整 SHA）。
 */
releaseHead?: string | null, };

/**
 * 按事务记录收敛一次中断的交接：`completed` 后置条件都已成立（结果见 `result`）；`rolledBack` 已回到交接前；
 * `missing` 没有这笔事务记录（交接还没开始，或界面已确认过）。
 */
export type WorktreeHandoffRecovery = { status: WorktreeHandoffRecoveryStatus, result: WorktreeHandoffResult | null, };

export type WorktreeHandoffRecoveryStatus = "completed" | "rolledBack" | "missing";

export type WorktreeHandoffTargets = { source: WorktreeHandoffWorkspace, 
/**
 * 源工作区本身不能交接的原因；有值时所有目标都不可用。
 */
sourceIssue: WorktreeHandoffIssue | null, targets: Array<WorktreeHandoffTarget>, };

export type WorktreeHandoffTarget = { workspace: WorktreeHandoffWorkspace, available: boolean, issue: WorktreeHandoffIssue | null, };

export type WorktreeRemoveParams = { 
/**
 * 有未提交改动也删，分支用 `-D` 删。
 */
force?: boolean | null, projectPath: string, worktreePath: string, branch: string, };

export type WorktreeRestoreParams = { worktreeId: string, 
/**
 * 快照时的 HEAD；原分支仍指向它且没被占用时直接复用，否则另建恢复分支。
 */
snapshotHeadCommit: string, conversationCwd: string, projectPath: string, worktreePath: string, branch: string, };

export type WorktreeRestoreResult = { worktreeId: string, worktreePath: string, 
/**
 * 实际检出的分支：原分支，或另建的 `<worktreeId>-restore-<8 位十六进制>`。
 */
branch: string, snapshotRef: string, snapshotCommit: string, headCommit: string, 
/**
 * 按 `.worktreeinclude` 重新复制进来的本地配置文件数。
 */
copiedFiles: number, 
/**
 * 补建后的会话工作目录。
 */
conversationCwd: string, };

export type WorktreeRetryCopyParams = { 
/**
 * 原样带回结果，供界面重建绑定。
 */
baseBranch: string, projectPath: string, worktreePath: string, branch: string, };

export type WorktreeSnapshot = { worktreeId: string, snapshotRef: string, 
/**
 * 工作区干净时就是 `headCommit`。
 */
snapshotCommit: string, headCommit: string, hasChanges: boolean, };

export type WorktreeSnapshotParams = { worktreeId: string, reason: WorktreeSnapshotReason, projectPath: string, worktreePath: string, branch: string, };

/**
 * 快照的触发原因，写进快照提交的说明。
 */
export type WorktreeSnapshotReason = "archiveCleanup" | "quotaCleanup" | "orphanCleanup";

export type WorktreeSnapshotState = { status: WorktreeAvailability, snapshotRef: string | null, snapshotCommit: string | null, issue: WorktreeIssue | null, };

/**
 * 目录与快照共同决定的状态：目录还在、可从快照恢复、都没有了、无法判断。
 */
export type WorktreeAvailability = "available" | "restorable" | "gone" | "unavailable";

export type WorktreeSnapshotStateParams = { projectPath: string, worktreePath: string, worktreeId: string, };

export type WorktreeState = { exists: boolean, dirty: boolean, unmergedCommits: number, };

export type WorktreeStateParams = { 
/**
 * 统计 `branch` 上还没合入它的提交数。
 */
baseBranch: string, projectPath: string, worktreePath: string, branch: string, };

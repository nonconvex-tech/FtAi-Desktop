/**
 * 工作区 git 与应用托管的 worktree：Rust 宿主的核心插件 git（宿主协议 `ftaiGit.*`、`ftaiWorktree.*`，apps/rust-host/plugins/git），
 * 方法与 0.12 的 remote 一一对应。0.12 收一个参数对象的原样传；只收一个路径或 id 的改按名字传（`{ cwd }`、`{ projectPath }` 等）。
 * 失败抛 `RustHostError`，错误码与参数同 0.12（`ftai-git/*`、`ftai-worktree/*`）。
 */
import type {
  GitBranchCreateParams,
  GitCheckoutParams,
  GitCommitParams,
  GitComparisonDiffParams,
  GitComparisonOptions,
  GitComparisonStatusPage,
  GitComparisonStatusPageParams,
  GitDiff,
  GitDiffParams,
  GitDiscardParams,
  GitFileVersions,
  GitFileVersionsParams,
  GitPatchParams,
  GitPathParams,
  GitProbe,
  GitStatus,
  GitStatusPage,
  GitStatusPageParams,
  ManagedWorktree,
  WorktreeConversationCwdState,
  WorktreeConversationCwdStateParams,
  WorktreeCreateParams,
  WorktreeCreateResult,
  WorktreeEligibility,
  WorktreeEnsureConversationCwdParams,
  WorktreeHandoffContext,
  WorktreeHandoffExecuteParams,
  WorktreeHandoffFrame,
  WorktreeHandoffPreflight,
  WorktreeHandoffPreflightParams,
  WorktreeHandoffRecovery,
  WorktreeHandoffTargets,
  WorktreeRemoveParams,
  WorktreeRestoreParams,
  WorktreeRestoreResult,
  WorktreeRetryCopyParams,
  WorktreeSnapshot,
  WorktreeSnapshotParams,
  WorktreeSnapshotState,
  WorktreeSnapshotStateParams,
  WorktreeState,
  WorktreeStateParams,
} from "@/types/host/git";
import { rustRequest, rustStream } from "./rust-client";

export const ftaiGit = {
  probe: (cwd: string): Promise<GitProbe> => rustRequest("ftaiGit.probe", { cwd }),
  initialize: (cwd: string): Promise<void> => rustRequest("ftaiGit.initialize", { cwd }),
  status: (cwd: string): Promise<GitStatus> => rustRequest("ftaiGit.status", { cwd }),
  statusPage: (params: GitStatusPageParams): Promise<GitStatusPage> => rustRequest("ftaiGit.statusPage", params),
  diff: (params: GitDiffParams): Promise<GitDiff> => rustRequest("ftaiGit.diff", params),
  fileVersions: (params: GitFileVersionsParams): Promise<GitFileVersions> => rustRequest("ftaiGit.fileVersions", params),
  comparisonOptions: (cwd: string): Promise<GitComparisonOptions> => rustRequest("ftaiGit.comparisonOptions", { cwd }),
  comparisonStatusPage: (params: GitComparisonStatusPageParams): Promise<GitComparisonStatusPage> =>
    rustRequest("ftaiGit.comparisonStatusPage", params),
  comparisonDiff: (params: GitComparisonDiffParams): Promise<GitDiff> => rustRequest("ftaiGit.comparisonDiff", params),
  patch: (params: GitPatchParams): Promise<string> => rustRequest("ftaiGit.patch", params),
  stage: (params: GitPathParams): Promise<void> => rustRequest("ftaiGit.stage", params),
  unstage: (params: GitPathParams): Promise<void> => rustRequest("ftaiGit.unstage", params),
  discard: (params: GitDiscardParams): Promise<void> => rustRequest("ftaiGit.discard", params),
  stageAll: (cwd: string): Promise<void> => rustRequest("ftaiGit.stageAll", { cwd }),
  unstageAll: (cwd: string): Promise<void> => rustRequest("ftaiGit.unstageAll", { cwd }),
  commit: (params: GitCommitParams): Promise<void> => rustRequest("ftaiGit.commit", params),
  checkout: (params: GitCheckoutParams): Promise<void> => rustRequest("ftaiGit.checkout", params),
  createBranch: (params: GitBranchCreateParams): Promise<void> => rustRequest("ftaiGit.createBranch", params),
};

export const ftaiWorktree = {
  create: (params: WorktreeCreateParams): Promise<WorktreeCreateResult> => rustRequest("ftaiWorktree.create", params),
  retryCopy: (params: WorktreeRetryCopyParams): Promise<WorktreeCreateResult> => rustRequest("ftaiWorktree.retryCopy", params),
  state: (params: WorktreeStateParams): Promise<WorktreeState> => rustRequest("ftaiWorktree.state", params),
  eligibility: (projectPath: string): Promise<WorktreeEligibility> => rustRequest("ftaiWorktree.eligibility", { projectPath }),
  snapshot: (params: WorktreeSnapshotParams): Promise<WorktreeSnapshot> => rustRequest("ftaiWorktree.snapshot", params),
  snapshotState: (params: WorktreeSnapshotStateParams): Promise<WorktreeSnapshotState> => rustRequest("ftaiWorktree.snapshotState", params),
  conversationCwdState: (params: WorktreeConversationCwdStateParams): Promise<WorktreeConversationCwdState> =>
    rustRequest("ftaiWorktree.conversationCwdState", params),
  ensureConversationCwd: (params: WorktreeEnsureConversationCwdParams): Promise<string> =>
    rustRequest("ftaiWorktree.ensureConversationCwd", params),
  restore: (params: WorktreeRestoreParams): Promise<WorktreeRestoreResult> => rustRequest("ftaiWorktree.restore", params),
  removeWorktree: (params: WorktreeRemoveParams): Promise<void> => rustRequest("ftaiWorktree.removeWorktree", params),
  forceRemoveDir: (worktreePath: string): Promise<void> => rustRequest("ftaiWorktree.forceRemoveDir", { worktreePath }),
  listManaged: (): Promise<ManagedWorktree[]> => rustRequest("ftaiWorktree.listManaged"),
  root: (): Promise<string> => rustRequest("ftaiWorktree.root"),
  handoffTargets: (params: WorktreeHandoffContext): Promise<WorktreeHandoffTargets> => rustRequest("ftaiWorktree.handoffTargets", params),
  handoffPreflight: (params: WorktreeHandoffPreflightParams): Promise<WorktreeHandoffPreflight> =>
    rustRequest("ftaiWorktree.handoffPreflight", params),
  /** 交接：每一帧交给 `onFrame`；连接中途断开时以 `RustHostError` 拒绝，交接在宿主里照常做完。 */
  handoffExecute: (params: WorktreeHandoffExecuteParams, onFrame: (frame: WorktreeHandoffFrame) => void): Promise<void> =>
    rustStream("ftaiWorktree.handoffExecute", params, onFrame),
  handoffRecover: (transactionId: string): Promise<WorktreeHandoffRecovery> => rustRequest("ftaiWorktree.handoffRecover", { transactionId }),
  handoffAcknowledge: (transactionId: string): Promise<void> => rustRequest("ftaiWorktree.handoffAcknowledge", { transactionId }),
  handoffPrune: (knownTransactionIds: string[]): Promise<void> => rustRequest("ftaiWorktree.handoffPrune", { knownTransactionIds }),
};

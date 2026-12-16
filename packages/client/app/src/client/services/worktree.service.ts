/**
 * 应用托管的 worktree，经 Rust 宿主的核心插件 git（`ftaiWorktree.*`）：创建、清理、快照与恢复，
 * 以及交接（5d）。失败都转成 {@link WorktreeError}，`code` 是宿主的错误码，交接的失败是它的原因（如 `step-failed`）。
 */
import type {
  ManagedWorktree,
  WorktreeConversationCwdState,
  WorktreeCreateResult,
  WorktreeCreateStage,
  WorktreeEligibility,
  WorktreeHandoffContext,
  WorktreeHandoffExecuteParams,
  WorktreeHandoffFailure,
  WorktreeHandoffIssue,
  WorktreeHandoffPreflight,
  WorktreeHandoffPreflightParams,
  WorktreeHandoffRecovery,
  WorktreeHandoffResult,
  WorktreeHandoffRollback,
  WorktreeHandoffStage,
  WorktreeHandoffTargets,
  WorktreeRestoreResult,
  WorktreeSnapshot,
  WorktreeSnapshotReason,
  WorktreeSnapshotState,
  WorktreeState,
} from "@/types/host/git";
import { translate } from "@/i18n";
import type { WorktreeHandoffProgress } from "@/lib/worktree-handoff-milestone";
import { ftaiWorktree } from "@/services/rust/git.rust";
import { RustHostError } from "@/services/rust/rust-client";

export type {
  ManagedWorktree,
  WorktreeConversationCwdState,
  WorktreeCopyFailure,
  WorktreeCreateResult,
  WorktreeEligibility,
  WorktreeHandoffCheckout,
  WorktreeHandoffContext,
  WorktreeHandoffDirection,
  WorktreeHandoffIssue,
  WorktreeHandoffIssueCode,
  WorktreeHandoffPreflight,
  WorktreeHandoffRecovery,
  WorktreeHandoffResult,
  WorktreeHandoffRollback,
  WorktreeHandoffStage,
  WorktreeHandoffTarget,
  WorktreeHandoffTargets,
  WorktreeHandoffWorkspace,
} from "@/types/host/git";

export type { WorktreeHandoffProgress };

/** 会话 worktree 元数据中定位一个 worktree 所需的四元组 */
export interface WorktreeRef {
  projectPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
}

export interface WorktreeSnapshotRef extends WorktreeRef {
  worktreeId: string;
}

/** 宿主错误码 → i18n 文案。不在表里的（创建失败、git 与文件系统的失败）显示原始报错。 */
const HOST_TEXT_KEYS: Partial<Record<string, string>> = {
  "ftai-worktree/name-invalid": "worktree.backend.nameInvalid",
  "ftai-worktree/name-unavailable": "worktree.backend.nameUnavailable",
  "ftai-worktree/branch-invalid": "worktree.backend.branchInvalid",
  "ftai-worktree/branch-exists": "worktree.backend.branchExists",
  "ftai-worktree/local-state-branch-changed": "worktree.backend.localStateBranchChanged",
  "ftai-worktree/missing": "worktree.backend.missing",
  "ftai-worktree/not-managed": "worktree.backend.pathNotManaged",
  "ftai-worktree/dirty": "worktree.backend.dirty",
  "ftai-worktree/remove-failed": "worktree.backend.removeFailed",
  "ftai-worktree/branch-delete-failed": "worktree.backend.branchDeleteFailed",
  "ftai-worktree/repository-reachable": "worktree.backend.repoReachable",
  "ftai-worktree/cwd-invalid": "worktree.backend.cwdInvalid",
  "ftai-worktree/cwd-not-directory": "worktree.backend.cwdNotDirectory",
  "ftai-worktree/snapshot-invalid": "worktree.backend.snapshotInvalid",
  "ftai-worktree/snapshot-missing": "worktree.backend.snapshotMissing",
  "ftai-worktree/restore-target-exists": "worktree.backend.restoreTargetExists",
  "ftai-worktree/restore-target-mismatch": "worktree.backend.restoreTargetMismatch",
  "ftai-worktree/restore-branch-invalid": "worktree.backend.restoreBranchInvalid",
  "ftai-worktree/restore-branch-unavailable": "worktree.backend.restoreBranchUnavailable",
  "ftai-git/cwd-missing": "changes.git.backend.cwdMissing",
  "ftai-git/not-repository": "changes.git.backend.notRepository",
  "ftai-git/protected-cwd": "changes.git.backend.protectedCwd",
};

/**
 * 错误是否为「worktree 有未提交改动」。
 * 清理链路据此弹确认框而非直接报错。
 */
export function isWorktreeDirtyError(error: unknown): boolean {
  return error instanceof WorktreeError && error.code === "ftai-worktree/dirty";
}

/** 保留原始错误码的错误类型：调用方可按 code 分支处理，message 已本地化 */
export class WorktreeError extends Error {
  /** 未加“创建失败”等展示前缀的底层错误，失败里程碑据此展示原始原因。 */
  readonly detail: string;
  readonly stage?: WorktreeCreateStage | WorktreeHandoffStage;
  readonly worktreeName?: string;
  readonly path?: string;
  readonly issue?: WorktreeHandoffIssue;
  readonly rollback?: WorktreeHandoffRollback;
  constructor(
    readonly code: string,
    message: string,
    extra: {
      detail?: string;
      stage?: WorktreeCreateStage | WorktreeHandoffStage;
      worktreeName?: string;
      path?: string;
      issue?: WorktreeHandoffIssue;
      rollback?: WorktreeHandoffRollback;
    } = {},
  ) {
    super(message);
    this.name = "WorktreeError";
    this.detail = extra.detail ?? message;
    this.stage = extra.stage;
    this.worktreeName = extra.worktreeName;
    this.path = extra.path;
    this.issue = extra.issue;
    this.rollback = extra.rollback;
  }
}

/**
 * 宿主的失败转成 WorktreeError：有文案的按错误码本地化；创建失败、git 与文件系统的失败显示原始报错
 * （宿主断开等传输失败显示它自己的说明）。创建失败带上阶段与这次选定的目录名，界面据此让重试沿用同一个工作树身份。
 */
function hostError(failure: RustHostError): WorktreeError {
  // 宿主协议自己的失败（宿主关着、连接断开）不带 details
  const details = (failure.details ?? {}) as Partial<{ stage: WorktreeCreateStage; worktreeName: string | null; path: string; detail: string }>;
  const key = HOST_TEXT_KEYS[failure.code];
  const message = key ? translate(key) : details.detail || failure.message || translate("changes.git.operationFailed");
  return new WorktreeError(failure.code, message, { stage: details.stage, worktreeName: details.worktreeName ?? undefined, path: details.path });
}

async function translateHostErrors<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof RustHostError) throw hostError(error);
    throw error;
  }
}

/** 宿主只要定位快照的三项。 */
function snapshotQuery(ref: WorktreeSnapshotRef) {
  return { projectPath: ref.projectPath, worktreePath: ref.worktreePath, worktreeId: ref.worktreeId };
}

/**
 * 交接的失败转成 WorktreeError：`code` 是失败原因，界面由 worktree-handoff-presentation 按原因、阶段与问题码本地化；
 * `rollback` 说明 git 现场是否已回到交接前，调用方据此决定能否撤掉写前意图。
 */
function handoffError(failure: WorktreeHandoffFailure): WorktreeError {
  return new WorktreeError(failure.reason, failure.detail, {
    stage: failure.stage,
    path: failure.issue?.path ?? undefined,
    issue: failure.issue ?? undefined,
    rollback: failure.rollback,
  });
}

/** 交接接口的失败：交接自己的失败带原因（`ftai-worktree/handoff-failed`），其余按宿主的错误码。 */
function handoffFailure(error: unknown): unknown {
  if (!(error instanceof RustHostError)) return error;
  if (error.code === "ftai-worktree/handoff-failed") return handoffError(error.details as WorktreeHandoffFailure);
  return hostError(error);
}

async function callHandoff<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    throw handoffFailure(error);
  }
}

/** 宿主只要交接的会话事实；界面多余的字段不传。 */
function handoffContext(context: WorktreeHandoffContext): WorktreeHandoffContext {
  const { projectPath, managedWorktreePath, sourcePath, taskBranch, releaseBranch, releaseHead } = context;
  return { projectPath, managedWorktreePath, sourcePath, taskBranch, releaseBranch: releaseBranch ?? null, releaseHead: releaseHead ?? null };
}

export const worktreeService = {
  /** 创建 worktree：稳定目录 ID 始终由后端生成；Handoff 可另行指定任务分支名。 */
  async create(
    projectPath: string,
    baseBranch: string,
    includeLocalChanges = false,
    worktreeName?: string,
    branchName?: string,
  ): Promise<WorktreeCreateResult> {
    try {
      return await translateHostErrors(ftaiWorktree.create({ projectPath, baseBranch, includeLocalChanges, worktreeName, branchName }));
    } catch (error) {
      // 有文案的错误码原样抛出；创建失败等原始报错统一加"无法创建工作树"前缀
      if (!(error instanceof WorktreeError) || HOST_TEXT_KEYS[error.code]) throw error;
      throw new WorktreeError(error.code, translate("worktree.createFailed", { detail: error.message }), {
        detail: error.detail,
        stage: error.stage,
        worktreeName: error.worktreeName,
        path: error.path,
      });
    }
  },
  /** ignored 本地配置复制失败后的阶段重试；复用现有目录与分支，不创建第二个 worktree。 */
  retryCopy(ref: WorktreeRef): Promise<WorktreeCreateResult> {
    const { projectPath, worktreePath, branch, baseBranch } = ref;
    return translateHostErrors(ftaiWorktree.retryCopy({ projectPath, worktreePath, branch, baseBranch }));
  },
  /** 查询 worktree 现状（目录存在性/脏度/未合并提交数） */
  state(ref: WorktreeRef): Promise<WorktreeState> {
    const { projectPath, worktreePath, branch, baseBranch } = ref;
    return translateHostErrors(ftaiWorktree.state({ projectPath, worktreePath, branch, baseBranch }));
  },
  /** 持久化当前最终文件树（自动清理删除之前）。 */
  snapshot(ref: WorktreeSnapshotRef, reason: WorktreeSnapshotReason): Promise<WorktreeSnapshot> {
    const { projectPath, worktreePath, branch, worktreeId } = ref;
    return translateHostErrors(ftaiWorktree.snapshot({ projectPath, worktreePath, branch, worktreeId, reason }));
  },
  /** 查询目录与持久快照共同决定的生命周期状态。 */
  snapshotState(ref: WorktreeSnapshotRef): Promise<WorktreeSnapshotState> {
    return translateHostErrors(ftaiWorktree.snapshotState(snapshotQuery(ref)));
  },
  /** 实时检查 thread 的真实 cwd；目录存在与否是是否阻止发送的唯一依据。 */
  conversationCwdState(worktreePath: string, conversationCwd: string): Promise<WorktreeConversationCwdState> {
    return translateHostErrors(ftaiWorktree.conversationCwdState({ worktreePath, conversationCwd }));
  },
  /** worktree 本体仍可用但嵌套 cwd 丢失时，只安全补回该目录，返回会话工作目录。 */
  ensureConversationCwd(ref: WorktreeRef, conversationCwd: string): Promise<string> {
    const { projectPath, worktreePath, branch } = ref;
    return translateHostErrors(ftaiWorktree.ensureConversationCwd({ projectPath, worktreePath, branch, conversationCwd }));
  },
  /** 按“原 HEAD + 未提交改动”重建已归档清理的工作树；后端负责分支冲突隔离。 */
  restore(ref: WorktreeSnapshotRef, snapshotHeadCommit: string, conversationCwd: string): Promise<WorktreeRestoreResult> {
    const { projectPath, worktreePath, branch, worktreeId } = ref;
    return translateHostErrors(ftaiWorktree.restore({ projectPath, worktreePath, branch, worktreeId, snapshotHeadCommit, conversationCwd }));
  },
  /** 项目能否创建 worktree：判定与 create 的实际前置一致，用于提前标注不可选项目 */
  eligibility(projectPath: string): Promise<WorktreeEligibility> {
    return translateHostErrors(ftaiWorktree.eligibility(projectPath));
  },
  /** 删除 worktree 及分支；非 force 时有未提交改动抛 `ftai-worktree/dirty`，由调用方确认后重试 */
  remove(ref: WorktreeRef, force: boolean): Promise<void> {
    const { projectPath, worktreePath, branch } = ref;
    return translateHostErrors(ftaiWorktree.removeWorktree({ projectPath, worktreePath, branch, force }));
  },
  /** 列出应用托管的全部 worktree（设置页管理视图与配额清理用） */
  listManaged(): Promise<ManagedWorktree[]> {
    return translateHostErrors(ftaiWorktree.listManaged());
  },
  /** worktree 存放根目录（判断旧 cwd 是否为托管工作树）；即宿主的 `FTAI_HOST_HOME/worktrees`。 */
  root(): Promise<string> {
    return translateHostErrors(ftaiWorktree.root());
  },
  /**
   * 主仓库已不可达时直接删目录（不走 git，未提交改动无法保留）。
   * 仅供设置页那条「主仓库不可达」的条目使用——主仓库仍可达时后端会拒绝。
   */
  forceRemoveDir(worktreePath: string): Promise<void> {
    return translateHostErrors(ftaiWorktree.forceRemoveDir(worktreePath));
  },
  /** 当前工作区可以交接到的其他工作区；托管目录下只列会话自己的中枢。 */
  handoffTargets(context: WorktreeHandoffContext): Promise<WorktreeHandoffTargets> {
    return callHandoff(ftaiWorktree.handoffTargets(handoffContext(context)));
  },
  /** 交接的权威只读预检；不改分支、文件或 stash。 */
  handoffPreflight(params: WorktreeHandoffPreflightParams): Promise<WorktreeHandoffPreflight> {
    return callHandoff(ftaiWorktree.handoffPreflight({ ...handoffContext(params), targetPath: params.targetPath, direction: params.direction }));
  },
  /**
   * 执行一次交接，调用方必须先把会话的写前意图落盘再传它的 transactionId。各步骤的开始与完成经 `onProgress` 通知。
   * 与宿主的连接中途断开时，交接在宿主里照常做完而结果未知：抛出的不是 WorktreeError，调用方保留写前意图，交给恢复收敛。
   */
  async handoffExecute(
    params: WorktreeHandoffExecuteParams,
    onProgress?: (progress: WorktreeHandoffProgress) => void,
  ): Promise<WorktreeHandoffResult> {
    let outcome: { result: WorktreeHandoffResult } | { failure: WorktreeHandoffFailure } | undefined;
    try {
      await ftaiWorktree.handoffExecute({
        ...handoffContext(params),
        targetPath: params.targetPath,
        direction: params.direction,
        transactionId: params.transactionId,
      }, (frame) => {
        if (frame.kind === "progress") onProgress?.(frame);
        else if (frame.kind === "completed") outcome = { result: frame.result };
        else outcome = { failure: frame.failure };
      });
    } catch (error) {
      // 连接中途断开：结果未知，原样抛出（不是 WorktreeError）；宿主拒绝了这次请求的翻成 WorktreeError
      if (error instanceof RustHostError && error.code === "disconnected") throw error;
      throw handoffFailure(error);
    }
    if (outcome === undefined) throw new Error("worktree handoff stream ended without a result");
    if ("failure" in outcome) throw handoffError(outcome.failure);
    return outcome.result;
  },
  /** 按宿主的事务记录收敛一次中断的交接（启动时，或在阻塞卡上重试）。 */
  handoffRecover(transactionId: string): Promise<WorktreeHandoffRecovery> {
    return callHandoff(ftaiWorktree.handoffRecover(transactionId));
  },
  /** 会话的新绑定已经落盘：删除宿主的事务记录。 */
  async handoffAcknowledge(transactionId: string): Promise<void> {
    await callHandoff(ftaiWorktree.handoffAcknowledge(transactionId));
  },
  /** 启动收敛完成后，删除没有会话写前意图引用的事务记录。 */
  async handoffPrune(knownTransactionIds: string[]): Promise<void> {
    await callHandoff(ftaiWorktree.handoffPrune(knownTransactionIds));
  },
};

/**
 * 是否需要用户亲自处理：没有活跃对话在用，且主仓库不可达。
 *
 * 活跃对话正在用的工作树即使脏也不算——那是进行中的工作而非堆积；
 * 主仓库可达时无论是否有未提交改动都能先快照再自动回收，不用打扰用户。
 * 启动提示与设置页高亮共用这一判定，口径必须一致。
 */
export function worktreeNeedsAttention(
  item: ManagedWorktree,
  hasActiveSession: (path: string) => boolean,
): boolean {
  if (hasActiveSession(item.path)) return false;
  return !item.projectPath;
}

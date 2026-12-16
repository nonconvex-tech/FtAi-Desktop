import type {
  Session,
  WorktreeDisplacedCheckout,
  WorktreeHandoffDirection,
  WorktreeHandoffTransaction,
} from "../types"
import type { WorktreeHandoffPreflight, WorktreeHandoffWorkspace } from "@/types/host/git"
import {
  cwdWithin,
  isPathWithin,
  remapWorktreeCwd,
  resolveWorktreeSessionCwd,
  worktreeActiveWorkspace,
} from "./workspace.ts"

function sameWorkspacePath(left: string, right: string): boolean {
  return isPathWithin(left, right) && isPathWithin(right, left)
}

/**
 * 新发起的 Handoff 只允许以托管工作树为中枢：Managed → 任一 Local，或
 * 当前 Local → 已绑定 Managed。Local A → Local B 必须先回中枢，不能直达。
 */
export function worktreeHandoffDirection(
  session: Session,
  targetPath: string,
): WorktreeHandoffDirection | null {
  const worktree = session.worktree
  if (!worktree) return null
  const active = worktreeActiveWorkspace(session)
  if (sameWorkspacePath(activeWorkspacePath(session, worktree), targetPath)) return null
  if (active.kind === "managed") return "managedToLocal"
  return sameWorkspacePath(worktree.path, targetPath) ? "localToManaged" : null
}

/** backend 对重复检出的任务分支会把返回位置正规化为当前提交的 detached HEAD。 */
export function displacedCheckoutOf(
  workspace: WorktreeHandoffWorkspace,
  taskBranch: string,
): WorktreeDisplacedCheckout | null {
  if (workspace.branch === taskBranch && workspace.head) {
    return { kind: "detached", head: workspace.head }
  }
  if (workspace.branch) return { kind: "branch", branch: workspace.branch }
  if (workspace.head) return { kind: "detached", head: workspace.head }
  return null
}

function activeWorkspaceCwd(session: Session, sourcePath: string): string {
  const active = worktreeActiveWorkspace(session)
  if (active.kind === "managed") {
    return resolveWorktreeSessionCwd(session) ?? sourcePath
  }
  return cwdWithin(sourcePath, active.cwd, session.cwd)
}

function activeWorkspacePath(session: Session, worktree: NonNullable<Session["worktree"]>): string {
  const active = worktreeActiveWorkspace(session)
  return active.kind === "managed" ? worktree.path : active.path
}

/** 构造必须先于 Git 修改落盘的会话写前日志。 */
export function createWorktreeHandoffTransaction(input: {
  id: string
  milestoneMessageId: string
  session: Session
  preflight: WorktreeHandoffPreflight
  /** Local 返回中枢后应留下的分支/提交；由用户在弹窗中明确选择。 */
  releaseCheckout?: WorktreeDisplacedCheckout
  startedAt: number
}): WorktreeHandoffTransaction | null {
  const { session, preflight } = input
  const worktree = session.worktree
  const active = worktreeActiveWorkspace(session)
  if (!worktree || !preflight.ready) return null
  const direction = worktreeHandoffDirection(session, preflight.target.path)
  const displacedCheckout = displacedCheckoutOf(preflight.target, worktree.branch)
  if (!direction || !displacedCheckout) return null
  const sourcePath = activeWorkspacePath(session, worktree)
  return {
    id: input.id,
    direction,
    sourcePath,
    targetPath: preflight.target.path,
    targetCwd: remapWorktreeCwd(
      sourcePath,
      preflight.target.path,
      activeWorkspaceCwd(session, sourcePath),
    ),
    displacedCheckout,
    releaseCheckout: active.kind === "local"
      ? input.releaseCheckout ?? active.displacedCheckout
      : undefined,
    milestoneMessageId: input.milestoneMessageId,
    startedAt: input.startedAt,
  }
}

/** Git 后置条件确认后，把对话工作区身份切到目标；会话的 cwd 由下一轮回写。 */
export function finalizeWorktreeHandoff(
  session: Session,
  transaction: WorktreeHandoffTransaction,
  displacedCheckout = transaction.displacedCheckout,
): boolean {
  const worktree = session.worktree
  if (!worktree || worktree.handoff?.id !== transaction.id) return false
  if (transaction.direction === "localToManaged") {
    worktree.activeWorkspace = { kind: "managed" }
    worktree.cwd = transaction.targetCwd
  } else {
    worktree.activeWorkspace = {
      kind: "local",
      path: transaction.targetPath,
      cwd: transaction.targetCwd,
      displacedCheckout,
    }
  }
  delete worktree.handoff
  return true
}

export type WorktreeHandoffTopology = "source" | "target" | "indeterminate"

/** 后端日志缺失时只根据任务分支唯一占用位置判定；重复或两边都没有时拒绝猜测。 */
export function worktreeHandoffTopology(
  preflight: WorktreeHandoffPreflight,
  taskBranch: string,
): WorktreeHandoffTopology {
  // prunable 条目仍可能带旧 branch；目录不存在时不能把残留登记当成已完成事实。
  const sourceHasTask = preflight.source.exists && preflight.source.branch === taskBranch
  const targetHasTask = preflight.target.exists && preflight.target.branch === taskBranch
  if (sourceHasTask && !targetHasTask) return "source"
  if (!sourceHasTask && targetHasTask) return "target"
  return "indeterminate"
}

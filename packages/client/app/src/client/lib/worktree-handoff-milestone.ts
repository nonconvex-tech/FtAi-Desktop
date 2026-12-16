import type {
  WorktreeHandoffFailure,
  WorktreeHandoffMilestone,
  WorktreeHandoffMilestoneStage,
  WorktreeHandoffMilestoneWorkspace,
  WorktreeHandoffTransaction,
} from "../types/index.ts"
import type {
  WorktreeHandoffFrame,
  WorktreeHandoffPreflight,
  WorktreeHandoffResult,
  WorktreeHandoffWorkspace,
} from "@/types/host/git"

/** 交接执行中一个步骤的开始或完成（宿主 `handoffExecute` 流里的进度帧）。 */
export type WorktreeHandoffProgress = Extract<WorktreeHandoffFrame, { kind: "progress" }>

function milestoneWorkspace(workspace: WorktreeHandoffWorkspace): WorktreeHandoffMilestoneWorkspace {
  return {
    path: workspace.path,
    name: workspace.name,
    kind: workspace.isMain ? "main" : workspace.isManaged ? "managed" : "external",
    branch: workspace.branch ?? undefined,
    head: workspace.head ?? undefined,
  }
}

/** 写前日志与系统消息共用 transactionId，崩溃恢复只能更新这张原卡。 */
export function createWorktreeHandoffMilestone(
  transaction: Pick<WorktreeHandoffTransaction, "id" | "startedAt">,
  preflight: WorktreeHandoffPreflight,
): WorktreeHandoffMilestone {
  return {
    transactionId: transaction.id,
    source: milestoneWorkspace(preflight.source),
    target: milestoneWorkspace(preflight.target),
    taskBranch: preflight.source.branch ?? "",
    movedChanges: preflight.source.dirty === true,
    status: "running",
    currentStage: "preflight",
    completedStages: [],
    startedAt: transaction.startedAt,
    updatedAt: transaction.startedAt,
  }
}

/** 宿主每个阶段会发开始与完成两帧（只发给发起这次交接的调用）；集合去重保证重复事件幂等。 */
export function applyWorktreeHandoffProgress(
  milestone: WorktreeHandoffMilestone,
  progress: WorktreeHandoffProgress,
  updatedAt: number,
): WorktreeHandoffMilestone {
  const completedStages = progress.completed
    ? [...new Set([...milestone.completedStages, progress.stage])]
    : milestone.completedStages
  return {
    ...milestone,
    status: "running",
    currentStage: progress.stage,
    completedStages,
    movedChanges: progress.movedChanges ?? milestone.movedChanges,
    updatedAt,
  }
}

/** 全部阶段（按执行顺序）；用 Record 穷举，类型新增阶段而这里漏写会编译失败。 */
const ALL_STAGES = {
  preflight: true,
  captureSource: true,
  checkoutTarget: true,
  applyTarget: true,
  clearSource: true,
  releaseSource: true,
  verifyResult: true,
  commitSession: true,
} satisfies Record<WorktreeHandoffMilestoneStage, true>

export function completeWorktreeHandoffMilestone(
  milestone: WorktreeHandoffMilestone,
  result: Pick<WorktreeHandoffResult, "taskBranch" | "movedChanges">,
  completedAt: number,
): WorktreeHandoffMilestone {
  const allStages = Object.keys(ALL_STAGES) as WorktreeHandoffMilestoneStage[]
  return {
    ...milestone,
    // checkout 完成后，外部目标已经检出 taskBranch；里程碑必须保留选择时的
    // 名称、分支与 HEAD 快照，否则 B/C 会在完成后都被错误显示成任务分支。
    taskBranch: result.taskBranch,
    movedChanges: result.movedChanges,
    status: "completed",
    currentStage: "commitSession",
    completedStages: allStages,
    updatedAt: completedAt,
    completedAt,
    failure: undefined,
  }
}

export function failWorktreeHandoffMilestone(
  milestone: WorktreeHandoffMilestone,
  failure: WorktreeHandoffFailure,
  updatedAt: number,
  recovering: boolean,
): WorktreeHandoffMilestone {
  return {
    ...milestone,
    status: recovering ? "recovering" : "failed",
    updatedAt,
    failure,
  }
}

export function rollbackWorktreeHandoffMilestone(
  milestone: WorktreeHandoffMilestone,
  completedAt: number,
): WorktreeHandoffMilestone {
  return {
    ...milestone,
    status: "rolledBack",
    updatedAt: completedAt,
    completedAt,
    failure: undefined,
  }
}

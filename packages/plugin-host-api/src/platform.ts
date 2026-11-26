/**
 * 工作区登记、Goal、已安排的任务与压缩（0.12 的 `ctx.workspaceRegistry`、`ctx.goals`、`ctx.schedule`、`ctx.compaction`），名字与参数顺序
 * 照 0.12，与界面走同一条路径。形状变化见移植指南的对照表，共同的三点：
 *
 * - 全部是异步的（跨进程）；
 * - 0.12 收 agent 句柄的参数，这里收会话 id（`sessionId`），可以操作任意会话；
 * - 工作目录（`ctx.workingDirectory`）没有另包一层，类型在 generated.ts。
 * @module
 */
import type { CompactionResult, CompactionTrigger, GoalBlockReason, GoalChange, GoalCreateRequest, GoalEditRequest, GoalRef, GoalView, SessionActivity, Workspace } from './generated.ts'
import type { ScheduleCatalogEntry, ScheduleCreateRequest, ScheduleDeleteResult, ScheduleDeliveryHistoryRequest, ScheduleDeliveryHistoryResult, ScheduleRecord, ScheduleTaskRequest, ScheduleUpdateRequest, ScheduleUpdateResult } from './schedule-types.ts'

export type * from './schedule-types.ts'

/** 就是字符串：0.12 的品牌类型。 */
export type GoalId = string
/** 就是字符串：0.12 的品牌类型。 */
export type ScheduleId = string

/** 没有这个会话时报 `session/not-found` 的两个操作（同 0.12）。 */
export class WorkspaceUnknownSessionError extends Error {
  constructor(readonly sessionId: string, verb: 'archive' | 'pin', options?: ErrorOptions) {
    super(`cannot ${verb} session '${sessionId}': live sessions and session persistence hold no such session`, options)
    this.name = 'WorkspaceUnknownSessionError'
  }
}

/** 不带 `stopActivity` 归档时会话还有工作：什么都没写，`activity` 列出要先停下的（同 0.12）。 */
export class WorkspaceActiveSessionError extends Error {
  constructor(readonly sessionId: string, readonly activity: readonly SessionActivity[]) {
    super(`cannot archive session '${sessionId}': the session is active (${activity.map((entry) => entry.kind).join(', ')})`)
    this.name = 'WorkspaceActiveSessionError'
  }
}

/** 置顶已归档的会话（同 0.12）：置顶与归档互斥。 */
export class WorkspaceArchivedSessionPinError extends Error {
  constructor(readonly sessionId: string, options?: ErrorOptions) {
    super(`cannot pin session '${sessionId}': the session is archived`, options)
    this.name = 'WorkspaceArchivedSessionPinError'
  }
}

/** 排序时工作区或锚点不在登记里（同 0.12）。 */
export class WorkspaceOrderInvalidError extends Error {
  constructor(readonly workspaceId: string, options?: ErrorOptions) {
    super(`cannot reorder unknown workspace '${workspaceId}'`, options)
    this.name = 'WorkspaceOrderInvalidError'
  }
}

export interface ArchiveSessionOptions {
  /** 先写归档，再请各方停下这个会话的工作（`workspace/session-stop`）；不带时会话有工作就拒绝。 */
  readonly stopActivity?: boolean
}

/** 工作区登记。工作区是读到那一刻的数据，不是 0.12 的活对象。 */
export interface WorkspaceRegistry {
  /**
   * 为已有的目录登记工作区，或取回已登记的同一目录（按真实路径）。
   * @param title 只在新建时用，不给时取目录名。
   */
  create(path: string, title?: string): Promise<Workspace>
  get(id: string): Promise<Workspace | undefined>
  /** 按显示顺序。 */
  list(): Promise<Workspace[]>
  /** 撤销登记，目录与会话日志都不动；不认识的 id 返回 false。 */
  delete(id: string): Promise<boolean>
  /**
   * 在显示顺序里移动：给了锚点就放到它前面，不给就放到最后。
   * @returns 整个顺序。
   * @throws {WorkspaceOrderInvalidError} 没有这个工作区或锚点。
   */
  insertBefore(id: string, before?: string): Promise<readonly string[]>
  /**
   * 归档，同时取消置顶。已归档的直接返回。
   * @throws {WorkspaceActiveSessionError} 不带 `stopActivity` 而会话有工作。
   * @throws {WorkspaceUnknownSessionError} 没有这个会话。
   */
  archiveSession(sessionId: string, options?: ArchiveSessionOptions): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  /**
   * 置顶，排到最前。已置顶的直接返回。
   * @throws {WorkspaceArchivedSessionPinError} 会话已归档。
   * @throws {WorkspaceUnknownSessionError} 没有这个会话。
   */
  pinSession(sessionId: string): Promise<void>
  unpinSession(sessionId: string): Promise<void>
  /** 按真实路径找工作区，不写登记。路径不存在时报错，目录没有登记时为 undefined。 */
  resolveByPath(path: string): Promise<Workspace | undefined>
  /** 归档集，按归档的先后（0.12 是同步的属性）。 */
  archivedSessionIds(): Promise<readonly string[]>
  /** 置顶集，最近置顶的在前（0.12 是同步的属性）。 */
  pinnedSessionIds(): Promise<readonly string[]>
}

export const GOAL_ERROR_CODES = [
  'GOAL_AGENT_NOT_LIVE', 'GOAL_NOT_FOUND', 'GOAL_ALREADY_EXISTS', 'GOAL_STALE_REVISION', 'GOAL_INVALID_OBJECTIVE', 'GOAL_INVALID_MAX_ROUNDS',
  'GOAL_INVALID_BLOCK_REASON', 'GOAL_INVALID_EDIT', 'GOAL_INVALID_TRANSITION',
] as const

export type GoalErrorCode = typeof GOAL_ERROR_CODES[number]

/** 读写 Goal 被拒绝（同 0.12）。日志里的 Goal 记录不合规则、会话写不了时是普通的 Error。 */
export class GoalError extends Error {
  constructor(message: string, readonly code: GoalErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'GoalError'
  }
}

/** 变更的种类（0.12 的 `GoalOperation`）。 */
export type GoalOperation = GoalChange['operation']

/** 会话的 Goal。写操作按 id 与修订号比较并交换，过期的修订报 `GOAL_STALE_REVISION`。 */
export interface GoalService {
  /** 当前的 Goal；没有 Goal 或没有这个会话时为 undefined。 */
  get(sessionId: string): Promise<GoalView | undefined>
  /** 创建并激活，会话空闲时随即开始第一轮（同界面）。不给 `maxGoalRounds` 时上限是 256 轮。子 agent 的会话拒绝。 */
  create(sessionId: string, request: GoalCreateRequest): Promise<GoalView>
  /** 改目标和（或）轮数上限，阶段不变。 */
  edit(sessionId: string, ref: GoalRef, request: GoalEditRequest): Promise<GoalView>
  /** 暂停并解除激活，停下正在跑的这一轮（同界面；0.12 的服务不停，由调用方停）。 */
  pause(sessionId: string, ref: GoalRef): Promise<GoalView>
  /** 继续暂停或受阻的 Goal，或重新激活进行中但未激活的，会话空闲时随即开始下一轮。 */
  resume(sessionId: string, ref: GoalRef): Promise<GoalView>
  complete(sessionId: string, ref: GoalRef): Promise<GoalView>
  block(sessionId: string, ref: GoalRef, reason: GoalBlockReason): Promise<GoalView>
  /** 清除，留下标记。返回的修订号比清除的那个大一。 */
  clear(sessionId: string, ref: GoalRef): Promise<GoalRef>
  /** 只解除激活，不改阶段与修订，排着的一轮撤下。没有当前的 Goal 时为 undefined。 */
  disarm(sessionId: string): Promise<GoalView | undefined>
}

export const SCHEDULE_INPUT_ERROR_CODES = [
  'invalid_prompt', 'invalid_selector', 'invalid_rule', 'invalid_time_zone', 'not_future', 'time_out_of_range', 'frequency_too_high', 'subagent_session',
] as const

export type ScheduleInputErrorCode = typeof SCHEDULE_INPUT_ERROR_CODES[number]

/** 任务的规则或目标会话不合规（同 0.12）。 */
export class ScheduleInputError extends Error {
  constructor(readonly code: ScheduleInputErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ScheduleInputError'
  }
}

/** 删除的请求（0.12 的 `ScheduleDeleteRequest`）。 */
export type ScheduleDeleteRequest = ScheduleTaskRequest

/** 已安排的任务：宿主级的，可以往任意会话排，都不打开会话。 */
export interface ScheduleService {
  /**
   * 建一个绑定到会话的任务。
   * @throws {ScheduleInputError} 规则不合规，或会话是子 agent 的（投递永远到不了）。
   */
  create(sessionId: string, request: ScheduleCreateRequest, signal?: AbortSignal): Promise<ScheduleRecord>
  /** 会话里进行中的任务，按存储顺序。 */
  list(request: { readonly sessionId: string }): Promise<ScheduleRecord[]>
  /** 全部会话的任务（各种状态，比 0.12 多 `paused`），按下一次的时刻、再按 id 排序。 */
  catalog(): Promise<ScheduleCatalogEntry[]>
  /** 发送记录的一页，从新到旧；找不到任务或游标时是带 `code` 的结果。 */
  history(request: ScheduleDeliveryHistoryRequest): Promise<ScheduleDeliveryHistoryResult>
  /** 删除一个任务，已经排进会话的消息不动；找不到时 `deleted` 为 false。 */
  delete(request: ScheduleDeleteRequest, signal?: AbortSignal): Promise<ScheduleDeleteResult>
  /** 先核对再修改；不合规、找不到或冲突时是不改动的结果，不抛错。 */
  update(request: ScheduleUpdateRequest, signal?: AbortSignal): Promise<ScheduleUpdateResult>
}

export const MANUAL_COMPACTION_ERROR_CODES = ['busy', 'cancelled', 'changed', 'summary', 'commit', 'persistence'] as const

export type ManualCompactionErrorCode = typeof MANUAL_COMPACTION_ERROR_CODES[number]

/** 压缩没做成（同 0.12）。宿主记事件时同步落盘，不会有 `persistence`。 */
export class ManualCompactionError extends Error {
  constructor(readonly code: ManualCompactionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ManualCompactionError'
  }
}

/** 上下文压缩。`signal` 中止时抛它的原因；已经开始的压缩收到取消，在日志里照常收尾。 */
export interface CompactionService {
  /**
   * 会话空闲时压缩一次，阈值以下也压。期间的发送排进队列，结束后接着跑。
   * @param sourceCommandId 记进压缩事件；这里不写命令事件。
   * @returns 没有可压的历史时为 null。
   * @throws {ManualCompactionError} 会话不空闲是 `busy`。
   */
  compactNow(sessionId: string, signal?: AbortSignal, sourceCommandId?: string): Promise<CompactionResult | null>
  /**
   * 按触发原因判断要不要压缩。真的要摘要时要在进行中的一轮里（如 `agent/pre-step` 的监听者），否则以 `summary` 失败。
   * @returns 没有压缩时为 null。
   */
  compactIfNeeded(sessionId: string, trigger: CompactionTrigger, signal?: AbortSignal): Promise<CompactionResult | null>
}

declare module 'cordis' {
  interface Context {
    workspaceRegistry: WorkspaceRegistry
    goals: GoalService
    schedule: ScheduleService
    compaction: CompactionService
  }
}

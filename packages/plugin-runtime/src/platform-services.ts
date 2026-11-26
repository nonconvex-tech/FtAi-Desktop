/**
 * SDK 另包一层的工作区登记、Goal、已安排的任务与压缩（接口在 `@ftai/plugin-host-api` 的 platform.ts）在插件进程里的实现，经 `HostPort`
 * 调用扩展点表里的同名服务。只翻译：错误码翻成 0.12 同名的错误类，null 翻成 undefined，宿主协议自己的失败（宿主断开、服务撤销）原样抛出。
 *
 * 方法写在原型上：cordis 经服务访问时 `this.ctx` 是调用者的上下文，调用据此记在调用方插件名下（同 services.ts）。
 * @module
 */
import { Service, type Context } from 'cordis'
import {
  GOAL_ERROR_CODES, GoalError, MANUAL_COMPACTION_ERROR_CODES, ManualCompactionError, SCHEDULE_INPUT_ERROR_CODES, ScheduleInputError,
  WorkspaceActiveSessionError, WorkspaceArchivedSessionPinError, WorkspaceOrderInvalidError, WorkspaceUnknownSessionError,
  type ArchiveSessionOptions, type CompactionResult, type CompactionService, type CompactionTrigger, type GoalBlockReason,
  type GoalCreateRequest, type GoalEditRequest, type GoalErrorCode, type GoalRef, type GoalService, type GoalView,
  type ManualCompactionErrorCode, type ScheduleCatalogEntry, type ScheduleCreateRequest, type ScheduleDeleteRequest,
  type ScheduleDeleteResult, type ScheduleDeliveryHistoryRequest, type ScheduleDeliveryHistoryResult, type ScheduleInputErrorCode,
  type ScheduleRecord, type ScheduleService, type ScheduleUpdateRequest, type ScheduleUpdateResult, type SessionActivity,
  type Workspace, type WorkspaceRegistry,
} from '@ftai/plugin-host-api'
import { codeOf, messageOf, read, settle } from './host-services.js'
import type { HostPort } from './services.js'

type ServiceClass = new (ctx: Context) => Service

const goalError = (code: string, error: unknown): Error | undefined =>
  (GOAL_ERROR_CODES as readonly string[]).includes(code) ? new GoalError(messageOf(error), code as GoalErrorCode, { cause: error }) : undefined

const scheduleError = (code: string, error: unknown): Error | undefined =>
  (SCHEDULE_INPUT_ERROR_CODES as readonly string[]).includes(code) ? new ScheduleInputError(code as ScheduleInputErrorCode, messageOf(error), { cause: error }) : undefined

const COMPACTION_PREFIX = 'compaction/'

const compactionError = (code: string, error: unknown): Error | undefined => {
  const kind = code.startsWith(COMPACTION_PREFIX) ? code.slice(COMPACTION_PREFIX.length) : undefined
  return kind !== undefined && (MANUAL_COMPACTION_ERROR_CODES as readonly string[]).includes(kind)
    ? new ManualCompactionError(kind as ManualCompactionErrorCode, messageOf(error), { cause: error })
    : undefined
}

const noTranslation = (): undefined => undefined

/**
 * 会写的调用：`signal` 中止时宿主丢掉还在排队的调用，这边抛 `signal.reason`；已经写成的照常给出结果（同 0.12：中止不回滚进行中的写入）。
 */
async function write<T>(signal: AbortSignal | undefined, call: (signal: AbortSignal | undefined) => Promise<unknown>, translate: (code: string, error: unknown) => Error | undefined): Promise<T> {
  signal?.throwIfAborted()
  try {
    return await settle<T>(call(signal), translate)
  } catch (error) {
    if (signal?.aborted === true && codeOf(error) === 'cancelled') throw signal.reason
    throw error
  }
}

export function workspaceRegistryService(host: HostPort): ServiceClass {
  return class Registry extends Service implements WorkspaceRegistry {
    constructor(ctx: Context) {
      super(ctx, 'workspaceRegistry')
    }

    private call(method: string, args: unknown[], translate: (code: string, error: unknown) => Error | undefined = noTranslation): Promise<unknown> {
      return settle(host.call('workspaceRegistry', method, args, host.pluginOf(this.ctx)), translate)
    }

    async create(path: string, title?: string): Promise<Workspace> {
      return await this.call('create', [path, title ?? null]) as Workspace
    }

    async get(id: string): Promise<Workspace | undefined> {
      return (await this.call('get', [id]) as Workspace | null) ?? undefined
    }

    async list(): Promise<Workspace[]> {
      return await this.call('list', []) as Workspace[]
    }

    async delete(id: string): Promise<boolean> {
      return await this.call('delete', [id]) as boolean
    }

    async insertBefore(id: string, before?: string): Promise<readonly string[]> {
      // 没有的那个 id 就是说明（扩展点表的约定）
      return await this.call('insertBefore', [id, before ?? null], (code, error) => (code === 'workspace/order-invalid' ? new WorkspaceOrderInvalidError(messageOf(error), { cause: error }) : undefined)) as readonly string[]
    }

    async archiveSession(sessionId: string, options: ArchiveSessionOptions = {}): Promise<void> {
      const activity = await this.call('archiveSession', [sessionId, options.stopActivity === true], (code, error) => (code === 'session/not-found' ? new WorkspaceUnknownSessionError(sessionId, 'archive', { cause: error }) : undefined)) as SessionActivity[]
      if (activity.length > 0) throw new WorkspaceActiveSessionError(sessionId, activity)
    }

    async unarchiveSession(sessionId: string): Promise<void> {
      await this.call('unarchiveSession', [sessionId])
    }

    async pinSession(sessionId: string): Promise<void> {
      await this.call('pinSession', [sessionId], (code, error) => {
        if (code === 'workspace/session-archived') return new WorkspaceArchivedSessionPinError(sessionId, { cause: error })
        return code === 'session/not-found' ? new WorkspaceUnknownSessionError(sessionId, 'pin', { cause: error }) : undefined
      })
    }

    async unpinSession(sessionId: string): Promise<void> {
      await this.call('unpinSession', [sessionId])
    }

    async resolveByPath(path: string): Promise<Workspace | undefined> {
      return (await this.call('resolveByPath', [path]) as Workspace | null) ?? undefined
    }

    async archivedSessionIds(): Promise<readonly string[]> {
      return await this.call('archivedSessionIds', []) as readonly string[]
    }

    async pinnedSessionIds(): Promise<readonly string[]> {
      return await this.call('pinnedSessionIds', []) as readonly string[]
    }
  }
}

export function goalsService(host: HostPort): ServiceClass {
  return class Goals extends Service implements GoalService {
    constructor(ctx: Context) {
      super(ctx, 'goals')
    }

    private call<T>(method: string, args: unknown[]): Promise<T> {
      return settle<T>(host.call('goals', method, args, host.pluginOf(this.ctx)), goalError)
    }

    async get(sessionId: string): Promise<GoalView | undefined> {
      return (await this.call<GoalView | null>('get', [sessionId])) ?? undefined
    }

    create(sessionId: string, request: GoalCreateRequest): Promise<GoalView> {
      return this.call('create', [sessionId, request])
    }

    edit(sessionId: string, ref: GoalRef, request: GoalEditRequest): Promise<GoalView> {
      return this.call('edit', [sessionId, ref, request])
    }

    pause(sessionId: string, ref: GoalRef): Promise<GoalView> {
      return this.call('pause', [sessionId, ref])
    }

    resume(sessionId: string, ref: GoalRef): Promise<GoalView> {
      return this.call('resume', [sessionId, ref])
    }

    complete(sessionId: string, ref: GoalRef): Promise<GoalView> {
      return this.call('complete', [sessionId, ref])
    }

    block(sessionId: string, ref: GoalRef, reason: GoalBlockReason): Promise<GoalView> {
      return this.call('block', [sessionId, ref, reason])
    }

    clear(sessionId: string, ref: GoalRef): Promise<GoalRef> {
      return this.call('clear', [sessionId, ref])
    }

    async disarm(sessionId: string): Promise<GoalView | undefined> {
      return (await this.call<GoalView | null>('disarm', [sessionId])) ?? undefined
    }
  }
}

export function scheduleService(host: HostPort): ServiceClass {
  return class Schedule extends Service implements ScheduleService {
    constructor(ctx: Context) {
      super(ctx, 'schedule')
    }

    create(sessionId: string, request: ScheduleCreateRequest, signal?: AbortSignal): Promise<ScheduleRecord> {
      return write(signal, (cancel) => host.call('schedule', 'create', [sessionId, request], host.pluginOf(this.ctx), cancel), scheduleError)
    }

    list(request: { readonly sessionId: string }): Promise<ScheduleRecord[]> {
      return settle(host.call('schedule', 'list', [request.sessionId], host.pluginOf(this.ctx)), scheduleError)
    }

    catalog(): Promise<ScheduleCatalogEntry[]> {
      return settle(host.call('schedule', 'catalog', [], host.pluginOf(this.ctx)), scheduleError)
    }

    history(request: ScheduleDeliveryHistoryRequest): Promise<ScheduleDeliveryHistoryResult> {
      return settle(host.call('schedule', 'history', [request], host.pluginOf(this.ctx)), scheduleError)
    }

    delete(request: ScheduleDeleteRequest, signal?: AbortSignal): Promise<ScheduleDeleteResult> {
      return write(signal, (cancel) => host.call('schedule', 'delete', [request], host.pluginOf(this.ctx), cancel), scheduleError)
    }

    update(request: ScheduleUpdateRequest, signal?: AbortSignal): Promise<ScheduleUpdateResult> {
      return write(signal, (cancel) => host.call('schedule', 'update', [request], host.pluginOf(this.ctx), cancel), scheduleError)
    }
  }
}

export function compactionService(host: HostPort): ServiceClass {
  return class Compaction extends Service implements CompactionService {
    constructor(ctx: Context) {
      super(ctx, 'compaction')
    }

    compactNow(sessionId: string, signal?: AbortSignal, sourceCommandId?: string): Promise<CompactionResult | null> {
      return read(signal, (cancel) => host.call('compaction', 'compactNow', [sessionId, sourceCommandId ?? null], host.pluginOf(this.ctx), cancel), compactionError)
    }

    compactIfNeeded(sessionId: string, trigger: CompactionTrigger, signal?: AbortSignal): Promise<CompactionResult | null> {
      return read(signal, (cancel) => host.call('compaction', 'compactIfNeeded', [sessionId, trigger], host.pluginOf(this.ctx), cancel), compactionError)
    }
  }
}

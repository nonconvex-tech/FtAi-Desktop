/**
 * `ctx.sessionProjections`（接口在 `@ftai/plugin-host-api` 的 sessions.ts，同 0.12 的 `session-projection`）：reducer 在插件进程里运行，第一次用到一个会话时
 * 向宿主要事件整批折叠，之后跟随 `session/event`。一个会话只有一个游标，全部单元同步推进，所以一次读出的各单元来自同一个游标。检查点是内存里
 * 算出来的值，宿主不托管：跨重启由插件自己存。
 */
import { Service, type Context } from 'cordis'
import type {
  ProjectionChangeListener,
  ProjectionCheckpoint,
  ProjectionCheckpointRow,
  ProjectionDefinition,
  ProjectionSnapshot,
  SessionEvent,
  SessionHandle,
  SessionHeader,
  SessionProjectionsService,
  TurnBoundaryProjection,
} from '@ftai/plugin-host-api'

interface Folded {
  /** 折叠到的最后一个事件。 */
  cursor: number
  states: Map<string, unknown>
  /** reducer 抛过错的单元：读它时抛这个错，其余单元照常（同 0.12 每个单元各自推进）。 */
  broken: Map<string, unknown>
  /** 每个单元上一次算出的视图，变了才通知（0.12 的 raw view 比较）。 */
  views: Map<string, unknown>
  /** 等折叠追上某个 seq 的调用（「读到自己的写入」）。 */
  waiters: { seq: number; resolve: () => void }[]
}

type Definition = ProjectionDefinition<string, unknown>

/** 对宿主的访问，由 runner 提供。 */
export interface ProjectionPort {
  /** 会话的事件，`toSeq`（含）之前；不给时是全部。 */
  events(sessionId: string, fromSeq?: number, toSeq?: number): Promise<readonly SessionEvent[]>
  /** 监听 `session/event`，排在别的监听者前面。 */
  follow(listener: (session: SessionHandle, event: SessionEvent) => void): void
}

/** 0.12 的 Agent 回路提供的单元，插件常用它判断这一轮开着没有、第几轮。 */
const TURN_BOUNDARY: ProjectionDefinition<'turnBoundary', TurnBoundaryProjection> = {
  key: 'turnBoundary',
  stateVersion: 2,
  init: () => ({ openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 }),
  apply(state, event) {
    switch (event.type) {
      case 'turn/start': return { ...state, openTurnStartSeq: event.seq, lastTurn: event.data.turn }
      case 'turn/end': return { ...state, openTurnStartSeq: null }
      case 'step/start': return { ...state, lastStepStartSeq: event.seq, lastStepBoundary: { kind: 'start', seq: event.seq } }
      case 'step/end': return { ...state, lastStepBoundary: { kind: 'end', seq: event.seq } }
      default: return state
    }
  },
}

/** 按 schema 校验：zod 式的 `parse`，或 standard schema；没有 schema 时原样。 */
function parsed<T>(schema: unknown, value: unknown): T {
  const candidate = schema as { parse?: (value: unknown) => T; '~standard'?: { validate(value: unknown): { value?: T; issues?: unknown } } } | undefined | null
  if (typeof candidate?.parse === 'function') return candidate.parse(value)
  const standard = candidate?.['~standard']
  if (standard === undefined) return value as T
  const result = standard.validate(value)
  if (result instanceof Promise) throw new Error('session projection schemas must validate synchronously')
  if (result.issues !== undefined) throw new Error(`session projection schema rejected the value: ${JSON.stringify(result.issues)}`)
  return result.value as T
}

/** 继承来的事件数：最后一个继承标记之前的事件（同宿主读会话时算的）。 */
function inheritedEventCount(events: readonly SessionEvent[]): number {
  return Math.max(events.findLastIndex((event) => event.type === 'session/end-seed' && (event.data as { inherited?: boolean } | undefined)?.inherited === true), 0)
}

export class ProjectionRuntime {
  private readonly registrations = new Map<string, { definition: Definition; refs: number }>([
    [TURN_BOUNDARY.key, { definition: TURN_BOUNDARY as unknown as Definition, refs: 1 }],
  ])
  private readonly folded = new Map<string, Promise<Folded>>()
  /** 已经折好的（`cachedSnapshot` 同步读）。 */
  private readonly resolved = new Map<string, Folded>()
  private readonly listeners = new Set<ProjectionChangeListener>()
  private following = false

  constructor(private readonly port: ProjectionPort) {}

  /** 新的定义或定义撤销：折过的都作废。等它们的写入不再等（这份折叠不会再收到事件）。 */
  private reset(): void {
    for (const state of this.resolved.values()) ProjectionRuntime.release(state)
    this.folded.clear()
    this.resolved.clear()
  }

  private static release(state: Folded): void {
    for (const waiter of state.waiters.splice(0)) waiter.resolve()
  }

  register(definition: Definition): () => void {
    const { key, stateVersion } = definition
    if (!Number.isSafeInteger(stateVersion) || stateVersion < 0) throw new Error(`session projection ${JSON.stringify(key)} stateVersion must be a non-negative integer`)
    const existing = this.registrations.get(key)
    if (existing !== undefined && existing.definition.stateVersion !== stateVersion) {
      throw new Error(`session projection key ${JSON.stringify(key)} is already registered at stateVersion ${existing.definition.stateVersion}`)
    }
    // 同一个 key 的注册共用一个单元并计数，最后一个撤销时才没了（同 0.12）
    if (existing === undefined) {
      this.registrations.set(key, { definition, refs: 1 })
      this.reset()
    } else {
      existing.refs += 1
    }
    this.follow()
    return () => {
      const live = this.registrations.get(key)
      if (live === undefined) return
      live.refs -= 1
      if (live.refs === 0) {
        this.registrations.delete(key)
        this.reset()
      }
    }
  }

  onChanged(listener: ProjectionChangeListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private follow(): void {
    if (this.following) return
    this.following = true
    this.port.follow((session, event) => {
      let fold = this.folded.get(session.id)
      // 有订阅时每个会话都要跟：先折到这个事件之前，这个事件走实时的路才会通知
      if (fold === undefined && this.listeners.size > 0) fold = this.foldOf(session, event.seq - 1)
      if (fold !== undefined) void fold.then((state) => { this.applyEvent(state, event, session) }, () => {})
    })
  }

  private applyEvent(fold: Folded, event: SessionEvent, live?: SessionHandle): void {
    if (event.seq <= fold.cursor) return
    for (const [key, { definition }] of this.registrations) {
      // 一个单元的 reducer 抛错只坏它自己：记为坏、读它时抛错，游标照常前进，别的单元与等待者不受牵连
      if (fold.broken.has(key)) continue
      const previous = fold.states.get(key)
      let next: unknown
      try {
        next = definition.apply(previous, event)
      } catch (error) {
        fold.broken.set(key, error)
        console.error(`[plugin-runtime] session projection ${JSON.stringify(key)} failed on seq ${event.seq}:`, error)
        continue
      }
      fold.states.set(key, next)
      // 整批回放不通知：新挂载的插件不该收到整段历史。状态没变（同一个引用）时什么都不用算
      if (live === undefined || definition.wire === undefined || Object.is(previous, next)) continue
      if (this.listeners.size === 0) {
        fold.views.delete(key)
        continue
      }
      const view = definition.wire.view(next)
      const last = fold.views.get(key)
      fold.views.set(key, view)
      if (Object.is(last, view)) continue
      const value = parsed(definition.wire.viewSchema, view)
      for (const listener of this.listeners) {
        try {
          listener(live, key, value, event.seq)
        } catch (error) {
          console.error('[plugin-runtime] session projection listener failed:', error)
        }
      }
    }
    fold.cursor = event.seq
    fold.waiters = fold.waiters.filter((waiter) => {
      if (waiter.seq > fold.cursor) return true
      waiter.resolve()
      return false
    })
  }

  /** 第一次用到一个会话：向宿主要事件整批折叠。之后由 session/event 跟随。 */
  private foldOf(session: SessionHandle, toSeq?: number): Promise<Folded> {
    let fold = this.folded.get(session.id)
    if (fold === undefined) {
      // 只读内置单元的进程也要跟随；不读时普通对话没有这份跨进程开销。先挂监听再取事件，两者之间不丢事件
      this.follow()
      // 跟着第一个事件折时它之前什么都没有
      const events = toSeq !== undefined && toSeq < 0 ? Promise.resolve([]) : this.port.events(session.id, undefined, toSeq)
      fold = events.then((events) => {
        const state: Folded = { cursor: -1, states: new Map(), broken: new Map(), views: new Map(), waiters: [] }
        const inherited = inheritedEventCount(events)
        for (const [key, { definition }] of this.registrations) state.states.set(key, definition.init(session.header, inherited))
        for (const event of events) this.applyEvent(state, event)
        // 折的时候定义变了的话这一份已经被丢掉，不再记
        if (this.folded.get(session.id) === fold) this.resolved.set(session.id, state)
        return state
      })
      this.folded.set(session.id, fold)
      fold.catch(() => { if (this.folded.get(session.id) === fold) this.folded.delete(session.id) })
    }
    return fold
  }

  /** 本进程在跟随这个会话时，等折叠追上这条写入。 */
  async settled(sessionId: string, seq: number): Promise<void> {
    const fold = this.folded.get(sessionId)
    if (fold === undefined) return
    const state = await fold
    if (state.cursor < seq) await new Promise<void>((resolve) => { state.waiters.push({ seq, resolve }) })
  }

  /** 会话卸下：回收它的折叠。再用到它时从日志重新折叠。 */
  forget(sessionId: string): void {
    void this.folded.get(sessionId)?.then(ProjectionRuntime.release, () => {})
    this.folded.delete(sessionId)
    this.resolved.delete(sessionId)
  }

  /** 同一个游标上的视图。 */
  private views(fold: Folded, keys: readonly string[] | undefined): Record<string, unknown> {
    const values: Record<string, unknown> = {}
    for (const [key, { definition }] of this.registrations) {
      if (definition.wire === undefined || (keys !== undefined && !keys.includes(key))) continue
      if (fold.broken.has(key)) throw fold.broken.get(key)
      values[key] = parsed(definition.wire.viewSchema, definition.wire.view(fold.states.get(key)))
    }
    return values
  }

  /** 折叠追上宿主已落盘的事件：`session/event` 是另起任务分发的，读的时候可能还在路上（0.12 同步读到的总是最新的）。跟随到的再来时按游标跳过。 */
  private async current(session: SessionHandle): Promise<Folded> {
    const fold = await this.foldOf(session)
    for (const event of await this.port.events(session.id, fold.cursor + 1)) this.applyEvent(fold, event, session)
    return fold
  }

  async stateOf(session: SessionHandle, key: string): Promise<unknown> {
    const fold = await this.current(session)
    if (fold.broken.has(key)) throw fold.broken.get(key)
    return fold.states.get(key)
  }

  async snapshot(session: SessionHandle, keys?: readonly string[]): Promise<ProjectionSnapshot> {
    const fold = await this.current(session)
    // await 之后同步读完：游标与各单元的值在一个时刻上
    return { asOfSeq: fold.cursor, values: this.views(fold, keys) }
  }

  cachedSnapshot(session: SessionHandle, keys?: readonly string[]): ProjectionSnapshot | undefined {
    const fold = this.resolved.get(session.id)
    if (fold === undefined) return undefined
    const values = this.views(fold, keys)
    return Object.keys(values).length === 0 ? undefined : { asOfSeq: fold.cursor, values }
  }

  async checkpoint(session: SessionHandle): Promise<ProjectionCheckpoint> {
    const fold = await this.current(session)
    const rows: Record<string, ProjectionCheckpointRow> = {}
    for (const [key, { definition }] of this.registrations) {
      if (fold.broken.has(key)) throw fold.broken.get(key)
      rows[key] = { ver: definition.stateVersion, seq: fold.cursor, val: structuredClone(fold.states.get(key)) }
    }
    return rows
  }

  /** 比最低的可用水位再低一个：读到的尾部才能证明日志还有那么长（日志被截短时 `restore` 发现得了）。 */
  restoreFloor(checkpoint: ProjectionCheckpoint): number | undefined {
    let floor: number | undefined
    for (const [key, { definition }] of this.registrations) {
      const row = checkpoint[key]
      const need = row !== undefined && row.ver === definition.stateVersion ? Math.max(row.seq + 1, 0) : 0
      floor = floor === undefined ? need : Math.min(floor, need)
    }
    return floor === undefined ? undefined : Math.max(floor - 1, 0)
  }

  viewCheckpoint(checkpoint: ProjectionCheckpoint, keys?: readonly string[]): Record<string, unknown> {
    const values: Record<string, unknown> = {}
    for (const [key, { definition }] of this.registrations) {
      if (definition.wire === undefined || (keys !== undefined && !keys.includes(key))) continue
      const row = checkpoint[key]
      if (row === undefined || row.ver !== definition.stateVersion) continue
      let state: unknown
      try {
        state = parsed(definition.stateSchema, row.val)
      } catch {
        continue
      }
      values[key] = parsed(definition.wire.viewSchema, definition.wire.view(state))
    }
    return values
  }

  restore(checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: number, header: SessionHeader, inherited: number): { snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint } {
    const beforeBase = baseSeq - 1
    const endSeq = events.at(-1)?.seq ?? beforeBase
    const values: Record<string, unknown> = {}
    const refreshed: Record<string, ProjectionCheckpointRow> = {}
    for (const [key, { definition }] of this.registrations) {
      const row = checkpoint[key]
      const usable = row !== undefined && row.ver === definition.stateVersion && row.seq >= beforeBase && row.seq <= endSeq
      if (!usable && baseSeq > 0) {
        throw new Error(`session projection ${JSON.stringify(key)} cannot restore from seq ${baseSeq}: its checkpoint row is missing, version-mismatched, or beyond the supplied log end; re-read from seq 0`)
      }
      let state = usable ? parsed<unknown>(definition.stateSchema, row.val) : definition.init(header, inherited)
      const from = usable ? row.seq : beforeBase
      for (let index = from - baseSeq + 1; index < events.length; index += 1) {
        const event = events[index]
        if (event === undefined || event.seq !== baseSeq + index) throw new Error(`session projection ${JSON.stringify(key)} cannot restore across missing seq ${baseSeq + index}`)
        state = definition.apply(state, event)
      }
      if (definition.wire !== undefined) values[key] = parsed(definition.wire.viewSchema, definition.wire.view(state))
      refreshed[key] = { ver: definition.stateVersion, seq: endSeq, val: state }
    }
    return { snapshot: { asOfSeq: endSeq, values }, checkpoint: refreshed }
  }

  async hydrate(session: SessionHandle, checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: number): Promise<ProjectionSnapshot> {
    const restored = this.restore(checkpoint, events, baseSeq, session.header, await session.inheritedEventCount)
    const current = await this.folded.get(session.id)?.catch(() => undefined)
    // 已经折得更远的不退回去
    if (current !== undefined && current.cursor >= restored.snapshot.asOfSeq) return restored.snapshot
    const build = async (): Promise<Folded> => {
      const state: Folded = { cursor: restored.snapshot.asOfSeq, states: new Map(), broken: new Map(), views: new Map(), waiters: current?.waiters ?? [] }
      for (const [key, row] of Object.entries(restored.checkpoint)) state.states.set(key, row.val)
      // 给的事件之后日志可能又长了，那些 `session/event` 已经错过：补上；这期间到的排在这份折叠后面，按游标跳过补过的
      for (const event of await this.port.events(session.id, state.cursor + 1)) this.applyEvent(state, event)
      if (this.folded.get(session.id) === fold) this.resolved.set(session.id, state)
      return state
    }
    const fold = build()
    this.folded.set(session.id, fold)
    await fold
    return restored.snapshot
  }
}

/** `ctx.sessionProjections`：服务按调用方追踪（`this.ctx` 是调用者的上下文），注册随调用者撤销。 */
export function sessionProjectionsService(runtime: ProjectionRuntime): new (ctx: Context) => Service {
  return class SessionProjections extends Service implements SessionProjectionsService {
    constructor(ctx: Context) {
      super(ctx, 'sessionProjections')
    }

    register(definition: ProjectionDefinition<any, any, any>): () => void {
      return this.ctx.effect(() => runtime.register(definition as Definition), `sessionProjections.register(${definition.key as string})`)
    }

    onChanged(listener: ProjectionChangeListener): () => void {
      return this.ctx.effect(() => runtime.onChanged(listener), 'sessionProjections.onChanged()')
    }

    stateOf(session: SessionHandle, key: string): Promise<any> { return runtime.stateOf(session, key) }
    snapshot(session: SessionHandle, keys?: readonly string[]): Promise<ProjectionSnapshot> { return runtime.snapshot(session, keys) }
    cachedSnapshot(session: SessionHandle, keys?: readonly string[]): ProjectionSnapshot | undefined { return runtime.cachedSnapshot(session, keys) }
    checkpoint(session: SessionHandle): Promise<ProjectionCheckpoint> { return runtime.checkpoint(session) }
    restoreFloor(checkpoint: ProjectionCheckpoint): number | undefined { return runtime.restoreFloor(checkpoint) }
    viewCheckpoint(checkpoint: ProjectionCheckpoint, keys?: readonly string[]): Record<string, unknown> { return runtime.viewCheckpoint(checkpoint, keys) }
    restore(checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: number, header: SessionHeader, inherited: number): { snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint } {
      return runtime.restore(checkpoint, events, baseSeq, header, inherited)
    }
    hydrate(session: SessionHandle, checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: number): Promise<ProjectionSnapshot> {
      return runtime.hydrate(session, checkpoint, events, baseSeq)
    }
  }
}

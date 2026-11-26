/**
 * 读历史会话（接口在 `@ftai/plugin-host-api` 的 session-history.ts）在插件进程里的实现：宿主服务 `sessionPersistence` 只有
 * `list`、`stat`、`read` 三个只读方法，这里按 0.12 的写法包成 `sessionPersistence`（句柄），再在它上面拼出 `sessionQuery`。
 * 两个服务与投影缓存（session-projection-cache.ts）随宿主的 `sessionPersistence` 一起出现、撤销。
 *
 * 宿主按调用方插件核对 `sessions.history` 的声明：方法写在原型上，cordis 经服务访问时 `this.ctx` 是调用者的上下文，调用据此记在
 * 调用方插件名下（同 services.ts）；句柄记下打开它的插件，之后的 `read` 仍算它的。
 * @module
 */
import { Service, type Context } from 'cordis'
import type {
  AgentRef, SessionEvent, SessionHandleReadResult, SessionHistoryOptions, SessionLogHeader, SessionLogSnapshot, SessionObservation,
  SessionObservationOptions, SessionPersistence, SessionPersistenceSnapshot, SessionQuery, SessionReadHandle, SessionRecord,
  SessionTitleSnapshot, StoredRead, StoredSession,
} from '@ftai/plugin-host-api'
import { read } from './host-services.js'
import type { HostPort } from './services.js'

type ServiceClass = new (ctx: Context) => Service

/** 带错误码的错误（同宿主答复的错误：调用方按 `code` 判断）。 */
function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

const noTranslation = (): undefined => undefined

function snapshotOf(stored: StoredSession): SessionPersistenceSnapshot {
  return { header: stored.header as unknown as SessionLogHeader, revision: stored.revision, sizeBytes: stored.sizeBytes }
}

/** 调宿主的 `sessionPersistence`，记在 `plugin` 名下。 */
function persistence<T>(host: HostPort, plugin: string | undefined, method: 'list' | 'stat' | 'read', args: unknown[], signal?: AbortSignal): Promise<T> {
  return read<T>(signal, (signal) => host.call('sessionPersistence', method, args, plugin, signal), noTranslation)
}

/** 只读句柄：每次 `read` 现读日志（日志只追加，后读的不会比先读的旧）。 */
class ReadHandle implements SessionReadHandle {
  readonly access = 'read' as const
  #closed = false

  constructor(
    private readonly host: HostPort,
    private readonly plugin: string | undefined,
    readonly id: string,
    readonly header: SessionLogHeader,
    readonly inheritedEventCount: number,
  ) {}

  async read(offset?: number, length?: number, options?: SessionHistoryOptions): Promise<SessionHandleReadResult> {
    if (this.#closed) throw coded('session/handle-closed', `the handle of session ${this.id} is closed`)
    const stored = await persistence<StoredRead | null>(this.host, this.plugin, 'read', [this.id, offset ?? null, length ?? null], options?.signal)
    if (stored === null) throw coded('session/not-found', `session ${this.id} no longer exists`)
    return { eventState: 'owned', events: stored.events as unknown as SessionEvent[] }
  }

  async append(): Promise<never> {
    throw coded('session/read-only', 'FtAi opens stored sessions read-only; write through ctx.sessions')
  }

  async flush(): Promise<never> {
    throw coded('session/read-only', 'FtAi opens stored sessions read-only; write through ctx.sessions')
  }

  async close(): Promise<void> {
    this.#closed = true
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

/** 一个会话此刻的全部日志：存着的从磁盘读（宿主持有写句柄时按内存里的），还没落盘的从内存里读；都没有时为 undefined。 */
interface SessionCut {
  readonly header: SessionLogHeader
  readonly inheritedEventCount: number
  readonly events: SessionEvent[]
  readonly revision?: string
}

async function cutOf(host: HostPort, plugin: string | undefined, sessionId: string, signal?: AbortSignal): Promise<SessionCut | undefined> {
  const stored = await persistence<StoredRead | null>(host, plugin, 'read', [sessionId, null, null], signal)
  if (stored !== null) {
    return {
      header: stored.session.header as unknown as SessionLogHeader,
      inheritedEventCount: stored.inheritedEventCount,
      events: stored.events as unknown as SessionEvent[],
      revision: stored.session.revision,
    }
  }
  // 建好还没写过事件的会话只在内存里：先确认它在，免得经 `sessions` 把磁盘上刚出现的会话读进内存
  const live = await host.call('agents', 'list', [], plugin, signal) as AgentRef[]
  if (!live.some((agent) => agent.id === sessionId)) return undefined
  const [header, events, lifecycle] = await Promise.all([
    host.call('sessions', 'header', [sessionId], plugin, signal),
    host.call('sessions', 'events', [sessionId, null, null], plugin, signal),
    host.call('sessions', 'lifecycle', [sessionId], plugin, signal),
  ])
  if (header === null) return undefined
  return {
    header: header as SessionLogHeader,
    inheritedEventCount: (lifecycle as { inheritedEventCount: number }).inheritedEventCount,
    events: events as SessionEvent[],
  }
}

function notFound(sessionId: string): Error {
  return coded('session/not-found', `session ${sessionId} does not exist`)
}

/** 宿主的 `sessionPersistence` 在插件进程里的类：提供 0.12 写法的同名服务，并带上 `sessionQuery` 与投影缓存。 */
export function sessionPersistenceService(host: HostPort, projectionCache: ServiceClass): ServiceClass {
  class Persistence extends Service implements SessionPersistence {
    constructor(ctx: Context) {
      super(ctx, 'sessionPersistence')
      ctx.plugin(sessionQueryService(host))
      ctx.plugin(projectionCache)
    }

    async list(options?: SessionHistoryOptions): Promise<readonly SessionPersistenceSnapshot[]> {
      const stored = await persistence<StoredSession[]>(host, host.pluginOf(this.ctx), 'list', [], options?.signal)
      return stored.map(snapshotOf)
    }

    async stat(sessionId: string, options?: SessionHistoryOptions): Promise<SessionPersistenceSnapshot | undefined> {
      const stored = await persistence<StoredSession | null>(host, host.pluginOf(this.ctx), 'stat', [sessionId], options?.signal)
      return stored === null ? undefined : snapshotOf(stored)
    }

    async open(sessionId: string, access: 'read' | 'write', options?: SessionHistoryOptions): Promise<SessionReadHandle> {
      if (access !== 'read') throw coded('session/read-only', 'FtAi opens stored sessions read-only; write through ctx.sessions')
      const plugin = host.pluginOf(this.ctx)
      // 只取会话头与继承数，正文等句柄的 `read` 再读
      const stored = await persistence<StoredRead | null>(host, plugin, 'read', [sessionId, 0, 0], options?.signal)
      if (stored === null) throw notFound(sessionId)
      return new ReadHandle(host, plugin, sessionId, stored.session.header as unknown as SessionLogHeader, stored.inheritedEventCount)
    }
  }
  return Persistence
}

function sessionQueryService(host: HostPort): ServiceClass {
  return class Query extends Service implements SessionQuery {
    constructor(ctx: Context) {
      super(ctx, 'sessionQuery')
    }

    async listSessions(signal?: AbortSignal): Promise<readonly SessionRecord[]> {
      const plugin = host.pluginOf(this.ctx)
      const [stored, live] = await Promise.all([
        persistence<StoredSession[]>(host, plugin, 'list', [], signal),
        host.call('agents', 'list', [], plugin, signal) as Promise<AgentRef[]>,
      ])
      const liveIds = new Set(live.map((agent) => agent.id))
      const records = new Map<string, SessionRecord>()
      for (const session of stored) {
        const header = session.header as unknown as SessionLogHeader
        records.set(header.id, { header, live: liveIds.has(header.id), persisted: true, formatStatus: 'current' })
      }
      // 内存里还没落盘的会话
      const unsaved = live.filter((agent) => !records.has(agent.id))
      const headers = await Promise.all(unsaved.map((agent) => host.call('sessions', 'header', [agent.id], plugin, signal)))
      for (const header of headers) {
        if (header === null) continue
        const value = header as SessionLogHeader
        records.set(value.id, { header: value, live: true, persisted: false, formatStatus: 'current' })
      }
      // 同 0.12：新的在前，同一时刻按 id
      return [...records.values()].sort((a, b) => b.header.createdAt - a.header.createdAt || a.header.id.localeCompare(b.header.id))
    }

    async readSession(sessionId: string): Promise<SessionLogSnapshot> {
      const cut = await cutOf(host, host.pluginOf(this.ctx), sessionId)
      if (cut === undefined) throw notFound(sessionId)
      return { session: cut.header, inheritedEventCount: cut.inheritedEventCount, events: cut.events }
    }

    async readTitle(sessionId: string, signal?: AbortSignal): Promise<SessionTitleSnapshot | undefined> {
      const cut = await cutOf(host, host.pluginOf(this.ctx), sessionId, signal)
      if (cut === undefined) throw notFound(sessionId)
      const event = cut.events.findLast((item) => item.type === 'session/title')
      if (event === undefined) return undefined
      return { ...(event.data as Record<string, unknown>), title: String((event.data as { title?: unknown }).title ?? ''), eventSeq: event.seq, updatedAt: event.time }
    }

    async observeSession(sessionId: string, options?: SessionObservationOptions): Promise<SessionObservation> {
      if ((options?.projectionMode as string | undefined) === 'all') {
        throw coded('UNSUPPORTED_CAPABILITY', 'observeSession does not compute projections in FtAi; read them through ctx.sessionProjections')
      }
      const plugin = host.pluginOf(this.ctx)
      const [cut, live] = await Promise.all([
        cutOf(host, plugin, sessionId, options?.signal),
        host.call('agents', 'list', [], plugin, options?.signal) as Promise<AgentRef[]>,
      ])
      if (cut === undefined) throw notFound(sessionId)
      const observation: SessionObservation = {
        source: live.some((agent) => agent.id === sessionId) ? 'live' : 'prepared',
        header: cut.header,
        inheritedEventCount: cut.inheritedEventCount,
        events: cut.events,
        cursor: cut.events.length - 1,
        ...(cut.revision === undefined ? {} : { revision: cut.revision }),
        // 读出的是一份独立的拷贝，不占宿主的资源：租约只为同 0.12 的写法
        retain: () => observation,
        [Symbol.dispose]: () => {},
      }
      return observation
    }
  }
}

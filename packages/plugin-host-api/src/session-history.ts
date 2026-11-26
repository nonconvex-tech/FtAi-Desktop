/**
 * 读用户全部的会话，含不在内存里的（0.12 的 `ctx.sessionPersistence`、`ctx.sessionQuery` 的读取部分）。要在 `ftai.capabilities`
 * 里声明 `sessions.history`，没声明时调用以 `plugin/capability-not-declared` 拒绝。
 *
 * 只读：不把会话读进内存、不取写锁，别的进程正在写的会话也能读。写会话照旧经 `ctx.sessions`（`appendPluginRecord()`）。
 * 还没落盘的新会话（建好还没写过事件的）不在 `sessionPersistence` 里，`sessionQuery` 经内存里的会话补上。
 * @module @ftai/plugin-host-api/session-history
 */
import type { SessionEvent } from './session-events.ts'
import type { ProjectionSnapshot, SessionLogHeader } from './sessions.ts'

/** 变更令牌：日志只追加，令牌相同就是日志没变。不透明，只比相等。 */
export type SessionPersistenceRevision = string

/**
 * 存着的一个会话（0.12 的 `SessionPersistenceSnapshot`）。形状有变：没有 `formatStatus`（只有 v4 一种格式）、`eventCount`
 * （要读正文才知道）与 `location`（会话文件的路径不给插件，判断变没变用 `revision`）。
 */
export interface SessionPersistenceSnapshot {
  readonly header: SessionLogHeader
  readonly revision: SessionPersistenceRevision
  /** 日志文件的字节数。 */
  readonly sizeBytes: number
}

/** 可选的取消信号。 */
export interface SessionHistoryOptions {
  readonly signal?: AbortSignal
}

/** 句柄读出的一段（0.12 的 `SessionHandleReadResult`）。事件归调用方所有，可以改。 */
export interface SessionHandleReadResult {
  readonly eventState: 'owned'
  readonly events: readonly SessionEvent[]
}

/**
 * 只读打开的会话（0.12 的 `SessionHandle`，`access` 总是 `read`）。每次 `read` 都现读日志，后读的不会比先读的旧；
 * `append`、`flush` 以 `session/read-only` 拒绝。
 */
export interface SessionReadHandle extends AsyncDisposable {
  readonly id: string
  /** 打开时读到的会话头，之后不变。 */
  readonly header: SessionLogHeader
  /** 分叉继承来的事件数，没有继承时为 0。 */
  readonly inheritedEventCount: number
  readonly access: 'read'
  /**
   * 读 seq 从 `offset`（默认 0）起最多 `length` 个事件（默认到末尾），超出末尾时为空。日志读不出来时以 `session/unreadable`
   * 拒绝，会话被删掉时以 `session/not-found` 拒绝。
   */
  read(offset?: number, length?: number, options?: SessionHistoryOptions): Promise<SessionHandleReadResult>
  append(events: readonly SessionEvent[]): Promise<never>
  flush(): Promise<never>
  /** 只读句柄不占资源，关掉之后再读以 `session/handle-closed` 拒绝。 */
  close(): Promise<void>
}

/** 会话存储（0.12 的 `ctx.sessionPersistence`），只有读取的部分；`create`、`flush` 不提供。 */
export interface SessionPersistence {
  /** 存着的全部会话，含子 agent 的，不保证顺序；读不出的跳过。只读会话头。 */
  list(options?: SessionHistoryOptions): Promise<readonly SessionPersistenceSnapshot[]>
  /** 存着的一个会话；没有时为 undefined。 */
  stat(sessionId: string, options?: SessionHistoryOptions): Promise<SessionPersistenceSnapshot | undefined>
  /** 只读打开。`access` 为 `write` 时以 `session/read-only` 拒绝，没有这个会话时以 `session/not-found` 拒绝。 */
  open(sessionId: string, access: 'read' | 'write', options?: SessionHistoryOptions): Promise<SessionReadHandle>
}

/** 一个会话的身份与来源（0.12 的 `SessionRecord`）。 */
export interface SessionRecord {
  readonly header: SessionLogHeader
  /** 此刻在宿主内存里。 */
  readonly live: boolean
  /** 已经落盘。 */
  readonly persisted: boolean
  readonly formatStatus: 'current'
}

/** 整本读出的会话（0.12 的 `SessionLogSnapshot`）。形状有变：是日志原文，没跑完的最后一轮不补收尾事件。 */
export interface SessionLogSnapshot {
  readonly session: SessionLogHeader
  readonly inheritedEventCount: number
  readonly events: readonly SessionEvent[]
}

/** 最后一个 `session/title` 事件（0.12 的 `SessionTitleSnapshot`）：事件的 `data` 加上它的 seq 与时间。 */
export interface SessionTitleSnapshot {
  readonly title: string
  readonly eventSeq: number
  readonly updatedAt: number
  readonly [field: string]: unknown
}

/** `observeSession` 的选项。`projectionMode` 只支持 `none`：投影另用 `sessionProjections`。 */
export interface SessionObservationOptions extends SessionHistoryOptions {
  readonly projectionMode?: 'none'
}

/** 一次读到的会话（0.12 的 `SessionObservation`）。形状有变：没有 `projections`，`dispose` 什么都不用放。 */
export interface SessionObservation extends Disposable {
  /** 读的时候在宿主内存里为 `live`，否则为 `prepared`。 */
  readonly source: 'live' | 'prepared'
  readonly header: SessionLogHeader
  readonly inheritedEventCount: number
  readonly events: readonly SessionEvent[]
  /** 最后一个事件的 seq，空日志为 -1。 */
  readonly cursor: number
  /** 已经落盘的会话才有。 */
  readonly revision?: SessionPersistenceRevision
  retain(): SessionObservation
}

/**
 * 会话查询（0.12 的 `ctx.sessionQuery`），只有读取的部分：`listSessions`、`readSession`、`readTitle`、`observeSession`。
 * 检索、过滤、血缘追踪、`listEvents`、`readEvent`、`readSurface` 不提供。内存里有的会话按内存里的读，其余从磁盘现读。
 */
export interface SessionQuery {
  /** 全部会话：存着的加上内存里还没落盘的，按建立时间从新到旧。 */
  listSessions(signal?: AbortSignal): Promise<readonly SessionRecord[]>
  /** 整本读一个会话；没有时以 `session/not-found` 拒绝。 */
  readSession(sessionId: string): Promise<SessionLogSnapshot>
  /** 最新的标题；日志里没有标题时为 undefined，没有这个会话时以 `session/not-found` 拒绝。 */
  readTitle(sessionId: string, signal?: AbortSignal): Promise<SessionTitleSnapshot | undefined>
  /** 读一个会话；`projectionMode` 为 `all` 时以 `UNSUPPORTED_CAPABILITY` 拒绝，没有这个会话时以 `session/not-found` 拒绝。 */
  observeSession(sessionId: string, options?: SessionObservationOptions): Promise<SessionObservation>
}

/**
 * 不在内存里的会话的投影缓存（0.12 的 `ctx.sessionProjectionCache`）：续折用已注册的 `sessionProjections`，缓存存在调用方插件自己的
 * 缓存目录（`ctx.localInstall.cacheDir`），丢了从日志重折。按会话头认会话：建立时间、目录、是否分叉对不上的行不用。形状有变：
 * 没有 `write`、`hydratePrepared`、`requireTable`（缓存不是宿主的表），`cachedPredecessorTitle` 总是 undefined（只有 v4 一种格式）。
 */
export interface SessionProjectionCache {
  /** 同步读缓存的视图，不读日志；可能落后于日志，`asOfSeq` 是给出的各项都折到的最低水位。没有可用的缓存时为 undefined。 */
  cachedSnapshot(header: SessionLogHeader, keys?: readonly string[]): ProjectionSnapshot | undefined
  cachedPredecessorTitle(header: SessionLogHeader): ProjectionSnapshot | undefined
  /** 给出整本日志（按 seq 排好）：从缓存的检查点续折到末尾，结果写回缓存（之后写盘，失败不报）。 */
  coldSnapshot(header: SessionLogHeader, inheritedEventCount: number, events: readonly SessionEvent[]): ProjectionSnapshot
}

declare module 'cordis' {
  interface Context {
    /** 读用户全部的会话（要声明 `sessions.history`）。 */
    sessionPersistence: SessionPersistence
    /** 会话查询，基于 `sessionPersistence`（要声明 `sessions.history`）。 */
    sessionQuery: SessionQuery
    /** 不在内存里的会话的投影缓存，与 `sessionPersistence` 一起提供。 */
    sessionProjectionCache: SessionProjectionCache
  }
}

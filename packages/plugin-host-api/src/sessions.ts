/**
 * 会话与会话投影的接口（0.12 的 `ctx.sessions`、`Session`、`ctx.sessionProjections`）。会话在宿主上，插件进程里只有按 id 驻留的句柄：
 * 读日志都要跨进程，同步读取变成 Promise（对照表标 `awaited`）；投影的 reducer 在插件进程里运行。
 * @module @ftai/plugin-host-api/sessions
 */
import type { LlmCallConfig, ToolSchema, UserMessage } from './generated.ts'
import type { AssistantMessage, PluginRecordType, SessionEvent, SessionEventType, SystemMessage, ToolResultMessage } from './session-events.ts'

/** 会话头里插件可读的部分。 */
export interface SessionHeader {
  /**
   * 会话的工作目录。工具执行时是宿主这一步确认过的当前目录，换目录之后跟着换（相对路径按它解析）；这个会话还没执行过
   * 插件的工具时是会话头记的目录，没记时没有。
   */
  readonly cwd?: string
}

/** 完整的会话头（会话文件的首行，v4）。 */
export interface SessionLogHeader {
  readonly type: 'session'
  readonly version: number
  readonly id: string
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: string
  readonly isSeeded: boolean
  readonly origin?: string
  readonly delegationDepth: number
  readonly agentPreset?: string
}

/** 模型历史里的 developer 消息。 */
export interface DeveloperMessage {
  readonly role: 'developer'
  readonly id: string
  readonly content: readonly unknown[]
  readonly source: { readonly kind: string }
}

/** 模型可见的一条消息（0.12 `llm` 的 `Message`）。 */
export type SessionMessage = UserMessage | SystemMessage | DeveloperMessage | AssistantMessage | ToolResultMessage

/** 一段请求的头（0.12 的 `EpochHeader`）：配置与工具清单。系统提示是模型可见的第一个节点，不在这里。 */
export interface EpochHeader {
  readonly config: LlmCallConfig
  readonly adapterDefaults?: { readonly reasoningEffort?: true; readonly maxTokens?: true }
  readonly tools?: readonly ToolSchema[]
}

/** 最近一次解析出的路由（0.12 的 `RequestContext`）。 */
export interface RequestContext {
  readonly provider: string
  readonly model: string
  readonly contextWindow?: number
}

/** 工具增减的折叠结果（0.12 `llm` 的 `ToolHistory`）：这一段请求开头的工具与之后的增量。 */
export interface ToolHistory {
  readonly tools: readonly ToolSchema[]
  readonly updates: readonly { readonly messageId: string; readonly additions: readonly ToolSchema[] }[]
}

/** 会话的句柄：同一个 id 总是同一个对象，直到会话从宿主内存卸下。 */
export interface SessionHandle {
  readonly id: string
  readonly header: SessionHeader
  /** 形状有变：0.12 的 `session.header` 是同步的。没有这个会话时为 undefined。 */
  readHeader(): Promise<SessionLogHeader | undefined>
  /** 形状有变：0.12 按区间同步读。按 seq 取 `fromSeq` 到 `toSeq`，两端都含，不给时不限。 */
  readEvents(range?: { readonly fromSeq?: number; readonly toSeq?: number }): Promise<readonly SessionEvent[]>
  /** 形状有变：0.12 的 `session.surface` 是同步的。模型此刻看得到的事件，按顺序。 */
  readSurface(): Promise<readonly SessionEvent[]>
  /** 形状有变：0.12 的 `session.seq` 是同步的。下一个事件的 seq，即日志长度；没有这个会话时为 0。 */
  readSeq(): Promise<number>
  /** 读属性得到 Promise。分叉继承来的事件数，没有继承时为 0。 */
  readonly inheritedEventCount: Promise<number>
  /** 读属性得到 Promise。这次进内存时带来的事件数：之后的事件都是这个宿主进程写的；不写进日志，卸下再读进来时会变。 */
  readonly firstLiveSeq: Promise<number>
  /** 读属性得到 Promise。这次进内存之后产生的第一个事件：新分叉的从它自己的继承标记算，读进来的同 `firstLiveSeq`。 */
  readonly firstLifecycleSeq: Promise<number>
  /** 形状有变：返回 Promise。这个会话自己写下的事件，不含继承的。 */
  ownEvents(): Promise<readonly SessionEvent[]>
  /** 形状有变：返回 Promise。这个 seq 存在且不是继承来的。 */
  isOwnSeq(seq: number): Promise<boolean>
  /**
   * 形状有变：返回 Promise，只收插件记录的类型（`plugin:...`），一律可忽略，模型看不到；其余类型报错。`data` 要能无损地写成 JSON。
   * 兑现时本进程的会话投影已经折叠了它。结果是记下的事件。
   */
  append<Type extends PluginRecordType>(type: Type, data: unknown): Promise<SessionEvent<Type>>
  /** 形状有变：返回 Promise。最近一段请求的头；还没请求过时为 undefined。只要这一步的模型时读 `exec.model`。 */
  requestHeader(): Promise<EpochHeader | undefined>
  /** 形状有变：返回 Promise。最新的 provider、model 与上下文窗口；还没有时为 undefined。 */
  requestContext(): Promise<RequestContext | undefined>
  /** 形状有变：返回 Promise，每次从日志整份折叠。 */
  toolHistory(): Promise<ToolHistory>
  /** 形状有变：返回 Promise。模型此刻看到的消息，消息投影已生效，日志不变；投影失败（超时、插件进程不在）时拒绝。 */
  deriveMessages(): Promise<readonly SessionMessage[]>
  /** 形状有变：返回 Promise。一条事件对应的模型可见消息，不产生消息时为 null；失败同 `deriveMessages`。 */
  deriveEventMessage(event: SessionEvent): Promise<SessionMessage | null>
}

/** 消息投影看到的这个事件之前的历史（0.12 的 `SessionMessageProjectionContext`）。入参是 JSON 副本，不是宿主里的对象。 */
export interface SessionMessageProjectionContext {
  /** 模型可见节点（事件的 seq），按顺序。 */
  readonly nodes: readonly number[]
  /** 这个事件之前的日志原文。 */
  readonly events: readonly SessionEvent[]
  /** `events` 第一个事件的 seq。 */
  readonly baseSeq: number
  /** 之前的投影改写过的消息，键是节点的 seq。 */
  readonly messages: ReadonlyMap<number, SessionMessage>
}

/**
 * 插件拥有的事件怎么改写既有消息的内容（0.12 的 `SessionMessageProjection`）。在插件进程里运行，派生时宿主等它，所以要快、要是纯函数，
 * 不要调用宿主。只能改 user、assistant、tool 消息的内容，id、角色、来源与工具调用不能动。
 */
export interface SessionMessageProjection<Type extends SessionEventType = SessionEventType> {
  /** 要解释的事件类型：插件记录（`plugin:...`），`plugin:ftai/` 留给 FtAi 自己。 */
  readonly type: Type
  /**
   * @returns 改写了的消息，键是节点的 seq。抛错、超时（30 秒）或插件进程不在时这一步失败，不会按原文发给模型：
   * 插件进程正在起时宿主先等它激活（最长 60 秒），崩溃后在等待重启时不等，直接失败。
   */
  project(event: SessionEvent<Type>, context: SessionMessageProjectionContext): ReadonlyMap<number, SessionMessage> | Promise<ReadonlyMap<number, SessionMessage>>
}

/** `ctx.sessions.create`、`prepare` 的选项：只收工作目录。种子与血缘由宿主拥有，给了报错；种子只经 `fork` 带入。 */
export interface CreateSessionOptions {
  readonly meta?: { readonly cwd?: string }
}

/** 同 0.12 的 `ctx.sessions`。插件记录用 `appendPluginRecord()`，读日志用会话的句柄。 */
export interface SessionsService {
  /** 本进程登记的消息投影（同一个进程里全部 TS 插件的）。 */
  readonly messageProjections: readonly SessionMessageProjection[]
  /** 登记一个事件类型的投影，随调用者撤销。同一个类型已有登记时抛错。撤销之后这种记录被忽略，模型看到的回到原文。 */
  registerMessageProjection(projection: SessionMessageProjection): () => void
  /**
   * 形状有变：返回 Promise。建会话并拿着它，随调用者撤销。写进磁盘后是普通会话（进会话目录）；要驱动它用 `ctx.agents.resume`。
   * id 已有时报 `session/exists`。
   */
  create(id?: string, options?: CreateSessionOptions): Promise<SessionHandle>
  /** 形状有变：返回 Promise。校验 id 与工作目录，不进内存；`enter` 之前句柄读不到、写不了这个会话。 */
  prepare(id?: string, options?: CreateSessionOptions): Promise<SessionHandle>
  /** 形状有变：返回 Promise。把 `prepare` 的会话放进内存，宿主此时发 `session/created`。结果是放开它的函数：调用后下一次核对时（最长约 1 分钟）卸下。 */
  enter(session: SessionHandle): Promise<() => Promise<void>>
  /** 形状有变：`session/created` 由宿主在 `enter` 时发，不能否决；这里只等它发到监听者手里。再调一次报错。 */
  announce(session: SessionHandle): Promise<void>
  /** 等已发出的 `session/event` 到了监听者手里，再按顺序等 `session/flush` 的监听者，第一个失败的错误交回。宿主记事件时同步落盘，结果总是 true。 */
  flush(session: SessionHandle): Promise<boolean>
  /** 形状有变：返回 Promise。宿主内存里的会话；不在内存里（没用到或已卸下）时为 undefined。 */
  get(id: string): Promise<SessionHandle | undefined>
  /** 形状有变：返回 Promise。宿主内存里全部的会话，按建立的先后。 */
  list(): Promise<SessionHandle[]>
  /**
   * 形状有变：返回 Promise。从来源的 `boundary`（含，不给时是最后一个事件）分叉，种子只经这里带入。新会话落盘、发 `agent/created`、
   * 挂到来源所在的工作区，并由调用者拿着。空的来源没有可分叉的事件，报 `session/fork-unavailable`。
   */
  fork(source: SessionHandle | string, boundary?: number, childSessionId?: string): Promise<SessionHandle>
}

/** 这个会话的轮次与步骤边界（同 0.12 Agent 回路提供的单元）。 */
export interface TurnBoundaryProjection {
  /** 开着的一轮的 `turn/start`，两轮之间为 null。 */
  readonly openTurnStartSeq: number | null
  /** 最后一个 `step/start`，第一步之前为 null。 */
  readonly lastStepStartSeq: number | null
  /** 最后一个步骤边界，第一步之前为 null。 */
  readonly lastStepBoundary: { readonly kind: 'start' | 'end'; readonly seq: number } | null
  /** 最后一个 `turn/start` 的轮次，第一轮之前是 0。 */
  readonly lastTurn: number
}

/** 会话投影的状态表：插件以模块扩充声明自己的投影（同 0.12 `session-projection` 的 SessionProjectionStateMap）。`turnBoundary` 一直有。 */
export interface SessionProjectionStateMap {
  turnBoundary: TurnBoundaryProjection
}

/** 投影给界面的视图表：插件以模块扩充声明（同 0.12 `session-projection` 的 SessionProjectionMap）。视图经插件自己的 remote 交给界面。 */
export interface SessionProjectionMap {}

/** 会话投影：从会话事件折叠出的状态，reducer 在插件进程里运行。 */
export interface ProjectionDefinition<Key extends string = string, State = unknown, View = unknown> {
  readonly key: Key
  readonly stateVersion: number
  /** 状态的 schema（standard schema，如 zod）：恢复检查点时校验。 */
  readonly stateSchema?: unknown
  /** @param inheritedEventCount 分叉继承来的事件数。 */
  init(header: SessionHeader, inheritedEventCount: number): State
  /** 不关心的事件返回同一个引用（`Object.is`），之后什么都不用算。 */
  apply(state: State, event: SessionEvent): State
  /** 给界面的视图；只给插件自己用的单元不写。 */
  readonly wire?: {
    /** 视图的 schema，交出去之前校验。 */
    readonly viewSchema: unknown
    /** 状态 → 视图。对象形式的视图没变时要复用引用，否则每次状态变化都会通知。 */
    view(state: State): View
  }
}

/** 视图变了的通知：`seq` 是引起变化的事件（只有实时事件通知，整批回放不通知）。 */
export type ProjectionChangeListener = (session: SessionHandle, key: string, value: unknown, seq: number) => void

/** 同一个游标上全部视图的读数（0.12 的 `ProjectionSnapshot`）。 */
export interface ProjectionSnapshot {
  /** 这些值反映到的最后一个事件；空日志是 -1。 */
  readonly asOfSeq: number
  readonly values: Readonly<Record<string, unknown>>
}

/** 一个单元的检查点：状态、折叠到的 seq、产生它的 `stateVersion`。只是折叠的捷径，不是事实来源。 */
export interface ProjectionCheckpointRow {
  readonly ver: number
  readonly seq: number
  readonly val: unknown
}

/** 一个会话的检查点，键是投影的 key。宿主不托管，要跨重启由插件自己存（值要能写成 JSON）。 */
export type ProjectionCheckpoint = Readonly<Record<string, ProjectionCheckpointRow>>

export interface SessionProjectionsService {
  register<Key extends keyof SessionProjectionStateMap & string>(definition: ProjectionDefinition<Key, SessionProjectionStateMap[Key], Key extends keyof SessionProjectionMap ? SessionProjectionMap[Key] : unknown>): () => void
  /** 同 0.12，直接写明状态类型（`register<'todos', Todo[] | null>`）：这样注册的单元不在状态表里，`stateOf` 读不到类型。 */
  register<Key extends string, State, View = unknown>(definition: ProjectionDefinition<Key, State, View>): () => void
  /** 形状有变：0.12 里是同步的。读之前等本进程的折叠追上宿主已落盘的事件。 */
  stateOf<Key extends keyof SessionProjectionStateMap & string>(session: SessionHandle, key: Key): Promise<SessionProjectionStateMap[Key] | undefined>
  /** 订阅带 `wire` 的单元的视图变化，随调用者撤销。有订阅时每个有新事件的会话都会折叠一次。 */
  onChanged(listener: ProjectionChangeListener): () => void
  /** 形状有变：返回 Promise。各单元来自同一个游标；第一次用到这个会话时要向宿主取事件。 */
  snapshot(session: SessionHandle, keys?: readonly string[]): Promise<ProjectionSnapshot>
  /** 只读已经折叠的视图，同步；这个会话还没折叠时为 undefined。可能落后于日志。 */
  cachedSnapshot(session: SessionHandle, keys?: readonly string[]): ProjectionSnapshot | undefined
  /** 形状有变：返回 Promise。全部单元的检查点，`val` 是脱离内部引用的拷贝。 */
  checkpoint(session: SessionHandle): Promise<ProjectionCheckpoint>
  /** `restore` 要读的尾部从哪个 seq 开始。 */
  restoreFloor(checkpoint: ProjectionCheckpoint): number | undefined
  /** 不读日志，从检查点算出视图；版本不对或校验不过的单元不给。 */
  viewCheckpoint(checkpoint: ProjectionCheckpoint, keys?: readonly string[]): Readonly<Record<string, unknown>>
  /**
   * 从检查点与日志的尾部（`await session.readEvents({ fromSeq: baseSeq })`）恢复，不碰已折叠的状态。行不可用且 `baseSeq` 大于 0 时抛错，
   * 从 0 重读。结果是读数与刷新后的检查点。
   */
  restore(checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: number, header: SessionHeader, inheritedEventCount: number): { readonly snapshot: ProjectionSnapshot; readonly checkpoint: ProjectionCheckpoint }
  /** 形状有变：返回 Promise。同 `restore`，并把结果装进这个会话的折叠，之后跟着 `session/event` 继续。 */
  hydrate(session: SessionHandle, checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: number): Promise<ProjectionSnapshot>
}


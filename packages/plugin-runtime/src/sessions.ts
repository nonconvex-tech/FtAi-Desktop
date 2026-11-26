/**
 * `ctx.sessions` 与会话句柄在插件进程里的实现（接口在 `@ftai/plugin-host-api` 的 sessions.ts）：会话在宿主上，这里都转成对宿主 `sessions` 服务的
 * 调用。消息投影的函数留在这里，宿主派生消息时经注册留下的回调回来；`Map` 在这里与线上的数组互转。
 */
import { isDeepStrictEqual } from 'node:util'
import { Service, type Context } from 'cordis'
import { isPluginRecordType } from '@ftai/plugin-host-api'
import type {
  AgentRef,
  CreateSessionOptions,
  EpochHeader,
  MessageProjectionCall,
  PluginRecordType,
  PreparedSession,
  RequestContext,
  SessionEvent,
  SessionHandle,
  SessionHeader,
  SessionLifecycle,
  SessionLogHeader,
  SessionMessage,
  SessionMessageProjection,
  SessionsService,
  ToolHistory,
  ToolSchema,
} from '@ftai/plugin-host-api'

/** 句柄与服务对外的依赖，由 runner 提供。 */
export interface SessionPort {
  /** 调用宿主的 `sessions` 服务。 */
  call(method: string, args: unknown[]): Promise<unknown>
  /** 宿主内存里全部的会话，按建立的先后。 */
  list(): Promise<AgentRef[]>
  /** 这个 id 的句柄（按 id 驻留），有目录时补上。 */
  session(id: string, cwd?: string): SessionHandle
  /** 向宿主登记消息投影，返回撤销函数。 */
  register(eventType: string, plugin: string | undefined, project: (input: unknown) => unknown): () => void
  pluginOf(ctx: Context): string | undefined
  /** 等本进程的会话投影折叠到这个 seq（读到自己的写入）。 */
  settled(sessionId: string, seq: number): Promise<void>
}

/** 同 0.12 的 `session` 的 ToolHistoryProjection：按日志顺序折叠请求头与工具增减。没有增减记录的旧会话给当前的清单。 */
export function foldToolHistory(events: readonly SessionEvent[]): ToolHistory {
  const headers = new Map<number, readonly ToolSchema[]>()
  let declared = new Map<string, ToolSchema>()
  let active: readonly ToolSchema[] = []
  let available = new Set<string>()
  let baseline = false
  let history: ToolHistory = { tools: [], updates: [] }
  for (const event of events) {
    if (event.type === 'request/header') {
      const data = event.data as { header: { tools?: readonly ToolSchema[] }; reason?: string; startsSeries?: boolean }
      const tools = data.header.tools ?? []
      headers.set(event.seq, tools)
      // 留着的名字换了定义就不能复用前缀，开新的一段
      const redeclared = tools.some((tool) => {
        const before = declared.get(tool.name)
        return before !== undefined && JSON.stringify(before) !== JSON.stringify(tool)
      })
      if (!baseline || data.reason === 'series' || data.startsSeries === true || redeclared) {
        baseline = true
        declared = new Map(tools.map((tool) => [tool.name, tool]))
        history = { tools, updates: [] }
        available = new Set(tools.map((tool) => tool.name))
      }
      active = tools
    } else if (event.type === 'developer/message') {
      const { message, headerSeq } = event.data as { message: { id: string; content: readonly { type: string; toolName?: string }[] }; headerSeq?: number }
      const definitions = headerSeq === undefined ? [] : headers.get(headerSeq)
      const additions = message.content.flatMap((block) => {
        if (block.type !== 'tool-addition') return []
        const tool = definitions?.find((candidate) => candidate.name === block.toolName)
        if (tool === undefined) throw new Error(`tool history: missing definition for ${block.toolName}`)
        return [tool]
      })
      for (const tool of additions) declared.set(tool.name, tool)
      for (const block of message.content) {
        if (block.type === 'tool-addition') available.add(block.toolName as string)
        else if (block.type === 'tool-removal') available.delete(block.toolName as string)
      }
      history = { tools: history.tools, updates: [...history.updates, { messageId: message.id, additions }] }
    }
  }
  if (active.length !== available.size || active.some((tool) => !available.has(tool.name))) return { tools: active, updates: [] }
  return history
}

/** 会话的句柄。`header` 跟着工作目录换（见 runner 的 sessionEntry），其余都读宿主。 */
export function createSessionHandle(id: string, header: () => SessionHeader, port: SessionPort): SessionHandle {
  const lifecycle = (): Promise<SessionLifecycle> => port.call('lifecycle', [id]) as Promise<SessionLifecycle>
  const readEvents = async (range?: { readonly fromSeq?: number; readonly toSeq?: number }): Promise<readonly SessionEvent[]> =>
    await port.call('events', [id, range?.fromSeq ?? null, range?.toSeq ?? null]) as readonly SessionEvent[]
  const readSeq = (): Promise<number> => port.call('seq', [id]) as Promise<number>
  return Object.freeze({
    id,
    get header() { return header() },
    readHeader: async () => (await port.call('header', [id])) as SessionLogHeader | null ?? undefined,
    readEvents,
    readSurface: async () => await port.call('surface', [id]) as readonly SessionEvent[],
    readSeq,
    get inheritedEventCount() { return lifecycle().then((positions) => positions.inheritedEventCount) },
    get firstLiveSeq() { return lifecycle().then((positions) => positions.firstLiveSeq) },
    get firstLifecycleSeq() { return lifecycle().then((positions) => positions.firstLifecycleSeq) },
    ownEvents: async () => await readEvents({ fromSeq: (await lifecycle()).inheritedEventCount }),
    isOwnSeq: async (seq: number) => {
      const [positions, length] = await Promise.all([lifecycle(), readSeq()])
      return seq >= positions.inheritedEventCount && seq < length
    },
    append: async <Type extends PluginRecordType>(type: Type, data: unknown) => {
      // 线上是 JSON：写不成 JSON 的（undefined、Map、NaN……）在这里拒绝，不让记下的与给的不一样
      const text = JSON.stringify(data)
      if (text === undefined || !isDeepStrictEqual(JSON.parse(text), data)) throw new Error(`session event "${type}" carries data that is not lossless JSON`)
      const event = await port.call('append', [id, type, data]) as SessionEvent<Type>
      await port.settled(id, event.seq)
      return event
    },
    requestHeader: async () => (await port.call('requestHeader', [id])) as EpochHeader | null ?? undefined,
    requestContext: async () => (await port.call('requestContext', [id])) as RequestContext | null ?? undefined,
    toolHistory: async () => foldToolHistory(await readEvents()),
    deriveMessages: async () => await port.call('deriveMessages', [id]) as readonly SessionMessage[],
    deriveEventMessage: async (event: SessionEvent) => await port.call('deriveEventMessage', [id, event]) as SessionMessage | null,
  })
}

/** 种子与血缘由宿主拥有（改写模型历史、委派深度），插件只能给工作目录。 */
function checkedCwd(options: CreateSessionOptions | undefined): string | undefined {
  const given = (options ?? {}) as Record<string, unknown>
  const meta = (given.meta ?? {}) as Record<string, unknown>
  const extra = [...Object.keys(given).filter((key) => key !== 'meta'), ...Object.keys(meta).filter((key) => key !== 'cwd')]
  if (extra.length > 0) throw new Error(`ctx.sessions only accepts meta.cwd; plugins cannot write session lineage or seed events (got ${extra.join(', ')})`)
  return meta.cwd as string | undefined
}

/** `ctx.sessions`：服务按调用方追踪（`this.ctx` 是调用者的上下文），持有与登记都随调用者撤销。 */
export function sessionsService(port: SessionPort): new (ctx: Context) => Service {
  const projections = new Map<string, SessionMessageProjection>()
  /** `prepare` 了还没 `enter` 的；`announce` 过的不能再来一次。 */
  const prepared = new WeakMap<SessionHandle, PreparedSession>()
  const announced = new WeakSet<SessionHandle>()

  /** 派生时的回调：线上的数组换成 `Map`，交给插件的函数，再换回去。 */
  async function project(projection: SessionMessageProjection, input: MessageProjectionCall): Promise<unknown> {
    const updates = await projection.project(input.event as unknown as SessionEvent, {
      nodes: input.nodes,
      events: input.events as unknown as readonly SessionEvent[],
      baseSeq: input.baseSeq,
      messages: new Map(input.messages as unknown as [number, SessionMessage][]),
    })
    return [...updates]
  }

  return class Sessions extends Service implements SessionsService {
    constructor(ctx: Context) {
      super(ctx, 'sessions')
    }

    get messageProjections(): readonly SessionMessageProjection[] {
      return [...projections.values()]
    }

    registerMessageProjection(projection: SessionMessageProjection): () => void {
      const { type } = projection
      if (projections.has(type)) throw new Error(`session message projection "${type}" is already registered`)
      // 这里就拒绝：宿主那边的拒绝只进日志，插件以为登记上了，它的记录却被当成没有投影
      if (!isPluginRecordType(type) || type.startsWith('plugin:ftai/')) throw new Error(`cannot project events of type "${type}"`)
      const plugin = port.pluginOf(this.ctx)
      return this.ctx.effect(() => {
        projections.set(type, projection)
        const unregister = port.register(type, plugin, (input) => project(projection, input as MessageProjectionCall))
        return () => {
          projections.delete(type)
          unregister()
        }
      }, `sessions.registerMessageProjection(${type})`)
    }

    async prepare(id?: string, options?: CreateSessionOptions): Promise<SessionHandle> {
      const session = await port.call('prepare', [id ?? null, checkedCwd(options) ?? null]) as PreparedSession
      const handle = port.session(session.id, session.cwd)
      prepared.set(handle, session)
      return handle
    }

    async enter(session: SessionHandle): Promise<() => Promise<void>> {
      const entry = prepared.get(session)
      if (entry === undefined) throw new Error(`session "${session.id}" was not prepared, or was already entered`)
      await port.call('enter', [entry])
      prepared.delete(session)
      let released: Promise<void> | undefined
      return () => released ??= port.call('release', [session.id]).then(() => undefined)
    }

    async announce(session: SessionHandle): Promise<void> {
      if (announced.has(session)) throw new Error(`session "${session.id}" was already announced`)
      await port.call('announce', [session.id])
      announced.add(session)
    }

    async create(id?: string, options?: CreateSessionOptions): Promise<SessionHandle> {
      const session = await this.prepare(id, options)
      this.own(session, await this.enter(session))
      await this.announce(session)
      return session
    }

    /** 调用者撤销时放开；它在等宿主时已经撤销（插件停用）的话当场放开，不留下持有。 */
    private own(session: SessionHandle, release: () => Promise<void>): void {
      const logged = (): Promise<void> => release().catch((error: unknown) => { console.error(`[plugin-runtime] cannot release session ${session.id}:`, error) })
      try {
        this.ctx.effect(() => logged, `session ${session.id}`)
      } catch (error) {
        void logged()
        throw error
      }
    }

    flush(session: SessionHandle): Promise<boolean> {
      return port.call('flush', [session.id]) as Promise<boolean>
    }

    async get(id: string): Promise<SessionHandle | undefined> {
      return (await this.list()).find((session) => session.id === id)
    }

    async list(): Promise<SessionHandle[]> {
      return (await port.list()).map((ref) => port.session(ref.id, ref.cwd))
    }

    async fork(source: SessionHandle | string, boundary?: number, childSessionId?: string): Promise<SessionHandle> {
      const sourceId = typeof source === 'string' ? source : source.id
      const ref = await port.call('fork', [sourceId, boundary ?? null, childSessionId ?? null]) as AgentRef
      const session = port.session(ref.id, ref.cwd)
      let released: Promise<void> | undefined
      this.own(session, () => released ??= port.call('release', [ref.id]).then(() => undefined))
      return session
    }
  }
}

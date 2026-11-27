/**
 * 插件进程里的 agent：句柄、`agent.ctx` 与 `ctx.agents`。agent 在宿主上，这里只有按 id 驻留的句柄，
 * 句柄上的方法都转成对宿主 `agents`、`turn` 服务的调用；`agent.ctx` 是一个真的 cordis 上下文（第一次用到时才建），注册随 agent 卸下或
 * 放手撤销。发起者（`currentInitiator`）只在本进程内有效，用 AsyncLocalStorage 传。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { Service, type Context } from 'cordis'
import type {
  AgentCancelCause,
  AgentHandle,
  AgentOptions,
  AgentRef,
  AgentSetup,
  AgentStatus,
  CancelOptions,
  CreateAgentOptions,
  InboxTarget,
  InboxState,
  OwnedAgent,
  ResumeAgentOptions,
  SessionHandle,
  UserMessage,
} from '@ftai/plugin-host-api'

/** 句柄对外的依赖，由 runner 提供。 */
export interface AgentPort {
  /** `plugin` 是调用方插件：宿主据此认一方插件（如只有一方插件能建不列出的会话）。 */
  call(service: 'agents' | 'turn', method: string, args: unknown[], signal?: AbortSignal, plugin?: string): Promise<unknown>
  stream(service: 'turn', method: string, args: unknown[], signal: AbortSignal): AsyncIterable<unknown>
  session(id: string, cwd?: string): SessionHandle
  pluginOf(ctx: Context): string | undefined
  /** agent 的 fiber 挂在这里。 */
  readonly root: Context
}

interface Entry {
  readonly handle: AgentHandle
  fiber?: { readonly ctx: Context; dispose(): unknown }
  forgotten: boolean
}

/** 刚卸下的句柄只留最近这么多个：`agent/disposed` 的监听者按对象认 agent（如 WeakMap 的键）时要拿到同一个对象。 */
const MAX_RETIRED = 256

export class AgentRuntime {
  private readonly entries = new Map<string, Entry>()
  private readonly retired = new Map<string, AgentHandle>()
  /** agent 的顶层 fiber → agent id，`ctx.on` 等据此知道调用者是不是 `agent.ctx`。 */
  private readonly fibers = new WeakMap<object, string>()
  readonly initiators = new AsyncLocalStorage<AgentHandle | undefined>()
  /** 每个 agent 当前有几个持有者（`ctx.agents.create/resume` 的返回）：最后一个放手才放手宿主、卸下句柄。 */
  private readonly holders = new Map<string, number>()
  /** 进程在收尾：持有关系随进程没了，宿主放手时在跑的轮次不停，所以这时撤销不再逐个放手（放手会停下这一轮）。 */
  exiting = false

  constructor(private readonly port: AgentPort) {}

  /** 这个 id 的句柄；还没有时建一个（同一个 id 总是同一个对象，直到卸下）。 */
  handle(ref: AgentRef): AgentHandle {
    let entry = this.entries.get(ref.id)
    if (entry === undefined) {
      entry = this.build(ref)
      this.entries.set(ref.id, entry)
    } else {
      // 第一次见到这个 agent 可能是在没有目录的 `session/event` 里：有了就补上
      this.port.session(ref.id, ref.cwd)
    }
    return entry.handle
  }

  known(id: string): AgentHandle | undefined {
    return this.entries.get(id)?.handle
  }

  /** `agent/disposed` 给监听者的句柄：刚卸下的那个对象。 */
  retiredHandle(ref: AgentRef): AgentHandle {
    return this.retired.get(ref.id) ?? this.build(ref, true).handle
  }

  /** 调用者是 `agent.ctx`（或它下面的作用域）时给出 agent id。 */
  agentOf(ctx: Context): string | undefined {
    let fiber = ctx.fiber
    for (;;) {
      const id = this.fibers.get(fiber)
      if (id !== undefined) return id
      const parent = fiber.parent.fiber
      if (parent === fiber) return undefined
      fiber = parent
    }
  }

  holderCount(id: string): number {
    return this.holders.get(id) ?? 0
  }

  addHolder(id: string): void {
    this.holders.set(id, this.holderCount(id) + 1)
  }

  /** 一个持有者放手；返回它是不是最后一个。 */
  removeHolder(id: string): boolean {
    const left = this.holderCount(id) - 1
    if (left > 0) {
      this.holders.set(id, left)
      return false
    }
    this.holders.delete(id)
    return true
  }

  /** agent 卸下或放手：撤销 `agent.ctx` 上的注册，之后再用到这个 id 是一个新的句柄。 */
  async forget(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (entry === undefined) return
    this.entries.delete(id)
    entry.forgotten = true
    this.retired.set(id, entry.handle)
    if (this.retired.size > MAX_RETIRED) this.retired.delete(this.retired.keys().next().value as string)
    await entry.fiber?.dispose()
  }

  /** `agent.ctx`：第一次用到时才建 fiber，多数会话没有插件用它。 */
  private scope(id: string, entry: Entry): Context {
    if (entry.forgotten) throw new Error(`agent ${id} was disposed; get a new handle with ctx.agents.resume()`)
    if (entry.fiber === undefined) {
      const fiber = this.port.root.plugin({ name: `agent:${id}`, apply() {} }) as unknown as NonNullable<Entry['fiber']>
      this.fibers.set(fiber.ctx.fiber, id)
      entry.fiber = fiber
    }
    return entry.fiber.ctx
  }

  private build(ref: AgentRef, forgotten = false): Entry {
    const { port } = this
    const { id } = ref
    const scope = (entry: Entry): Context => this.scope(id, entry)
    const turn = (method: string, ...args: unknown[]): Promise<unknown> => port.call('turn', method, [id, ...args])
    const send = (message: UserMessage, target: InboxTarget, wakeup: boolean): Promise<void> => turn('send', message, target, wakeup) as Promise<void>
    const pending = (list: keyof InboxState): Promise<readonly UserMessage[]> => (turn('inbox') as Promise<InboxState>).then((inbox) => inbox[list])
    const splice = (target: InboxTarget, start: number, deleteCount: number, inserted: readonly UserMessage[]): Promise<readonly UserMessage[]> =>
      turn('spliceInbox', target, start, deleteCount, inserted) as Promise<readonly UserMessage[]>
    const inbox: AgentHandle['inbox'] = Object.freeze({
      get nextTurn() { return pending('nextTurn') },
      get nextStep() { return pending('nextStep') },
      clear: () => turn('clearInbox') as Promise<void>,
      append: (target: InboxTarget, message: UserMessage) => splice(target, Number.MAX_SAFE_INTEGER, 0, [message]).then(() => undefined),
      prepend: (target: InboxTarget, message: UserMessage) => splice(target, 0, 0, [message]).then(() => undefined),
      replace: (messageId: string, message: UserMessage) => turn('replaceInInbox', messageId, message) as Promise<boolean>,
      remove: (messageId: string) => turn('removeFromInbox', messageId) as Promise<boolean>,
      splice,
    })
    const entry: Entry = {
      forgotten,
      handle: Object.freeze({
        id,
        session: port.session(id, ref.cwd),
        get ctx() { return scope(entry) },
        get options() { return turn('options') as Promise<AgentOptions> },
        get status() { return turn('status') as Promise<AgentStatus> },
        inbox,
        send,
        followup: (message: UserMessage) => send(message, 'next-turn', true),
        steer: (message: UserMessage) => send(message, 'next-step', true),
        inject: (message: UserMessage) => send(message, 'next-step', false),
        cancel: (cause: AgentCancelCause, options?: CancelOptions) => turn('cancel', cause, options ?? null) as Promise<void>,
        whenIdle: () => turn('whenIdle') as Promise<void>,
        runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => runMaintenance(port, id, task),
      }),
    }
    return entry
  }
}

/**
 * 占住空闲的 agent 做维护：宿主的流先给 `started`；任务结束时丢掉流，宿主随之放开；流里再来 `cancelled`（`agent.cancel`）时触发任务的
 * signal。占不到时（不空闲）`next()` 抛出宿主的错误。
 */
async function runMaintenance<T>(port: AgentPort, id: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const release = new AbortController()
  const cancelled = new AbortController()
  const signals = port.stream('turn', 'maintain', [id], release.signal)[Symbol.asyncIterator]()
  await signals.next()
  const watching = signals.next().then(
    ({ done }) => { if (done !== true) cancelled.abort(new Error('maintenance cancelled')) },
    () => { /* 放开时流以 abort 结束 */ },
  )
  try {
    return await task(cancelled.signal)
  } finally {
    release.abort()
    await watching
  }
}

/** 0.12 的 `meta` 里其余字段写血缘与继承的事件，插件不能写。 */
function rejectLineage(options: CreateAgentOptions): void {
  const { meta, seed, inheritedEventCount } = options as CreateAgentOptions & { seed?: unknown; inheritedEventCount?: unknown }
  const extra = Object.keys(meta ?? {}).filter((key) => key !== 'cwd' && key !== 'agentPreset')
  if (seed !== undefined || inheritedEventCount !== undefined || extra.length > 0) {
    throw new Error('ctx.agents.create only accepts meta.cwd and meta.agentPreset; plugins cannot write session lineage or seed events')
  }
}

/**
 * 正在跑 setup、宿主上还没建的会话 → setup 里定下的 Agent 预设（0.12 在 setup 里调 `agentPresets.mount(agent.ctx, id)`）。建会话时
 * 随它交给宿主，记进会话头；setup 之后就不再收。
 */
const settingUp = new Map<string, { preset?: string }>()

/** setup 里给还没建的会话定预设：这个会话正在 setup 时记下并返回 true，否则返回 false（会话已经建了，要经宿主换）。 */
export function presetDuringSetup(sessionId: string, preset: string): boolean {
  const pending = settingUp.get(sessionId)
  if (pending === undefined) return false
  pending.preset = preset
  return true
}

/**
 * 发布之前跑 setup，同 0.12：注册先于 `agent/created` 与第一步。setup 拿到的就是 `agent.ctx` 本身（0.12 的约定，插件会比较它的身份），
 * 所以续会话失败时，这次 setup 在已有 agent 上做的注册不单独撤销，随 agent 卸下一起撤。
 */
async function compose(agent: AgentHandle, setup: AgentSetup | undefined, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted()
  const commit = await setup?.(agent.ctx, agent)
  signal?.throwIfAborted()
  commit?.commit()
}

/** 中止时宿主答复的是自己的 `cancelled`：调用方中止了，抛 `signal.reason`（同其余带 signal 的调用和 0.12）。 */
export function asAbort(error: unknown, signal: AbortSignal | undefined): unknown {
  return signal?.aborted === true && (error as { code?: unknown } | null)?.code === 'cancelled' ? signal.reason : error
}

/** `ctx.agents`：服务按调用方追踪（`this.ctx` 是调用者的上下文），持有关系随调用者撤销。 */
export function agentsService(runtime: AgentRuntime, port: AgentPort): new (ctx: Context) => Service {
  const handles = (refs: unknown): AgentHandle[] => (refs as AgentRef[]).map((ref) => runtime.handle(ref))

  /** 持有：调用者撤销（插件停用、持有者卸下）时放手；只放手一次。同一个 agent 有多个持有者时，最后一个放手才放手宿主、卸下句柄。 */
  function own(ctx: Context, agent: AgentHandle): OwnedAgent {
    let released: Promise<void> | undefined
    // 先停下这一轮再撤注册：工具撤得太早，等着它的调用会记成工具不可用，这一轮还接着走下一步
    const release = (): Promise<void> => released ??= (
      !runtime.removeHolder(agent.id) ? Promise.resolve()
        : runtime.exiting ? Promise.resolve().then(() => runtime.forget(agent.id))
          : port.call('agents', 'dispose', [agent.id]).then(() => undefined).finally(() => runtime.forget(agent.id))
    )
    // 撤销等放手完成：父 agent 放手时要等它持有的都停下
    const stop = ctx.effect(() => () => release().catch((error: unknown) => { console.error(`[plugin-runtime] cannot dispose agent ${agent.id}:`, error) }), `agent ${agent.id}`)
    runtime.addHolder(agent.id)
    return {
      agent,
      dispose: async () => {
        await stop()
        await release()
      },
    }
  }

  /** 持有者在等待宿主时撤销了（插件停用）：没有别的持有者时这个 agent 没人拿着，当场放手，不留下持有关系。 */
  async function held(ctx: Context, agent: AgentHandle): Promise<OwnedAgent> {
    try {
      return own(ctx, agent)
    } catch (error) {
      if (runtime.holderCount(agent.id) === 0) await port.call('agents', 'dispose', [agent.id]).finally(() => runtime.forget(agent.id))
      throw error
    }
  }

  return class Agents extends Service {
    constructor(ctx: Context) {
      super(ctx, 'agents')
    }

    get(id: string): AgentHandle | undefined {
      return runtime.known(id)
    }

    async list(): Promise<AgentHandle[]> {
      return handles(await port.call('agents', 'list', []))
    }

    async roots(): Promise<AgentHandle[]> {
      return handles(await port.call('agents', 'roots', []))
    }

    isOwnedBy(id: string, owner: AgentHandle): Promise<boolean> {
      return port.call('agents', 'isOwnedBy', [id, owner.id]) as Promise<boolean>
    }

    async create(options: CreateAgentOptions = {}): Promise<OwnedAgent> {
      rejectLineage(options)
      // 与宿主同一条规则，先在本地拦下：目录要么由工作区定，要么自己给
      if (options.workspaceId !== undefined && options.meta?.cwd !== undefined) throw new Error('ctx.agents.create takes either meta.cwd or workspaceId, not both')
      const sessionId = options.sessionId ?? `session-${randomUUID()}`
      if (runtime.known(sessionId) !== undefined) throw new Error(`agent ${sessionId} already exists; use resume`)
      const cwd = options.meta?.cwd
      const owner = this.owner(options, sessionId)
      const agent = runtime.handle({ id: sessionId, ...cwd === undefined ? {} : { cwd } })
      const pending: { preset?: string } = options.meta?.agentPreset === undefined ? {} : { preset: options.meta.agentPreset }
      settingUp.set(sessionId, pending)
      try {
        await compose(agent, options.setup, options.signal)
        settingUp.delete(sessionId)
        const ref = await port.call('agents', 'create', [{
          sessionId,
          ...owner.parentAgent === undefined ? {} : { parentAgent: owner.parentAgent },
          ...cwd === undefined ? {} : { cwd },
          ...options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId },
          ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions },
          ...options.env === undefined ? {} : { env: options.env },
          ...options.listed === undefined ? {} : { listed: options.listed },
          ...options.title === undefined ? {} : { title: options.title },
          ...pending.preset === undefined ? {} : { agentPreset: pending.preset },
        }], options.signal, port.pluginOf(this.ctx)) as AgentRef
        port.session(ref.id, ref.cwd)
      } catch (error) {
        settingUp.delete(sessionId)
        await runtime.forget(sessionId)
        throw asAbort(error, options.signal)
      }
      return held(owner.ctx, agent)
    }

    async resume(options: ResumeAgentOptions): Promise<OwnedAgent> {
      const id = options.resumeSessionId
      const owner = this.owner(options, id)
      const live = runtime.known(id) !== undefined
      const agent = runtime.handle({ id })
      try {
        await compose(agent, options.setup, options.signal)
        const ref = await port.call('agents', 'resume', [{
          resumeSessionId: id,
          ...owner.parentAgent === undefined ? {} : { parentAgent: owner.parentAgent },
          ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions },
          ...options.env === undefined ? {} : { env: options.env },
        }], options.signal, port.pluginOf(this.ctx)) as AgentRef
        port.session(ref.id, ref.cwd)
      } catch (error) {
        if (!live) await runtime.forget(id)
        throw asAbort(error, options.signal)
      }
      return held(owner.ctx, agent)
    }

    /**
     * 持有者：明确给的 agent，或经 `agent.ctx.agents` 调用时的那个 agent，放手随它的上下文撤销；都没有时是调用的插件。
     * 自己不能持有自己：放手会等自己。
     */
    private owner(options: { readonly parentAgent?: AgentHandle }, id: string): { parentAgent?: string; ctx: Context } {
      const parentAgent = options.parentAgent?.id ?? runtime.agentOf(this.ctx)
      if (parentAgent === id) throw new Error(`agent ${id} cannot own itself`)
      return { ...parentAgent === undefined ? {} : { parentAgent }, ctx: options.parentAgent?.ctx ?? this.ctx }
    }

    currentInitiator(): AgentHandle | undefined {
      return runtime.initiators.getStore()
    }

    requireInitiator(): AgentHandle {
      const agent = runtime.initiators.getStore()
      if (agent === undefined) throw new Error('no initiating agent in this asynchronous chain')
      return agent
    }

    withInitiator<T>(agent: AgentHandle, operation: () => T): T {
      return runtime.initiators.run(agent, operation)
    }

    withoutInitiator<T>(operation: () => T): T {
      return runtime.initiators.run(undefined, operation)
    }
  }
}

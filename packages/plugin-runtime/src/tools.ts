/**
 * 工具在插件进程里的一半（0.12 `tools` 的写法）：`ctx.tools`、工具调用的句柄、工具体的执行与工具定义上的回调，以及 `tools/execute`、
 * `tools/post-execute`、`tools/result` 的监听者。排序、审批、沙箱与 fail-closed 都在宿主（crates/agent 的 turn 与 tool_hooks）；这里只翻译：
 *
 * - 结果值 `value` 不过线：工具体与监听者都在这个进程里，按调用留在句柄旁边，交给监听者时补上。
 * - `exec.signal` 过不了线：句柄的 `signal` 是这个进程里的取值。工具体与监听者运行时把宿主的取消（`callback.cancel`）合进去；`tools/execute` 的
 *   包装者换了 `signal` 时，它触发就取消这次 `next`（宿主丢掉下游，TS 工具体随之收到取消，核心工具被丢掉）。去不掉调用方的取消：
 *   宿主不再等时整条链都被丢掉。
 */
import { Service, type Context } from 'cordis'
import type { AgentHandle, AgentRef, JsonValue, PostToolDecision, ToolContent, ToolDefinition, ToolExecution, ToolExecutionInput, ToolExecutionModeInput, ToolExecutionResult, ToolFilter, ToolGroupSpec, ToolGuard, ToolGuardOptions, ToolRegistration, ToolRunContext, ToolSchema, UserMessage } from '@ftai/plugin-host-api'
import type { PostExecuteDecision, ToolExecuted, ToolExecutionMode, ToolExecution as WireExecution, ToolRequest, ToolResultData, ToolSettled } from '@ftai/plugin-host-api/generated'
import { parametersSchema } from './schema.js'
import { outputViolations } from './tool-output.js'

/** 工具调用句柄只留最近这么多个（拦截后没有执行的调用不会再用到）。 */
const MAX_EXECUTIONS = 1000
/** 句柄上默认的 `signal`：只在工具执行与包装者运行期间可能触发。 */
const NEVER_ABORTED = new AbortController().signal

/** runner 给这里的访问。 */
export interface ToolsPort {
  register(method: string, args: unknown[], plugin: string | undefined, callback?: (input: unknown, call: { readonly signal: AbortSignal }) => unknown, preset?: string): () => void
  call(method: string, args: unknown[], plugin: string | undefined, signal?: AbortSignal): Promise<any>
  agentHandle(ref: AgentRef): AgentHandle
  agentOf(ctx: Context): string | undefined
  pluginOf(ctx: Context): string | undefined
  /** 调用者所在的 Agent 预设（preset-scope.ts）。 */
  presetOf?(ctx: Context): string | undefined
  noteWorkingDirectory(id: string, cwd: string): void
  /** 在这个 agent 作为发起者的上下文里跑。 */
  runAs<T>(agent: AgentHandle, operation: () => T): T
  /** 这个扩展点在本进程有监听者。 */
  listening(point: string): boolean
}

interface Execution {
  readonly handle: ToolRunContext
  signal: AbortSignal
  /** 正在运行的 `tools/execute` 监听者数：只有这时可以换 `signal`（同 0.12 的 ToolDispatchExecution）。 */
  wrapping: number
  deferred: UserMessage[]
  concluding: boolean
  /** 工具体（或 `tools/post-execute` 换上）的结果值；不写进会话。 */
  value: JsonValue | undefined
}

/** 参数原文解析成 JSON（同 0.12 的 ToolExecution.arguments）；解析不了时保留原文。 */
function parseArguments(raw: string): unknown {
  try {
    // 冻结完整快照（同 0.12）：嵌套字段也改不了
    return deepFreeze(JSON.parse(raw) as unknown)
  } catch {
    return raw
  }
}

function fuse(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (a === NEVER_ABORTED || a === b) return b
  return b === NEVER_ABORTED ? a : AbortSignal.any([a, b])
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/** 只交出线上的字段：从 0.12 移植来的代码可能带着 `ContentBlock` 的其他字段，JS 写的插件还可能给出别的块。 */
function toolContent(block: ToolContent): ToolContent {
  switch (block.type) {
    case 'text': return { type: 'text', text: block.text }
    case 'image': return { type: 'image', attachment: block.attachment }
    default: throw new Error(`tool output can only contain text and image blocks, got "${String((block as { type?: unknown }).type)}"`)
  }
}

function blocks(content: readonly ToolContent[]): ToolContent[] {
  return content.map(toolContent)
}

/** 工具的结果值违反 `output`（0.12 的 `ToolOutputError`）。 */
class ToolOutputError extends Error {
  readonly code = 'INVALID_TOOL_OUTPUT'

  constructor(tool: string, violations: readonly string[]) {
    super(`tool "${tool}" returned invalid output: ${violations.join('; ')}`)
    this.name = 'ToolOutputError'
  }
}

/** 取消时 `next` 交给包装者的结果（0.12 的 toolAbortedResult）。 */
const ABORTED_DATA: ToolResultData = {
  content: [{ type: 'text', text: 'Error: tool call aborted' }],
  isError: true,
  error: { message: 'tool call aborted', info: { name: 'AbortError', code: 'ABORTED' } },
}

function contextsOf(contexts: readonly UserMessage[] | undefined): { additionalContexts?: UserMessage[] } {
  return contexts === undefined || contexts.length === 0 ? {} : { additionalContexts: [...contexts] }
}

export class ToolRuntime {
  private readonly executions = new Map<string, Execution>()
  /** 本进程注册的工具（`<agent>\0<名字>`，全局的 agent 是空串）：`value` 换了之后按它的 `output` 校验与渲染。 */
  private readonly definitions = new Map<string, ToolDefinition>()

  constructor(private readonly port: ToolsPort) {}

  private execution(wire: WireExecution): Execution {
    let entry = this.executions.get(wire.token)
    if (entry !== undefined) {
      // 按访问顺序挤：正在执行、正被取用的调用不会因为后来的句柄多而丢掉身份
      this.executions.delete(wire.token)
      this.executions.set(wire.token, entry)
    } else {
      const created: Execution = {
        // 冻结句柄：只有 `signal` 经下面的访问器在包装者运行期间可换，其余都改不了（调用身份与参数）
        handle: Object.freeze({
          token: wire.token,
          callId: wire.callId,
          rootCallId: wire.rootCallId ?? wire.callId,
          name: wire.name,
          arguments: parseArguments(wire.arguments),
          agent: this.port.agentHandle(wire.agent),
          ...wire.model === undefined ? {} : { model: wire.model },
          get signal() { return created.signal },
          set signal(signal: AbortSignal) {
            if (created.wrapping === 0 || !(signal instanceof AbortSignal)) throw new TypeError('exec.signal can only be replaced with an AbortSignal inside tools/execute')
            created.signal = signal
          },
          deferContext(context: UserMessage) {
            if (typeof context.source?.kind !== 'string') throw new TypeError('a deferred context needs a source with a string kind')
            if (context.source.kind === 'user') throw new TypeError('a deferred context cannot have source kind user')
            created.deferred.push(context)
          },
          concludeTurn() { created.concluding = true },
        }),
        signal: NEVER_ABORTED,
        wrapping: 0,
        deferred: [],
        concluding: false,
        value: undefined,
      }
      entry = created
      this.executions.set(wire.token, entry)
      if (this.executions.size > MAX_EXECUTIONS) this.executions.delete(this.executions.keys().next().value as string)
    }
    return entry
  }

  /** 同一次调用总是同一个句柄。 */
  handle(wire: WireExecution): ToolExecution {
    return this.execution(wire).handle
  }

  /** `tools/result` 的监听参数。 */
  settledArgs({ exec, result }: ToolSettled): unknown[] {
    const entry = this.execution(exec)
    return [entry.handle, this.view(result, entry.value)]
  }

  /** 交给插件的结果：线上的样子补上 `value`。 */
  private view(result: ToolResultData, value: JsonValue | undefined): ToolExecutionResult {
    return deepFreeze({ ...result, ...result.isError || value === undefined ? {} : { value } }) as unknown as ToolExecutionResult
  }

  /**
   * 校验结果值，记下它的副本（冻结的是副本，工具自己的对象不动），渲染成给模型看的内容（0.12 的 createSuccessResult）。
   */
  private render(definition: ToolDefinition, entry: Execution, candidate: unknown): ToolContent[] {
    const violations = outputViolations(definition.output.schema, candidate)
    if (violations.length > 0) throw new ToolOutputError(definition.name, violations)
    const value = deepFreeze(structuredClone(candidate)) as JsonValue
    let rendered: readonly ToolContent[]
    try {
      rendered = definition.output.render(entry.handle.arguments as never, value as never)
    } catch (error) {
      throw new ToolOutputError(definition.name, [`output.render failed: ${error instanceof Error ? error.message : String(error)}`])
    }
    const content = blocks(rendered)
    entry.value = value
    return content
  }

  /** 监听者运行期间句柄的 `signal` 带上宿主的取消（这一轮取消、等这个监听者超时）；结束时恢复。 */
  async withSignal<T>(wire: WireExecution, signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
    const entry = this.execution(wire)
    const saved = entry.signal
    entry.signal = fuse(saved, signal)
    try {
      return await run()
    } finally {
      entry.signal = saved
    }
  }

  /** 取走工具体与包装者留下的上下文，带上结束这一轮的标记（只在成功时）。 */
  private withMarks(entry: Execution, data: ToolResultData): ToolResultData {
    const deferred = entry.deferred.splice(0)
    return {
      ...data,
      ...contextsOf([...deferred, ...data.additionalContexts ?? []]),
      ...!data.isError && entry.concluding ? { concludesTurn: true } : {},
    }
  }

  private async execute(definition: ToolDefinition, exec: WireExecution, cwd: string, signal: AbortSignal): Promise<ToolResultData> {
    const entry = this.execution(exec)
    const { handle } = entry
    this.port.noteWorkingDirectory(exec.agent.id, cwd)
    // 宿主不再等这次执行（轮次取消、超时）：触发句柄上的 `exec.signal`，与包装者换上的合在一起
    const saved = entry.signal
    entry.signal = fuse(saved, signal)
    try {
      const args = handle.arguments
      const value = await this.port.runAs(handle.agent, () => definition.execute(args as never, handle))
      return this.withMarks(entry, { content: this.render(definition, entry, value), isError: false })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return this.withMarks(entry, {
        content: [{ type: 'text', text: message }],
        isError: true,
        ...error instanceof ToolOutputError ? { error: { message, info: { name: error.name, code: error.code } } } : {},
      })
    } finally {
      entry.signal = saved
      // 之后还用得到句柄的（结果的回调与监听者，`ctx.tools.execute` 发起的调用要取 `value`）留着，等 MAX_EXECUTIONS 挤掉；都没有时立刻回收
      const later = definition.finalizeContent !== undefined || exec.model === undefined || ['tools/execute', 'tools/post-execute', 'tools/result'].some((point) => this.port.listening(point))
      if (!later) this.executions.delete(exec.token)
    }
  }

  /** `tools.register` 的回调：执行，或工具定义上声明了的回调（见 `ToolRequest`）。没声明的宿主不会来问。 */
  private async answer(definition: ToolDefinition, request: ToolRequest, signal: AbortSignal): Promise<unknown> {
    switch (request.op) {
      case 'execute': return this.execute(definition, request.exec, request.cwd, signal)
      case 'finalize': {
        const entry = this.execution(request.exec)
        const content = await this.withSignal(request.exec, signal, () => definition.finalizeContent?.(entry.handle, this.view(request.result, entry.value)))
        return content === undefined ? null : blocks(content)
      }
      case 'classify': return typeof definition.isConcurrencySafe === 'function' && await definition.isConcurrencySafe(parseArguments(request.arguments) as never) === true
      case 'present-call': return await definition.presentCall?.(parseArguments(request.arguments) as never) ?? null
      case 'present-result': return await definition.presentResult?.(parseArguments(request.arguments) as never, deepFreeze(request.result)) ?? null
    }
  }

  private register(definition: ToolDefinition, agent: string | undefined, plugin: string | undefined, preset?: string): () => void {
    const { timeoutMs } = definition
    if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) throw new Error(`tool "${definition.name}": timeoutMs must be a positive number`)
    const schema: ToolSchema = { name: definition.name, description: definition.description, parameters: parametersSchema(definition.parameters) }
    const registration: ToolRegistration = {
      ...agent === undefined ? {} : { agent },
      schema,
      needsApproval: definition.needsApproval ?? false,
      ...definition.sandboxEscalation === true ? { sandboxEscalation: true } : {},
      // 工具定义沿用 0.12 的名字 isConcurrencySafe，线上叫 concurrencySafe；函数形式每次按参数问
      ...definition.isConcurrencySafe === true ? { concurrencySafe: true } : {},
      ...typeof definition.isConcurrencySafe === 'function' ? { classify: true } : {},
      ...timeoutMs === undefined ? {} : { timeoutMs: Math.ceil(timeoutMs) },
      ...definition.finalizeContent === undefined ? {} : { finalizeContent: true },
      ...definition.presentCall === undefined ? {} : { presentCall: true },
      ...definition.presentResult === undefined ? {} : { presentResult: true },
      ...definition.deferLoading === undefined ? {} : { deferLoading: definition.deferLoading },
    }
    const key = `${agent ?? ''}\0${definition.name}`
    // 宿主确认注册（同名会抛）之后才记下定义，失败的注册不能盖掉还活着的那个工具的定义
    const unregister = this.port.register('register', [registration], plugin, (input, call) => this.answer(definition, input as ToolRequest, call.signal), preset)
    this.definitions.set(key, definition)
    return () => {
      // 只删自己那一份
      if (this.definitions.get(key) === definition) this.definitions.delete(key)
      unregister()
    }
  }

  /** 这次调用的工具在本进程注册的定义；核心工具或别的进程的没有。 */
  private definitionOf(exec: ToolExecution): ToolDefinition | undefined {
    return this.definitions.get(`${exec.agent.id}\0${exec.name}`) ?? this.definitions.get(`\0${exec.name}`)
  }

  /**
   * `tools/execute` 的一个监听者。`next` 可以再调用一次重试（同 0.12），前一次没结束时报错。`requestNext` 向宿主要下游的结果，带着此刻的
   * `exec.signal`：它触发时宿主丢掉下游。
   */
  async invokeExecute(listener: (...args: any[]) => unknown, wire: WireExecution, signal: AbortSignal, requestNext: (signal: AbortSignal) => Promise<unknown>): Promise<ToolResultData> {
    const entry = this.execution(wire)
    const saved = entry.signal
    entry.signal = fuse(saved, signal)
    entry.wrapping++
    let running = false
    let last: { readonly view: ToolExecutionResult; readonly data: ToolResultData } | undefined
    const next = async (): Promise<ToolExecutionResult> => {
      if (running) throw new Error('next() is still running')
      running = true
      try {
        const data = await requestNext(entry.signal).then((answer) => answer as ToolResultData, (error: unknown) => {
          // 这次 `next` 被取消：下游已经丢掉了（或没有开始），同工具体因取消结束
          if (entry.signal.aborted) return ABORTED_DATA
          throw error
        })
        last = { view: this.view(data, entry.value), data }
        return last.view
      } finally {
        running = false
      }
    }
    try {
      const returned = await this.port.runAs(entry.handle.agent, () => listener(entry.handle, next)) as ToolExecutionResult
      return last !== undefined && returned === last.view ? this.withMarks(entry, last.data) : this.authored(entry, returned)
    } finally {
      entry.wrapping--
      entry.signal = saved
    }
  }

  /** 包装者自己写的结果（0.12 的 normalizeDispatchResult）。成功的结果给 `value` 时按工具的 `output` 校验与渲染，核心工具只能给 `content`。 */
  private authored(entry: Execution, returned: ToolExecutionResult): ToolResultData {
    if (typeof returned !== 'object' || returned === null) throw new TypeError('tools/execute must return a tool result')
    const shared = { ...returned.meta === undefined ? {} : { meta: returned.meta }, ...contextsOf(returned.additionalContexts) }
    if (returned.isError === true) return this.withMarks(entry, { content: blocks(returned.content), isError: true, error: returned.error, ...shared })
    if (returned.value !== undefined) {
      const definition = this.definitionOf(entry.handle)
      if (definition !== undefined) return this.withMarks(entry, { content: this.render(definition, entry, returned.value), isError: false, ...shared })
    }
    if (!Array.isArray(returned.content)) throw new TypeError('a tool result needs content')
    entry.value = undefined
    return this.withMarks(entry, { content: blocks(returned.content), isError: false, ...shared })
  }

  /** `tools/post-execute` 的一个监听者。 */
  invokePost(listener: (...args: any[]) => unknown, { exec, result }: ToolSettled, signal: AbortSignal, requestNext: () => Promise<unknown>): Promise<PostExecuteDecision> {
    const entry = this.execution(exec)
    const view = this.view(result, entry.value)
    let called = false
    const next = (): Promise<unknown> => {
      if (called) return Promise.reject(new Error('next() called multiple times'))
      called = true
      return requestNext()
    }
    return this.withSignal(exec, signal, async () => {
      const decision = await this.port.runAs(entry.handle.agent, () => listener(entry.handle, view, next)) as PostToolDecision
      return this.decision(entry, view, decision)
    })
  }

  /** 监听者的结论换成线上的样子；不对的抛错，宿主按这次调用的结果拿不到处理（fail-closed）。 */
  private decision(entry: Execution, view: ToolExecutionResult, decision: PostToolDecision): PostExecuteDecision {
    if (typeof decision !== 'object' || decision === null) throw new TypeError('tools/post-execute must return a decision')
    const contexts = contextsOf(decision.additionalContexts)
    if (decision.kind === 'block') {
      entry.value = undefined
      return { kind: 'block', feedback: blocks(decision.feedback), ...contexts }
    }
    if (decision.kind !== 'accept') throw new TypeError(`unknown tools/post-execute decision ${String((decision as { kind?: unknown }).kind)}`)
    if (decision.value !== undefined && decision.content !== undefined) throw new TypeError('a tools/post-execute decision cannot replace both value and content')
    if (decision.value !== undefined) {
      if (view.isError) throw new TypeError('tools/post-execute cannot replace the value of a failed result')
      const definition = this.definitionOf(entry.handle)
      if (definition === undefined) throw new TypeError(`tool "${entry.handle.name}" has no output in this process, so its value cannot be replaced`)
      return { kind: 'accept', content: this.render(definition, entry, decision.value), ...contexts }
    }
    return { kind: 'accept', ...decision.content === undefined ? {} : { content: blocks(decision.content) }, ...contexts }
  }

  /** `ctx.tools`（按调用方追踪：`this.ctx` 是调用者的上下文，注册随它撤销）。 */
  readonly service: new (ctx: Context) => Service = ((runtime: ToolRuntime) => class Tools extends Service {
    constructor(ctx: Context) {
      super(ctx, 'tools')
    }

    /**
     * 在 `agent.ctx.tools` 上调用时只对那个 agent 生效。只收定义：dsh 0.2.2-rc.1 起的第二个参数（`{ when }`，按会话决定工具出不出现）
     * 不支持，传了就抛错，免得照 dsh 写的插件以为工具会按条件收起、实际总在。
     */
    register(definition: ToolDefinition, ...options: unknown[]): () => void {
      if (options.some((option) => option !== undefined)) {
        throw new TypeError(`tools.register(${definition.name}) takes only the tool definition: registration options such as \`when\` are not supported; hide tools per agent with agent.ctx.tools.restrict`)
      }
      return this.ctx.effect(() => runtime.register(definition, runtime.port.agentOf(this.ctx), runtime.port.pluginOf(this.ctx), runtime.port.presetOf?.(this.ctx)), `tools.register(${definition.name})`)
    }

    /** 这个插件按需加载的工具在索引表里的说明；按插件算，在 `agent.ctx.tools` 上调用也一样。 */
    describe(group: ToolGroupSpec): () => void {
      return this.ctx.effect(() => runtime.port.register('describe', [group], runtime.port.pluginOf(this.ctx)), 'tools.describe')
    }

    /** 收起工具只能按 agent（同 0.12：`ctx.tools.restrict` 全局调用报错）。 */
    restrict(filter: ToolFilter): () => void {
      const agent = runtime.port.agentOf(this.ctx)
      if (agent === undefined) throw new Error('tools.restrict only works on agent.ctx.tools')
      return this.ctx.effect(() => runtime.port.register('restrict', [agent, filter], undefined), 'tools.restrict')
    }

    guard(guard: ToolGuard, options?: ToolGuardOptions): () => void {
      const agent = runtime.port.agentOf(this.ctx) ?? null
      return this.ctx.effect(() => runtime.port.register('guard', [agent, options?.failClosed === true], runtime.port.pluginOf(this.ctx), async (input, call) => {
        const handle = runtime.handle(input as WireExecution)
        const reason = await runtime.withSignal(input as WireExecution, call.signal, () => runtime.port.runAs(handle.agent, () => guard(handle)))
        if (reason !== undefined && typeof reason !== 'string') throw new TypeError('a tool guard returns a reason string or undefined')
        return reason ?? null
      }, runtime.port.presetOf?.(this.ctx)), 'tools.guard')
    }

    async get(name: string, scope?: AgentHandle): Promise<ToolSchema | undefined> {
      return await runtime.port.call('get', [name, scope?.id ?? null], runtime.port.pluginOf(this.ctx)) as ToolSchema | null ?? undefined
    }

    schemas(scope?: AgentHandle): Promise<ToolSchema[]> {
      return runtime.port.call('schemas', [scope?.id ?? null], runtime.port.pluginOf(this.ctx))
    }

    async executionMode(exec: ToolExecutionModeInput): Promise<ToolExecutionMode> {
      const args = JSON.stringify(exec.arguments) as string | undefined
      if (args === undefined) return { kind: 'exclusive' }
      return runtime.port.call('executionMode', [{ name: exec.name, arguments: args, ...exec.agent === undefined ? {} : { agent: exec.agent.id } }], runtime.port.pluginOf(this.ctx))
    }

    async execute(exec: ToolExecutionInput): Promise<ToolExecutionResult> {
      let args: string | undefined
      try {
        args = JSON.stringify(exec.arguments) as string | undefined
      } catch {
        args = undefined
      }
      if (args === undefined) {
        const message = 'tool execution arguments must be losslessly JSON-serializable'
        return runtime.view({ content: [{ type: 'text', text: `Error: ${message}` }], isError: true, error: { message } }, undefined)
      }
      const input = { callId: exec.callId, ...exec.rootCallId === undefined ? {} : { rootCallId: exec.rootCallId }, name: exec.name, arguments: args, agent: exec.agent.id }
      try {
        const { token, result } = await runtime.port.call('execute', [input], runtime.port.pluginOf(this.ctx), exec.signal) as ToolExecuted
        const value = runtime.executions.get(token)?.value
        // 这次调用走完了（`tools/result` 的通知先于这个答复到达）
        runtime.executions.delete(token)
        return runtime.view(result, value)
      } catch (error) {
        // 同 0.12：取消也是失败的结果，不是拒绝
        if (exec.signal.aborted) return runtime.view(ABORTED_DATA, undefined)
        throw error
      }
    }
  })(this)
}

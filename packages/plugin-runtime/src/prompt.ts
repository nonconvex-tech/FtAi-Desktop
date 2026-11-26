/**
 * `ctx.systemPrompt` 在插件进程里的实现（接口与和 0.12 的差别在 `@ftai/plugin-host-api` 的 prompt.ts）。组装在宿主上（Agent 核心的
 * assembly.rs）；这里把注册转给宿主，函数形式的取值留作回调，宿主在每一步组装之前经它们取值。
 *
 * 方法写在原型上：cordis 经服务访问时 `this.ctx` 是调用者的上下文，注册随调用者撤销，在 `agent.ctx` 上调用时只对那个 agent 生效。
 * @module
 */
import { Service, type Context } from 'cordis'
import {
  CONTEXT_ORDERS, SECTION_ORDERS,
  type AgentHandle, type AgentRef, type AssembleContext, type PromptAssembly, type PromptContext, type PromptContextOrderName,
  type PromptScope, type PromptSection, type PromptSectionOrderName, type SystemPromptService, type ToolProviderResult,
} from '@ftai/plugin-host-api'

type Callback = (input: unknown, call: { readonly signal: AbortSignal }) => unknown

/** 对外的依赖，由 runner 提供。 */
export interface PromptPort {
  register(service: 'systemPrompt', method: string, args: unknown[], plugin: string | undefined, callback?: Callback, preset?: string): () => void
  call(service: 'systemPrompt', method: string, args: unknown[], plugin: string | undefined, signal?: AbortSignal): Promise<unknown>
  pluginOf(ctx: Context): string | undefined
  /** 调用者所在的 Agent 预设（preset-scope.ts）。 */
  presetOf?(ctx: Context): string | undefined
  /** 调用者是 `agent.ctx` 时给出 agent id。 */
  agentOf(ctx: Context): string | undefined
  handle(ref: AgentRef): AgentHandle
  /** 在这个 agent 作为发起者的上下文里调用。 */
  runAs<T>(agent: AgentHandle | undefined, operation: () => T): T
}

const VARIABLE_NAME = /^[a-z][a-z0-9_]*$/

export function systemPromptService(port: PromptPort): new (ctx: Context) => Service {
  /** 取值函数留作回调：宿主给的作用域换成 0.12 的 `AssembleContext`。 */
  const provider = (provide: (context: AssembleContext) => unknown): Callback => (input, { signal }) => {
    const { agent: ref } = input as PromptScope
    const agent = ref === undefined ? undefined : port.handle(ref)
    return port.runAs(agent, () => provide({ ...agent === undefined ? {} : { agent, scope: agent }, signal }))
  }

  /** 线上的 `order` 是整数。 */
  function checkOrder(kind: string, { name, order }: { name: string; order: number }): void {
    if (!Number.isSafeInteger(order)) throw new TypeError(`prompt ${kind} "${name}" order must be an integer`)
  }

  return class SystemPrompt extends Service implements SystemPromptService {
    constructor(ctx: Context) {
      super(ctx, 'systemPrompt')
    }

    private register(method: string, args: unknown[], callback: Callback | undefined, label: string): () => void {
      return this.ctx.effect(() => port.register('systemPrompt', method, [port.agentOf(this.ctx) ?? null, ...args], port.pluginOf(this.ctx), callback, port.presetOf?.(this.ctx)), label)
    }

    section(section: PromptSection): () => void {
      checkOrder('section', section)
      const { name, order, text, interpolate, complete } = section
      const spec = { name, order, interpolate, complete }
      const label = `systemPrompt.section(${name})`
      return typeof text === 'function' ? this.register('section', [spec], provider(text), label) : this.register('section', [{ ...spec, text }], undefined, label)
    }

    getSectionOrder(name: PromptSectionOrderName): number {
      return SECTION_ORDERS[name]
    }

    getContextOrder(name: PromptContextOrderName): number {
      return CONTEXT_ORDERS[name]
    }

    context(context: PromptContext): () => void {
      checkOrder('context', context)
      const { name, order, text, interpolate, required } = context
      const spec = { name, order, interpolate, required }
      const label = `systemPrompt.context(${name})`
      return typeof text === 'function' ? this.register('context', [spec], provider(text), label) : this.register('context', [{ ...spec, text }], undefined, label)
    }

    suppressRuntimeContext(): () => void {
      return this.register('suppressRuntimeContext', [], undefined, 'systemPrompt.suppressRuntimeContext()')
    }

    tools(provide: (context: AssembleContext) => ToolProviderResult | Promise<ToolProviderResult>): () => void {
      return this.register('tools', [], provider(provide), 'systemPrompt.tools()')
    }

    variable(name: string, provide: (context: AssembleContext) => string | undefined | Promise<string | undefined>): () => void {
      if (!VARIABLE_NAME.test(name)) throw new Error(`invalid prompt variable name "${name}" (must match ${String(VARIABLE_NAME)})`)
      return this.register('variable', [name], provider(provide), `systemPrompt.variable(${name})`)
    }

    async refreshContext(assembly: PromptAssembly, context: AssembleContext = {}): Promise<PromptAssembly> {
      return await port.call('systemPrompt', 'refreshContext', [assembly, context.scope?.id ?? null], port.pluginOf(this.ctx), context.signal) as PromptAssembly
    }

    async assemble(context: AssembleContext = {}): Promise<PromptAssembly> {
      return await port.call('systemPrompt', 'assemble', [context.scope?.id ?? null], port.pluginOf(this.ctx), context.signal) as PromptAssembly
    }
  }
}

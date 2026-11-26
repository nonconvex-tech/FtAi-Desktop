/**
 * 宿主服务在插件进程里的代理（扩展点表的 `services!`，生成的元数据在 generated/host-points.ts 的 `HOST_SERVICES`）。
 *
 * 没有另包一层的服务（`wrapped: false`）按元数据自动建代理：插件经 `ctx.<服务名>.<方法>(...)` 调用，`call` 方法转成
 * 对宿主的请求，`register` 方法转成一项挂在调用者作用域上的注册（返回撤销函数，插件停用时随作用域撤销）；带回调的
 * 注册把最后一个函数参数当作回调；`stream` 方法返回逐条结果的 `AsyncIterable`；`call` 与 `stream` 的最后一个参数是
 * `AbortSignal` 时把它当作取消信号。核心新增服务时，插件进程不改代码就能用上。
 */
import { Service, type Context } from 'cordis'

export type MethodKind = 'call' | 'register' | 'stream'

/** 一项注册的撤销函数。`ready` 在宿主收下时兑现，校验不过时以宿主的错误拒绝。 */
export interface RegisteredOnHost {
  (): void
  readonly ready?: Promise<void>
}

/** 代理对宿主的访问，由 runner 提供（测试里换成假的）。 */
export interface HostPort {
  /** 普通调用：`signal` 触发时宿主丢掉这次调用，Promise 以 `cancelled` 拒绝。 */
  call(service: string, method: string, args: unknown[], plugin: string | undefined, signal?: AbortSignal): Promise<unknown>
  /** `callback` 的第二个参数在宿主不再等这次调用时触发；回调要流式给出时返回 `AsyncIterable`。 */
  register(service: string, method: string, args: unknown[], plugin: string | undefined, callback: ((input: unknown, signal: AbortSignal) => unknown) | undefined, preset?: string): RegisteredOnHost
  /** 流式调用：每次迭代向宿主发一次请求（streams.ts）。 */
  stream(service: string, method: string, args: unknown[], plugin: string | undefined, signal: AbortSignal | undefined): AsyncIterable<unknown>
  /** 调用者所属的插件。 */
  pluginOf(ctx: Context): string | undefined
  /** 调用者所在的 Agent 预设（做在预设上的注册只对这个预设的会话生效，preset-scope.ts）；测试里的假宿主可以不给。 */
  presetOf?(ctx: Context): string | undefined
}

/** 按元数据建一个服务类：插件进程在宿主报告这个服务可用时提供它，不可用时撤销。 */
export function proxyService(name: string, methods: Readonly<Record<string, MethodKind>>, host: HostPort): new (ctx: Context) => Service {
  class HostService extends Service {
    constructor(ctx: Context) {
      super(ctx, name)
    }
  }
  for (const [method, kind] of Object.entries(methods)) {
    // 方法挂在原型上：cordis 经服务访问时 `this.ctx` 是调用者的上下文，注册随调用者撤销
    const value = {
      call: function (this: Service, ...args: unknown[]): Promise<unknown> {
        const signal = args.at(-1) instanceof AbortSignal ? args.pop() as AbortSignal : undefined
        return host.call(name, method, args, host.pluginOf(this.ctx), signal)
      },
      register: function (this: Service, ...args: unknown[]): () => void {
        const callback = typeof args.at(-1) === 'function' ? args.pop() as (input: unknown, signal: AbortSignal) => unknown : undefined
        const plugin = host.pluginOf(this.ctx)
        const preset = host.presetOf?.(this.ctx)
        return this.ctx.effect(() => host.register(name, method, args, plugin, callback, preset), `${name}.${method}`)
      },
      stream: function (this: Service, ...args: unknown[]): AsyncIterable<unknown> {
        const signal = args.at(-1) instanceof AbortSignal ? args.pop() as AbortSignal : undefined
        return host.stream(name, method, args, host.pluginOf(this.ctx), signal)
      },
    }[kind]
    Object.defineProperty(HostService.prototype, method, { value, writable: true, configurable: true })
  }
  return HostService
}

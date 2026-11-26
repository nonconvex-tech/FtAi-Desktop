/**
 * 插件进程本身给插件的两件事：remote 方法里读这次调用（`ctx.invocation`），进程结束前的通知（`exit`）。
 * @module
 */

/** 这次 remote 调用（0.12 的 `RemoteInvocation`，没有 `peer`、`uplink`；`args` 按位置，不含最后的 `signal`）。 */
export interface RemoteCallInvocation {
  readonly request: {
    readonly namespace: string
    readonly method: string
    readonly args: readonly unknown[]
  }
  /** 接这次调用的服务名。 */
  readonly service: string
  /** 界面取消时触发，同方法的最后一个参数。 */
  readonly signal: AbortSignal
}

declare module 'cordis' {
  interface Context {
    /** `@Remote` 方法（含流式方法的迭代）与它发起的异步链路里是这次调用，其余地方是 undefined。 */
    readonly invocation: RemoteCallInvocation | undefined
  }

  interface Events {
    /**
     * 宿主结束插件进程之前（应用退出、装卸插件换进程）通知，`signal` 恒为 `SIGTERM`；之后撤销各插件。监听者最多等 1 秒，
     * 进程崩溃时送不到。收尾放进 `ctx.effect` 更合适：停用插件时也会跑。
     */
    exit(signal: 'SIGTERM'): void | Promise<void>
  }
}

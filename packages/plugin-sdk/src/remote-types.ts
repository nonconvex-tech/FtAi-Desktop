/**
 * 插件前端经 `ctx.remote` 调用插件后端（docs/rust-host/plugin-contract.md「前后端通信」）。只有类型，插件以 `import type` 引用，
 * 实现由应用提供（client-app 的 `services/rust/plugin-remote.rust.ts`）。
 *
 * - 命名空间：插件后端的 remote 服务挂成 `remote.<命名空间>` 服务，经 `ctx.remote.<命名空间>` 调用（插件顶层的 `inject` 写
 *   `remote`，用到命名空间的代码放在 `ctx.inject(['remote.<命名空间>'], …)` 里）。方法的调用签名由各插件 `ftai-plugin-remote`
 *   生成的 `lib/remote.d.ts` 扩充 {@link RemoteNamespaceMap} 给出。
 * - 请求/应答方法兑现为 {@link RemoteResult}，不抛异常；流式方法返回 {@link RemoteStream}。调用方可在最后另给一个
 *   `AbortSignal` 取消这次调用。
 * - 错误码：插件后端在 `@ftai/plugin-sdk/host` 的 `RemoteErrorDetailsMap` 登记的错误码，界面一侧原样可用，不必再登记一遍；
 *   另有宿主与连接自己的几种失败。
 * @module @ftai/plugin-sdk/remote
 *
 * 文末对 `cordis` 的 `Context` 扩充要求声明文件里留有对 cordis 的引用（同 features.ts）。
 */
/// <reference types="cordis" preserve="true" />
import type { RemoteErrorDetailsMap as HostRemoteErrorDetailsMap } from '@ftai/plugin-host-api'

/**
 * 界面一侧可能收到的错误码与 `details`：插件后端登记的（扩充 `@ftai/plugin-sdk/host` 的同名表），加上宿主与连接的失败。
 * 按 `error.code` 分支时 `error.details` 带上对应的类型。
 */
export interface RemoteErrorDetailsMap extends HostRemoteErrorDetailsMap {
  /** 与宿主的连接断开（宿主重启、页面与宿主之间的连接中断）。`$stream` 开的流随后自动重开。 */
  disconnected: {}
  /** 提供这个命名空间的插件已停用、卸载或正在重启：进行中的调用与流答它，不会自动重开。 */
  unavailable: {}
  /** 参数不合方法声明的类型（宿主在调用插件前核对）；`issues` 逐条写明。 */
  invalid_params: { readonly issues?: readonly string[] }
  /** 宿主自己出了没有预料到的错误；说明只给日志看。 */
  internal: {}
}

export type RemoteErrorCode = keyof RemoteErrorDetailsMap & string

/** 一次调用的失败：按错误码区分的联合，按 `code` 分支即可拿到对应的 `details`（没有参数的错误码是空对象）。 */
export type RemoteFailure = {
  [Code in RemoteErrorCode]: { readonly code: Code; readonly message: string; readonly details: RemoteErrorDetailsMap[Code] }
}[RemoteErrorCode]

/** 请求/应答方法的结果：成功给值，失败给错误码与说明；宿主连不上、命名空间已撤销同样折成失败。 */
export type RemoteResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: RemoteFailure }

/**
 * 流式方法的一次打开：逐条给值；失败时迭代抛出带 `code` 的错误（错误码同 {@link RemoteFailure}）。`dispose()` 或提前跳出
 * 循环即取消。不会自己重开，要跟随整个页面生命周期的用 `ctx.remote.$stream`。
 */
export interface RemoteStream<T> extends AsyncIterable<T> {
  dispose(): void
}

/** `$stream` 的打开与收尾。 */
export interface ReconnectingStreamOptions<Item> {
  /** 名字，只用于日志与报错。 */
  readonly name: string
  /** 打开一次（一般是调一个流式方法，把 `signal` 作为最后一个参数传下去）；`signal` 中止时它应安静地结束。 */
  readonly open: (signal: AbortSignal) => AsyncIterable<Item>
  /** 这一次自己正常结束时，交给调用方的错误；`accepted` 是这一次是否已经确认过条目。 */
  readonly ended: (accepted: boolean) => Error
}

/** `$stream` 给出的一条。 */
export interface ReconnectingStreamItem<Item> {
  readonly value: Item
  /** 确认这一条（一般是校验过开头的快照之后）：之后再断开，从头重试的等待时间清零。 */
  accept(): void
}

/** 断开后自动重开的流：每次重开从头给（流式方法一般以一份完整的快照开头）。只能有一个迭代者。 */
export interface ReconnectingStream<Item> extends AsyncIterable<ReconnectingStreamItem<Item>> {
  /** 停下，等迭代结束。 */
  dispose(): Promise<void>
}

/** 命名空间表：键是命名空间，值是方法的调用签名。各插件 `ftai-plugin-remote` 生成的 `lib/remote.d.ts` 扩充它。 */
export interface RemoteNamespaceMap {}

/** `ctx.remote`：命名空间按名字取，另有 `$stream`。 */
export interface ClientRemote extends RemoteNamespaceMap {
  /**
   * 开一个断开后自动重开的流：连接断开（`disconnected`）时按退避重开，这一次正常结束时抛出 `ended()` 给的错误，
   * 其余失败原样抛出、不再重开。
   */
  $stream<Item>(options: ReconnectingStreamOptions<Item>): ReconnectingStream<Item>
}

declare module 'cordis' {
  interface Context {
    remote: ClientRemote
  }
}

/**
 * 终端界面一半对后端 remote 的几样小工具，取代 0.12 的浏览器端包（`api-gateway` 的 `$stream`、
 * `typert-protocol` 的错误、`client-store` 的快照仓库）。后端是 Rust 宿主的核心插件 terminal-controller，
 * remote 命名空间 `terminal` 由应用提供：请求/应答方法给出结果信封，流式方法给出可迭代的流，失败带稳定的错误码。
 * @module @ftai/plugin-terminal-controller/client/stream
 */

/** remote 的一次失败：稳定的错误码、说明与界面要用的参数。 */
export interface RemoteFailure {
  readonly code: string
  readonly message: string
  readonly details?: unknown
}

/** 请求/应答方法的结果信封。 */
export type RemoteResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: RemoteFailure }

/** 流式方法给出的流：逐条给值，失败时迭代抛出带错误码的错误；`dispose()` 即取消。 */
export interface RemoteStream<T> extends AsyncIterable<T> {
  dispose(): void
}

/** 带错误码的失败（结果信封里的失败、流抛出的错误，或本插件自己的）；认不出时为 undefined。 */
export function failureOf(error: unknown): RemoteFailure | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const { code, message, details } = error as Partial<RemoteFailure>
  if (typeof code !== 'string') return undefined
  return { code, message: typeof message === 'string' ? message : code, details }
}

/** 与宿主的连接断开（宿主重启、页面与宿主之间的连接中断）：流会重开，不是终端自己的失败。 */
export function isDisconnected(error: unknown): boolean {
  return failureOf(error)?.code === 'disconnected'
}

/**
 * 提供终端的后端已停：「功能与插件」页停用终端时，宿主先撤下界面一半、再停后端，界面一半撤下之前开着的流与进行中的调用答
 * `unavailable`。不是终端自己的失败，也不是连接断开：不重开、不记错误。
 */
export function isStopped(error: unknown): boolean {
  return failureOf(error)?.code === 'unavailable'
}

/** 带错误码的错误，界面按码翻译。 */
export class TerminalError extends Error implements RemoteFailure {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message)
    this.name = 'TerminalError'
  }
}

/** 拆开结果信封，失败抛出带错误码的错误。 */
export function valueOf<T>(result: RemoteResult<T>): T {
  if (!result.ok) throw new TerminalError(result.error.code, result.error.message, result.error.details)
  return result.value
}

/** 可订阅的状态（视图按它重绘）。 */
export interface SnapshotStore<T> {
  getSnapshot(): T
  set(value: T): void
  /** @returns 取消订阅。 */
  subscribe(listener: () => void): () => void
}

export function createSnapshotStore<T>(initial: T): SnapshotStore<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    set(next) {
      value = next
      for (const listener of [...listeners]) {
        try { listener() } catch (error) { console.error('[terminal] state listener failed', error) }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** 断开后重开的流的一条：`generation` 是第几次打开，`signal` 在这条连接结束时中止。 */
export interface StreamItem<T> {
  readonly value: T
  readonly generation: number
  readonly signal: AbortSignal
}

export interface ReconnectingStream<T> extends AsyncIterable<StreamItem<T>> {
  /** 停下并等迭代结束。 */
  dispose(): Promise<void>
}

export interface ReconnectingStreamOptions<T> {
  /** 打开一条连接；`signal` 中止时它应安静地结束。 */
  open(signal: AbortSignal): AsyncIterable<T>
  /** 连接自己正常结束时的错误（终端的流不会自己结束）。 */
  ended(): Error
  /** 连接断开、准备重开时。 */
  carrierFailed?(): void
}

const REOPEN_BASE_MS = 500
const REOPEN_MAX_MS = 10_000

/**
 * 断开后按退避重开的流（同 0.12 的 `$stream`）：每次打开是一个代次，新代次从头给（终端的输出流以屏幕快照开头）。
 * 连接断开时报 `carrierFailed` 并重开；连接正常结束按 `ended()` 失败；其余失败原样抛出、不再重开。
 * Rust 宿主的流没有逐条确认：调用方慢慢取时，后面的帧在页面里排着。
 */
export function reconnectingStream<T>(options: ReconnectingStreamOptions<T>): ReconnectingStream<T> {
  const lifetime = new AbortController()
  const finished = Promise.withResolvers<void>()
  let started = false

  async function* iterate(): AsyncGenerator<StreamItem<T>> {
    started = true
    try {
      let generation = 0
      let delay = REOPEN_BASE_MS
      while (!lifetime.signal.aborted) {
        const connection = new AbortController()
        const release = (): void => { connection.abort() }
        lifetime.signal.addEventListener('abort', release, { once: true })
        generation += 1
        try {
          for await (const value of options.open(connection.signal)) {
            delay = REOPEN_BASE_MS
            yield { value, generation, signal: connection.signal }
          }
          if (lifetime.signal.aborted) return
          throw options.ended()
        } catch (error) {
          if (lifetime.signal.aborted) return
          if (!isDisconnected(error)) throw error
          options.carrierFailed?.()
        } finally {
          connection.abort()
          lifetime.signal.removeEventListener('abort', release)
        }
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            clearTimeout(timer)
            lifetime.signal.removeEventListener('abort', wake)
            resolve()
          }
          const timer = setTimeout(wake, delay)
          lifetime.signal.addEventListener('abort', wake, { once: true })
        })
        delay = Math.min(delay * 2, REOPEN_MAX_MS)
      }
    } finally {
      finished.resolve()
    }
  }

  return {
    [Symbol.asyncIterator]: iterate,
    dispose() {
      lifetime.abort()
      if (!started) finished.resolve()
      return finished.promise
    },
  }
}

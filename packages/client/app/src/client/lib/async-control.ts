export type AsyncControlOptions = {
  signal?: AbortSignal
  timeoutMs?: number
}

export class AsyncTimeoutError extends Error {
  constructor() {
    super("The operation timed out")
    this.name = "TimeoutError"
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

export function isAsyncTimeoutError(error: unknown): error is AsyncTimeoutError {
  return error instanceof Error && error.name === "TimeoutError"
}

function abortError(): Error {
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  return error
}

/**
 * 让不可取消的底层 Promise 对调用方表现为可取消、可超时。
 * 底层任务仍会自行收尾，但调用链不会继续占住 UI 的 streaming 状态。
 */
export function awaitWithControl<T>(
  promise: Promise<T>,
  options: AsyncControlOptions = {},
): Promise<T> {
  const { signal, timeoutMs } = options
  const timeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : undefined

  if (!signal && timeout === undefined) return promise

  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    const settle = (callback: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      callback()
    }
    const onAbort = () => settle(() => reject(abortError()))

    // 即使 signal 已中断，也先给底层 Promise 挂上 reject handler，避免它稍后形成未处理拒绝。
    promise.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    )

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    if (timeout !== undefined) {
      timer = setTimeout(() => settle(() => reject(new AsyncTimeoutError())), timeout)
    }
  })
}

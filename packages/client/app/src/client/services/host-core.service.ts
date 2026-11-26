/**
 * 面向一方插件的 Rust 宿主核心协议调用包装（由 `@ftai/plugin-sdk-internal/app` 经 `internal-api.ts` 转出）。
 */
import type { HostCoreResult, HostCoreStream } from '@ftai/plugin-sdk-internal/app'
import { RustHostError, rustRequest, rustStream } from './rust/rust-client'

export async function invokeHostCore<T = unknown>(
  method: string,
  params?: unknown,
  signal?: AbortSignal,
): Promise<HostCoreResult<T>> {
  try {
    const value = (await rustRequest<T>(method, params, signal)) as T
    return { ok: true, value }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    const failure = error instanceof RustHostError
      ? error
      : new RustHostError('unavailable', error instanceof Error ? error.message : String(error))
    const details = (failure.details && typeof failure.details === 'object' ? failure.details : {}) as Record<string, unknown>
    return { ok: false, error: { code: failure.code, message: failure.message, details } }
  }
}

export function streamHostCore<T = unknown>(
  method: string,
  params?: unknown,
  signal?: AbortSignal,
): HostCoreStream<T> {
  const controller = new AbortController()
  if (signal?.aborted === true) controller.abort()
  else signal?.addEventListener('abort', () => { controller.abort() }, { once: true })

  const items: T[] = []
  let done = false
  let failure: unknown
  let wake: (() => void) | undefined

  void rustStream<T>(
    method,
    params ?? null,
    (value) => {
      items.push(value)
      wake?.()
    },
    controller.signal,
  ).then(
    () => { done = true },
    (error: unknown) => {
      failure = error
      done = true
    },
  ).finally(() => wake?.())

  async function* iterate(): AsyncGenerator<T> {
    try {
      for (;;) {
        if (items.length > 0) {
          yield items.shift() as T
          continue
        }
        if (done) {
          if (failure !== undefined && !controller.signal.aborted) throw failure
          return
        }
        await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
      }
    } finally {
      controller.abort()
    }
  }

  return {
    [Symbol.asyncIterator]: iterate,
    dispose: () => { controller.abort() },
  }
}

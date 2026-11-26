/**
 * 宿主按批拉取的流在插件进程这一头（宿主一头见 apps/rust-host/crates/plugin-host/src/pull.rs）：`llm/stream` 的监听者与自带流式实现的适配器。
 * 两个方向都是一问一答，对方问了才往下走，顺序与背压由此成立；丢掉流时通知对方，上游随之断开。
 *
 * - {@link Iterations}：宿主用 `iter.open`、`iter.next` 拉监听者或适配器的输出。
 * - {@link downstream}：监听者的 `next()` 用 `next.pull` 拉下游的输出，第一次迭代时才发起下游请求。
 * @module
 */
import { ProtocolError } from './connection.js'

/** 一批最多这么多条。 */
const MAX_BATCH = 64

export interface PullPort {
  request(method: string, params: unknown): Promise<unknown>
  notify(method: string, params: unknown): void
}

/** 请求是数据：深度冻结后交给监听者与适配器，改了也到不了宿主，不如改的时候就报错。`signal` 不冻结。 */
export function freezeDeep<T extends object>(input: T, signal: AbortSignal): T & { readonly signal: AbortSignal } {
  const freeze = (value: unknown): void => {
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
      Object.freeze(value)
      for (const item of Object.values(value)) freeze(item)
    }
  }
  freeze(input)
  return Object.freeze({ ...input, signal })
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason as Error)
  return new Promise<T>((resolve, reject) => {
    const aborted = (): void => { reject(signal.reason as Error) }
    signal.addEventListener('abort', aborted, { once: true })
    pending.then(resolve, reject).finally(() => { signal.removeEventListener('abort', aborted) })
  })
}

/** 监听者的 `next()`：拉一个下游。提前结束（`break`、抛错）时通知宿主丢掉它，上游随之断开。 */
export async function* downstream(port: PullPort, chain: number, id: number, signal: AbortSignal): AsyncGenerator<unknown, void> {
  let finished = false
  try {
    for (;;) {
      const { items, done } = await abortable(port.request('next.pull', { chain, downstream: id }), signal) as { items: unknown[]; done: boolean }
      yield* items
      if (done) {
        finished = true
        return
      }
    }
  } finally {
    if (!finished) port.notify('next.close', { chain, downstream: id })
  }
}

/** 这次调用的最后一块。 */
const isFinish = (item: unknown): boolean => (item as { type?: unknown } | null | undefined)?.type === 'finish'

const TICK: unique symbol = Symbol('tick')
/** 这一轮事件循环里已经就绪的都算这一批：`setImmediate` 排在微任务之后，生成器链式转发的不会被拆开，真在等 IO 的不等。 */
const tick = (): Promise<typeof TICK> => new Promise((resolve) => { setImmediate(() => { resolve(TICK) }) })

interface Iteration {
  readonly iterator: AsyncIterator<unknown>
  readonly step: <T>(run: () => T) => T
  /** 还没取走结果的 `next()`：这一批结束时可能还在路上，下一批接着等。 */
  pending?: Promise<IteratorResult<unknown>> | undefined
}

function iteratorOf(iterable: unknown): AsyncIterator<unknown> {
  const source = iterable as { [Symbol.asyncIterator]?: () => AsyncIterator<unknown> } | null | undefined
  const make = source?.[Symbol.asyncIterator]
  if (typeof make === 'function') return make.call(source)
  throw new Error('a stream listener or adapter must return an AsyncIterable')
}

/**
 * 适配器按 0.12 的写法抛 `LlmError` 报失败：换成带这个失败的 `finish`，错误码、状态与重试延迟才进得了重试策略和压缩的判断。
 * 别的错误照旧抛给宿主，记成 `LLM_ADAPTER_FAILED`。监听者同样。
 */
function failureAsFinish(iterator: AsyncIterator<unknown>): AsyncIterator<unknown> {
  return {
    async next() {
      try {
        return await iterator.next()
      } catch (error) {
        const failure = (error as { failure?: { code?: unknown } } | null | undefined)?.failure
        if (typeof failure?.code !== 'string') throw error
        return { done: false, value: { type: 'finish', reason: { kind: 'error', failure } } }
      }
    },
    return: async (value) => await iterator.return?.(value) ?? { done: true, value },
  }
}

export class Iterations {
  private readonly open = new Map<number, Iteration>()

  /** @param step - 每次推进迭代器都包在它里面（如带上发起者）。 */
  start(call: number, iterable: unknown, step: <T>(run: () => T) => T = (run) => run()): void {
    this.open.set(call, { iterator: failureAsFinish(step(() => iteratorOf(iterable))), step })
  }

  /** 等到第一条，再带上此刻已经就绪的。后面的一条出错时先交出这一批，下一次再报错，不丢已经产出的。 */
  async next(call: number): Promise<{ items: unknown[]; done: boolean }> {
    const iteration = this.open.get(call)
    if (iteration === undefined) throw new ProtocolError('gone', 'the stream was closed')
    const items: unknown[] = []
    while (items.length < MAX_BATCH) {
      iteration.pending ??= iteration.step(() => iteration.iterator.next())
      let result: IteratorResult<unknown> | typeof TICK
      if (items.length === 0) {
        try {
          result = await iteration.pending
        } catch (error) {
          this.open.delete(call)
          throw error
        }
      } else {
        result = await Promise.race([iteration.pending.catch((): typeof TICK => TICK), tick()])
      }
      if (result === TICK) break
      iteration.pending = undefined
      if (result.done === true) {
        this.open.delete(call)
        return { items, done: true }
      }
      items.push(result.value)
      if (isFinish(result.value)) {
        this.open.delete(call)
        void this.drain(iteration)
        return { items, done: true }
      }
    }
    return { items, done: false }
  }

  /** 给出 finish 这次调用就结束了：宿主不再问，监听者后面的代码自己跑完（同 0.12 消费者读到流尽），再给的块不要。 */
  private async drain(iteration: Iteration): Promise<void> {
    try {
      for (;;) {
        if ((await iteration.step(() => iteration.iterator.next())).done === true) return
      }
    } catch (error) {
      console.error('[plugin-runtime] a stream listener failed after its finish chunk:', error)
    }
  }

  /** 宿主不再要了：迭代器收尾（生成器的 `finally`、`next()` 的 `next.close`）。 */
  cancel(call: number): void {
    const iteration = this.open.get(call)
    if (iteration === undefined) return
    this.open.delete(call)
    void iteration.pending?.catch(() => {})
    void iteration.iterator.return?.().catch(() => {})
  }
}

/**
 * 插件发起的流式调用（扩展点表的 `stream` 方式）在插件进程这一头：请求带上本进程分配的编号，宿主逐条以 `service.item`
 * 送来，送完后答复这次请求；答复是错误时流以它结束。调用方提前结束迭代、抛错或 signal 中止时通知宿主取消，宿主丢掉
 * 这个流（如断开模型请求）。与注册回调的流式调用（宿主发起，`callback.item` / `callback.cancel`）方向相反。
 */

export class HostStreams {
  private nextId = 1
  /** 进行中的流 → 收下一条结果。 */
  private readonly receivers = new Map<number, (item: unknown) => void>()

  /** @param cancel - 通知宿主不再要这个流（`service.cancel`）。 */
  constructor(private readonly cancel: (stream: number) => void) {}

  /** 宿主送来的一条结果；流已结束时丢弃。 */
  deliver(stream: number, item: unknown): void {
    this.receivers.get(stream)?.(item)
  }

  /**
   * 发起一次流式调用。每次迭代发一次请求。
   * @param send - 以分到的编号向宿主发请求；它兑现即流结束，拒绝即流以这个错误结束。
   * @param signal - 中止时流以 `signal.reason` 结束，并通知宿主取消。
   */
  open(send: (stream: number) => Promise<unknown>, signal?: AbortSignal): AsyncIterable<unknown> {
    return { [Symbol.asyncIterator]: () => this.iterate(send, signal) }
  }

  private async *iterate(send: (stream: number) => Promise<unknown>, signal: AbortSignal | undefined): AsyncGenerator<unknown, void> {
    signal?.throwIfAborted()
    const id = this.nextId++
    const queue: unknown[] = []
    let ended: { ok: true } | { ok: false; error: unknown } | undefined
    let wake: (() => void) | undefined
    this.receivers.set(id, (item) => {
      queue.push(item)
      wake?.()
    })
    // 逐条结果先于答复到达（同一条连接按发出顺序），答复到时队列里已是全部结果
    void send(id).then(
      () => { ended = { ok: true } },
      (error: unknown) => { ended = { ok: false, error } },
    ).finally(() => wake?.())
    const aborted = (): void => wake?.()
    signal?.addEventListener('abort', aborted, { once: true })
    let finished = false
    try {
      for (;;) {
        signal?.throwIfAborted()
        if (queue.length > 0) {
          yield queue.shift()
          continue
        }
        if (ended !== undefined) {
          finished = true
          if (!ended.ok) throw ended.error
          return
        }
        await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
      }
    } finally {
      this.receivers.delete(id)
      signal?.removeEventListener('abort', aborted)
      // 宿主还在送（调用方提前结束、抛错或中止）：让它停下
      if (!finished) this.cancel(id)
    }
  }
}

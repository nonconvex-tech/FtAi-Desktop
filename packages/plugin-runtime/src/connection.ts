/**
 * 插件协议的 TS 一端（Rust 一端见 apps/rust-host/crates/plugin-host/src/peer.rs）：连接上每帧一条 JSON，双向都能发请求。
 * 请求 `{id, method, params}`，应答 `{id, result}` 或 `{id, error}`，通知没有 id。两端各自编号，凭有没有 method 区分请求与应答。
 * 发出的消息按调用顺序写出：钩子里做的注册一定先于这个钩子的答复到达宿主（宿主按到达顺序就地处理）。
 */
import type { HostChannel } from './host-link.js'

/** 对端答复的失败：错误码、说明，以及错误码的参数 `details`（宿主有时才给，如 `llm/provider-unavailable` 的原因）。 */
export class ProtocolError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message)
    this.name = 'ProtocolError'
  }
}

type RequestHandler = (params: unknown) => unknown
type NotifyHandler = (params: unknown) => void

export class Connection {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly requests = new Map<string, RequestHandler>()
  private readonly notifications = new Map<string, NotifyHandler>()

  constructor(private readonly channel: Pick<HostChannel, 'send' | 'onFrame'>) {}

  /** 开始处理收到的消息。各个处理函数都登记好之后再调用：宿主在连上之后马上就发，早处理的通知会没人接。 */
  start(): void {
    this.channel.onFrame((frame) => { this.receive(frame) })
  }

  onRequest(method: string, handler: RequestHandler): void {
    this.requests.set(method, handler)
  }

  onNotify(method: string, handler: NotifyHandler): void {
    this.notifications.set(method, handler)
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      this.write({ id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params })
  }

  private write(message: unknown): void {
    this.channel.send(JSON.stringify(message))
  }

  private receive(frame: string): void {
    let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { code: string; message: string; details?: unknown } }
    try {
      message = JSON.parse(frame) as typeof message
    } catch {
      return
    }
    if (message.method !== undefined) {
      const { id, method, params } = message
      if (id === undefined) {
        try {
          this.notifications.get(method)?.(params)
        } catch (error) {
          console.error(`[plugin-runtime] notification ${method} failed:`, error)
        }
        return
      }
      const handler = this.requests.get(method)
      if (handler === undefined) {
        this.write({ id, error: { code: 'unknown_method', message: `unknown method ${method}` } })
        return
      }
      // 处理是异步的：多个请求可以同时进行（宿主在等一个钩子时，钩子里又会调用宿主）
      void (async () => {
        try {
          this.write({ id, result: (await handler(params)) ?? null })
        } catch (error) {
          const code = error instanceof ProtocolError ? error.code : 'failed'
          this.write({ id, error: { code, message: error instanceof Error ? error.message : String(error) } })
        }
      })()
      return
    }
    if (message.id === undefined) return
    const waiter = this.pending.get(message.id)
    if (waiter === undefined) return
    this.pending.delete(message.id)
    if (message.error !== undefined) waiter.reject(new ProtocolError(message.error.code, message.error.message, message.error.details ?? undefined))
    else waiter.resolve(message.result)
  }
}

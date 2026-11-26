/**
 * 实时行情直连（照搬旧版主进程的 `market-stream.ts`）：维护一条到行情源的 WebSocket，把 quote 消息合批交给监听者。
 *
 * 行情源证书由私有 CA 签发，只有 Node 的 TLS 能指定「只信任这张 CA」（Chromium 的 WebSocket 只认系统根证书），
 * 所以连接放在宿主而不是界面。这里只负责传输，代码格式换算与字段解析都在界面完成。
 * 出网按设置页的代理：该走代理时经宿主的本机隧道代理打通到行情源（tunnel.ts），在隧道上做 TLS 握手（旧版直连）。
 * @module @ftai/plugin-market/stream
 */

import { isIP, type Socket } from 'node:net'
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls'
import WebSocket from 'ws'
import type { JsonValue, MarketStreamSource } from './types.ts'

/** 合批间隔：行情逐笔推送，逐条交给界面会让列表每秒重排几十次。 */
const FLUSH_INTERVAL_MS = 200
const HANDSHAKE_TIMEOUT_MS = 10_000
/** 休眠唤醒、切网后 TCP 可能半死不活，靠应用层 ping 发现并重连。 */
const HEARTBEAT_INTERVAL_MS = 15_000
/** 连续失败的重试间隔；每次失败都换下一个源，最后一档封顶。 */
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000]

export interface StreamDeps {
  /** 该走代理时给出到目标的隧道，直连时为 undefined（经宿主的本机隧道代理，见 tunnel.ts）。 */
  tunnel(url: URL, signal: AbortSignal): Promise<Socket | undefined>
  /** 连接失败是预期路径（断网、行情源维护），只记日志。 */
  log(level: 'info' | 'warn', message: string): void
  /** 测试用：缩短时间常量。 */
  timing?: { flushMs?: number; heartbeatMs?: number; retryDelaysMs?: readonly number[] }
}

/** 一批报价：同一代码只留最新一条。 */
export type QuoteListener = (quotes: JsonValue[]) => void

function sourcesKey(sources: readonly MarketStreamSource[]): string {
  return JSON.stringify(sources.map(source => [source.id, source.url, source.caPem]))
}

export class MarketStream {
  private sources: MarketStreamSource[] = []
  private symbols: string[] = []
  private listener: QuoteListener | undefined
  private socket: WebSocket | null = null
  /** 当前这次连接的取消：断开时连同还没打通的隧道一起放弃。 */
  private connecting: AbortController | null = null
  private sourceIndex = 0
  private failures = 0
  private retryTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private flushTimer: NodeJS.Timeout | null = null
  private readonly pending = new Map<string, JsonValue>()
  private readonly flushMs: number
  private readonly heartbeatMs: number
  private readonly retryDelaysMs: readonly number[]

  constructor(private readonly deps: StreamDeps) {
    this.flushMs = deps.timing?.flushMs ?? FLUSH_INTERVAL_MS
    this.heartbeatMs = deps.timing?.heartbeatMs ?? HEARTBEAT_INTERVAL_MS
    this.retryDelaysMs = deps.timing?.retryDelaysMs ?? RETRY_DELAYS_MS
  }

  /**
   * 同步期望状态：源或代码为空即断开；源变化从第一个源重连；只有代码变化时直接重发 subscribe（行情源会整体替换订阅集合）。
   */
  update(sources: MarketStreamSource[], symbols: string[], listener: QuoteListener): void {
    this.listener = listener
    const sourcesChanged = sourcesKey(sources) !== sourcesKey(this.sources)
    const symbolsChanged = symbols.join(',') !== this.symbols.join(',')
    this.sources = sources
    this.symbols = symbols

    if (sources.length === 0 || symbols.length === 0) {
      this.disconnect()
      return
    }
    if (sourcesChanged || (!this.socket && !this.retryTimer)) {
      this.disconnect()
      this.sourceIndex = 0
      this.failures = 0
      this.connect()
      return
    }
    if (symbolsChanged && this.socket?.readyState === WebSocket.OPEN) this.subscribe(this.socket)
  }

  stop(): void {
    this.disconnect()
    this.listener = undefined
    this.sources = []
    this.symbols = []
  }

  private connect(): void {
    const source = this.sources[this.sourceIndex % this.sources.length]
    if (!source) return
    const abort = new AbortController()
    this.connecting = abort
    const url = new URL(source.url)

    let socket: WebSocket
    try {
      socket = new WebSocket(source.url, {
        // ca 会替换而不是追加默认根证书：只有这张 CA 签发的证书能通过校验
        ca: source.caPem,
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        // 先问宿主这个地址走不走代理，再在直连的 TCP 或代理隧道上做 TLS（同 ws 默认的 tlsConnect）
        createConnection: ((options: ConnectionOptions & { path?: string }, done: (error: Error | null, socket?: Socket) => void) => {
          // ws 给的 host 已去掉 IPv6 的方括号；path 是请求路径，留着会被 tls.connect 当成本地套接字路径
          const host = options.host ?? url.hostname
          const tls = { ...options, path: undefined, servername: options.servername ?? (isIP(host) === 0 ? host : '') }
          this.deps.tunnel(url, abort.signal).then(
            (tunnel) => {
              if (abort.signal.aborted) {
                tunnel?.destroy()
                done(new Error('connection cancelled'))
                return
              }
              done(null, tlsConnect(tunnel === undefined ? tls : { ...tls, socket: tunnel }))
            },
            (error: unknown) => { done(error instanceof Error ? error : new Error(String(error))) },
          )
          return undefined
        }) as never,
      })
    } catch (error) {
      this.deps.log('warn', `source ${source.id} rejected: ${error instanceof Error ? error.message : String(error)}`)
      this.connecting = null
      this.scheduleRetry()
      return
    }
    this.socket = socket
    let alive = true

    socket.on('open', () => {
      if (this.socket !== socket) return
      this.failures = 0
      this.deps.log('info', `connected to ${source.id}`)
      this.subscribe(socket)
      this.heartbeatTimer = setInterval(() => {
        if (!alive) {
          this.deps.log('warn', `heartbeat timeout on ${source.id}`)
          socket.terminate()
          return
        }
        alive = false
        socket.ping()
      }, this.heartbeatMs)
    })
    socket.on('pong', () => {
      alive = true
    })
    socket.on('message', (data, isBinary) => {
      alive = true
      if (this.socket !== socket || isBinary) return
      this.handleMessage(source, String(data))
    })
    // 错误之后一定会触发 close，重连统一放在 close 里做
    socket.on('error', (error) => {
      if (this.socket === socket) this.deps.log('warn', `source ${source.id} error: ${error.message}`)
    })
    socket.on('close', (code, reason) => {
      if (this.socket !== socket) return
      this.deps.log('warn', `source ${source.id} closed: ${String(code)} ${reason.toString()}`)
      this.clearSocket()
      this.scheduleRetry()
    })
  }

  private subscribe(socket: WebSocket): void {
    socket.send(JSON.stringify({ type: 'subscribe', symbols: this.symbols }))
  }

  private handleMessage(source: MarketStreamSource, text: string): void {
    let message: JsonValue
    try {
      message = JSON.parse(text) as JsonValue
    } catch {
      this.deps.log('warn', `source ${source.id} sent invalid JSON`)
      return
    }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return
    const { type, symbol, code } = message
    if (type === 'quote' && typeof symbol === 'string') {
      this.pending.set(symbol, message)
      this.flushTimer ??= setTimeout(() => { this.flush() }, this.flushMs)
    } else if (type === 'error') {
      this.deps.log('warn', `source ${source.id} error message: ${String(code)}`)
    }
  }

  private flush(): void {
    this.flushTimer = null
    if (this.pending.size === 0) return
    const quotes = [...this.pending.values()]
    this.pending.clear()
    this.listener?.(quotes)
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.sources.length === 0 || this.symbols.length === 0) return
    const delay = this.retryDelaysMs[Math.min(this.failures, this.retryDelaysMs.length - 1)]!
    this.failures += 1
    this.sourceIndex = (this.sourceIndex + 1) % this.sources.length
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.connect()
    }, delay)
  }

  private clearSocket(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    this.socket = null
  }

  private disconnect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.retryTimer = null
    this.flushTimer = null
    this.pending.clear()
    this.connecting?.abort()
    this.connecting = null
    const socket = this.socket
    this.clearSocket()
    // 行情源不回关闭帧，close() 会干等 30 秒超时；直接断开 TCP
    socket?.terminate()
  }
}

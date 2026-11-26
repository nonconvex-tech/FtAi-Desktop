/**
 * `ctx.webServer`（接口在 `@ftai/plugin-host-api` 的 web.ts）的实现，只在插件进程里：一台只听本机回环随机端口的 `node:http`，
 * 按 0.12 的路由表分派——精确路径，再最长前缀，再兜底，都没有时 404；升级只认精确路径。
 *
 * 对外是宿主协议的端口：宿主把它上面宿主协议之外的路径转过来（apps/rust-host/crates/host/src/server.rs 的 `plugin_web`），
 * 带着这台服务器启动时随机生成的暗号。内部端口本机上谁都连得到，没有暗号的请求与升级一律拒绝；暗号在交给插件之前去掉。
 * 宿主对页面转发来的请求另加 `x-ftai-web-client: app`（外来的同名头宿主已去掉），`ctx.connection` 据此认出应用自己的页面。
 *
 * 同 0.12 桌面端：没有由这里提供的首页，`tapIndex` 的变换与 `webserver/index-inject` 的行只在插件自己调用
 * `renderIndex` 时用到，不进 FtAi 的页面。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { Service, type Context } from 'cordis'
import { renderIndexInjections, type IndexInjection, type WebRoute, type WebServer, type WebUpgradeRoute } from '@ftai/plugin-host-api'

const SECRET_HEADER = 'x-ftai-web-secret'

/** 应用页面与宿主协议自己的路径（主进程提供入口页与 `/assets`，宿主提供 `/ws` 与 `/client`）：插件不能注册。 */
const RESERVED_EXACT = new Set(['/', '/index.html', '/ws'])
const RESERVED_PREFIXES = ['/assets', '/client']

/** `/api` 只能经 `ctx.connection` 的受鉴权通道提供：精确路由优先于前缀，插件在 `/api/...` 下自己注册会绕过它的鉴权。 */
function underApi(path: string): boolean {
  return path === '/api' || path.startsWith('/api/')
}

function reserved(path: string): boolean {
  return RESERVED_EXACT.has(path) || RESERVED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}

type Handler = WebRoute['handler']

export interface WebPort {
  /** 对外的端口（宿主协议的端口）。 */
  readonly port: number
  /** 开始监听：把内部端口与暗号告诉宿主。 */
  listening(port: number, secret: string): void
  /**
   * 登记路由之前核对调用方插件声明了 `web.routes`（docs/rust-host/plugin-capabilities.md），没声明时同步抛错。路由只在插件进程
   * 里，宿主看不到登记，所以在这里核对。
   */
  requireRoutes(ctx: Context, what: string): void
}

export class WebRuntime {
  private readonly secret = randomBytes(32).toString('hex')
  private readonly exact = new Map<string, WebRoute>()
  private readonly prefixes = new Map<string, WebRoute>()
  private readonly upgrades = new Map<string, WebUpgradeRoute>()
  private readonly indexTaps: ((html: string) => string)[] = []
  private fallback: Handler | undefined
  /** 监听失败的原因；有它时 `port` 抛出，插件读端口就知道服务没起来。 */
  private failure: Error | undefined
  readonly service: new (ctx: Context) => Service

  constructor(private readonly port: WebPort) {
    this.service = this.serviceClass()
  }

  /** 见 {@link WebPort.requireRoutes}：`ctx.connection` 的路由也经它核对。 */
  requireRoutes(ctx: Context, what: string): void {
    this.port.requireRoutes(ctx, what)
  }

  /** 开始监听；失败记日志并让 `ctx.webServer.port` 抛错（同 0.12 监听失败即服务失败），插件路由不可用（宿主答 503）。 */
  start(): void {
    const server = createServer((req, res) => { this.request(req, res) })
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => { this.upgrade(req, socket, head) })
    let listened = false
    server.on('error', (error) => {
      console.error('[plugin-runtime] plugin web server failed:', error)
      if (!listened) this.failure = error
    })
    server.listen(0, '127.0.0.1', () => {
      listened = true
      this.port.listening((server.address() as AddressInfo).port, this.secret)
    })
  }

  /**
   * 运行时自己的路由（`ctx.connection` 的首页鉴权占着 `/`）：不受保留路径的限制，重名照样抛错。
   * @returns 撤销函数。
   */
  registerOwn(route: WebRoute): () => void {
    return this.add(route)
  }

  /** 交给兜底（`registerFallback`）；没有兜底时 404。 */
  async serveFallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.fallback !== undefined) return this.fallback(req, res)
    res.writeHead(404)
    res.end()
  }

  /** 核对暗号并从请求头里去掉，插件看不到它。 */
  private admit(req: IncomingMessage): boolean {
    const given = req.headers[SECRET_HEADER]
    if (typeof given !== 'string' || given.length !== this.secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(this.secret))) return false
    delete req.headers[SECRET_HEADER]
    for (let index = req.rawHeaders.length - 2; index >= 0; index -= 2) {
      if (req.rawHeaders[index]?.toLowerCase() === SECRET_HEADER) req.rawHeaders.splice(index, 2)
    }
    return true
  }

  private request(req: IncomingMessage, res: ServerResponse): void {
    if (!this.admit(req)) {
      res.writeHead(403)
      res.end()
      return
    }
    // 同 0.12：处理出错（坏的 %-转义、客户端中途断开）只记日志、答 400，不让一个请求带倒进程
    void (async () => {
      const route = this.match(new URL(req.url ?? '/', 'http://x').pathname)
      await (route === undefined ? this.serveFallback(req, res) : route.handler(req, res))
    })().catch((error: unknown) => {
      console.error('[plugin-runtime] plugin web route failed:', error)
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.writeHead(400)
      res.end()
    })
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', (error) => {
      console.error('[plugin-runtime] plugin web upgrade failed:', error)
      socket.destroy()
    })
    let route: WebUpgradeRoute | undefined
    try {
      route = this.admit(req) ? this.upgrades.get(new URL(req.url ?? '/', 'http://x').pathname) : undefined
    } catch {
      route = undefined
    }
    if (route === undefined) {
      socket.destroy()
      return
    }
    Promise.resolve().then(() => route.handler(req, socket, head)).catch((error: unknown) => {
      console.error('[plugin-runtime] plugin web upgrade failed:', error)
      socket.destroy()
    })
  }

  /** 精确路径优先，再取最长的前缀（同 0.12）。 */
  private match(pathname: string): WebRoute | undefined {
    const exact = this.exact.get(pathname)
    if (exact !== undefined) return exact
    let best: WebRoute | undefined
    for (const [prefix, route] of this.prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      if (best === undefined || prefix.length > best.path.length) best = route
    }
    return best
  }

  private add(route: WebRoute): () => void {
    // dsh 0.2.2-rc.1 起的资源路由（`{ kind, path, resource }`）没有 handler：不支持，注册时就报错，不等请求到来才出错
    if (typeof route.handler !== 'function') throw new TypeError(`webserver: route "${route.path}" needs a handler; resource routes are not supported`)
    const table = route.kind === 'exact' ? this.exact : this.prefixes
    if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
    table.set(route.path, route)
    return () => { if (table.get(route.path) === route) table.delete(route.path) }
  }

  private serviceClass(): new (ctx: Context) => Service {
    // 方法写在原型上，`this.ctx` 是调用者的上下文：注册挂在调用者的作用域上，插件停用时撤销（0.12 由插件自己包 `ctx.effect`，包了也照样）
    const web = this
    return class WebServerService extends Service implements WebServer {
      constructor(ctx: Context) {
        super(ctx, 'webServer')
      }

      get port(): number {
        if (web.failure !== undefined) throw new Error('webserver: failed to listen', { cause: web.failure })
        return web.port.port
      }

      get host(): '127.0.0.1' {
        return '127.0.0.1'
      }

      register(route: WebRoute): () => void {
        web.requireRoutes(this.ctx, 'ctx.webServer.register')
        if (reserved(route.path) || underApi(route.path)) throw new Error(`webserver: route "${route.path}" belongs to the app`)
        return this.ctx.effect(() => web.add(route), `webServer.register(${route.path})`)
      }

      registerUpgrade(route: WebUpgradeRoute): () => void {
        web.requireRoutes(this.ctx, 'ctx.webServer.registerUpgrade')
        if (reserved(route.path)) throw new Error(`webserver: upgrade route "${route.path}" belongs to the app`)
        return this.ctx.effect(() => {
          if (web.upgrades.has(route.path)) throw new Error(`webserver: duplicate upgrade route "${route.path}"`)
          web.upgrades.set(route.path, route)
          return () => { if (web.upgrades.get(route.path) === route) web.upgrades.delete(route.path) }
        }, `webServer.registerUpgrade(${route.path})`)
      }

      registerFallback(handler: Handler): () => void {
        web.requireRoutes(this.ctx, 'ctx.webServer.registerFallback')
        // 同 `add`：dsh 0.2.2-rc.1 起也收 `{ resource }`，这里只收处理函数
        if (typeof handler !== 'function') throw new TypeError('webserver: the fallback must be a handler; resource fallbacks are not supported')
        return this.ctx.effect(() => {
          if (web.fallback !== undefined) throw new Error('webserver: fallback already registered')
          web.fallback = handler
          return () => { if (web.fallback === handler) web.fallback = undefined }
        }, 'webServer.registerFallback')
      }

      tapIndex(transform: (html: string) => string): () => void {
        web.requireRoutes(this.ctx, 'ctx.webServer.tapIndex')
        return this.ctx.effect(() => {
          web.indexTaps.push(transform)
          return () => {
            const at = web.indexTaps.indexOf(transform)
            if (at !== -1) web.indexTaps.splice(at, 1)
          }
        }, 'webServer.tapIndex')
      }

      applyIndexTaps(html: string): string {
        let out = html
        for (const transform of web.indexTaps) out = transform(out)
        return out
      }

      collectIndexInjections(): IndexInjection[] {
        const table: IndexInjection[] = []
        this.ctx.emit('webserver/index-inject', table)
        return table
      }

      renderIndex(html: string): string {
        return this.applyIndexTaps(renderIndexInjections(html, this.collectIndexInjections()))
      }
    }
  }
}

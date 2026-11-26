/**
 * `ctx.connection` 的宿主一半（接口在 `@ftai/plugin-host-api` 的 web.ts），只在插件进程里，挂在 `ctx.webServer` 上（web-server.ts）：
 *
 * - `/api` 前缀：先过关（{@link WebConnection.requestRejection}），再经 `connection/request` 瀑布，交给插件登记的精确路由
 *   （`ctx.connection.fetch.register`），没有路由时 404。0.12 在这里还有界面的 RPC 通道，FtAi 的界面走宿主协议，没有它；
 * - 关：同 0.12 的 `/api`。Host 必须是本机回环（防 DNS 重绑定），浏览器标了跨站或带着别的来源时拒绝（403）；再要已登录（401）：
 *   应用自己的页面（宿主核对过令牌、加了 `x-ftai-web-client: app`，外来的同名头宿主已去掉），或用这次启动的令牌换到的浏览器会话；
 * - 令牌换会话：`authenticatedUrl` 给地址加上 `?token=`，浏览器打开 `/?token=…` 时发一个按 Host 签名的 Cookie 并转到 `./`
 *   （首页鉴权占着 `/`，鉴权通过之后交给 `ctx.webServer` 的兜底，没有兜底时 404）。
 *
 * 签名的密钥与令牌都只在这次启动里：0.12 把密钥存进凭据，浏览器会话可以跨重启；这里重启之后要重新换。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { Service, type Context } from 'cordis'
import {
  API_PATH,
  type ConnectionFetchHandler, type ConnectionFetchRoute, type ConnectionIndexRequest, type ConnectionIndexResponse,
  type ConnectionRequestBodyMode, type ConnectionRequestRejection, type ConnectionTrustRequest, type HostConnection,
  type HostConnectionFetch, type PeerAdmission, type PeerScope,
} from '@ftai/plugin-host-api'
import type { WebRuntime } from './web-server.js'

const TOKEN_QUERY = 'token'
const COOKIE_PREFIX = 'ftai-auth-'
/** 浏览器会话的 Cookie 最长多久（同 0.12 的默认 30 天）；密钥只在这次启动里，重启后失效得更早。 */
const COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** `buffered` 的请求体最多读多少（同 0.12 的默认 300 MiB）。 */
const MAX_REQUEST_BODY_BYTES = 300 * 1024 * 1024
/** 宿主给应用自己的页面加的标记（apps/rust-host/crates/host/src/server.rs）。 */
const APP_CLIENT_HEADER = 'x-ftai-web-client'

function header(headers: ConnectionTrustRequest['headers'], name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

function base64url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64url')
}

/** 规范化的 Host（主机名小写、去掉默认端口）；解析不了时为 undefined。 */
function authorityOf(headers: ConnectionTrustRequest['headers']): URL | undefined {
  const host = header(headers, 'host')
  if (host === undefined) return undefined
  try {
    return new URL(`http://${host}`)
  } catch {
    return undefined
  }
}

/** localhost、`[::1]` 与 127/8 的 IPv4 地址（同 0.12）。 */
function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * 浏览器那一侧的两道关（同 0.12 的 `isTrustedApiRequest`，FtAi 只听本机回环，没有另外信任的 Host）：Host 是本机回环——重绑定
 * 伪造不了 Host；浏览器标了 `cross-site` 一律拒绝；带着 Origin 时必须就是这个 Host。没有 Origin 的照常放行，Host 已经绑住了。
 */
function trusted(request: ConnectionTrustRequest): boolean {
  const authority = authorityOf(request.headers)
  if (authority === undefined || !isLoopbackHostname(authority.hostname)) return false
  if (header(request.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = header(request.headers, 'origin')
  if (origin === undefined) return true
  try {
    return new URL(origin).host === authority.host
  } catch {
    return false
  }
}

function sameText(actual: string, expected: string): boolean {
  const a = Buffer.from(actual)
  const b = Buffer.from(expected)
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

interface CookiePayload {
  readonly version: 1
  readonly authority: string
  readonly issuedAt: number
  readonly expiresAt: number
}

/** 读出这一个 Cookie，不实现通用的 Cookie 解码（名字与值都是 base64url）。 */
function cookieValue(raw: string, name: string): string | undefined {
  for (const segment of raw.split(';')) {
    const at = segment.indexOf('=')
    if (at !== -1 && segment.slice(0, at).trim() === name) return segment.slice(at + 1).trim()
  }
  return undefined
}

interface RegisteredRoute {
  readonly methods: ReadonlySet<string>
  readonly requestBody: ConnectionRequestBodyMode
  readonly fetch: ConnectionFetchRoute['fetch']
}

/**
 * node:http 与 Fetch 之间的桥（同 0.12 的 http-bridge）：客户端断开时中止；答复按背压写，断开后不再写。
 * `buffered` 的请求体超过上限时答 413。
 */
async function bridge(req: IncomingMessage, res: ServerResponse, handler: ConnectionFetchHandler): Promise<void> {
  const abort = new AbortController()
  // 断开要挂在答复上：Node 16 起请求体读完（没有请求体的 GET 立即）就会 'close'，挂在请求上会把流式答复一开就中止
  res.on('close', () => { if (!res.writableEnded) abort.abort() })
  const url = new URL(req.url ?? '/', 'http://ftai.internal')
  const method = req.method ?? 'GET'
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([, value]) => typeof value === 'string') as [string, string][])
  const bodyMode = handler.requestBodyMode({ method, url })
  let request: Request
  if (bodyMode === 'buffered') {
    const declared = req.headers['content-length']
    const tooLarge = (): void => {
      res.writeHead(413, { connection: 'close' })
      res.end()
      req.destroy()
    }
    if (declared !== undefined && Number(declared) > MAX_REQUEST_BODY_BYTES) return tooLarge()
    const chunks: Buffer[] = []
    let received = 0
    for await (const chunk of req) {
      received += (chunk as Buffer).byteLength
      if (received > MAX_REQUEST_BODY_BYTES) return tooLarge()
      chunks.push(chunk as Buffer)
    }
    request = new Request(url, { method, headers, ...chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}, signal: abort.signal })
  } else {
    request = new Request(url, { method, headers, body: Readable.toWeb(req) as ReadableStream<Uint8Array>, signal: abort.signal, duplex: 'half' } as RequestInit)
  }
  const response = await handler.fetch(request)
  const unread = bodyMode === 'streaming' && !req.readableEnded
  const responseHeaders = Object.fromEntries(response.headers.entries())
  res.writeHead(response.status, unread ? { ...responseHeaders, connection: 'close' } : responseHeaders)
  if (response.body !== null) {
    for await (const chunk of response.body) {
      // 断开之后照样读完，不再写：中途取消 Node 的 multipart 流可能与它的生产者赛跑
      if (abort.signal.aborted) continue
      if (!res.write(chunk) && !res.destroyed) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            res.off('drain', done)
            res.off('close', done)
            resolve()
          }
          res.once('drain', done)
          res.once('close', done)
        })
      }
    }
  }
  res.end()
  if (unread) req.destroy()
}

const ENDPOINT_SEGMENT = /^[A-Za-z0-9_$.-]+$/

function assertFetchRoute(route: ConnectionFetchRoute): void {
  // 同 0.12：`/api/` 之后按段核对，段不能为空、`.`、`..`，也只能含这些字符
  const segments = route.path.startsWith(`${API_PATH}/`) ? route.path.slice(API_PATH.length + 1).split('/') : undefined
  if (segments === undefined || segments.some((segment) => segment === '.' || segment === '..' || !ENDPOINT_SEGMENT.test(segment))) throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(route.path)}`)
  if (route.methods.length === 0) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} declares no methods`)
  if (new Set(route.methods).size !== route.methods.length) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} repeats a method`)
}

export class WebConnection {
  private readonly launchToken = base64url(randomBytes(32))
  private readonly secret = randomBytes(32)
  private readonly routes = new Map<string, RegisteredRoute>()
  readonly service: new (ctx: Context) => Service

  /** @param root - `/api` 的瀑布在根上下文上发，`operator` 也挂在它上面。 */
  constructor(private readonly root: Context, private readonly web: WebRuntime) {
    this.service = this.serviceClass()
    const shared = this.sharedFetchHandler()
    web.registerOwn({
      kind: 'prefix',
      path: API_PATH,
      handler: async (req, res) => {
        const rejection = this.requestRejection(req)
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        await root.waterfall('connection/request', req, res, () => bridge(req, res, shared))
      },
    })
    web.registerOwn({
      kind: 'exact',
      path: '/',
      handler: async (req, res) => {
        if (!this.authorizeIndex(req, res)) return
        await web.serveFallback(req, res)
      },
    })
  }

  requestRejection(request: ConnectionTrustRequest): ConnectionRequestRejection {
    if (!trusted(request)) return 403
    return this.authenticated(request) ? undefined : 401
  }

  private authenticated(request: ConnectionTrustRequest): boolean {
    if (header(request.headers, APP_CLIENT_HEADER) === 'app') return true
    const authority = authorityOf(request.headers)?.host
    const raw = header(request.headers, 'cookie')
    if (authority === undefined || raw === undefined) return false
    const value = cookieValue(raw, this.cookieName(authority))
    const payload = value === undefined ? undefined : this.decode(value)
    if (payload?.authority !== authority) return false
    const now = Date.now()
    return payload.issuedAt <= now && payload.expiresAt > now && payload.expiresAt - payload.issuedAt <= COOKIE_MAX_AGE_MS
  }

  /** 同 0.12：带令牌的 `GET /` 发 Cookie 并转到 `./`；已登录时放行（返回 true，由调用方答复）；其余一律 401。 */
  authorizeIndex(req: ConnectionIndexRequest, res: ConnectionIndexResponse): boolean {
    const url = new URL(req.url ?? '/', 'http://ftai.invalid')
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    if (tokens.length === 0) {
      if (this.authenticated(req)) return true
      this.unauthorized(req, res)
      return false
    }
    const authority = authorityOf(req.headers)?.host
    const root = req.method === 'GET' && url.pathname === '/'
    if (root && tokens.length === 1 && authority !== undefined && sameText(tokens[0]!, this.launchToken)) {
      const issuedAt = Date.now()
      const expiresAt = issuedAt + COOKIE_MAX_AGE_MS
      const value = this.encode({ version: 1, authority, issuedAt, expiresAt })
      res.writeHead(303, {
        'cache-control': 'no-store',
        location: './',
        'referrer-policy': 'no-referrer',
        'set-cookie': `${this.cookieName(authority)}=${value}; Max-Age=${String(COOKIE_MAX_AGE_MS / 1000)}; Path=/; Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=Strict`,
      })
      res.end()
      return false
    }
    if (root && this.authenticated(req)) {
      res.writeHead(303, { 'cache-control': 'no-store', location: './', 'referrer-policy': 'no-referrer' })
      res.end()
      return false
    }
    this.unauthorized(req, res)
    return false
  }

  authenticatedUrl(baseUrl: string): string {
    const url = new URL(baseUrl)
    url.searchParams.set(TOKEN_QUERY, this.launchToken)
    return url.href
  }

  private unauthorized(req: ConnectionIndexRequest, res: ConnectionIndexResponse): void {
    res.writeHead(401, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
    res.end(req.method === 'HEAD' ? undefined : 'authentication required\n')
  }

  private cookieName(authority: string): string {
    return COOKIE_PREFIX + base64url(createHash('sha256').update(authority).digest())
  }

  private sign(body: string): Buffer {
    return createHmac('sha256', this.secret).update(body).digest()
  }

  private encode(payload: CookiePayload): string {
    const body = base64url(Buffer.from(JSON.stringify(payload)))
    return `v1.${body}.${base64url(this.sign(body))}`
  }

  private decode(value: string): CookiePayload | undefined {
    const [version, body, signature, ...rest] = value.split('.')
    if (rest.length > 0 || version !== 'v1' || body === undefined || signature === undefined) return undefined
    const actual = Buffer.from(signature, 'base64url')
    const expected = this.sign(body)
    if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) return undefined
    try {
      const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<CookiePayload>
      return decoded.version === 1 && typeof decoded.authority === 'string' && Number.isSafeInteger(decoded.issuedAt) && Number.isSafeInteger(decoded.expiresAt)
        ? decoded as CookiePayload
        : undefined
    } catch {
      return undefined
    }
  }

  /** 只认登记的精确路由：方法不在路由里的同样 404。 */
  private sharedFetchHandler(): ConnectionFetchHandler {
    return {
      requestBodyMode: ({ method, url }) => {
        const route = this.routes.get(url.pathname)
        return route?.methods.has(method) === true ? route.requestBody : 'buffered'
      },
      fetch: (request) => {
        const route = this.routes.get(new URL(request.url).pathname)
        if (route?.methods.has(request.method) === true) return route.fetch(request)
        return Promise.resolve(new Response('not found', { status: 404 }))
      },
    }
  }

  private serviceClass(): new (ctx: Context) => Service {
    // 方法写在原型上，`this.ctx` 是调用者的上下文：登记挂在调用者的作用域上
    const connection = this
    const operator: PeerScope = { id: 'operator', ctx: this.root, dispose: () => Promise.resolve() }
    return class HostConnectionService extends Service implements HostConnection {
      readonly operator = operator

      constructor(ctx: Context) {
        super(ctx, 'connection')
      }

      get fetch(): HostConnectionFetch {
        const owner = this.ctx
        return {
          register: (route) => {
            connection.web.requireRoutes(owner, 'ctx.connection.fetch.register')
            assertFetchRoute(route)
            const registered: RegisteredRoute = { methods: new Set(route.methods), requestBody: route.requestBody, fetch: route.fetch }
            const dispose = owner.effect(() => {
              if (connection.routes.has(route.path)) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
              connection.routes.set(route.path, registered)
              return () => { if (connection.routes.get(route.path) === registered) connection.routes.delete(route.path) }
            }, `connection.fetch(${route.path})`)
            return async () => { await dispose() }
          },
        }
      }

      /** 0.12 界面的 RPC 通道：FtAi 的界面一半走 remote（`TypertRemoteService`），不提供。 */
      get rpc(): never {
        throw new Error('ctx.connection.rpc is not provided: write the methods the client calls as a remote (TypertRemoteService)')
      }

      createSharedFetchHandler(channel: '/api'): ConnectionFetchHandler {
        if (channel !== API_PATH) throw new Error(`connection: invalid shared channel ${JSON.stringify(channel)}`)
        return connection.sharedFetchHandler()
      }

      requestRejection(request: ConnectionTrustRequest): ConnectionRequestRejection {
        return connection.requestRejection(request)
      }

      admit(request: ConnectionTrustRequest): PeerAdmission {
        const rejection = connection.requestRejection(request)
        return rejection === undefined ? { peer: operator } : { rejection }
      }

      authorizeIndex(request: ConnectionIndexRequest, response: ConnectionIndexResponse): boolean {
        return connection.authorizeIndex(request, response)
      }

      authenticatedUrl(baseUrl: string): string {
        return connection.authenticatedUrl(baseUrl)
      }
    }
  }
}

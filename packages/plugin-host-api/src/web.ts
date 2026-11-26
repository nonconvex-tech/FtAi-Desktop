/**
 * 插件的 HTTP：`ctx.webServer`（0.12 的 `@deepseek-ai/dsh-host-webserver`）与 `ctx.connection` 的宿主一半
 * （0.12 的 `@deepseek-ai/dsh-client-connection`），形状同 0.12。实现只在插件进程里（plugin-runtime 的 web-server.ts、
 * web-connection.ts）：路由由插件进程里的 `node:http` 分派，对外是宿主协议的端口，宿主把这个端口上宿主协议之外的路径转过来。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from 'cordis'

/** 路由的匹配方式：`exact` 只认这个路径；`prefix` 认 `p` 与 `p/<任意>`，多个前缀都认时取最长的。 */
export type WebRouteKind = 'exact' | 'prefix'

/** 一条路由。 */
export interface WebRoute {
  kind: WebRouteKind
  /** 绝对路径，结尾不带 `/`。 */
  path: string
  /** 整个答复由它负责（可以一直开着，如 SSE）。 */
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

/** 一条升级路由（如 WebSocket），只认这个路径。 */
export interface WebUpgradeRoute {
  /** 绝对路径，结尾不带 `/`。 */
  path: string
  /** 协议协商与升级之后的连接都由它负责。 */
  handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>
}

/** 首页注入行落在哪里：开头的 head 或 body 标签之后。 */
export type IndexInjectionPlacement = 'head' | 'body'

/** 首页的一行结构化注入（`webserver/index-inject`）。 */
export type IndexInjection =
  /** 在 `globalThis` 上放一个可以 JSON 序列化的值，排在后面的脚本行之前。 */
  | { kind: 'global'; name: string; value: unknown }
  /** 内联的经典脚本。`text` 不能含 `</script`。 */
  | { kind: 'script'; placement: IndexInjectionPlacement; text: string }
  /** 外部的经典脚本，按表里的顺序执行。 */
  | { kind: 'script-src'; placement: IndexInjectionPlacement; src: string }
  /** 外部脚本的预加载提示。 */
  | { kind: 'script-preload'; src: string }
  /** head 里的一个 `<style>`。`text` 不能含 `</style`。 */
  | { kind: 'style'; text: string }
  /** 原样的一段标记。 */
  | { kind: 'html'; placement: IndexInjectionPlacement; html: string }

/**
 * 插件的 HTTP 服务（`ctx.webServer`）。同 0.12：注册按调用方的作用域，插件停用时撤销；重名的路由在注册处抛错。
 * 宿主协议与应用页面自己的路径（`/`、`/index.html`、`/ws`、`/assets`、`/client` 下）不能注册。
 *
 * 宿主转发之前核对 Host 与 Origin（0.12 不核对）：Host 要是本机回环，或用户在设置「功能与插件」页加的可信 Host（经隧道等从外部
 * 访问时）；带 Origin 时要与 Host 是同一个主机与端口。不对的答 403，到不了插件。不带 Origin 的照收：服务器发来的 webhook、
 * 浏览器的普通跳转（如 OAuth 回调）都不带。隧道把 Host 改写成 localhost 的不用加可信 Host。
 */
export interface WebServer {
  /** 对外的端口（宿主协议的端口），每次启动都可能不同。 */
  readonly port: number
  /** 只听本机回环。 */
  readonly host: '127.0.0.1'
  /** 登记一条路由；返回撤销函数。 */
  register(route: WebRoute): () => void
  /** 登记一条升级路由；返回撤销函数。 */
  registerUpgrade(route: WebUpgradeRoute): () => void
  /** 占下兜底的位置：没有路由认的请求都交给它。只能有一个。 */
  registerFallback(handler: WebRoute['handler']): () => void
  /** 登记一个首页的 HTML 变换，`renderIndex` 在结构化的行之后按登记顺序套用。 */
  tapIndex(transform: (html: string) => string): () => void
  /** 按登记顺序套用 `tapIndex` 的变换。 */
  applyIndexTaps(html: string): string
  /** 发一次 `webserver/index-inject`，收集各监听者现在的行。 */
  collectIndexInjections(): IndexInjection[]
  /** 先渲染结构化的行，再套用 `tapIndex` 的变换。 */
  renderIndex(html: string): string
}

/** 把行写进转义属性值之前的转义。 */
function escapeHtmlAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function renderRow(row: IndexInjection): { placement: IndexInjectionPlacement; markup: string } {
  switch (row.kind) {
    case 'global': {
      // JSON 里的 `<` 转义掉，行里的字符串跳不出 script 元素
      const name = JSON.stringify(row.name).replaceAll('<', '\\u003c')
      const value = row.value === undefined ? 'undefined' : JSON.stringify(row.value).replaceAll('<', '\\u003c')
      return { placement: 'head', markup: `<script>globalThis[${name}] = ${value}</script>` }
    }
    case 'script':
      return { placement: row.placement, markup: `<script>${row.text}</script>` }
    case 'script-src':
      return { placement: row.placement, markup: `<script src="${escapeHtmlAttribute(row.src)}"></script>` }
    case 'script-preload':
      return { placement: 'head', markup: `<link rel="preload" as="script" href="${escapeHtmlAttribute(row.src)}">` }
    case 'style':
      return { placement: 'head', markup: `<style>${row.text}</style>` }
    case 'html':
      return { placement: row.placement, markup: row.html }
  }
}

/** 0.12 首页入口等的就绪信号：最后一行之后兑现。 */
const READY_MARKUP = '<script>(globalThis.__DSH_BOOT_READY__ ??= Promise.withResolvers()).resolve()</script>'

/**
 * 把行渲染进首页（同 0.12）：head 的行紧跟开头的 head 标签，body 的行紧跟开头的 body 标签，各按表里的顺序，最后是就绪信号。
 * 没有 head 或 body 标签时分别放在最前、最后。
 */
export function renderIndexInjections(html: string, rows: readonly IndexInjection[]): string {
  let head = ''
  let body = ''
  for (const row of rows) {
    const rendered = renderRow(row)
    if (rendered.placement === 'head') head += rendered.markup
    else body += rendered.markup
  }
  body += READY_MARKUP
  let out = html
  if (head !== '') {
    const open = /<head(?:\s[^>]*)?>/i.exec(out)
    out = open === null ? `${head}${out}` : `${out.slice(0, open.index + open[0].length)}${head}${out.slice(open.index + open[0].length)}`
  }
  const open = /<body(?:\s[^>]*)?>/i.exec(out)
  return open === null ? `${out}${body}` : `${out.slice(0, open.index + open[0].length)}${body}${out.slice(open.index + open[0].length)}`
}

// ---- ctx.connection 的宿主一半 ----

/** 共用的 API 前缀：`/api` 与 `/api/<任意>`。 */
export const API_PATH = '/api'

/** 核对一个请求要用的：请求头（node:http 或 Fetch 的写法都行）。 */
export interface ConnectionTrustRequest {
  readonly headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>
}

/** 分派之前拒绝的状态码；可以继续时为 undefined。 */
export type ConnectionRequestRejection = 401 | 403 | undefined

/** 首页请求（用令牌换浏览器会话）。 */
export interface ConnectionIndexRequest extends ConnectionTrustRequest {
  readonly method?: string | undefined
  readonly url?: string | undefined
}

/** 首页的答复。 */
export interface ConnectionIndexResponse {
  writeHead(status: number, headers?: Readonly<Record<string, string>>): unknown
  end(body?: string): unknown
}

/** 被放行的请求代表的一方：只有使用者本人（operator）。 */
export interface PeerScope {
  readonly id: string
  readonly ctx: Context
  dispose(): Promise<void>
}

/** 放行的结果：代表使用者，或拒绝的状态码。 */
export type PeerAdmission = { readonly peer: PeerScope } | { readonly rejection: 401 | 403 }

export type ConnectionFetchMethod = 'GET' | 'HEAD' | 'POST'

/** 请求体怎么交给路由：`buffered` 读完再给（受总量上限），`streaming` 按流给。 */
export type ConnectionRequestBodyMode = 'buffered' | 'streaming'

/** `/api` 下的一条精确路由，以 Fetch 的写法处理。 */
export interface ConnectionFetchRoute {
  /** `/api` 下的绝对路径；查询参数在请求的 URL 上。 */
  readonly path: string
  /** 这条路由认的方法；其余方法照常往下分派。 */
  readonly methods: readonly ConnectionFetchMethod[]
  readonly requestBody: ConnectionRequestBodyMode
  /** 处理一个已经核对、放行的请求。 */
  readonly fetch: (request: Request) => Promise<Response>
}

/** `/api` 上精确路由的登记。 */
export interface HostConnectionFetch {
  /** 登记一条；返回撤销函数。同一路径已登记时抛错。 */
  register(route: ConnectionFetchRoute): () => Promise<void>
}

/** 以 Fetch 的写法处理一个 `/api` 请求。 */
export interface ConnectionFetchHandler {
  /** 读请求体之前，按方法与地址给出请求体的交法。 */
  requestBodyMode(request: { readonly method: string; readonly url: URL }): ConnectionRequestBodyMode
  /** 分派一个已经放行的请求；没有路由时 404。 */
  fetch(request: Request): Promise<Response>
}

/** `ctx.connection` 的宿主一半。 */
export interface HostConnection {
  /** `/api` 上的精确路由。 */
  readonly fetch: HostConnectionFetch
  /** 被放行的请求代表的一方。 */
  readonly operator: PeerScope
  /** 只认登记的精确路由的 `/api` 分派。 */
  createSharedFetchHandler(channel: '/api'): ConnectionFetchHandler
  /**
   * 给插件自己的路由用的同一道关：Host 是本机回环、浏览器标的来源是同一个、并且已登录（应用自己的页面，或用
   * {@link authenticatedUrl} 换到浏览器会话的）。可以继续时为 undefined。
   */
  requestRejection(request: ConnectionTrustRequest): ConnectionRequestRejection
  /** 过了 {@link requestRejection} 的请求代表使用者。 */
  admit(request: ConnectionTrustRequest): PeerAdmission
  /** 首页请求：带着有效令牌时发浏览器会话的 Cookie 并转到干净的 `./`，已登录时放行，否则答 401。 */
  authorizeIndex(request: ConnectionIndexRequest, response: ConnectionIndexResponse): boolean
  /** 给地址加上这次启动的令牌（`?token=`），浏览器打开首页时换成会话。 */
  authenticatedUrl(baseUrl: string): string
}

declare module 'cordis' {
  interface Context {
    readonly webServer: WebServer
    readonly connection: HostConnection
  }
  interface Events {
    /**
     * 收集首页的结构化注入：每次收集都发一次，监听者把自己现在的行推进表里。
     * @param table - 可以改的表，按监听者的激活顺序追加。
     */
    'webserver/index-inject'(table: IndexInjection[]): void
    /**
     * 放行之后、交给 `/api` 的分派之前：监听者可以包一层或接手答复，`next` 交给下一个监听者或分派。
     * @mode waterfall
     */
    'connection/request'(request: IncomingMessage, response: ServerResponse, next: () => Promise<void>): Promise<void>
  }
}

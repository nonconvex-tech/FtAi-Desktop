/**
 * 行情的 REST 接口（从界面的 stock-quote 与自选服务移来）：公开的行情接口（标的信息、分时、K 线、
 * 财报 / 分红 / 相关股票、交易状态、证券搜索）与按身份下发的实时行情源列表。
 * 请求经宿主的账号服务发到 FTAI 服务端（同一个地址配置，出网按设置页的代理）；这里只拼路径、校验参数、
 * 归类失败，原样返回 JSON，解析与「404 当作没有数据」由界面做。
 * @module @ftai/plugin-market/rest
 */

import { RemoteError } from '@ftai/plugin-sdk/host'
import type { FtaiResponse } from '@ftai/plugin-sdk-internal/host'
import type { CandlestickAdjust, CandlestickQuery, JsonValue, MarketStreamSource, SecurityListKind } from './types.ts'

/** 行情源按身份下发，要带登录头。 */
export const REALTIME_SOURCES_PATH = '/api/v1/desktop/market/realtime-sources'
export const MARKET_STATUS_PATH = '/api/v1/market/status'
const SECURITY_PATH = '/api/v1/market/security/'
/** FTShare 数据源的股票资料，原样转发 FTShare 的响应；只覆盖 A 股股票。 */
const FTSHARE_SECURITY_PATH = '/api/v1/ftshare/security/'
/** 代码长度上限，与报价流一致。 */
export const MAX_SYMBOL_LENGTH = 32
const MAX_SEARCH_LENGTH = 64
const MAX_SEARCH_LIMIT = 50
const CANDLESTICK_ADJUSTS: readonly CandlestickAdjust[] = ['None', 'Forward', 'Backward']

function invalid(message: string): RemoteError<'ftai-market/invalid-argument'> {
  return new RemoteError('ftai-market/invalid-argument', message, {})
}

function isSafeCount(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

/** 代码只做 URL 编码，不换算后缀（服务端认 `600519.SH` 与 `sh.600519` 等多种写法）。 */
function encodedSymbol(symbol: string): string {
  if (symbol.length === 0 || symbol.length > MAX_SYMBOL_LENGTH) throw invalid('invalid symbol')
  return encodeURIComponent(symbol)
}

function securityBase(symbol: string): string {
  return SECURITY_PATH + encodedSymbol(symbol)
}

export function securityPath(symbol: string): string {
  return `${securityBase(symbol)}/info`
}

export function stockDetailPath(symbol: string): string {
  return `${FTSHARE_SECURITY_PATH}${encodedSymbol(symbol)}/detail`
}

export function stockDescriptionPath(symbol: string): string {
  return `${FTSHARE_SECURITY_PATH}${encodedSymbol(symbol)}/description`
}

export function intradayPath(symbol: string): string {
  return `${securityBase(symbol)}/intraday`
}

export function candlesticksPath(symbol: string, query: CandlestickQuery): string {
  const base = securityBase(symbol)
  if (!isSafeCount(query.limit)) throw invalid('invalid candlestick limit')
  // 复权口径原样拼进上游查询，渲染进程传来的值要先限定在上游认的三种里。
  if (!CANDLESTICK_ADJUSTS.includes(query.adjust)) throw invalid('invalid candlestick adjust')
  const params = new URLSearchParams({ interval_unit: query.interval, limit: String(query.limit), adjust_kind: query.adjust })
  for (const [key, value] of [['since_ts_millis', query.sinceTsMillis], ['until_ts_millis', query.untilTsMillis]] as const) {
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 0) throw invalid(`invalid ${key}`)
    params.set(key, String(value))
  }
  return `${base}/candlesticks?${params.toString()}`
}

/** 相关股票（指数为成分股）上游不带 limit 只回 3 条，最多给 20 条、不能翻页，个股与指数都取满。 */
const RELATED_LIMIT = 20

export function securityListPath(symbol: string, list: SecurityListKind): string {
  const path = `${securityBase(symbol)}/${list}`
  return list === 'related' ? `${path}?limit=${String(RELATED_LIMIT)}` : path
}

export function searchPath(query: string, limit: number): string {
  const trimmed = query.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SEARCH_LENGTH) throw invalid('invalid search query')
  if (!isSafeCount(limit) || limit > MAX_SEARCH_LIMIT) throw invalid('invalid search limit')
  return `${SECURITY_PATH}search?${new URLSearchParams({ q: trimmed, limit: String(limit) }).toString()}`
}

/**
 * 读行情接口的 JSON 响应。响应体不进错误：失败只给状态码，免得把服务端的原文带进界面日志。
 * @throws RemoteError `ftai-market/rejected`（非 2xx）、`ftai-market/invalid-response`（不是 JSON，如网关错误页）。
 */
export function readMarketJson(response: FtaiResponse): JsonValue {
  if (response.status < 200 || response.status >= 300) {
    throw new RemoteError('ftai-market/rejected', `HTTP ${String(response.status)}`, { status: response.status })
  }
  try {
    return JSON.parse(response.body) as JsonValue
  } catch {
    throw new RemoteError('ftai-market/invalid-response', 'response is not JSON', {})
  }
}

/**
 * 响应按 `Cache-Control` 可以复用多久（毫秒），0 为不缓存。界面直接请求时由浏览器的 HTTP 缓存做这件事，
 * 搬到宿主后 Node 的 fetch 没有缓存，这里只照 `max-age` 减去 `Age`；`no-store`、`no-cache`、`private` 与没写 `max-age` 都不缓存，
 * 不看 `Expires`（服务端总是同时给 `max-age`）。
 */
export function freshForMs(headers: Headers): number {
  const directives = (headers.get('cache-control') ?? '').toLowerCase().split(',').map((directive) => directive.trim())
  if (directives.some((directive) => directive === 'no-store' || directive === 'no-cache' || directive === 'private')) return 0
  const maxAge = Number(directives.find((directive) => directive.startsWith('max-age='))?.slice('max-age='.length))
  if (!Number.isFinite(maxAge) || maxAge <= 0) return 0
  const age = Number(headers.get('age') ?? 0)
  return Math.max(0, maxAge - (Number.isFinite(age) ? age : 0)) * 1000
}

/** 服务端下发的行情源（已按优先级排序），只留 `wss://` 且带私有 CA 的；形状不对时为空。 */
export function parseRealtimeSources(payload: unknown): MarketStreamSource[] {
  if (!Array.isArray(payload)) return []
  return payload.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return []
    const { id, url, ca_pem: caPem } = item as Record<string, unknown>
    if (typeof id !== 'string' || typeof url !== 'string' || typeof caPem !== 'string') return []
    return isSource({ id, url, caPem }) ? [{ id, url, caPem }] : []
  })
}

export function isSource(value: MarketStreamSource): boolean {
  return value.url.startsWith('wss://') && value.caPem.trim().length > 0 && URL.canParse(value.url)
}

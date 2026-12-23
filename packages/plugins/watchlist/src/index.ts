/**
 * 自选（服务 `ctx.ftaiWatchlist`，remote 命名空间 `ftaiWatchlist`）。
 *
 * 自选列表、加减自选与个股资讯从界面移来：请求经宿主的账号服务（内部 SDK 的 `ftaiAccount`）带登录头发出，
 * 原样返回 JSON，解析由界面做。账号服务不在时按不可用处理，不随它的生命周期启停。
 * 行情（报价、图表、标的详情、实时报价）不在这里，界面直接调宿主的行情插件 @ftai/plugin-market。
 * @module @ftai/plugin-watchlist
 */

import { Buffer } from 'node:buffer'
import type { Context } from 'cordis'
import { Remote, RemoteError, TypertRemoteService, type Domain } from '@ftai/plugin-sdk/host'
import type { FtaiResponse } from '@ftai/plugin-sdk-internal/host'
import { DRAWINGS_DOMAIN, isDrawings, type StockChartDrawing } from './drawings.ts'
import type { JsonValue } from './types.ts'

export type * from './types.ts'

export const WATCHLIST_PATH = '/api/v1/watchlist'
export const NEWS_FEED_PATH = '/api/v1/feed'
/** 资讯每页条数；界面按「这一页不满」判断没有更多，与它保持一致。 */
export const NEWS_FEED_PAGE_SIZE = 20
const MAX_SYMBOL_LENGTH = 32
/** 市场标识（如 `cn`）的形状。 */
const MARKET_ID = /^[a-z]{1,16}$/

type JsonRecord = { [key: string]: JsonValue }

function isRecord(value: JsonValue | undefined): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 占位行：非交易时段上游会给出 `close=0` 的行，涨跌幅随之算成 -100%。`close` 为 null 是服务端没有这只标的的行情，
 * 不算占位、也没有可回退的，原样留给界面兜底。
 */
function isPlaceholderItem(item: JsonRecord): boolean {
  const close = item.close
  return (typeof close === 'string' || typeof close === 'number') && !(Number(close) > 0)
}

declare module 'cordis' {
  interface Context {
    ftaiWatchlist: FtaiWatchlist
  }
}

function unavailable(message: string): RemoteError<'ftai-watchlist/unavailable'> {
  return new RemoteError('ftai-watchlist/unavailable', message, {})
}

function signedOut(): RemoteError<'ftai-watchlist/signed-out'> {
  return new RemoteError('ftai-watchlist/signed-out', 'not signed in', {})
}

/**
 * 代码要拼进路径：编码挡住了分隔符，点段（`.`、`..`）编码后不变、会被当成上一级路径，单独拒绝。
 * 形状不再细究，不认识的代码由服务端回错。
 */
function checkSymbol(symbol: string): void {
  if (typeof symbol !== 'string' || symbol.length === 0 || symbol.length > MAX_SYMBOL_LENGTH || symbol === '.' || symbol === '..') {
    throw invalidArgument('invalid symbol')
  }
}

function drawingKey(symbol: string): string {
  checkSymbol(symbol)
  // per-record 的键直接用于文件名。可逆编码保留标的代码里的点，也避免不同代码撞名。
  return Buffer.from(symbol, 'utf16le').toString('base64url')
}

function invalidArgument(message: string): RemoteError<'ftai-watchlist/invalid-argument'> {
  return new RemoteError('ftai-watchlist/invalid-argument', message, {})
}

export class FtaiWatchlist extends TypertRemoteService {
  static inject = ['storageDomain']
  /** remote 调用的 this.ctx 指向调用方；本机数据域必须从插件自己的作用域打开。 */
  private readonly home: Context
  private drawingStore?: Promise<Domain<typeof DRAWINGS_DOMAIN>>

  /** 每个标的最近一份有效的自选行（原始 JSON），按代码存；只在内存里，宿主重启后从头攒。 */
  private readonly lastValid = new Map<string, JsonRecord>()
  constructor(ctx: Context) {
    super(ctx, 'ftaiWatchlist')
    this.home = ctx

  }

  private drawingDomain() {
    // 画线第一次用到时才打开域；其失败不影响自选列表，下次读取可以重试。
    return this.drawingStore ??= this.home.storageDomain.open(DRAWINGS_DOMAIN).catch(error => {
      delete this.drawingStore
      throw error
    })
  }

  @Remote
  async drawings(symbol: string): Promise<StockChartDrawing[]> {
    const key = drawingKey(symbol)
    return (await this.drawingDomain()).table('symbols').get(key)?.drawings ?? []
  }

  @Remote
  async saveDrawings(symbol: string, drawings: StockChartDrawing[]): Promise<null> {
    const key = drawingKey(symbol)
    if (!isDrawings(drawings)) throw invalidArgument('invalid drawings')
    // 域的写队列按 put 的调用顺序落盘，同一标的后写的整份覆盖先写的。
    await (await this.drawingDomain()).table('symbols').put(key, { drawings })
    return null
  }

  /**
   * 当前用户的自选列表，带详细行情字段。
   * 有效的行存为备份；占位行（见 {@link isPlaceholderItem}）的行情整行换成该标的最近一份有效的，
   * 只有置顶状态取这次的（那是用户的设置，不是行情）；宿主启动后还没拿到过有效行时原样返回。
   * @param markets - 要哪些市场的自选（如 `['cn']`）：服务端缺省只给 A 股，声明了才返回其他市场的，并附上每行的数据能力。
   * @throws RemoteError `ftai-watchlist/signed-out`、`invalid-argument`、`unavailable`。
   */
  @Remote
  async list(markets: string[], signal: AbortSignal): Promise<JsonValue> {
    if (markets.length === 0 || !markets.every((market) => MARKET_ID.test(market))) throw invalidArgument('invalid markets')
    const query = new URLSearchParams({ detail: 'true', markets: markets.join(',') })
    const response = await this.send(`${WATCHLIST_PATH}?${query.toString()}`, 'GET', signal)
    const value = this.json(response)
    if (!Array.isArray(value)) return value
    return value.map((item) => {
      if (!isRecord(item) || typeof item.symbol !== 'string') return item
      if (isPlaceholderItem(item)) {
        const backup = this.lastValid.get(item.symbol)
        return backup ? { ...backup, pinned: item.pinned ?? false } : item
      }
      // close 为 null 的行没有行情，不当备份
      if (item.close !== null) this.lastValid.set(item.symbol, item)
      return item
    })
  }

  /**
   * 加入自选。
   * @throws RemoteError `ftai-watchlist/signed-out`、`invalid-argument`、`unavailable`。
   */
  @Remote
  async addSymbol(symbol: string, signal: AbortSignal): Promise<void> {
    checkSymbol(symbol)
    await this.send(`${WATCHLIST_PATH}/${encodeURIComponent(symbol)}`, 'POST', signal)
  }

  /**
   * 移出自选。
   * @throws RemoteError `ftai-watchlist/signed-out`、`invalid-argument`、`unavailable`。
   */
  @Remote
  async removeSymbol(symbol: string, signal: AbortSignal): Promise<void> {
    checkSymbol(symbol)
    await this.send(`${WATCHLIST_PATH}/${encodeURIComponent(symbol)}`, 'DELETE', signal)
  }

  /**
   * 一只股票已落库的 AI 资讯解读，一页 {@link NEWS_FEED_PAGE_SIZE} 条，原样返回。服务端按用户校验权益，所以带登录头。
   * @param cursor - 上一页最后一条的 `cursor` 原样回传，第一页为 null。
   * @throws RemoteError `ftai-watchlist/signed-out`、`invalid-argument`、`unavailable`。
   */
  @Remote
  async newsFeed(symbol: string, cursor: string | null, signal: AbortSignal): Promise<JsonValue> {
    checkSymbol(symbol)
    const query = new URLSearchParams({
      limit: String(NEWS_FEED_PAGE_SIZE),
      category: 'news_summary',
      symbol,
      ...(cursor === null ? {} : { cursor }),
    })
    return this.json(await this.send(`${NEWS_FEED_PATH}?${query.toString()}`, 'GET', signal))
  }

  /** 已登录时的账号服务；它的 `currentUserId` 先等保存的登录恢复完，不把「还没恢复」当成未登录。 */
  private async signedIn() {
    const account = this.ctx.get('ftaiAccount')
    if (account === undefined) throw unavailable('the account service is not running')
    if (await account.currentUserId() === null) throw signedOut()
    return account
  }

  /** 以登录身份发请求，失败归为未登录或不可用；只把 2xx 交回去。 */
  private async send(path: string, method: 'GET' | 'POST' | 'DELETE', signal: AbortSignal): Promise<FtaiResponse> {
    const account = await this.signedIn()
    let response: FtaiResponse
    try {
      response = await account.request(path, { method })
    } catch (error) {
      signal.throwIfAborted()
      throw unavailable(error instanceof Error ? error.message : String(error))
    }
    // 宿主的账号服务不能中途取消请求：界面已经取消的，答复到了也不用
    signal.throwIfAborted()
    if (response.status === 401) throw signedOut()
    if (response.status < 200 || response.status >= 300) throw unavailable(`HTTP ${String(response.status)}`)
    return response
  }

  private json(response: FtaiResponse): JsonValue {
    try {
      return JSON.parse(response.body) as JsonValue
    } catch {
      // 网关错误页等
      throw unavailable('response is not JSON')
    }
  }
}

export default FtaiWatchlist

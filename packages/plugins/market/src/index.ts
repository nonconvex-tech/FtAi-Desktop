/**
 * 行情（服务 `ctx.ftaiMarket`，remote 命名空间 `ftaiMarket`）。后端在 Rust 宿主的 TS 插件进程里。
 *
 * - **实时行情**（stream.ts）：旧版主进程的 `market-stream.ts` 迁到宿主。界面经 `quotes` 流下发代码、收合批的原始报价；
 *   行情源由这里按身份向服务端取，连接期间沿用，断开后下次开流重取。每个源声明覆盖哪些交易所，覆盖范围相同的源为一组
 *   （组内按下发顺序主备切换），每组一条连接，代码按后缀分到第一个覆盖它的组，没有源覆盖的代码不订阅（只用拉取接口）。
 *   连接跟着最新打开的那条流走，没有流时断开（旧版靠窗口销毁）。出网按设置页的代理（经宿主的本机隧道代理，tunnel.ts）。
 * - **行情 REST**（rest.ts，服务端 `/api/v2/market`）：标的信息、实时详情与基础信息、分时、K 线、财报 / 分红 / 相关股票、
 *   按市场的交易状态与证券搜索；
 *   经宿主的账号服务（内部 SDK 的 `ftaiAccount`）发出、不带登录头，原样返回 JSON，解析由界面做。账号服务不在时按不可达处理。
 *   响应按 `Cache-Control` 在内存里复用（旧版在界面时靠浏览器的 HTTP 缓存），同一路径的并发请求合成一次，同时在途的请求至多 6 个。
 * - **行情卡片快照**（snapshot.ts）：卡片第一次显示时保存的行情写进会话日志（`plugin:ftai/stock-card`，模型看不到），
 *   同旧版写进 rollout；界面按轮次挂回消息，分叉与侧聊随日志继承。同一轮同一张卡以第一次为准。
 *   只能写进本宿主上运行着的会话，否则以 `ftai-market/not-live` 失败。
 * @module @ftai/plugin-market
 */

import type { Context } from 'cordis'
import { appendPluginRecord, pluginRecordOf, Remote, RemoteError, TypertRemoteService } from '@ftai/plugin-sdk/host'
import type { FtaiResponse } from '@ftai/plugin-sdk-internal/host'
import { z as zod } from 'zod'
import { assignToGroups, groupSources } from './source-groups.ts'
import {
  candlesticksPath, detailPath, freshForMs, intradayPath, marketCatalogPath, marketIndicesPath, marketStatusPath,
  MAX_SYMBOL_LENGTH, parseRealtimeSources, profilePath, readMarketJson, REALTIME_SOURCES_PATH, searchPath,
  securityListPath, securityPath,
} from './rest.ts'
import { atPreviousClose, dropInvalidCandles, dropInvalidIntradayPoints, isValidSnapshot } from './last-valid.ts'
import { snapshotProblem } from './snapshot.ts'
import { MarketStream, type QuoteListener, type StreamDeps } from './stream.ts'
import { connectTunnel } from './tunnel.ts'
import {
  STOCK_CARD_RECORD, type CandlestickQuery, type JsonValue, type MarketStreamSource, type SecurityListKind,
  type StockCardSnapshotInput,
} from './types.ts'

export type * from './types.ts'
export { STOCK_CARD_RECORD } from './types.ts'
/** 宿主自己用的投影：会话的最后一轮与已存快照的卡片，用来校验轮次与判重。 */
const STOCK_CARD_PROJECTION = 'ftaiStockCards'
/** 单次订阅的代码数上限，防止异常载荷把整张代码表塞给行情源。 */
const MAX_SYMBOLS = 2_000
/** 最后一条流关掉后等一会儿再断开：界面换代码时是先关旧流再开新流，同一个源接着用，不必重连。 */
const STOP_GRACE_MS = 1_000
/** 响应缓存的条数上限（每条是一次完整响应，500 根 K 线解析后约 0.2MB，最坏约 20MB）；来回切十几个标的、几个周期够用。 */
const MAX_CACHE_ENTRIES = 100
/**
 * 同时在途的行情请求数上限，对齐浏览器对同一主机的 6 个连接。请求在界面时浏览器天然排队；迁到宿主后宿主发请求
 * 不限连接数，自选页一进来每行两张小图几十个请求同时打到网关，部分会 502 或超时。
 */
const MAX_CONCURRENT_REQUESTS = 6

interface InflightRequest {
  promise: Promise<JsonValue>
  /** 所有调用方都取消时中止：还在排队的请求出队，不再发出。 */
  controller: AbortController
  /** 还在等它的调用方数。 */
  waiters: number
}

interface StockCardIndex {
  lastTurn: number
  /** `${turn}:${cardId}`。 */
  cards: string[]
}

const indexSchema = zod.object({ lastTurn: zod.number(), cards: zod.array(zod.string()) })

declare module '@ftai/plugin-sdk/host' {
  interface PluginRecordMap {
    /** 一张行情卡片的快照；只写日志，模型看不到。 */
    'plugin:ftai/stock-card': StockCardSnapshotInput
  }

  interface SessionProjectionStateMap {
    ftaiStockCards: StockCardIndex
  }
}

declare module 'cordis' {
  interface Context {
    ftaiMarket: FtaiMarket
  }
}

export interface Config {
  /** 测试用：缩短连接的时间常量。 */
  timing?: StreamDeps['timing']
}

function isSymbol(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SYMBOL_LENGTH
}

function cardKey(turn: number, cardId: string): string {
  return `${String(turn)}:${cardId}`
}

export class FtaiMarket extends TypertRemoteService {
  static inject = ['agents', 'sessionProjections']

  private readonly streamDeps: StreamDeps
  /** 每组行情源一条连接，按组的 key（排好序的交易所）存；组消失时断开并删掉。 */
  private readonly streams = new Map<string, MarketStream>()
  /** 当前拥有连接的那条流；新打开的流接管，旧流随即结束推送。 */
  private owner: symbol | undefined
  /** 叫醒当前那条流（接管时让它看到自己已不是主人、结束掉）。 */
  private wakeOwner: (() => void) | undefined
  private stopTimer: NodeJS.Timeout | undefined
  /**
   * 这次连接用的行情源。第一条流打开时取，同时打开的流等同一次请求；连接断开（最后一条流结束、宽限期过后）时丢掉，
   * 下次开流重新取——同旧版每次进入自选页取一次。取不到时为空列表，只用拉取接口。
   */
  private sources: Promise<MarketStreamSource[]> | undefined
  /** 快照逐个写：先读投影判重再追加，中间要等宿主，并发写同一张卡时不能都判成还没存过。 */
  private writing: Promise<unknown> = Promise.resolve()
  /** 每个标的最近一份有效的标的信息（原始 JSON），按代码存；只在内存里，宿主重启后从头攒。 */
  private readonly lastValid = new Map<string, { [key: string]: JsonValue }>()
  /** 按 `Cache-Control` 可复用的响应，按路径存；只在内存里，插件停用或热替换时随实例丢掉。 */
  private readonly cache = new Map<string, { expiresAt: number; value: JsonValue }>()
  /** 正在进行的请求，按路径存。 */
  private readonly inflight = new Map<string, InflightRequest>()
  /** 正在发的请求数与排队等名额的请求，见 {@link MAX_CONCURRENT_REQUESTS}。 */
  private active = 0
  private readonly waiting: Array<() => void> = []

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'ftaiMarket')
    this.streamDeps = {
      // 该走代理时宿主给一张本机隧道代理的票；出网服务不在时直连（同 0.12 里出网插件不在时）
      tunnel: async (url, signal) => {
        const ticket = await ctx.get('ftaiNetwork')?.tunnel(url.href)
        return ticket == null ? undefined : await connectTunnel(ticket, signal)
      },
      log: (level, message) => { ctx.logger[level](`market-stream: ${message}`) },
      ...config.timing === undefined ? {} : { timing: config.timing },
    }
    ctx.effect(() => () => {
      clearTimeout(this.stopTimer)
      this.owner = undefined
      this.sources = undefined
      this.stopStreams()
    }, 'ftai-market: stream lifetime')

    ctx.sessionProjections.register({
      key: STOCK_CARD_PROJECTION,
      stateVersion: 1,
      stateSchema: indexSchema,
      init: () => ({ lastTurn: 0, cards: [] }),
      apply: (state, event) => {
        if (event.type === 'turn/start') {
          const { turn } = event.data as { turn: number }
          return turn > state.lastTurn ? { ...state, lastTurn: turn } : state
        }
        const record = pluginRecordOf(event)
        if (record?.type !== STOCK_CARD_RECORD) return state
        const { turn, cardId } = record.data as Partial<StockCardSnapshotInput>
        if (typeof turn !== 'number' || typeof cardId !== 'string') return state
        const key = cardKey(turn, cardId)
        return state.cards.includes(key) ? state : { ...state, cards: [...state.cards, key] }
      },
    })
  }

  /**
   * 实时报价：下发代码，之后每批推送一组行情源的原始 quote 消息（同一代码只留最新一条）。
   * 新打开的流接管连接（只换代码时不重连），之前的流随即结束；流结束后连接留一秒等下一条流，没有就断开。
   * 取不到行情源（未登录、服务端没有下发、请求失败）或代码为空时不建连，流照常开着、不推送。
   * @param symbols - 行情源的代码格式，至多 2000 个。
   * @param signal - 流的生命周期。
   * @throws RemoteError `ftai-market/invalid-argument`。
   */
  @Remote({ mode: 'stream' })
  async *quotes(symbols: string[], signal: AbortSignal): AsyncIterable<JsonValue[]> {
    if (symbols.length > MAX_SYMBOLS || !symbols.every(isSymbol)) {
      throw new RemoteError('ftai-market/invalid-argument', 'invalid market stream symbols', {})
    }
    // 先等行情源再接管：同时打开的几条流等的是同一次请求，按打开的顺序接管，留下最新的那条
    this.sources ??= this.fetchRealtimeSources()
    const sources = await this.sources
    if (signal.aborted) return
    const id = Symbol('quotes')
    // 界面收得慢时把还没送出的报价按代码合并，只送最新的
    const pending = new Map<string, JsonValue>()
    let wake: (() => void) | undefined
    const alerted = (): void => { wake?.() }
    const previous = this.wakeOwner
    this.owner = id
    this.wakeOwner = alerted
    previous?.()
    clearTimeout(this.stopTimer)
    this.stopTimer = undefined
    signal.addEventListener('abort', alerted, { once: true })
    this.updateStreams(sources, symbols, (quotes) => {
      if (this.owner !== id) return
      for (const quote of quotes) {
        const symbol = (quote as { symbol?: unknown } | null)?.symbol
        if (typeof symbol === 'string') pending.set(symbol, quote)
      }
      wake?.()
    })
    try {
      while (!signal.aborted && this.owner === id) {
        if (pending.size > 0) {
          const batch = [...pending.values()]
          pending.clear()
          yield batch
          continue
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', alerted)
      if (this.owner === id) {
        this.owner = undefined
        this.wakeOwner = undefined
        this.stopTimer = setTimeout(() => {
          this.stopTimer = undefined
          if (this.owner !== undefined) return
          this.stopStreams()
          this.sources = undefined
        }, STOP_GRACE_MS)
      }
    }
  }

  /**
   * 实时行情覆盖的交易所（大写短后缀，排好序）：界面据此判断哪些代码有实时推送、哪些只靠轮询。
   * 有流开着时沿用那次取到的行情源；没有时单独取一次、不留存（免得未登录时取到的空列表被之后的流沿用）。
   * 取不到行情源（未登录、服务端没有下发、请求失败）时为空。
   */
  @Remote
  async realtimeExchanges(signal: AbortSignal): Promise<string[]> {
    const sources = await (this.sources ?? this.fetchRealtimeSources())
    signal.throwIfAborted()
    return [...new Set(sources.flatMap((source) => source.exchanges))].sort()
  }

  /**
   * 同步各组连接：每个代码按后缀分到第一个覆盖它的组（组内只换代码时不重连）；不再有的组断开。
   * 没有源覆盖的代码不订阅：一次订阅里混入行情源不支持的代码，整个订阅都会被拒。
   */
  private updateStreams(sources: readonly MarketStreamSource[], symbols: readonly string[], listener: QuoteListener): void {
    const groups = groupSources(sources)
    const assigned = assignToGroups(groups, symbols)
    for (const [key, stream] of this.streams) {
      if (assigned.has(key)) continue
      stream.stop()
      this.streams.delete(key)
    }
    for (const group of groups) {
      let stream = this.streams.get(group.key)
      if (!stream) {
        stream = new MarketStream(this.streamDeps)
        this.streams.set(group.key, stream)
      }
      stream.update(group.sources, assigned.get(group.key)!, listener)
    }
  }

  private stopStreams(): void {
    for (const stream of this.streams.values()) stream.stop()
    this.streams.clear()
  }

  /**
   * 标的信息。服务端以 200 + null 表示没有这个标的；同一代码空间可能有不同类型的标的，由界面按 `type` 认。
   * 非交易时段上游会给出 `close=0` 的占位快照：有效的存为备份，无效的整份换成最近一份有效的，
   * 让界面上的各项始终属于同一个有效时点；宿主启动后还没拿到过有效快照时（如停牌股）按昨收显示、涨跌记 0。
   * @throws RemoteError `ftai-market/invalid-argument`、`rejected`、`unreachable`、`invalid-response`（下同）。
   */
  @Remote
  async security(symbol: string, signal: AbortSignal): Promise<JsonValue> {
    const value = await this.get(securityPath(symbol), signal)
    // null 是「没有这个标的」，不是占位数据，不碰备份
    if (value === null) return value
    if (!isValidSnapshot(value)) return this.lastValid.get(symbol) ?? atPreviousClose(value)
    this.lastValid.set(symbol, value)
    return value
  }

  /**
   * 实时详情：估值、量比、股息率与盘口（服务端已截到该标的的档数），原样返回。
   * 上游没有这份资料时服务端回 404（`rejected`，如 A 股的指数、ETF），由界面当作没有。
   */
  @Remote
  async detail(symbol: string, signal: AbortSignal): Promise<JsonValue> {
    return await this.get(detailPath(symbol), signal)
  }

  /** 基础信息：交易状态、行业、融资融券与上市日期，原样返回；没有时同 {@link detail}。 */
  @Remote
  async profile(symbol: string, signal: AbortSignal): Promise<JsonValue> {
    return await this.get(profilePath(symbol), signal)
  }

  /** 当日分时；价格为 0 的占位点丢掉。 */
  @Remote
  async intraday(symbol: string, signal: AbortSignal): Promise<JsonValue> {
    return dropInvalidIntradayPoints(await this.get(intradayPath(symbol), signal))
  }

  /** K 线；服务端只有 1 / 5 分钟、日、周、月，更长的分钟 K 由界面聚合。OHLC 为 0 或不自洽的占位 K 线丢掉。 */
  @Remote
  async candlesticks(symbol: string, query: CandlestickQuery, signal: AbortSignal): Promise<JsonValue> {
    return dropInvalidCandles(await this.get(candlesticksPath(symbol, query), signal))
  }

  /** 财报、分红或相关股票；裸代码会 404、未覆盖的标的为 null，界面都当作没有数据。 */
  @Remote
  async securityList(symbol: string, list: SecurityListKind, signal: AbortSignal): Promise<JsonValue> {
    return this.get(securityListPath(symbol, list), signal)
  }

  /**
   * 某个市场的交易状态（按服务端的交易日历，节假日只有它知道）。
   * @param market - 市场标识，如 `cn`。
   */
  @Remote
  async marketStatus(market: string, signal: AbortSignal): Promise<JsonValue> {
    return this.get(marketStatusPath(market), signal)
  }

  /**
   * 某个市场的目录：交易所、重点指数分组、行业与主题指数系列、全部指数（代码、名称、交易所）与小窗指数配置。
   * 旧后端没有这个接口，回 404 由界面回退到本地静态目录。
   */
  @Remote
  async marketCatalog(market: string, signal: AbortSignal): Promise<JsonValue> {
    return this.get(marketCatalogPath(market), signal)
  }

  /**
   * 某个市场的批量指数详情，字段与单个标的接口相同；不给 `symbols` 时返回该市场全部指数。
   * 与 {@link security} 一样处理非交易时段的 `close=0` 占位快照：有效快照存备份，无效的用最近一份有效快照或按昨收补齐；
   * 按标的代码分别存，互不影响。旧后端没有这个接口，回 404 由界面回退到逐只请求。
   */
  @Remote
  async marketIndices(market: string, symbols: string[] | undefined, signal: AbortSignal): Promise<JsonValue> {
    const value = await this.get(marketIndicesPath(market, symbols), signal)
    if (!Array.isArray(value)) return value
    return value.map((item) => this.normalizeSnapshot(item))
  }

  /** 把一份带 `close=0` 占位快照的行情换成最近一份有效快照或按昨收显示；按 `symbol` 字段记账。 */
  private normalizeSnapshot(value: JsonValue): JsonValue {
    const symbol = typeof value === 'object' && value !== null && !Array.isArray(value) && typeof value.symbol === 'string'
      ? value.symbol
      : undefined
    if (isValidSnapshot(value)) {
      if (symbol !== undefined) this.lastValid.set(symbol, value)
      return value
    }
    // null 是「没有这个标的」，不是占位数据，不碰备份
    if (value === null) return value
    return (symbol === undefined ? undefined : this.lastValid.get(symbol)) ?? atPreviousClose(value)
  }

  /**
   * 证券搜索。
   * @param limit - 结果条数，至多 50。
   * @param markets - 要搜的市场标识，如 `['cn']`。
   */
  @Remote
  async searchSecurities(query: string, limit: number, markets: string[], signal: AbortSignal): Promise<JsonValue> {
    return this.get(searchPath(query, limit, markets), signal)
  }

  /**
   * 保存一张行情卡片的快照：写进会话日志，界面重载历史时按轮次挂回那条消息。同一轮的同一张卡已经存过时什么也不做。
   * @param sessionId - 卡片所在的会话（界面要先持有它的引用）。
   * @throws RemoteError `ftai-market/invalid-snapshot`、`ftai-market/not-live`。
   */
  @Remote
  async putStockCardSnapshot(sessionId: string, snapshot: StockCardSnapshotInput): Promise<void> {
    const write = this.writing.then(() => this.writeSnapshot(sessionId, snapshot))
    this.writing = write.catch(() => undefined)
    await write
  }

  private async writeSnapshot(sessionId: string, snapshot: StockCardSnapshotInput): Promise<void> {
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) throw new RemoteError('ftai-market/not-live', `session "${sessionId}" is not live`, {})
    const index = await this.ctx.sessionProjections.stateOf(agent.session, STOCK_CARD_PROJECTION) ?? { lastTurn: 0, cards: [] }
    const problem = snapshotProblem(snapshot, index.lastTurn)
    if (problem !== undefined) throw new RemoteError('ftai-market/invalid-snapshot', problem, { message: problem })
    if (index.cards.includes(cardKey(snapshot.turn, snapshot.cardId))) return
    // 兑现时本进程的投影已经折叠了这条记录，排在后面的写入读得到它
    await appendPluginRecord(agent.session, STOCK_CARD_RECORD, {
      turn: snapshot.turn,
      cardId: snapshot.cardId,
      cardIndex: snapshot.cardIndex,
      schemaVersion: snapshot.schemaVersion,
      capturedAtMillis: snapshot.capturedAtMillis,
      quoteUpdatedAtMillis: snapshot.quoteUpdatedAtMillis,
      snapshot: snapshot.snapshot,
    })
  }

  /**
   * 发一个公开的行情请求（不带登录头）。响应按 `Cache-Control` 留在内存里复用（同旧版界面的浏览器 HTTP 缓存，
   * 切换页面回来不必重新加载）；同一路径正在请求时后来的调用共用这一次。宿主的请求中止不了：调用方取消时自己先返回，
   * 所有调用方都取消了就不再让后来的调用共用它；还在排队的随即出队，已经发出的在后台跑完。请求不带登录头，缓存不分身份。
   */
  private async get(path: string, signal: AbortSignal): Promise<JsonValue> {
    const cached = this.cache.get(path)
    if (cached !== undefined) {
      if (cached.expiresAt > Date.now()) return cached.value
      this.cache.delete(path)
    }
    signal.throwIfAborted()
    let shared = this.inflight.get(path)
    if (shared === undefined) {
      const controller = new AbortController()
      const entry: InflightRequest = {
        controller,
        waiters: 0,
        promise: this.fetchJson(path, controller.signal).finally(() => {
          if (this.inflight.get(path) === entry) this.inflight.delete(path)
        }),
      }
      // 调用方都取消后没人等它的结果，免得未处理的拒绝
      entry.promise.catch(() => {})
      this.inflight.set(path, entry)
      shared = entry
    }
    const request = shared
    request.waiters += 1
    return await new Promise<JsonValue>((resolve, reject) => {
      const onAbort = (): void => {
        reject(signal.reason)
        request.waiters -= 1
        if (request.waiters > 0) return
        request.controller.abort()
        if (this.inflight.get(path) === request) this.inflight.delete(path)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      request.promise.then(resolve, reject).finally(() => { signal.removeEventListener('abort', onAbort) })
    })
  }

  /** @param queued - 所有调用方都取消时触发：还在排队就出队、不发请求；已经发出的中止不了。 */
  private async fetchJson(path: string, queued: AbortSignal): Promise<JsonValue> {
    const account = this.ctx.get('ftaiAccount')
    if (account === undefined) throw new RemoteError('ftai-market/unreachable', 'the account service is not running', {})
    // 名额占到宿主交回整个响应为止
    await this.acquire(queued)
    try {
      let response: FtaiResponse
      try {
        response = await account.request(path, { anonymous: true })
      } catch (error) {
        throw new RemoteError('ftai-market/unreachable', error instanceof Error ? error.message : String(error), {})
      }
      const ttlMs = freshForMs(new Headers(response.headers))
      const value = readMarketJson(response)
      if (ttlMs > 0) this.remember(path, value, Date.now() + ttlMs)
      return value
    } finally {
      this.release()
    }
  }

  /** 占一个请求名额，满了按先来后到排队；排队期间取消的直接出队，不占名额。 */
  private async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.active < MAX_CONCURRENT_REQUESTS) {
      this.active += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      const grant = (): void => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => {
        this.waiting.splice(this.waiting.indexOf(grant), 1)
        reject(signal.reason)
      }
      this.waiting.push(grant)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** 还回名额：有人排队就直接转给队首（在途数不变），否则在途数减一。 */
  private release(): void {
    const next = this.waiting.shift()
    if (next === undefined) this.active -= 1
    else next()
  }

  /** 写入缓存；满了先清过期的，仍满时按写入顺序丢最旧的。 */
  private remember(path: string, value: JsonValue, expiresAt: number): void {
    this.cache.delete(path)
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const now = Date.now()
      for (const [key, entry] of this.cache) if (entry.expiresAt <= now) this.cache.delete(key)
      if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!)
    }
    this.cache.set(path, { expiresAt, value })
  }

  /** 按身份取行情源。未登录时不请求；失败只记日志、返回空列表：实时行情是增强，拿不到时界面照常用拉取接口。 */
  private async fetchRealtimeSources(): Promise<MarketStreamSource[]> {
    const account = this.ctx.get('ftaiAccount')
    if (account === undefined) return []
    try {
      // 账号服务自己先等启动时的登录恢复完，不把「还没恢复」当成未登录
      if (await account.currentUserId() === null) return []
      return parseRealtimeSources(readMarketJson(await account.request(REALTIME_SOURCES_PATH, {})))
    } catch (error) {
      this.ctx.logger.warn(`ftai-market: could not load the realtime sources: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }
}

export default FtaiMarket

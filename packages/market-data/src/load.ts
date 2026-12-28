/**
 * 行情接口的解析与加载。请求经宿主的行情插件（`@ftai/plugin-market`，remote 命名空间 `ftaiMarket`）发出：宿主拼路径、
 * 归类失败、原样给回 JSON；这里按信任边界逐字段校验，数值转成 Decimal。
 * remote 与日志由调用方经 {@link createMarketData} 交进来（应用与插件各自持有自己的 remote 绑定与日志）。
 * @module @ftai/market-data/load
 */
import type { RemoteResult, RemoteNamespaceMap } from '@ftai/plugin-sdk/remote'
import type {} from '@ftai/plugin-market/remote'
// 错误码与 details 的类型：行情插件后端在 @ftai/plugin-market/types 登记的（扩充 @ftai/plugin-sdk/host 的表），界面一侧的同名表沿用它
import type { CandlestickInterval, JsonValue, SecurityListKind } from '@ftai/plugin-market/types'
import Decimal from 'decimal.js'
import { isMarketId, marketOfSymbol, type MarketDefinition, type MarketId } from './markets.ts'
import {
  SECURITY_QUOTE_FIELDS,
  STOCK_TRADING_STATUSES,
  isQuoteNumeric,
  type DividendRecord,
  type FinancialReport,
  type MarketCatalog,
  type MarketCatalogGroup,
  type MarketCatalogIndex,
  type MarketCatalogSectorSeries,
  type MarketTradingStatus,
  type OrderLevel,
  type RelatedSecurity,
  type SecurityCapabilities,
  type SecurityDetail,
  type SecurityInfo,
  type SecurityProfile,
  type SecurityQuoteField,
  type SecurityStatus,
  type StockCandlestick,
  type StockInstrumentType,
  type StockInterval,
  type StockIntradayPoint,
  type StockQuote,
  type StockSeries,
  type StockCandleAdjust,
  type StockSeriesLoadOptions,
  type StockTradingStatus,
} from './model.ts'
import { afterCloseCursorMillis, elapsedTradingMinutes, marketClock, marketDateKey } from './trading-clock.ts'

export type FtaiMarketRemote = RemoteNamespaceMap['ftaiMarket']

/** 请求失败时写日志的去处；只写请求说明、状态码与错误类型，不含响应体。 */
export interface MarketDataLogger {
  warn(message: string, details: Record<string, unknown>): void
  debug(message: string, details: Record<string, unknown>): void
}

export interface MarketDataSource {
  /** 宿主行情插件的 remote；命名空间还没挂上时等它挂上。 */
  remote(signal?: AbortSignal): Promise<FtaiMarketRemote>
  logger: MarketDataLogger
}

export class StockMarketError extends Error {
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'StockMarketError'
    this.status = status
  }
}

const CANDLE_LIMIT = 60
/** 上游 K 线接口单次至多返回的根数（`limit` 再大也只回这么多），也是翻页的页长。 */
export const CANDLE_PAGE_LIMIT = 500
/** 瞬时失败后隔多久重试一次。 */
const RETRY_DELAY_MS = 500
/** 网关过载、上游抖动这类状态码隔一会儿再试多半就好；404、400 等重试也没用。 */
const TRANSIENT_STATUSES = new Set([429, 502, 503, 504])

/** 宿主给回的失败是否值得重试：连不上（含超时）或网关类状态码。 */
function isTransientFailure(result: RemoteResult<JsonValue>): boolean {
  if (result.ok) return false
  const { error } = result
  if (error.code === 'ftai-market/unreachable') return true
  return error.code === 'ftai-market/rejected' && TRANSIENT_STATUSES.has(error.details.status)
}

/** 等一段时间；取消时立刻以取消原因拒绝。 */
function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
const CANDLE_INTERVALS: Record<Exclude<StockInterval, 'intraday'>, CandlestickInterval> = {
  '1m': 'Minute',
  '5m': 'Minute5',
  '15m': 'Minute5',
  '30m': 'Minute5',
  '60m': 'Minute5',
  '90m': 'Minute5',
  '2h': 'Minute5',
  '1d': 'Day',
  '1w': 'Week',
  '1mo': 'Month',
}

/** 分钟级周期（1 分–2 小时）：请求的是分钟或 5 分钟 K，同一交易日有多根 K 线。 */
export function isMinuteInterval(interval: StockInterval): boolean {
  return interval !== 'intraday' && CANDLE_INTERVALS[interval].startsWith('Minute')
}
const CANDLE_AGGREGATE_COUNTS: Partial<Record<StockInterval, number>> = {
  '15m': 3,
  '30m': 6,
  '60m': 12,
  '90m': 18,
  '2h': 24,
}
const INSTRUMENT_TYPES: readonly StockInstrumentType[] = ['stock', 'index']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStockInstrumentType(value: unknown): value is StockInstrumentType {
  return typeof value === 'string' && INSTRUMENT_TYPES.includes(value as StockInstrumentType)
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw new StockMarketError(`Invalid market field: ${key}`)
  return value
}

function requiredDecimal(record: Record<string, unknown>, key: string): Decimal {
  const value = record[key]
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new StockMarketError(`Invalid market decimal field: ${key}`)
  }
  try {
    const decimal = new Decimal(String(value))
    if (!decimal.isFinite()) throw new Error('not finite')
    return decimal
  } catch {
    throw new StockMarketError(`Invalid market decimal field: ${key}`)
  }
}

function nullableDecimal(record: Record<string, unknown>, key: string): Decimal | null {
  if (record[key] === null) return null
  return requiredDecimal(record, key)
}

function requiredMillis(record: Record<string, unknown>, key: string): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new StockMarketError(`Invalid market timestamp field: ${key}`)
  }
  return value
}

function requiredNanosAsMillis(record: Record<string, unknown>, key: string): number {
  const millis = requiredDecimal(record, key).div(1_000_000).floor().toNumber()
  if (!Number.isSafeInteger(millis)) {
    throw new StockMarketError(`Invalid market timestamp field: ${key}`)
  }
  return millis
}

/**
 * 从按时间排好的 1 分钟 K 里取出当地日期满足 `inRange` 的那几天作分时点；其前最后一个交易日整天作昨收与指标预热。
 * 没有落在范围内的 K 线时返回空。
 */
function intradayOfDays(
  market: MarketDefinition,
  candles: readonly StockCandlestick[],
  inRange: (dateKey: string) => boolean,
): DayIntraday {
  const days = candles.filter((candle) => inRange(marketDateKey(market, candle.closeTimeMillis)))
  const before = days[0] ? candles.filter((candle) => candle.closeTimeMillis < days[0]!.closeTimeMillis) : []
  const previous = before[before.length - 1]
  const warmupDateKey = previous ? marketDateKey(market, previous.closeTimeMillis) : null
  return {
    points: days.map((candle) => ({
      timeMillis: candle.closeTimeMillis,
      price: candle.close,
      turnover: candle.turnover,
      volume: candle.volume,
    })),
    previousClose: previous?.close ?? null,
    indicatorCandles: days.length === 0 ? [] : [
      ...before.filter((candle) => marketDateKey(market, candle.closeTimeMillis) === warmupDateKey),
      ...days,
    ],
  }
}

/** 一周至多几个交易日：周 K 的多日分时与它的量比基准都按这个数取。 */
export const WEEK_TRADING_DAYS = 5

function parseStockQuote(value: unknown): StockQuote {
  if (!isRecord(value)) throw new StockMarketError('Invalid market quote response')
  const instrumentType = value.type
  if (!isStockInstrumentType(instrumentType)) {
    throw new StockMarketError('Invalid market field: type')
  }
  return {
    instrumentType,
    updatedAtMillis: requiredNanosAsMillis(value, 'ts_nanos'),
    symbol: requiredString(value, 'symbol'),
    name: requiredString(value, 'symbol_name'),
    price: nullableDecimal(value, 'close'),
    change: requiredDecimal(value, 'change'),
    changePercent: requiredDecimal(value, 'change_rate').mul(100),
    previousClose: nullableDecimal(value, 'prev_close'),
    open: nullableDecimal(value, 'open'),
    high: nullableDecimal(value, 'high'),
    low: nullableDecimal(value, 'low'),
    volume: requiredDecimal(value, 'volume'),
    turnover: requiredDecimal(value, 'turnover'),
  }
}

const CAPABILITY_FLAGS = [
  ['intraday', 'intraday'],
  ['valuation', 'valuation'],
  ['profile', 'profile'],
  ['financialReports', 'financial_reports'],
  ['dividends', 'dividends'],
  ['related', 'related'],
] as const
const CANDLESTICK_INTERVALS: readonly CandlestickInterval[] = ['Minute', 'Minute5', 'Day', 'Week', 'Month']

/** 数据能力逐项校验；服务端以后新增、本版不认识的 K 线周期与报价字段跳过，不当成错误。 */
export function parseCapabilities(value: unknown): SecurityCapabilities {
  if (!isRecord(value)) throw new StockMarketError('Invalid market field: capabilities')
  const flags = Object.fromEntries(CAPABILITY_FLAGS.map(([key, field]) => {
    if (typeof value[field] !== 'boolean') throw new StockMarketError(`Invalid market field: capabilities.${field}`)
    return [key, value[field]]
  })) as Omit<SecurityCapabilities, 'quoteFields' | 'candlestickIntervals' | 'orderBookLevels'>
  // 还没有这一项的服务端只提供 A 股，字段是全的
  const quoteFields = value.quote_fields === undefined ? SECURITY_QUOTE_FIELDS : value.quote_fields
  const intervals = value.candlestick_intervals
  const levels = value.order_book_levels
  if (!Array.isArray(quoteFields)) throw new StockMarketError('Invalid market field: capabilities.quote_fields')
  if (!Array.isArray(intervals)) throw new StockMarketError('Invalid market field: capabilities.candlestick_intervals')
  if (typeof levels !== 'number' || !Number.isSafeInteger(levels) || levels < 0) {
    throw new StockMarketError('Invalid market field: capabilities.order_book_levels')
  }
  return {
    ...flags,
    quoteFields: SECURITY_QUOTE_FIELDS.filter((field) => quoteFields.includes(field)),
    candlestickIntervals: CANDLESTICK_INTERVALS.filter((interval) => intervals.includes(interval)),
    orderBookLevels: levels,
  }
}

// 下面两个判断里能力为 undefined 表示标的信息还没到，按有处理：界面先画占位、各项资料照常并行请求，到了再按声明收掉没有的。

/** 标的信息里有没有这个报价或指标字段。 */
export function providesQuoteField(capabilities: SecurityCapabilities | undefined, field: SecurityQuoteField): boolean {
  return !capabilities || capabilities.quoteFields.includes(field)
}

/** 有没有这个周期的图表。15 分到 2 小时由 5 分钟 K 聚合，多日分时（`days` 大于 1）由 1 分钟 K 拼成，都看上游有没有那一种。 */
export function supportsInterval(
  capabilities: SecurityCapabilities | undefined,
  interval: StockInterval,
  days = 1,
): boolean {
  if (!capabilities) return true
  if (interval !== 'intraday') return capabilities.candlestickIntervals.includes(CANDLE_INTERVALS[interval])
  return days > 1 ? capabilities.candlestickIntervals.includes('Minute') : capabilities.intraday
}

/** 要显示的周期：`wanted` 有就用它，没有时换成 `options` 里第一个有的，一个都没有时为 null。 */
export function resolveInterval<T extends StockInterval>(
  capabilities: SecurityCapabilities | undefined,
  wanted: T,
  options: readonly T[],
): T | null {
  if (supportsInterval(capabilities, wanted)) return wanted
  return options.find((option) => supportsInterval(capabilities, option)) ?? null
}

/** 详情接口保留服务端字段名，数值统一转换为 Decimal，避免渲染层丢失精度。 */
export function parseSecurityInfo(value: unknown): SecurityInfo {
  if (!isRecord(value)) throw new StockMarketError('Invalid security info response')
  // 详情接口覆盖 ETF、转债等各类标的，类型只要是非空字符串即可；报价接口仍按 StockInstrumentType 校验类型是否与请求一致。
  const type = requiredString(value, 'type')
  if (!isMarketId(value.market)) throw new StockMarketError('Invalid market field: market')
  const tsNanos = requiredDecimal(value, 'ts_nanos').toString()
  const capabilities = parseCapabilities(value.capabilities)
  const symbolId = requiredString(value, 'symbol_id')
  return {
    type,
    market: value.market,
    capabilities,
    symbol: requiredString(value, 'symbol'),
    symbol_id: symbolId,
    symbol_name: value.symbol_name === null ? symbolId : requiredString(value, 'symbol_name'),
    board: value.board === null ? null : requiredString(value, 'board'),
    ts_nanos: tsNanos,
    updatedAtMillis: requiredNanosAsMillis(value, 'ts_nanos'),
    ...Object.fromEntries(
      // 声明了的字段必须在响应里（可以为 null）；没声明的以声明为准，不看响应里有没有
      SECURITY_QUOTE_FIELDS.map((key) => [key, providesQuoteField(capabilities, key) ? nullableDecimal(value, key) : null]),
    ) as Pick<SecurityInfo, SecurityQuoteField>,
    introduction: value.introduction === null ? null : requiredString(value, 'introduction'),
  }
}

/** 目录里的字符串字段必须是非空字符串；后端字段名与展示名都按原样保留。 */
function catalogString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new StockMarketError(`Invalid market field: ${label}`)
  return value
}

function catalogStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new StockMarketError(`Invalid market field: ${label}`)
  return value.map((item) => catalogString(item, label))
}

/**
 * 市场目录按信任边界逐字段校验，并把服务端的 snake_case 映射成界面用的 camelCase。
 * 市场必须与请求的一致；分组、系列与指数的未知字段忽略（后端以后加字段不破坏旧客户端）。
 */
export function parseMarketCatalog(value: unknown, market: MarketId): MarketCatalog {
  if (!isRecord(value)) throw new StockMarketError('Invalid market catalog response')
  if (value.market !== market) throw new StockMarketError('Invalid market field: market')
  const exchanges = catalogStringArray(value.exchanges, 'exchanges')

  if (!Array.isArray(value.key_index_groups)) throw new StockMarketError('Invalid market field: key_index_groups')
  const keyIndexGroups: MarketCatalogGroup[] = value.key_index_groups.map((group) => {
    if (!isRecord(group)) throw new StockMarketError('Invalid market field: key_index_groups')
    return {
      id: catalogString(group.id, 'key_index_groups.id'),
      symbols: catalogStringArray(group.symbols, 'key_index_groups.symbols'),
    }
  })

  if (!Array.isArray(value.sector_series)) throw new StockMarketError('Invalid market field: sector_series')
  const sectorSeries: MarketCatalogSectorSeries[] = value.sector_series.map((series) => {
    if (!isRecord(series)) throw new StockMarketError('Invalid market field: sector_series')
    const { kind } = series
    if (kind !== 'industry' && kind !== 'theme') throw new StockMarketError('Invalid market field: sector_series.kind')
    return {
      id: catalogString(series.id, 'sector_series.id'),
      kind,
      symbols: catalogStringArray(series.symbols, 'sector_series.symbols'),
    }
  })

  if (!Array.isArray(value.indices)) throw new StockMarketError('Invalid market field: indices')
  const indices: MarketCatalogIndex[] = value.indices.map((index) => {
    if (!isRecord(index)) throw new StockMarketError('Invalid market field: indices')
    return {
      symbol: catalogString(index.symbol, 'indices.symbol'),
      name: catalogString(index.name, 'indices.name'),
      exchange: catalogString(index.exchange, 'indices.exchange'),
    }
  })

  const mini = value.mini_indices
  if (!isRecord(mini)) throw new StockMarketError('Invalid market field: mini_indices')
  return {
    market,
    exchanges,
    keyIndexGroups,
    sectorSeries,
    indices,
    miniIndices: {
      featured: catalogStringArray(mini.featured, 'mini_indices.featured'),
      defaults: catalogStringArray(mini.defaults, 'mini_indices.defaults'),
    },
  }
}

/** 可选字段：缺失或为 null 都按没有值处理。 */
function optionalDecimal(record: Record<string, unknown>, key: string): Decimal | null {
  return record[key] === undefined ? null : nullableDecimal(record, key)
}

function parseOrderLevels(value: unknown): OrderLevel[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new StockMarketError('Invalid market field: order levels')
  return value.map((level) => {
    if (!isRecord(level)) throw new StockMarketError('Invalid market field: order level')
    return { price: optionalDecimal(level, 'price'), volume: optionalDecimal(level, 'volume') }
  })
}

function sumVolume(levels: readonly OrderLevel[]): Decimal {
  return levels.reduce((sum, level) => sum.plus(level.volume ?? 0), new Decimal(0))
}

/** 实时详情：盘口已由服务端截到该标的的档数，委差按全部给出的档位算。 */
export function parseSecurityDetail(value: unknown): SecurityDetail {
  if (!isRecord(value)) throw new StockMarketError('Invalid security detail response')
  const bids = parseOrderLevels(value.bids)
  const asks = parseOrderLevels(value.asks)
  return {
    bids,
    asks,
    orderDiff: bids.length + asks.length > 0 ? sumVolume(bids).minus(sumVolume(asks)) : null,
    volumeRatio: optionalDecimal(value, 'volume_ratio'),
    dividendYieldTtm: optionalDecimal(value, 'dividend_yield_ttm'),
    peStatic: optionalDecimal(value, 'pe_static'),
    peDynamic: optionalDecimal(value, 'pe_dynamic'),
  }
}

const SECURITY_STATUSES: Readonly<Record<string, SecurityStatus | null>> = { normal: null, suspended: 'suspended', delisted: 'delisted' }

function optionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 基础信息；不认识的状态值是协议变了，报错而不是当成正常交易。其余字段形状不对时按没有值处理。 */
export function parseSecurityProfile(value: unknown): SecurityProfile {
  if (!isRecord(value)) throw new StockMarketError('Invalid security profile response')
  const status = SECURITY_STATUSES[requiredString(value, 'status')]
  if (status === undefined) throw new StockMarketError('Invalid market field: status')
  const listingDate = optionalString(value, 'listing_date')
  return {
    status,
    industry: optionalString(value, 'industry'),
    marginable: typeof value.marginable === 'boolean' ? value.marginable : null,
    listingDate: listingDate !== null && /^\d{4}-\d{2}-\d{2}$/.test(listingDate) ? listingDate : null,
  }
}

/** 接口的成交量单位为股，进入图表领域后换算成所属市场的手。 */
function parseIntradayPoint(value: unknown, lotSize: number): StockIntradayPoint {
  if (!isRecord(value)) throw new StockMarketError('Invalid intraday response item')
  return {
    timeMillis: requiredMillis(value, 'ts_millis'),
    price: requiredDecimal(value, 'price'),
    turnover: requiredDecimal(value, 'turnover'),
    volume: requiredDecimal(value, 'volume').div(lotSize),
  }
}

function parseCandlestick(value: unknown, lotSize: number): StockCandlestick {
  if (!isRecord(value)) throw new StockMarketError('Invalid candlestick response item')
  return {
    openTimeMillis: requiredMillis(value, 'ts_millis_open'),
    closeTimeMillis: requiredMillis(value, 'ts_millis'),
    open: requiredDecimal(value, 'open'),
    high: requiredDecimal(value, 'high'),
    low: requiredDecimal(value, 'low'),
    close: requiredDecimal(value, 'close'),
    turnover: requiredDecimal(value, 'turnover'),
    volume: requiredDecimal(value, 'volume').div(lotSize),
  }
}

function parseArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new StockMarketError(`Invalid ${label} response`)
  return value
}

function sortAndDedupe<T>(values: T[], time: (value: T) => number): T[] {
  const sorted = [...values].sort((left, right) => time(left) - time(right))
  const result: T[] = []
  for (const value of sorted) {
    const previous = result[result.length - 1]
    if (previous && time(previous) === time(value)) result[result.length - 1] = value
    else result.push(value)
  }
  return result
}

/**
 * 服务端只有 1/5 分钟 K；更长周期用交易时段槽位聚合，避免两段之间的休市被算进同一根 K 线。
 * 翻页时要对合并后的全部 5 分钟 K 整体重新聚合：分页边界可能落在一根聚合 K 线中间，分页各自聚合会把它切成两段。
 */
export function aggregateMinute5Candles(
  market: MarketDefinition,
  candles: readonly StockCandlestick[],
  interval: Exclude<StockInterval, 'intraday'>,
): StockCandlestick[] {
  const groupCount = CANDLE_AGGREGATE_COUNTS[interval]
  if (!groupCount) return [...candles]
  const groups = new Map<string, StockCandlestick[]>()
  for (const candle of candles) {
    const clock = marketClock(market, candle.openTimeMillis)
    const slot = elapsedTradingMinutes(market, clock.minutes)
    const key = `${clock.dateKey}:${Math.floor(slot / (groupCount * 5))}`
    const group = groups.get(key)
    if (group) group.push(candle)
    else groups.set(key, [candle])
  }
  return [...groups.values()].map((group) => ({
    openTimeMillis: group[0]!.openTimeMillis,
    closeTimeMillis: group[group.length - 1]!.closeTimeMillis,
    open: group[0]!.open,
    high: group.reduce((value, candle) => Decimal.max(value, candle.high), group[0]!.high),
    low: group.reduce((value, candle) => Decimal.min(value, candle.low), group[0]!.low),
    close: group[group.length - 1]!.close,
    turnover: group.reduce((value, candle) => value.plus(candle.turnover), new Decimal(0)),
    volume: group.reduce((value, candle) => value.plus(candle.volume), new Decimal(0)),
  })).sort((left, right) => left.openTimeMillis - right.openTimeMillis)
}

/**
 * 截取按时间升序的数据里最新 `days` 个当地交易日（停牌、节假日没有数据，自然跳过）。
 * `complete` 表示数据里还有比保留的最早一日更早的日子：分页边界只会切开取回的最早一日，
 * 有更早的日子说明保留的每一日都是整天，不必再往前翻。
 */
export function latestTradingDays<T>(
  market: MarketDefinition,
  items: readonly T[],
  days: number,
  time: (item: T) => number,
): { items: T[]; complete: boolean } {
  const dateKeys = new Set<string>()
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const dateKey = marketDateKey(market, time(items[index]!))
    if (!dateKeys.has(dateKey) && dateKeys.size === days) return { items: items.slice(index + 1), complete: true }
    dateKeys.add(dateKey)
  }
  return { items: [...items], complete: false }
}

/** 合并两段同周期的原始 K 线：按开盘时刻排序去重，同一时刻以 `newer` 的为准（轮询拿到的最新一页覆盖旧尾部）。 */
export function mergeCandlesticks(
  older: readonly StockCandlestick[],
  newer: readonly StockCandlestick[],
): StockCandlestick[] {
  return sortAndDedupe([...older, ...newer], (candle) => candle.openTimeMillis)
}

/**
 * K 线的一页：上游周期的原始 K 线（15 分～2 小时是未聚合的 5 分钟 K），按开盘时刻升序。
 * `ended` 为上游在这一页之前已没有数据（空页或不足一整页），之后不必再往前翻。
 */
export interface CandlestickPage {
  candles: StockCandlestick[]
  ended: boolean
}

/** 某一天的分时（不复权）与昨收；昨收取同一页里前一交易日最后一根 1 分钟 K 的收盘，页里没有时为 null。 */
export interface DayIntraday {
  points: StockIntradayPoint[]
  previousClose: Decimal | null
  /** 分时指标（MACD、RSI、KDJ）用的 1 分钟 K：当天加前一交易日的预热，与 loadIntradayIndicatorCandles 同形。 */
  indicatorCandles: StockCandlestick[]
}

/**
 * 分钟级周期里某个交易分钟落在当日第几根 K 线；日及以上周期返回 null。
 * 分组与接口的 5 分钟 K、aggregateMinute5Candles 一致：每根覆盖 N 个交易分钟，开盘前的集合竞价并入第一根。
 */
export function minuteCandleIndex(slot: number, interval: StockInterval): number | null {
  if (interval === '1m') return slot
  const minutes = interval === '5m' ? 5 : (CANDLE_AGGREGATE_COUNTS[interval] ?? 0) * 5
  return minutes > 0 ? Math.max(0, Math.ceil(slot / minutes) - 1) : null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isFinancialReport(value: unknown): value is FinancialReport {
  return isRecord(value)
    && isNonEmptyString(value.reporting_period)
    && ['revenue', 'net_profit', 'eps'].every((key) => value[key] !== undefined && isQuoteNumeric(value[key]))
    && ['bvps', 'net_profit_margin', 'debt_to_asset_ratio'].every((key) => isQuoteNumeric(value[key]))
}

function isDividendRecord(value: unknown): value is DividendRecord {
  return isRecord(value)
    && isNonEmptyString(value.reporting_period)
    && typeof value.description === 'string'
    && isNullableString(value.ex_dividend_date)
    && isNullableString(value.ann_url)
}

function isRelatedSecurity(value: unknown): value is RelatedSecurity {
  return isRecord(value)
    && isNonEmptyString(value.symbol)
    && isNonEmptyString(value.symbol_id)
    && isNullableString(value.name)
    && isNullableString(value.close)
    && (value.change_rate === null || (typeof value.change_rate === 'number' && Number.isFinite(value.change_rate)))
}

/** 报告期是 `YYYY-MM-DD`，字符串比较即时间序；服务端财报升序、分红降序，统一归一为降序。 */
function byPeriodDesc<T extends { reporting_period: string }>(items: T[]): T[] {
  return [...items].sort((left, right) => right.reporting_period.localeCompare(left.reporting_period))
}

/** 404 由上层转成空数据的那几类请求，失败日志只记 debug。 */
function isNotFound(error: unknown): boolean {
  return error instanceof StockMarketError && error.status === 404
}

/**
 * 一组绑定到某个宿主连接的行情加载函数。
 * @param source - 行情插件的 remote 与写失败日志的去处。
 */
function candleToIntradayPoint(candle: StockCandlestick): StockIntradayPoint {
  return { timeMillis: candle.closeTimeMillis, price: candle.close, turnover: candle.turnover, volume: candle.volume }
}

/**
 * 代码所属的市场。不属于已登记市场或格式不对的代码服务端也会以 400 拒绝，这里提前按同样的状态码失败，不发请求。
 * @throws StockMarketError 状态码 400。
 */
function requireMarket(symbol: string): MarketDefinition {
  const market = marketOfSymbol(symbol)
  if (!market) throw new StockMarketError(`Unsupported market symbol: ${symbol}`, 400)
  return market
}

export function createMarketData(source: MarketDataSource) {
  /** 失败日志：请求说明（资源与代码）、状态码与错误类型，不含响应体。 */
  function logFailure(params: {
    request: string
    status?: number
    error?: string
    detail?: string
    level?: 'warn' | 'debug'
  }): void {
    const details = {
      request: params.request,
      ...(params.status === undefined ? {} : { status: params.status }),
      ...(params.error === undefined ? {} : { error: params.error }),
      ...(params.detail === undefined ? {} : { detail: params.detail }),
    }
    if (params.level === 'debug') source.logger.debug('request failed', details)
    else source.logger.warn('request failed', details)
  }

  /**
   * 经宿主请求一个行情接口并解析，瞬时失败重试一次，把失败换成 StockMarketError（带状态码，404 由上层转成空数据）并记日志；
   * 主动取消原样抛出、不记。
   * @param request - 写进日志的请求说明（资源与代码）。
   */
  async function requestJson<T>(
    request: string,
    call: (remote: FtaiMarketRemote) => Promise<RemoteResult<JsonValue>>,
    signal: AbortSignal | undefined,
    parse: (value: unknown) => T,
  ): Promise<T> {
    async function attempt(): Promise<RemoteResult<JsonValue>> {
      try {
        // 将取消信号交给命名空间等待；忽略取消的绑定晚回来后，不能补发旧请求。
        signal?.throwIfAborted()
        const remote = await source.remote(signal)
        signal?.throwIfAborted()
        return await call(remote)
      } catch (error) {
        // 切换标的或页面时的主动取消是正常控制流，不应污染反馈日志。
        if (signal?.aborted) throw error
        logFailure({ request, error: 'remote_failed', detail: error instanceof Error ? error.message : String(error) })
        throw error
      }
    }

    let result = await attempt()
    // 瞬时失败自动重试一次：列表小图一次发很多请求，偶发一个失败就要用户手动点重试。只记最后一次的失败。
    if (isTransientFailure(result) && !signal?.aborted) {
      await delay(RETRY_DELAY_MS, signal)
      result = await attempt()
    }

    if (!result.ok) {
      if (signal?.aborted) throw signal.reason
      const { error } = result
      if (error.code === 'ftai-market/rejected') {
        const { status } = error.details
        // 分时/K 线的 404 会在上层转成空数据，保留 debug 线索但避免制造错误噪音。
        logFailure({ request, status, level: status === 404 ? 'debug' : 'warn' })
        throw new StockMarketError(`Market request failed with HTTP ${status}`, status)
      }
      logFailure({ request, error: error.code, detail: error.message })
      throw new StockMarketError(`Market request failed: ${error.code}`)
    }

    try {
      return parse(result.value)
    } catch (error) {
      logFailure({
        request,
        error: 'invalid_schema',
        detail: error instanceof Error ? error.message : 'response validation failed',
      })
      throw error
    }
  }

  async function requestCandlesticks(
    symbol: string,
    interval: CandlestickInterval,
    limit: number,
    signal?: AbortSignal,
    adjust: StockCandleAdjust = 'Forward',
    range: Pick<StockSeriesLoadOptions, 'sinceTsMillis' | 'untilTsMillis'> = {},
  ): Promise<StockCandlestick[] | null> {
    const { lotSize } = requireMarket(symbol)
    const query = {
      interval,
      limit,
      adjust,
      ...(range.sinceTsMillis === undefined ? {} : { sinceTsMillis: range.sinceTsMillis }),
      ...(range.untilTsMillis === undefined ? {} : { untilTsMillis: range.untilTsMillis }),
    }
    return requestJson(`candlesticks ${symbol}`, (remote) => remote.candlesticks(symbol, query, signal), signal, (value) => {
      if (value === null) return null
      const candles = parseArray(value, 'candlestick').map((item) => parseCandlestick(item, lotSize))
      return sortAndDedupe(candles, (candle) => candle.openTimeMillis)
    })
  }

  /** 财报与分红裸代码会 404、未覆盖标的返回 null，二者都视为“暂无数据”，与分时 / K 线一致。 */
  async function requestSecurityList<T>(
    symbol: string,
    list: SecurityListKind,
    isItem: (value: unknown) => value is T,
    signal?: AbortSignal,
  ): Promise<T[]> {
    try {
      return await requestJson(`${list} ${symbol}`, (remote) => remote.securityList(symbol, list, signal), signal, (value) => {
        if (value === null) return []
        const items = parseArray(value, list)
        if (!items.every(isItem)) throw new StockMarketError(`Invalid ${list} response item`)
        return items
      })
    } catch (error) {
      if (isNotFound(error)) return []
      throw error
    }
  }

  /** 报价；标的不存在（200 + null）或服务端类型与请求的不一致时为 null。 */
  async function loadStockQuote(
    params: { symbol: string; instrumentType: StockInstrumentType },
    signal?: AbortSignal,
  ): Promise<StockQuote | null> {
    return requestJson(`info ${params.symbol}`, (remote) => remote.security(params.symbol, signal), signal, (value) => {
      if (value === null) return null
      const quote = parseStockQuote(value)
      // 同一代码空间可能包含不同标的类型，必须以服务端类型为准，避免展示错误资产。
      return quote.instrumentType === params.instrumentType ? quote : null
    })
  }

  async function loadStockSeries(
    symbol: string,
    interval: StockInterval,
    signal?: AbortSignal,
    options: StockSeriesLoadOptions = {},
  ): Promise<StockSeries | null> {
    try {
      const market = requireMarket(symbol)
      if (interval === 'intraday') {
        return await requestJson(`intraday ${symbol}`, (remote) => remote.intraday(symbol, signal), signal, (value) => {
          if (value === null) return null
          const points = parseArray(value, 'intraday').map((item) => parseIntradayPoint(item, market.lotSize))
          return { kind: 'intraday', points: sortAndDedupe(points, (point) => point.timeMillis) }
        })
      }

      const groupCount = CANDLE_AGGREGATE_COUNTS[interval] ?? 1
      const candles = await requestCandlesticks(
        symbol,
        CANDLE_INTERVALS[interval],
        (options.limit ?? CANDLE_LIMIT) * groupCount,
        signal,
        options.adjust,
        options,
      )
      return candles === null
        ? null
        : { kind: 'candlesticks', candles: aggregateMinute5Candles(market, candles, interval) }
    } catch (error) {
      if (isNotFound(error)) {
        return interval === 'intraday'
          ? { kind: 'intraday', points: [] }
          : { kind: 'candlesticks', candles: [] }
      }
      throw error
    }
  }

  /**
   * 按游标往前取一页原始 K 线：`untilTsMillis` 返回该时刻之前最近的一整页，缺省为最新一页。
   * 上游的 `since_ts_millis` 返回的也是最新 N 根、不能往后数，所以只能从新往旧翻；调用方传「已加载最早一根的开盘时刻 − 1」。
   * 不聚合：15 分～2 小时由调用方把合并后的全部 5 分钟 K 交给 {@link aggregateMinute5Candles}。
   */
  async function loadCandlestickPage(
    symbol: string,
    interval: Exclude<StockInterval, 'intraday'>,
    options: Pick<StockSeriesLoadOptions, 'adjust' | 'untilTsMillis'> = {},
    signal?: AbortSignal,
  ): Promise<CandlestickPage> {
    try {
      const candles = await requestCandlesticks(
        symbol,
        CANDLE_INTERVALS[interval],
        CANDLE_PAGE_LIMIT,
        signal,
        options.adjust,
        options.untilTsMillis === undefined ? {} : { untilTsMillis: options.untilTsMillis },
      ) ?? []
      return { candles, ended: candles.length < CANDLE_PAGE_LIMIT }
    } catch (error) {
      // 与 loadStockSeries 一致：404 视为没有数据，也就翻到头了。
      if (isNotFound(error)) return { candles: [], ended: true }
      throw error
    }
  }

  /**
   * 收齐最新 `days` 个交易日的原始 1 分钟或 5 分钟 K：上游单次至多返回一页（500 根，1 分钟 K 约 2 日），
   * 不够就以已取到的最早一根为游标往前翻，直到最早一日完整或上游没有更早的数据（如 1 分钟 K 起点 2022-04-19）。
   * 上游没有这个标的（首页 null 或 404）时返回 null；后面的页 404 视为翻到头。
   * @param untilTsMillis - 截至这个时刻之前；缺省为最新。
   */
  async function loadTradingDayCandles(
    symbol: string,
    interval: 'Minute' | 'Minute5',
    days: number,
    adjust: 'None' | 'Forward',
    signal?: AbortSignal,
    untilTsMillis?: number,
  ): Promise<StockCandlestick[] | null> {
    const market = requireMarket(symbol)
    let candles: StockCandlestick[] = []
    let until = untilTsMillis
    // 每页至少覆盖一个交易日，翻 days + 1 页一定够；上限只防上游返回异常数据时无限翻页。
    for (let page = 0; page <= days; page += 1) {
      let batch: StockCandlestick[] | null
      try {
        batch = await requestCandlesticks(
          symbol, interval, CANDLE_PAGE_LIMIT, signal, adjust, until === undefined ? {} : { untilTsMillis: until },
        )
      } catch (error) {
        if (!isNotFound(error)) throw error
        batch = null
      }
      if (batch === null && page === 0) return null
      candles = mergeCandlesticks(batch ?? [], candles)
      const latest = latestTradingDays(market, candles, days, (candle) => candle.closeTimeMillis)
      if (latest.complete || !batch || batch.length < CANDLE_PAGE_LIMIT) return latest.items
      // 游标取最早一根的收盘时刻 − 1：上游无论按开盘还是收盘时刻截断，都不会漏掉它前面那根；重叠的一根由合并去重。
      until = batch[0]!.closeTimeMillis - 1
    }
    return latestTradingDays(market, candles, days, (candle) => candle.closeTimeMillis).items
  }

  /** 多日分时复用 1 分钟 K（1–10 日），按收盘时刻转成分时点。 */
  async function loadMultiDayIntradaySeries(
    symbol: string,
    days: number,
    signal?: AbortSignal,
  ): Promise<StockSeries | null> {
    const dayCount = Math.max(1, Math.min(10, Math.floor(days)))
    const candles = await loadTradingDayCandles(symbol, 'Minute', dayCount, 'Forward', signal)
    return candles === null ? null : { kind: 'intraday', points: candles.map(candleToIntradayPoint) }
  }

  /**
   * 某一个当地交易日的分时：以当天收盘后一分钟（A 股 15:01）为游标取之前最近的一页 1 分钟 K，只留当天的，按收盘时刻转成分时点。
   * 上游的游标返回的是「该时刻之前最近 N 根」，非交易日或早于上游 1 分钟数据起点（2022-04-19）的日子会取回前面别的日子，
   * 按日期过滤后为空，调用方据此显示无数据。A 股一天 241 根（含集合竞价），一页取满上游上限（500 根）正好再装下
   * 前一交易日整天：它的最后一根收盘就是昨收，整天作为分时指标的预热（与当日分时的指标一致）。
   * 不复权：均价线由成交额除以成交量算出，是当天的实际成交价，复权后的价格线与它对不上。
   * @param timeMillis - 那一天里的任意时刻（如日 K 的收盘时刻）。
   */
  async function loadDayIntraday(symbol: string, timeMillis: number, signal?: AbortSignal): Promise<DayIntraday> {
    try {
      const market = requireMarket(symbol)
      const dateKey = marketDateKey(market, timeMillis)
      const candles = await requestCandlesticks(
        symbol,
        'Minute',
        CANDLE_PAGE_LIMIT,
        signal,
        'None',
        { untilTsMillis: afterCloseCursorMillis(market, dateKey) },
      ) ?? []
      return intradayOfDays(market, candles, (key) => key === dateKey)
    } catch (error) {
      if (isNotFound(error)) return { points: [], previousClose: null, indicatorCandles: [] }
      throw error
    }
  }

  /**
   * 某一周的分时（周 K 上双击）：那一周周一到 `timeMillis` 所在当地日期之间的各交易日，节假日少几天就几天。
   * 以那天收盘后一分钟为游标收齐一周交易日数再多一日的 1 分钟 K（多的一日给昨收与指标预热），只留本周的；
   * 其余与 loadDayIntraday 相同：不复权，本周之前最后一个交易日给昨收与指标预热，取不到时为空。
   * @param timeMillis - 那一周最后一天里的任意时刻（如周 K 的收盘时刻）。
   */
  async function loadWeekIntraday(symbol: string, timeMillis: number, signal?: AbortSignal): Promise<DayIntraday> {
    const market = requireMarket(symbol)
    const dateKey = marketDateKey(market, timeMillis)
    const [year, month, day] = dateKey.split('-').map(Number) as [number, number, number]
    // 当地日期按 UTC 日历推算周一（ISO 周，周日算上一周），只用到年月日，不涉及时区换算。
    const date = new Date(Date.UTC(year, month - 1, day))
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
    const monday = date.toISOString().slice(0, 10)
    const candles = await loadTradingDayCandles(
      symbol, 'Minute', WEEK_TRADING_DAYS + 1, 'None', signal, afterCloseCursorMillis(market, dateKey),
    )
    return intradayOfDays(market, candles ?? [], (key) => key >= monday && key <= dateKey)
  }

  /**
   * 量比基准：取最近 N 个交易日的 5 分钟 K（每日 48 根），以收盘时刻转成分时点。
   * 10 日分时加 5 日基准共 15 日、720 根，超过单页上限，由 loadTradingDayCandles 翻页取满。
   * 5 分钟 K 逐日求和与日 K 成交量一致。成交量不复权。
   * @param untilTsMillis - 看历史某一天时给那天收盘之后的时刻，取的是截至那天的 N 个交易日；缺省为最新。
   */
  async function loadIntradayVolumeBase(
    symbol: string,
    days: number,
    signal?: AbortSignal,
    untilTsMillis?: number,
  ): Promise<StockIntradayPoint[]> {
    const candles = await loadTradingDayCandles(symbol, 'Minute5', days, 'None', signal, untilTsMillis)
    return (candles ?? []).map(candleToIntradayPoint)
  }

  /** 分时指标使用完整分钟 K：展示的 N 日之外多取前一个交易日整天，作为 RSI/KDJ 的预热。 */
  async function loadIntradayIndicatorCandles(
    symbol: string,
    days: number,
    signal?: AbortSignal,
  ): Promise<StockCandlestick[]> {
    const dayCount = Math.max(1, Math.min(10, Math.floor(days)))
    return await loadTradingDayCandles(symbol, 'Minute', dayCount + 1, 'None', signal) ?? []
  }

  /**
   * 某个市场的交易状态，以服务端的交易日历为准（节假日只有它知道）；服务端没有这个市场的状态时给 null，这里记为 `untracked`。
   * 市场对不上或取值表外的状态按响应不合法处理。
   */
  async function loadMarketStatus(market: MarketId, signal?: AbortSignal): Promise<MarketTradingStatus> {
    return requestJson(`market status ${market}`, (remote) => remote.marketStatus(market, signal), signal, (value) => {
      const status = isRecord(value) && value.market === market ? value.status : undefined
      if (status === null) return 'untracked'
      if (!STOCK_TRADING_STATUSES.includes(status as StockTradingStatus)) {
        throw new StockMarketError('Invalid market status response')
      }
      return status as StockTradingStatus
    })
  }

  async function loadSecurityInfo(symbol: string, signal?: AbortSignal): Promise<SecurityInfo | null> {
    try {
      return await requestJson(`info ${symbol}`, (remote) => remote.security(symbol, signal), signal, (value) => (
        value === null ? null : parseSecurityInfo(value)
      ))
    } catch (error) {
      // 后端按可见性规则过滤掉的市场（如开关打开后的北交所代码）回 404，与 200 + null 一样视为没有这个标的。
      if (isNotFound(error)) return null
      throw error
    }
  }

  /**
   * 市场目录：按市场取交易所、重点指数分组、行业与主题指数系列、全部指数与小窗配置。
   * 旧后端没有这个接口时回 404，这里返回 null 由界面回退到本地静态目录。
   */
  async function loadMarketCatalog(market: MarketId, signal?: AbortSignal): Promise<MarketCatalog | null> {
    return requestOptionalResource(
      `market catalog ${market}`,
      (remote) => remote.marketCatalog(market, signal),
      signal,
      (value) => parseMarketCatalog(value, market),
    )
  }

  /**
   * 批量指数详情，字段与单个标的接口相同；不传 `symbols` 时取该市场全部指数。
   * 顶层必须是数组；单个条目字段异常时跳过该条并记日志，不让约 500 只指数里的一条坏数据拖垮整页。
   * 旧后端没有这个接口时回 404，这里返回 null 由界面回退到逐只请求。
   */
  async function loadMarketIndices(
    market: MarketId,
    symbols?: readonly string[],
    signal?: AbortSignal,
  ): Promise<SecurityInfo[] | null> {
    return requestOptionalResource(
      `market indices ${market}`,
      (remote) => remote.marketIndices(market, symbols === undefined ? undefined : [...symbols], signal),
      signal,
      (value) => {
        const items = parseArray(value, 'market indices')
        const parsed: SecurityInfo[] = []
        items.forEach((item, index) => {
          try {
            parsed.push(parseSecurityInfo(item))
          } catch (error) {
            source.logger.warn('market indices item skipped', {
              market,
              index,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })
        return parsed
      },
    )
  }

  /** 上游没有这份资料时回 404（如 A 股的指数、ETF），视为没有（返回 null），界面照常画出标签、数值为占位符。 */
  async function requestOptionalResource<T>(
    request: string,
    call: (remote: FtaiMarketRemote) => Promise<RemoteResult<JsonValue>>,
    signal: AbortSignal | undefined,
    parse: (value: unknown) => T,
  ): Promise<T | null> {
    try {
      return await requestJson(request, call, signal, parse)
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  /** 标的的实时详情：估值、量比、股息率与盘口。 */
  async function loadSecurityDetail(symbol: string, signal?: AbortSignal): Promise<SecurityDetail | null> {
    return requestOptionalResource(`detail ${symbol}`, (remote) => remote.detail(symbol, signal), signal, parseSecurityDetail)
  }

  /** 标的的基础信息：交易状态、行业与上市日期。 */
  async function loadSecurityProfile(symbol: string, signal?: AbortSignal): Promise<SecurityProfile | null> {
    return requestOptionalResource(`profile ${symbol}`, (remote) => remote.profile(symbol, signal), signal, parseSecurityProfile)
  }

  async function loadFinancialReports(symbol: string, signal?: AbortSignal): Promise<FinancialReport[]> {
    return byPeriodDesc(await requestSecurityList(symbol, 'financial-reports', isFinancialReport, signal))
  }

  async function loadDividends(symbol: string, signal?: AbortSignal): Promise<DividendRecord[]> {
    return byPeriodDesc(await requestSecurityList(symbol, 'dividends', isDividendRecord, signal))
  }

  function loadRelatedSecurities(symbol: string, signal?: AbortSignal): Promise<RelatedSecurity[]> {
    return requestSecurityList(symbol, 'related', isRelatedSecurity, signal)
  }

  return {
    loadStockQuote,
    loadStockSeries,
    loadCandlestickPage,
    loadMultiDayIntradaySeries,
    loadDayIntraday,
    loadWeekIntraday,
    loadIntradayVolumeBase,
    loadIntradayIndicatorCandles,
    loadMarketStatus,
    loadMarketCatalog,
    loadMarketIndices,
    loadSecurityInfo,
    loadSecurityDetail,
    loadSecurityProfile,
    loadFinancialReports,
    loadDividends,
    loadRelatedSecurities,
  }
}

export type MarketData = ReturnType<typeof createMarketData>

/**
 * 行情的领域模型：图表数据点、序列、报价与标的详情。聊天里的行情卡片（应用）与自选（插件）共用。
 * 数值一律是 Decimal，避免渲染层丢失精度；服务端原样编码、只交给格式化的字段保留 `QuoteNumeric`。
 * @module @ftai/market-data/model
 */
import type Decimal from 'decimal.js'

export type StockInterval =
  | 'intraday'
  | '1m' | '5m' | '15m' | '30m' | '60m' | '90m' | '2h'
  | '1d' | '1w' | '1mo'
export type StockInstrumentType = 'stock' | 'index'
/** 本地按常规交易时段推算的状态，聊天行情卡片的快照里持久化了这几个值。 */
export type StockMarketStatus = 'preOpen' | 'trading' | 'lunchBreak' | 'closed'
/** 服务端 `/market/status` 按交易日历给出的交易状态（北京时间，左闭右开），节假日为 `closed_all_day`。 */
export const STOCK_TRADING_STATUSES = [
  'closed_all_day', 'closed_pre_open', 'open_call_auction', 'pre_open', 'open', 'lunch_break', 'closed_post_close',
] as const
export type StockTradingStatus = (typeof STOCK_TRADING_STATUSES)[number]

/** 行情接口的图表成交量单位为股；进入图表领域后统一换算为手。 */
export const STOCK_SHARES_PER_LOT = 100
/** 上海（UTC+8）相对 UTC 的毫秒偏移，无夏令时。 */
export const SHANGHAI_OFFSET_MILLIS = 8 * 3_600_000
const DAY_MILLIS = 86_400_000
const MINUTE_MILLIS = 60_000
export const MORNING_OPEN_MINUTES = 9 * 60 + 30
export const MORNING_CLOSE_MINUTES = 11 * 60 + 30
export const AFTERNOON_OPEN_MINUTES = 13 * 60
export const AFTERNOON_CLOSE_MINUTES = 15 * 60

export interface TradingMinute {
  /** 所属上海交易日 0 点，用于判断序列里哪些数据属于当天。 */
  dayStartMillis: number
  /** 所属分钟 K 的收盘时刻，与接口的分钟 K、分时点一致。 */
  closeTimeMillis: number
  /** 交易分钟序号：9:30（集合竞价）为 0，11:30 为 120，13:01 为 121，15:00 为 240。 */
  slot: number
}

/**
 * 某一时刻所属的分钟 K。接口的分钟 K 与分时点都以收盘时刻标记，所以向上取整到整分；
 * 盘前集合竞价并入 9:30 那根，午休时段并入 11:30，收盘后并入 15:00。
 */
export function tradingMinuteOf(timeMillis: number): TradingMinute {
  const ceiled = Math.ceil(timeMillis / MINUTE_MILLIS) * MINUTE_MILLIS
  const dayStartMillis = Math.floor((ceiled + SHANGHAI_OFFSET_MILLIS) / DAY_MILLIS) * DAY_MILLIS - SHANGHAI_OFFSET_MILLIS
  const minutes = (ceiled - dayStartMillis) / MINUTE_MILLIS
  const clamped = minutes <= MORNING_OPEN_MINUTES
    ? MORNING_OPEN_MINUTES
    : minutes > MORNING_CLOSE_MINUTES && minutes <= AFTERNOON_OPEN_MINUTES
      ? MORNING_CLOSE_MINUTES
      : Math.min(minutes, AFTERNOON_CLOSE_MINUTES)
  return {
    dayStartMillis,
    closeTimeMillis: dayStartMillis + clamped * MINUTE_MILLIS,
    slot: clamped - MORNING_OPEN_MINUTES
      - (clamped > AFTERNOON_OPEN_MINUTES ? AFTERNOON_OPEN_MINUTES - MORNING_CLOSE_MINUTES : 0),
  }
}

/**
 * 行情数据所对应的时刻，用于「数据时间」的显示。上游的 `ts_nanos` 是生成响应的时刻、不是最后成交时刻，
 * 午休与收盘后仍随请求往后走（收盘后打开详情会显示 16:09 之类的时刻），所以交易日的这两段收到 11:30、15:00；
 * 盘中、盘前与周末原样返回。
 * ponytail: 不认节假日，与 resolveChinaMarketStatus 相同；要认时接交易日历。
 */
export function quoteDataTimeMillis(updatedAtMillis: number): number {
  const dayStartMillis = Math.floor((updatedAtMillis + SHANGHAI_OFFSET_MILLIS) / DAY_MILLIS) * DAY_MILLIS - SHANGHAI_OFFSET_MILLIS
  const weekday = new Date(dayStartMillis + SHANGHAI_OFFSET_MILLIS).getUTCDay()
  if (weekday === 0 || weekday === 6) return updatedAtMillis
  const minutes = (updatedAtMillis - dayStartMillis) / MINUTE_MILLIS
  if (minutes >= AFTERNOON_CLOSE_MINUTES) return dayStartMillis + AFTERNOON_CLOSE_MINUTES * MINUTE_MILLIS
  if (minutes >= MORNING_CLOSE_MINUTES && minutes < AFTERNOON_OPEN_MINUTES) {
    return dayStartMillis + MORNING_CLOSE_MINUTES * MINUTE_MILLIS
  }
  return updatedAtMillis
}

export interface StockIntradayPoint {
  timeMillis: number
  price: Decimal
  turnover: Decimal
  /** 成交量，单位手。 */
  volume: Decimal
}

export interface StockCandlestick {
  openTimeMillis: number
  closeTimeMillis: number
  open: Decimal
  high: Decimal
  low: Decimal
  close: Decimal
  turnover: Decimal
  /** 成交量，单位手。 */
  volume: Decimal
}

export type StockSeries =
  | { kind: 'intraday'; points: StockIntradayPoint[] }
  | { kind: 'candlesticks'; candles: StockCandlestick[] }

/** K 线的复权口径（上游的 `adjust_kind`）：不复权、前复权、后复权。分时总是实际成交价。 */
export type StockCandleAdjust = 'None' | 'Forward' | 'Backward'

export interface StockSeriesLoadOptions {
  limit?: number | undefined
  adjust?: StockCandleAdjust | undefined
  sinceTsMillis?: number | undefined
  untilTsMillis?: number | undefined
}

/** 服务端的数值字段：数字、数字字符串或缺失（null）。保持原始编码，由展示层格式化。 */
export type QuoteNumeric = number | string | null

export function isQuoteNumeric(value: unknown): value is QuoteNumeric | undefined {
  if (value === undefined || value === null) return true
  if (typeof value === 'number') return Number.isFinite(value)
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Number(value))
}

export interface StockQuote {
  instrumentType: StockInstrumentType
  updatedAtMillis: number
  symbol: string
  name: string
  price: Decimal | null
  change: Decimal
  /** 已转换为百分数：接口返回 0.28 时，此处为 28。 */
  changePercent: Decimal
  previousClose: Decimal | null
  open: Decimal | null
  high: Decimal | null
  low: Decimal | null
  volume: Decimal
  turnover: Decimal
}

export interface SecurityInfo {
  /** 服务端的标的类型，原样保留（stock、index、etf 等），不限于报价支持的 StockInstrumentType。 */
  type: string
  symbol: string
  symbol_id: string
  symbol_name: string
  board: string | null
  ts_nanos: string
  updatedAtMillis: number
  close: Decimal | null
  change: Decimal | null
  change_rate: Decimal | null
  prev_close: Decimal | null
  open: Decimal | null
  high: Decimal | null
  low: Decimal | null
  limit_up: Decimal | null
  limit_down: Decimal | null
  avg: Decimal | null
  volume: Decimal | null
  turnover: Decimal | null
  turnover_rate: Decimal | null
  amplitude: Decimal | null
  bid_ask_ratio: Decimal | null
  change_rate_day5: Decimal | null
  change_rate_day10: Decimal | null
  change_rate_day20: Decimal | null
  change_rate_day60: Decimal | null
  change_rate_ytd: Decimal | null
  bvps: Decimal | null
  eps_ttm: Decimal | null
  pe_ttm: Decimal | null
  pb: Decimal | null
  ps_ttm: Decimal | null
  roe_ttm: Decimal | null
  market_cap: Decimal | null
  float_a_market_cap: Decimal | null
  shares: Decimal | null
  float_a_shares: Decimal | null
  introduction: string | null
}

export interface OrderLevel {
  price: Decimal | null
  volume: Decimal | null
}

/** FTShare 股票实时详情里界面用到的部分；盘口数量单位为股，由视图换算成手。 */
export interface StockDetail {
  /** 买一到买 N，价格由高到低。 */
  bids: OrderLevel[]
  /** 卖一到卖 N，价格由低到高。 */
  asks: OrderLevel[]
  /** 委差：前五档委买量减委卖量，与界面显示的五档同口径；没有盘口时为 null。 */
  orderDiff: Decimal | null
  volumeRatio: Decimal | null
  /** 滚动股息率，小数。 */
  dividendYieldTtm: Decimal | null
  peStatic: Decimal | null
  peDynamic: Decimal | null
}

/** 标的自身的交易状态；正常交易时界面改显示全市场的交易状态。 */
export type SecurityStatus = 'delisted' | 'suspended'

/** FTShare 股票基础信息里界面用到的部分。 */
export interface StockDescription {
  /** 已终止上市或停牌；正常交易时为 null。 */
  status: SecurityStatus | null
  industry: string | null
  /** 是否为融资融券标的；字段缺失或不是布尔值时为 null。 */
  marginable: boolean | null
  /** 上市日期 `YYYY-MM-DD`。 */
  listingDate: string | null
}

/** 详情右区列表保持服务端编码，直接交给展示层格式化，不转 Decimal。 */
export type FinancialReport = {
  reporting_period: string
  revenue: QuoteNumeric
  net_profit: QuoteNumeric
  eps: QuoteNumeric
  bvps?: QuoteNumeric
  net_profit_margin?: QuoteNumeric
  debt_to_asset_ratio?: QuoteNumeric
}
export type DividendRecord = {
  reporting_period: string
  description: string
  ex_dividend_date: string | null
  ann_url: string | null
}
export type RelatedSecurity = {
  symbol: string
  symbol_id: string
  name: string | null
  close: string | null
  change_rate: number | null
}

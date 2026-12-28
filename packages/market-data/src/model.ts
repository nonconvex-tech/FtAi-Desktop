/**
 * 行情的领域模型：图表数据点、序列、报价与标的详情。聊天里的行情卡片（应用）与自选（插件）共用。
 * 数值一律是 Decimal，避免渲染层丢失精度；服务端原样编码、只交给格式化的字段保留 `QuoteNumeric`。
 * @module @ftai/market-data/model
 */
import type Decimal from 'decimal.js'
import type { CandlestickInterval } from '@ftai/plugin-market/types'
import type { MarketId } from './markets.ts'

export type StockInterval =
  | 'intraday'
  | '1m' | '5m' | '15m' | '30m' | '60m' | '90m' | '2h'
  | '1d' | '1w' | '1mo'
export type StockInstrumentType = 'stock' | 'index'
/** 本地按常规交易时段推算的状态（见 trading-clock 的 resolveMarketStatus），聊天行情卡片的快照里持久化了这几个值。 */
export type StockMarketStatus = 'preOpen' | 'trading' | 'lunchBreak' | 'closed'
/**
 * 服务端 `/api/v2/market/markets/{market}/status` 按交易日历给出的交易状态（当地时间，左闭右开），节假日为 `closed_all_day`。
 * 取值为 A 股的各个阶段；美股没有交易状态（见 {@link MarketTradingStatus}），接入有状态的市场时按它的阶段扩充。
 */
export const STOCK_TRADING_STATUSES = [
  'closed_all_day', 'closed_pre_open', 'open_call_auction', 'pre_open', 'open', 'lunch_break', 'closed_post_close',
] as const
export type StockTradingStatus = (typeof STOCK_TRADING_STATUSES)[number]
/** 一个市场的交易状态；`untracked` 是服务端没有这个市场的交易状态，界面不显示开盘或休市，报价一直按间隔刷新。 */
export type MarketTradingStatus = StockTradingStatus | 'untracked'

/** 市场目录里的指数分组（如宽基、上证、深证）。 */
export interface MarketCatalogGroup {
  id: string
  symbols: readonly string[]
}

/** 行业与主题指数系列的类别。 */
export type MarketCatalogSectorKind = 'industry' | 'theme'

/** 市场目录里的一个行业或主题指数系列。 */
export interface MarketCatalogSectorSeries {
  id: string
  kind: MarketCatalogSectorKind
  symbols: readonly string[]
}

/** 市场目录里的一个指数条目。 */
export interface MarketCatalogIndex {
  symbol: string
  name: string
  exchange: string
}

/** 小窗底部指数候选与默认三格。 */
export interface MarketCatalogMiniIndices {
  featured: readonly string[]
  defaults: readonly string[]
}

/**
 * 服务端 `/markets/{market}/catalog` 下发的市场目录：交易所、重点指数分组、行业与主题指数系列、
 * 全部指数（代码、名称、交易所）与小窗指数配置，已由后端按可见性规则过滤。
 */
export interface MarketCatalog {
  market: MarketId
  exchanges: readonly string[]
  keyIndexGroups: readonly MarketCatalogGroup[]
  sectorSeries: readonly MarketCatalogSectorSeries[]
  indices: readonly MarketCatalogIndex[]
  miniIndices: MarketCatalogMiniIndices
}

export interface StockIntradayPoint {
  timeMillis: number
  price: Decimal
  turnover: Decimal
  /** 成交量，单位为所属市场的手（股数除以 MarketDefinition.lotSize）。 */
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
  /** 成交量，单位为所属市场的手（股数除以 MarketDefinition.lotSize）。 */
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

/** 标的信息里的报价与指标字段，与服务端字段同名；{@link SecurityCapabilities.quoteFields} 从中声明这只标的有哪些。 */
export const SECURITY_QUOTE_FIELDS = [
  'close', 'change', 'change_rate', 'prev_close', 'open', 'high', 'low', 'limit_up', 'limit_down',
  'avg', 'volume', 'turnover', 'turnover_rate', 'amplitude', 'bid_ask_ratio', 'change_rate_day5',
  'change_rate_day10', 'change_rate_day20', 'change_rate_day60', 'change_rate_ytd', 'bvps', 'eps_ttm',
  'pe_ttm', 'pb', 'ps_ttm', 'roe_ttm', 'market_cap', 'float_a_market_cap', 'shares', 'float_a_shares',
] as const
export type SecurityQuoteField = (typeof SECURITY_QUOTE_FIELDS)[number]

/**
 * 标的有哪些数据，随标的由服务端下发。界面按它决定显示哪些板块与周期，不按标的类型或市场猜。
 * 为 false 的资料不请求、不显示；为 true 的资料上游仍可能没有（404），照常按没有数据显示。
 */
export interface SecurityCapabilities {
  /** 标的信息里有哪些报价与指标字段。没声明的字段值一律为 null，界面不列；声明了但此刻没有值的列出占位符。 */
  quoteFields: readonly SecurityQuoteField[]
  intraday: boolean
  candlestickIntervals: CandlestickInterval[]
  /** 盘口档数，0 为没有盘口。 */
  orderBookLevels: number
  /** 量比、市盈率（静/动）、股息率（`/detail` 里除盘口外的部分）。 */
  valuation: boolean
  /** 行业、上市日期、停牌退市（`/profile`）。 */
  profile: boolean
  financialReports: boolean
  dividends: boolean
  /** 相关股票；指数为成分股。 */
  related: boolean
}

export interface SecurityInfo {
  /** 服务端的标的类型，原样保留（stock、index、etf 等），不限于报价支持的 StockInstrumentType。 */
  type: string
  market: MarketId
  capabilities: SecurityCapabilities
  symbol: string
  symbol_id: string
  /** 数据源没有名称时为不带后缀的代码。 */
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

/** 标的的实时详情（`/detail`）：盘口与估值。盘口数量单位为股，由视图换算成手。 */
export interface SecurityDetail {
  /** 买一到买 N，价格由高到低；N 不超过 `capabilities.orderBookLevels`。 */
  bids: OrderLevel[]
  /** 卖一到卖 N，价格由低到高。 */
  asks: OrderLevel[]
  /** 委差：各档委买量之和减委卖量之和，与界面显示的档位同口径；没有盘口时为 null。 */
  orderDiff: Decimal | null
  volumeRatio: Decimal | null
  /** 滚动股息率，小数。 */
  dividendYieldTtm: Decimal | null
  peStatic: Decimal | null
  peDynamic: Decimal | null
}

/** 标的自身的交易状态；正常交易时界面改显示全市场的交易状态。 */
export type SecurityStatus = 'delisted' | 'suspended'

/** 标的的基础信息（`/profile`）。 */
export interface SecurityProfile {
  /** 已终止上市或停牌；正常交易时为 null。 */
  status: SecurityStatus | null
  industry: string | null
  /** 是否为融资融券标的；没有这项资料时为 null。 */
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

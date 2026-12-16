import type { FinancialReport, QuoteNumeric, StockCandlestick, StockDetail } from '@ftai/market-data'
import type Decimal from 'decimal.js'
import { parseWatchlistNumber, type WatchlistDetailColorRule, type WatchlistValueFormat } from '../lib/watchlist-format.ts'
import type { WatchlistDetailKey } from './watchlist-columns.ts'

export type BlockStatus = 'loading' | 'ready' | 'empty' | 'error'
export type Block<T> = { status: BlockStatus; data?: T }
export type Range52w = { high: number; low: number }
export type FinancialReportType = 'q1' | 'h1' | 'q3' | 'annual'
/** 财报按 `YYYY-MM-DD` 报告期定位。 */
export type Periodic = { reporting_period: string }
// 两类字段：行情字段直接读标的信息；extra 读 FTShare 的股票实时详情，它没到或标的不是股票时显示占位符。
export type AsideExtraKey = Extract<keyof StockDetail, 'orderDiff' | 'volumeRatio' | 'dividendYieldTtm' | 'peStatic' | 'peDynamic'>
export type AsideExtraField = { extra: AsideExtraKey; format: WatchlistValueFormat; colorRule?: WatchlistDetailColorRule }
export type AsideField = WatchlistDetailKey | AsideExtraField
// A 股一手 100 股；委差按手展示（盘口各档显示挂单金额，不经此换算），与行情终端习惯一致，不足一手向零取整。
export const LOT_SIZE = 100
// label 是两位年份，suffix 是 H1 / E 等报告属性；分两行渲染，窄栏下也不会截断。
export type ProfitBar = FinancialReport & {
  kind: 'annual' | 'interim' | 'forecast'
  label: string
  suffix: string
}

const PERIOD_SUFFIXES: Record<string, FinancialReportType> = {
  '03-31': 'q1',
  '06-30': 'h1',
  '09-30': 'q3',
  '12-31': 'annual',
}

export function reportType(period: string): FinancialReportType | null {
  return PERIOD_SUFFIXES[period.slice(5)] ?? null
}

export function reportPeriodLabel(period: string): string {
  const year = period.slice(0, 4)
  const type = reportType(period)
  if (type === 'annual') return year
  return type === null ? period : `${year}${type.toUpperCase()}`
}

export function annualReports<T extends Periodic>(reports: readonly T[]): T[] {
  return reports
    .filter((report) => reportType(report.reporting_period) === 'annual')
    .sort((left, right) => right.reporting_period.localeCompare(left.reporting_period))
}

export function reportByPeriod<T extends Periodic>(reports: readonly T[], period: string): T | undefined {
  return reports.find((report) => report.reporting_period === period)
}

export function priorYearReport(
  reports: readonly FinancialReport[],
  period: string,
): FinancialReport | null {
  const year = Number(period.slice(0, 4))
  if (!Number.isInteger(year)) return null
  return reportByPeriod(reports, `${year - 1}${period.slice(4)}`) ?? null
}

export function yoy(current: QuoteNumeric | undefined, prior: QuoteNumeric | undefined): number | null {
  const currentValue = parseWatchlistNumber(current)
  const priorValue = parseWatchlistNumber(prior)
  return currentValue === null || priorValue === null || priorValue === 0
    ? null
    : (currentValue - priorValue) / Math.abs(priorValue)
}

export function annualizedPe(
  marketCap: QuoteNumeric | undefined,
  netProfit: QuoteNumeric | undefined,
  period: string,
): number | null {
  const cap = parseWatchlistNumber(marketCap)
  const profit = parseWatchlistNumber(netProfit)
  const months = Number(period.slice(5, 7))
  return cap === null || profit === null || profit <= 0 || !Number.isInteger(months) || months < 1 || months > 12
    ? null
    : cap / (profit * 12 / months)
}

export function toLots(shares: Decimal | null | undefined): number | null {
  return shares ? Math.trunc(shares.toNumber() / LOT_SIZE) : null
}

export function range52w(candles: readonly StockCandlestick[]): Range52w | null {
  if (candles.length === 0) return null
  return {
    high: Math.max(...candles.map((candle) => candle.high.toNumber())),
    low: Math.min(...candles.map((candle) => candle.low.toNumber())),
  }
}

/**
 * 历史日 K 区间叠加当日实时高低：盘中突破区间时随行情推送即时生效。
 * 日 K 若已含今日那根（盘中加载的快照），取 max/min 不会重复计算。
 */
export function mergeIntraday(range: Range52w, high: number | null, low: number | null): Range52w {
  return {
    high: high === null ? range.high : Math.max(range.high, high),
    low: low === null ? range.low : Math.min(range.low, low),
  }
}

const SHANGHAI_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' })

/** A 股交易日按上海日期划分，返回 `YYYY-MM-DD`，与本机时区无关。 */
export function shanghaiDay(millis: number): string {
  return SHANGHAI_DAY_FORMATTER.format(millis)
}

/** 最近一期晚于最新年报的非年报（Q1 / H1 / Q3），连同它的报告类型一起返回。 */
function latestInterimAfter<T extends Periodic>(
  reports: readonly T[],
  latestAnnual: T | undefined,
): { report: T; type: Exclude<FinancialReportType, 'annual'> } | undefined {
  const sorted = [...reports].sort((left, right) => right.reporting_period.localeCompare(left.reporting_period))
  for (const report of sorted) {
    const type = reportType(report.reporting_period)
    if (type === null || type === 'annual') continue
    if (!latestAnnual || report.reporting_period > latestAnnual.reporting_period) return { report, type }
  }
  return undefined
}

const INDICATOR_ANNUAL_PERIODS = 2
/** indicatorPeriods 最多返回的期数：两期年报 + 一期中报。没有指标时的占位表按它定列数。 */
export const MAX_INDICATOR_PERIODS = INDICATOR_ANNUAL_PERIODS + 1

export function indicatorPeriods<T extends Periodic>(reports: readonly T[]): T[] {
  const annual = annualReports(reports)
  const result = annual.slice(0, INDICATOR_ANNUAL_PERIODS).reverse()
  const interim = latestInterimAfter(reports, annual[0])
  return interim ? [...result, interim.report] : result
}

export function profitBars(reports: readonly FinancialReport[]): ProfitBar[] {
  const annual = annualReports(reports)
  const latestAnnual = annual[0]
  if (!latestAnnual) return []
  const actual: ProfitBar[] = annual.slice(0, 5).reverse().map((report) => ({
    ...report,
    kind: 'annual',
    label: report.reporting_period.slice(2, 4),
    suffix: '',
  }))
  const interim = latestInterimAfter(reports, latestAnnual)
  if (interim) {
    actual.push({
      ...interim.report,
      kind: 'interim',
      label: interim.report.reporting_period.slice(2, 4),
      suffix: interim.type.toUpperCase(),
    })
  }
  const year = Number(latestAnnual.reporting_period.slice(0, 4))
  return [
    ...actual,
    ...[1, 2].map((offset): ProfitBar => ({
      reporting_period: `${year + offset}-12-31`,
      revenue: null,
      net_profit: null,
      eps: null,
      kind: 'forecast',
      label: String(year + offset).slice(-2),
      suffix: 'E',
    })),
  ]
}

// 盘口摘要按行成对展示：委比 / 委差、涨停 / 跌停；买卖五档由视图直接读实时详情的档位数组渲染。
export const DEPTH_SUMMARY_ROWS = [
  ['bid_ask_ratio', { extra: 'orderDiff', format: 'integer', colorRule: 'value-change' }],
  ['limit_up', 'limit_down'],
] as const satisfies readonly (readonly [AsideField, AsideField])[]

export const TRADE_FIELDS = [
  'volume', 'turnover', 'turnover_rate', { extra: 'volumeRatio', format: 'number' },
] as const satisfies readonly AsideField[]

export const VALUATION_FIELDS = [
  'eps_ttm', 'pe_ttm', { extra: 'peStatic', format: 'number' }, { extra: 'peDynamic', format: 'number' },
  'pb', 'ps_ttm', 'roe_ttm', { extra: 'dividendYieldTtm', format: 'percent' }, 'market_cap', 'float_a_market_cap',
  'shares', 'float_a_shares',
] as const satisfies readonly AsideField[]

// 52 周高低由未复权日 K 在视图中补入。
// 顺序即展示顺序：视图按列优先排布。
export const RANGE_FIELDS = [
  'change_rate_ytd', 'change_rate_day5', 'change_rate_day20', 'change_rate_day60',
] as const satisfies readonly AsideField[]

function isQuoteKey(field: AsideField): field is WatchlistDetailKey {
  return typeof field === 'string'
}

export const ASIDE_QUOTE_KEYS = [
  ...DEPTH_SUMMARY_ROWS.flat(),
  ...TRADE_FIELDS,
  ...VALUATION_FIELDS,
  ...RANGE_FIELDS,
].filter(isQuoteKey)

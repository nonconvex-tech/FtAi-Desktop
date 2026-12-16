import type { SecurityInfo } from '@ftai/market-data'
import { nextWatchlistSort, sortWatchlistText, type WatchlistLocale } from '../lib/watchlist-sort.ts'
import type { MarketChangePeriod } from '../lib/market-overview.ts'
import type { WatchlistDetailColorRule, WatchlistValueFormat } from '../lib/watchlist-format.ts'
import { watchlistDetailColumns, type WatchlistDetailKey } from './watchlist-columns.ts'

type NumericKey = {
  [K in keyof SecurityInfo]: SecurityInfo[K] extends { toNumber(): number } | null ? K : never
}[keyof SecurityInfo]

export type MarketColumn =
  | { id: 'symbol' | 'name' | 'series'; labelKey: string }
  | { id: string; labelKey: string; key: NumericKey; format: WatchlistValueFormat; colorRule?: WatchlistDetailColorRule; signed?: true }

/**
 * 取自选列表同名字段的标签、格式与着色规则（单一来源），市场页只补自己的列 id 与幅度列的带符号展示。
 * key 同时受两边类型约束：自选字段与标的信息字段必须同名。
 */
function detailColumn<I extends string, K extends NumericKey & WatchlistDetailKey>(id: I, key: K, signed?: true) {
  const { labelKey, format, colorRule } = watchlistDetailColumns.find((column) => column.key === key)!
  return { id, labelKey, key, format, ...(colorRule && { colorRule }), ...(signed && { signed }) } satisfies MarketColumn
}

/** 市场页各表的列：字段与格式沿用自选列表（同一份标签键），只展示服务端给的值。 */
export const MARKET_COLUMNS = {
  symbol: { id: 'symbol', labelKey: 'columns.symbol' },
  name: { id: 'name', labelKey: 'columns.name' },
  series: { id: 'series', labelKey: 'market.columns.series' },
  close: { id: 'close', labelKey: 'columns.close', key: 'close', format: 'price', colorRule: 'row-change' },
  change: detailColumn('change', 'change', true),
  changeRate: { id: 'changeRate', labelKey: 'columns.change', key: 'change_rate', format: 'percent', colorRule: 'value-change', signed: true },
  open: detailColumn('open', 'open'),
  high: detailColumn('high', 'high'),
  low: detailColumn('low', 'low'),
  prevClose: detailColumn('prevClose', 'prev_close'),
  turnover: detailColumn('turnover', 'turnover'),
  amplitude: detailColumn('amplitude', 'amplitude'),
  day5: detailColumn('day5', 'change_rate_day5', true),
  day20: detailColumn('day20', 'change_rate_day20', true),
  ytd: detailColumn('ytd', 'change_rate_ytd', true),
} as const satisfies Record<string, MarketColumn>
export type MarketColumnId = keyof typeof MARKET_COLUMNS

/** 「当日 / 5 日 / 20 日」切换对应的列。 */
export const MARKET_PERIOD_COLUMN = { day: 'changeRate', day5: 'day5', day20: 'day20' } as const satisfies Record<MarketChangePeriod, MarketColumnId>

export type MarketSort = { column: MarketColumnId; direction: 'desc' | 'asc' }

/** 表头排序循环与自选列表一致（见 nextWatchlistSort）。 */
export function nextMarketSort(sort: MarketSort | null, column: MarketColumnId): MarketSort | null {
  const next = nextWatchlistSort(sort && { key: sort.column, direction: sort.direction }, column)
  return next && { column: next.key, direction: next.direction }
}

export function marketColumnValue(column: MarketColumn, info: SecurityInfo | null | undefined): number | null {
  if (!('key' in column) || !info) return null
  return info[column.key]?.toNumber() ?? null
}

/** 按列排序，只改显示顺序；没有值的始终排在最后，相同时保持原顺序。 */
export function sortMarketSymbols(
  symbols: readonly string[],
  sort: MarketSort | null,
  infoOf: (symbol: string) => SecurityInfo | null | undefined,
  locale?: WatchlistLocale,
): string[] {
  if (!sort) return [...symbols]
  const sign = sort.direction === 'desc' ? -1 : 1
  if (sort.column === 'symbol') return sortWatchlistText(symbols, 'symbol', (symbol) => symbol, sign, locale)
  if (sort.column === 'name') return sortWatchlistText(symbols, 'name', (symbol) => infoOf(symbol)?.symbol_name, sign, locale)
  const column = MARKET_COLUMNS[sort.column]
  return [...symbols].sort((a, b) => {
    const left = marketColumnValue(column, infoOf(a))
    const right = marketColumnValue(column, infoOf(b))
    if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1
    return sign * (left - right)
  })
}

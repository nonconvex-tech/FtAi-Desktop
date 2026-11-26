import type { SecurityInfo } from '@ftai/market-data'
import type { MarketChangePeriod } from '../lib/market-overview.ts'
import type { WatchlistDetailColorRule, WatchlistValueFormat } from '../lib/watchlist-format.ts'

type NumericKey = {
  [K in keyof SecurityInfo]: SecurityInfo[K] extends { toNumber(): number } | null ? K : never
}[keyof SecurityInfo]

export type MarketColumn =
  | { id: 'symbol' | 'name' | 'series'; labelKey: string }
  | { id: string; labelKey: string; key: NumericKey; format: WatchlistValueFormat; colorRule?: WatchlistDetailColorRule; signed?: true }

/** 市场页各表的列：字段与格式沿用自选列表（同一份标签键），只展示服务端给的值。 */
export const MARKET_COLUMNS = {
  symbol: { id: 'symbol', labelKey: 'columns.symbol' },
  name: { id: 'name', labelKey: 'columns.name' },
  series: { id: 'series', labelKey: 'market.columns.series' },
  close: { id: 'close', labelKey: 'columns.close', key: 'close', format: 'number', colorRule: 'row-change' },
  change: { id: 'change', labelKey: 'columns.changeAmount', key: 'change', format: 'number', colorRule: 'value-change', signed: true },
  changeRate: { id: 'changeRate', labelKey: 'columns.change', key: 'change_rate', format: 'percent', colorRule: 'value-change', signed: true },
  open: { id: 'open', labelKey: 'columns.open', key: 'open', format: 'number', colorRule: 'prev-close' },
  high: { id: 'high', labelKey: 'columns.high', key: 'high', format: 'number', colorRule: 'prev-close' },
  low: { id: 'low', labelKey: 'columns.low', key: 'low', format: 'number', colorRule: 'prev-close' },
  prevClose: { id: 'prevClose', labelKey: 'columns.previousClose', key: 'prev_close', format: 'number' },
  turnover: { id: 'turnover', labelKey: 'columns.turnover', key: 'turnover', format: 'compact' },
  amplitude: { id: 'amplitude', labelKey: 'columns.amplitude', key: 'amplitude', format: 'percent' },
  day5: { id: 'day5', labelKey: 'columns.day5', key: 'change_rate_day5', format: 'percent', colorRule: 'value-change', signed: true },
  day20: { id: 'day20', labelKey: 'columns.day20', key: 'change_rate_day20', format: 'percent', colorRule: 'value-change', signed: true },
  ytd: { id: 'ytd', labelKey: 'columns.ytd', key: 'change_rate_ytd', format: 'percent', colorRule: 'value-change', signed: true },
} as const satisfies Record<string, MarketColumn>
export type MarketColumnId = keyof typeof MARKET_COLUMNS

/** 「当日 / 5 日 / 20 日」切换对应的列。 */
export const MARKET_PERIOD_COLUMN = { day: 'changeRate', day5: 'day5', day20: 'day20' } as const satisfies Record<MarketChangePeriod, MarketColumnId>

export type MarketSort = { column: MarketColumnId; direction: 'desc' | 'asc' }

/** 表头排序循环：降序 → 升序 → 原顺序，与自选列表一致。 */
export function nextMarketSort(sort: MarketSort | null, column: MarketColumnId): MarketSort | null {
  if (sort?.column !== column) return { column, direction: 'desc' }
  return sort.direction === 'desc' ? { column, direction: 'asc' } : null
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
): string[] {
  if (!sort) return [...symbols]
  const column = MARKET_COLUMNS[sort.column]
  const sign = sort.direction === 'desc' ? -1 : 1
  return [...symbols].sort((a, b) => {
    const left = marketColumnValue(column, infoOf(a))
    const right = marketColumnValue(column, infoOf(b))
    if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1
    return sign * (left - right)
  })
}

import type { WatchlistItem } from '../services/watchlist-api.ts'
import { parseWatchlistNumber } from './watchlist-format.ts'

type NumericWatchlistSortKey = Exclude<keyof WatchlistItem, 'board' | 'name' | 'pinned' | 'symbol' | 'type' | 'ts_nanos' | 'capabilities'>
/** 可排序的数值列，以及按完整代码/当前运行时语言排序的代码、名称列。 */
export type WatchlistSortKey = 'symbol' | 'name' | NumericWatchlistSortKey
export type WatchlistSort = { key: WatchlistSortKey; direction: 'desc' | 'asc' }
export type WatchlistLocale = 'zh-CN' | 'en-US'

/** 账号偏好可显式取消置顶，只有未设置时才沿用列表返回的状态。 */
export function isWatchlistPinned(item: Pick<WatchlistItem, 'symbol' | 'pinned'>, pins: Readonly<Record<string, boolean>>): boolean {
  return pins[item.symbol] ?? item.pinned
}

function compareCode(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 点同一列表头循环：首个方向 → 反方向 → 恢复原顺序。
 * 数值列先降序（先看涨得多的），代码、名称这类文字列先升序（按字母或代码从小到大）。
 */
export function nextWatchlistSort<K extends string = WatchlistSortKey>(
  current: { key: K; direction: 'desc' | 'asc' } | null,
  key: K,
): { key: K; direction: 'desc' | 'asc' } | null {
  const first = key === 'symbol' || key === 'name' ? 'asc' : 'desc'
  if (current?.key !== key) return { key, direction: first }
  return current.direction === first ? { key, direction: first === 'asc' ? 'desc' : 'asc' } : null
}

/**
 * 只排给定的这批条目，返回新数组，不动原数组（自选分组等子集同样适用）。
 * 缺值（停牌、未返回）无论升降都排在末尾；数值或文本相同保持原顺序（Array.prototype.sort 稳定）。
 */
export function sortWatchlistItems<T extends WatchlistItem>(items: readonly T[], sort: WatchlistSort | null, locale: WatchlistLocale = 'zh-CN', pins: Readonly<Record<string, boolean>> = {}): T[] {
  // 默认顺序稳定地把置顶标的移到前面；主动排序必须覆盖整个列表。
  if (!sort) return [...items].sort((a, b) => Number(isWatchlistPinned(b, pins)) - Number(isWatchlistPinned(a, pins)))
  const sign = sort.direction === 'desc' ? -1 : 1
  if (sort.key === 'symbol' || sort.key === 'name') {
    return sortWatchlistText(items, sort.key, (item) => sort.key === 'symbol' ? item.symbol : item.name, sign, locale)
  }
  return sortByNumber(items, (item) => item[sort.key], sign)
}

/** 自选和指数表统一用完整代码或当前语言排序，缺失名称始终排在末尾。 */
export function sortWatchlistText<T>(
  items: readonly T[],
  key: 'symbol' | 'name',
  value: (item: T) => string | null | undefined,
  sign: number,
  locale: WatchlistLocale = 'zh-CN',
): T[] {
  const compare = key === 'symbol' ? compareCode : new Intl.Collator(locale, { sensitivity: 'base' }).compare
  const values = new Map(items.map((item) => [item, value(item)?.trim() ?? '']))
  return [...items].sort((a, b) => {
    const x = values.get(a)!
    const y = values.get(b)!
    if (!x || !y) return !x && !y ? 0 : !x ? 1 : -1
    return sign * compare(x, y)
  })
}

/** 缺值无论升降都排在末尾，相同值保持原顺序。 */
function sortByNumber<T>(items: readonly T[], value: (item: T) => unknown, sign: number): T[] {
  const values = new Map(items.map((item) => [item, parseWatchlistNumber(value(item))]))
  return [...items].sort((a, b) => {
    const x = values.get(a)!
    const y = values.get(b)!
    if (x === null || y === null) return x === null ? (y === null ? 0 : 1) : -1
    return (x - y) * sign
  })
}

/** 相关股票、成分股表可排序的列：只排已取到的这一批（上游最多 20 只），不改变取哪些。 */
export type RelatedSortKey = 'name' | 'close' | 'change_rate'
export type RelatedSort = { key: RelatedSortKey; direction: 'desc' | 'asc' }

export function sortRelatedSecurities<T extends { name: string | null; close: unknown; change_rate: unknown }>(
  items: readonly T[], sort: RelatedSort | null, locale: WatchlistLocale,
): T[] {
  if (!sort) return [...items]
  const sign = sort.direction === 'desc' ? -1 : 1
  if (sort.key === 'name') return sortWatchlistText(items, 'name', (item) => item.name, sign, locale)
  return sortByNumber(items, (item) => item[sort.key], sign)
}

/** 偏好里的值可能来自旧版本或被手改；形状不对就当没有排序。未知列名排出来与原顺序相同，不额外校验。 */
export function normalizeWatchlistSort(value: unknown): WatchlistSort | null {
  if (typeof value !== 'object' || value === null) return null
  const { key, direction } = value as Record<string, unknown>
  if (typeof key !== 'string' || (direction !== 'desc' && direction !== 'asc')) return null
  return { key: key as WatchlistSortKey, direction }
}

/** 表头 `aria-sort`：只标当前排序列，其余列不写该属性。 */
export function watchlistAriaSort<K extends string = WatchlistSortKey>(
  sort: { key: K; direction: 'desc' | 'asc' } | null,
  key: K | null,
): 'ascending' | 'descending' | undefined {
  if (!key || sort?.key !== key) return undefined
  return sort.direction === 'asc' ? 'ascending' : 'descending'
}

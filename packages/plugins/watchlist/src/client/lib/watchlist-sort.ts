import type { WatchlistItem } from '../services/watchlist-api.ts'
import { parseWatchlistNumber } from './watchlist-format.ts'

type NumericWatchlistSortKey = Exclude<keyof WatchlistItem, 'board' | 'name' | 'pinned' | 'symbol' | 'type' | 'ts_nanos'>
/** 可排序的数值列，以及按完整代码/当前运行时语言排序的代码、名称列。 */
export type WatchlistSortKey = 'symbol' | 'name' | NumericWatchlistSortKey
export type WatchlistSort = { key: WatchlistSortKey; direction: 'desc' | 'asc' }
export type WatchlistLocale = 'zh-CN' | 'en-US'

function compareCode(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** 点同一列表头循环：降序 → 升序 → 恢复原顺序；点别的列从降序开始。 */
export function nextWatchlistSort(current: WatchlistSort | null, key: WatchlistSortKey): WatchlistSort | null {
  if (current?.key !== key) return { key, direction: 'desc' }
  return current.direction === 'desc' ? { key, direction: 'asc' } : null
}

/**
 * 只排给定的这批条目，返回新数组，不动原数组（自选分组等子集同样适用）。
 * 缺值（停牌、未返回）无论升降都排在末尾；数值或文本相同保持原顺序（Array.prototype.sort 稳定）。
 */
export function sortWatchlistItems<T extends WatchlistItem>(items: readonly T[], sort: WatchlistSort | null, locale: WatchlistLocale = 'zh-CN'): T[] {
  if (!sort) return [...items]
  const sign = sort.direction === 'desc' ? -1 : 1
  if (sort.key === 'symbol' || sort.key === 'name') {
    const textCollator = new Intl.Collator(locale, { numeric: false, sensitivity: 'base' })
    const values = new Map(items.map((item) => [item, sort.key === 'symbol' ? item.symbol : item.name?.trim() ?? '']))
    return [...items].sort((a, b) => {
      const x = values.get(a)!
      const y = values.get(b)!
      if (!x || !y) return !x && !y ? 0 : !x ? 1 : -1
      return (sort.key === 'symbol' ? compareCode(x, y) : textCollator.compare(x, y)) * sign
    })
  }
  const values = new Map(items.map((item) => [item, parseWatchlistNumber(item[sort.key])]))
  return [...items].sort((a, b) => {
    const x = values.get(a)!
    const y = values.get(b)!
    if (x === null || y === null) return x === null ? (y === null ? 0 : 1) : -1
    return (x - y) * sign
  })
}

/** 偏好里的值可能来自旧版本或被手改；形状不对就当没有排序。未知列名排出来与原顺序相同，不额外校验。 */
export function normalizeWatchlistSort(value: unknown): WatchlistSort | null {
  if (typeof value !== 'object' || value === null) return null
  const { key, direction } = value as Record<string, unknown>
  if (typeof key !== 'string' || (direction !== 'desc' && direction !== 'asc')) return null
  return { key: key as WatchlistSortKey, direction }
}

/** 表头 `aria-sort`：只标当前排序列，其余列不写该属性。 */
export function watchlistAriaSort(sort: WatchlistSort | null, key: WatchlistSortKey | null): 'ascending' | 'descending' | undefined {
  if (!key || sort?.key !== key) return undefined
  return sort.direction === 'asc' ? 'ascending' : 'descending'
}

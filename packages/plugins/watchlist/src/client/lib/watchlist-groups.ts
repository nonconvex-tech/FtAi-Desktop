import type { WatchlistItem } from '../services/watchlist-api.ts'
import { reorderAtMidpoint } from '../components/watchlist-columns.ts'

/** 本机自选分组：服务端自选只有扁平列表，分组名、成员与加入顺序只存插件偏好。 */
export type WatchlistGroup = { id: string; name: string; symbols: string[] }

/**
 * 组内成员按加入顺序取当前自选里的条目；已从自选删掉（含在别的设备上删）的代码不显示。
 * 成员不在服务端列表里时只过滤、不改偏好：列表可能尚未加载或刚好拉取失败。
 */
export function watchlistGroupItems<T extends WatchlistItem>(items: readonly T[], group: WatchlistGroup): T[] {
  const bySymbol = new Map(items.map((item) => [item.symbol, item]))
  return group.symbols.flatMap((symbol) => bySymbol.get(symbol) ?? [])
}

/** 偏好里的值可能来自旧版本或被手改：形状不对的分组丢掉，成员去重并只留字符串。 */
export function normalizeWatchlistGroups(value: unknown): WatchlistGroup[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): WatchlistGroup[] => {
    if (typeof entry !== 'object' || entry === null) return []
    const { id, name, symbols } = entry as Record<string, unknown>
    if (typeof id !== 'string' || typeof name !== 'string' || !Array.isArray(symbols)) return []
    return [{ id, name, symbols: [...new Set(symbols.filter((symbol): symbol is string => typeof symbol === 'string'))] }]
  })
}

/**
 * 小窗自己选的分组（与主窗口的 activeGroupId 无关）。选中的分组已被删掉时退回「全部」（null），
 * 分组 id 不复用，所以只按当前列表解析、不必回写本地状态。
 */
export function resolveWatchlistGroup(groups: readonly WatchlistGroup[], groupId: string | null): WatchlistGroup | null {
  return groups.find((group) => group.id === groupId) ?? null
}

/** 拖到目标分组的位置，中间的分组依次补位。源或目标已被删除时保持原顺序。 */
export function reorderWatchlistGroup(groups: readonly WatchlistGroup[], id: string, targetId: string): readonly WatchlistGroup[] {
  const from = groups.findIndex((group) => group.id === id)
  const to = groups.findIndex((group) => group.id === targetId)
  const group = groups[from]
  if (!group || to < 0 || from === to) return groups
  const next = [...groups]
  next.splice(from, 1)
  next.splice(to, 0, group)
  return next
}

/** 滚到真实边缘时保留首尾插槽，即使被拖标签比边缘标签更宽。 */
export function groupDragTarget(
  items: readonly { id: string; center: number }[],
  id: string,
  center: number,
  edge: 'left' | 'right' | null,
): string | undefined {
  const insertAt = edge === 'left' ? -Infinity : edge === 'right' ? Infinity : center
  const ids = reorderAtMidpoint(items, id, insertAt)
  return items[ids.indexOf(id)]?.id
}

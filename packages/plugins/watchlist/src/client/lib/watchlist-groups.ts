import type { WatchlistItem } from '../services/watchlist-api.ts'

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

/**
 * 把分组移动一格（offset -1 往前、1 往后），返回新数组；已在两端或找不到时原样返回同一数组，调用方据此不存偏好。
 * 分组顺序只存在本机偏好里，标签条与「管理分组」都按这个顺序显示。
 */
export function moveWatchlistGroup(groups: readonly WatchlistGroup[], id: string, offset: -1 | 1): readonly WatchlistGroup[] {
  const from = groups.findIndex((group) => group.id === id)
  const to = from + offset
  if (from < 0 || to < 0 || to >= groups.length) return groups
  const next = [...groups]
  ;[next[from], next[to]] = [next[to]!, next[from]!]
  return next
}

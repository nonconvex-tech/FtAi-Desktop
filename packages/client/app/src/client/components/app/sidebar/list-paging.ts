/**
 * 侧栏分批列表的可见部分（对齐 Codex）：超出 `limit` 的条目先不展示；
 * 若 `forced` 命中的条目（如当前打开的会话）落在分页之后，照常附在可见列表末尾；
 * 只多出一条时直接全部展示——为一行单独放一个「展开显示」并不省地方。
 */
export function visibleSlice<T>(items: readonly T[], limit: number, forced?: (item: T) => boolean): readonly T[] {
  if (items.length <= limit) return items
  const base = items.slice(0, limit)
  const extraIndex = forced ? items.findIndex((item, index) => index >= limit && forced(item)) : -1
  const slice = extraIndex >= 0 ? [...base, items[extraIndex]!] : base
  return items.length - slice.length <= 1 ? items : slice
}

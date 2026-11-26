/** 按钮之间的间距（与按钮组的 gap-0.5 一致）。 */
export const OPTION_BAR_BUTTON_GAP = 2
/** 按钮组自身的边框 + 内边距总宽（border 1px × 2 + p-0.5 × 2）。 */
export const OPTION_BAR_CHROME = 6
/** 各组按钮之间的列间距（所在行的 gap-2）。 */
export const OPTION_BAR_ROW_GAP = 8

/** 一组按钮全部直接显示（不含「+」）时的自然宽度。 */
export function optionBarNaturalWidth(widths: readonly number[]): number {
  return widths.reduce((sum, width) => sum + width, 0)
    + OPTION_BAR_BUTTON_GAP * Math.max(widths.length - 1, 0)
    + OPTION_BAR_CHROME
}

/**
 * 把一行的宽度分给若干组按钮：先平分，用不满的组只取自然宽度，剩下的让给还没满足的组
 * （等价于 CSS 的 water-filling）。全部放得下时各组都是自然宽度。
 */
export function allocateOptionBarWidths(natural: readonly number[], rowWidth: number): number[] {
  const result = [...natural]
  let remaining = rowWidth - OPTION_BAR_ROW_GAP * Math.max(natural.length - 1, 0)
  // 按自然宽度从小到大依次判断：够用的先定下来，余量重新平分给后面的组。
  const order = natural.map((_, index) => index).sort((a, b) => natural[a]! - natural[b]!)
  order.forEach((index, position) => {
    const share = Math.floor(remaining / (order.length - position))
    result[index] = Math.min(natural[index]!, share)
    remaining -= result[index]!
  })
  return result
}

/**
 * 在给定最大宽度内能直接显示几个选项。全部放得下时返回总数且不需要「+」；
 * 否则先给「+」按钮留位，再按顺序尽量多放，其余收进菜单。
 */
export function fitOptionCount(widths: readonly number[], plusWidth: number, maxWidth: number): number {
  if (optionBarNaturalWidth(widths) <= maxWidth) return widths.length
  const available = maxWidth - OPTION_BAR_CHROME
  let used = plusWidth
  let count = 0
  for (const width of widths) {
    if (used + OPTION_BAR_BUTTON_GAP + width > available) break
    used += OPTION_BAR_BUTTON_GAP + width
    count += 1
  }
  return count
}

/** 全部选项的显示顺序：前 visibleCount 个直接显示在按钮框里，其余在「+」菜单里。 */
export type OptionBarOrder = string[]

/**
 * 多选且有数量上限的切换：已选则取消；未选则追加到末尾，超过 max 时丢弃最后选中的那一项再追加
 * （即保留前 max-1 个，第 max+1 个顶替原来的第 max 个）。selected 按选择先后排列。
 */
export function toggleBounded<T>(selected: readonly T[], item: T, max: number): T[] {
  if (selected.includes(item)) return selected.filter((value) => value !== item)
  return selected.length < max ? [...selected, item] : [...selected.slice(0, max - 1), item]
}

/**
 * 用户在「+」菜单里选了 picked：和按钮框里「当前最右侧的未选中项」互换位置，picked 进入按钮框，被换下的项进入
 * 菜单里 picked 原来的位置。每次都按此刻按钮框的实际内容重新找最右侧未选中项，不记历史：
 * 上一次换进来的项如果这次不再是选中项，它就是新的最右侧未选中项，会先被换出。
 * picked 已是选中项（再点一次是取消）、不在菜单里、或按钮框里没有可换的项时顺序不变。
 */
export function swapIntoView(
  order: OptionBarOrder,
  visibleCount: number,
  picked: string,
  selected: readonly string[],
): OptionBarOrder {
  const from = order.indexOf(picked)
  if (from < visibleCount || selected.includes(picked)) return order
  let to = visibleCount - 1
  while (to >= 0 && selected.includes(order[to]!)) to -= 1
  if (to < 0) return order
  const next = [...order]
  next[to] = picked
  next[from] = order[to]!
  return next
}

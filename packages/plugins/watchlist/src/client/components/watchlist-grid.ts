import type { WatchlistItem } from '../services/watchlist-api.ts'

// 六宫格预设的分页与焦点几何：纯函数便于直接单测，组件只持有单一全局焦点下标。
export const WATCHLIST_GRID_COLS = 3
export const WATCHLIST_GRID_ROWS = 2
export const WATCHLIST_GRID_PAGE_SIZE = WATCHLIST_GRID_COLS * WATCHLIST_GRID_ROWS
// 累积滚轮位移越过该阈值才移动一行；惯性滚动的余量在触发后清零，单次事件最多移动一行。
export const WATCHLIST_GRID_WHEEL_NOTCH = 100
// deltaMode 为行（1）时按 16px 行高换算，与 MessageList 的滚轮归一化保持同源。
const WHEEL_LINE_HEIGHT = 16

/** 六宫格一格需要的字段：名称、昨收推算与是否指数；自选列表项与市场页的指数都能给出。 */
export type WatchlistGridItem = Pick<WatchlistItem, 'symbol' | 'name' | 'close' | 'change' | 'prev_close' | 'type' | 'float_a_shares' | 'capabilities'>

export type WatchlistGridDirection = 'left' | 'right' | 'up' | 'down'

export function gridPageCount(total: number): number {
  return Math.max(1, Math.ceil(total / WATCHLIST_GRID_PAGE_SIZE))
}

export function gridPageOf(index: number): number {
  return Math.floor(Math.max(0, index) / WATCHLIST_GRID_PAGE_SIZE)
}

// end 为开区间；page 越界时钳到最后一页，保证返回区间始终落在列表内。
export function gridPageBounds(total: number, page: number): { start: number; end: number } {
  const safeTotal = Math.max(0, total)
  const clampedPage = Math.min(Math.max(0, page), gridPageCount(safeTotal) - 1)
  const start = clampedPage * WATCHLIST_GRID_PAGE_SIZE
  return { start, end: Math.min(start + WATCHLIST_GRID_PAGE_SIZE, safeTotal) }
}

export function clampGridIndex(index: number, total: number): number {
  if (total <= 0) return 0
  return Math.min(Math.max(0, index), total - 1)
}

/**
 * 焦点移动只返回新的全局下标，页码由下标推导，杜绝焦点与页码失同步。
 * - left/right：页内按阅读顺序线性 ±1（可跨行），页首/页内最后一格停住，左右键不翻页。
 * - up/down：页内整行 ±3；顶行向上翻到上一页底行同列，底行向下翻到下一页顶行同列，
 *   末页格子不足时钳到该页最后一个存在的格子；第一页顶行与末页底行停住。
 */
export function moveGridFocus(
  index: number,
  total: number,
  direction: WatchlistGridDirection,
): number {
  if (total <= 0) return 0
  const i = clampGridIndex(index, total)
  const page = gridPageOf(i)
  const local = i - page * WATCHLIST_GRID_PAGE_SIZE
  const col = local % WATCHLIST_GRID_COLS
  const row = Math.floor(local / WATCHLIST_GRID_COLS)
  const { end: pageEnd } = gridPageBounds(total, page)
  const lastPage = gridPageCount(total) - 1

  switch (direction) {
    case 'left':
      return local === 0 ? i : i - 1
    case 'right':
      return i + 1 < pageEnd ? i + 1 : i
    case 'up': {
      if (row > 0) return i - WATCHLIST_GRID_COLS
      if (page === 0) return i
      // 上翻页落到上一页底行同列；末页之前的页恒为满页，min 仅作防御。
      const target = (page - 1) * WATCHLIST_GRID_PAGE_SIZE + WATCHLIST_GRID_COLS + col
      return Math.min(target, total - 1)
    }
    case 'down': {
      const candidate = i + WATCHLIST_GRID_COLS
      if (candidate < pageEnd) return candidate
      if (page === lastPage) return i
      // 下翻页落到新页顶行同列；末页该列缺格时钳到最后一个存在的格子。
      const target = (page + 1) * WATCHLIST_GRID_PAGE_SIZE + col
      return Math.min(target, total - 1)
    }
  }
}

/**
 * 滚轮位移累积：跨阈值输出一步并清零余量（含超出部分），方向反转先清零，
 * 避免触控板惯性一次滑动连翻多行。
 */
export function accumulateWheel(
  acc: number,
  deltaY: number,
  deltaMode: number,
): { acc: number; step: -1 | 0 | 1 } {
  if (!Number.isFinite(deltaY) || deltaY === 0) return { acc, step: 0 }
  const normalized = deltaMode === 1
    ? deltaY * WHEEL_LINE_HEIGHT
    : deltaMode === 2
      ? deltaY * WATCHLIST_GRID_WHEEL_NOTCH
      : deltaY
  const base = acc !== 0 && Math.sign(normalized) !== Math.sign(acc) ? 0 : acc
  const next = base + normalized
  if (Math.abs(next) >= WATCHLIST_GRID_WHEEL_NOTCH) {
    return { acc: 0, step: next > 0 ? 1 : -1 }
  }
  return { acc: next, step: 0 }
}

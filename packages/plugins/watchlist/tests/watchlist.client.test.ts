import { describe, expect, it, vi } from 'vitest'
import { createWatchlistUI } from '../src/client/react/ui-state.ts'
import { formatWatchlistName, formatWatchlistSymbol } from '../src/client/lib/watchlist-symbol.ts'
import { hideInactiveTwoDaySeries } from '../src/client/index.ts'
// 列表请求/变更与报价由 react-runtime.client.test.ts，标签/详情/预设由 react-detail-state.client.test.ts 验证。
import {
  resolveWatchlistMultiColumnLayout,
  resolveWatchlistMultiColumnWidths,
  WATCHLIST_MULTI_COLUMN_HYSTERESIS,
  WATCHLIST_MULTI_COLUMN_IDEAL_WIDTH,
  resolveWatchlistSplitLayout,
  WATCHLIST_DETAIL_LEFT_MIN_WIDTH,
  WATCHLIST_DETAIL_RIGHT_MIN_WIDTH,
  WATCHLIST_LEFT_MIN_WIDTH,
  WATCHLIST_MULTI_COLUMN_MIN_WIDTH,
  WATCHLIST_RIGHT_MIN_WIDTH,
} from '../src/client/components/watchlist-layout.ts'
import {
  accumulateWheel,
  clampGridIndex,
  gridPageBounds,
  gridPageCount,
  moveGridFocus,
  WATCHLIST_GRID_PAGE_SIZE,
  WATCHLIST_GRID_WHEEL_NOTCH,
} from '../src/client/components/watchlist-grid.ts'

describe('watchlist split geometry', () => {
  it('derives the primary left minimum from the sticky base columns', () => {
    expect(WATCHLIST_LEFT_MIN_WIDTH).toBe(322)
    expect(WATCHLIST_RIGHT_MIN_WIDTH).toBe(450)
  })

  it('uses the left minimum for narrow-window clamping and resize availability', () => {
    const layout = resolveWatchlistSplitLayout(900, 0.35, true, true, WATCHLIST_LEFT_MIN_WIDTH)

    expect(layout.leftWidth).toBe(450)
    expect(layout.rightWidth).toBe(WATCHLIST_RIGHT_MIN_WIDTH)
    expect(layout.rightMinWidth).toBe(WATCHLIST_RIGHT_MIN_WIDTH)
    expect(layout.canResize).toBe(true)
  })

  it('moves the resize threshold with the left minimum', () => {
    const boundary = WATCHLIST_LEFT_MIN_WIDTH + WATCHLIST_RIGHT_MIN_WIDTH

    expect(resolveWatchlistSplitLayout(boundary, 0.35, true, true, WATCHLIST_LEFT_MIN_WIDTH).canResize).toBe(false)
    expect(resolveWatchlistSplitLayout(boundary + 1, 0.35, true, true, WATCHLIST_LEFT_MIN_WIDTH).canResize).toBe(true)
  })

  it('keeps both panes at their minimums on the exact responsive boundary', () => {
    const layout = resolveWatchlistSplitLayout(
      WATCHLIST_LEFT_MIN_WIDTH + WATCHLIST_RIGHT_MIN_WIDTH,
      0.35,
      true,
      true,
      WATCHLIST_LEFT_MIN_WIDTH,
    )

    expect(layout.leftWidth).toBe(WATCHLIST_LEFT_MIN_WIDTH)
    expect(layout.rightWidth).toBe(WATCHLIST_RIGHT_MIN_WIDTH)
    expect(layout.rightMinWidth).toBe(WATCHLIST_RIGHT_MIN_WIDTH)
    expect(layout.canResize).toBe(false)
  })

  it('uses the narrower right minimum for the detail split', () => {
    const boundary = WATCHLIST_DETAIL_LEFT_MIN_WIDTH + WATCHLIST_DETAIL_RIGHT_MIN_WIDTH
    const layout = resolveWatchlistSplitLayout(
      boundary,
      0.4,
      true,
      true,
      WATCHLIST_DETAIL_LEFT_MIN_WIDTH,
      WATCHLIST_DETAIL_RIGHT_MIN_WIDTH,
    )

    expect(layout.leftWidth).toBe(WATCHLIST_DETAIL_LEFT_MIN_WIDTH)
    expect(layout.rightWidth).toBe(WATCHLIST_DETAIL_RIGHT_MIN_WIDTH)
    expect(layout.canResize).toBe(false)
  })

})

describe('watchlist multi-column layout', () => {
  const MIN = WATCHLIST_MULTI_COLUMN_MIN_WIDTH
  const IDEAL = WATCHLIST_MULTI_COLUMN_IDEAL_WIDTH
  const HYST = WATCHLIST_MULTI_COLUMN_HYSTERESIS
  // 表头 25、行高 29：高 315 时每栏放得下 (315 - 25) / 29 = 10 行。
  const size = (width: number, itemCount: number, height = 315) => ({ width, height, itemCount, headerHeight: 25, rowHeight: 29 })

  it('derives one to three columns from the ideal column width', () => {
    expect(resolveWatchlistMultiColumnLayout(size(MIN - 1, 5)).columns).toBe(1)
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 2 - 1, 5)).columns).toBe(1)
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 2, 5)).columns).toBe(2)
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 3 - 1, 5)).columns).toBe(2)
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 3, 5)).columns).toBe(3)
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 10, 5)).columns).toBe(3)
  })

  it('keeps the previous column count near the threshold', () => {
    const at = (width: number, previousColumns: number) =>
      resolveWatchlistMultiColumnLayout({ ...size(width, 5), previousColumns }).columns
    expect(at(IDEAL * 3 + HYST - 1, 2)).toBe(2)
    expect(at(IDEAL * 3 + HYST, 2)).toBe(3)
    expect(at(IDEAL * 3 - HYST + 1, 3)).toBe(3)
    expect(at(IDEAL * 3 - HYST, 3)).toBe(2)
    // 连跳多档时直接切换；不切栏时每栏仍不窄于最小宽度。
    expect(at(IDEAL * 3, 1)).toBe(3)
    expect((IDEAL * 3 - HYST + 1) / 3).toBeGreaterThanOrEqual(MIN)
  })

  it('caps the name column and spreads the rest across fixed columns', () => {
    expect(resolveWatchlistMultiColumnWidths(MIN, 1)).toEqual({ name: 76, extra: 0 })
    expect(resolveWatchlistMultiColumnWidths(MIN - 50, 1)).toEqual({ name: 76, extra: 0 })
    expect(resolveWatchlistMultiColumnWidths(MIN + 40, 1)).toEqual({ name: 116, extra: 0 })
    expect(resolveWatchlistMultiColumnWidths(MIN + 84 + 50, 1)).toEqual({ name: 160, extra: 10 })
    // 两栏之间扣掉 2px 分隔线后均分。
    expect(resolveWatchlistMultiColumnWidths((MIN + 40) * 2 + 2, 2)).toEqual({ name: 116, extra: 0 })
    // 2 → 3 栏的阈值前后名称列只从上限降到约 118，不再从很宽掉到最窄。
    expect(resolveWatchlistMultiColumnWidths(IDEAL * 3 - 1, 2).name).toBe(160)
    expect(resolveWatchlistMultiColumnWidths(IDEAL * 3, 3).name).toBeGreaterThan(110)
    expect(resolveWatchlistMultiColumnWidths(Number.NaN, 0)).toEqual({ name: 76, extra: 0 })
  })

  it('fills each column top to bottom before starting the next', () => {
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 3, 5))).toEqual({ columns: 3, rowsPerColumn: 10, overflow: false })
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 3, 11))).toEqual({ columns: 3, rowsPerColumn: 10, overflow: false })
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 3, 30))).toEqual({ columns: 3, rowsPerColumn: 10, overflow: false })
  })

  it('balances across columns and scrolls once every column is full', () => {
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 3, 31))).toEqual({ columns: 3, rowsPerColumn: 11, overflow: true })
    expect(resolveWatchlistMultiColumnLayout(size(MIN, 80))).toEqual({ columns: 1, rowsPerColumn: 80, overflow: true })
  })

  it('keeps at least one row and stays sane on zero or invalid sizes', () => {
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 3, 2, 30))).toEqual({ columns: 3, rowsPerColumn: 1, overflow: false })
    expect(resolveWatchlistMultiColumnLayout(size(IDEAL * 3, 4, 30))).toEqual({ columns: 3, rowsPerColumn: 2, overflow: true })
    expect(resolveWatchlistMultiColumnLayout(size(0, 0, 0))).toEqual({ columns: 1, rowsPerColumn: 1, overflow: true })
    expect(resolveWatchlistMultiColumnLayout(size(Number.NaN, 7, Number.NaN))).toEqual({ columns: 1, rowsPerColumn: 7, overflow: true })
    expect(resolveWatchlistMultiColumnLayout({ ...size(IDEAL * 3, 7), rowHeight: 0 })).toEqual({ columns: 3, rowsPerColumn: 3, overflow: true })
  })
})

describe('watchlist two-day chart status', () => {
  const series = { status: 'fulfilled', value: { kind: 'intraday', points: [] } } as const
  const detail = (status: 'suspended' | 'delisted' | null) => ({
    status: 'fulfilled',
    value: { status },
  }) as never

  it('hides the two-day cell for suspended and delisted securities only', () => {
    expect(hideInactiveTwoDaySeries(series, detail('suspended'))).toEqual({ status: 'fulfilled', value: null })
    expect(hideInactiveTwoDaySeries(series, detail('delisted'))).toEqual({ status: 'fulfilled', value: null })
    expect(hideInactiveTwoDaySeries(series, detail(null))).toBe(series)
    expect(hideInactiveTwoDaySeries(series, { status: 'rejected', reason: new Error('unavailable') })).toBe(series)
  })
})

describe('watchlist grid geometry', () => {
  it('derives page counts and bounds from the list length', () => {
    expect(WATCHLIST_GRID_PAGE_SIZE).toBe(6)
    expect(gridPageCount(0)).toBe(1)
    expect(gridPageCount(1)).toBe(1)
    expect(gridPageCount(6)).toBe(1)
    expect(gridPageCount(7)).toBe(2)
    expect(gridPageCount(14)).toBe(3)
    expect(gridPageBounds(5, 0)).toEqual({ start: 0, end: 5 })
    expect(gridPageBounds(8, 1)).toEqual({ start: 6, end: 8 })
    expect(gridPageBounds(8, 9)).toEqual({ start: 6, end: 8 })
    expect(gridPageBounds(0, 0)).toEqual({ start: 0, end: 0 })
    expect(clampGridIndex(9, 8)).toBe(7)
    expect(clampGridIndex(-2, 8)).toBe(0)
    expect(clampGridIndex(3, 0)).toBe(0)
  })

  it('moves left and right in linear reading order without paging', () => {
    expect(moveGridFocus(2, 14, 'right')).toBe(3)
    expect(moveGridFocus(3, 14, 'left')).toBe(2)
    expect(moveGridFocus(0, 14, 'left')).toBe(0)
    expect(moveGridFocus(6, 14, 'left')).toBe(6)
    expect(moveGridFocus(5, 14, 'right')).toBe(5)
    expect(moveGridFocus(7, 8, 'right')).toBe(7)
    expect(moveGridFocus(4, 5, 'right')).toBe(4)
  })

  it('moves rows within a page and pages on the vertical edges', () => {
    expect(moveGridFocus(1, 14, 'down')).toBe(4)
    expect(moveGridFocus(4, 14, 'up')).toBe(1)
    expect(moveGridFocus(5, 14, 'down')).toBe(8)
    expect(moveGridFocus(8, 14, 'up')).toBe(5)
    expect(moveGridFocus(2, 14, 'up')).toBe(2)
    expect(moveGridFocus(13, 14, 'down')).toBe(13)
    expect(moveGridFocus(12, 14, 'down')).toBe(12)
    expect(moveGridFocus(5, 8, 'down')).toBe(7)
    expect(moveGridFocus(7, 9, 'down')).toBe(7)
    expect(moveGridFocus(4, 5, 'down')).toBe(4)
    expect(moveGridFocus(0, 0, 'down')).toBe(0)
  })

  it('accumulates wheel deltas into at most one row step per event', () => {
    expect(accumulateWheel(0, 40, 0)).toEqual({ acc: 40, step: 0 })
    expect(accumulateWheel(40, 70, 0)).toEqual({ acc: 0, step: 1 })
    expect(accumulateWheel(0, -WATCHLIST_GRID_WHEEL_NOTCH, 0)).toEqual({ acc: 0, step: -1 })
    expect(accumulateWheel(80, -30, 0)).toEqual({ acc: -30, step: 0 })
    expect(accumulateWheel(0, 10, 1)).toEqual({ acc: 0, step: 1 })
    expect(accumulateWheel(0, 1, 2)).toEqual({ acc: 0, step: 1 })
    expect(accumulateWheel(0, 10_000, 0).step).toBe(1)
    expect(accumulateWheel(0, 0, 0)).toEqual({ acc: 0, step: 0 })
  })
})


describe('watchlist six-grid preset', () => {
  it('retains the shared interval across views and presets, but resets in a new runtime', () => {
    const create = () => createWatchlistUI({readPreset:()=>null,writePreset:vi.fn()}, vi.fn())
    const ui = create()
    expect(ui.getSnapshot().gridInterval).toBe('intraday')
    for (const interval of ['1d','1w','1mo','intraday'] as const) {
      ui.gridInterval(interval); ui.preset('primary-split'); ui.preset('six-grid')
      expect(ui.getSnapshot().gridInterval).toBe(interval)
    }
    ui.gridInterval('1mo'); const fresh = create(); expect(fresh.getSnapshot().gridInterval).toBe('intraday')
    ui.dispose(); fresh.dispose()
  })
})
it('formats detail codes', () => {
  expect(formatWatchlistSymbol('sh.600519')).toBe('600519')
  expect(formatWatchlistSymbol('600519.SH')).toBe('600519')
  expect(formatWatchlistName('贵州茅台','sh.600519')).toBe('贵州茅台')
  expect(formatWatchlistName(null,'sh.600519')).toBe('-')
  expect(formatWatchlistSymbol('custom-symbol')).toBe('custom-symbol')
})

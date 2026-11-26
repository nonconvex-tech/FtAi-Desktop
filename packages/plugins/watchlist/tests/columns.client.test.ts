import { describe, expect, it, vi } from 'vitest'
import { autoColumnWidth, clampColumnWidth, columnOffsets, columnEdgeVelocity, dragColumnLeft, reorderColumns, watchlistDetailColumns, type ColumnGeometry } from '../src/client/components/watchlist-columns.ts'
import { createWatchlistColumns } from '../src/client/lib/watchlist-columns.ts'
import { defaultListColumnConfig, listColumns, normalizeListColumnConfig, setListColumnHidden, updateListColumnLayout, visibleListColumns } from '../src/client/lib/list-columns.ts'
import { getDetailValueClass, getWatchlistHeatClass, getWatchlistHeatTier, toWatchlistLots } from '../src/client/lib/watchlist-format.ts'
import { intradayReferenceClose, showsIntradayVwap } from '../src/client/lib/intraday-quote.ts'
import { ASIDE_QUOTE_KEYS } from '../src/client/components/watchlist-financials.ts'
import { resolveWatchlistSplitLayout } from '../src/client/components/watchlist-layout.ts'

const columns: ColumnGeometry[] = [82, 90, 80, 70, 180, 80, 70].map((width, index) => ({ id: String(index), width, min: 60, max: 240, fixed: index < 4 }))
describe('watchlist column geometry', () => {
  it('normalizes device column preferences and keeps required columns visible', () => {
    const config = normalizeListColumnConfig({
      order: ['volume', 'name', 'symbol', 'missing'],
      hidden: ['name', 'volume'],
      widths: { volume: 999, close: 1 },
    })!
    expect(config.order.slice(0, 2)).toEqual(['symbol', 'name'])
    expect(config.hidden).toEqual(['volume'])
    expect(config.widths.volume).toBe(180)
    expect(config.widths.close).toBe(60)
    expect(visibleListColumns(config).map((column) => column.id)).toEqual(['symbol', 'name', ...listColumns.map((column) => column.id).filter((id) => id !== 'symbol' && id !== 'name' && id !== 'volume')])
    expect(setListColumnHidden(config, 'name', true).hidden).toEqual(['volume'])
  })

  it('preserves hidden columns when visible columns are reordered', () => {
    const config = setListColumnHidden(defaultListColumnConfig(), 'volume', true)
    const next = updateListColumnLayout(config, ['symbol', 'name', 'close'], { close: 120 })
    expect(next.order.slice(0, 3)).toEqual(['symbol', 'name', 'close'])
    expect(next.hidden).toEqual(['volume'])
    expect(next.widths.close).toBe(120)
  })

  it('keeps hidden columns in their original slots when visible columns move', () => {
    const config = normalizeListColumnConfig({
      order: ['symbol', 'name', 'twoDay', 'close', 'change_rate'],
      hidden: ['twoDay'],
      widths: {},
    })!
    const next = updateListColumnLayout(config, ['name', 'symbol', 'change_rate', 'close'], {})
    expect(next.order.slice(0, 5)).toEqual(['symbol', 'name', 'twoDay', 'change_rate', 'close'])
    expect(next.hidden).toEqual(['twoDay'])
  })

  it('clamps widths and leaves manually resized columns unchanged by quotes', () => {
    const col = { ...columns[4]!, max: 180 }
    expect(clampColumnWidth(col, 0)).toBe(60)
    expect(clampColumnWidth(col, 500)).toBe(180)
    expect(autoColumnWidth(col, 70, 250, false)).toBe(180)
    expect(autoColumnWidth(col, 110, 80, false)).toBe(110)
    expect(autoColumnWidth(col, 70, 250, true)).toBe(70)
  })
  it('never reorders the fixed prefix and preserves unequal widths near the initial position', () => {
    expect(reorderColumns(columns, '0', 1000)).toEqual(columns.map((col) => col.id))
    expect(reorderColumns(columns, '4', 417)).toEqual(columns.map((col) => col.id))
    expect(reorderColumns(columns, '4', 550)).toEqual(['0', '1', '2', '3', '5', '4', '6'])
    expect(reorderColumns(columns, '6', 0)).toEqual(['0', '1', '2', '3', '6', '4', '5'])
    expect(reorderColumns(columns, '4', 9999)).toEqual(['0', '1', '2', '3', '5', '6', '4'])
  })
  it('clamps the drag to the movable viewport and adds the horizontal scroll offset', () => {
    expect(dragColumnLeft(500, 20, 100, 700, 322, 80, 150)).toBe(530)
    expect(dragColumnLeft(0, 20, 100, 700, 322, 80, 150)).toBe(472)
    expect(dragColumnLeft(9999, 20, 100, 700, 322, 80, 150)).toBe(770)
    expect(dragColumnLeft(600, 20, 100, 350, 322, 80, 150)).toBe(472)
  })
  it('scrolls near and beyond the horizontal edges without requiring precise pointer placement', () => {
    expect(columnEdgeVelocity(500, 322, 700)).toBe(0)
    expect(columnEdgeVelocity(322, 322, 700)).toBe(-600)
    expect(columnEdgeVelocity(700, 322, 700)).toBe(600)
    expect(columnEdgeVelocity(900, 322, 700)).toBe(600)
    expect(columnEdgeVelocity(100, 322, 700)).toBe(-600)
    expect(columnEdgeVelocity(354, 322, 700)).toBe(-300)
    expect(columnEdgeVelocity(668, 322, 700)).toBe(300)
    expect(columnEdgeVelocity(375, 350, 400)).toBe(0)
    expect(columnEdgeVelocity(100, 350, 400)).toBe(-600)
    expect(columnEdgeVelocity(900, 350, 400)).toBe(600)
    expect(columnEdgeVelocity(322, 322, 322)).toBe(0)
  })
  it('derives offsets and split limits from resized fixed columns', () => {
    const widths = [82, 200, 80, 70]
    expect(columnOffsets(['0', '1', '2', '3'], (id) => widths[Number(id)]!)).toEqual({ 0: 0, 1: 82, 2: 282, 3: 362 })
    const minimum = widths.reduce((sum, width) => sum + width, 0)
    const layout = resolveWatchlistSplitLayout(900, 0.9, true, true, minimum)
    expect(layout.leftWidth).toBe(432)
    expect(layout.rightMaxWidth).toBe(468)
    expect(resolveWatchlistSplitLayout(882, 0.5, true, true, minimum).canResize).toBe(false)
  })
})

describe('detail value colouring', () => {
  it('compares against previous close, follows the row direction, or uses the value sign', () => {
    expect(getDetailValueClass('prev-close', 11.9, 11.74, -0.001)).toBe('text-market-up')
    expect(getDetailValueClass('prev-close', 11.72, 11.74, 0.01)).toBe('text-market-down')
    expect(getDetailValueClass('prev-close', 11.74, 11.74, 0.01)).toBe('text-foreground')
    expect(getDetailValueClass('prev-close', 11.9, null, 0.01)).toBe('')
    expect(getDetailValueClass('row-change', 12.91, 11.74, -0.001)).toBe('text-market-down')
    expect(getDetailValueClass('row-change', 10.57, 11.74, null)).toBe('text-muted-foreground')
    expect(getDetailValueClass('value-change', -0.02, null, null)).toBe('text-market-down')
    expect(getDetailValueClass('value-change', null, 11.74, 0.01)).toBe('')
    expect(getDetailValueClass(undefined, 5.29, 11.74, 0.01)).toBe('')
  })
  it('steps hover heat by magnitude instead of blending, and skips missing values', () => {
    expect(getWatchlistHeatClass(0.1486)).toBe('watchlist-heat is-up-3')
    expect(getWatchlistHeatClass(0.06)).toBe('watchlist-heat is-up-3')
    expect(getWatchlistHeatClass(0.0532)).toBe('watchlist-heat is-up-2')
    expect(getWatchlistHeatClass(0.0145)).toBe('watchlist-heat is-up-1')
    expect(getWatchlistHeatClass(-0.0279)).toBe('watchlist-heat is-down-1')
    expect(getWatchlistHeatClass(-0.5675)).toBe('watchlist-heat is-down-3')
    expect(getWatchlistHeatClass(0)).toBe('watchlist-heat is-flat')
    expect(getWatchlistHeatClass(null)).toBe('')
    expect(getWatchlistHeatTier(0.06)).toBe('up-3')
    expect(getWatchlistHeatTier(-0.04)).toBe('down-2')
    expect(getWatchlistHeatTier(0)).toBe('flat')
    expect(getWatchlistHeatTier(null)).toBeUndefined()
    expect(watchlistDetailColumns.filter((column) => column.heat).map((column) => column.key))
      .toEqual(['change_rate_day5', 'change_rate_day10', 'change_rate_day20', 'change_rate_day60', 'change_rate_ytd'])
  })
  it('batches multiple measure() updates in the same turn into a single subscriber notification', async () => {
    const defs: ColumnGeometry[] = [
      { id: 'high', width: 70, min: 60, max: 180, fixed: false },
      { id: 'turnover', width: 70, min: 60, max: 180, fixed: false },
    ]
    const layout = createWatchlistColumns(defs, () => null)
    const listener = vi.fn()
    const unsubscribe = layout.subscribe(listener)

    layout.measure('high', 90)
    layout.measure('high', 110)
    layout.measure('high', 95)
    layout.measure('turnover', 130)
    // 同步阶段仅收集，不立即触发订阅重渲染。
    expect(listener).not.toHaveBeenCalled()

    await Promise.resolve()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(layout.width('high')).toBe(110)
    expect(layout.width('turnover')).toBe(130)

    // 没有变宽的测量不会调度多余通知。
    listener.mockClear()
    layout.measure('high', 100)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()

    // dispose 后取消待刷新的测量通知。
    layout.measure('high', 150)
    layout.dispose()
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })
  it('keeps persisted widths manual when the column controller is recreated', async () => {
    const column = { id: 'detail', width: 74, min: 60, max: 180, fixed: false }
    const layout = createWatchlistColumns([column], () => null, undefined, ['detail'])

    layout.measure('detail', 140)
    await Promise.resolve()

    expect(layout.width('detail')).toBe(74)
  })
  it('keeps every quote panel field backed by a shared detail column', () => {
    expect(ASIDE_QUOTE_KEYS.every((key) => watchlistDetailColumns.some((column) => column.key === key))).toBe(true)
  })
})

describe('watchlist volume units', () => {
  it('converts raw share counts to lots and uses that format for volume', () => {
    expect(toWatchlistLots('1553251')).toBe(15532)
    expect(toWatchlistLots(null)).toBeNull()
    expect(watchlistDetailColumns.find((column) => column.key === 'volume')?.format).toBe('lots')
  })
})

describe('intraday reference close', () => {
  it('derives the baseline from close minus change so the chart matches the quote header', () => {
    // 用户反馈的场景：prev_close 与涨跌不同基准时，以涨跌为准。
    expect(intradayReferenceClose('119.50', '-4.00', '129.63')?.toString()).toBe('123.5')
    expect(intradayReferenceClose(null, '-4.00', '129.63')?.toString()).toBe('129.63')
    expect(intradayReferenceClose('119.50', null, '123.50')?.toString()).toBe('123.5')
    expect(intradayReferenceClose('1', '2', null)).toBeNull()
    expect(intradayReferenceClose(null, null, 'abc')).toBeNull()
  })
})

describe('intraday VWAP line', () => {
  it('指数不画；资料未到时先不画，列表条目缺类型时按个股', () => {
    expect(showsIntradayVwap({ type: 'index' })).toBe(false)
    expect(showsIntradayVwap(null)).toBe(false)
    expect(showsIntradayVwap(undefined)).toBe(false)
    expect(showsIntradayVwap({ type: 'stock' })).toBe(true)
    expect(showsIntradayVwap({})).toBe(true)
  })
})

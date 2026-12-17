import { describe, expect, it, vi } from 'vitest'
import { createWatchlistUI } from '../src/client/react/ui-state.ts'
import { marketBlockStatus, topByChangeRate } from '../src/client/lib/market-overview.ts'
import { resolveWatchlistGroup, watchlistGroupItems, type WatchlistGroup } from '../src/client/lib/watchlist-groups.ts'
import { sortWatchlistItems } from '../src/client/lib/watchlist-sort.ts'
import type { WatchlistItem } from '../src/client/services/watchlist-api.ts'
import Decimal from 'decimal.js'
import { MARKETS } from '@ftai/market-data'
import { intradayPlot, intradaySlots, klineRange, monthTicks, nearestPoint } from '../src/client/lib/mini-chart.ts'

const INTRADAY_SLOTS = intradaySlots(MARKETS.cn)

const item = (symbol: string, change_rate: number | null): WatchlistItem =>
  ({ symbol, change_rate, close: null, name: null, board: null, pinned: false })

describe('mini window group', () => {
  const groups: WatchlistGroup[] = [{ id: 'g1', name: 'A', symbols: ['B', 'A'] }]
  const items = [item('A', 1), item('B', 3), item('C', 2)]

  it('starts at all and lists the selected group in the main window sort order', () => {
    expect(resolveWatchlistGroup(groups, null)).toBeNull()
    const group = resolveWatchlistGroup(groups, 'g1')!
    const sorted = sortWatchlistItems(watchlistGroupItems(items, group), { key: 'change_rate', direction: 'asc' })
    expect(sorted.map((entry) => entry.symbol)).toEqual(['A', 'B'])
  })

  it('falls back to all when the selected group is deleted', () => {
    expect(resolveWatchlistGroup([], 'g1')).toBeNull()
  })
})

const quote = (rate: number | null) => ({ change_rate: rate === null ? null : { toNumber: () => rate } })

describe('mini window market', () => {
  const symbols = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']

  it('takes the top six by day change once the whole block is back', () => {
    const infos = { A: quote(1), B: quote(5), C: null, D: quote(-2), E: quote(3), F: quote(null), G: quote(4), H: quote(0) }
    expect(topByChangeRate(symbols, infos)).toEqual({ status: 'ready', symbols: ['B', 'G', 'E', 'A', 'H', 'D'] })
    expect(topByChangeRate(symbols, { ...infos, H: undefined })).toEqual({ status: 'loading', symbols: [] })
  })

  it('reports error when every quote failed and empty when none has a change rate', () => {
    expect(topByChangeRate(['A', 'B'], { A: null, B: null }).status).toBe('error')
    expect(topByChangeRate(['A', 'B'], { A: quote(null), B: null }).status).toBe('empty')
    expect(marketBlockStatus(['A', 'B'], {})).toBe('loading')
    expect(marketBlockStatus(['A', 'B'], { A: null, B: null })).toBe('error')
    expect(marketBlockStatus(['A', 'B'], { A: null, B: quote(1) })).toBe('ready')
  })
})

describe('mini window open in main', () => {
  it('opens or switches to the detail tab at intraday and keeps the other chart settings', () => {
    const ui = createWatchlistUI({
      readPreset: () => null, writePreset: vi.fn(),
      readPanelSizes: () => null, writePanelSizes: vi.fn(),
    }, vi.fn())
    ui.open('600000.SH', null)
    ui.updateDetail('600000.SH', (value) => ({ ...value, interval: 'day', days: 3 }))
    ui.activate('home')
    ui.openIntraday('600000.SH', '浦发银行')
    const state = ui.getSnapshot()
    expect(state.active).toBe('detail:600000.SH')
    expect(state.tabs.filter((tab) => tab.id === 'detail:600000.SH')).toEqual([
      { id: 'detail:600000.SH', kind: 'detail', symbol: '600000.SH', name: '浦发银行' },
    ])
    expect(ui.detail('600000.SH')).toMatchObject({ interval: 'intraday', days: 3 })
    ui.openIntraday('000001.SZ')
    expect(ui.getSnapshot().active).toBe('detail:000001.SZ')
    expect(ui.detail('000001.SZ').interval).toBe('intraday')
    // 列表各图双击按所在周期进详情
    ui.openInterval('600000.SH', '浦发银行', '1w')
    expect(ui.getSnapshot().active).toBe('detail:600000.SH')
    expect(ui.detail('600000.SH')).toMatchObject({ interval: '1w', days: 3 })
  })
})

describe('mini window chart', () => {
  const point = (price: number, lots: number) => ({
    timeMillis: 0, price: new Decimal(price), volume: new Decimal(lots), turnover: new Decimal(price * lots * 100),
  })

  it('centres intraday on the previous close with a symmetric span covering price and vwap', () => {
    const plot = intradayPlot(MARKETS.cn, [point(10, 1), point(11, 1), point(9.5, 2)], 10, true)!
    expect(plot.reference).toBe(10)
    expect(plot.span).toBeCloseTo(1.08)
    expect(plot.vwap).toEqual([10, 10.5, 10])
    expect(plot.rising).toEqual([true, true, false])
    expect(plot.slots).toBe(INTRADAY_SLOTS)
    expect(INTRADAY_SLOTS).toBe(241)
    expect(intradayPlot(MARKETS.cn, [point(10, 1)], null, false)!.vwap).toEqual([null])
    expect(intradayPlot(MARKETS.cn, [], 10, true)).toBeNull()
  })

  it('places intraday points on their trading-minute slot, not their array index', () => {
    const at = (time: string) => ({ ...point(10, 1), timeMillis: Date.parse(`2026-11-06T${time}:00+08:00`) })
    // 09:30 之后直接是 10:30，再跨过午休到 13:01
    expect(intradayPlot(MARKETS.cn, [at('09:30'), at('10:30'), at('13:01')], 10, false)!.xs).toEqual([0, 60, 121])
    // 点数多于沪深一天的分钟数时按下标铺满
    const long = Array.from({ length: INTRADAY_SLOTS + 1 }, () => at('09:30'))
    expect(intradayPlot(MARKETS.cn, long, 10, false)!.xs).toEqual(long.map((_, index) => index))
  })

  it('picks the point nearest to the pointer and labels its minute', () => {
    // 点画在槽中间：241 槽里 0、60、121 三个点
    expect(nearestPoint([0, 60, 121], INTRADAY_SLOTS, 0)).toBe(0)
    expect(nearestPoint([0, 60, 121], INTRADAY_SLOTS, 61 / INTRADAY_SLOTS)).toBe(1)
    // 盘中右侧还没走到的空白落到最后一个点
    expect(nearestPoint([0, 60, 121], INTRADAY_SLOTS, 1)).toBe(2)
    expect(nearestPoint([], INTRADAY_SLOTS, 0.5)).toBeNull()
    // 日 K 按下标：60 根里指针在 50% 落到第 30 根
    expect(nearestPoint(Array.from({ length: 60 }, (_, index) => index), 60, 0.5)).toBe(30)
  })

  it('fits the kline range around candles and moving averages', () => {
    const candle = (low: number, high: number) => ({ low: new Decimal(low), high: new Decimal(high) }) as never
    expect(klineRange([candle(9, 11)], { 5: [null, 12], 20: [8.5] })).toEqual({ high: 12, low: 8.5 })
    expect(klineRange([])).toBeNull()
  })
})

describe('mini window month ticks', () => {
  const days = (month: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`)

  it('labels the first candle with its month, then each month start; January carries the year', () => {
    const dates = [...days('2026-11', 10), ...days('2026-12', 10), ...days('2027-01', 10)]
    expect(monthTicks(dates)).toEqual([
      { index: 0, label: '2026/11' },
      { index: 10, label: '12' },
      { index: 20, label: '2027/01' },
    ])
  })

  it('hands the left label to a month start that is too close to it', () => {
    expect(monthTicks([...days('2026-08', 5), ...days('2026-09', 10), ...days('2026-10', 10)]))
      .toEqual([{ index: 5, label: '2026/09' }, { index: 15, label: '10' }])
  })

  it('drops ticks too close to the right edge', () => {
    expect(monthTicks([...days('2026-10', 10), ...days('2026-11', 2)])).toEqual([{ index: 0, label: '2026/10' }])
    expect(monthTicks([...days('2026-10', 10), ...days('2026-11', 3)])).toEqual([
      { index: 0, label: '2026/10' },
      { index: 10, label: '11' },
    ])
  })
})

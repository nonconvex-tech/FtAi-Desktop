/** 多日分时轮询的拼接规则：只替换最后一日，取不到点保留，换了日期整段重拉。 */
import { describe, expect, it } from 'vitest'
import Decimal from 'decimal.js'
import type { StockIntradayPoint } from '@ftai/market-data'
import { latestIntradayDay, spliceLatestIntradayDay } from '../src/client/lib/multi-day-intraday.ts'
import { toggleChartSelection } from '../src/client/lib/chart-selection.ts'

const point = (timeMillis: number): StockIntradayPoint => ({ timeMillis, price: new Decimal(1), turnover: new Decimal(1), volume: new Decimal(1) })
const day1 = Date.UTC(2026, 10, 2, 2)
const day2 = Date.UTC(2026, 10, 3, 2)
const day3 = Date.UTC(2026, 10, 4, 2)

describe('spliceLatestIntradayDay', () => {
  it('replaces the last day with the latest session', () => {
    const history = [point(day1), point(day2), point(day2 + 60_000)]
    const latest = [point(day2), point(day2 + 60_000), point(day2 + 120_000)]
    const spliced = spliceLatestIntradayDay(history, latest)
    expect(spliced).toEqual([point(day1), ...latest])
  })

  it('keeps what is shown when the latest session has no points', () => {
    expect(spliceLatestIntradayDay([point(day1)], [])).toBe('keep')
    expect(spliceLatestIntradayDay([], [point(day1)])).toBe('keep')
  })

  it('asks for a full reload when the session date moved on', () => {
    expect(spliceLatestIntradayDay([point(day1), point(day2)], [point(day3)])).toBe('reload')
  })

  it('reads the latest day from the last point', () => {
    expect(latestIntradayDay([])).toBeNull()
    expect(latestIntradayDay([point(day1), point(day2)])).toBe(latestIntradayDay([point(day2)]))
  })
})

describe('toggleChartSelection', () => {
  const selection = { overlay: null, candlePane: 'VOL', intradayPane: null } as const

  it('selects one option per group and clears it on a second click', () => {
    const next = toggleChartSelection(selection, 'overlay', 'BOLL')
    expect(next.overlay).toBe('BOLL')
    expect(toggleChartSelection(next, 'overlay', 'BOLL').overlay).toBeNull()
    expect(toggleChartSelection(selection, 'candlePane', 'VOL').candlePane).toBeNull()
  })

  it('selects any overlay, all are computed locally', () => {
    expect(toggleChartSelection(selection, 'overlay', 'MA').overlay).toBe('MA')
  })
})

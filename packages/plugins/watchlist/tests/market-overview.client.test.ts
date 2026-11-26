import type { SecurityInfo } from '@ftai/market-data'
import Decimal from 'decimal.js'
import { describe, expect, it } from 'vitest'
import {
  MARKET_KEY_INDEX_GROUPS,
  MARKET_KEY_INDEX_SYMBOLS,
  MARKET_SECTOR_SERIES,
  MARKET_SECTOR_SYMBOLS,
  sectorSeriesOf,
  sortByChangeRate,
} from '../src/client/lib/market-overview.ts'
import { nextMarketSort, sortMarketSymbols } from '../src/client/components/market-columns.ts'
import { getWatchlistHeatClass, MARKET_PERIOD_HEAT_TIERS, WATCHLIST_INDEX_HEAT_TIERS } from '../src/client/lib/watchlist-format.ts'

describe('market overview', () => {
  it('lists the ten SSE industry indices', () => {
    expect(MARKET_SECTOR_SERIES.sseIndustry).toEqual([
      '000032.SH', '000033.SH', '000034.SH', '000035.SH', '000036.SH',
      '000037.SH', '000038.SH', '000039.SH', '000040.SH', '000041.SH',
    ])
  })

  it('keeps every sector index in exactly one series, apart from the key indices', () => {
    expect(new Set(MARKET_SECTOR_SYMBOLS).size).toBe(MARKET_SECTOR_SYMBOLS.length)
    expect(MARKET_SECTOR_SYMBOLS.filter((symbol) => MARKET_KEY_INDEX_SYMBOLS.includes(symbol))).toEqual([])
    expect(sectorSeriesOf('399997.SZ')).toBe('theme')
    expect(sectorSeriesOf('000001.SH')).toBeNull()
    expect(MARKET_KEY_INDEX_GROUPS.broad).toHaveLength(10)
  })

  it('sorts by change rate descending with missing rates last', () => {
    const rates: Record<string, number | null> = { a: -0.01, b: null, c: 0.02, d: 0 }
    expect(sortByChangeRate(['a', 'b', 'c', 'd'], (key) => rates[key]!)).toEqual(['c', 'd', 'a', 'b'])
  })

  it('sorts table rows by a column with missing values last either way', () => {
    const info = (rate: number | null) => ({ change_rate_day5: rate === null ? null : new Decimal(rate) }) as SecurityInfo
    const infos: Record<string, SecurityInfo | null> = { a: info(0.01), b: info(null), c: info(-0.02), d: null }
    const desc = nextMarketSort(null, 'day5')
    expect(desc).toEqual({ column: 'day5', direction: 'desc' })
    expect(sortMarketSymbols(['a', 'b', 'c', 'd'], desc, (symbol) => infos[symbol])).toEqual(['a', 'c', 'b', 'd'])
    const asc = nextMarketSort(desc, 'day5')
    expect(sortMarketSymbols(['a', 'b', 'c', 'd'], asc, (symbol) => infos[symbol])).toEqual(['c', 'a', 'b', 'd'])
    expect(nextMarketSort(asc, 'day5')).toBeNull()
    expect(sortMarketSymbols(['d', 'a'], null, (symbol) => infos[symbol])).toEqual(['d', 'a'])
  })

  it('tiers index moves on tighter thresholds', () => {
    expect(getWatchlistHeatClass(0.025, WATCHLIST_INDEX_HEAT_TIERS)).toBe('watchlist-heat is-up-3')
    expect(getWatchlistHeatClass(-0.012, WATCHLIST_INDEX_HEAT_TIERS)).toBe('watchlist-heat is-down-2')
    expect(getWatchlistHeatClass(0.005, WATCHLIST_INDEX_HEAT_TIERS)).toBe('watchlist-heat is-up-1')
    expect(getWatchlistHeatClass(0.025)).toBe('watchlist-heat is-up-1')
  })

  it('widens the block tiers for longer periods', () => {
    expect(getWatchlistHeatClass(0.03, MARKET_PERIOD_HEAT_TIERS.day)).toBe('watchlist-heat is-up-3')
    expect(getWatchlistHeatClass(0.03, MARKET_PERIOD_HEAT_TIERS.day5)).toBe('watchlist-heat is-up-2')
    expect(getWatchlistHeatClass(-0.03, MARKET_PERIOD_HEAT_TIERS.day20)).toBe('watchlist-heat is-down-1')
  })
})

import type { SecurityInfo } from '@ftai/market-data'
import Decimal from 'decimal.js'
import { describe, expect, it } from 'vitest'
import { sortByChangeRate } from '../src/client/lib/market-overview.ts'
import { nextMarketSort, sortMarketSymbols } from '../src/client/components/market-columns.ts'

describe('market overview', () => {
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
})

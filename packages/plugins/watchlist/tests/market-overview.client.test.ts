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
    // 代码、名称列先升序，再降序，再恢复原顺序。
    expect(nextMarketSort(null, 'name')).toEqual({ column: 'name', direction: 'asc' })
    expect(nextMarketSort({ column: 'name', direction: 'asc' }, 'name')).toEqual({ column: 'name', direction: 'desc' })
    expect(nextMarketSort({ column: 'name', direction: 'desc' }, 'name')).toBeNull()
  })
  it('sorts index codes and localized names without moving missing or equal names out of order', () => {
    const symbols = ['000002.SH', '000010.SH', '000001.SH', '000011.SH']
    const names: Record<string, string> = { '000002.SH': 'Beta', '000010.SH': 'Alpha', '000011.SH': 'alpha' }
    const infoOf = (symbol: string) => names[symbol] ? { symbol_name: names[symbol] } as SecurityInfo : null
    expect(sortMarketSymbols(symbols, { column: 'symbol', direction: 'asc' }, infoOf)).toEqual(
      ['000001.SH', '000002.SH', '000010.SH', '000011.SH'],
    )
    expect(sortMarketSymbols(symbols, { column: 'name', direction: 'asc' }, infoOf, 'en-US')).toEqual(
      ['000010.SH', '000011.SH', '000002.SH', '000001.SH'],
    )
    expect(sortMarketSymbols(symbols, { column: 'name', direction: 'desc' }, infoOf, 'en-US')).toEqual(symbols.filter((symbol) => symbol !== '000001.SH').concat('000001.SH'))
  })

})

import { describe, expect, it } from 'vitest'
import { type RelatedSort, nextWatchlistSort, normalizeWatchlistSort, sortRelatedSecurities, sortWatchlistItems } from '../src/client/lib/watchlist-sort.ts'
import type { WatchlistItem } from '../src/client/services/watchlist-api.ts'

const item = (symbol: string, change_rate: number | null, close: string | null = null): WatchlistItem =>
  ({ symbol, change_rate, close, name: null, board: null, pinned: false })

describe('watchlist sort', () => {
  it('respects an explicit unpin and falls back to server pins for unset symbols', () => {
    const rows = ['A', 'B', 'C'].map(symbol => ({ ...item(symbol, 0), pinned: symbol !== 'B' }))
    expect(sortWatchlistItems(rows, null, 'zh-CN', { A: false }).map(row => row.symbol)).toEqual(['C', 'A', 'B'])
  })

  it('keeps pins stable in default order and respects an explicit sort', () => {
    const rows = [item('A', 3), item('B', 1), item('C', 2)]
    const pins = { B: true, C: true }
    expect(sortWatchlistItems(rows, null, 'zh-CN', pins).map(row => row.symbol)).toEqual(['B', 'C', 'A'])
    expect(sortWatchlistItems(rows, { key: 'change_rate', direction: 'desc' }, 'zh-CN', pins).map(row => row.symbol)).toEqual(['A', 'C', 'B'])
  })

  it('sorts constituent names by locale, keeping missing names last and restoring source order', () => {
    const rows = ['中兴通讯', null, '平安银行'].map(name => ({ name, close: null, change_rate: null }))
    const names = (sort: RelatedSort | null) =>
      sortRelatedSecurities(rows, sort, 'zh-CN').map(row => row.name)
    const asc = nextWatchlistSort(null, 'name')
    const desc = nextWatchlistSort(asc, 'name')
    expect(names(asc)).toEqual(['平安银行', '中兴通讯', null])
    expect(names(desc)).toEqual(['中兴通讯', '平安银行', null])
    expect(names(nextWatchlistSort(desc, 'name'))).toEqual(['中兴通讯', null, '平安银行'])
  })

  it('cycles desc → asc → original, restarting at desc on another column', () => {
    const desc = nextWatchlistSort(null, 'close')
    expect(desc).toEqual({ key: 'close', direction: 'desc' })
    expect(nextWatchlistSort(desc, 'close')).toEqual({ key: 'close', direction: 'asc' })
    expect(nextWatchlistSort({ key: 'close', direction: 'asc' }, 'close')).toBeNull()
    expect(nextWatchlistSort({ key: 'close', direction: 'asc' }, 'change_rate')).toEqual({ key: 'change_rate', direction: 'desc' })
  })

  it('sorts numbers and numeric strings, keeps ties stable and missing values last', () => {
    const items = [item('A', 1, '10'), item('B', null, null), item('C', 3, '9.5'), item('D', 1, '100'), item('E', -2, '')]
    const symbols = (list: WatchlistItem[]) => list.map((entry) => entry.symbol)
    expect(symbols(sortWatchlistItems(items, { key: 'change_rate', direction: 'desc' }))).toEqual(['C', 'A', 'D', 'E', 'B'])
    expect(symbols(sortWatchlistItems(items, { key: 'change_rate', direction: 'asc' }))).toEqual(['E', 'A', 'D', 'C', 'B'])
    expect(symbols(sortWatchlistItems(items, { key: 'close', direction: 'desc' }))).toEqual(['D', 'A', 'C', 'B', 'E'])
    expect(symbols(sortWatchlistItems(items, null))).toEqual(['A', 'B', 'C', 'D', 'E'])
    expect(symbols(items)).toEqual(['A', 'B', 'C', 'D', 'E'])
  })

  it('sorts complete codes and localized names while keeping missing names last', () => {
    const items = [
      { ...item('10.SH', 0), name: 'Beta' },
      { ...item('2.SH', 0), name: 'alpha' },
      { ...item('1.SH', 0), name: null },
    ]
    const symbols = (list: WatchlistItem[]) => list.map((entry) => entry.symbol)
    expect(symbols(sortWatchlistItems(items, { key: 'symbol', direction: 'asc' }))).toEqual(['1.SH', '10.SH', '2.SH'])
    expect(symbols(sortWatchlistItems(items, { key: 'name', direction: 'asc' }))).toEqual(['2.SH', '10.SH', '1.SH'])
    expect(symbols(sortWatchlistItems(items, { key: 'name', direction: 'desc' }))).toEqual(['10.SH', '2.SH', '1.SH'])
  })

  it('uses the application locale for name ordering', () => {
    const items = [
      { ...item('A', 0), name: '阿尔法' },
      { ...item('B', 0), name: 'Beta' },
    ]
    const symbols = (list: WatchlistItem[]) => list.map((entry) => entry.symbol)
    expect(symbols(sortWatchlistItems(items, { key: 'name', direction: 'asc' }, 'zh-CN'))).toEqual(['A', 'B'])
    expect(symbols(sortWatchlistItems(items, { key: 'name', direction: 'asc' }, 'en-US'))).toEqual(['B', 'A'])
  })

  it('drops malformed stored preferences', () => {
    expect(normalizeWatchlistSort({ key: 'close', direction: 'asc' })).toEqual({ key: 'close', direction: 'asc' })
    expect(normalizeWatchlistSort({ key: 'close', direction: 'up' })).toBeNull()
    expect(normalizeWatchlistSort('close')).toBeNull()
    expect(normalizeWatchlistSort(null)).toBeNull()
  })
})

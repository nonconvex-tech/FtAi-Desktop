import { describe, expect, it } from 'vitest'
import Decimal from 'decimal.js'
import type { StockCandlestick } from '@ftai/market-data'
import { createOverlaySeriesCache } from '../src/client/lib/overlay-series-cache.ts'

const candle = (openTimeMillis: number, close = 1): StockCandlestick => ({
  openTimeMillis,
  closeTimeMillis: openTimeMillis + 1,
  open: new Decimal(1), high: new Decimal(1), low: new Decimal(1), close: new Decimal(close),
  turnover: new Decimal(1), volume: new Decimal(1),
}) as StockCandlestick

describe('overlay series cache', () => {
  it('shares an in-flight request, survives one caller aborting, and loads again once settled', async () => {
    const cache = createOverlaySeriesCache()
    let calls = 0, release!: (value: string) => void
    const load = () => { calls++; return new Promise<string>(resolve => { release = resolve }) }
    const gone = new AbortController()
    const first = cache.once('k', load, gone.signal), second = cache.once('k', load, new AbortController().signal)
    gone.abort()
    release('data')
    await expect(first).rejects.toBeDefined()
    await expect(second).resolves.toBe('data')
    expect(calls).toBe(1)
    await cache.once('k', async () => { calls++; return 'next' }, new AbortController().signal)
    expect(calls).toBe(2)
  })

  it('merges pages into one history per key, newest wins, and drops the least recently used key past the limit', () => {
    const cache = createOverlaySeriesCache(2)
    cache.merge('a', [candle(2), candle(3)])
    expect(cache.merge('a', [candle(1), candle(3, 9)]).map(value => [value.openTimeMillis, value.close.toNumber()]))
      .toEqual([[1, 1], [2, 1], [3, 9]])
    cache.merge('b', [candle(1)])
    cache.merge('a', [])
    cache.merge('c', [candle(1)])
    expect(cache.merge('a', []).length).toBe(3)
    expect(cache.merge('b', []).length).toBe(0)
  })
})

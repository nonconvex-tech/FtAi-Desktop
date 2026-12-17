import { describe, expect, it } from 'vitest'
import { createWatchlistFormat, watchlistPriceDigits } from '../src/client/lib/watchlist-format.ts'

// n 用真实的 Intl 数字格式，t 只回占位符的键。
const messages = {
  t: (key: string) => key,
  n: (value: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat('en-US', options).format(value),
} as unknown as Parameters<typeof createWatchlistFormat>[0]

describe('watchlist price digits', () => {
  it('shows ETF prices to three places and everything else to two', () => {
    expect([
      watchlistPriceDigits('510300.SH', 'etf'),
      watchlistPriceDigits('600519.SH', 'stock'),
      watchlistPriceDigits('000001.SH', 'index'),
      watchlistPriceDigits('600519.SH', undefined),
      watchlistPriceDigits('00700.HK', 'etf'),
    ]).toEqual([3, 2, 2, 2, 2])
  })

  it('pads trimmed upstream prices and rounds computed ones', () => {
    const etf = createWatchlistFormat(messages, 3)
    expect(etf.formatClose('2.32')).toBe('2.320')
    expect(etf.formatWatchlistValue('-0.037', 'price', true)).toBe('-0.037')
    expect(etf.formatWatchlistValue(4.068648, 'price')).toBe('4.069')
    // 非价格的 number 字段（每股收益、市盈率等）不跟品种位数。
    expect(etf.formatWatchlistValue('1.2345', 'number')).toBe('1.23')
    const stock = createWatchlistFormat(messages)
    expect(stock.formatWatchlistValue('1529.5', 'price')).toBe('1,529.50')
    expect(stock.formatClose('2.32', 3)).toBe('2.320')
  })
})

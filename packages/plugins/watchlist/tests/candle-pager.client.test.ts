import { afterEach, describe, expect, it, vi } from 'vitest'
import Decimal from 'decimal.js'
import type { CandlestickPage, StockCandlestick } from '@ftai/market-data'
import { createCandlePager, deepRangeYears, EARLIER_PAGE_RETRY_DELAY_MS, loadEarlierUntil, minuteInitialCandles } from '../src/client/lib/candle-pager.ts'
import { MARKETS } from '@ftai/market-data'

const MINUTE = 60_000
const candle = (openTimeMillis: number): StockCandlestick => ({
  openTimeMillis,
  closeTimeMillis: openTimeMillis + MINUTE,
  open: new Decimal(1), high: new Decimal(1), low: new Decimal(1), close: new Decimal(1),
  turnover: new Decimal(1), volume: new Decimal(1),
}) as StockCandlestick
const page = (times: number[], ended = false): CandlestickPage => ({ candles: times.map(candle), ended })
const times = (series: { kind: string; candles?: StockCandlestick[] } | null) => series?.candles?.map(value => value.openTimeMillis)
function setup() {
  const host = {
    loadPage: vi.fn<(symbol: string, interval: string, until: number, signal: AbortSignal) => Promise<CandlestickPage>>(),
    onLoadingChange: vi.fn(),
    dropZoom: vi.fn(),
  }
  return { host, pager: createCandlePager(host as Parameters<typeof createCandlePager>[0]) }
}
afterEach(() => { vi.useRealTimers() })

describe('K 线翻页', () => {
  it('轮询只接尾部并保留翻出来的历史；接不上时整段换成这一页、清翻过页的缩放', async () => {
    const { pager, host } = setup()
    pager.applyLatest('600519.SH', page([100, 200]), '1d', false)
    host.loadPage.mockResolvedValueOnce(page([10, 50]))
    expect(times(await pager.loadEarlier('A', '1d', false))).toEqual([10, 50, 100, 200])
    expect(host.loadPage).toHaveBeenCalledWith('A', '1d', 99, expect.any(AbortSignal))

    expect(times(pager.applyLatest('600519.SH', page([200, 300]), '1d', true) as never)).toEqual([10, 50, 100, 200, 300])
    expect(host.dropZoom).not.toHaveBeenCalled()
    // 休眠太久，最新一页与历史接不上。
    expect(times(pager.applyLatest('600519.SH', page([900, 1000]), '1d', true) as never)).toEqual([900, 1000])
    expect(host.dropZoom).toHaveBeenCalledWith('A', '1d')
  })

  it('同一时间只有一个往前翻页的请求；回来后才能再翻，到头后不再请求', async () => {
    const { pager, host } = setup()
    pager.applyLatest('600519.SH', page([100]), '1d', false)
    let resolve!: (value: CandlestickPage) => void
    host.loadPage.mockReturnValueOnce(new Promise(done => { resolve = done }))
    const first = pager.loadEarlier('A', '1d', false)
    expect(await pager.loadEarlier('A', '1d', false)).toBeNull()
    expect(host.loadPage).toHaveBeenCalledTimes(1)
    expect(host.onLoadingChange).toHaveBeenLastCalledWith(true)
    resolve(page([50], true))
    expect(times(await first)).toEqual([50, 100])
    expect(host.onLoadingChange).toHaveBeenLastCalledWith(false)
    expect(await pager.loadEarlier('A', '1d', false)).toBeNull()
    expect(host.loadPage).toHaveBeenCalledTimes(1)
  })

  it('失败后隔一段时间才在下一次到达左边界时重试', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    const { pager, host } = setup()
    pager.applyLatest('600519.SH', page([100]), '1d', false)
    host.loadPage.mockRejectedValueOnce(new Error('upstream'))
    expect(await pager.loadEarlier('A', '1d', false)).toBeNull()
    expect(host.onLoadingChange).toHaveBeenLastCalledWith(false)
    expect(pager.retryIn()).toBe(EARLIER_PAGE_RETRY_DELAY_MS)
    await pager.loadEarlier('A', '1d', false)
    expect(host.loadPage).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(EARLIER_PAGE_RETRY_DELAY_MS)
    expect(pager.retryIn()).toBe(0)
    host.loadPage.mockResolvedValueOnce(page([50]))
    expect(times(await pager.loadEarlier('A', '1d', false))).toEqual([50, 100])
  })

  it('取消后迟到的页不并入；只有翻过页的历史作废时才清缩放', async () => {
    const { pager, host } = setup()
    pager.applyLatest('600519.SH', page([100]), '1d', false)
    pager.reset()
    expect(host.dropZoom).not.toHaveBeenCalled()

    pager.applyLatest('600519.SH', page([100]), '1d', false)
    let resolve!: (value: CandlestickPage) => void
    host.loadPage.mockReturnValueOnce(new Promise(done => { resolve = done }))
    const late = pager.loadEarlier('A', '1d', false)
    const signal = host.loadPage.mock.calls[0]![3]
    pager.reset()
    expect(signal.aborted).toBe(true)
    resolve(page([50]))
    expect(await late).toBeNull()
    expect(host.dropZoom).not.toHaveBeenCalled()

    pager.applyLatest('600519.SH', page([100]), '1d', false)
    host.loadPage.mockResolvedValueOnce(page([50]))
    await pager.loadEarlier('A', '1d', false)
    pager.reset()
    expect(host.dropZoom).toHaveBeenCalledTimes(1)
    expect(host.dropZoom).toHaveBeenCalledWith('A', '1d')
  })

  it('分钟周期没缩放过时只补到初始窗口的 1.25 倍，缩放过才继续翻', async () => {
    const { pager, host } = setup()
    // A 股一天 240 个交易分钟：各分钟周期的初始根数
    expect(Object.fromEntries((['1m', '5m', '15m', '30m', '60m', '90m', '2h'] as const).map((interval) => [interval, minuteInitialCandles(interval, MARKETS.cn)])))
      .toEqual({ '1m': 240, '5m': 96, '15m': 112, '30m': 104, '60m': 80, '90m': 90, '2h': 80 })
    expect(minuteInitialCandles('1d', MARKETS.cn)).toBeUndefined()
    expect(minuteInitialCandles('intraday', MARKETS.cn)).toBeUndefined()
    expect(minuteInitialCandles('5m', null)).toBeUndefined()
    pager.applyLatest('600519.SH', page(Array.from({ length: 121 }, (_, index) => index * MINUTE)), '5m', false)
    expect(await pager.loadEarlier('A', '5m', false)).toBeNull()
    expect(host.loadPage).not.toHaveBeenCalled()
    host.loadPage.mockResolvedValueOnce(page([]))
    await pager.loadEarlier('A', '5m', true)
    expect(host.loadPage).toHaveBeenCalledTimes(1)

    const few = setup()
    few.pager.applyLatest('600519.SH', page(Array.from({ length: 120 }, (_, index) => index * MINUTE)), '5m', false)
    few.host.loadPage.mockResolvedValueOnce(page([]))
    await few.pager.loadEarlier('A', '5m', false)
    expect(few.host.loadPage).toHaveBeenCalledTimes(1)
  })
})

describe('长范围往前补页', () => {
  const DAY = 86_400_000
  const days = (from: number, count: number) => Array.from({ length: count }, (_, index) => (from + index) * DAY)

  it('只有近 3 年、近 5 年与全部的日、周、月 K 要补', () => {
    expect(deepRangeYears('1d', '3y')).toBe(3)
    expect(deepRangeYears('1w', 'all')).toBe(Infinity)
    expect(deepRangeYears('1d', '1y')).toBeUndefined()
    expect(deepRangeYears('15m', '5y')).toBeUndefined()
  })

  it('翻到覆盖范围起点为止；不足一整页说明已到头，不再请求', async () => {
    const loadPage = vi.fn<(until: number) => Promise<CandlestickPage>>()
      .mockResolvedValueOnce(page(days(2000, 500)))
      .mockResolvedValueOnce(page(days(1500, 500)))
    const latest = days(3000, 500).map(candle)
    const merged = await loadEarlierUntil(latest, 5, loadPage)
    // 最新一根（第 3499 天）往前 5 年约第 1660 天：第一页到第 2000 天还不够，第二页到第 1500 天停。
    expect(loadPage).toHaveBeenNthCalledWith(1, 3000 * DAY - 1)
    expect(loadPage).toHaveBeenCalledTimes(2)
    expect(merged).toHaveLength(1500)

    loadPage.mockClear()
    expect(await loadEarlierUntil(days(3000, 200).map(candle), Infinity, loadPage)).toHaveLength(200)
    expect(loadPage).not.toHaveBeenCalled()

    loadPage.mockResolvedValueOnce(page(days(2900, 100), true))
    expect(await loadEarlierUntil(latest, Infinity, loadPage)).toHaveLength(600)
    expect(loadPage).toHaveBeenCalledTimes(1)
  })
})

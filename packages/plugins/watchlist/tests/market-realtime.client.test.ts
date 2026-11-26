import { minuteCandleIndex, parseSecurityInfo, type SecurityInfo, type StockCandlestick, type StockIntradayPoint, type StockSeries, tradingMinuteOf } from '@ftai/market-data'
import { expect, test, vi } from 'vitest'
import Decimal from 'decimal.js'
import type { Context } from 'cordis'
import {
  applyQuoteToSecurityInfo,
  applyQuoteToSeries,
  applyQuoteToWatchlistItem,
  isRealtimeSymbol,
  quoteOrderBook,
  parseRealtimeQuote,
  type RealtimeQuote,
} from '../src/client/lib/realtime-quote.ts'
import { createQuoteSubscription } from '../src/client/services/quote-subscription.ts'
import type { WatchlistItem } from '../src/client/services/watchlist-api.ts'

/** 宿主的报价流：测试往里推批次，记下打开时带的代码、是否被停掉。 */
const hostStream = {
  opened: [] as unknown[],
  disposed: 0,
  push: (_batch: unknown[]) => {},
}
const watchMarketQuotes = createQuoteSubscription(async () => ({
  remote: {
    ftaiMarket: { quotes: (symbols: unknown) => { hostStream.opened.push(symbols); return (async function* () {})() } },
    $stream: ({ open }: { open: (signal: AbortSignal) => unknown }) => {
      open(new AbortController().signal)
      const frames: unknown[][] = []
      let wake: (() => void) | undefined
      let ended = false
      hostStream.push = (batch) => { frames.push(batch); wake?.() }
      return {
        dispose: async () => { hostStream.disposed += 1; ended = true; wake?.() },
        async *[Symbol.asyncIterator]() {
          while (!ended) {
            const batch = frames.shift()
            if (batch) yield { value: batch, accept: () => {} }
            else await new Promise<void>((resolve) => { wake = resolve })
          }
        },
      }
    },
  },
}) as unknown as Context, { warn: () => {} })

function rawQuote(overrides: Record<string, unknown> = {}) {
  return {
    type: 'quote',
    symbol: '600000.XSHG',
    ticker: '600000',
    exchange: 'sse',
    securityType: 'stock',
    time: 1_780_000_000_123,
    status: 'continuous',
    lastPrice: 12.34,
    preClosePrice: 12.1,
    change: 0.24,
    changePercent: 1.9834710744,
    openPrice: 12.2,
    highPrice: 12.5,
    lowPrice: 12.15,
    closePrice: 0,
    bids: [{ price: 12.33, volume: 1000 }, { price: 12.32, volume: 500 }],
    asks: [{ price: 12.34, volume: 800 }, { price: 12.35, volume: 200 }],
    tradeCount: 120,
    totalVolume: 123456,
    totalAmount: 1512345.67,
    ...overrides,
  }
}

function quote(overrides: Record<string, unknown> = {}): RealtimeQuote {
  const parsed = parseRealtimeQuote(rawQuote(overrides))
  if (!parsed) throw new Error('fixture should parse')
  return parsed
}

test('订阅报价：带着代码开流（行情源由宿主取），逐条解析、丢掉认不出的；代码为空时不订阅；停止后不再回调', async () => {
  const received: RealtimeQuote[][] = []
  expect(watchMarketQuotes([], (quotes) => received.push(quotes))).toBeTypeOf('function')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(hostStream.opened).toEqual([])

  const stop = watchMarketQuotes(['600000.SH'], (quotes) => received.push(quotes))
  await vi.waitFor(() => expect(hostStream.opened).toEqual([['600000.SH']]))
  hostStream.push([rawQuote(), { type: 'subscribed', symbols: [] }])
  await vi.waitFor(() => expect(received).toHaveLength(1))
  expect(received[0]?.map((quote) => quote.symbol)).toEqual(['600000.SH'])

  stop()
  expect(hostStream.disposed).toBe(1)
  hostStream.push([rawQuote()])
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(received).toHaveLength(1)
})

test('只有沪深六位代码可以订阅，北交所等代码留给拉取', () => {
  expect(isRealtimeSymbol('600000.SH')).toBe(true)
  expect(isRealtimeSymbol('000001.SZ')).toBe(true)
  expect(isRealtimeSymbol('920000.BJ')).toBe(false)
  expect(isRealtimeSymbol('00700.HK')).toBe(false)
})

test('报价换回自选代码形态，涨跌幅换成小数，0 视为缺失', () => {
  const parsed = quote({ openPrice: 0, totalAmount: 0 })
  expect(parsed.symbol).toBe('600000.SH')
  expect(parseRealtimeQuote(rawQuote({ symbol: '000001.XSHE' }))?.symbol).toBe('000001.SZ')
  expect(parsed.changeRate?.toString()).toBe('0.019834710744')
  expect(parsed.open).toBeNull()
  expect(parsed.turnover).toBeNull()
  expect(parsed.volume?.toString()).toBe('123456')
})

test('沪市指数的推送按手计量，换成与拉取接口一致的股；深市指数与沪市个股原样', () => {
  // 2026-11-05 11:09 上证指数：推送 344427834（手），接口 3.435e10（股）
  expect(quote({ symbol: '000001.XSHG', securityType: 'index', totalVolume: 344427834 }).volume?.toString()).toBe('34442783400')
  expect(quote({ symbol: '399001.XSHE', exchange: 'szse', securityType: 'index' }).volume?.toString()).toBe('123456')
  expect(quote({ securityType: 'stock' }).volume?.toString()).toBe('123456')
})

test('最新价或昨收缺失时不采信涨跌', () => {
  const parsed = quote({ lastPrice: 0, totalVolume: 0, totalAmount: 0 })
  expect(parsed.price).toBeNull()
  expect(parsed.change).toBeNull()
  expect(parsed.changeRate).toBeNull()
})

test('深市盘后定价的帧整条丢弃：没有最新价，量额和盘口都只属于盘后定价，不能盖掉全天成交', () => {
  // 2026-11-04 17:00 完美世界收到的帧：46000 股 × 收盘价 11.18 = 514280 元，全天实际成交 1.23 亿股
  expect(parseRealtimeQuote(rawQuote({
    symbol: '002624.XSHE',
    exchange: 'szse',
    status: 'closed',
    lastPrice: 0,
    preClosePrice: 10.66,
    change: -10.66,
    changePercent: -100,
    openPrice: 0,
    highPrice: 0,
    lowPrice: 0,
    tradeCount: 82,
    totalVolume: 46000,
    totalAmount: 514280,
    bids: [{ price: 11.18, volume: 20700 }, { price: 0, volume: 0 }],
    asks: [{ price: 11.18, volume: 0 }, { price: 0, volume: 0 }],
  }))).toBeNull()
})

test('集合竞价还没有成交：同样没有最新价，但盘口照常采用', () => {
  const parsed = quote({ status: 'preOpen', lastPrice: 0, totalVolume: 0, totalAmount: 0 })
  expect(parsed.price).toBeNull()
  expect(parsed.volume).toBeNull()
  expect(parsed.bids[0]?.price?.toString()).toBe('12.33')
})

test('非 quote 消息和无法识别市场的报价被丢弃', () => {
  expect(parseRealtimeQuote({ type: 'subscribed', symbols: [] })).toBeNull()
  expect(parseRealtimeQuote(rawQuote({ symbol: '600000.XBJS' }))).toBeNull()
  expect(parseRealtimeQuote(rawQuote({ time: 'now' }))).toBeNull()
})

test('自选行只覆盖报价带来的字段，缺失字段保留拉取值', () => {
  const item: WatchlistItem = {
    board: 'sh',
    change_rate: 0.01,
    close: '12.00',
    name: '浦发银行',
    pinned: false,
    symbol: '600000.SH',
    turnover: '999',
    turnover_rate: '0.002',
  }
  const next = applyQuoteToWatchlistItem(item, quote({ totalAmount: 0 }))
  expect(next.close).toBe('12.34')
  expect(next.change_rate).toBeCloseTo(0.019834710744)
  expect(next.turnover).toBe('999')
  expect(next.turnover_rate).toBe('0.002')
  expect(next.amplitude).toBe(new Decimal('12.5').minus('12.15').div('12.1').toString())
})

test('自选行按行情时间取新，叠加后记下报价时间', () => {
  const item: WatchlistItem = {
    board: 'sh',
    change_rate: 0.01,
    close: '12.00',
    name: '浦发银行',
    pinned: false,
    symbol: '600000.SH',
    ts_nanos: 1_780_000_000_200_000_000,
  }
  expect(applyQuoteToWatchlistItem(item, quote())).toBe(item)
  const next = applyQuoteToWatchlistItem({ ...item, ts_nanos: '1780000000000000000' }, quote())
  expect(next.close).toBe('12.34')
  expect(next.ts_nanos).toBe('1780000000123000000')
})

test('叠加报价保留标的类型：六宫格靠它判断指数、不画分时均价线', () => {
  const item: WatchlistItem = { board: 'sh', change_rate: 0.01, close: '12.00', name: '上证指数', pinned: false, symbol: '000001.SH', type: 'index' }
  expect(applyQuoteToWatchlistItem(item, quote()).type).toBe('index')
})

function securityDetail(updatedAtMillis: number): SecurityInfo {
  return parseSecurityInfo({
    type: 'stock',
    symbol: '600000.SH',
    symbol_id: '600000',
    symbol_name: '浦发银行',
    board: 'sh',
    ts_nanos: String(BigInt(updatedAtMillis) * 1_000_000n),
    close: '12.00',
    change: '-0.10',
    change_rate: '-0.0083',
    prev_close: '12.10',
    open: '12.20',
    high: '12.30',
    low: '11.90',
    limit_up: '13.31',
    limit_down: '10.89',
    avg: '12.05',
    volume: '1000',
    turnover: '12000',
    turnover_rate: '0.001',
    amplitude: '0.033',
    bid_ask_ratio: '0.1',
    change_rate_day5: null,
    change_rate_day10: null,
    change_rate_day20: null,
    change_rate_day60: null,
    change_rate_ytd: null,
    bvps: null,
    eps_ttm: null,
    pe_ttm: null,
    pb: null,
    ps_ttm: null,
    roe_ttm: null,
    market_cap: null,
    float_a_market_cap: null,
    shares: null,
    float_a_shares: null,
    introduction: null,
  })
}

test('详情叠加报价并按盘口重算委比委差', () => {
  const detail = securityDetail(1_780_000_000_000)
  const next = applyQuoteToSecurityInfo(detail, quote())
  expect(next.close?.toString()).toBe('12.34')
  expect(next.updatedAtMillis).toBe(1_780_000_000_123)
  expect(next.ts_nanos).toBe('1780000000123000000')
  const book = quoteOrderBook(quote())
  expect(book?.bids.map((level) => level.volume?.toNumber())).toEqual([1000, 500])
  // 买量 1500、卖量 1000：委差 500，委比 500 / 2500。
  expect(book?.orderDiff.toNumber()).toBe(500)
  expect(next.bid_ask_ratio?.toNumber()).toBe(0.2)
  expect(next.limit_up?.toString()).toBe('13.31')
})

test('比详情数据旧的报价不覆盖新拉到的数据', () => {
  const detail = securityDetail(1_780_000_000_200)
  expect(applyQuoteToSecurityInfo(detail, quote())).toBe(detail)
})

test('指数报价没有盘口时保留原盘口与委比', () => {
  const detail = securityDetail(1_780_000_000_000)
  const next = applyQuoteToSecurityInfo(detail, quote({ bids: [], asks: [] }))
  expect(quoteOrderBook(quote({ bids: [], asks: [] }))).toBeNull()
  expect(next.bid_ask_ratio?.toString()).toBe('0.1')
})

test('档位全 0 的报价不清空原盘口', () => {
  const detail = securityDetail(1_780_000_000_000)
  const zero = [{ price: 0, volume: 0 }, { price: 0, volume: 0 }]
  const next = applyQuoteToSecurityInfo(detail, quote({ bids: zero, asks: zero }))
  expect(quoteOrderBook(quote({ bids: zero, asks: zero }))).toBeNull()
  expect(next.close?.toString()).toBe('12.34')
})

test('档位有价但量全 0 时，五档、委比、委差一起沿用原值', () => {
  const detail = securityDetail(1_780_000_000_000)
  const empty = [{ price: 12.3, volume: 0 }, { price: 12.4, volume: 0 }]
  const next = applyQuoteToSecurityInfo(detail, quote({ bids: empty, asks: empty }))
  expect(quoteOrderBook(quote({ bids: empty, asks: empty }))).toBeNull()
  expect(next.bid_ask_ratio).toBe(detail.bid_ask_ratio)
})

// 2026-09-30（周三）上海 0 点；at() 给出当天上海时刻。
const DAY = Date.UTC(2026, 8, 29, 16)
const at = (hour: number, minute: number, seconds = 0) => DAY + ((hour * 60 + minute) * 60 + seconds) * 1000

test('报价按收盘时刻归入分钟 K：向上取整，集合竞价并入 9:30，午休并入 11:30，收盘后并入 15:00', () => {
  expect(tradingMinuteOf(at(14, 17, 59.31))).toEqual({ dayStartMillis: DAY, closeTimeMillis: at(14, 18), slot: 198 })
  expect(tradingMinuteOf(at(14, 18)).closeTimeMillis).toBe(at(14, 18))
  expect(tradingMinuteOf(at(9, 25, 3))).toMatchObject({ closeTimeMillis: at(9, 30), slot: 0 })
  expect(tradingMinuteOf(at(11, 30, 2))).toMatchObject({ closeTimeMillis: at(11, 30), slot: 120 })
  expect(tradingMinuteOf(at(13, 0, 30))).toMatchObject({ closeTimeMillis: at(13, 1), slot: 121 })
  expect(tradingMinuteOf(at(15, 0, 3))).toMatchObject({ closeTimeMillis: at(15, 0), slot: 240 })
})

test('分钟级 K 线分组与接口一致：9:30 集合竞价并入第一根，午后另起', () => {
  expect([0, 1, 2].map((slot) => minuteCandleIndex(slot, '1m'))).toEqual([0, 1, 2])
  // 5 分钟：9:30–9:35 为第一根（含集合竞价），9:36 起第二根。
  expect([0, 5, 6].map((slot) => minuteCandleIndex(slot, '5m'))).toEqual([0, 0, 1])
  // 60 分钟：10:30 收第一根，11:30 收第二根，13:01 起第三根。
  expect([60, 61, 120, 121].map((slot) => minuteCandleIndex(slot, '60m'))).toEqual([0, 1, 1, 2])
  expect([120, 121].map((slot) => minuteCandleIndex(slot, '2h'))).toEqual([0, 1])
  expect(minuteCandleIndex(100, '1d')).toBeNull()
})

function point(timeMillis: number, price: number, volume: number, turnover: number): StockIntradayPoint {
  return { timeMillis, price: new Decimal(price), volume: new Decimal(volume), turnover: new Decimal(turnover) }
}

function candle(openTimeMillis: number, closeTimeMillis: number, close: number, volume: number): StockCandlestick {
  return {
    openTimeMillis,
    closeTimeMillis,
    open: new Decimal(close),
    high: new Decimal(close).plus(0.1),
    low: new Decimal(close).minus(0.1),
    close: new Decimal(close),
    volume: new Decimal(volume),
    turnover: new Decimal(volume * 100 * close),
  }
}

function intraday(series: StockSeries): StockIntradayPoint[] {
  if (series.kind !== 'intraday') throw new Error('expected intraday')
  return series.points
}

function candles(series: StockSeries): StockCandlestick[] {
  if (series.kind !== 'candlesticks') throw new Error('expected candlesticks')
  return series.candles
}

test('分时：报价补出正在走的这一分钟，量额为当日累计减去更早各分钟', () => {
  const series: StockSeries = {
    kind: 'intraday',
    points: [point(at(15, 0) - 86_400_000, 12, 9000, 9e6), point(at(9, 30), 12.2, 2000, 1e6), point(at(14, 17), 12.3, 1000, 5e5)],
  }
  // 累计 400000 股 = 4000 手，当日更早两分钟共 3000 手。
  const opened = applyQuoteToSeries(series, 'intraday', quote({ time: at(14, 17, 30), totalVolume: 400_000, totalAmount: 2e6 }))
  expect(intraday(opened).map((item) => item.timeMillis)).toEqual([at(15, 0) - 86_400_000, at(9, 30), at(14, 17), at(14, 18)])
  expect(intraday(opened)[3]).toMatchObject({ timeMillis: at(14, 18) })
  expect(intraday(opened)[3]!.volume.toString()).toBe('1000')
  expect(intraday(opened)[3]!.turnover.toString()).toBe('500000')

  // 同一分钟的下一笔替换这一点，不再追加。
  const updated = applyQuoteToSeries(opened, 'intraday', quote({ time: at(14, 17, 50), lastPrice: 12.4, totalVolume: 420_000, totalAmount: 2.1e6 }))
  expect(intraday(updated)).toHaveLength(4)
  expect(intraday(updated)[3]!.price.toString()).toBe('12.4')
  expect(intraday(updated)[3]!.volume.toString()).toBe('1200')
})

test('分时：上一交易日的序列、比最后一点还旧的报价、没有价格的报价都不动', () => {
  const yesterday: StockSeries = { kind: 'intraday', points: [point(at(15, 0) - 86_400_000, 12, 9000, 9e6)] }
  expect(applyQuoteToSeries(yesterday, 'intraday', quote({ time: at(9, 30, 5) }))).toBe(yesterday)
  const today: StockSeries = { kind: 'intraday', points: [point(at(14, 18), 12.3, 1000, 5e5)] }
  expect(applyQuoteToSeries(today, 'intraday', quote({ time: at(14, 16, 30) }))).toBe(today)
  expect(applyQuoteToSeries(today, 'intraday', quote({ time: at(14, 18, 30), lastPrice: 0, totalVolume: 0 }))).toBe(today)
})

test('1 分钟 K：跨分钟新开一根并去掉最早一根，根数与接口一致', () => {
  const series: StockSeries = {
    kind: 'candlesticks',
    candles: [candle(at(14, 59) - 86_400_000, at(15, 0) - 86_400_000, 12, 800), candle(at(14, 15), at(14, 16), 12.2, 1000), candle(at(14, 16), at(14, 17), 12.3, 1500)],
  }
  const next = candles(applyQuoteToSeries(series, '1m', quote({ time: at(14, 17, 3), lastPrice: 12.35, totalVolume: 300_000 })))
  expect(next.map((item) => item.closeTimeMillis)).toEqual([at(14, 16), at(14, 17), at(14, 18)])
  expect(next[2]).toMatchObject({ openTimeMillis: at(14, 17) })
  expect([next[2]!.open, next[2]!.high, next[2]!.low, next[2]!.close].map(String)).toEqual(['12.35', '12.35', '12.35', '12.35'])
  // 累计 3000 手，当日更早两根共 2500 手。
  expect(next[2]!.volume.toString()).toBe('500')
})

test('5 分钟 K：同一根内只延长并更新收高低与量', () => {
  const series: StockSeries = {
    kind: 'candlesticks',
    candles: [candle(at(14, 10), at(14, 15), 12.2, 1000), candle(at(14, 15), at(14, 17), 12.3, 600)],
  }
  const next = candles(applyQuoteToSeries(series, '5m', quote({ time: at(14, 18, 20), lastPrice: 12.6, totalVolume: 180_000 })))
  expect(next).toHaveLength(2)
  expect(next[1]).toMatchObject({ openTimeMillis: at(14, 15), closeTimeMillis: at(14, 19) })
  expect([next[1]!.open, next[1]!.high, next[1]!.low, next[1]!.close].map(String)).toEqual(['12.3', '12.6', '12.2', '12.6'])
  expect(next[1]!.volume.toString()).toBe('800')
})

test('日 K 取当日累计量额；周 K 只更新价格，量额留给轮询', () => {
  const daily: StockSeries = { kind: 'candlesticks', candles: [candle(at(9, 30), at(14, 17), 12.3, 30_000)] }
  const nextDaily = candles(applyQuoteToSeries(daily, '1d', quote({ time: at(14, 17, 40), lastPrice: 12.45, highPrice: 12.5 })))[0]!
  expect(nextDaily.closeTimeMillis).toBe(at(14, 18))
  expect([nextDaily.high, nextDaily.low, nextDaily.close].map(String)).toEqual(['12.5', '12.15', '12.45'])
  expect(nextDaily.volume.toString()).toBe('1234.56')
  expect(nextDaily.turnover.toString()).toBe('1512345.67')

  const weekly: StockSeries = { kind: 'candlesticks', candles: [candle(at(9, 30) - 2 * 86_400_000, at(14, 17), 12.3, 90_000)] }
  const nextWeekly = candles(applyQuoteToSeries(weekly, '1w', quote({ time: at(14, 17, 40), lastPrice: 12.45 })))[0]!
  expect(nextWeekly.close.toString()).toBe('12.45')
  expect(nextWeekly.volume.toString()).toBe('90000')
})

test('后复权 K 线不接实时报价', () => {
  const daily: StockSeries = { kind: 'candlesticks', candles: [candle(at(9, 30), at(14, 17), 12.3, 30_000)] }
  expect(applyQuoteToSeries(daily, '1d', quote({ time: at(14, 17, 40), lastPrice: 12.45 }), 'Backward')).toBe(daily)
  expect(applyQuoteToSeries(daily, '1d', quote({ time: at(14, 17, 40), lastPrice: 12.45 }), 'None')).not.toBe(daily)
  expect(applyQuoteToSeries(daily, '1d', quote({ time: at(14, 17, 40), lastPrice: 12.45 }))).not.toBe(daily)
})

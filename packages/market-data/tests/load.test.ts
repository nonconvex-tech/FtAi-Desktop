/**
 * 行情接口的解析与加载。remote 与日志由调用方交进来，这里给一个桩：用例用 `respond` 给出宿主的作答，
 * 调用记在 `calls` 里（方法名与参数，最后一个参数是取消信号）。宿主那一侧的路径与参数校验见 @ftai/plugin-market 的测试。
 */
import { afterEach, test, expect, vi } from 'vitest'
import Decimal from 'decimal.js'
import {
  aggregateMinute5Candles,
  CANDLE_PAGE_LIMIT,
  createMarketData,
  mergeCandlesticks,
  isMinuteInterval,
  latestTradingDays,
  parseSecurityInfo,
  STOCK_TRADING_STATUSES,
  quoteDataTimeMillis,
  resolveChinaMarketStatus,
  StockMarketError,
  type FtaiMarketRemote,
} from '../src/index.ts'

const market = {
  calls: [] as Array<{ method: string; args: unknown[] }>,
  answer: (_method: string, _args: unknown[]): unknown => ({ ok: true, value: null }),
}
// 不答 then：remote 由 async 函数交出，带 then 的对象会被 await 当成 Promise
const remote = new Proxy({}, {
  get: (_target, method) => method === 'then' ? undefined : async (...args: unknown[]) => {
    market.calls.push({ method: String(method), args })
    return market.answer(String(method), args)
  },
}) as FtaiMarketRemote
const logger = { warn: vi.fn(), debug: vi.fn() }
const {
  loadCandlestickPage,
  loadDayIntraday,
  loadDividends,
  loadFinancialReports,
  loadIntradayIndicatorCandles,
  loadIntradayVolumeBase,
  loadMarketStatus,
  loadMultiDayIntradaySeries,
  loadRelatedSecurities,
  loadStockDescription,
  loadStockDetail,
  loadSecurityInfo,
  loadStockQuote,
  loadStockSeries,
} = createMarketData({ remote: async () => remote, logger })

afterEach(() => {
  market.calls = []
  logger.warn.mockClear()
  logger.debug.mockClear()
})

const ok = (value: unknown) => ({ ok: true, value })
const fail = (code: string, details: Record<string, unknown> = {}) => ({ ok: false, error: { code, message: code, details } })
/** 宿主转来的非 2xx。 */
const rejected = (status: number) => fail('ftai-market/rejected', { status })
function respond(answer: (method: string, args: unknown[]) => unknown): void {
  market.answer = answer
}
function respondWith(value: unknown): void {
  respond(() => ok(value))
}
const calls = () => market.calls
const lastCall = () => market.calls.at(-1)!

function quoteFixture(overrides: Record<string, unknown> = {}) {
  return {
    type: 'stock',
    ts_nanos: '1785389247000000000',
    symbol: '600519.SH',
    symbol_name: '贵州茅台',
    close: '1438.20',
    change: '12.40',
    change_rate: 0.0087,
    prev_close: '1425.80',
    open: '1426.00',
    high: '1445.00',
    low: '1420.00',
    volume: 230000000,
    turnover: '330000000000.12',
    ...overrides,
  }
}

function securityInfoFixture(overrides: Record<string, unknown> = {}) {
  return {
    type: 'stock',
    symbol: '600519.SH',
    symbol_id: '600519',
    symbol_name: '贵州茅台',
    board: 'sh',
    ts_nanos: '1785389247000000000',
    close: '1438.20',
    change: '12.40',
    change_rate: '0.0087',
    prev_close: '1425.80',
    open: '1426.00',
    high: '1445.00',
    low: '1420.00',
    limit_up: '1568.38',
    limit_down: '1283.22',
    avg: '1435.12',
    volume: '230000000',
    turnover: '330000000000.12',
    turnover_rate: '0.0123',
    amplitude: '0.0175',
    bid_ask_ratio: '0.42',
    change_rate_day5: '0.031',
    change_rate_day10: '0.052',
    change_rate_day20: '0.081',
    change_rate_day60: '0.112',
    change_rate_ytd: '0.204',
    bvps: '95.12',
    eps_ttm: '60.12',
    pe_ttm: '23.94',
    pb: '15.12',
    ps_ttm: '11.05',
    roe_ttm: '0.241',
    market_cap: '1800000000000.12',
    float_a_market_cap: '1750000000000.12',
    shares: '1256197800',
    float_a_shares: '1200000000',
    introduction: '公司简介',
    ...overrides,
  }
}

function minuteCandleFixture(day: number, minute: number, close: number) {
  const closeTimeMillis = Date.UTC(2026, 6, day, 1, minute)
  return {
    open: String(close),
    high: String(close + 1),
    low: String(close - 1),
    close: String(close),
    ts_millis_open: closeTimeMillis - 60_000,
    ts_millis: closeTimeMillis,
    turnover: '1000',
    volume: 100,
  }
}


test('Symbol 信息使用原始市场后缀并归一化 Decimal', async () => {
  respondWith(quoteFixture({ change_rate: 0.28 }))
  const controller = new AbortController()

  const quote = await loadStockQuote(
    { instrumentType: 'stock', symbol: '600519.SH' },
    controller.signal,
  )

  expect(lastCall()).toEqual({ method: 'security', args: ['600519.SH', controller.signal] })
  expect(quote?.price?.toString()).toBe('1438.2')
  expect(quote?.change.toString()).toBe('12.4')
  expect(quote?.changePercent.toString()).toBe('28')
  expect(quote?.turnover.toString()).toBe('330000000000.12')
  expect(quote?.updatedAtMillis).toBe(1785389247000)
})

test('详情信息严格解析全部字段并转换时间与 Decimal', async () => {
  respondWith(securityInfoFixture())
  const info = await loadSecurityInfo('A/B.BJ')
  expect(info?.symbol_id).toBe('600519')
  expect(info?.updatedAtMillis).toBe(1785389247000)
  expect(info?.turnover?.toString()).toBe('330000000000.12')
  expect(info?.change_rate?.toString()).toBe('0.0087')
  expect(() => parseSecurityInfo({ ...securityInfoFixture(), market_cap: 'not-a-number' })).toThrow()
  // ETF 等报价不支持的类型也照常解析，类型原样保留；缺类型仍报错
  expect(parseSecurityInfo(securityInfoFixture({ type: 'etf' })).type).toBe('etf')
  expect(() => parseSecurityInfo(securityInfoFixture({ type: null }))).toThrow(StockMarketError)
})

test('FTShare 股票实时详情：解析盘口、委差、量比、估值与股息率，缺的块按没有值处理', async () => {
  // 字段按 stock-detail 接口的响应结构构造（节选）
  const detail = {
    symbol: '600519.SH', name: '贵州茅台',
    top: { close: '1439', volume_ratio: 0.453650831521087 },
    more: { pe_static: 21.852113186655657, pe_dynamic: 20.927632014608335, dividend_yield_ttm: 0.03612316191799861, pb: 6.63 },
    bottom: {
      order_book: {
        asks: [1439.01, 1439.27, 1439.93, 1439.99, 1440, 1440.01].map((price, index) => ({ price: String(price), volume: index === 4 ? 5000 : 100 })),
        bids: [{ price: '1439', volume: 700 }, { price: '1438.5', volume: 100 }],
        up_limited: false, down_limited: false,
      },
    },
  }
  respondWith(detail)

  const parsed = await loadStockDetail('600519.SH')
  expect(lastCall().method).toBe('stockDetail')
  expect(lastCall().args[0]).toBe('600519.SH')
  expect(parsed?.bids.map((level) => level.volume?.toString())).toEqual(['700', '100'])
  expect(parsed?.asks[0]?.price?.toString()).toBe('1439.01')
  // 委差只算前五档：买 700 + 100，卖 100 × 4 + 5000，第六档不计
  expect(parsed?.orderDiff?.toString()).toBe('-4600')
  expect(parsed?.volumeRatio?.toString()).toBe('0.453650831521087')
  expect(parsed?.peStatic?.toString()).toBe('21.852113186655657')
  expect(parsed?.peDynamic?.toString()).toBe('20.927632014608335')
  expect(parsed?.dividendYieldTtm?.toString()).toBe('0.03612316191799861')

  // 各块为 null 或缺失（字段投影、没有盘口）时照常解析，数值为 null、档位为空
  respondWith({ symbol: '600519.SH', name: '贵州茅台', top: null, more: {}, bottom: null })
  expect(await loadStockDetail('600519.SH')).toEqual({
    bids: [], asks: [], orderDiff: null, volumeRatio: null, dividendYieldTtm: null, peStatic: null, peDynamic: null,
  })
  respondWith([])
  await expect(loadStockDetail('600519.SH')).rejects.toBeInstanceOf(StockMarketError)

  // FTShare 只覆盖 A 股股票：指数、ETF 回 404，视为没有这份资料；其他状态码仍抛错
  respond(() => rejected(404))
  expect(await loadStockDetail('000001.SH')).toBeNull()
  respond(() => rejected(500))
  await expect(loadStockDetail('000001.SH')).rejects.toBeInstanceOf(StockMarketError)
})

test('FTShare 股票基础信息：解析交易状态、行业与上市日期', async () => {
  const description = {
    symbol: '600519.SH', name: '贵州茅台', status: 'normal', listing_date: 20010827, roe_ttm: 0.3029,
    sectors: { concept: [], industry: { name_en: '白酒', name_zh: '白酒' }, region: { name_en: '', name_zh: '' } },
  }
  respondWith(description)
  const parsed = await loadStockDescription('600519.SH')
  expect(lastCall().method).toBe('stockDescription')
  expect(parsed).toEqual({ status: null, industry: '白酒', listingDate: '2001-08-27' })

  respondWith({ ...description, status: 'suspended', listing_date: null, sectors: { concept: [], industry: null } })
  expect(await loadStockDescription('600519.SH')).toEqual({ status: 'suspended', industry: null, listingDate: null })
  respondWith({ ...description, status: 'delisted' })
  expect((await loadStockDescription('600519.SH'))?.status).toBe('delisted')
  // 不认识的状态是协议变了，不当成正常交易
  respondWith({ ...description, status: 'halted' })
  await expect(loadStockDescription('600519.SH')).rejects.toBeInstanceOf(StockMarketError)

  respond(() => rejected(404))
  expect(await loadStockDescription('000001.SH')).toBeNull()
})

test('详情序列 null 可跳过并保留取消信号', async () => {
  respondWith(null)
  const controller = new AbortController()
  expect(await loadStockSeries('600519.SH', '1w', controller.signal)).toBeNull()
  expect(lastCall().args.at(-1)).toBe(controller.signal)
})

test('中国市场状态使用上海时区、交易日和行情日期', () => {
  const quoteTime = Date.UTC(2026, 6, 27, 2, 0); // 上海周一 10:00
  expect(resolveChinaMarketStatus(quoteTime, Date.UTC(2026, 6, 27, 0, 0))).toBe('preOpen')
  expect(resolveChinaMarketStatus(quoteTime, Date.UTC(2026, 6, 27, 2, 30))).toBe('trading')
  expect(resolveChinaMarketStatus(quoteTime, Date.UTC(2026, 6, 27, 4, 0))).toBe('lunchBreak')
  expect(resolveChinaMarketStatus(quoteTime, Date.UTC(2026, 6, 27, 5, 30))).toBe('trading')
  expect(resolveChinaMarketStatus(quoteTime, Date.UTC(2026, 6, 27, 7, 0))).toBe('closed')
  expect(resolveChinaMarketStatus(quoteTime, Date.UTC(2026, 6, 28, 2, 30))).toBe('closed')
  expect(resolveChinaMarketStatus(quoteTime, Date.UTC(2026, 7, 1, 2, 30))).toBe('closed')
})

test('数据时间在午休与收盘后收到时段终点', () => {
  // 2026-11-03 是上海周二；UTC 小时 + 8 为上海时刻
  expect(quoteDataTimeMillis(Date.UTC(2026, 10, 3, 8, 9, 57))).toBe(Date.UTC(2026, 10, 3, 7, 0)) // 16:09:57 → 15:00
  expect(quoteDataTimeMillis(Date.UTC(2026, 10, 3, 4, 12, 3))).toBe(Date.UTC(2026, 10, 3, 3, 30)) // 12:12:03 → 11:30
  expect(quoteDataTimeMillis(Date.UTC(2026, 10, 3, 15, 59))).toBe(Date.UTC(2026, 10, 3, 7, 0)) // 23:59 → 当天 15:00
  for (const kept of [
    Date.UTC(2026, 10, 3, 2, 15, 30), // 10:15:30 盘中
    Date.UTC(2026, 10, 3, 6, 59, 59), // 14:59:59 收盘前
    Date.UTC(2026, 10, 3, 0, 0), // 08:00 盘前
    Date.UTC(2026, 10, 7, 8, 0), // 周六 16:00
  ]) expect(quoteDataTimeMillis(kept)).toBe(kept)
})

test('指数信息复用统一标的接口并校验服务端类型', async () => {
  respondWith(quoteFixture({
    type: 'index',
    symbol: '000001.SH',
    symbol_name: '上证指数',
  }))

  const quote = await loadStockQuote({ instrumentType: 'index', symbol: '000001.SH' })
  expect(quote?.instrumentType).toBe('index')
  expect(quote?.name).toBe('上证指数')

  const mismatch = await loadStockQuote({ instrumentType: 'stock', symbol: '000001.SH' })
  expect(mismatch).toBe(null)
})

test('代码原样交给宿主，不转换后缀', async () => {
  respondWith(null)

  const quote = await loadStockQuote({ instrumentType: 'stock', symbol: 'A/B.BJ' })

  expect(quote).toBe(null)
  expect(lastCall().args[0]).toBe('A/B.BJ')
})

test('交易状态原样取服务端取值表，表外的值与缺字段时报错', async () => {
  for (const status of STOCK_TRADING_STATUSES) {
    respondWith({ status })
    expect(await loadMarketStatus()).toBe(status)
  }
  expect(lastCall().method).toBe('marketStatus')

  respondWith({ status: 'trading' })
  await expect(loadMarketStatus()).rejects.toBeInstanceOf(StockMarketError)
  respondWith({})
  await expect(loadMarketStatus()).rejects.toBeInstanceOf(StockMarketError)
})

test('只有 200 + null 返回无标的数据', async () => {
  respondWith(null)
  expect(await loadStockQuote({ instrumentType: 'stock', symbol: '000000.SZ' })).toBe(null)
  respond(() => rejected(500))
  await expect(loadStockQuote({ instrumentType: 'stock', symbol: '000000.SZ' })).rejects.toSatisfy((error) => error instanceof StockMarketError && error.status === 500)
})

test('分时数据按时间升序排列并以最后一条去重', async () => {
  respondWith([
    { price: '10.2', ts_millis: 3000, turnover: '300', volume: 30 },
    { price: '10.0', ts_millis: 1000, turnover: '100', volume: 10 },
    { price: '10.1', ts_millis: 3000, turnover: '200', volume: 20 },
  ])

  const series = await loadStockSeries('000001.SZ', 'intraday')

  expect(lastCall().method).toBe('intraday')
  expect(series.kind).toBe('intraday')
  if (series.kind !== 'intraday') return
  expect(series.points.map((point) => point.timeMillis)).toStrictEqual([1000, 3000])
  expect(series.points[1].price.toString()).toBe('10.1')
  expect(series.points.map((point) => point.volume.toString())).toEqual(['0.1', '0.2'])
})

test('K 线请求使用前复权、周期映射和固定数量', async () => {
  respondWith([{
    open: '10',
    close: '11',
    high: '12',
    low: '9',
    ts_millis_open: 1000,
    ts_millis: 2000,
    turnover: '1000.5',
    volume: 100,
  }])

  const series = await loadStockSeries('920000.BJ', '1w')

  expect(series.kind).toBe('candlesticks')
  expect(lastCall()).toEqual({ method: 'candlesticks', args: ['920000.BJ', { interval: 'Week', limit: 60, adjust: 'Forward' }, undefined] })
  if (series.kind === 'candlesticks') expect(series.candles[0]?.volume.toString()).toBe('1')
})

test('自选日 K 覆盖默认数量并固定使用 5 根', async () => {
  respondWith([])
  await loadStockSeries('600519.SH', '1d', undefined, { limit: 5 })
  expect(lastCall().args[1]).toMatchObject({ interval: 'Day', limit: 5 })
})

test('日 K 可显式请求未复权数据', async () => {
  respondWith([])
  await loadStockSeries('600519.SH', '1d', undefined, { limit: 250, adjust: 'None' })
  expect(lastCall().args[1]).toMatchObject({ adjust: 'None' })
})

test('K 线请求支持 since 与 until 时刻', async () => {
  respondWith([])
  await loadStockSeries('600519.SH', '1d', undefined, {
    limit: 10,
    sinceTsMillis: 1000,
    untilTsMillis: 2000,
  })
  expect(lastCall().args[1]).toMatchObject({ sinceTsMillis: 1000, untilTsMillis: 2000 })
})

test('分时指标一日模式保留前一交易日分钟 K 预热', async () => {
  respondWith([
    ...Array.from({ length: 25 }, (_, index) => minuteCandleFixture(20, 31 + index, 10 + index)),
    minuteCandleFixture(21, 31, 40),
    minuteCandleFixture(21, 32, 41),
  ])

  const candles = await loadIntradayIndicatorCandles('600519.SH', 1)

  expect(calls()).toHaveLength(1)
  expect(lastCall().args[1]).toEqual({ interval: 'Minute', limit: 500, adjust: 'None' })
  expect(candles).toHaveLength(27)
  expect(candles[0]!.close.toNumber()).toBe(10)
  expect(candles.at(-1)!.close.toNumber()).toBe(41)
})

test('分时指标多日模式翻页补齐前一交易日整天作预热', async () => {
  // 第一页满 500 根却只有展示的两日：前一交易日要再翻一页
  const fullPage = [
    ...Array.from({ length: 250 }, (_, index) => minuteCandleFixture(22, index, 10)),
    ...Array.from({ length: 250 }, (_, index) => minuteCandleFixture(23, index, 11)),
  ]
  respond((_method, args) => ((args[1] as { untilTsMillis?: number }).untilTsMillis !== undefined
    ? ok([minuteCandleFixture(20, 0, 8), minuteCandleFixture(21, 0, 9)])
    : ok(fullPage)))

  const candles = await loadIntradayIndicatorCandles('600519.SH', 2)

  expect(calls()).toHaveLength(2)
  expect(calls()[1]!.args[1]).toEqual({
    interval: 'Minute',
    limit: 500,
    adjust: 'None',
    untilTsMillis: Date.UTC(2026, 6, 22, 1, 0) - 1,
  })
  expect(candles[0]!.close.toNumber()).toBe(9)
  expect(candles).toHaveLength(501)
})

test('按交易日截取：跨日、页内跨日、停牌缺日与数据不足', () => {
  const at = (day: number, hour: number) => Date.UTC(2026, 6, day, hour - 8)
  // 7/24 停牌、7/25–26 周末没有数据，按实际有数据的日子数
  const times = [at(22, 15), at(23, 10), at(23, 15), at(27, 10), at(28, 10), at(28, 14)]
  expect(latestTradingDays(times, 2, (time) => time)).toEqual({ items: times.slice(3), complete: true })
  expect(latestTradingDays(times, 3, (time) => time)).toEqual({ items: times.slice(1), complete: true })
  // 上海 0 点前后（UTC 16 点）分属两日
  expect(latestTradingDays([Date.UTC(2026, 6, 22, 15, 59), Date.UTC(2026, 6, 22, 16, 0)], 1, (time) => time))
    .toEqual({ items: [Date.UTC(2026, 6, 22, 16, 0)], complete: true })
  expect(latestTradingDays(times, 10, (time) => time)).toEqual({ items: times, complete: false })
  expect(latestTradingDays([], 2, (time: number) => time)).toEqual({ items: [], complete: false })
})

test('多日分时按游标往前翻页取满 N 个交易日', async () => {
  // 上游的游标：返回 untilTsMillis 之前最近的 500 根。7/13–7/24 共 10 个交易日（周末无数据），7/20 停牌
  const tradingDays = [13, 14, 15, 16, 17, 21, 22, 23, 24]
  const all = tradingDays.flatMap((day) => Array.from({ length: 241 }, (_, index) => minuteCandleFixture(day, index, day)))
  respond((_method, args) => {
    const until = (args[1] as { untilTsMillis?: number }).untilTsMillis ?? Infinity
    return ok(all.filter((candle) => candle.ts_millis <= until).slice(-500))
  })

  const result = await loadMultiDayIntradaySeries('600519.SH', 5)

  expect(calls()).toHaveLength(3)
  expect(calls()[1]!.args[1]).toMatchObject({ limit: 500, untilTsMillis: all.at(-500)!.ts_millis - 1 })
  if (result?.kind !== 'intraday') throw new Error('expected intraday')
  // 页边界切开的 7/16 由下一页补齐；停牌日不占天数
  expect([...new Set(result.points.map((point) => point.price.toNumber()))]).toEqual([17, 21, 22, 23, 24])
  expect(result.points).toHaveLength(241 * 5)
})

test('多日分时数据不足 N 日时返回已有的全部', async () => {
  respondWith([minuteCandleFixture(27, 0, 11), minuteCandleFixture(28, 0, 12)])
  const result = await loadMultiDayIntradaySeries('600519.SH', 10)
  expect(calls()).toHaveLength(1)
  if (result?.kind !== 'intraday') throw new Error('expected intraday')
  expect(result.points.map((point) => point.price.toString())).toEqual(['11', '12'])
})

test('更长分钟 K 由 5 分钟 K 按交易时段聚合', async () => {
  const fiveMinuteCandle = (hour: number, minute: number, open: number, close: number) => ({
    close: String(close),
    high: String(Math.max(open, close) + 1),
    low: String(Math.min(open, close) - 1),
    open: String(open),
    turnover: '1000',
    volume: 100,
    ts_millis_open: Date.UTC(2026, 6, 28, hour - 8, minute),
    ts_millis: Date.UTC(2026, 6, 28, hour - 8, minute + 5),
  })
  respondWith([
    fiveMinuteCandle(9, 30, 10, 11),
    fiveMinuteCandle(9, 35, 11, 12),
    fiveMinuteCandle(9, 40, 12, 10),
    fiveMinuteCandle(13, 0, 20, 21),
  ])

  const result = await loadStockSeries('600519.SH', '15m', undefined, { limit: 60 })
  expect(lastCall().args[1]).toMatchObject({ interval: 'Minute5', limit: 180 })
  expect(result?.kind).toBe('candlesticks')
  if (result?.kind !== 'candlesticks') return
  expect(result.candles).toHaveLength(2)
  expect(result.candles[0]!.open.toNumber()).toBe(10)
  expect(result.candles[0]!.high.toNumber()).toBe(13)
  expect(result.candles[0]!.low.toNumber()).toBe(9)
  expect(result.candles[0]!.close.toNumber()).toBe(10)
  expect(result.candles[0]!.turnover.toNumber()).toBe(3000)
  expect(result.candles[0]!.volume.toNumber()).toBe(3)
  expect(result.candles[1]!.open.toNumber()).toBe(20)
})

test('序列 404 映射为空图表，其他错误继续抛出', async () => {
  const debug = logger.debug
  respond(() => rejected(404))
  const empty = await loadStockSeries('600519.SH', '1mo')
  expect(empty).toStrictEqual({ kind: 'candlesticks', candles: [] })
  expect(debug).toHaveBeenCalledWith(
    'request failed',
    expect.objectContaining({ request: 'candlesticks 600519.SH', status: 404 }),
  )
  respond(() => rejected(400))
  await expect(loadStockSeries('600519.SH', '1mo')).rejects.toSatisfy((error) => error instanceof StockMarketError && error.status === 400)
})

test('行情失败日志包含状态与错误类型', async () => {
  const warn = logger.warn

  respond(() => rejected(502))
  await expect(loadSecurityInfo('600519.SH')).rejects.toMatchObject({ status: 502 })

  respondWith({ type: 'stock' })
  await expect(loadStockQuote({ instrumentType: 'stock', symbol: '600519.SH' }))
    .rejects.toBeInstanceOf(StockMarketError)

  respond(() => fail('ftai-market/invalid-response'))
  await expect(loadSecurityInfo('600519.SH')).rejects.toBeInstanceOf(StockMarketError)

  expect(warn.mock.calls.map(([, payload]) => payload)).toEqual([
    { request: 'info 600519.SH', status: 502 },
    expect.objectContaining({ request: 'info 600519.SH', error: 'invalid_schema' }),
    expect.objectContaining({ request: 'info 600519.SH', error: 'ftai-market/invalid-response' }),
  ])
})

test('网关类状态码与不可达重试一次，成功则不记日志；404、400 不重试', async () => {
  const answers = [rejected(502), ok(null)]
  respond(() => answers.shift())
  expect(await loadSecurityInfo('600519.SH')).toBeNull()
  expect(calls()).toHaveLength(2)

  respond(() => fail('ftai-market/unreachable'))
  await expect(loadSecurityInfo('600519.SH')).rejects.toBeInstanceOf(StockMarketError)
  expect(calls()).toHaveLength(4)
  expect(logger.warn).toHaveBeenCalledTimes(1)

  respond(() => rejected(400))
  await expect(loadSecurityInfo('600519.SH')).rejects.toBeInstanceOf(StockMarketError)
  expect(calls()).toHaveLength(5)

  // 等重试期间取消，不再发第二次
  respond(() => rejected(503))
  const controller = new AbortController()
  const pending = loadSecurityInfo('600519.SH', controller.signal)
  await vi.waitUntil(() => calls().length === 6)
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(calls()).toHaveLength(6)
})

test('行情不可达时记录错误类型，主动取消不会记录', async () => {
  const warn = logger.warn
  respond(() => fail('ftai-market/unreachable'))

  await expect(loadSecurityInfo('600519.SH')).rejects.toBeInstanceOf(StockMarketError)
  expect(warn).toHaveBeenCalledWith(
    'request failed',
    expect.objectContaining({ request: 'info 600519.SH', error: 'ftai-market/unreachable' }),
  )

  // 已取消的读取不再进入宿主，也不新增失败日志。
  const controller = new AbortController()
  controller.abort()
  // 已取消的读取不会再进入 remote；返回调用方自己的取消原因，也不增加失败日志。
  const callsBeforeAbort = market.calls.length
  await expect(loadSecurityInfo('600519.SH', controller.signal)).rejects.toBe(controller.signal.reason)
  expect(market.calls).toHaveLength(callsBeforeAbort)
  expect(warn).toHaveBeenCalledTimes(1)
})

test('财报按报告期降序，404 归一为空，非法条目整批抛错', async () => {
  respondWith([
    { reporting_period: '2024-12-31', revenue: '164699000000', net_profit: '44508000000', eps: '2.08', bvps: '12.5', current_ratio: null },
    { reporting_period: '2025-03-31', revenue: '33709000000', net_profit: 14096000000, eps: null },
  ])

  const reports = await loadFinancialReports('000001.SZ')
  expect(lastCall().method).toBe('securityList')
  expect(lastCall().args.slice(0, 2)).toEqual(['000001.SZ', 'financial-reports'])
  expect(reports.map((report) => report.reporting_period)).toEqual(['2025-03-31', '2024-12-31'])
  expect(reports[0]?.eps).toBeNull()
  expect(reports[1]?.bvps).toBe('12.5')
  respond(() => rejected(404))
  expect(await loadFinancialReports('000001')).toEqual([])
  respondWith([{ reporting_period: '2024-12-31', revenue: 'abc', net_profit: null, eps: null }])
  await expect(loadFinancialReports('000001.SZ')).rejects.toBeInstanceOf(StockMarketError)

  respondWith([{ reporting_period: '2024-12-31', revenue: '1', net_profit: '1', eps: '1', bvps: 'abc' }])
  await expect(loadFinancialReports('000001.SZ')).rejects.toBeInstanceOf(StockMarketError)
})

test('分红按报告期降序，null 归一为空，缺字段整批抛错', async () => {
  respondWith([
    { reporting_period: '2023-12-31', description: '10派7.19元', ex_dividend_date: '2024-06-14', ann_url: 'https://example.com/a.pdf' },
    { reporting_period: '2024-12-31', description: '10派6.08元', ex_dividend_date: null, ann_url: null },
  ])

  const dividends = await loadDividends('000001.SZ')
  expect(lastCall().args.slice(0, 2)).toEqual(['000001.SZ', 'dividends'])
  expect(dividends.map((item) => item.reporting_period)).toEqual(['2024-12-31', '2023-12-31'])
  expect(dividends[0]?.ex_dividend_date).toBeNull()

  respondWith(null)
  expect(await loadDividends('000001.SZ')).toEqual([])
  respondWith([{ reporting_period: '2024-12-31', description: 1 }])
  await expect(loadDividends('000001.SZ')).rejects.toBeInstanceOf(StockMarketError)
})

test('相关股票沿用自选行编码，404 归一为空，非法涨幅整批抛错', async () => {
  respondWith([
    { symbol: '600000.SH', symbol_id: '600000', name: '浦发银行', close: '13.52', change_rate: -0.0022 },
    { symbol: '601166.SH', symbol_id: '601166', name: null, close: null, change_rate: null },
  ])

  const related = await loadRelatedSecurities('000001.SZ')
  expect(lastCall().args.slice(0, 2)).toEqual(['000001.SZ', 'related'])
  expect(related).toHaveLength(2)
  expect(related[0]?.change_rate).toBe(-0.0022)
  expect(related[1]?.name).toBeNull()
  respond(() => rejected(404))
  expect(await loadRelatedSecurities('000001.SZ')).toEqual([])
  respondWith([{ symbol: '600000.SH', symbol_id: '600000', name: '浦发银行', close: '13.52', change_rate: '-0.0022' }])
  await expect(loadRelatedSecurities('000001.SZ')).rejects.toBeInstanceOf(StockMarketError)
})


test('分钟级周期按请求的 K 线单位判断，2 小时 K 也算分钟级', () => {
  expect((['1m', '5m', '15m', '30m', '60m', '90m', '2h'] as const).every(isMinuteInterval)).toBe(true)
  expect((['intraday', '1d', '1w', '1mo'] as const).some(isMinuteInterval)).toBe(false)
})

test('取消传入 remote 等待，等待返回后不再补发已取消的行情请求', async () => {
  const controller = new AbortController()
  let resolve!: (value: typeof remote) => void
  const waiting = new Promise<typeof remote>(yes => { resolve = yes })
  const ready = vi.fn(() => waiting), call = vi.fn()
  const local = createMarketData({ remote: ready, logger })
  const request = local.loadMarketStatus(controller.signal)
  controller.abort()
  resolve({ marketStatus: call } as unknown as typeof remote)
  await expect(request).rejects.toBe(controller.signal.reason)
  expect(ready).toHaveBeenCalledWith(controller.signal)
  expect(call).not.toHaveBeenCalled()
})
test('调用前已取消时不进入 remote 等待', async () => {
  const controller = new AbortController(); controller.abort()
  const ready = vi.fn(async () => remote)
  const local = createMarketData({ remote: ready, logger })
  await expect(local.loadMarketStatus(controller.signal)).rejects.toBe(controller.signal.reason)
  expect(ready).not.toHaveBeenCalled()
})

test('调用期间取消仍保留 remote 自己抛出的取消错误，不记失败日志', async () => {
 const controller = new AbortController(), reason = new Error('remote aborted')
 const local = createMarketData({ remote: async () => ({ marketStatus: async () => { controller.abort(); throw reason } }) as unknown as FtaiMarketRemote, logger })
 await expect(local.loadMarketStatus(controller.signal)).rejects.toBe(reason)
 expect(logger.warn).not.toHaveBeenCalled()
})

const rawCandle = (openMillis: number, close = 10) => ({
  open: '10',
  close: String(close),
  high: '12',
  low: '9',
  ts_millis_open: openMillis,
  ts_millis: openMillis + 1,
  turnover: '1000',
  volume: 100,
})

test('K 线翻页按游标请求一整页原始 K 线，不足一页记为到头', async () => {
  respondWith([rawCandle(3000), rawCandle(1000)])
  const page = await loadCandlestickPage('600519.SH', '60m', { untilTsMillis: 4999 })
  // 60 分钟按 5 分钟 K 翻页，页长固定为上游上限，不乘聚合倍数
  expect(lastCall().args[1]).toEqual({ interval: 'Minute5', limit: CANDLE_PAGE_LIMIT, adjust: 'Forward', untilTsMillis: 4999 })
  expect(page.candles.map((candle) => candle.openTimeMillis)).toStrictEqual([1000, 3000])
  expect(page.ended).toBe(true)

  respondWith(Array.from({ length: CANDLE_PAGE_LIMIT }, (_, index) => rawCandle(index * 1000)))
  const latest = await loadCandlestickPage('600519.SH', '1d', { adjust: 'None' })
  expect(lastCall().args[1]).toEqual({ interval: 'Day', limit: CANDLE_PAGE_LIMIT, adjust: 'None' })
  expect(latest.ended).toBe(false)

  respond(() => rejected(404))
  expect(await loadCandlestickPage('600519.SH', '1d')).toStrictEqual({ candles: [], ended: true })
  respondWith(null)
  expect(await loadCandlestickPage('600519.SH', '1d')).toStrictEqual({ candles: [], ended: true })
})

test('合并 K 线按开盘时刻去重，同一时刻取较新一段；跨页的 5 分钟 K 整体聚合成一根', async () => {
  respondWith([rawCandle(1000), rawCandle(2000, 10)])
  const older = (await loadCandlestickPage('600519.SH', '1d')).candles
  respondWith([rawCandle(2000, 11), rawCandle(3000)])
  const newer = (await loadCandlestickPage('600519.SH', '1d')).candles
  const merged = mergeCandlesticks(older, newer)
  expect(merged.map((candle) => candle.openTimeMillis)).toStrictEqual([1000, 2000, 3000])
  expect(merged[1]!.close.toNumber()).toBe(11)

  // 9:30–9:40 三根 5 分钟 K 属于同一根 15 分钟 K，分在两页也只聚合出一根
  const at = (minute: number) => Date.UTC(2026, 6, 28, 1, 30 + minute)
  respondWith([rawCandle(at(0))])
  const first = (await loadCandlestickPage('600519.SH', '15m')).candles
  respondWith([rawCandle(at(5)), rawCandle(at(10))])
  const second = (await loadCandlestickPage('600519.SH', '15m')).candles
  const aggregated = aggregateMinute5Candles(mergeCandlesticks(first, second), '15m')
  expect(aggregated).toHaveLength(1)
  expect(aggregated[0]!.volume.toNumber()).toBe(3)
})

test('按日取分时以当天 15:01 为游标取一整页不复权的 1 分钟 K，只留那一天的，前一交易日给昨收与指标预热', async () => {
  // 上海时间的一根 1 分钟 K：收盘于 hour:minute
  const at = (day: number, hour: number, minute: number) => Date.UTC(2024, 4, day, hour - 8, minute)
  const minute = (day: number, hour: number, minuteOfHour: number, close = 10) => ({
    ...rawCandle(at(day, hour, minuteOfHour) - 60_000, close),
    ts_millis: at(day, hour, minuteOfHour),
  })
  // 2024-05-06 的两根；前一交易日（04-30）两根；更早一天（04-29）一根不进预热
  respondWith([minute(6, 15, 0, 11), minute(0, 15, 0, 9), minute(-1, 15, 0, 7), minute(0, 14, 59, 8), minute(6, 9, 31)])
  const day = await loadDayIntraday('600519.SH', at(6, 15, 0))
  expect(lastCall().args[1]).toEqual({ interval: 'Minute', limit: CANDLE_PAGE_LIMIT, adjust: 'None', untilTsMillis: at(6, 15, 1) })
  expect(day.points.map((point) => point.timeMillis)).toStrictEqual([at(6, 9, 31), at(6, 15, 0)])
  expect(day.points.map((point) => point.price.toNumber())).toStrictEqual([10, 11])
  expect(day.previousClose?.toNumber()).toBe(9)
  expect(day.indicatorCandles.map((candle) => candle.closeTimeMillis))
    .toStrictEqual([at(0, 14, 59), at(0, 15, 0), at(6, 9, 31), at(6, 15, 0)])

  // 早于上游 1 分钟数据的日子：游标之前只有别的日子，过滤后为空；404 也是空
  const empty = { points: [], previousClose: null, indicatorCandles: [] }
  respondWith([minute(6, 15, 0)])
  expect(await loadDayIntraday('600519.SH', Date.UTC(2021, 5, 1, 7))).toStrictEqual(empty)
  respond(() => rejected(404))
  expect(await loadDayIntraday('600519.SH', at(6, 15, 0))).toStrictEqual(empty)
})

test('量比基准可以截至历史某一天', async () => {
  respondWith([])
  await loadIntradayVolumeBase('600519.SH', 6, undefined, 1234)
  expect(lastCall().args[1]).toEqual({ interval: 'Minute5', limit: 500, adjust: 'None', untilTsMillis: 1234 })
})

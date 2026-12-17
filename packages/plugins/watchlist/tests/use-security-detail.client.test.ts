// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Decimal from 'decimal.js'
import { MARKETS, parseSecurityInfo, type SecurityDetail, type SecurityInfo, type SecurityProfile } from '@ftai/market-data'
import type { RealtimeQuote } from '../src/client/lib/realtime-quote.ts'
import { useSecurity, EnvironmentContext, type Environment } from '../src/client/react/context.tsx'
const market = { loadSecurityInfo: vi.fn(), loadSecurityDetail: vi.fn(), loadSecurityProfile: vi.fn() }
const views: { render(): Promise<void>; dispose(): Promise<void> }[] = []
afterEach(async () => { for (const view of views.splice(0)) await view.dispose() })
async function renderSecurity(symbol: () => string) {
  ;(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
  let runtime = {account:'A',generation:1,connected:true,quotes:{},pollTick:0}
  const listeners = new Set<() => void>()
  const environment = { runtime: { getSnapshot: () => runtime, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) } }, data: market } as unknown as Environment
  const el = document.createElement('div'); document.body.append(el); const root = createRoot(el)
  let latest: ReturnType<typeof useSecurity>, disposed = false
  function Consumer({symbol}: {symbol: string}) { latest = useSecurity(symbol); return null }
  const view = {
    get info() { return latest.info }, get detail() { return latest.detail }, get description() { return latest.description },
    async retryInfo() { await act(async () => latest.retryInfo()) },
    async retryDescription() { await act(async () => latest.retryDescription()) },
    async poll() { await act(async () => { runtime = {...runtime, pollTick: runtime.pollTick + 1}; for (const listener of listeners) listener() }) },
    quote(quote: RealtimeQuote) { runtime = {...runtime, quotes:{[quote.symbol]:quote}}; for (const listener of listeners) listener() },
    async render() { if (!disposed) await act(async () => root.render(h(EnvironmentContext.Provider,{value:environment},h(Consumer,{symbol:symbol()})))) },
    async dispose() { if (disposed) return; disposed = true; await act(async () => root.unmount()); el.remove() },
  }
  views.push(view); await view.render(); return view
}
const NUMERIC_FIELDS = [
  'change', 'change_rate', 'prev_close', 'open', 'high', 'low', 'limit_up', 'limit_down', 'avg', 'volume', 'turnover',
  'turnover_rate', 'amplitude', 'bid_ask_ratio', 'change_rate_day5', 'change_rate_day10', 'change_rate_day20',
  'change_rate_day60', 'change_rate_ytd', 'bvps', 'eps_ttm', 'pe_ttm', 'pb', 'ps_ttm', 'roe_ttm', 'market_cap',
  'float_a_market_cap', 'shares', 'float_a_shares',
]

function securityInfo(symbol: string, close: string, updatedAtMillis = 1_780_000_000_000): SecurityInfo {
  return parseSecurityInfo({
    ...Object.fromEntries(NUMERIC_FIELDS.map((key) => [key, null])),
    type: 'stock',
    market: 'cn',
    capabilities: {
      intraday: true,
      candlestick_intervals: ['Minute', 'Minute5', 'Day', 'Week', 'Month'],
      order_book_levels: 5,
      valuation: true,
      profile: true,
      financial_reports: true,
      dividends: true,
      related: true,
    },
    symbol,
    symbol_id: symbol,
    symbol_name: symbol,
    board: null,
    ts_nanos: String(BigInt(updatedAtMillis) * 1_000_000n),
    close,
    introduction: null,
  })
}

function securityDetail(): SecurityDetail {
  return {
    bids: [{ price: new Decimal('12.00'), volume: new Decimal(100) }],
    asks: [{ price: new Decimal('12.01'), volume: new Decimal(100) }],
    orderDiff: new Decimal(0),
    volumeRatio: new Decimal('0.8'),
    dividendYieldTtm: null,
    peStatic: null,
    peDynamic: null,
  }
}

function securityProfile(industry: string): SecurityProfile {
  return { status: null, industry, marginable: null, listingDate: null }
}

function quote(symbol: string, timeMillis: number): RealtimeQuote {
  return {
    symbol,
    market: MARKETS.cn,
    timeMillis,
    price: new Decimal('12.34'),
    prevClose: null,
    change: null,
    changeRate: null,
    open: null,
    high: null,
    low: null,
    volume: null,
    turnover: null,
    bids: [{ price: new Decimal('12.33'), volume: new Decimal(300) }],
    asks: [{ price: new Decimal('12.34'), volume: new Decimal(100) }],
  }
}

/** 手动兑现的请求：按测试需要的先后顺序让两段请求返回。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

async function flush() { for (const view of views) await view.render() }

beforeEach(() => {
  vi.clearAllMocks()
})

test('基础行情先到先显示，实时详情与基础信息各自到达后再补上', async () => {
  const info = deferred<SecurityInfo | null>()
  const detail = deferred<SecurityDetail | null>()
  const description = deferred<SecurityProfile | null>()
  market.loadSecurityInfo.mockReturnValue(info.promise)
  market.loadSecurityDetail.mockReturnValue(detail.promise)
  market.loadSecurityProfile.mockReturnValue(description.promise)
  const state = await renderSecurity(() => '600000.SH')
  expect(state.info.status).toBe('loading')
  expect(state.detail.status).toBe('loading')

  info.resolve(securityInfo('600000.SH', '12.00'))
  await flush()
  expect(state.info.data?.close?.toString()).toBe('12')
  expect(state.detail.status).toBe('loading')
  expect(state.description.status).toBe('loading')

  description.resolve(securityProfile('银行'))
  await flush()
  expect(state.description.data?.industry).toBe('银行')
  expect(state.detail.status).toBe('loading')

  detail.resolve(securityDetail())
  await flush()
  expect(state.detail.data?.volumeRatio?.toString()).toBe('0.8')
  await state.dispose()
})

test('指数等没有 FTShare 资料的标的：两块按没有数据处理', async () => {
  market.loadSecurityInfo.mockResolvedValue(securityInfo('000001.SH', '3000'))
  market.loadSecurityDetail.mockResolvedValue(null)
  market.loadSecurityProfile.mockResolvedValue(null)
  const state = await renderSecurity(() => '000001.SH')
  await flush()
  expect(state.detail).toEqual({ status: 'empty' })
  expect(state.description).toEqual({ status: 'empty' })
  await state.dispose()
})

test('换标的后旧标的的迟到结果不写回', async () => {
  const oldInfo = deferred<SecurityInfo | null>()
  const oldDescription = deferred<SecurityProfile | null>()
  market.loadSecurityInfo.mockReturnValueOnce(oldInfo.promise).mockResolvedValueOnce(securityInfo('600036.SH', '40.00'))
  market.loadSecurityDetail.mockResolvedValue(securityDetail())
  market.loadSecurityProfile.mockReturnValueOnce(oldDescription.promise).mockResolvedValueOnce(securityProfile('银行'))
  let symbol = '600000.SH'
  const state = await renderSecurity(() => symbol)

  symbol = '600036.SH'
  await flush()
  expect(market.loadSecurityProfile.mock.calls[0]![1].aborted).toBe(true)
  oldInfo.resolve(securityInfo('600000.SH', '12.00'))
  oldDescription.resolve(securityProfile('旧行业'))
  await flush()
  expect(state.info.data?.symbol).toBe('600036.SH')
  expect(state.description.data?.industry).toBe('银行')
  await state.dispose()
})

test('基础信息失败只影响它自己，重试只重发基础信息', async () => {
  market.loadSecurityInfo.mockResolvedValue(securityInfo('600000.SH', '12.00'))
  market.loadSecurityDetail.mockResolvedValue(securityDetail())
  market.loadSecurityProfile.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(securityProfile('银行'))
  const state = await renderSecurity(() => '600000.SH')
  await flush()
  expect(state.info.status).toBe('ready')
  expect(state.detail.status).toBe('ready')
  expect(state.description.status).toBe('error')

  await state.retryDescription()
  await flush()
  expect(state.description.data?.industry).toBe('银行')
  expect(market.loadSecurityInfo).toHaveBeenCalledTimes(1)
  expect(market.loadSecurityDetail).toHaveBeenCalledTimes(1)
  await state.dispose()
})

test('实时报价叠加到基础行情与盘口，比拉到的标的信息旧的报价不替换盘口', async () => {
  market.loadSecurityInfo.mockResolvedValue(securityInfo('600000.SH', '12.00', 1_780_000_000_500))
  market.loadSecurityDetail.mockResolvedValue(securityDetail())
  market.loadSecurityProfile.mockResolvedValue(securityProfile('银行'))
  const state = await renderSecurity(() => '600000.SH')
  await flush()

  // 断线前缓存的最后一笔比拉到的数据旧：基础行情与盘口都不动。
  state.quote(quote('600000.SH', 1_780_000_000_200))
  await flush()
  expect(state.info.data?.close?.toString()).toBe('12')
  expect(state.detail.data?.bids[0]?.volume?.toNumber()).toBe(100)

  state.quote(quote('600000.SH', 1_780_000_000_900))
  await flush()
  expect(state.info.data?.close?.toString()).toBe('12.34')
  expect(state.detail.data?.bids[0]?.volume?.toNumber()).toBe(300)
  expect(state.detail.data?.orderDiff?.toNumber()).toBe(200)
  // 报价不带的字段沿用拉取值
  expect(state.detail.data?.volumeRatio?.toString()).toBe('0.8')
  await state.dispose()
})

test('股票实时详情失败时，实时报价仍可兜底显示五档与委差，后续轮询可自愈补齐扩展字段', async () => {
  market.loadSecurityInfo.mockResolvedValue(securityInfo('600000.SH', '12.00', 1_780_000_000_500))
  market.loadSecurityDetail
    .mockRejectedValueOnce(new Error('502'))
    .mockResolvedValueOnce(securityDetail())
  market.loadSecurityProfile.mockResolvedValue(securityProfile('银行'))
  const state = await renderSecurity(() => '600000.SH')
  await flush()
  expect(state.detail).toEqual({ status: 'error' })

  // 比基础行情旧的报价不兜底盘口
  state.quote(quote('600000.SH', 1_780_000_000_200))
  await flush()
  expect(state.detail).toEqual({ status: 'error' })

  // 新的实时报价直接兜底展示五档与委差，扩展字段保持 null
  state.quote(quote('600000.SH', 1_780_000_000_900))
  await flush()
  expect(state.detail.status).toBe('ready')
  expect(state.detail.data?.bids[0]?.volume?.toNumber()).toBe(300)
  expect(state.detail.data?.orderDiff?.toNumber()).toBe(200)
  expect(state.detail.data?.volumeRatio).toBeNull()

  // 下一轮轮询自动重拉股票详情，恢复后补齐量比并继续保留实时五档
  await state.poll()
  await flush()
  expect(state.detail.status).toBe('ready')
  expect(state.detail.data?.volumeRatio?.toString()).toBe('0.8')
  expect(state.detail.data?.bids[0]?.volume?.toNumber()).toBe(300)
  await state.dispose()
})

test('重试基础行情时一并重拉失败的股票详情，但不重复请求已就绪的详情', async () => {
  market.loadSecurityInfo
    .mockRejectedValueOnce(new Error('502'))
    .mockResolvedValueOnce(securityInfo('600000.SH', '12.00'))
  market.loadSecurityDetail
    .mockRejectedValueOnce(new Error('502'))
    .mockResolvedValueOnce(securityDetail())
  market.loadSecurityProfile.mockResolvedValue(securityProfile('银行'))
  const state = await renderSecurity(() => '600000.SH')
  await flush()
  expect(state.info.status).toBe('error')
  expect(state.detail.status).toBe('error')

  await state.retryInfo()
  await flush()
  expect(state.info.status).toBe('ready')
  expect(state.detail.status).toBe('ready')
  expect(state.detail.data?.volumeRatio?.toString()).toBe('0.8')

  // 详情已就绪后再触发 retryInfo，不重复拉取详情
  await state.retryInfo()
  await flush()
  expect(market.loadSecurityDetail).toHaveBeenCalledTimes(2)
  await state.dispose()
})

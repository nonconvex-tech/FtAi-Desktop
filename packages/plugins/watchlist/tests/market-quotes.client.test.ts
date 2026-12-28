// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Decimal from 'decimal.js'
import {
  MARKETS,
  parseSecurityInfo,
  type MarketId,
  type SecurityInfo,
} from '@ftai/market-data'
import type { RealtimeQuote } from '../src/client/lib/realtime-quote.ts'
import { EnvironmentContext, type Environment } from '../src/client/react/context.tsx'
import {
  MARKET_QUOTES_FLUSH_MS,
  useMarketQuotes,
  type MarketQuotes,
  type MarketQuotesOptions,
} from '../src/client/react/use-market-quotes.ts'

const NUMERIC_FIELDS = [
  'change', 'change_rate', 'prev_close', 'open', 'high', 'low', 'limit_up', 'limit_down', 'avg', 'volume', 'turnover',
  'turnover_rate', 'amplitude', 'bid_ask_ratio', 'change_rate_day5', 'change_rate_day10', 'change_rate_day20',
  'change_rate_day60', 'change_rate_ytd', 'bvps', 'eps_ttm', 'pe_ttm', 'pb', 'ps_ttm', 'roe_ttm', 'market_cap',
  'float_a_market_cap', 'shares', 'float_a_shares',
]

function securityInfo(symbol: string, close: string, updatedAtMillis = 1_780_000_000_000): SecurityInfo {
  return parseSecurityInfo({
    ...Object.fromEntries(NUMERIC_FIELDS.map((key) => [key, null])),
    type: 'index',
    market: 'cn',
    capabilities: {
      intraday: true,
      candlestick_intervals: ['Minute'],
      order_book_levels: 0,
      valuation: false,
      profile: false,
      financial_reports: false,
      dividends: false,
      related: false,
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

function liveQuote(symbol: string, price: number, timeMillis: number): RealtimeQuote {
  return {
    symbol,
    market: MARKETS.cn,
    timeMillis,
    price: new Decimal(price),
    prevClose: null,
    change: null,
    changeRate: null,
    open: null,
    high: null,
    low: null,
    volume: null,
    turnover: null,
    bids: [],
    asks: [],
  }
}

interface HarnessSnapshot {
  account: string | null
  generation: number
  connected: boolean
  pollTick: number
  quotes: Record<string, RealtimeQuote>
}

const views: Array<{ dispose(): Promise<void> }> = []

function setup() {
  let snapshot: HarnessSnapshot = { account: 'A', generation: 1, connected: true, pollTick: 0, quotes: {} }
  const listeners = new Set<() => void>()
  const runtime = {
    getSnapshot: () => snapshot as never,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setMarketSymbols: vi.fn(),
    markSynced: vi.fn(),
  }
  const data = {
    loadMarketIndices: vi.fn(),
    loadSecurityInfo: vi.fn(),
  }
  const logger = { warn: vi.fn(), debug: vi.fn() }
  const marketQuoteCache = new Map<string, SecurityInfo>()
  const marketBatchUnsupported: { owner: string | null; markets: Set<MarketId> } = {
    owner: null,
    markets: new Set(),
  }
  const environment = {
    runtime,
    data,
    logger,
    marketQuoteCache,
    marketBatchUnsupported,
  } as unknown as Environment
  const publish = (patch: Partial<HarnessSnapshot>) => {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }
  const actPublish = async (patch: Partial<HarnessSnapshot>) => {
    await act(async () => {
      publish(patch)
    })
  }
  let latest: { infos: MarketQuotes; missing: ReadonlySet<string> } | undefined
  let root: Root | undefined
  let el: HTMLElement | undefined
  let disposed = false
  async function settle() {
    for (let index = 0; index < 6; index += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MARKET_QUOTES_FLUSH_MS)
      })
    }
  }
  function Consumer({ symbols, options }: { symbols: readonly string[]; options: MarketQuotesOptions }) {
    latest = useMarketQuotes(symbols, options)
    return null
  }
  async function render(symbols: readonly string[], options: MarketQuotesOptions = { market: 'cn' }) {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    el = document.createElement('div')
    document.body.append(el)
    root = createRoot(el)
    await act(async () => {
      root!.render(
        h(EnvironmentContext.Provider, { value: environment }, h(Consumer, { symbols, options })),
      )
    })
    await settle()
  }
  async function update(symbols: readonly string[], options: MarketQuotesOptions = { market: 'cn' }) {
    await act(async () => {
      root!.render(
        h(EnvironmentContext.Provider, { value: environment }, h(Consumer, { symbols, options })),
      )
    })
    await settle()
  }
  const view = {
    environment,
    runtime,
    data,
    logger,
    publish,
    actPublish,
    settle,
    render,
    update,
    poll: async () => {
      await actPublish({ pollTick: snapshot.pollTick + 1 })
      await settle()
    },
    latest: () => latest!,
    dispose: async () => {
      if (disposed) return
      disposed = true
      await act(async () => root?.unmount())
      el?.remove()
    },
  }
  views.push(view)
  return view
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
})

afterEach(async () => {
  for (const view of views.splice(0)) await view.dispose()
  vi.useRealTimers()
})

test('批量指数一次取回：叠加实时报价、写入共享缓存，未返回的代码写 null 并标为缺失', async () => {
  const view = setup()
  view.publish({ quotes: { '000001.SH': liveQuote('000001.SH', 11, 1_780_000_001_000) } })
  view.data.loadMarketIndices.mockResolvedValue([
    securityInfo('000001.SH', '3.2'),
    securityInfo('399001.SZ', '10.5'),
  ])
  await view.render(['000001.SH', '399001.SZ', '899050.BJ'])

  expect(view.data.loadMarketIndices).toHaveBeenCalledTimes(1)
  expect(view.data.loadMarketIndices.mock.calls[0]!.slice(0, 2)).toEqual(['cn', undefined])
  expect(view.data.loadMarketIndices.mock.calls[0]![2]).toBeInstanceOf(AbortSignal)
  expect(view.data.loadSecurityInfo).not.toHaveBeenCalled()

  const { infos, missing } = view.latest()
  expect(infos['000001.SH']?.close?.toString()).toBe('11')
  expect(infos['399001.SZ']?.close?.toString()).toBe('10.5')
  expect(infos['899050.BJ']).toBeNull()
  expect(missing.has('899050.BJ')).toBe(true)
  expect(missing.has('000001.SH')).toBe(false)
  expect(view.environment.marketQuoteCache.get('000001.SH')?.close?.toString()).toBe('11')
  expect(view.environment.marketQuoteCache.get('399001.SZ')?.close?.toString()).toBe('10.5')
  expect(view.runtime.markSynced).toHaveBeenCalled()
})

test('批量接口 404 时当场回退逐只请求并记住旧后端，同一代轮询不再尝试批量，换代后重试', async () => {
  const view = setup()
  view.data.loadMarketIndices.mockResolvedValue(null)
  view.data.loadSecurityInfo.mockImplementation(async (symbol: string) =>
    symbol === '000001.SH' ? securityInfo('000001.SH', '3.2') : null,
  )
  await view.render(['000001.SH', '899050.BJ'])

  expect(view.data.loadMarketIndices).toHaveBeenCalledTimes(1)
  expect(view.data.loadSecurityInfo).toHaveBeenCalledTimes(2)
  expect(view.environment.marketBatchUnsupported).toEqual({
    owner: 'A|1',
    markets: new Set(['cn']),
  })
  const initial = view.latest()
  expect(initial.infos['000001.SH']?.close?.toString()).toBe('3.2')
  expect(initial.infos['899050.BJ']).toBeNull()
  expect(initial.missing.has('899050.BJ')).toBe(true)

  const individualCalls = view.data.loadSecurityInfo.mock.calls.length
  await view.poll()
  expect(view.data.loadMarketIndices).toHaveBeenCalledTimes(1)
  expect(view.data.loadSecurityInfo.mock.calls.length).toBeGreaterThan(individualCalls)

  // 换一代（重连或换账号）后忘记旧后端标记，重新尝试批量接口。
  view.data.loadMarketIndices.mockResolvedValue([securityInfo('000001.SH', '3.5')])
  await view.actPublish({ generation: 2 })
  await view.settle()
  expect(view.data.loadMarketIndices).toHaveBeenCalledTimes(2)
  expect(view.latest().infos['000001.SH']?.close?.toString()).toBe('3.5')
})

test('批量请求失败不记成旧后端，首次加载落占位符', async () => {
  const view = setup()
  view.data.loadMarketIndices.mockRejectedValue(new Error('boom'))
  await view.render(['000001.SH', '399001.SZ'])

  expect(view.environment.marketBatchUnsupported).toEqual({
    owner: null,
    markets: new Set(),
  })
  expect(view.logger.warn).toHaveBeenCalled()
  expect(view.data.loadSecurityInfo).not.toHaveBeenCalled()
  const { infos } = view.latest()
  expect(infos['000001.SH']).toBeNull()
  expect(infos['399001.SZ']).toBeNull()
})

test('目录从加载中（空代码）变为已加载时重新发起批量请求', async () => {
  const view = setup()
  await view.render([])
  expect(view.data.loadMarketIndices).not.toHaveBeenCalled()

  view.data.loadMarketIndices.mockResolvedValue([securityInfo('000001.SH', '3.2')])
  await view.update(['000001.SH'])
  expect(view.data.loadMarketIndices).toHaveBeenCalledTimes(1)
  expect(view.latest().infos['000001.SH']?.close?.toString()).toBe('3.2')
})

test('symbols 变化时同步用共享缓存填充已有代码，请求回来前不闪加载占位符', async () => {
  const view = setup()
  const cached = securityInfo('000001.SH', '3.2')
  view.environment.marketQuoteCache.set('000001.SH', cached)
  let resolveBatch!: (items: SecurityInfo[] | null) => void
  view.data.loadMarketIndices.mockReturnValue(
    new Promise((resolve) => {
      resolveBatch = resolve
    }),
  )
  await view.render([])
  await view.update(['000001.SH'])
  expect(view.latest().infos['000001.SH']).toBe(cached)
  await act(async () => {
    resolveBatch([])
  })
  await view.settle()
})

test('同一代多个市场的批量不支持标记互不覆盖', async () => {
  const view = setup()
  view.data.loadMarketIndices.mockResolvedValue(null)
  view.data.loadSecurityInfo.mockResolvedValue(null)
  await view.render(['000001.SH'], { market: 'cn' })
  expect(view.environment.marketBatchUnsupported).toEqual({
    owner: 'A|1',
    markets: new Set(['cn']),
  })
  await view.update(['AAPL.US'], { market: 'us' })
  expect(view.environment.marketBatchUnsupported).toEqual({
    owner: 'A|1',
    markets: new Set(['cn', 'us']),
  })
  expect(view.data.loadMarketIndices.mock.calls.map((call) => call[0])).toEqual(['cn', 'us'])
})

test('切换主体或连接代际时清空 missing，不把旧代缺失带到新一代', async () => {
  const view = setup()
  view.data.loadMarketIndices.mockResolvedValueOnce([securityInfo('000001.SH', '3.2')])
  await view.render(['000001.SH', '899050.BJ'])
  expect(view.latest().missing.has('899050.BJ')).toBe(true)

  let resolveBatch!: (items: SecurityInfo[] | null) => void
  view.data.loadMarketIndices.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveBatch = resolve
    }),
  )
  await view.actPublish({ generation: 2 })
  expect(view.latest().missing.size).toBe(0)
  await act(async () => {
    resolveBatch([securityInfo('000001.SH', '3.2'), securityInfo('899050.BJ', '1.0')])
  })
  await view.settle()
  expect(view.latest().missing.size).toBe(0)
})

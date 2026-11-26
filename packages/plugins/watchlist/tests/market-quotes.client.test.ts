// @vitest-environment jsdom
/** 市场子页的报价：首次限并发全量加载，轮询时只重拉必拉的与轮转的一段，订阅只报必推的代码。服务层用替身。 */
import { act, createElement as h, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Decimal from 'decimal.js'
import type { SecurityInfo } from '@ftai/market-data'
import { EnvironmentContext, type Environment } from '../src/client/react/context.tsx'
import { MARKET_QUOTES_FLUSH_MS, useMarketQuotes, type MarketQuotes, type MarketQuotesOptions } from '../src/client/react/use-market-quotes.ts'
import { parseRealtimeQuote } from '../src/client/lib/realtime-quote.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// 结果按 MARKET_QUOTES_FLUSH_MS 合批交给渲染，等过这一段再断言。
const flush = () => act(async () => {
  for (let index = 0; index < 50; index += 1) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, MARKET_QUOTES_FLUSH_MS))
})

let root: Root | undefined
let container: HTMLDivElement
const loadSecurityInfo = vi.fn()
const setMarketSymbols = vi.fn()
const warn = vi.fn()
let state: { account: string; generation: number; connected: boolean; pollTick: number; quotes: Record<string, unknown> }
const listeners = new Set<() => void>()
let cache: Map<string, SecurityInfo>
let environment: Environment
let latest: MarketQuotes
let missing: ReadonlySet<string>

const publish = (patch: Partial<typeof state>) => act(async () => { state = { ...state, ...patch }; for (const listener of listeners) listener() })

function Consumer({ symbols, options }: { symbols: readonly string[]; options?: MarketQuotesOptions }) {
  ;({ infos: latest, missing } = useMarketQuotes(symbols, options))
  return null
}
const render = (symbols: readonly string[], options?: MarketQuotesOptions, strict = false) => {
  const content = h(EnvironmentContext.Provider, { value: environment }, h(Consumer, { symbols, ...(options ? { options } : {}) }))
  return act(async () => root!.render(strict ? h(StrictMode, null, content) : content))
}
const info = (symbol: string, close = 10) => ({ symbol, symbol_name: symbol, close: new Decimal(close), updatedAtMillis: 1 }) as unknown as SecurityInfo

beforeEach(() => {
  state = { account: 'A', generation: 1, connected: true, pollTick: 0, quotes: {} }
  cache = new Map()
  loadSecurityInfo.mockReset(); setMarketSymbols.mockReset(); warn.mockReset()
  environment = {
    data: { loadSecurityInfo },
    logger: { warn },
    marketQuoteCache: cache,
    runtime: {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      setMarketSymbols,
    },
  } as unknown as Environment
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined; container.remove(); listeners.clear()
})

test('loads at most eight quotes at a time on the first pass', async () => {
  const pending: Array<() => void> = []
  loadSecurityInfo.mockImplementation((symbol: string) => new Promise((resolve) => { pending.push(() => resolve(info(symbol))) }))
  const symbols = Array.from({ length: 20 }, (_, index) => `s${index}`)
  await render(symbols)
  expect(loadSecurityInfo).toHaveBeenCalledTimes(8)
  pending.shift()!()
  await flush()
  expect(loadSecurityInfo).toHaveBeenCalledTimes(9)
  while (pending.length) { pending.shift()!(); await flush() }
  expect(Object.keys(latest)).toHaveLength(20)
})

test('refreshes the front rows plus a rolling slice and subscribes only the front rows', async () => {
  loadSecurityInfo.mockImplementation(async (symbol: string) => info(symbol))
  const symbols = Array.from({ length: 100 }, (_, index) => `s${index}`)
  const front = () => ['s99', 's98']
  await render(symbols, { refresh: front, realtime: front })
  await flush()
  expect(setMarketSymbols).toHaveBeenLastCalledWith(['s99', 's98'], expect.any(Object))

  loadSecurityInfo.mockClear()
  await publish({ pollTick: 1 })
  await flush()
  expect(loadSecurityInfo.mock.calls.map(([symbol]) => symbol)).toEqual(['s99', 's98', ...symbols.slice(0, 40)])

  loadSecurityInfo.mockClear()
  await publish({ pollTick: 2 })
  await flush()
  expect(loadSecurityInfo.mock.calls.map(([symbol]) => symbol)).toEqual(['s99', 's98', ...symbols.slice(40, 80)])

  await act(async () => root!.unmount()); root = undefined
  expect(setMarketSymbols).toHaveBeenLastCalledWith([], expect.any(Object))
})

test('reloads everything each poll and subscribes everything without options', async () => {
  loadSecurityInfo.mockImplementation(async (symbol: string) => info(symbol))
  await render(['a', 'b'])
  await flush()
  expect(setMarketSymbols).toHaveBeenLastCalledWith(['a', 'b'], expect.any(Object))
  loadSecurityInfo.mockClear()
  await publish({ pollTick: 1 })
  await flush()
  expect(loadSecurityInfo.mock.calls.map(([symbol]) => symbol)).toEqual(['a', 'b'])
})

test('shows cached quotes at once when a sub-page mounts again', async () => {
  loadSecurityInfo.mockImplementation(async (symbol: string) => ({ ...info(symbol), symbol_name: 'cached' }))
  await render(['c1'])
  await flush()
  await act(async () => root!.unmount())
  root = createRoot(container)

  loadSecurityInfo.mockImplementation(() => new Promise(() => {}))
  await render(['c1', 'c2'])
  expect(latest.c1?.symbol_name).toBe('cached')
  expect('c2' in latest).toBe(false)
})

test('a failed first load falls back to the placeholder; a failed refresh keeps the value', async () => {
  loadSecurityInfo.mockRejectedValueOnce(new Error('boom'))
  await render(['a'])
  await flush()
  expect(latest.a).toBeNull()
  expect(warn).toHaveBeenCalledTimes(1)

  loadSecurityInfo.mockResolvedValueOnce(info('a', 11))
  await publish({ pollTick: 1 })
  await flush()
  expect(latest.a?.close?.toNumber()).toBe(11)
  loadSecurityInfo.mockRejectedValueOnce(new Error('boom'))
  await publish({ pollTick: 2 })
  await flush()
  expect(latest.a?.close?.toNumber()).toBe(11)
})

test('a slow previous poll does not overwrite the next one, and unmounting drops late results', async () => {
  const slow: Array<(value: SecurityInfo) => void> = []
  loadSecurityInfo.mockResolvedValueOnce(info('a', 1))
  await render(['a'])
  await flush()
  loadSecurityInfo.mockImplementationOnce(() => new Promise((resolve) => { slow.push(resolve) }))
  await publish({ pollTick: 1 })
  loadSecurityInfo.mockResolvedValueOnce(info('a', 3))
  await publish({ pollTick: 2 })
  await flush()
  expect(latest.a?.close?.toNumber()).toBe(3)
  slow[0]!(info('a', 2))
  await flush()
  expect(latest.a?.close?.toNumber()).toBe(3)
})

test('realtime quotes update only the changed symbols and keep other objects', async () => {
  loadSecurityInfo.mockImplementation(async (symbol: string) => info(symbol))
  await render(['000001.SH', '399001.SZ'])
  await flush()
  const untouched = latest['399001.SZ']
  const quote = parseRealtimeQuote({ type: 'quote', symbol: '000001.XSHG', time: Date.now(), lastPrice: 12 })!
  await publish({ quotes: { '000001.SH': quote } })
  expect(latest['000001.SH']?.close?.toNumber()).toBe(12)
  expect(latest['399001.SZ']).toBe(untouched)
})

test('survives the StrictMode effect replay and waits for the connection', async () => {
  state = { ...state, connected: false }
  loadSecurityInfo.mockImplementation(async (symbol: string) => info(symbol))
  await render(['a'], undefined, true)
  expect(loadSecurityInfo).not.toHaveBeenCalled()
  await publish({ connected: true, generation: 2 })
  await flush()
  expect(latest.a?.symbol).toBe('a')
})

test('marks symbols the upstream answers null for as missing, not ones whose request failed', async () => {
  loadSecurityInfo.mockImplementation(async (symbol: string) => {
    if (symbol === 'gone') return null
    if (symbol === 'flaky') throw new Error('boom')
    return info(symbol)
  })
  await render(['ok', 'gone', 'flaky'])
  await flush()
  expect([...missing]).toEqual(['gone'])
  expect(latest.flaky).toBeNull()

  loadSecurityInfo.mockImplementation(async (symbol: string) => info(symbol))
  await publish({ pollTick: 1 })
  await flush()
  expect(missing.size).toBe(0)
})

test('sends priority symbols first and picks up a changed priority while the queue drains', async () => {
  const pending: Array<() => void> = []
  loadSecurityInfo.mockImplementation((symbol: string) => new Promise((resolve) => { pending.push(() => resolve(info(symbol))) }))
  const symbols = Array.from({ length: 20 }, (_, index) => `s${index}`)
  let priority: readonly string[] = ['s19', 's18']
  await render(symbols, { priority: () => priority })
  expect(loadSecurityInfo.mock.calls.map(([symbol]) => symbol)).toEqual(['s19', 's18', 's0', 's1', 's2', 's3', 's4', 's5'])

  priority = ['s15', 's1']
  pending.shift()!()
  await flush()
  expect(loadSecurityInfo.mock.calls.at(-1)![0]).toBe('s15')
  while (pending.length) { pending.shift()!(); await flush() }
  expect(new Set(loadSecurityInfo.mock.calls.map(([symbol]) => symbol)).size).toBe(20)
  expect(loadSecurityInfo).toHaveBeenCalledTimes(20)
})

test('does not re-invoke runtime.setMarketSymbols on unrelated re-renders when symbols are unchanged', async () => {
  loadSecurityInfo.mockImplementation(async (symbol: string) => info(symbol))
  const symbols = ['a', 'b']
  await render(symbols)
  await flush()
  expect(setMarketSymbols).toHaveBeenCalledTimes(1)
  expect(setMarketSymbols).toHaveBeenLastCalledWith(['a', 'b'], expect.any(Object))

  // 无关重渲染（相同代码列表或 realtime 返回等值数组）不再重复调用 runtime.setMarketSymbols。
  setMarketSymbols.mockClear()
  await render(symbols)
  await render(symbols, { realtime: () => ['a', 'b'] })
  await render(symbols, { realtime: () => ['a', 'b'] })
  expect(setMarketSymbols).not.toHaveBeenCalled()

  // 实时订阅代码集合实际变化时仅通知一次。
  await render(symbols, { realtime: () => ['b', 'a'] })
  expect(setMarketSymbols).toHaveBeenCalledTimes(1)
  expect(setMarketSymbols).toHaveBeenLastCalledWith(['b', 'a'], expect.any(Object))
})

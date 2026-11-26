// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import Decimal from 'decimal.js'
import type { StockSeries } from '@ftai/market-data'
import { Chart } from '../src/client/react/Charts.tsx'
import { EnvironmentContext, type Environment } from '../src/client/react/context.tsx'

const chart = vi.hoisted(() => vi.fn((_props: unknown) => null))
vi.mock('@ftai/plugin-sdk/app', () => ({
  StockChart: chart, Button: () => null, useMessages: (scope: unknown) => scope,
  stockChartOptions: { maIndicators: [], emaIndicators: [], candlePanes: [], intradayPanes: [], volumeRatioBaseDays: 5 },
}))
let root: Root | undefined, container: HTMLDivElement
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined; container?.remove(); vi.useRealTimers(); chart.mockClear()
})
function fixture() {
  const state = { account: 'A', generation: 1, connected: true, quotes: {}, pollTick: 0, candleAdjust: 'Forward' }
  const environment = {
    runtime: { subscribe: () => () => {}, getSnapshot: () => state },
    messages: { t: (key: string) => key, n: String, locale: () => 'zh-CN' },
    data: { loadStockSeries: async () => ({ kind: 'intraday', points: [{}] }) },
    logger: { warn: vi.fn() },
  } as unknown as Environment
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  const render = async (content: ReturnType<typeof h>) => {
    await act(async () => root!.render(h(EnvironmentContext.Provider, { value: environment }, content)))
  }
  return { render }
}
it.each(['security', 'quote'])('分时图从 %s 统一计算昨收，并隐藏指数均价线', async source => {
  const f = fixture()
  await f.render(h(Chart, {
    symbol: '000001.SH', name: 'index', interval: 'intraday', selection: { overlay: null, candlePane: null, intradayPane: null },
    [source]: { type: 'index', close: new Decimal('119.50'), change: new Decimal('-4.00'), prev_close: new Decimal('129.63') },
  } as never))
  const props = chart.mock.calls.at(-1)?.[0] as unknown as { previousClose: Decimal; showIntradayVwap: boolean }
  expect(props.previousClose?.toString()).toBe('123.5')
  expect(props.showIntradayVwap).toBe(false)
})
it('K 线展示全部已取数据，不再把前 34 根作为预热隐藏', async () => {
  const f = fixture()
  await f.render(h(Chart, {
    symbol: '600000.SH', name: 'proof', interval: '1d',
    selection: { overlay: null, candlePane: null, intradayPane: null },
  }))
  expect(chart.mock.calls.at(-1)?.[0]).not.toHaveProperty('candleWarmup')
})

// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Decimal from 'decimal.js'
import { EnvironmentContext, type Environment } from '../src/client/react/context.tsx'
import { Detail } from '../src/client/react/Detail.tsx'
import { createWatchlistUI } from '../src/client/react/ui-state.ts'

// 详情标签把翻页、标记与双击经 props 交给共用的 StockChart；图表替身只记下传了什么，图表自身的实现另有测试。
const chart = vi.hoisted(() => ({ props: [] as any[] }))
const open = vi.hoisted(() => ({ inApp: vi.fn(async () => {}) }))
const focus = vi.hoisted(() => ({ value: true }))
vi.mock('@ftai/plugin-sdk/app', async () => {
  const { createElement, forwardRef } = await import('react')
  const pass = ({ children }: any) => children
  const div = ({ children }: any) => createElement('div', null, children)
  return {
    stockChartOptions: { maIndicators: [], emaIndicators: [], candlePanes: ['VOL'], intradayPanes: ['MACD'], volumeRatioBaseDays: 5 },
    useMessages: (scope: unknown) => scope,
    useOpenInApp: () => open.inApp,
    useWindowFocus: () => focus.value,
    useColResize: () => ({ startResize() {}, resize() {}, finishResize() {} }),
    ColResizeHandle: () => null,
    Button: forwardRef((props: any, ref) => createElement('button', { ...props, ref })),
    DropdownMenu: pass, DropdownMenuTrigger: pass, DropdownMenuContent: div, DropdownMenuItem: div, DropdownMenuSeparator: () => null,
    Dialog: () => null, DialogContent: div, DialogHeader: div, DialogFooter: div, DialogTitle: div, DialogDescription: div, Input: () => null,
    DropdownMenuRadioGroup: ({ children, onValueChange }: any) => createElement('div', { onClick: (event: any) => onValueChange?.(event.target.dataset.value) }, children),
    DropdownMenuRadioItem: ({ children, value }: any) => createElement('div', { 'data-value': value }, children),
    Popover: pass, PopoverTrigger: pass, PopoverContent: div,
    ContextMenu: pass, ContextMenuTrigger: pass, ContextMenuContent: div, ContextMenuItem: div, ContextMenuSeparator: () => null,
    Tooltip: pass, TooltipTrigger: pass, TooltipContent: () => null,
    MarkdownView: () => null,
    StockChart: (props: any) => { chart.props.push(props); return createElement('div', { 'data-chart': props.detailPeriod }) },
  }
})

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
const DAY = 86_400_000
const candle = (openTimeMillis: number) => ({
  openTimeMillis, closeTimeMillis: openTimeMillis + DAY,
  open: new Decimal(1), high: new Decimal(1), low: new Decimal(1), close: new Decimal(1), turnover: new Decimal(1), volume: new Decimal(1),
})
let root: Root | undefined, container: HTMLDivElement
const lastChart = () => chart.props.at(-1)!
const candles = (props = lastChart()) => props.series.candles.map((value: { openTimeMillis: number }) => value.openTimeMillis)
const dispatch = (type: string, init: KeyboardEventInit = {}) => act(async () => { window.dispatchEvent(new KeyboardEvent(type, init)) })

async function setup(interval: string, overrides: Record<string, unknown> = {}) {
  const ui = createWatchlistUI({ readPreset: () => null, writePreset() {} }, () => {})
  ui.updateDetail('A', value => ({ ...value, interval: interval as never }))
  let runtimeState = { account: 'A', generation: 1, connected: true, quotes: {}, pollTick: 0, items: [], groups: [], activeGroupId: null, watched: new Set(), pending: new Set(), loaded: true, marketStatus: 'closed', candleAdjust: 'Forward' }
  const listeners = new Set<() => void>()
  const publish = (patch: Record<string, unknown>) => act(async () => { runtimeState = { ...runtimeState, ...patch }; for (const listener of listeners) listener() })
  const data = {
    loadSecurityInfo: vi.fn(async () => null), loadStockDetail: vi.fn(async () => null), loadStockDescription: vi.fn(async () => null),
    loadFinancialReports: vi.fn(async () => []), loadRelatedSecurities: vi.fn(async () => []),
    loadDividends: vi.fn(async () => [
      { reporting_period: '2025-12-31', ex_dividend_date: '2026-03-16T00:00:00Z', description: '10派3元', ann_url: 'https://example.test/a' },
      { reporting_period: '2024-12-31', ex_dividend_date: null, description: '不分配', ann_url: null },
    ]),
    loadStockSeries: vi.fn(async () => null),
    loadCandlestickPage: vi.fn(async (_symbol: string, _interval: string, options: { untilTsMillis?: number }) =>
      options.untilTsMillis === undefined ? { candles: [candle(100 * DAY), candle(101 * DAY)], ended: false } : { candles: [candle(99 * DAY)], ended: false }),
    loadIntradayVolumeBase: vi.fn(async () => []), loadIntradayIndicatorCandles: vi.fn(async () => []),
    loadDayIntraday: vi.fn(async () => ({ points: [{ timeMillis: 1, price: new Decimal(1), turnover: new Decimal(1), volume: new Decimal(1) }], previousClose: new Decimal(1), indicatorCandles: [] })),
    ...overrides,
  }
  const environment = {
    runtime: { getSnapshot: () => runtimeState, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }, mutate: vi.fn() },
    ui, data,
    messages: { t: (key: string, named?: Record<string, unknown>) => named ? `${key}:${JSON.stringify(named)}` : key, n: String, d: (value: number | Date) => new Date(value).toISOString().slice(0, 10), locale: () => 'zh-CN' },
    api: {}, logger: { warn: vi.fn() },
  } as unknown as Environment
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root!.render(h(EnvironmentContext.Provider, { value: environment }, h(Detail, { symbol: 'A', name: 'stock', splitRatio: 0.4, onSplitRatio() {} }))))
  await act(async () => {})
  return { ui, data, environment, publish, poll: () => publish({ pollTick: runtimeState.pollTick + 1 }) }
}
beforeEach(() => {
  chart.props.length = 0; focus.value = true; open.inApp.mockClear()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Element.prototype.setPointerCapture ??= () => {}
})
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined
  container?.remove(); vi.unstubAllGlobals()
})

it('日 K 按页取历史、显示范围菜单与 180 根初始范围，不再按固定 500 根取', async () => {
  const { data } = await setup('1d')
  expect(data.loadCandlestickPage).toHaveBeenCalledWith('A', '1d', { adjust: 'Forward' }, expect.any(AbortSignal))
  expect(data.loadStockSeries.mock.calls.filter(call => (call as unknown[])[1] === '1d' && ((call as unknown[])[3] as { limit: number }).limit === 500)).toHaveLength(0)
  expect(lastChart()).toMatchObject({ candleRangeMenu: true, candleRange: 'recent180', loadingEarlierCandles: false })
  expect(lastChart().candleInitialCount).toBeUndefined()
  expect(candles()).toEqual([100 * DAY, 101 * DAY])
})

it('分钟周期隐藏范围菜单，初始窗口按根数定，以前存下的范围不再生效', async () => {
  const { ui } = await setup('5m')
  await act(async () => ui.updateDetail('A', value => ({ ...value, ranges: { '5m': 'all' } })))
  expect(lastChart()).toMatchObject({ candleRangeMenu: false, candleInitialCount: 96, candleRange: 'recent60' })
})

it('到左边界往前翻一页：加载中提示随请求开合，历史补在前面', async () => {
  let resolve!: (value: unknown) => void
  const { data } = await setup('1d')
  data.loadCandlestickPage.mockReturnValueOnce(new Promise(done => { resolve = done }) as never)
  await act(async () => lastChart().onReachStart())
  expect(data.loadCandlestickPage).toHaveBeenLastCalledWith('A', '1d', { adjust: 'Forward', untilTsMillis: 100 * DAY - 1 }, expect.any(AbortSignal))
  expect(lastChart().loadingEarlierCandles).toBe(true)
  // 在途时再来的到边界事件不排队。
  const calls = data.loadCandlestickPage.mock.calls.length
  await act(async () => lastChart().onReachStart())
  expect(data.loadCandlestickPage).toHaveBeenCalledTimes(calls)
  await act(async () => resolve({ candles: [candle(99 * DAY)], ended: false }))
  expect(lastChart().loadingEarlierCandles).toBe(false)
  expect(candles()).toEqual([99 * DAY, 100 * DAY, 101 * DAY])
})

it('翻过页后切周期清掉该周期的缩放窗口，没翻过页的窗口保留', async () => {
  const { ui } = await setup('1d')
  await act(async () => ui.updateDetail('A', value => ({ ...value, zooms: { '1d': { start: 10, end: 90 }, '1w': { start: 20, end: 80 } } })))
  await act(async () => ui.updateDetail('A', value => ({ ...value, interval: '1w' })))
  expect(ui.detail('A').zooms).toEqual({ '1d': { start: 10, end: 90 }, '1w': { start: 20, end: 80 } })
  await act(async () => lastChart().onReachStart())
  await act(async () => ui.updateDetail('A', value => ({ ...value, interval: '1d' })))
  expect(ui.detail('A').zooms).toEqual({ '1d': { start: 10, end: 90 } })
})

it('分时不走翻页：不请求分页接口，到边界事件也不发请求', async () => {
  const { data } = await setup('intraday', {
    loadStockSeries: vi.fn(async () => ({ kind: 'intraday', points: [{ timeMillis: 1, price: new Decimal(1), turnover: new Decimal(1), volume: new Decimal(1) }] })),
  })
  expect(data.loadCandlestickPage).not.toHaveBeenCalled()
  await act(async () => lastChart().onReachStart())
  expect(data.loadCandlestickPage).not.toHaveBeenCalled()
})

it('除息日标记：有除息日的分红才标，行与分红表同格式，公告在应用里打开', async () => {
  await setup('1d')
  const marks = lastChart().candleMarks
  expect(marks).toHaveLength(1)
  expect(marks[0]).toMatchObject({
    timeMillis: Date.parse('2026-03-16T00:00:00+08:00'),
    label: 'detail.aside.exDividendMark',
    title: 'detail.aside.exDividendTitle',
  })
  expect(marks[0].rows).toEqual([
    ['detail.aside.dividend.period', '2025-12-31'],
    ['detail.aside.dividend.exDate', '2026-03-16'],
    ['detail.aside.dividend.plan', '10派3元'],
  ])
  expect(marks[0].link.label).toBe('detail.aside.dividend.open')
  marks[0].link.open()
  expect(open.inApp).toHaveBeenCalledWith('https://example.test/a')
})

it('分红没加载出来时不标，不打扰图表', async () => {
  await setup('1d', { loadDividends: vi.fn(async () => { throw new Error('upstream') }) })
  expect(lastChart().candleMarks).toEqual([])
})

it('日 K 双击弹出当日分时：标题给日期，请求截至当天收盘的量比基准，再双击就地换一天', async () => {
  const { data } = await setup('1d')
  const day = candle(Date.parse('2026-03-16T00:00:00Z'))
  await act(async () => lastChart().onCandleDblclick(day))
  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog.textContent).toContain('detail.dayIntraday.title')
  expect(data.loadDayIntraday).toHaveBeenCalledWith('A', day.closeTimeMillis, expect.any(AbortSignal))
  expect(data.loadIntradayVolumeBase).toHaveBeenLastCalledWith('A', 6, expect.any(AbortSignal), Date.parse('2026-03-17T15:01:00+08:00'))
  expect(lastChart()).toMatchObject({ detail: true, volumePane: true, fill: true, detailPeriod: '', intradayPanes: [] })
  expect(lastChart().series.kind).toBe('intraday')
  const next = candle(Date.parse('2026-03-17T00:00:00Z'))
  await act(async () => chart.props.filter(props => props.series.kind === 'candlesticks').at(-1).onCandleDblclick(next))
  expect(document.querySelectorAll('[role=dialog]')).toHaveLength(1)
  expect(data.loadDayIntraday).toHaveBeenLastCalledWith('A', next.closeTimeMillis, expect.any(AbortSignal))
})

it('周 K 与分钟周期双击不弹；切周期、按 Esc、点关闭都关掉浮层，窗口失焦不关', async () => {
  const { ui } = await setup('1w')
  const day = candle(100 * DAY)
  await act(async () => lastChart().onCandleDblclick(day))
  expect(document.querySelector('[role=dialog]')).toBeNull()
  await act(async () => ui.updateDetail('A', value => ({ ...value, interval: '1d' })))
  const open = async () => {
    await act(async () => chart.props.filter(props => props.series.kind === 'candlesticks').at(-1).onCandleDblclick(day))
    expect(document.querySelector('[role=dialog]')).not.toBeNull()
  }
  await open()
  // 切到别的应用再回来对照着看：失焦后重渲染，浮层还在。
  focus.value = false
  await act(async () => ui.updateDetail('A', value => ({ ...value })))
  expect(document.querySelector('[role=dialog]')).not.toBeNull()
  focus.value = true
  await dispatch('keydown', { key: 'Escape' })
  expect(document.querySelector('[role=dialog]')).toBeNull()
  await open()
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="detail.dayIntraday.close"]')!.click())
  expect(document.querySelector('[role=dialog]')).toBeNull()
  await open()
  await act(async () => ui.updateDetail('A', value => ({ ...value, interval: '1w' })))
  expect(document.querySelector('[role=dialog]')).toBeNull()
})

it('当日分时的副图选择与详情共用，取数失败可重试、空数据给提示', async () => {
  const failing = vi.fn(async () => { throw new Error('upstream') })
  const { ui, data } = await setup('1d', { loadDayIntraday: failing })
  const day = candle(100 * DAY)
  await act(async () => lastChart().onCandleDblclick(day))
  expect(document.querySelector('[role=dialog] [role=alert]')).not.toBeNull()
  failing.mockImplementationOnce((async () => ({ points: [], previousClose: null, indicatorCandles: [] })) as never)
  await act(async () => document.querySelector<HTMLButtonElement>('[role=dialog] [role=alert] button')!.click())
  expect(document.querySelector('[role=dialog]')!.textContent).toContain('detail.dayIntraday.empty')
  ;(data.loadDayIntraday as unknown as typeof failing).mockImplementation((async () => ({ points: [{ timeMillis: 1, price: new Decimal(1), turnover: new Decimal(1), volume: new Decimal(1) }], previousClose: null, indicatorCandles: [] })) as never)
  await act(async () => chart.props.filter(props => props.series.kind === 'candlesticks').at(-1).onCandleDblclick(candle(101 * DAY)))
  // 副图选择存在详情状态里，详情改了浮层跟着变；分时副图由图表本地计算，浮层列出选项条。
  expect(document.querySelector('[role=dialog] [role=group]')!.textContent).toContain('detail.intradayPanes.options.MACD')
  await act(async () => ui.updateDetail('A', value => ({ ...value, intradayPanes: ['MACD'] })))
  expect(lastChart().intradayPanes).toEqual(['MACD'])
})

it('浮层每次打开都在右下角、缺省大小：拖动与缩放只在这次打开期间有效', async () => {
  vi.stubGlobal('innerWidth', 1000); vi.stubGlobal('innerHeight', 800)
  const { ui } = await setup('1d')
  const day = candle(100 * DAY)
  const setPanes = (intradayPanes: string[]) => act(async () => ui.updateDetail('A', value => ({ ...value, intradayPanes: intradayPanes as never })))
  const reopen = () => act(async () => chart.props.filter(props => props.series.kind === 'candlesticks').at(-1).onCandleDblclick(day))
  await reopen()
  const dialog = () => document.querySelector<HTMLElement>('[role=dialog]')!
  const geometry = () => [dialog().style.left, dialog().style.top, dialog().style.width, dialog().style.height]
  expect(geometry()).toEqual(['424px', '384px', '560px', '400px'])
  // 没缩放过：加一个副图，高度跟着缺省值长 88，底边出了视口时上移夹回。
  await setPanes(['MACD'])
  expect(geometry()).toEqual(['424px', '296px', '560px', '488px'])
  await setPanes([])
  expect(geometry()).toEqual(['424px', '296px', '560px', '400px'])
  const pointer = (target: Element, type: string, clientX: number) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY: 0 })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    target.dispatchEvent(event)
  }
  const drag = async (target: Element, dx: number) => {
    await act(async () => pointer(target, 'pointerdown', 100))
    await act(async () => pointer(target, 'pointermove', 100 + dx))
    await act(async () => pointer(target, 'pointerup', 100 + dx))
  }
  // 拖标题栏左移、再拖左边缘加宽。
  await drag(dialog().firstElementChild!, -100)
  expect(dialog().style.left).toBe('324px')
  const westEdge = dialog().querySelector('div.cursor-ew-resize.left-0')!
  await drag(westEdge, -50)
  expect(geometry()).toEqual(['274px', '296px', '610px', '400px'])
  // 这次缩放过：增减副图保住用户的大小，只受最小高度约束。
  await setPanes(['MACD'])
  expect(dialog().style.height).toBe('400px')
  await setPanes([])
  await dispatch('keydown', { key: 'Escape' })
  await reopen()
  expect(geometry()).toEqual(['424px', '384px', '560px', '400px'])
})

const point = (timeMillis: number) => ({ timeMillis, price: new Decimal(1), turnover: new Decimal(1), volume: new Decimal(1) })
const times = () => lastChart().series.points.map((value: { timeMillis: number }) => value.timeMillis)

it('多日分时的轮询只取最新一日并进历史，量比基准沿用；换了日期才整段重拉', async () => {
  const day1 = Date.UTC(2026, 10, 2, 2), day2 = Date.UTC(2026, 10, 3, 2), day3 = Date.UTC(2026, 10, 4, 2)
  let latest = [point(day2), point(day2 + 60_000)], whole = [point(day1), point(day2)]
  const loadMultiDayIntradaySeries = vi.fn(async (_symbol: string, days: number) =>
    ({ kind: 'intraday', points: days === 1 ? latest : whole }))
  const { ui, data, poll } = await setup('intraday', {
    loadMultiDayIntradaySeries,
    loadStockSeries: vi.fn(async () => ({ kind: 'intraday', points: [point(day2)] })),
  })
  await act(async () => ui.updateDetail('A', value => ({ ...value, days: 10 })))
  await act(async () => {})
  expect(loadMultiDayIntradaySeries.mock.calls.map(call => call[1])).toEqual([10])
  expect(data.loadIntradayVolumeBase).toHaveBeenLastCalledWith('A', 15, expect.any(AbortSignal))
  expect(lastChart().intradayDays).toBe(10)
  expect(times()).toEqual([day1, day2])

  loadMultiDayIntradaySeries.mockClear(); data.loadIntradayVolumeBase.mockClear(); data.loadIntradayIndicatorCandles.mockClear()
  await poll()
  await act(async () => {})
  expect(loadMultiDayIntradaySeries.mock.calls.map(call => call[1])).toEqual([1])
  expect(data.loadIntradayVolumeBase).not.toHaveBeenCalled()
  expect(data.loadIntradayIndicatorCandles.mock.calls.map(call => (call as unknown[])[1])).toEqual([1])
  expect(times()).toEqual([day1, day2, day2 + 60_000])

  // 这一轮没取到点：保留已展示的数据。
  latest = []
  await poll()
  await act(async () => {})
  expect(times()).toEqual([day1, day2, day2 + 60_000])

  // 跨夜开着：窗口整体后移，量比基准与指标分钟 K 都整段重拉。
  latest = [point(day3)]; whole = [point(day2), point(day3)]
  loadMultiDayIntradaySeries.mockClear(); data.loadIntradayVolumeBase.mockClear(); data.loadIntradayIndicatorCandles.mockClear()
  await poll()
  await act(async () => {})
  expect(loadMultiDayIntradaySeries.mock.calls.map(call => call[1])).toEqual([1, 10])
  expect(times()).toEqual([day2, day3])
  expect(data.loadIntradayVolumeBase).toHaveBeenCalledTimes(1)
  expect(data.loadIntradayIndicatorCandles.mock.calls.map(call => (call as unknown[])[1])).toContain(10)
})

it('一日分时的轮询照旧整段重拉序列与基准', async () => {
  const { data, poll } = await setup('intraday', {
    loadStockSeries: vi.fn(async () => ({ kind: 'intraday', points: [point(1)] })),
  })
  data.loadStockSeries.mockClear(); data.loadIntradayVolumeBase.mockClear()
  await poll()
  await act(async () => {})
  expect(data.loadStockSeries).toHaveBeenCalledTimes(1)
  expect(data.loadIntradayVolumeBase).toHaveBeenCalledTimes(1)
})

it('多日下拉列出 1 到 10 日，选了就回到分时', async () => {
  const { ui } = await setup('1d')
  const options = [...container.querySelectorAll<HTMLElement>('[data-value]')]
  expect(options.map(el => el.dataset.value)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])
  await act(async () => { options[6]!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  expect(ui.detail('A')).toMatchObject({ interval: 'intraday', days: 7 })
})

it('点击分时会把多日窗口重置为当日', async () => {
  const { ui } = await setup('1d')
  await act(async () => ui.updateDetail('A', value => ({ ...value, days: 4 })))
  const intradayButton = [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === 'detail.periods.intraday')
  expect(intradayButton).toBeDefined()

  await act(async () => intradayButton!.click())

  expect(ui.detail('A')).toMatchObject({ interval: 'intraday', days: 1 })
})

it('换复权重新请求 K 线与图表头口径，并清掉缩放窗口；分时不受影响', async () => {
  const { ui, data, publish } = await setup('1d')
  await act(async () => ui.updateDetail('A', value => ({ ...value, zooms: { '1d': { start: 10, end: 90 } } })))
  expect(lastChart().detailAdjust).toBe('Forward')
  data.loadCandlestickPage.mockClear()
  await publish({ candleAdjust: 'Backward' })
  await act(async () => {})
  expect(data.loadCandlestickPage).toHaveBeenCalledWith('A', '1d', { adjust: 'Backward' }, expect.any(AbortSignal))
  expect(lastChart().detailAdjust).toBe('Backward')
  expect(ui.detail('A').zooms).toEqual({})
  await act(async () => ui.updateDetail('A', value => ({ ...value, interval: 'intraday' })))
})

it('指标在本地计算：指数与个股的详情给同一组指标选项', async () => {
  const overlay = 'detail.candleOverlays.options.BOLL'
  for (const type of ['index', 'stock']) {
    await setup('1d', { loadSecurityInfo: vi.fn(async () => ({ symbol: 'A', symbol_name: 'A', type, updatedAtMillis: 1 })) })
    expect(container.textContent).toContain(overlay)
    expect(container.textContent).toContain('detail.candlePanes.options.VOL')
    await act(async () => root!.unmount()); root = undefined; container.remove()
  }
})

it('分时为空时，开盘前显示「即将开盘」，其余时段照旧「暂无数据」', async () => {
  // 上游开盘前的分时就是空数组（2026-11-13 9:24 集合竞价时实测），一分钟 K 兜底同样为空。
  const empty = vi.fn(async () => ({ kind: 'intraday', points: [] }))
  const { publish } = await setup('intraday', { loadStockSeries: empty, loadMultiDayIntradaySeries: empty })
  // 详情里资料、新闻等区块也用「暂无数据」，只看分时图那一格（标题下第一个空态）。
  const chartText = () => container.textContent!.split('detail.kline.month')[1]!.slice(0, 40)
  expect(chartText()).toMatch(/^detail\.empty/)
  for (const status of ['closed_pre_open', 'open_call_auction', 'pre_open']) {
    await publish({ marketStatus: status })
    expect(chartText()).toMatch(/^detail\.beforeOpen/)
  }
  await publish({ marketStatus: 'open' })
  expect(chartText()).toMatch(/^detail\.empty/)
})

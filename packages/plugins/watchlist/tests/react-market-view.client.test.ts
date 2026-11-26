// @vitest-environment jsdom
/** 市场标签：子页切换、指数表的排序与选中、涨跌幅列悬停热力、行业色块、成分股与分栏槽。服务层用替身。 */
import { act, createElement as h, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Decimal from 'decimal.js'
import type { MarketPageId } from '../src/client/lib/market-overview.ts'
import { EnvironmentContext, type Environment } from '../src/client/react/context.tsx'
import { MarketView } from '../src/client/react/Market.tsx'
import { MARKET_QUOTES_FLUSH_MS } from '../src/client/react/use-market-quotes.ts'
import { createWatchlistUI } from '../src/client/react/ui-state.ts'

const sortSpy = vi.hoisted(() => ({ calls: 0 }))
vi.mock('../src/client/components/market-columns.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/components/market-columns.ts')>()
  return {
    ...actual,
    sortMarketSymbols: (...args: Parameters<typeof actual.sortMarketSymbols>) => {
      sortSpy.calls += 1
      return actual.sortMarketSymbols(...args)
    },
  }
})

const chart = vi.hoisted(() => ({ props: [] as any[] }))
const viewportConfig = vi.hoisted(() => ({ height: 0 }))
vi.mock('@ftai/plugin-sdk/app', async () => {
  const { createElement, forwardRef } = await import('react')
  const pass = ({ children }: any) => children
  const div = ({ children }: any) => createElement('div', null, children)
  return {
    stockChartOptions: { maIndicators: [], emaIndicators: [], candlePanes: ['VOL'], intradayPanes: ['MACD'], volumeRatioBaseDays: 5 },
    useMessages: (scope: unknown) => scope,
    useOpenInApp: () => vi.fn(),
    useColResize: () => ({ startResize() {}, resize() {}, finishResize() {} }),
    ColResizeHandle: () => createElement('div', { 'data-testid': 'resize-handle' }),
    Button: forwardRef((props: any, ref) => createElement('button', { ...props, ref })),
    Input: forwardRef((props: any, ref) => createElement('input', { ...props, ref })),
    ScrollArea: ({ children, viewportClassName: _, scrollbars, ...props }: any) =>
      createElement(
        'div',
        { ...props, 'data-scrollbars': scrollbars ?? 'vertical' },
        createElement('div', { 'data-scroll-area-viewport': '' }, children),
      ),
    DropdownMenu: pass, DropdownMenuTrigger: pass, DropdownMenuContent: div, DropdownMenuRadioGroup: div, DropdownMenuRadioItem: div, DropdownMenuItem: div, DropdownMenuSeparator: () => null,
    Dialog: pass, DialogContent: div, DialogHeader: div, DialogDescription: div, DialogFooter: div, DialogTitle: div,
    Popover: pass, PopoverTrigger: pass, PopoverContent: div,
    ContextMenu: pass, ContextMenuTrigger: pass, ContextMenuContent: div, ContextMenuItem: div, ContextMenuSeparator: () => null,
    Tooltip: pass, TooltipTrigger: pass, TooltipContent: () => null,
    StockChart: (props: any) => { chart.props.push(props); return null },
  }
})

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined, container: HTMLDivElement, bodyWidth = 1400
const observers: Array<() => void> = []
const setMarketSymbols = vi.fn()
const profileCommits = vi.fn()

function securityInfo(symbol: string) {
  // 按代码取不同的涨跌幅，排序与热力才看得出差别。
  const code = Number(symbol.match(/\d+/)?.[0] ?? 0)
  const number = (value: number) => new Decimal(value)
  return {
    symbol, symbol_name: `name-${symbol}`, type: 'index', updatedAtMillis: 1,
    close: number(100), change: number(1), prev_close: number(99), open: number(99), high: number(101), low: number(98),
    change_rate: number(((code % 7) - 3) / 100), change_rate_day5: number(0.01), change_rate_day20: number(0.2), change_rate_ytd: number(0.3),
    turnover: number(1000), volume: number(2000), amplitude: number(0.01), pe_ttm: null, pb: null, market_cap: null,
  }
}
async function setup(page: MarketPageId = 'overview') {
  const ui = createWatchlistUI({ readPreset: () => null, writePreset() {} }, () => {})
  ui.activate('market'); ui.setMarketPage(page)
  const state = {
    account: 'A', generation: 1, connected: true, quotes: {}, pollTick: 0,
    candleAdjust: 'Forward', marketStatus: 'closed', loaded: true,
    watched: new Set<string>(), pending: new Set<string>(), groups: [],
    activeGroupId: null, activeGroup: null,
  }
  const data = {
    loadSecurityInfo: vi.fn(async (symbol: string) => securityInfo(symbol)),
    loadStockDetail: vi.fn(async () => null), loadStockDescription: vi.fn(async () => null),
    loadStockSeries: vi.fn(async () => ({ kind: 'intraday', points: [{ timeMillis: 1, price: new Decimal(1), turnover: new Decimal(1), volume: new Decimal(1) }] })),
    loadRelatedSecurities: vi.fn(async () => [{ symbol: '600000.SH', symbol_id: '600000', name: 'bank', close: '10', change_rate: 0.01 }]),
    loadIntradayVolumeBase: vi.fn(async () => []), loadIntradayIndicatorCandles: vi.fn(async () => []),
  }
  const environment = {
    ui, data,
    runtime: {
      getSnapshot: () => state,
      subscribe: () => () => {},
      setMarketSymbols,
      mutate: vi.fn(),
      setGroupMember: vi.fn(),
      isGroupMember: () => false,
      createGroup: () => 'group',
    },
    messages: { t: (key: string, named?: Record<string, unknown>) => named ? `${key}:${JSON.stringify(named)}` : key, n: String, d: String, locale: () => 'zh-CN' },
    logger: { warn: vi.fn() },
    marketQuoteCache: new Map(),
  } as unknown as Environment
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root!.render(
    h(
      Profiler,
      { id: 'market-view', onRender: profileCommits },
      h(EnvironmentContext.Provider, { value: environment }, h(MarketView)),
    ),
  ))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, MARKET_QUOTES_FLUSH_MS)) })
  return { ui, data, runtime: environment.runtime }
}
const fire = (element: Element, event: Event) => act(async () => { element.dispatchEvent(event) })
const click = (element: Element) => fire(element, new MouseEvent('click', { bubbles: true }))
const buttonByText = (text: string) => [...container.querySelectorAll('button')].find(button => button.textContent === text)!
const table = (label: string) => container.querySelector<HTMLTableElement>(`table[aria-label="${label}"]`)!
const rows = (label: string) => [...table(label).querySelectorAll('tbody tr[data-symbol]')].map(row => row.getAttribute('data-symbol'))
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

beforeEach(() => {
  bodyWidth = 1400; viewportConfig.height = 0; sortSpy.calls = 0; chart.props.length = 0; setMarketSymbols.mockClear(); profileCommits.mockClear(); observers.length = 0
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { observers.push(callback) } observe() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: bodyWidth, height: 800 }) as DOMRect)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-scroll-area-viewport') ? viewportConfig.height : 0
  })
})
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined
  container?.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals()
})

it('综合子页：两张可横滚的表，行业表默认按原顺序，区间按钮就是对应列的降序', async () => {
  await setup()
  expect(container.querySelector('[data-scrollbars]')?.getAttribute('data-scrollbars')).toBe('both')
  const sectors = table('market.sectors.title')
  const header = (id: string) => sectors.querySelector(`th[data-column-id="${id}"]`)!
  expect(header('changeRate').getAttribute('aria-sort')).toBeNull()
  expect(buttonByText('market.periods.day').getAttribute('aria-pressed')).toBe('false')
  await click(buttonByText('market.periods.day'))
  expect(header('changeRate').getAttribute('aria-sort')).toBe('descending')
  await click(buttonByText('market.periods.day5'))
  expect(header('day5').getAttribute('aria-sort')).toBe('descending')
  expect(header('changeRate').getAttribute('aria-sort')).toBeNull()
  expect(buttonByText('market.periods.day5').getAttribute('aria-pressed')).toBe('true')
  // 表头排序循环：降序 → 升序 → 原顺序。
  const sort = header('day20').querySelector('button')!
  await click(sort)
  expect(header('day20').getAttribute('aria-sort')).toBe('descending')
  await click(sort)
  expect(header('day20').getAttribute('aria-sort')).toBe('ascending')
  await click(sort)
  expect(header('day20').getAttribute('aria-sort')).toBeNull()
  expect(buttonByText('market.periods.day').getAttribute('aria-pressed')).toBe('false')
})

it('单击一行在右区显示，双击或回车进详情标签', async () => {
  const { ui } = await setup()
  const list = table('market.keyIndices.title')
  const row = list.querySelector('tr[data-symbol="399001.SZ"]')!
  await click(row)
  expect(row.className).toContain('is-active')
  // 右区跟着换标的：图表头、报价头都是选中的指数，代码带交易所后缀。
  expect(chart.props.at(-1).detailName).toBe('name-399001.SZ')
  expect(container.querySelector('h3 + p')?.textContent).toBe('399001.SZ')
  await fire(row, new MouseEvent('dblclick', { bubbles: true }))
  expect(ui.getSnapshot().active).toBe('detail:399001.SZ')
  await act(async () => ui.activate('market'))
  await fire(table('market.keyIndices.title').querySelector('tr[data-symbol="000001.SH"] button')!, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  expect(ui.getSnapshot().active).toBe('detail:000001.SH')
})

it('涨跌幅类列悬停时整列铺热力，档位按市场页的指数阈值，离开后清除且零 React 重渲染', async () => {
  await setup()
  const list = table('market.keyIndices.title')
  const cell = list.querySelector<HTMLElement>('tr[data-symbol="000001.SH"] td[data-column-id="changeRate"]')!
  const ytdCell = list.querySelector<HTMLElement>('tr[data-symbol="000001.SH"] td[data-column-id="ytd"]')!
  expect(cell.className).toContain('is-heat-column')
  expect(list.dataset.heatColumn).toBeUndefined()
  // 000001 → -2%：指数阈值下是最深一档；个股阈值下只是最浅档。
  expect(cell.dataset.heatTier).toBe('down-3')
  // 20 日按更宽的阈值：30% 仍是最深档。
  expect(ytdCell.dataset.heatTier).toBe('up-3')

  profileCommits.mockClear()
  await fire(cell, new MouseEvent('pointerover', { bubbles: true }))
  expect(list.dataset.heatColumn).toBe('changeRate')
  await fire(list.querySelector('th[data-column-id="ytd"]')!, new MouseEvent('pointerover', { bubbles: true }))
  expect(list.dataset.heatColumn).toBe('ytd')
  // 非涨跌幅列不铺色。
  await fire(list.querySelector('td[data-column-id="close"]')!, new MouseEvent('pointerover', { bubbles: true }))
  expect(list.dataset.heatColumn).toBeUndefined()
  await fire(cell, new MouseEvent('pointerover', { bubbles: true }))
  expect(list.dataset.heatColumn).toBe('changeRate')
  await fire(list, new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }))
  expect(list.dataset.heatColumn).toBeUndefined()
  // 跨列悬停与离开全程仅操作 DOM dataset，不触发 MarketTable/MarketRow 任何 React 重渲染。
  expect(profileCommits).not.toHaveBeenCalled()
})

it('右区是精简行情：一列常用数据，没有盘口；52 周高低取未复权日 K', async () => {
  const { data } = await setup()
  const list = container.querySelector('dl[aria-label="detail.aside.sections.trade"]')!
  expect(list.querySelectorAll('dt')).toHaveLength(13)
  expect(list.textContent).toContain('columns.close')
  expect(list.textContent).toContain('detail.aside.field.high52w')
  expect(data.loadStockSeries).toHaveBeenCalledWith('000001.SH', '1d', expect.any(AbortSignal), { limit: 250, adjust: 'None' })
  // K 线工具行用指标面板，没有平铺的主图叠加按钮组。
  expect(container.querySelector('.watchlist-market-split-kline-toolbar .watchlist-toolbar-indicator-button')).not.toBeNull()
  // 指标在本地计算，指数与个股一样列出主图叠加与副图。
  expect(container.textContent).toContain('detail.candleOverlays.label')
  expect(container.textContent).toContain('detail.candlePanes.options.VOL')
  expect(data.loadStockSeries).toHaveBeenCalledWith('000001.SH', '1d', expect.any(AbortSignal), { limit: 500, adjust: 'Forward' })
})

it('指数子页：只订排在前面的 40 只，按交易所筛选，切多图后不分栏', async () => {
  const { ui } = await setup('indices')
  expect(setMarketSymbols.mock.lastCall?.[0]).toHaveLength(40)
  const all = rows('market.pages.indices').length
  await click(buttonByText('market.indices.exchanges.BJ'))
  const bj = rows('market.pages.indices')
  expect(bj.length).toBeLessThan(all)
  expect(bj.every(symbol => symbol?.endsWith('.BJ'))).toBe(true)
  expect(container.querySelector('.watchlist-split-gutter')).not.toBeNull()
  await click(buttonByText('market.indices.modes.grid'))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, MARKET_QUOTES_FLUSH_MS)) })
  expect(container.querySelector('.watchlist-split-gutter')).toBeNull()
  expect(container.querySelectorAll('.watchlist-grid-cell').length).toBeGreaterThan(0)
  expect(chart.props.at(-1).showIntradayVwap).toBe(false)
  // 子页切换走 ui：报给历史的位置随之变化。
  await act(async () => ui.setMarketPage('overview'))
  expect(ui.historyLocation()).toBe('market:overview')
  expect(container.querySelector('.watchlist-split-gutter')).not.toBeNull()
})

it('行业子页：等大色块常驻铺色，区间换阈值，选中有外框，右区另列成分股', async () => {
  const { ui, data } = await setup('sectors')
  const block = () => container.querySelector<HTMLButtonElement>('.watchlist-market-block')!
  expect(container.querySelectorAll('.watchlist-market-block').length).toBeGreaterThan(30)
  expect(block().className).toContain('watchlist-heat')
  expect(container.querySelector('section[aria-label="detail.aside.constituents"]')?.className).toContain('h-[30%]')
  expect(data.loadRelatedSecurities).toHaveBeenCalledWith('000032.SH', expect.any(AbortSignal))
  expect(container.querySelector('.watchlist-aside-table')?.textContent).toContain('bank')
  const target = container.querySelector<HTMLButtonElement>('section[aria-label="market.series.theme"] .watchlist-market-block')!
  await click(target)
  expect(target.getAttribute('aria-pressed')).toBe('true')
  expect(target.className).toContain('is-selected')
  await click(buttonByText('market.periods.day20'))
  expect(block().className).toContain('is-up-3')
  const constituentRow = container.querySelector('.watchlist-aside-table tbody tr')!
  await click(constituentRow)
  expect(chart.props.at(-1).detailName).toBe('bank')
  expect(container.querySelector('h3 + p')?.textContent).toBe('600000.SH')
  await fire(constituentRow, new MouseEvent('dblclick', { bubbles: true }))
  expect(ui.getSnapshot().active).toBe('detail:600000.SH')
  await act(async () => ui.activate('market'))
  await fire(constituentRow.querySelector('button')!, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  expect(ui.getSnapshot().active).toBe('detail:600000.SH')
  // 切走子页再回来，回到行业本身的走势，不带回刚才点的成分股。
  await act(async () => ui.activate('market'))
  await click(container.querySelector('.watchlist-aside-table tbody tr')!)
  expect(container.querySelector('h3 + p')?.textContent).toBe('600000.SH')
  // 再点一次已选中的行业，走势回到这个行业。
  await click(target)
  expect(container.querySelector('h3 + p')?.textContent).not.toBe('600000.SH')
  await click(container.querySelector('.watchlist-aside-table tbody tr')!)
  expect(container.querySelector('h3 + p')?.textContent).toBe('600000.SH')
  await act(async () => ui.setMarketPage('overview'))
  await act(async () => ui.setMarketPage('sectors'))
  expect(container.querySelector('h3 + p')?.textContent).toMatch(/^\d{6}\.S[HZ]$/)
  expect(container.querySelector('h3 + p')?.textContent).not.toBe('600000.SH')
})

it('切换行业后忽略旧成分股操作的错误，并清空旧提示', async () => {
  const { runtime } = await setup('sectors')
  const failed = deferred<void>()
  vi.mocked(runtime.mutate).mockReturnValue(failed.promise)

  const row = container.querySelector('.watchlist-aside-table tbody tr')!
  await click(row.querySelector<HTMLButtonElement>('button[aria-label^="search.add"]')!)
  await click(container.querySelectorAll<HTMLButtonElement>('.watchlist-market-block')[1]!)

  await act(async () => {
    failed.reject(new Error('late failure'))
    await Promise.resolve()
  })

  expect(container.querySelector('[role="alert"]')?.textContent ?? '').not.toContain('detail.aside.relatedActions.failed')
})

it('各子页各记一个选中项，切走再回来还是原来那只', async () => {
  const { ui } = await setup()
  await click(table('market.keyIndices.title').querySelector('tr[data-symbol="399001.SZ"]')!)
  await act(async () => ui.setMarketPage('sectors'))
  expect(container.querySelector('h3 + p')?.textContent).toBe('000032.SH')
  await act(async () => ui.setMarketPage('overview'))
  expect(container.querySelector('h3 + p')?.textContent).toBe('399001.SZ')
})

it('分栏槽：可收起右区，窄窗口自动收起且窗口恢复后展开，用户关掉的不擅自出现', async () => {
  await setup()
  const gutter = () => container.querySelector('.watchlist-split-gutter')!
  const right = () => container.querySelector('.watchlist-market-split-view')
  expect(right()).not.toBeNull()
  expect(gutter().querySelector('[data-testid="resize-handle"]')).not.toBeNull()
  // 放不下两区（450 + 450 + 8）。
  bodyWidth = 800; await act(async () => observers.forEach(observer => observer()))
  expect(right()).toBeNull()
  expect(gutter().className).toContain('is-edge-right')
  expect(gutter().querySelector('[data-testid="resize-handle"]')).toBeNull()
  bodyWidth = 1400; await act(async () => observers.forEach(observer => observer()))
  expect(right()).not.toBeNull()
  await click(gutter().querySelector('.watchlist-split-button')!)
  expect(right()).toBeNull()
  bodyWidth = 1600; await act(async () => observers.forEach(observer => observer()))
  expect(right()).toBeNull()
  await click(gutter().querySelector('.watchlist-split-button')!)
  expect(right()).not.toBeNull()
})

it('指数子页列表模式只排序一次，长列表按视口虚拟化只挂载窗口内行节点', async () => {
  viewportConfig.height = 400
  await setup('indices')
  const list = table('market.pages.indices')
  const viewport = list.closest<HTMLElement>('[data-scroll-area-viewport]')!
  const initialRows = rows('market.pages.indices')
  // 约 500 只指数在 400px 视口下仅挂载首屏加缓冲行（不把 500 行全部挂进 DOM）。
  expect(initialRows.length).toBeGreaterThan(10)
  expect(initialRows.length).toBeLessThan(60)
  expect(list.querySelector('tr[data-virtual-spacer="top"]')).toBeNull()
  expect(list.querySelector('tr[data-virtual-spacer="bottom"]')).not.toBeNull()

  // 向下滚动到中段：窗口随之平移，首行卸载并出现顶部与底部占位行。
  const firstSymbol = initialRows[0]
  await act(async () => {
    viewport.scrollTop = 2900
    viewport.dispatchEvent(new Event('scroll'))
  })
  const scrolledRows = rows('market.pages.indices')
  expect(scrolledRows.length).toBeGreaterThan(10)
  expect(scrolledRows.length).toBeLessThan(60)
  expect(scrolledRows).not.toContain(firstSymbol)
  expect(list.querySelector('tr[data-virtual-spacer="top"]')).not.toBeNull()
  expect(list.querySelector('tr[data-virtual-spacer="bottom"]')).not.toBeNull()

  // 点击表头排序时 MarketIndices 与 MarketTable 合计只执行 1 次 sortMarketSymbols（不再双重排序）。
  sortSpy.calls = 0
  await click(list.querySelector('th[data-column-id="changeRate"] button')!)
  expect(sortSpy.calls).toBe(1)
})

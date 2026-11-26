// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import Decimal from 'decimal.js'
import type { Context } from 'cordis'
import { EnvironmentContext, type Environment } from '../src/client/react/context.tsx'
import { Grid, MultiColumn } from '../src/client/react/Layouts.tsx'
import { QuoteHeader, QuotePanel, DetailAside } from '../src/client/react/Quote.tsx'
import { DeleteMenu } from '../src/client/react/DeleteMenu.tsx'
import { createWatchlistService } from '../src/client/services/watchlist-api.ts'

// 菜单用真正的 Radix 根与触发器，覆盖快速右键和命中行；只替换应用其余展示端口。
vi.mock('@ftai/plugin-sdk/app', async () => {
  const menu = await import('@radix-ui/react-context-menu')
  const { createElement, forwardRef } = await import('react')
  const pass = ({ children }: any) => children
  const div = ({ children }: any) => createElement('div', null, children)
  return {
    stockChartOptions: { maIndicators: [], emaIndicators: [], candlePanes: [], intradayPanes: [] },
    useMessages: (scope: unknown) => scope, useOpenInApp: () => vi.fn(),
    Button: forwardRef((props: any, ref) => createElement('button', { ...props, ref })),
    ContextMenu: menu.Root, ContextMenuTrigger: menu.Trigger,
    ContextMenuContent: menu.Content, ContextMenuItem: menu.Item, ContextMenuSeparator: menu.Separator,
    ContextMenuSub: menu.Sub, ContextMenuSubTrigger: menu.SubTrigger, ContextMenuSubContent: menu.SubContent, ContextMenuCheckboxItem: menu.CheckboxItem,
    Tooltip: pass, TooltipTrigger: pass, TooltipContent: div, StockChart: () => null,
    // 分组下拉在这里不展开，只留触发器。
    DropdownMenu: pass, DropdownMenuTrigger: pass, DropdownMenuContent: () => null, DropdownMenuItem: div, DropdownMenuSeparator: () => null,
    Dialog: ({ open, children }: any) => open ? createElement('div', { role: 'dialog' }, children) : null,
    DialogContent: div, DialogHeader: div, DialogFooter: div, DialogTitle: div, DialogDescription: div,
    Input: (props: any) => createElement('input', props),
    ScrollArea: forwardRef(({ children, viewportRef, viewportClassName, scrollbars, ...props }: any, ref) =>
      createElement('div', { ...props, ref }, createElement('div', { ref: viewportRef, tabIndex: 0, 'data-scroll-area-viewport': '' }, children))),
  }
})
let root: Root | undefined, container: HTMLDivElement
const observers: { callback(): void; disconnect: ReturnType<typeof vi.fn> }[] = []
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
function fixture() {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { observers.push({ callback, disconnect: vi.fn() }); this.disconnect = observers.at(-1)!.disconnect }
    observe() {} unobserve() {} disconnect() {}
  })
  const items = Array.from({ length: 6 }, (_, i) => ({ symbol: `${i}.SH`, name: `stock ${i}`, change_rate: null, close: null, board: null, pinned: false }))
  const state = { items, visibleItems: items, sortedItems: items, groups: [] as { id: string; name: string; symbols: string[] }[], activeGroup: null as { id: string; name: string; symbols: string[] } | null, activeGroupId: null, sort: null,
    pending: new Set(), watched: new Set(['0.SH']), loaded: true, connected: false, quotes: {}, marketStatus: 'closed', activeSymbol: '0.SH', candleAdjust: 'Forward' }
  const uiState = { gridInterval: '1d', active: 'detail:0.SH' }
  const environment = {
    runtime: { getSnapshot: () => state, subscribe: () => () => {}, mutate: vi.fn(async () => {}), setGroupMember: vi.fn(), createGroup: vi.fn(),
      isGroupMember: (id: string, symbol: string) => state.groups.some(group => group.id === id && group.symbols.includes(symbol)) },
    ui: { getSnapshot: () => uiState, subscribe: () => () => {}, open: vi.fn() },
    messages: { t: (key: string) => key, d: String, n: String, locale: () => 'zh-CN' },
    data: {}, logger: { warn: vi.fn() },
  } as unknown as Environment
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  const render = async (content: ReturnType<typeof h>) => {
    await act(async () => root!.render(h(EnvironmentContext.Provider, { value: environment }, content)))
  }
  return { state, environment, render }
}
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined
  container?.remove(); observers.length = 0; vi.restoreAllMocks(); vi.unstubAllGlobals()
})
it('多栏先填满可见高度再换栏，隐藏时保持布局，卸载断开观察器', async () => {
  const f = fixture(); let width = 1000
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return { width, height: this.tagName === 'THEAD' ? 24 : this.tagName === 'TR' ? 30 : 144 } as DOMRect
  })
  await f.render(h(MultiColumn, { onDelete() {}, onMenuCloseAutoFocus() {} }))
  const rows = () => Array.from(container.querySelectorAll('table')).map(table => Array.from(table.querySelectorAll('tr[data-symbol]')).map(row => row.getAttribute('data-symbol')))
  expect(rows()).toEqual([['0.SH', '1.SH', '2.SH', '3.SH'], ['4.SH', '5.SH']])
  width = 0; await act(async () => observers.forEach(o => o.callback()))
  expect(rows()[0]).toHaveLength(4)
  width = 1500; await act(async () => observers.forEach(o => o.callback()))
  expect(rows()).toHaveLength(3); expect(rows()[2]).toEqual([])
  await act(async () => root!.unmount()); root = undefined
  expect(observers.every(o => o.disconnect.mock.calls.length === 1)).toBe(true)
})
it('整表快速右键只显示一个菜单，并删除最后命中的当前行；表头不弹出', async () => {
  const f = fixture(), deleted = vi.fn()
  await f.render(h(DeleteMenu, { onDelete: deleted, onCloseAutoFocus() {}, children: h('table', null,
    h('thead', null, h('tr', null, h('th', null, 'header'))),
    h('tbody', null, f.state.items.map(item => h('tr', { key: item.symbol, 'data-symbol': item.symbol }, h('td', null, item.name))))
  ) }))
  const context = async (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })) })
  await context(container.querySelector('th')!); expect(document.querySelectorAll('[role=menu]')).toHaveLength(0)
  await context(container.querySelector('td')!)
  expect(document.body.style.pointerEvents).not.toBe('none')
  await context(container.querySelectorAll('td')[1]!)
  expect(document.querySelectorAll('[role=menu]')).toHaveLength(1)
  // 分隔线之后的最后一项才是删除，前面是分组子菜单的触发项。
  expect(document.querySelector('[role=separator]')).not.toBeNull()
  await act(async () => [...document.querySelectorAll('[role=menuitem]')].at(-1)!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  expect(deleted).toHaveBeenCalledWith(f.state.items[1])
})
it('行右键菜单的分组子菜单勾选后关闭，当前分组下多一项「移出本组」', async () => {
  const f = fixture()
  f.state.groups = [{ id: 'a', name: 'tech', symbols: ['1.SH'] }, { id: 'b', name: 'bank', symbols: [] }]
  f.state.activeGroup = f.state.groups[0]!
  await f.render(h(DeleteMenu, { onDelete() {}, onCloseAutoFocus() {}, children: h('table', null,
    h('tbody', null, f.state.items.map(item => h('tr', { key: item.symbol, 'data-symbol': item.symbol }, h('td', null, item.name))))
  ) }))
  await act(async () => { container.querySelectorAll('td')[1]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })) })
  const items = () => [...document.querySelectorAll('[role=menuitem]')].map(el => el.textContent)
  expect(items()).toEqual(['groups.addTo', 'groups.removeFromGroup', 'deletion.action'])
  await act(async () => document.querySelector('[role=menuitem]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  const boxes = () => [...document.querySelectorAll<HTMLElement>('[role=menuitemcheckbox]')]
  expect(boxes().map(el => [el.textContent, el.getAttribute('aria-checked')])).toEqual([['tech', 'true'], ['bank', 'false']])
  // 已有分组时「新建分组…」在列表下方常驻。
  expect(items()).toContain('groups.createWith')
  await act(async () => boxes()[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  expect(f.environment.runtime.setGroupMember).toHaveBeenLastCalledWith('b', '1.SH', true)
  expect(document.querySelectorAll('[role=menu]')).toHaveLength(0)
  await act(async () => { container.querySelectorAll('td')[1]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })) })
  await act(async () => [...document.querySelectorAll('[role=menuitem]')][1]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  expect(f.environment.runtime.setGroupMember).toHaveBeenLastCalledWith('a', '1.SH', false)
})
it('多栏按显示顺序逐栏填满、序号按位置编号，分组为空时给分组空态', async () => {
  const f = fixture()
  f.state.sortedItems = [...f.state.items].reverse()
  await f.render(h(MultiColumn, { onDelete() {}, onMenuCloseAutoFocus() {} }))
  const rows = [...container.querySelectorAll('tr[data-symbol]')]
  expect(rows[0]!.getAttribute('data-symbol')).toBe('5.SH')
  expect(rows[0]!.querySelector('td')!.textContent).toBe('1')
  f.state.visibleItems = []; f.state.sortedItems = []; f.state.activeGroup = { id: 'a', name: 'tech', symbols: [] }
  await f.render(h(MultiColumn, { onDelete() {}, onMenuCloseAutoFocus() {} }))
  expect(container.textContent).toContain('groups.empty')
})
it('六宫格只翻当前分组，页码随分组条目数走，不随表头排序', async () => {
  const f = fixture()
  f.state.visibleItems = f.state.items.slice(0, 2); f.state.sortedItems = [...f.state.visibleItems].reverse()
  await f.render(h(Grid, { selection: { overlay: null, candlePane: null, intradayPane: null }, ranges: {}, onRange() {}, onSelect() {} }))
  expect(container.querySelectorAll('section')).toHaveLength(2)
  await act(async () => container.querySelectorAll('section')[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
  expect(f.environment.ui.open).toHaveBeenLastCalledWith('0.SH', 'stock 0')
  f.state.visibleItems = []; f.state.sortedItems = []; f.state.activeGroup = { id: 'a', name: 'tech', symbols: [] }
  await f.render(h(Grid, { selection: { overlay: null, candlePane: null, intradayPane: null }, ranges: {}, onRange() {}, onSelect() {} }))
  expect(container.textContent).toContain('groups.empty')
})
it('右栏：指数只留区间涨幅与成分股（注明前 20 只），个股仍是全部区块与相关股票', async () => {
  const f = fixture(), empty = { status: 'empty' }
  const props = (type: string) => ({ symbol: '0.SH', name: 'proof', info: { status: 'ready', data: { type, close: new Decimal(1), updatedAtMillis: 1 } }, detail: empty, description: empty, reports: empty, dividends: empty, range52w: empty, related: empty, onRetry() {} }) as any
  const right = () => Array.from(container.querySelectorAll('[role=tabpanel] section[aria-label]')).map(el => el.getAttribute('aria-label'))
  await f.render(h(DetailAside, props('index')))
  expect(container.textContent).toContain('detail.aside.constituents')
  expect(container.textContent).toContain('detail.aside.constituentsLimit')
  // 指数右栏只留区间涨幅与成分股，财务、披露、行业与公司简介不画
  expect(right()).toEqual(['detail.aside.sections.range'])
  const tabs = () => Array.from(container.querySelectorAll('[role=tab]')).map(el => el.textContent)
  expect(tabs()).toEqual(['detail.aside.tabs.basic', 'detail.aside.tabs.news'])
  expect(container.textContent).not.toContain('detail.aside.introduction')
  await f.render(h(DetailAside, props('stock')))
  expect(container.textContent).toContain('detail.aside.related')
  expect(container.textContent).not.toContain('detail.aside.constituents')
  expect(right()).toEqual(['range', 'indicators', 'profitChart', 'disclosure', 'industry'].map(k => `detail.aside.sections.${k}`))
  expect(container.textContent).toContain('detail.aside.introduction')
  expect(tabs()).toEqual(['detail.aside.tabs.basic', 'detail.aside.tabs.news', 'detail.aside.tabs.dividends'])
})
it('网格双击和容器 Enter 打开焦点详情，格内按钮的 Enter 不另开详情', async () => {
  const f = fixture()
  await f.render(h(Grid, { selection: { overlay: null, candlePane: null, intradayPane: null }, ranges: {}, onRange() {}, onSelect() {} }))
  const grid = container.querySelector('[role=region]')!
  await act(async () => grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect(f.environment.ui.open).toHaveBeenLastCalledWith('0.SH', 'stock 0')
  await act(async () => container.querySelectorAll('section')[1]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
  expect(f.environment.ui.open).toHaveBeenLastCalledWith('1.SH', 'stock 1')
  const button = document.createElement('button'); grid.append(button)
  await act(async () => button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect(f.environment.ui.open).toHaveBeenCalledTimes(2)
})
it('个股停牌状态优先于市场状态，缺少个股状态时回到市场状态', async () => {
  const f = fixture(), props = { name: 'stock', symbol: '0.SH', info: { status: 'ready', data: { close: new Decimal(10), updatedAtMillis: 1 } }, onRetry() {} } as any
  await f.render(h(QuoteHeader, { ...props, securityStatus: 'suspended' }))
  expect(container.textContent).toContain('securityStatus.suspended'); expect(container.textContent).not.toContain('marketStatus.closed')
  // 名称下的代码保留交易所后缀；紧凑档用小一档的字号，过长的名称悬停看全名。
  await f.render(h(QuoteHeader, props)); expect(container.querySelector('h3 + p')?.textContent).toBe('0.SH')
  expect(container.querySelector('h3')?.className).toContain('text-lg')
  await f.render(h(QuoteHeader, { ...props, compact: true }))
  expect(container.querySelector('h3')?.className).toContain('text-base')
  expect(container.querySelector('strong')?.className).toContain('text-xl')
  expect(container.querySelector('h3')?.getAttribute('title')).toBe('stock')
  await f.render(h(QuoteHeader, props)); expect(container.textContent).toContain('marketStatus.closed')
})
it('盘口卖盘按档位取价不再倒序，挂单列为价格 × 股数的金额', async () => {
  const f = fixture(), level = (price: number) => ({ price: new Decimal(price), volume: new Decimal(100) })
  const detail = { status: 'ready', data: { asks: [11, 12, 13, 14, 15].map(level), bids: [10, 9, 8, 7, 6].map(level) } }
  await f.render(h(QuotePanel, { info: { status: 'ready', data: { close: new Decimal(10), updatedAtMillis: 1 } }, detail, onRetry() {} } as any))
  const row = (label: string) => {
    const cell = Array.from(container.querySelectorAll('span')).find(el => el.textContent === label)!
    return [cell.nextElementSibling!.textContent, cell.nextElementSibling!.nextElementSibling!.textContent]
  }
  expect(row('detail.aside.field.ask5')).toEqual(['15', '1500'])
  expect(row('detail.aside.field.ask1')).toEqual(['11', '1100'])
  expect(row('detail.aside.field.bid1')).toEqual(['10', '1000'])
})
it('指数的行情面板不画盘口与个股估值，只列成交、开高低、昨收、PE/PB（个股详情排一列）；非 stacked 再加区间涨幅与 52 周高低', async () => {
  const f = fixture(), detail = { status: 'ready', data: {} }
  const sections = () => Array.from(container.querySelectorAll('section[aria-label]')).map(el => el.getAttribute('aria-label'))
  const fields = () => Array.from(container.querySelectorAll('dt')).map(el => el.textContent)
  const index = { status: 'ready', data: { type: 'index', symbol: '000852.SH', close: new Decimal(10), updatedAtMillis: 1 } }
  const base = ['columns.turnover', 'columns.volume', 'columns.open', 'columns.previousClose', 'columns.high', 'columns.low', 'columns.peTtmdetail.aside.glossary.peTtm', 'columns.pbdetail.aside.glossary.pb']
  await f.render(h(QuotePanel, { info: index, detail, onRetry() {} } as any))
  expect(sections()).toEqual(['detail.aside.sections.trade'])
  expect(fields()).toEqual([...base, 'columns.day5', 'columns.day20', 'columns.day60', 'columns.ytd', 'detail.aside.field.high52w', 'detail.aside.field.low52w'])
  await f.render(h(QuotePanel, { info: index, detail, stacked: true, onRetry() {} } as any))
  expect(fields()).toEqual(base)
  expect(container.querySelector('dl')!.className).toContain('grid-cols-1')
  await f.render(h(QuotePanel, { info: { status: 'ready', data: { type: 'stock', close: new Decimal(10), updatedAtMillis: 1 } }, detail, onRetry() {} } as any))
  expect(sections()).toEqual(['detail.aside.sections.depth', 'detail.aside.sections.trade', 'detail.aside.sections.valuation'])
})
it('已自选的关联股票仍可点击爱心移出，使用原有 runtime 写入门禁', async () => {
  const f = fixture(), empty = { status: 'empty' }
  await f.render(h(DetailAside, { symbol: '0.SH', name: 'proof', info: empty, detail: empty, description: empty, reports: empty, dividends: empty, range52w: empty,
    related: { status: 'ready', data: [{ symbol: '0.SH', name: 'stock 0' }] }, onRetry() {} } as any))
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="search.remove"]')!
  expect(button).not.toBeNull(); expect(button.disabled).toBe(false)
  await act(async () => button.click())
  expect(f.environment.runtime.mutate).toHaveBeenCalledWith('0.SH', false, undefined)
})
it('React 服务只在无结果且有合法中文状态前缀时回退，取消后不再发回退请求', async () => {
  const search = vi.fn().mockResolvedValue({ ok: true, value: [] })
  const api = createWatchlistService({ market: async () => ({ remote: { ftaiMarket: { searchSecurities: search } } }) as unknown as Context, watchlist: vi.fn(), logger: { warn() {} } })
  await api.searchSecurities(' c联亚 ')
  expect(search.mock.calls.map(call => call[0])).toEqual(['c联亚', '联亚'])
  search.mockClear(); await api.searchSecurities('NVIDIA'); expect(search).toHaveBeenCalledTimes(1)
  search.mockClear(); search.mockResolvedValueOnce({ ok: true, value: [{ name: 'ST测试', symbol: '0.SH', symbol_id: '0' }] })
  await api.searchSecurities('ST测试'); expect(search).toHaveBeenCalledTimes(1)
  const controller = new AbortController()
  search.mockClear(); search.mockImplementationOnce(async () => { controller.abort(); return { ok: true, value: [] } })
  await expect(api.searchSecurities('ST测试', controller.signal)).rejects.toThrow()
  expect(search).toHaveBeenCalledTimes(1)
})
it('没有分组时子菜单给「新建分组…」，命名保存后建组并加入这一行，不切换当前列表', async () => {
  const f = fixture()
  await f.render(h(DeleteMenu, { onDelete() {}, onCloseAutoFocus() {}, children: h('table', null,
    h('tbody', null, f.state.items.map(item => h('tr', { key: item.symbol, 'data-symbol': item.symbol }, h('td', null, item.name))))
  ) }))
  await act(async () => { container.querySelectorAll('td')[2]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })) })
  await act(async () => document.querySelector('[role=menuitem]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  const create = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(el => el.textContent === 'groups.createWith')!
  expect(create).toBeDefined()
  await act(async () => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  expect(document.querySelectorAll('[role=menu]')).toHaveLength(0)
  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog.textContent).toContain('groups.createWithHint')
  const input = dialog.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, ' 新能源 ')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(f.environment.runtime.createGroup).toHaveBeenCalledWith('新能源', { symbol: '2.SH', select: false })
  expect(document.querySelector('[role=dialog]')).toBeNull()
})

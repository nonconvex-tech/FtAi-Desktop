// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import Decimal from 'decimal.js'
import { afterEach, expect, it, vi } from 'vitest'
import type { StockQuote, StockSeries } from '@ftai/market-data'
import { Markdown } from '@/components/react/chat/Markdown'
import { StockCard } from '@/components/react/chat/StockCard'
import { Message as MessageView } from '@/components/react/chat/Message'
import { createStockCardSnapshot } from '@/services/stock-quote.service'
import type { StockCardInterval } from '@/types/stock-quote'
import type { Message } from '@/types'
import { hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'

// 走势图本身由 stock-chart 用例覆盖；这里只看卡片把哪份序列交给它。
vi.mock('@/components/react/common/StockChart', () => ({ StockChart: (props: { description: string }) => h('div', { 'data-chart': props.description }) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
async function fixture() { const f = await renderFixture(); cleanup.push(f.dispose); return f }

const quote: StockQuote = {
  instrumentType: 'stock', updatedAtMillis: 1785389247000, symbol: '600519.SH', name: '贵州茅台',
  price: new Decimal('1438.20'), change: new Decimal('12.40'), changePercent: new Decimal('0.87'), previousClose: new Decimal('1425.80'),
  open: new Decimal('1426'), high: new Decimal('1445'), low: new Decimal('1420'), volume: new Decimal('230000000'), turnover: new Decimal('330000000000.12'),
}
const intraday: StockSeries = { kind: 'intraday', points: [{ timeMillis: 1785389247000, price: new Decimal('1438.2'), turnover: new Decimal('100'), volume: new Decimal('10') }] }
const candles: StockSeries = { kind: 'candlesticks', candles: [{ openTimeMillis: 1785300000000, closeTimeMillis: 1785389247000, open: new Decimal('1426'), high: new Decimal('1445'), low: new Decimal('1420'), close: new Decimal('1438.2'), turnover: new Decimal('1'), volume: new Decimal('1') }] }
const all = new Map<StockCardInterval, StockSeries>([['intraday', intraday], ['1d', candles], ['1w', candles], ['1mo', candles]])
const params = { symbol: '600519.SH', interval: '1d' as const, instrumentType: 'stock' as const }
const fence = (body: string) => '```stock-card\n'+body+'\n```'
const card = JSON.stringify(params)

it('Markdown 只把顶层已闭合、参数有效的 stock-card 渲染成卡片，最多 8 张；关掉开关时仍是代码块', async () => {
  const f = await fixture()
  f.services.stockCards.quote.mockReturnValue(new Promise(() => {}))
  await f.render(h(Markdown, { source: [fence(card), fence('{bad'), '```stock-card\n'+card].join('\n\n') }))
  expect(f.el.querySelectorAll('section[aria-label^="正在加载 600519.SH"]')).toHaveLength(1)
  expect(f.el.querySelectorAll('[data-code-block]').length).toBe(2)
  await f.render(h(Markdown, { source: Array.from({ length: 9 }, () => fence(card)).join('\n\n') }))
  expect(f.el.querySelectorAll('section[aria-label^="正在加载"]')).toHaveLength(8)
  await f.render(h(Markdown, { source: fence(card), stockCards: false }))
  expect(f.el.querySelector('section[aria-label^="正在加载"]')).toBeNull(); expect(f.el.querySelector('[data-code-block]')).not.toBeNull()
})

it('历史卡片只从保存的快照恢复，不请求行情；切换周期用快照里的序列', async () => {
  const f = await fixture()
  const snapshot = createStockCardSnapshot('turn-1', 'turn-1:text-0:0', 0, params, quote, all, 1785389250000)!
  await f.render(h(Markdown, { source: fence(card), stockCard: { turnId: 'turn-1', snapshots: [snapshot], captureEnabled: true, onSnapshot: vi.fn() }, stockCardScope: 'text-0' }))
  await settleRender()
  expect(f.services.stockCards.quote).not.toHaveBeenCalled(); expect(f.services.stockCards.series).not.toHaveBeenCalled()
  const section = f.el.querySelector('section')!
  expect(section.textContent).toContain('贵州茅台'); expect(section.textContent).toContain('1,438.20')
  expect(section.querySelector('.text-market-up')).not.toBeNull()
  const day = [...section.querySelectorAll('button')].find(button => button.textContent === '分时')!
  await act(async () => day.click())
  expect(day.getAttribute('aria-pressed')).toBe('true'); expect(section.querySelector('[data-chart]')?.getAttribute('data-chart')).toContain('分时')
  expect(f.services.stockCards.series).not.toHaveBeenCalled()
})

it('新卡取到报价后并行补齐四个周期，保存成功后切到快照；任一周期失败不交出快照', async () => {
  const f = await fixture()
  f.services.stockCards.quote.mockResolvedValue(quote)
  f.services.stockCards.series.mockImplementation(async (_symbol: string, interval: string) => interval === 'intraday' ? intraday : candles)
  const save = vi.fn(async () => true)
  await f.render(h(StockCard, { params, turnId: 'turn-1', cardId: 'turn-1:text-0:0', cardIndex: 0, captureEnabled: true, onSnapshot: save }))
  await settleRender()
  expect(f.services.stockCards.quote).toHaveBeenCalledWith({ symbol: '600519.SH', instrumentType: 'stock' }, expect.any(AbortSignal))
  expect(f.services.stockCards.series.mock.calls.map(call => call[1]).sort()).toEqual(['1d', '1mo', '1w', 'intraday'])
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0]![0]).toMatchObject({ turnId: 'turn-1', cardId: 'turn-1:text-0:0', cardIndex: 0, params })
  expect(f.el.querySelector('[data-chart]')).not.toBeNull()

  await f.render(null)
  f.services.stockCards.series.mockImplementation(async (_symbol: string, interval: string) => { if (interval === '1w') throw new Error('down'); return interval === 'intraday' ? intraday : candles })
  const again = vi.fn(async () => true)
  await f.render(h(StockCard, { params, turnId: 'turn-2', cardId: 'turn-2:content:0', cardIndex: 0, captureEnabled: true, onSnapshot: again }))
  await settleRender()
  expect(again).not.toHaveBeenCalled(); expect(f.el.querySelector('[data-chart]')).not.toBeNull()
})

it('快照先写进宿主再写回消息；同卡并发只写一次，轮次对不上时拒绝', async () => {
  const f = await fixture()
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  await f.app.chat.ensureHistory('a')
  const answer: Message = { id: 'm1', sessionId: 'a', role: 'assistant', content: '', status: 'done', createdAt: 1, turnId: 'turn-1', operation: 'turn', stockCardSnapshotVersion: 1 }
  f.app.workspace.updateMessages('a', () => [answer])
  const snapshot = createStockCardSnapshot('turn-1', 'turn-1:text-0:0', 0, params, quote, all)!
  let finish!: () => void
  f.services.stockCards.chat.saveStockCardSnapshot.mockReturnValue(new Promise<void>(resolve => { finish = resolve }))
  const first = f.app.stockCards.saveSnapshot('a', 'm1', snapshot), second = f.app.stockCards.saveSnapshot('a', 'm1', snapshot)
  expect(first).toBe(second); expect(f.services.stockCards.chat.saveStockCardSnapshot).toHaveBeenCalledTimes(1)
  expect(f.app.workspace.messages.get('a')[0]?.stockCardSnapshots).toBeUndefined()
  await act(async () => { finish(); await first })
  expect(f.app.workspace.messages.get('a')[0]?.stockCardSnapshots?.map(entry => entry.cardId)).toEqual(['turn-1:text-0:0'])
  await expect(f.app.stockCards.saveSnapshot('a', 'm1', { ...snapshot, turnId: 'turn-2' })).rejects.toThrow('stock_card_snapshot_message_mismatch')
})

it('消息按「第几段正文」取快照：助手正文的历史卡片不请求行情，用户消息里的 stock-card 仍是代码块', async () => {
  const f = await fixture()
  const snapshot = createStockCardSnapshot('turn-1', 'turn-1:text-0:0', 0, params, quote, all)!
  const entry = (message: Partial<Message>) => ({ message: { id: 'm', sessionId: 'a', role: 'assistant', content: '', status: 'done', createdAt: 1, ...message } as Message, turnHistory: [], turnContinues: false, turnProgressAnchor: false })
  await f.render(h(MessageView, { entry: entry({ turnId: 'turn-1', operation: 'turn', stockCardSnapshotVersion: 1, stockCardSnapshots: [snapshot], blocks: [{ type: 'text', text: fence(card), itemId: 'stream-item' }] }) }))
  await settleRender()
  expect(f.el.textContent).toContain('贵州茅台'); expect(f.services.stockCards.quote).not.toHaveBeenCalled()
  await f.render(h(MessageView, { entry: entry({ id: 'u', role: 'user', content: fence(card) }) }))
  expect(f.el.querySelector('section[aria-label*="600519.SH"]')).toBeNull(); expect(f.el.querySelector('[data-code-block]')).not.toBeNull()
})

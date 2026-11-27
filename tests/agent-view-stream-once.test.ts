// @vitest-environment jsdom
// 回归：真实画中画核心 + 真实内置浏览器画面源，按 React 的时序取流（渲染后在 layout effect 里 attach），一张卡片只取一路流。
// 背景：画面源 mount 时落点变成 armed、宽高比跟着变，会同步推一次卡片；推送若让核心在 mount 返回前再算一遍，就会对同一张卡片 mount 两次。
import { act, createElement as h, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentView, type ReactAgentView } from '@/stores/react/agent-view'
import type { PersistenceService } from '@/types/persistence'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.restoreAllMocks() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

/** 与真实组件的 CardView 同一时序：渲染出画面容器，layout effect 里交给核心。 */
function Card({ view, entryKey }: { view: ReactAgentView; entryKey: string }) {
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { const node = frame.current; return node ? view.attach(entryKey, node) : undefined }, [view, entryKey])
  return h('div', { ref: frame, 'data-frame': entryKey })
}
function Overlay({ view }: { view: ReactAgentView }) {
  const state = useSyncExternalStore(view.store.subscribe, view.store.getState)
  return h('div', null, state.cards.map(entry => h(Card, { key: entry.key, view, entryKey: entry.key })))
}

async function setup() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const f = await browserRuntimeFixture(cleanup)
  const openStream = vi.fn(async (_webContentsId: number): Promise<MediaStream | null> => ({ getTracks: () => [Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn() })] }) as unknown as MediaStream)
  ;(f.services.guest as { openStream?: typeof openStream }).openStream = openStream
  const values = new Map<string, unknown>()
  const persistence = { get: async (key: string, fallback: unknown) => values.has(key) ? values.get(key) : fallback, set: async (key: string, value: unknown) => { values.set(key, value) } } as unknown as Pick<PersistenceService, 'get' | 'set'>
  const view = createAgentView(persistence)
  cleanup.push(() => view.dispose())
  await view.connect()
  cleanup.push(view.addSource(f.runtime.viewSource))
  view.setCurrentSession('a')
  const el = document.createElement('div'); document.body.append(el)
  const root = createRoot(el)
  cleanup.push(() => { act(() => root.unmount()) })
  const render = () => act(async () => { root.render(h(Overlay, { view })); await flush() })
  /** agent 在本对话开一个页面（停在真实网页上）。 */
  const openPage = () => act(async () => {
    const opened = await f.open('a', 1)
    opened.frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://proof.test/' }))
    await flush()
    return opened
  })
  return { ...f, view, openStream, el, render, openPage }
}

it('先渲染、后有卡片：一张卡片只取一路流，容器里只有一个视频', async () => {
  const t = await setup()
  await t.render()
  await t.openPage()
  await act(async () => { await flush() })
  expect(t.view.store.getState().cards).toHaveLength(1)
  expect(t.openStream).toHaveBeenCalledTimes(1)
  expect(t.el.querySelectorAll('video')).toHaveLength(1)
})

it('先有卡片、后渲染：同样只取一路流；之后光标移动、换图标等推送也不再取流', async () => {
  const t = await setup()
  const { target, frame } = await t.openPage()
  await t.render()
  await act(async () => {
    for (let i = 0; i < 5; i++) t.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: 10 * i, y: 10, phase: i % 2 ? 'click' : 'move' })
    frame.dispatchEvent(Object.assign(new Event('page-favicon-updated'), { favicons: ['https://proof.test/favicon.ico'] }))
    await flush()
  })
  expect(t.openStream).toHaveBeenCalledTimes(1)
  expect(t.el.querySelectorAll('video')).toHaveLength(1)
})

it('画面源推送重入：同一会话两个订阅者，第一个在推送回调里 mount（落点变、宽高比跟着变），两个最后收到的都是 mount 后的整组', async () => {
  const t = await setup()
  const { target, frame } = await t.openPage()
  const latest: { first?: number | null; second?: number | null } = {}
  let enabled = false, stop: (() => void) | undefined
  // 第一个订阅者像核心一样：在推送回调里同步 mount，并且自己防重入（mount 前先占位），只考验画面源的推送。
  cleanup.push(t.runtime.viewSource.watch('a', cards => {
    const card = cards.find(item => item.id === target.tabId)
    latest.first = card?.aspect
    if (enabled && card && !stop) { stop = () => {}; stop = card.mount(document.createElement('div'), () => {}) }
  }))
  cleanup.push(t.runtime.viewSource.watch('a', cards => { latest.second = cards.find(item => item.id === target.tabId)?.aspect }))
  cleanup.push(() => stop?.())
  // 订阅时都还是移出视口的落点；打开开关后由一次普通推送（换图标）触发 mount。
  enabled = true
  await act(async () => { frame.dispatchEvent(Object.assign(new Event('page-favicon-updated'), { favicons: ['https://proof.test/a.ico'] })); await flush() })
  const box = frame.parentElement!, aspect = parseFloat(box.style.width) / parseFloat(box.style.height)
  expect(stop).toBeDefined()
  expect(t.openStream).toHaveBeenCalledTimes(1)
  expect(latest.first).toBeCloseTo(aspect, 5)
  expect(latest.second).toBeCloseTo(aspect, 5)
})

// 内置浏览器取流时落点尺寸不变（不在侧栏显示时尺寸固定：上次的侧栏尺寸，没有就 1280×720），mount 不会再同步推出变了的卡片，上面三条锁不住核心的重入保护了。
// 这一条不依赖内置浏览器：假画面源在 mount 里同步推一次换了宽高比的新卡片（别的画面源都可能这样），核心也只 mount 一次。
it('核心层：画面源在 mount 里同步推一次新卡片时，按 React 时序挂容器，同一张卡片也只 mount 一次', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const values = new Map<string, unknown>()
  const view = createAgentView({ get: async (key: string, fallback: unknown) => values.has(key) ? values.get(key) : fallback, set: async (key: string, value: unknown) => { values.set(key, value) } } as unknown as Pick<PersistenceService, 'get' | 'set'>)
  cleanup.push(() => view.dispose())
  await view.connect()
  const listeners = new Set<(cards: readonly AgentViewCard[]) => void>()
  const push = (aspect: number) => { const next = [card(aspect)]; for (const listener of [...listeners]) listener(next) }
  const mount = vi.fn((_container: HTMLElement) => { push(0.5); return () => {} })
  const card = (aspect: number) => ({ id: 'w1', label: 'App', aspect, activeAt: 1, done: false, cursor: null, mount, focus: () => {} })
  cleanup.push(view.addSource({ watch(sessionId, listener) { if (sessionId !== 'a') { listener([]); return () => {} } listeners.add(listener); listener([card(4 / 3)]); return () => { listeners.delete(listener) } } }))
  view.setCurrentSession('a')
  const el = document.createElement('div'); document.body.append(el)
  const root = createRoot(el)
  cleanup.push(() => { act(() => root.unmount()) })
  await act(async () => { root.render(h(Overlay, { view })); await flush() })
  expect(view.store.getState().cards).toHaveLength(1)
  expect(view.store.getState().cards[0]!.card.aspect).toBe(0.5)
  expect(mount).toHaveBeenCalledTimes(1)
})

describe('这一轮失败、卡片没画面之后重新显示，算新的一轮', () => {
  /** 让容器里的视频出第一帧（readyState 置 2、派发 loadeddata）：出了第一帧画面源才交出画面，核心才算它有画面。 */
  const paint = (el: HTMLElement) => act(async () => {
    const video = el.querySelector('video')!
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 2 })
    video.dispatchEvent(new Event('loadeddata'))
    await flush()
  })
  /** 这一轮取一次、立刻重取一次都失败，之后按 next 的顺序给结果（没列到的都拿到画面）。 */
  async function failedRound(next: (MediaStream | null)[] = []) {
    const t = await setup()
    const ok = t.openStream.getMockImplementation()!
    t.openStream.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    for (const result of next) result === null ? t.openStream.mockResolvedValueOnce(null) : t.openStream.mockImplementationOnce(ok)
    await t.openPage(); await t.render()
    await act(async () => { await flush() })
    const pictured = () => t.view.store.getState().cards[0]!.hasPicture
    expect(t.openStream, '前提：这一轮两次都失败').toHaveBeenCalledTimes(2)
    expect(pictured()).toBe(false)
    return { ...t, pictured }
  }

  it('收起再展开：重新去取，成功就显示画面', async () => {
    const t = await failedRound()
    await act(async () => { t.view.collapse(); await flush() })
    expect(t.openStream, '收着时不取').toHaveBeenCalledTimes(2)
    await act(async () => { t.view.expand(); await flush() })
    expect(t.openStream).toHaveBeenCalledTimes(3)
    await paint(t.el)
    expect(t.pictured()).toBe(true)
    expect(t.el.querySelectorAll('video')).toHaveLength(1)
  })

  it('切走再切回：重新去取，成功就显示画面', async () => {
    const t = await failedRound()
    await act(async () => { t.view.setCurrentSession('b'); await flush() })
    expect(t.openStream).toHaveBeenCalledTimes(2)
    await act(async () => { t.view.setCurrentSession('a'); await flush() })
    expect(t.openStream).toHaveBeenCalledTimes(3)
    await paint(t.el)
    expect(t.pictured()).toBe(true)
    expect(t.el.querySelectorAll('video')).toHaveLength(1)
  })

  it('收起再展开后这一轮的第一次又失败：仍有一次立刻重取的额度，成功就显示画面', async () => {
    const t = await failedRound([null])
    await act(async () => { t.view.collapse(); await flush() })
    await act(async () => { t.view.expand(); await flush() })
    expect(t.openStream, '重新显示后取一次失败、立刻重取一次').toHaveBeenCalledTimes(4)
    await paint(t.el)
    expect(t.pictured()).toBe(true)
    expect(t.el.querySelectorAll('video')).toHaveLength(1)
  })
})

it('agent 先后操作三个标签、叠着三张卡片——只取最前那张的一路流，只有一个视频', async () => {
  const t = await setup()
  // 先有三张卡片再渲染：核心挂容器时三张都在，只该给最前那张取流（边渲染边开页时，每张出现时都当过最前）。
  await t.openPage(); await t.openPage(); await t.openPage()
  await t.render()
  await act(async () => { await flush() })
  expect(t.view.store.getState().cards, '前提：三张都叠着').toHaveLength(3)
  expect(t.openStream).toHaveBeenCalledTimes(1)
  expect(t.el.querySelectorAll('video')).toHaveLength(1)
})

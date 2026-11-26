// @vitest-environment jsdom
// 落点重算合并。
// - 浏览器 store 在同一帧里连续变化多次，只重算一次（卡片、shownTabs 跟着这一次走）；
// - syncGeometry 写完落点样式后，不再把全部落点重读一遍（shownTabs 复用它刚算出的落点）。
// 可观测量：宿主元素的 getBoundingClientRect 被调了几次（每算一次落点读一次），requestAnimationFrame 换成手动推进的假帧。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.restoreAllMocks() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

/** 手动推进的假帧：requestAnimationFrame 只排队，runFrames 时才执行；支持 cancelAnimationFrame。 */
function fakeFrames() {
  let next = 0
  const queue = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { queue.set(++next, callback); return next })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { queue.delete(id) })
  /** 跑完排着的帧（帧里再排的下一帧也跑，最多 10 帧，防止逐帧跟随的动画停不下来），每帧之后清微任务。 */
  return async function runFrames() {
    await flush()
    for (let round = 0; round < 10 && queue.size; round++) {
      const callbacks = [...queue.values()]; queue.clear()
      for (const callback of callbacks) callback(performance.now())
      await flush()
    }
  }
}

/**
 * agent 在会话 a 里开两个标签（各一张卡片）；cards：订阅这个会话的卡片；shown：订阅 shownTabs 的变化。
 * reads 记宿主元素（右栏的落点宿主）被读了几次几何。
 */
async function setup(options: { cards: boolean; shown: boolean }) {
  const runFrames = fakeFrames()
  const f = await browserRuntimeFixture(cleanup)
  const first = await f.open(), second = await f.open()
  // 展开面板使当前活动标签处于 visible，另一个标签处于 parked：验证落点重算复用可见落点且跳过 parked 宿主测量。
  f.runtime.showPanel('a', true)
  const pushed: (readonly AgentViewCard[])[] = []
  if (options.cards) cleanup.push(f.runtime.viewSource.watch('a', cards => { pushed.push(cards) }))
  if (options.shown) cleanup.push(f.runtime.viewSource.onShownChange(() => {}))
  await runFrames()
  const original = f.host.getBoundingClientRect.bind(f.host)
  const reads = vi.fn(() => original())
  f.host.getBoundingClientRect = reads
  const guests = f.layer.querySelectorAll('webview').length
  return { ...f, first: first.target, second: second.target, pushed, reads, guests, runFrames }
}

describe('浏览器 store 在同一帧里连续变化多次，只重算一次', () => {
  it('变 10 次（换图标）与变 1 次读落点的次数相同；卡片只推一次，带着最后一次的结果', async () => {
    const t = await setup({ cards: true, shown: true })
    const id = t.first.tabId
    const change = (n: number) => {
      const state = t.runtime.store.getState(), tab = state.tabs.get(id)!
      t.runtime.store.setState({ tabs: new Map(state.tabs).set(id, { ...tab, faviconUrl: `https://proof.test/${n}.ico` }) })
    }
    change(1); await t.runFrames()
    const once = t.reads.mock.calls.length
    t.reads.mockClear(); t.pushed.length = 0
    for (let n = 2; n <= 11; n++) change(n)
    await t.runFrames()
    expect(t.reads.mock.calls.length, `一帧里变 10 次也只重算一次（变 1 次时读了 ${once} 次）`).toBe(once)
    expect(t.pushed, '卡片只推一次').toHaveLength(1)
    expect(t.pushed[0]!.find(card => card.id === id)?.icon, '推出去的是最后一次的结果').toBe('https://proof.test/11.ico')
  })
})

describe('syncGeometry 写完落点样式后，不再把全部落点重读一遍', () => {
  it('只订阅了 shownTabs：同步一次落点，仅可见标签读一次且跳过 parked 标签（shownTabs 复用刚算出的落点）', async () => {
    const t = await setup({ cards: false, shown: true })
    expect(t.guests, '前提：两个标签（1 可见 + 1 parked）').toBe(2)
    t.runtime.syncGeometry()
    await t.runFrames()
    expect(t.reads.mock.calls.length).toBe(1)
  })
  it('同时订阅了卡片：卡片的宽高比同样复用刚算出的落点，仍仅对可见标签读一次', async () => {
    const t = await setup({ cards: true, shown: true })
    t.runtime.syncGeometry()
    await t.runFrames()
    expect(t.reads.mock.calls.length).toBe(1)
  })
})

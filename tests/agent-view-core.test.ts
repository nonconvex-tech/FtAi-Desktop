// @vitest-environment jsdom
// 画中画核心：显示谁、什么时候显示、什么时候取流、叠放、退场、收起、隐藏与全局开关、位置尺寸的偏好。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentView, type ReactAgentView } from '@/stores/react/agent-view'
import { AGENT_VIEW_KEYS, type AgentViewCard, type AgentViewSource } from '@/lib/agent-view/agent-view-source'
import type { PersistenceService } from '@/types/persistence'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); vi.useRealTimers() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
/** 旧版本记停靠角的偏好键：现在不读也不写。 */
const LEGACY_CORNER_KEY = 'agentView.corner'

/** 内存里的偏好：同一份 values 交给新实例，模拟重启应用。 */
function memoryPrefs(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial))
  const get = vi.fn(async (key: string, fallback: unknown) => values.has(key) ? structuredClone(values.get(key)) : fallback)
  const set = vi.fn(async (key: string, value: unknown) => { values.set(key, structuredClone(value)) })
  return { values, get, set, port: { get, set } as unknown as Pick<PersistenceService, 'get' | 'set'> }
}

/**
 * 假画面源：按会话存卡片；每张卡片的 mount 是同一个 spy，用「挂了几次、停了几次」算正在取流的路数。
 * 挂上就往容器里放一个 video，默认当场交出（立刻画出第一帧）；`pending(id)` 之后挂上的先不交，由 `paint(id)` 交出，
 * `lose(id)` 收回（取流失败）。jsdom 画不了画面，留下的那一帧是空画布，这里只看它在不在、放在哪。
 */
function fakeSource() {
  const sessions = new Map<string, Map<string, AgentViewCard>>()
  const listeners = new Map<string, Set<(cards: readonly AgentViewCard[]) => void>>()
  type Mounted = { container: HTMLElement; video: HTMLVideoElement; onPicture: (picture: HTMLVideoElement | null) => void }
  const mounts = new Map<string, { containers: HTMLElement[]; stops: ReturnType<typeof vi.fn>[]; mounted: Mounted[] }>()
  const focus = new Map<string, ReturnType<typeof vi.fn>>()
  const pending = new Set<string>()
  const list = (sessionId: string) => [...(sessions.get(sessionId)?.values() ?? [])]
  const push = (sessionId: string) => { for (const listener of [...(listeners.get(sessionId) ?? [])]) listener(list(sessionId)) }
  const record = (id: string) => { let item = mounts.get(id); if (!item) mounts.set(id, item = { containers: [], stops: [], mounted: [] }); return item }
  const mountedAt = (id: string, index: number) => mounts.get(id)!.mounted.at(index)!
  const watch = vi.fn((sessionId: string, listener: (cards: readonly AgentViewCard[]) => void) => {
    let set = listeners.get(sessionId); if (!set) listeners.set(sessionId, set = new Set())
    set.add(listener); listener(list(sessionId))
    return vi.fn(() => { listeners.get(sessionId)?.delete(listener) })
  })
  function build(id: string, fields: Partial<AgentViewCard>): AgentViewCard {
    const item = record(id)
    if (!focus.has(id)) focus.set(id, vi.fn())
    return {
      id, label: `${id}.test`, icon: `https://${id}.test/favicon.ico`, aspect: 16 / 10, activeAt: 1, done: false, cursor: null, ...fields,
      mount: (container, onPicture) => {
        const video = document.createElement('video'); container.append(video)
        const stop = vi.fn(() => { video.remove() })
        item.containers.push(container); item.stops.push(stop); item.mounted.push({ container, video, onPicture })
        if (!pending.has(id)) onPicture(video)
        return stop
      },
      focus: focus.get(id)!,
    }
  }
  return {
    source: { watch } satisfies AgentViewSource,
    watch,
    /** 新卡片或改卡片：每次都给新对象（与真实画面源一致），id 不变。 */
    put(sessionId: string, id: string, fields: Partial<AgentViewCard> = {}) {
      let cards = sessions.get(sessionId); if (!cards) sessions.set(sessionId, cards = new Map())
      const previous = cards.get(id)
      cards.set(id, build(id, { ...(previous ? { label: previous.label, icon: previous.icon, aspect: previous.aspect, activeAt: previous.activeAt, done: previous.done, cursor: previous.cursor } : {}), ...fields }))
      push(sessionId)
    },
    remove(sessionId: string, id: string) { sessions.get(sessionId)?.delete(id); push(sessionId) },
    /** 这张卡片此刻有几路在取流（mount 了还没停的）。 */
    streaming(id: string) { const item = mounts.get(id); return item ? item.stops.filter(stop => stop.mock.calls.length === 0).length : 0 },
    mounted(id: string) { return mounts.get(id)?.containers.length ?? 0 },
    stops(id: string) { return mounts.get(id)?.stops ?? [] },
    containers(id: string) { return mounts.get(id)?.containers ?? [] },
    listeners(sessionId: string) { return listeners.get(sessionId)?.size ?? 0 },
    /** 这张卡片之后挂上时先不交画面（还没画出第一帧）。 */
    pending(id: string) { pending.add(id) },
    /** 第 index 次挂上的那一路（默认最近一次）画出第一帧：交出它的 video。 */
    paint(id: string, index = -1) { const mounted = mountedAt(id, index); mounted.onPicture(mounted.video) },
    /** 最近挂上的那一路没了画面（取流失败、中途断了）。 */
    lose(id: string) { mountedAt(id, -1).onPicture(null) },
  }
}

/** 模拟组件：每次状态变化后，为列出的卡片各挂一个容器，不再列出的撤掉。收起时卡片仍列出，容器也照挂，核心自己决定停流。 */
function renderer(view: ReactAgentView) {
  const attached = new Map<string, { container: HTMLElement; detach: () => void }>()
  const render = () => {
    const keys = new Set(view.store.getState().cards.map(entry => entry.key))
    for (const [key, item] of [...attached]) if (!keys.has(key)) { attached.delete(key); item.detach() }
    for (const key of keys) if (!attached.has(key)) { const container = document.createElement('div'); attached.set(key, { container, detach: () => {} }); attached.get(key)!.detach = view.attach(key, container) }
  }
  const stop = view.store.subscribe(render)
  cleanup.push(() => { stop(); for (const item of attached.values()) item.detach() })
  render()
  /** 停止自动渲染：之后由测试自己挂容器。 */
  return { attached, render, stop, containerOf: (key: string) => attached.get(key)?.container }
}

async function setup(prefs = memoryPrefs(), current: string | null = 'a') {
  const view = createAgentView(prefs.port)
  cleanup.push(() => view.dispose())
  await view.connect()
  const src = fakeSource()
  const removeSource = view.addSource(src.source)
  view.setCurrentSession(current)
  const ui = renderer(view)
  const state = () => view.store.getState()
  const ids = () => state().cards.map(entry => entry.card.id)
  return { view, src, prefs, ui, state, ids, removeSource }
}

describe('场景：agent 在本对话里开始操控（包括只截图、读页面）', () => {
  it('当前对话第一次有卡片：画中画出现，卡片取流，容器是画中画给的那个', async () => {
    const t = await setup()
    expect(t.state().visible).toBe(false)
    t.src.put('a', 'tab1')
    expect(t.state().visible).toBe(true)
    expect(t.state().collapsed).toBe(false)
    expect(t.ids()).toEqual(['tab1'])
    expect(t.src.streaming('tab1')).toBe(1)
    expect(t.src.containers('tab1')[0]!.parentElement, '画面源的容器放在画中画给的画面层里').toBe(t.ui.containerOf(t.state().cards[0]!.key))
  })
  it('卡片字段变化（光标移动、宽高比、图标）只更新卡片，不重启取流', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    for (let i = 0; i < 10; i++) t.src.put('a', 'tab1', { cursor: { x: i / 10, y: 0.5, pulse: i } })
    t.src.put('a', 'tab1', { aspect: 1, icon: 'https://other.test/icon.png' })
    expect(t.src.mounted('tab1')).toBe(1)
    expect(t.src.streaming('tab1')).toBe(1)
    expect(t.state().cards[0]!.card).toMatchObject({ aspect: 1, icon: 'https://other.test/icon.png', cursor: { x: 0.9, y: 0.5, pulse: 9 } })
  })
})

describe('场景：只显示当前打开着的对话', () => {
  it('切到别的对话或新聊天页：不显示、停止取流；切回来恢复显示和取流', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    t.view.setCurrentSession('b')
    expect(t.state().visible).toBe(false); expect(t.state().cards).toEqual([]); expect(t.src.streaming('tab1')).toBe(0)
    t.view.setCurrentSession(null)
    expect(t.state().visible).toBe(false); expect(t.src.streaming('tab1')).toBe(0)
    t.view.setCurrentSession('a')
    expect(t.state().visible).toBe(true); expect(t.ids()).toEqual(['tab1']); expect(t.src.streaming('tab1')).toBe(1)
  })
  it('别的对话的卡片不出现在当前对话里', async () => {
    const t = await setup()
    t.src.put('b', 'tabB')
    expect(t.state().visible).toBe(false)
    t.view.setCurrentSession('b')
    expect(t.ids()).toEqual(['tabB'])
  })
  it('子 agent 会话的卡片不出现在父对话的画中画里', async () => {
    const t = await setup()
    t.src.put('sub-agent-1', 'tabSub')
    expect(t.state().visible).toBe(false)
    expect(t.state().cards).toEqual([])
    expect(t.src.streaming('tabSub')).toBe(0)
  })
})

describe('场景：agent 先后操作两个标签，两张卡片叠放，最近操作的在最前', () => {
  it('按 activeAt 从新到旧排，再次操作旧的那张就排到最前', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 100 })
    t.src.put('a', 'tab2', { activeAt: 200 })
    expect(t.ids()).toEqual(['tab2', 'tab1'])
    t.src.put('a', 'tab1', { activeAt: 300 })
    expect(t.ids()).toEqual(['tab1', 'tab2'])
    // 只有叠在最前的那张取流。
    expect(t.src.streaming('tab1')).toBe(1); expect(t.src.streaming('tab2')).toBe(0)
  })
  it('叠放上限 5 张（参考 Codex 实测，原来 3 张）：第 6 张不显示也不取流；前面的退场后它补上来（排在后面，也不取流）', async () => {
    const t = await setup()
    const ids = ['tab1', 'tab2', 'tab3', 'tab4', 'tab5', 'tab6']
    for (const [index, id] of ids.entries()) t.src.put('a', id, { activeAt: 100 + index })
    expect(t.ids()).toEqual(['tab6', 'tab5', 'tab4', 'tab3', 'tab2'])
    expect(t.src.streaming('tab1')).toBe(0)
    // 只有最前的 tab6 取流。
    expect(['tab2', 'tab3', 'tab4', 'tab5', 'tab6'].map(id => t.src.streaming(id))).toEqual([0, 0, 0, 0, 1])
    t.src.remove('a', 'tab3')
    expect(t.ids()).toEqual(['tab6', 'tab5', 'tab4', 'tab2', 'tab1'])
    expect(t.src.streaming('tab3')).toBe(0)
    expect(t.src.streaming('tab1')).toBe(0); expect(t.src.streaming('tab6')).toBe(1)
  })
  it('不同画面源的卡片 id 相同也各算一张，key 不同', async () => {
    const t = await setup(), other = fakeSource()
    t.view.addSource(other.source)
    t.src.put('a', 'same', { activeAt: 1 }); other.put('a', 'same', { activeAt: 2 })
    expect(t.state().cards).toHaveLength(2)
    expect(new Set(t.state().cards.map(entry => entry.key)).size).toBe(2)
    // other 的那张后操作、在最前，只有它取流。
    expect(t.src.streaming('same')).toBe(0); expect(other.streaming('same')).toBe(1)
  })
})

describe('只有叠在最前的那张卡片取流', () => {
  // 卡片是一张张出现的，每张出现时都当过最前、挂过流；这里断言的是此刻谁在取流。
  it('叠着三张：只有最前那张在取流，后面两张没有', async () => {
    const t = await setup()
    for (const [index, id] of ['tab1', 'tab2', 'tab3'].entries()) t.src.put('a', id, { activeAt: 100 + index })
    expect(t.ids()).toEqual(['tab3', 'tab2', 'tab1'])
    expect(t.src.streaming('tab3')).toBe(1)
    expect(t.src.streaming('tab2'), '后面的卡片不取流').toBe(0); expect(t.src.streaming('tab1')).toBe(0)
  })
  it('最前那张退场（满 30 秒）：下一张轮到最前时开始取流，离开最前的那张停流', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2, done: true })
    expect(t.src.streaming('tab2')).toBe(1)
    expect(t.src.streaming('tab1'), '不在最前时不取流').toBe(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(t.ids()).toEqual(['tab1'])
    expect(t.src.streaming('tab2')).toBe(0); expect(t.src.stops('tab2').every(stop => stop.mock.calls.length === 1)).toBe(true)
    expect(t.src.streaming('tab1'), '轮到最前就开始取流').toBe(1)
  })
  it('最前那张被压掉：下一张轮到最前时开始取流；不再被压掉、回到最前时，原来那张又停流', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2 })
    expect(t.src.streaming('tab1'), '不在最前时不取流').toBe(0)
    t.view.setSuppressed(t.src.source, new Set(['tab2']))
    expect(t.ids()).toEqual(['tab1'])
    expect(t.src.streaming('tab2')).toBe(0); expect(t.src.streaming('tab1')).toBe(1)
    t.view.setSuppressed(t.src.source, new Set())
    expect(t.ids()).toEqual(['tab2', 'tab1'])
    expect(t.src.streaming('tab2')).toBe(1); expect(t.src.streaming('tab1'), '离开最前就停流').toBe(0)
  })
  it('再次操作后面的那张，它排到最前：它开始取流，原来最前的那张停流', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2 })
    expect(t.src.streaming('tab1'), '不在最前时不取流').toBe(0)
    t.src.put('a', 'tab1', { activeAt: 3 })
    expect(t.src.streaming('tab1')).toBe(1); expect(t.src.streaming('tab2')).toBe(0)
  })
})

describe('场景：这个对话的浏览器侧栏正展开、显示着被控标签（按卡片压掉）', () => {
  const only = (...ids: string[]) => new Set(ids)
  it('被压掉的那张不显示、不取流；只有它一张时画中画不出现；收起侧栏或切到别的标签后它立刻出现并取流', async () => {
    const t = await setup()
    t.view.setSuppressed(t.src.source, only('tab1'))
    t.src.put('a', 'tab1')
    expect(t.state().visible).toBe(false); expect(t.state().cards).toEqual([]); expect(t.src.streaming('tab1')).toBe(0)
    t.view.setSuppressed(t.src.source, only())
    expect(t.state().visible).toBe(true); expect(t.ids()).toEqual(['tab1']); expect(t.src.streaming('tab1')).toBe(1)
    t.view.setSuppressed(t.src.source, only('tab1'))
    expect(t.state().visible).toBe(false); expect(t.src.streaming('tab1')).toBe(0)
  })
  it('同一对话的其他被控卡片照常显示、照常取流', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2 })
    t.view.setSuppressed(t.src.source, only('tab2'))
    expect(t.state().visible).toBe(true)
    expect(t.ids()).toEqual(['tab1'])
    expect(t.src.streaming('tab1')).toBe(1); expect(t.src.streaming('tab2')).toBe(0)
  })
  it('场景：侧栏显示着同一对话的另一个标签，agent 在操作没显示的那个——画中画照常显示被控标签', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    // 侧栏显示的是用户自己的标签 user-tab，它没有卡片。
    t.view.setSuppressed(t.src.source, only('user-tab'))
    expect(t.state().visible).toBe(true); expect(t.ids()).toEqual(['tab1']); expect(t.src.streaming('tab1')).toBe(1)
  })
  it('被压掉的卡片不占叠放的 5 个名额，后面的卡片补上来（上限改为 5）', async () => {
    const t = await setup()
    const ids = ['tab1', 'tab2', 'tab3', 'tab4', 'tab5', 'tab6']
    for (const [index, id] of ids.entries()) t.src.put('a', id, { activeAt: 100 + index })
    t.view.setSuppressed(t.src.source, only('tab6'))
    expect(t.ids()).toEqual(['tab5', 'tab4', 'tab3', 'tab2', 'tab1'])
    // 补上来的 tab1 排在最后，不取流；最前的 tab5 取流。
    expect(t.src.streaming('tab1')).toBe(0); expect(t.src.streaming('tab5')).toBe(1); expect(t.src.streaming('tab6')).toBe(0)
  })
  it('按画面源压：另一个画面源里 id 相同的卡片不受影响', async () => {
    const t = await setup(), other = fakeSource()
    t.view.addSource(other.source)
    t.src.put('a', 'same', { activeAt: 1 }); other.put('a', 'same', { activeAt: 2 })
    t.view.setSuppressed(t.src.source, only('same'))
    expect(t.state().cards).toHaveLength(1)
    expect(t.src.streaming('same')).toBe(0); expect(other.streaming('same')).toBe(1)
  })
  it('被压掉不算隐藏：顶栏不出现「操控中」；隐藏了的对话里只剩被压掉的卡片时也不出现', async () => {
    const t = await setup()
    t.src.put('a', 'tab1'); t.view.setSuppressed(t.src.source, only('tab1'))
    expect(t.state().indicators.has('a')).toBe(false)
    await t.view.hideSession('a')
    expect(t.state().indicators.has('a')).toBe(false)
    t.src.put('a', 'tab2', { activeAt: 5 })
    expect(t.state().indicators.has('a')).toBe(true)
  })
})

describe('场景：本轮结束，卡片显示完成效果，约 30 秒后退场', () => {
  it('done 起 30 秒内仍显示（带 done），满 30 秒退场并停止取流', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1')
    t.src.put('a', 'tab1', { done: true, cursor: null })
    expect(t.state().cards[0]!.card.done).toBe(true)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(t.ids()).toEqual(['tab1']); expect(t.src.streaming('tab1')).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.state().cards).toEqual([]); expect(t.state().visible).toBe(false); expect(t.src.streaming('tab1')).toBe(0)
  })
  it('30 秒内又被操作（done 回到 false）就不退场；再次 done 重新计 30 秒', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { done: true })
    await vi.advanceTimersByTimeAsync(20_000)
    t.src.put('a', 'tab1', { done: false })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.ids()).toEqual(['tab1'])
    t.src.put('a', 'tab1', { done: true })
    await vi.advanceTimersByTimeAsync(29_999)
    expect(t.ids()).toEqual(['tab1'])
    await vi.advanceTimersByTimeAsync(1)
    expect(t.state().cards).toEqual([])
  })
  it('只退场到时的那张，没结束的照常显示', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1, done: true })
    await vi.advanceTimersByTimeAsync(10_000)
    t.src.put('a', 'tab2', { activeAt: 2 })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.ids()).toEqual(['tab2']); expect(t.state().visible).toBe(true)
    expect(t.src.streaming('tab1')).toBe(0); expect(t.src.streaming('tab2')).toBe(1)
  })
  it('退场按变 done 的时刻算：切走 10 秒、40 秒时切回来，这张卡片不再显示', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { done: true })
    await vi.advanceTimersByTimeAsync(10_000)
    t.view.setCurrentSession('b')
    await vi.advanceTimersByTimeAsync(30_000)
    t.view.setCurrentSession('a')
    expect(t.state().cards).toEqual([]); expect(t.state().visible).toBe(false); expect(t.src.streaming('tab1')).toBe(0)
  })
})

describe('场景：点「收起」与点胶囊', () => {
  it('收起：缩成胶囊（仍出现，卡片仍列出供胶囊画图标），停止取流；点胶囊原地展开，恢复取流', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2 })
    t.view.collapse()
    expect(t.state().collapsed).toBe(true); expect(t.state().visible).toBe(true)
    expect(t.ids()).toEqual(['tab2', 'tab1'])
    expect(t.src.streaming('tab1') + t.src.streaming('tab2')).toBe(0)
    t.view.expand()
    expect(t.state().collapsed).toBe(false)
    // 展开后只有最前的 tab2 取流。
    expect(t.src.streaming('tab1')).toBe(0); expect(t.src.streaming('tab2')).toBe(1)
  })
  it('收起状态不写进偏好，重启后是展开的', async () => {
    const prefs = memoryPrefs()
    const t = await setup(prefs)
    t.src.put('a', 'tab1'); await flush(); t.prefs.set.mockClear()
    t.view.collapse(); await flush()
    expect(t.prefs.set).not.toHaveBeenCalled()
    t.view.dispose()
    const next = await setup(prefs)
    next.src.put('a', 'tab1')
    expect(next.state().collapsed).toBe(false); expect(next.src.streaming('tab1')).toBe(1)
  })
  it('收起状态按对话分：a 收着时切到 b，b 是展开的；切回 a 仍收着', async () => {
    const t = await setup()
    t.src.put('a', 'tab1'); t.src.put('b', 'tabB')
    t.view.collapse()
    t.view.setCurrentSession('b')
    expect(t.state().collapsed).toBe(false); expect(t.src.streaming('tabB')).toBe(1)
    t.view.setCurrentSession('a')
    expect(t.state().collapsed).toBe(true); expect(t.src.streaming('tab1')).toBe(0)
  })
})

describe('场景：当前对话收着，后台另一个对话开始新一轮', () => {
  it('当前对话保持收起，不取流', async () => {
    const t = await setup()
    t.view.setRunningSessions(['b'])
    t.src.put('a', 'tab1')
    t.src.put('b', 'tabB', { done: true })
    t.view.collapse()
    t.src.put('b', 'tabB', { done: false })
    t.src.put('b', 'tabB2', { activeAt: 9 })
    expect(t.state().collapsed).toBe(true)
    expect(t.src.streaming('tab1')).toBe(0)
  })
})

describe('场景：上一轮收起了，下一轮开始操控，画中画重新展开', () => {
  it('从「没有进行中的卡片」变成「有」时重新展开并取流', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    t.src.put('a', 'tab1', { done: true })
    t.view.collapse()
    t.src.put('a', 'tab1', { done: false })
    expect(t.state().collapsed).toBe(false); expect(t.src.streaming('tab1')).toBe(1)
  })
  it('上一轮的卡片都退场后，下一轮出现新卡片时是展开的', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { done: true })
    t.view.collapse()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(t.state().visible).toBe(false)
    t.src.put('a', 'tab2', { activeAt: 5 })
    expect(t.state().visible).toBe(true); expect(t.state().collapsed).toBe(false); expect(t.src.streaming('tab2')).toBe(1)
  })
  it('同一轮里又多操作一个标签不算下一轮开始：保持收起', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 })
    t.view.collapse()
    t.src.put('a', 'tab2', { activeAt: 2 })
    expect(t.state().collapsed).toBe(true)
    expect(t.src.streaming('tab1') + t.src.streaming('tab2')).toBe(0)
  })
})

describe('场景：选「只隐藏这个对话」', () => {
  it('这个对话不再显示、停止取流，顶栏出现「操控中」；点它重新显示', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    await t.view.hideSession('a')
    expect(t.state().visible).toBe(false); expect(t.src.streaming('tab1')).toBe(0)
    expect(t.state().indicators.has('a')).toBe(true)
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.sessions)).toMatchObject({ a: 'hidden' })
    await t.view.showSession('a')
    expect(t.state().visible).toBe(true); expect(t.src.streaming('tab1')).toBe(1)
    expect(t.state().indicators.has('a')).toBe(false)
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.sessions)).toMatchObject({ a: 'shown' })
  })
  it('重启应用后这个对话仍是隐藏的，别的对话不受影响', async () => {
    const prefs = memoryPrefs()
    const first = await setup(prefs)
    first.src.put('a', 'tab1')
    await first.view.hideSession('a')
    first.view.dispose()
    const second = await setup(prefs)
    second.src.put('a', 'tab1'); second.src.put('b', 'tabB')
    expect(second.state().sessions.a).toBe('hidden')
    expect(second.state().visible).toBe(false); expect(second.state().indicators.has('a')).toBe(true); expect(second.src.streaming('tab1')).toBe(0)
    second.view.setCurrentSession('b')
    expect(second.state().visible).toBe(true); expect(second.src.streaming('tabB')).toBe(1)
  })
})

describe('场景：选「隐藏全部在跑的对话」', () => {
  it('此刻有卡片的对话都记成隐藏并打开全局开关；没卡片的对话不记；各自顶栏出现「操控中」', async () => {
    const t = await setup()
    t.view.setRunningSessions(['a', 'b', 'c'])
    t.src.put('a', 'tab1'); t.src.put('b', 'tabB')
    await t.view.hideAllRunning()
    expect(t.state().alwaysHide).toBe(true)
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.alwaysHide)).toBe(true)
    const sessions = t.prefs.values.get(AGENT_VIEW_KEYS.sessions) as Record<string, string>
    expect(sessions).toMatchObject({ a: 'hidden', b: 'hidden' })
    expect(sessions).not.toHaveProperty('c')
    expect(t.state().visible).toBe(false); expect(t.src.streaming('tab1')).toBe(0)
    expect(t.state().indicators.has('a')).toBe(true); expect(t.state().indicators.has('b')).toBe(true); expect(t.state().indicators.has('c')).toBe(false)
    t.view.setCurrentSession('b')
    expect(t.state().visible).toBe(false); expect(t.src.streaming('tabB')).toBe(0)
  })
})

describe('场景：设置里打开「总是隐藏画中画」', () => {
  it('所有对话都不弹画中画，也不取流；有卡片的对话顶栏出现「操控中」；关掉后恢复', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    await t.view.setAlwaysHide(true)
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.alwaysHide)).toBe(true)
    expect(t.state().visible).toBe(false); expect(t.src.streaming('tab1')).toBe(0)
    expect(t.state().indicators.has('a')).toBe(true)
    t.src.put('b', 'tabB'); t.view.setCurrentSession('b')
    expect(t.state().visible).toBe(false); expect(t.src.streaming('tabB')).toBe(0)
    t.view.setCurrentSession('a')
    await t.view.setAlwaysHide(false)
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.alwaysHide)).toBe(false)
    expect(t.state().visible).toBe(true); expect(t.src.streaming('tab1')).toBe(1)
  })
})

describe('场景：「总是隐藏画中画」开着，点某个对话顶栏的「操控中」', () => {
  it('这个对话显示画中画，全局开关随之关闭；之前单独隐藏过的对话仍然隐藏', async () => {
    const t = await setup()
    t.src.put('a', 'tab1'); t.src.put('b', 'tabB')
    await t.view.hideSession('b')
    await t.view.setAlwaysHide(true)
    await t.view.showSession('a')
    expect(t.state().alwaysHide).toBe(false); expect(t.prefs.values.get(AGENT_VIEW_KEYS.alwaysHide)).toBe(false)
    expect(t.state().sessions.a).toBe('shown')
    expect(t.state().visible).toBe(true); expect(t.src.streaming('tab1')).toBe(1)
    t.view.setCurrentSession('b')
    expect(t.state().visible).toBe(false); expect(t.state().indicators.has('b')).toBe(true)
  })
})

describe('场景：「总是隐藏画中画」开着时某个对话第一次被操控，之后关掉全局开关', () => {
  it('第一次有卡片时记成隐藏；关掉全局开关后仍不显示，要点它的「操控中」才显示', async () => {
    const t = await setup()
    await t.view.setAlwaysHide(true)
    t.src.put('a', 'tab1')
    await flush()
    expect(t.state().sessions.a).toBe('hidden')
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.sessions)).toMatchObject({ a: 'hidden' })
    await t.view.setAlwaysHide(false)
    expect(t.state().visible).toBe(false); expect(t.state().indicators.has('a')).toBe(true)
    await t.view.showSession('a')
    expect(t.state().visible).toBe(true)
  })
  it('全局开关关着时第一次有卡片记成显示', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    await flush()
    expect(t.state().sessions.a).toBe('shown')
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.sessions)).toMatchObject({ a: 'shown' })
  })
  it('已有记录的不改：之前记成显示的对话，开着全局开关再被操控仍记显示，关掉开关后照常显示', async () => {
    const t = await setup(memoryPrefs({ [AGENT_VIEW_KEYS.sessions]: { a: 'shown' } }))
    await t.view.setAlwaysHide(true)
    t.src.put('a', 'tab1')
    await flush()
    expect(t.state().sessions.a).toBe('shown')
    await t.view.setAlwaysHide(false)
    expect(t.state().visible).toBe(true)
  })
  it('在跑的后台对话第一次有卡片时也记下默认值', async () => {
    const t = await setup()
    await t.view.setAlwaysHide(true)
    t.view.setRunningSessions(['b'])
    t.src.put('b', 'tabB')
    await flush()
    expect(t.state().sessions.b).toBe('hidden')
    await t.view.setAlwaysHide(false)
    t.view.setCurrentSession('b')
    expect(t.state().visible).toBe(false)
  })
})

describe('补充：对话顶栏的「操控中」只在这个对话有卡片、并且画中画被隐藏时出现', () => {
  it('隐藏了但没有卡片：不出现；有卡片：出现；卡片退场：消失', async () => {
    vi.useFakeTimers()
    const t = await setup()
    await t.view.hideSession('a')
    expect(t.state().indicators.has('a')).toBe(false)
    t.src.put('a', 'tab1')
    expect(t.state().indicators.has('a')).toBe(true)
    t.src.put('a', 'tab1', { done: true })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(t.state().indicators.has('a')).toBe(false)
  })
  it('显示着（没隐藏）时不出现', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    expect(t.state().indicators.size).toBe(0)
  })
})

describe('场景：每一轮从右上角打开，调过的大小记进偏好', () => {
  // state.width 记的是卡片「长边」，范围 240～400；默认长边 272（对齐「来源」卡片）。
  it('场景：第一次出现——右上角、长边 272', async () => {
    const t = await setup()
    expect(t.state()).toMatchObject({ corner: 'top-right', width: 272, alwaysHide: false, ready: true })
  })
  it('偏好是坏数据时回落默认值，不报错', async () => {
    const t = await setup(memoryPrefs({
      // 停靠角的键已退役，存着坏数据也不读。
      [LEGACY_CORNER_KEY]: 'middle', [AGENT_VIEW_KEYS.width]: 'wide', [AGENT_VIEW_KEYS.alwaysHide]: 'yes',
      [AGENT_VIEW_KEYS.sessions]: { a: 'hidden', b: 'maybe', c: 1 },
    }))
    expect(t.state()).toMatchObject({ corner: 'top-right', width: 272, alwaysHide: false })
    expect(t.state().sessions).toEqual({ a: 'hidden' })
  })
  it('sessions 不是对象时当作没有记录', async () => {
    const t = await setup(memoryPrefs({ [AGENT_VIEW_KEYS.sessions]: ['a'] }))
    expect(t.state().sessions).toEqual({})
  })
})

describe('取流的资源回收', () => {
  it('组件撤掉画面层：停止取流、撤掉给画面源的容器；重复撤销不重复停；重新挂上再取流', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    const key = t.state().cards[0]!.key, frame = document.createElement('div')
    // 组件换了一个新画面层：先撤旧的，之后由测试自己挂。
    t.ui.stop()
    t.ui.attached.get(key)!.detach(); t.ui.attached.delete(key)
    expect(t.src.streaming('tab1')).toBe(0)
    const detach = t.view.attach(key, frame)
    expect(t.src.streaming('tab1')).toBe(1); expect(t.src.containers('tab1').at(-1)!.parentElement).toBe(frame)
    detach(); detach()
    expect(t.src.streaming('tab1')).toBe(0)
    expect(frame.contains(t.src.containers('tab1').at(-1)!), '给画面源的容器随之撤掉').toBe(false)
    expect(t.src.stops('tab1').every(stop => stop.mock.calls.length === 1)).toBe(true)
  })
  it('每个停止函数只调用一次：收起、展开、切走、卡片消失、销毁轮着来', async () => {
    const t = await setup()
    t.src.put('a', 'tab1'); t.src.put('a', 'tab2', { activeAt: 2 })
    t.view.collapse(); t.view.expand(); t.view.setCurrentSession('b'); t.view.setCurrentSession('a')
    t.src.remove('a', 'tab2')
    t.view.dispose()
    for (const id of ['tab1', 'tab2']) {
      expect(t.src.streaming(id)).toBe(0)
      expect(t.src.stops(id).every(stop => stop.mock.calls.length === 1)).toBe(true)
    }
  })
  it('撤销画面源：它的卡片立刻消失并停止取流，取消订阅', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    t.removeSource()
    expect(t.state().cards).toEqual([]); expect(t.state().visible).toBe(false)
    expect(t.src.streaming('tab1')).toBe(0)
    expect(t.src.listeners('a')).toBe(0)
  })
  it('销毁：停止所有取流，取消所有订阅', async () => {
    const t = await setup()
    t.view.setRunningSessions(['b'])
    t.src.put('a', 'tab1'); t.src.put('b', 'tabB')
    t.view.dispose()
    expect(t.src.streaming('tab1')).toBe(0)
    expect(t.src.listeners('a') + t.src.listeners('b')).toBe(0)
  })
  it('切走后不再订阅那个对话（既不是当前也不在跑）', async () => {
    const t = await setup()
    t.view.setCurrentSession('b')
    expect(t.src.listeners('a')).toBe(0)
    expect(t.src.listeners('b')).toBe(1)
  })
})

describe('场景：选「隐藏全部在跑的对话」时，有的对话本轮已结束、卡片还在 30 秒退场期', () => {
  it('也算在跑，一起记成隐藏', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.view.setRunningSessions(['a', 'b'])
    t.src.put('a', 'tab1'); t.src.put('b', 'tabB')
    t.src.put('b', 'tabB', { done: true })
    // b 的这一轮结束，不再在跑的名单里。
    t.view.setRunningSessions(['a'])
    await vi.advanceTimersByTimeAsync(10_000)
    await t.view.hideAllRunning()
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.sessions)).toMatchObject({ a: 'hidden', b: 'hidden' })
  })
  it('卡片已经退场（过了 30 秒）的对话不算，保持原来的记录', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.view.setRunningSessions(['a', 'b'])
    t.src.put('a', 'tab1'); t.src.put('b', 'tabB')
    await flush()
    t.src.put('b', 'tabB', { done: true })
    t.view.setRunningSessions(['a'])
    await vi.advanceTimersByTimeAsync(30_000)
    await t.view.hideAllRunning()
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.sessions)).toMatchObject({ a: 'hidden', b: 'shown' })
  })
})

describe('场景：会话被接替（换成新的会话 id）', () => {
  it('这个对话记的显示/隐藏跟到新会话：旧 id 的记录挪到新 id，写进偏好', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    await t.view.hideSession('a')
    await t.view.moveSession('a', 'a2')
    expect(t.state().sessions).toEqual({ a2: 'hidden' })
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.sessions)).toEqual({ a2: 'hidden' })
  })
  it('卡片随画面源迁到新会话后，切到新会话按挪过来的记录显示或隐藏', async () => {
    const t = await setup()
    t.src.put('a', 'tab1'); t.src.put('b', 'tabB')
    await t.view.hideSession('b')
    // 画面源把 b 的卡片迁到 b2（内置浏览器的 moveSession），应用随后切到新会话。
    t.src.remove('b', 'tabB'); t.src.put('b2', 'tabB')
    await t.view.moveSession('b', 'b2')
    t.view.setCurrentSession('b2')
    expect(t.state().visible).toBe(false); expect(t.state().indicators.has('b2')).toBe(true)
    // 没隐藏过的 a（首次有卡片时记成显示）接替成 a2：照常显示。
    t.src.remove('a', 'tab1'); t.src.put('a2', 'tab1')
    await t.view.moveSession('a', 'a2')
    t.view.setCurrentSession('a2')
    expect(t.state().sessions.a2).toBe('shown')
    expect(t.state().visible).toBe(true); expect(t.src.streaming('tab1')).toBe(1)
  })
  it('旧会话没有记录时不写', async () => {
    const t = await setup()
    await flush(); t.prefs.set.mockClear()
    await t.view.moveSession('none', 'none2')
    expect(t.state().sessions).toEqual({})
    expect(t.prefs.set).not.toHaveBeenCalled()
  })
  it('新 id 已有显示/隐藏记录时，以旧会话的记录为准（覆盖新 id 的）', async () => {
    const t = await setup(memoryPrefs({ [AGENT_VIEW_KEYS.sessions]: { a: 'hidden', a2: 'shown', b: 'shown', b2: 'hidden' } }))
    await t.view.moveSession('a', 'a2')
    await t.view.moveSession('b', 'b2')
    expect(t.state().sessions).toEqual({ a2: 'hidden', b2: 'shown' })
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.sessions)).toEqual({ a2: 'hidden', b2: 'shown' })
  })
  it('30 秒退场计时跟到新会话：按原来变 done 的时刻继续算，不重新计时', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { done: true })
    await vi.advanceTimersByTimeAsync(10_000)
    t.src.remove('a', 'tab1'); t.src.put('a2', 'tab1', { done: true })
    await t.view.moveSession('a', 'a2')
    t.view.setCurrentSession('a2')
    expect(t.ids()).toEqual(['tab1'])
    await vi.advanceTimersByTimeAsync(19_999)
    expect(t.ids()).toEqual(['tab1'])
    await vi.advanceTimersByTimeAsync(1)
    expect(t.state().cards).toEqual([]); expect(t.state().visible).toBe(false); expect(t.src.streaming('tab1')).toBe(0)
  })
  it('接替时原来那一轮的控制断开、迁过去的卡片变成 done：从这时起开始 30 秒退场', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1')
    await vi.advanceTimersByTimeAsync(5_000)
    t.src.remove('a', 'tab1'); t.src.put('a2', 'tab1', { done: true })
    await t.view.moveSession('a', 'a2')
    t.view.setCurrentSession('a2')
    expect(t.state().cards[0]?.card.done).toBe(true)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(t.ids()).toEqual(['tab1'])
    await vi.advanceTimersByTimeAsync(1)
    expect(t.state().cards).toEqual([])
  })
})

/**
 * 开始一次拖动或调大小；release 用固定的值，check 读当前生效的角或长边。
 * key 是这次手势松手后会不会写的偏好：拖到的角不写（停靠角的键已退役），长边写进 `agentView.width`。
 */
function startGesture(view: ReactAgentView, kind: 'drag' | 'resize') {
  if (kind === 'drag') {
    const gesture = view.beginDrag()
    return { cancel: () => gesture.cancel(), release: () => gesture.release('bottom-left'), key: LEGACY_CORNER_KEY, check: () => view.store.getState().corner as unknown, initial: 'top-right' as unknown, moved: 'bottom-left' as unknown }
  }
  const gesture = view.beginResize()
  return { cancel: () => gesture.cancel(), release: () => gesture.release(350), key: AGENT_VIEW_KEYS.width, check: () => view.store.getState().width as unknown, initial: 272 as unknown, moved: 350 as unknown }
}
const gestureKinds = ['drag', 'resize'] as const

describe('场景：拖动或调大小，正常松手才生效', () => {
  it('正常松手：长边夹过之后生效；手势进行中 gesture 为 resize，松手后为 null', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    const resize = t.view.beginResize()
    expect(t.state().gesture).toBe('resize')
    await resize.release(700)
    expect(t.state().gesture).toBeNull()
    expect(t.state().width).toBe(400)
  })
  it('场景：用户把卡片往大拖、往小拖——松手后的长边夹在 240～400：拖到 401、10000 是 400，拖到 239、0 是 240', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    for (const [dragged, kept] of [[401, 400], [10_000, 400], [239, 240], [0, 240], [400, 400], [240, 240]] as const) {
      await t.view.beginResize().release(dragged)
      expect(t.state().width, `拖到 ${dragged}`).toBe(kept)
    }
  })
  it.each(gestureKinds)('%s：中途放弃不改大小；同一次手势重复松手只生效一次', async kind => {
    const t = await setup()
    t.src.put('a', 'tab1')
    const cancelled = startGesture(t.view, kind)
    cancelled.cancel()
    expect(t.state().gesture).toBeNull()
    await cancelled.release()
    expect(cancelled.check()).toBe(cancelled.initial)
    const gesture = startGesture(t.view, kind)
    await gesture.release()
    expect(gesture.check()).toBe(gesture.moved)
    await t.view.beginResize().release(300)
    await gesture.release()
    expect(t.state().width, '旧手势重复松手不再生效').toBe(300)
  })
})

describe('场景：拖动或调大小的过程中，画中画整个不再显示，手势直接结束、角与大小不变、不写偏好', () => {
  type Ctx = Awaited<ReturnType<typeof setup>>
  const interruptions: [string, (t: Ctx) => unknown][] = [
    ['最后一张卡片退场（满 30 秒）', () => vi.advanceTimersByTimeAsync(30_000)],
    ['最后一张卡片被画面源撤下', t => { t.src.remove('a', 'tab1'); t.src.remove('a', 'tab2') }],
    ['所有卡片都被压掉', t => t.view.setSuppressed(t.src.source, new Set(['tab1', 'tab2']))],
    ['只隐藏这个对话', t => t.view.hideSession('a')],
    ['隐藏全部在跑的对话', t => t.view.hideAllRunning()],
    ['打开总是隐藏画中画', t => t.view.setAlwaysHide(true)],
    ['切到别的对话', t => t.view.setCurrentSession('b')],
  ]
  const cases = interruptions.flatMap(([label, interrupt]) => gestureKinds.map(kind => [label, kind, interrupt] as const))
  it.each(cases)('%s（%s）', async (_label, kind, interrupt) => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1, done: true }); t.src.put('a', 'tab2', { activeAt: 2, done: true })
    await flush()
    const gesture = startGesture(t.view, kind)
    expect(t.state().gesture).toBe(kind)
    await interrupt(t)
    await flush()
    expect(t.state().visible).toBe(false)
    expect(t.state().gesture).toBeNull()
    await gesture.release()
    expect(gesture.check()).toBe(gesture.initial)
    expect(t.prefs.values.has(gesture.key)).toBe(false)
  })
})

describe('场景：拖动或调大小过程中，叠着的几张卡片里有一张退场或被压掉，继续不打断', () => {
  type Ctx = Awaited<ReturnType<typeof setup>>
  const partial: [string, (t: Ctx) => unknown][] = [
    ['其中一张退场（满 30 秒）', () => vi.advanceTimersByTimeAsync(30_000)],
    ['其中一张被画面源撤下', t => t.src.remove('a', 'tab1')],
    ['其中一张被压掉', t => t.view.setSuppressed(t.src.source, new Set(['tab1']))],
  ]
  const cases = partial.flatMap(([label, change]) => gestureKinds.map(kind => [label, kind, change] as const))
  it.each(cases)('%s（%s）：手势继续，之后松手照常生效', async (_label, kind, change) => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1, done: true }); t.src.put('a', 'tab2', { activeAt: 2 })
    const gesture = startGesture(t.view, kind)
    await change(t)
    expect(t.ids()).toEqual(['tab2']); expect(t.state().visible).toBe(true)
    expect(t.state().gesture).toBe(kind)
    await gesture.release()
    expect(gesture.check()).toBe(gesture.moved)
  })
})

describe('没画面就不展示', () => {
  /** 卡片在叠放里此刻有没有画面（界面据此决定画不画它）。 */
  const pictured = (t: Awaited<ReturnType<typeof setup>>, id: string) => t.state().cards.find(entry => entry.card.id === id)?.hasPicture
  const keyOf = (t: Awaited<ReturnType<typeof setup>>, id: string) => t.state().cards.find(entry => entry.card.id === id)!.key
  const lastFrameIn = (t: Awaited<ReturnType<typeof setup>>, id: string) => t.ui.containerOf(keyOf(t, id))?.querySelector('[data-agent-view-last-frame]') ?? null

  it('最前那张挂上、还没画出第一帧：仍在叠放里、照常取流，但算没画面；画面源交出画面后算有画面，取流不重启', async () => {
    const t = await setup()
    t.src.pending('tab1')
    t.src.put('a', 'tab1')
    expect(t.state().visible, '画中画还在：要靠这一路取流等第一帧').toBe(true)
    expect(t.ids()).toEqual(['tab1'])
    expect(t.src.streaming('tab1')).toBe(1)
    expect(pictured(t, 'tab1')).toBe(false)

    t.src.paint('tab1')
    expect(pictured(t, 'tab1')).toBe(true)
    expect(t.src.mounted('tab1'), '同一路，不重新挂').toBe(1)
  })

  it('取流中途失败（画面源交 null）：算没画面；不停流也不重挂，重取归画面源', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    expect(pictured(t, 'tab1')).toBe(true)
    t.src.lose('tab1')
    expect(pictured(t, 'tab1')).toBe(false)
    expect(t.src.streaming('tab1')).toBe(1)
    expect(t.src.mounted('tab1')).toBe(1)
  })

  it('停掉的一路迟到交画面不算：收起再展开后，新的一路还没交画面时仍算没画面', async () => {
    const t = await setup()
    t.src.pending('tab1')
    t.src.put('a', 'tab1')
    t.view.collapse(); t.view.expand()
    expect(t.src.mounted('tab1'), '展开后重新挂了一路').toBe(2)
    t.src.paint('tab1', 0)
    expect(pictured(t, 'tab1'), '收起时停掉的那一路交的不算').toBe(false)
    t.src.paint('tab1')
    expect(pictured(t, 'tab1')).toBe(true)
  })

  it('后面的卡片：离开最前时有画面的留下最后一帧、算有画面；离开最前时还没画面的不留帧、算没画面', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 })
    t.src.pending('tab2')
    t.src.put('a', 'tab2', { activeAt: 2 })
    expect(t.ids()).toEqual(['tab2', 'tab1'])
    expect(pictured(t, 'tab2'), '最前那张还没画出第一帧').toBe(false)
    expect(pictured(t, 'tab1'), '离开最前时有画面').toBe(true)
    expect(lastFrameIn(t, 'tab1')).not.toBeNull()

    t.src.put('a', 'tab3', { activeAt: 3 })
    expect(t.ids()).toEqual(['tab3', 'tab2', 'tab1'])
    expect(pictured(t, 'tab2'), '离开最前时还没画面：不算有画面').toBe(false)
    expect(lastFrameIn(t, 'tab2'), '没画面就不留帧（留下的只会是一块空画布）').toBeNull()
    expect(pictured(t, 'tab1')).toBe(true)
  })

  it('从没在最前取过流的后面的卡片（agent 在后台操作、切回来时已经叠在后面）算没画面', async () => {
    const t = await setup(memoryPrefs(), 'b')
    t.view.setRunningSessions(['a'])
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2 })
    t.view.setCurrentSession('a')
    expect(t.ids()).toEqual(['tab2', 'tab1'])
    expect(pictured(t, 'tab2')).toBe(true)
    expect(pictured(t, 'tab1')).toBe(false)
  })

  it('点后面那张挪到最前：它新的一路交出画面之前，留下的那一帧还在、仍算有画面（不闪）；交出画面后撤掉留帧', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2 })
    expect(lastFrameIn(t, 'tab1'), '前提：tab1 退到后面时留了一帧').not.toBeNull()
    t.src.pending('tab1')

    t.view.bringToFront(keyOf(t, 'tab1'))
    expect(t.ids()).toEqual(['tab1', 'tab2'])
    expect(t.src.streaming('tab1')).toBe(1)
    expect(lastFrameIn(t, 'tab1'), '新的一路还没交出画面：先用留下的那一帧顶着').not.toBeNull()
    expect(pictured(t, 'tab1')).toBe(true)
    expect(pictured(t, 'tab2'), '原来最前那张退后，留住它的最后一帧').toBe(true)

    t.src.paint('tab1')
    expect(lastFrameIn(t, 'tab1'), '交出画面：换成实时画面').toBeNull()
    expect(pictured(t, 'tab1')).toBe(true)
  })

  it('画面源只拿到自己的容器：留下的那一帧在容器外、紧排在它后面盖住它，画面源清空自己的容器也碰不到', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2 })
    t.src.pending('tab1')
    t.view.bringToFront(keyOf(t, 'tab1'))
    const container = t.src.containers('tab1').at(-1)!
    container.replaceChildren()
    const kept = lastFrameIn(t, 'tab1')
    expect(kept, '还顶着').not.toBeNull()
    expect(container.contains(kept), '不在画面源的容器里').toBe(false)
    expect(kept!.previousElementSibling, '紧排在画面源的容器后面').toBe(container)
    expect((kept as HTMLElement).style.position, '与容器同样铺满、叠在上面').toBe('absolute')
  })

  it('切走再切回：最前那张先显示切走时留下的那一帧，新的一路交出画面后撤掉', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    t.view.setCurrentSession('b')
    expect(t.src.streaming('tab1')).toBe(0)
    t.src.pending('tab1')

    t.view.setCurrentSession('a')
    expect(t.src.streaming('tab1')).toBe(1)
    expect(lastFrameIn(t, 'tab1'), '切回来先显示切走时那一帧').not.toBeNull()
    expect(pictured(t, 'tab1')).toBe(true)

    t.src.paint('tab1')
    expect(lastFrameIn(t, 'tab1')).toBeNull()
  })

  it('切走期间本轮结束，切回来时画面源在完成态照样交出画面：撤掉留下的那一帧，不一直显示旧帧', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    t.view.setCurrentSession('b')
    t.src.put('a', 'tab1', { done: true })
    t.src.pending('tab1')

    t.view.setCurrentSession('a')
    expect(t.src.streaming('tab1')).toBe(1)
    expect(lastFrameIn(t, 'tab1'), '先显示切走时那一帧').not.toBeNull()
    t.src.paint('tab1')
    expect(lastFrameIn(t, 'tab1'), '完成态同样按画面源报的：换成实时画面').toBeNull()
    expect(pictured(t, 'tab1')).toBe(true)
  })

  it('最前那张取流中换了画面层（组件重挂）：停流留下的那一帧跟到新画面层，新的一路交出画面之前照样顶着', async () => {
    const t = await setup()
    t.src.put('a', 'tab1')
    t.src.pending('tab1')
    const next = document.createElement('div')
    t.view.attach(keyOf(t, 'tab1'), next)
    expect(t.src.containers('tab1').at(-1)!.parentElement, '在新画面层里重新取流').toBe(next)
    expect(next.querySelector('[data-agent-view-last-frame]'), '留下的那一帧挪进了新画面层').not.toBeNull()
    expect(pictured(t, 'tab1')).toBe(true)
  })

  it('完成态轮到最前、画面源不再取流：留下的那一帧就是它的画面，算有画面', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 }); t.src.put('a', 'tab2', { activeAt: 2 })
    t.src.put('a', 'tab1', { done: true }); t.src.put('a', 'tab2', { done: true })
    t.src.pending('tab1')

    t.view.bringToFront(keyOf(t, 'tab1'))
    expect(t.ids()).toEqual(['tab1', 'tab2'])
    expect(lastFrameIn(t, 'tab1')).not.toBeNull()
    expect(pictured(t, 'tab1')).toBe(true)
  })

  it('一张有画面的都没有时不开始拖动、调大小；拖动中有画面的卡片都没了画面，手势直接结束', async () => {
    const t = await setup()
    t.src.pending('tab1')
    t.src.put('a', 'tab1')
    t.view.beginDrag()
    expect(t.state().gesture, '看不见的画中画不能拖').toBeNull()
    t.view.beginResize()
    expect(t.state().gesture).toBeNull()

    t.src.paint('tab1')
    const drag = t.view.beginDrag()
    expect(t.state().gesture).toBe('drag')
    t.src.lose('tab1')
    expect(t.state().gesture).toBeNull()
    await drag.release('bottom-left')
    expect(t.state().corner, '已经结束的手势松手不生效').toBe('top-right')
  })

  it('收起成胶囊：卡片都没画面时照常列出整叠给胶囊画图标', async () => {
    const t = await setup()
    t.src.pending('tab1')
    t.src.put('a', 'tab1')
    t.view.collapse()
    expect(t.state()).toMatchObject({ visible: true, collapsed: true })
    expect(t.ids()).toEqual(['tab1'])
  })
})

describe('画中画开着却看不见满 1 秒，顶栏也出「操控中」', () => {
  it('卡片都没画面：不到 1 秒不出（免得每次等第一帧时顶栏闪一下），满 1 秒出（unseen 是这个对话）；出了画面就收回', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.pending('tab1')
    t.src.put('a', 'tab1')
    expect(t.state().unseen).toBeNull()
    await vi.advanceTimersByTimeAsync(999)
    expect(t.state().unseen, '不到 1 秒').toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(t.state().unseen).toBe('a')
    expect(t.state().indicators.has('a'), '不是「隐藏了」的那种「操控中」').toBe(false)
    t.src.paint('tab1')
    expect(t.state().unseen).toBeNull()
  })

  it('1 秒内就出了第一帧：从头到尾不出', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.pending('tab1')
    t.src.put('a', 'tab1')
    await vi.advanceTimersByTimeAsync(500)
    t.src.paint('tab1')
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.state().unseen).toBeNull()
  })

  it('后面还有一张有画面的（看得见）：不出', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 })
    t.src.pending('tab2')
    t.src.put('a', 'tab2', { activeAt: 2 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.state().unseen).toBeNull()
  })

  it('收起成胶囊（胶囊看得见）、隐藏了这个对话（走原来的「操控中」）：都不算看不见', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.pending('tab1')
    t.src.put('a', 'tab1')
    t.view.collapse()
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.state().unseen, '收起').toBeNull()
    t.view.expand()
    await t.view.hideSession('a')
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.state().unseen, '隐藏').toBeNull()
    expect(t.state().indicators.has('a')).toBe(true)
  })

  it('组件报四个角都放不下（setStranded）满 1 秒：同样出；放得下了收回；报的是别的对话不算', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.put('a', 'tab1')
    expect(t.state().cards[0]!.hasPicture, '前提：有画面').toBe(true)
    t.view.setStranded('b', true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.state().unseen, '别的对话报的不算').toBeNull()
    t.view.setStranded('a', true)
    await vi.advanceTimersByTimeAsync(999)
    expect(t.state().unseen).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(t.state().unseen).toBe('a')
    t.view.setStranded('a', false)
    expect(t.state().unseen).toBeNull()
  })

  it('切到别的对话：不出；切回来重新计时', async () => {
    vi.useFakeTimers()
    const t = await setup()
    t.src.pending('tab1')
    t.src.put('a', 'tab1')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.state().unseen).toBe('a')
    t.view.setCurrentSession('b')
    expect(t.state().unseen).toBeNull()
    t.view.setCurrentSession('a')
    expect(t.state().unseen, '切回来从头计时').toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.state().unseen).toBe('a')
  })

  it('focusFront：转到叠放最前那张的窗口或标签（它没画面时也是它），同点画中画最前那张', async () => {
    const t = await setup()
    t.src.put('a', 'tab1', { activeAt: 1 })
    t.src.pending('tab2')
    t.src.put('a', 'tab2', { activeAt: 2 })
    t.view.focusFront()
    const front = t.state().cards[0]!.card
    expect(front.id).toBe('tab2')
    expect(front.focus).toHaveBeenCalledTimes(1)
  })
})

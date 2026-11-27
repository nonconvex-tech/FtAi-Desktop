// @vitest-environment jsdom
// 画中画手动验收后的修复，以及恢复拖动与记住大小
// 。内置浏览器与电脑操控两路共用画中画核心与组件。
//
// A. 拖动松手吸附到角，每一轮弹出、重启应用都从右上角打开，拖到的角不写偏好（旧版本存下的角不读）；调过的大小记进偏好
//    `agentView.width`，新一轮、重启都保持，旧版本存的超范围宽度夹回 400。
// B. 叠放照 Codex：上限 5 张（胶囊里仍最多 3 个图标）；后面的卡片显示它离开最前时的最后一帧、不取流；悬停的那张是选中态；
//    点后面的卡片把它挪到最前、开始取流，点最前的卡片切到那个窗口；agent 下一次操作别的窗口时那张回到最前。
//
// 核心一层用真实的画中画核心与假画面源；组件一层用真实组件（同 agent-view-overlay-ui.test.ts 的夹具），按真实 DOM 操作。
//
// 文件末尾是代码评审之后的修改：
// 完成态换到最前时留住最后一帧；收起时给整叠而胶囊按一张算。
import { act, createElement as h } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentViewOverlay } from '@/components/react/chat/AgentView'
import { createAgentView, type ReactAgentView } from '@/stores/react/agent-view'
import { AGENT_VIEW_KEYS, AGENT_VIEW_STACK_LIMIT, type AgentViewCard, type AgentViewSource } from '@/lib/agent-view/agent-view-source'
import type { PersistenceService } from '@/types/persistence'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); document.body.replaceChildren() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

/** 内存里的偏好：同一份 values 交给新实例，模拟重启应用。 */
function memoryPrefs(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial))
  const set = vi.fn(async (key: string, value: unknown) => { values.set(key, value) })
  return { values, set, port: { get: async (key: string, fallback: unknown) => values.has(key) ? values.get(key) : fallback, set } as unknown as Pick<PersistenceService, 'get' | 'set'> }
}

/**
 * 假画面源：会话 a 上的卡片。mount 往容器里放一个 video 并交出（模拟取流画出了第一帧），停止时撤掉；按卡片记挂了几次、停了几次。
 * focus 是 spy（点最前的卡片切到那个窗口）。
 */
function fakeSource() {
  const listeners = new Set<(cards: readonly AgentViewCard[]) => void>()
  let cards: AgentViewCard[] = []
  const focus = new Map<string, ReturnType<typeof vi.fn>>()
  const mounts = new Map<string, { started: number; stopped: number }>()
  const record = (id: string) => { let item = mounts.get(id); if (!item) mounts.set(id, item = { started: 0, stopped: 0 }); return item }
  const card = (id: string, fields: Partial<AgentViewCard> = {}): AgentViewCard => {
    if (!focus.has(id)) focus.set(id, vi.fn())
    return {
      id, label: `${id}.test`, icon: `https://${id}.test/favicon.ico`, aspect: 4 / 3, activeAt: 1, done: false, cursor: null,
      mount: (container, onPicture) => {
        const item = record(id); item.started++
        const video = document.createElement('video'); container.append(video); onPicture(video)
        return () => { item.stopped++; video.remove() }
      },
      focus: focus.get(id)!, ...fields,
    }
  }
  const source: AgentViewSource = { watch(sessionId, listener) { if (sessionId !== 'a') { listener([]); return () => {} } listeners.add(listener); listener(cards); return () => { listeners.delete(listener) } } }
  return {
    source, card, focus: (id: string) => focus.get(id)!,
    set(next: AgentViewCard[]) { cards = next; for (const listener of [...listeners]) listener(cards) },
    /** 这张卡片此刻有几路在取流。 */
    streaming: (id: string) => { const item = mounts.get(id); return item ? item.started - item.stopped : 0 },
  }
}

// ── 核心一层 ─────────────────────────────────────────────────────────────────

/** 模拟组件：为列出的卡片各挂一个容器（同 agent-view-core.test.ts 的 renderer）。 */
function renderer(view: ReactAgentView) {
  const attached = new Map<string, () => void>()
  const render = () => {
    const keys = new Set(view.store.getState().cards.map(entry => entry.key))
    for (const [key, detach] of [...attached]) if (!keys.has(key)) { attached.delete(key); detach() }
    for (const key of keys) if (!attached.has(key)) { const container = document.createElement('div'); attached.set(key, () => {}); attached.set(key, view.attach(key, container)) }
  }
  const stop = view.store.subscribe(render)
  cleanup.push(() => { stop(); for (const detach of attached.values()) detach() })
  render()
}

async function core(prefs = memoryPrefs()) {
  const view = createAgentView(prefs.port)
  cleanup.push(() => view.dispose())
  await view.connect()
  const src = fakeSource()
  cleanup.push(view.addSource(src.source))
  view.setCurrentSession('a')
  renderer(view)
  return { view, src, prefs, state: () => view.store.getState(), ids: () => view.store.getState().cards.map(entry => entry.card.id) }
}

describe('A. 拖动吸附、记住大小，每轮从右上角打开（核心）', () => {
  it('调大小松手后生效并记进偏好；拖到的角不写偏好', async () => {
    const t = await core()
    t.src.set([t.src.card('tab1')])
    await t.view.beginResize().release(350)
    await t.view.beginDrag().release('bottom-left')
    expect(t.state()).toMatchObject({ width: 350, corner: 'bottom-left' })
    await flush()
    expect(t.prefs.values.get(AGENT_VIEW_KEYS.width), '写长边').toBe(350)
    // 旧版本记停靠角的键：现在不读也不写。
    expect(t.prefs.values.has('agentView.corner'), '不写停的角').toBe(false)
  })

  it('旧版本偏好里存下的角不再读，长边照旧读：右上角、长边 360', async () => {
    // 写的是旧版本存进偏好的键名：长边的键名不能改，改了旧版本调过的大小就读不回来。
    const t = await core(memoryPrefs({ 'agentView.corner': 'bottom-left', 'agentView.width': 360 }))
    expect(t.state()).toMatchObject({ corner: 'top-right', width: 360 })
  })

  it('旧版本记下的超范围宽度夹回 400 显示', async () => {
    const t = await core(memoryPrefs({ [AGENT_VIEW_KEYS.width]: 600 }))
    expect(t.state().width).toBe(400)
  })

  it('重启应用：调过的长边带过来，拖到的角回到右上角', async () => {
    const prefs = memoryPrefs()
    const first = await core(prefs)
    first.src.set([first.src.card('tab1')])
    await first.view.beginResize().release(350)
    await first.view.beginDrag().release('top-left')
    await flush()
    first.view.dispose()

    const second = await core(prefs)
    expect(second.state()).toMatchObject({ corner: 'top-right', width: 350 })
  })

  it('同一轮里收起再展开、切走再切回都停在拖到的角；新一轮弹出回到右上角，大小保持', async () => {
    const t = await core()
    t.src.set([t.src.card('tab1', { activeAt: 1 })])
    await t.view.beginResize().release(350)
    await t.view.beginDrag().release('bottom-left')
    t.view.collapse(); t.view.expand()
    expect(t.state().corner, '收起再展开保持').toBe('bottom-left')
    t.view.setCurrentSession('b'); t.view.setCurrentSession('a')
    expect(t.state().corner, '切走再切回保持').toBe('bottom-left')

    // 本轮结束（完成效果还在），下一轮又操控了：新一轮弹出。
    t.src.set([t.src.card('tab1', { activeAt: 1, done: true })])
    expect(t.state().corner, '完成效果期间仍是这一轮').toBe('bottom-left')
    t.src.set([t.src.card('tab1', { activeAt: 2, done: false })])
    expect(t.state(), '新一轮弹出回到右上角，大小保持').toMatchObject({ corner: 'top-right', width: 350 })
  })
})

describe('B. 叠放上限 5 张（核心）', () => {
  it('上限是 5：叠着 6 张时只显示最近操作的 5 张', async () => {
    expect(AGENT_VIEW_STACK_LIMIT).toBe(5)
    const t = await core()
    t.src.set(['tab1', 'tab2', 'tab3', 'tab4', 'tab5', 'tab6'].map((id, index) => t.src.card(id, { activeAt: index + 1 })))
    expect(t.ids()).toEqual(['tab6', 'tab5', 'tab4', 'tab3', 'tab2'])
  })
})

// ── 组件一层 ─────────────────────────────────────────────────────────────────

let captured: Element | null = null
function installPointerCapture() {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>
  const saved = { set: proto.setPointerCapture, release: proto.releasePointerCapture, has: proto.hasPointerCapture }
  proto.setPointerCapture = function (this: Element) { captured = this }
  proto.releasePointerCapture = function (this: Element) { if (captured === this) captured = null }
  proto.hasPointerCapture = function (this: Element) { return captured === this }
  cleanup.push(() => { proto.setPointerCapture = saved.set; proto.releasePointerCapture = saved.release; proto.hasPointerCapture = saved.has; captured = null })
}
const pointer = (type: string, x = 0, y = 0) => new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: x, clientY: y })
function commonAncestor(a: Element, b: Element): Element {
  for (let node: Element | null = a; node; node = node.parentElement) if (node.contains(b)) return node
  return document.documentElement
}
/** 一次完整的鼠标点击：pointerdown → pointerup → click，按指针捕获改投目标（同 agent-view-overlay-ui.test.ts）。 */
async function mouseClick(target: Element) {
  await act(async () => {
    captured = null
    target.dispatchEvent(pointer('pointerdown'))
    const capture = captured as Element | null
    ;(capture ?? target).dispatchEvent(pointer('pointerup'))
    const clickTarget = capture ? commonAncestor(target, capture) : target
    captured = null
    clickTarget.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }))
  })
}
/** 鼠标移进、移出一个元素（React 的 enter/leave 由 over/out 派生）。 */
async function hover(target: Element) {
  await act(async () => {
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
}
async function unhover(target: Element) {
  await act(async () => {
    target.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }))
    target.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
  })
}

const AREA = { left: 100, top: 50, width: 800, height: 600 }
const box = (rect: { left: number; top: number; width: number; height: number }) => () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height, x: rect.left, y: rect.top, toJSON() {} }) as DOMRect

async function ui(cards: (src: ReturnType<typeof fakeSource>) => AgentViewCard[], areaRect: { left: number; top: number; width: number; height: number } = AREA) {
  installPointerCapture()
  const f = await renderFixture()
  cleanup.push(() => f.dispose())
  const prefs = memoryPrefs(), view = createAgentView(prefs.port)
  cleanup.push(() => view.dispose())
  await view.connect()
  const src = fakeSource()
  cleanup.push(view.addSource(src.source))
  view.setCurrentSession('a')
  const area = document.createElement('section')
  area.getBoundingClientRect = box(areaRect)
  document.body.append(area)
  // 卡片一张张出现（同真实使用：agent 每操作一个窗口，那张先当最前、取过流），后面的卡片才留着最后一帧、算有画面。
  // 一次给齐时后面的从没取过流，算没画面、不画。
  const list = cards(src)
  await act(async () => { src.set(list.slice(0, 1)) })
  await f.render(h(AgentViewOverlay, { view, area: { current: area }, sessionId: 'a' }))
  await settleRender()
  for (let count = 2; count <= list.length; count++) {
    await act(async () => { src.set(list.slice(0, count)) })
    await settleRender()
  }
  const keyOf = (id: string) => view.store.getState().cards.find(entry => entry.card.id === id)?.key
  const cardOf = (id: string) => document.querySelector<HTMLElement>(`[data-agent-view-card="${CSS.escape(keyOf(id) ?? `missing:${id}`)}"]`)
  const front = () => view.store.getState().cards[0]?.card.id
  return { ...f, view, src, cardOf, front, t: f.app.foundation.messages.t }
}

describe('B. 叠放照 Codex（组件）', () => {
  it('叠着 5 张都显示；收起成胶囊时图标仍最多 3 个', async () => {
    const t = await ui(src => ['tab1', 'tab2', 'tab3', 'tab4', 'tab5'].map((id, index) => src.card(id, { activeAt: index + 1 })))
    expect(document.querySelectorAll('[data-agent-view-card]'), '5 张都叠着显示').toHaveLength(5)

    await act(async () => { t.view.collapse() })
    await settleRender()
    expect(document.querySelectorAll('.agent-view-capsule-icon'), '胶囊里最多 3 个图标').toHaveLength(3)
  })

  it('悬停选中：鼠标移到哪张卡片上，有且只有那张是选中态；移开后没有选中的', async () => {
    const t = await ui(src => ['tab1', 'tab2', 'tab3'].map((id, index) => src.card(id, { activeAt: index + 1 })))
    const selected = () => [...document.querySelectorAll<HTMLElement>('[data-agent-view-card][data-selected]')]

    await hover(t.cardOf('tab2')!)
    expect(selected(), '悬停后面的卡片').toEqual([t.cardOf('tab2')])
    await unhover(t.cardOf('tab2')!)
    await hover(t.cardOf('tab3')!)
    expect(selected(), '换到最前那张').toEqual([t.cardOf('tab3')])
    await unhover(t.cardOf('tab3')!)
    expect(selected(), '移开后没有选中的').toEqual([])
  })

  it('点后面的卡片：它挪到最前、开始取流，原来最前的那张停流，不切窗口；再点它（已在最前）切到那个窗口', async () => {
    const t = await ui(src => ['tab1', 'tab2', 'tab3'].map((id, index) => src.card(id, { activeAt: index + 1 })))
    expect(t.front()).toBe('tab3')
    expect(t.src.streaming('tab3')).toBe(1)

    await mouseClick(t.cardOf('tab1')!)
    await settleRender()

    expect(t.front(), '点到的那张挪到最前').toBe('tab1')
    expect(t.src.streaming('tab1'), '它开始取流').toBe(1)
    expect(t.src.streaming('tab3'), '原来最前的那张停流').toBe(0)
    expect(t.src.focus('tab1'), '点后面的卡片不切窗口').not.toHaveBeenCalled()

    const screen = t.cardOf('tab1')!.querySelector<HTMLElement>('.agent-view-screen') ?? t.cardOf('tab1')!
    await mouseClick(screen)
    await settleRender()
    expect(t.src.focus('tab1'), '点最前的卡片切到那个窗口').toHaveBeenCalledTimes(1)
    expect(t.front()).toBe('tab1')
  })

  it('用户把一张卡片点到最前之后，agent 下一次操作别的窗口：那个窗口的卡片回到最前，排序仍按最近操作', async () => {
    const t = await ui(src => ['tab1', 'tab2', 'tab3'].map((id, index) => src.card(id, { activeAt: index + 1 })))
    await mouseClick(t.cardOf('tab1')!)
    await settleRender()
    expect(t.front(), '前提：用户把 tab1 点到了最前').toBe('tab1')

    await act(async () => { t.src.set(['tab1', 'tab2', 'tab3'].map((id, index) => t.src.card(id, { activeAt: id === 'tab2' ? 10 : index + 1 }))) })
    await settleRender()

    expect(t.view.store.getState().cards.map(entry => entry.card.id)).toEqual(['tab2', 'tab3', 'tab1'])
    expect(t.src.streaming('tab2')).toBe(1)
    expect(t.src.streaming('tab1')).toBe(0)
  })

  it('后面的卡片显示它离开最前时的最后一帧：容器里留着一帧画面，但不在取流', async () => {
    // tab1 先在最前、取着流；agent 接着操作 tab2，tab1 退到后面。
    const t = await ui(src => [src.card('tab1', { activeAt: 1 })])
    expect(t.src.streaming('tab1')).toBe(1)
    await act(async () => { t.src.set([t.src.card('tab1', { activeAt: 1 }), t.src.card('tab2', { activeAt: 2 })]) })
    await settleRender()

    expect(t.front()).toBe('tab2')
    expect(t.src.streaming('tab1'), '后面的卡片不取流').toBe(0)
    expect(t.cardOf('tab1')!.querySelector('video, canvas'), '后面的卡片显示它离开最前时的最后一帧，不是一块底色').not.toBeNull()
  })
})

// ── CR 后的修改──────────────────────────────────────────────────────

describe('收起时给整叠，胶囊按一张算（核心）', () => {
  it('收起时状态里仍是整叠（最多 5 张），不在核心里截成胶囊的 3 个图标', async () => {
    const t = await core()
    t.src.set(['tab1', 'tab2', 'tab3', 'tab4', 'tab5', 'tab6'].map((id, index) => t.src.card(id, { activeAt: index + 1 })))
    t.view.collapse()
    expect(t.state().collapsed).toBe(true)
    expect(t.ids()).toEqual(['tab6', 'tab5', 'tab4', 'tab3', 'tab2'])
    t.view.expand()
    expect(t.ids(), '展开后照旧').toEqual(['tab6', 'tab5', 'tab4', 'tab3', 'tab2'])
  })
})

/** 同 `renderer`，另外按卡片记下挂上的容器，好看容器里留下的那一帧。 */
function containersOf(view: ReactAgentView) {
  const attached = new Map<string, { container: HTMLElement; detach: () => void }>()
  const render = () => {
    const keys = new Set(view.store.getState().cards.map(entry => entry.key))
    for (const [key, item] of [...attached]) if (!keys.has(key)) { attached.delete(key); item.detach() }
    for (const key of keys) if (!attached.has(key)) {
      const container = document.createElement('div')
      attached.set(key, { container, detach: () => {} })
      attached.set(key, { container, detach: view.attach(key, container) })
    }
  }
  const stop = view.store.subscribe(render)
  cleanup.push(() => { stop(); for (const item of attached.values()) item.detach() })
  render()
  return (key: string) => attached.get(key)?.container ?? null
}

/** 核心加按卡片记容器的渲染器；`lastFrame(id)` 是那张卡片容器里留下的那一帧。 */
async function coreWithContainers() {
  const view = createAgentView(memoryPrefs().port)
  cleanup.push(() => view.dispose())
  await view.connect()
  const src = fakeSource()
  cleanup.push(view.addSource(src.source))
  view.setCurrentSession('a')
  const containerOf = containersOf(view)
  const keyOf = (id: string) => view.store.getState().cards.find(entry => entry.card.id === id)!.key
  return {
    view, src, keyOf,
    ids: () => view.store.getState().cards.map(entry => entry.card.id),
    container: (id: string) => containerOf(keyOf(id)),
    lastFrame: (id: string) => containerOf(keyOf(id))?.querySelector('[data-agent-view-last-frame]') ?? null,
  }
}

describe('完成态换到最前时留住最后一帧（核心）', () => {
  /** tab1 先在最前取流；agent 接着操作 tab2，tab1 退到后面、留下它离开最前时的最后一帧。 */
  async function twoCards() {
    const t = await coreWithContainers()
    t.src.set([t.src.card('tab1', { activeAt: 1 })])
    t.src.set([t.src.card('tab1', { activeAt: 1 }), t.src.card('tab2', { activeAt: 2 })])
    expect(t.ids()).toEqual(['tab2', 'tab1'])
    expect(t.lastFrame('tab1'), '前提：tab1 退到后面，留着最后一帧').not.toBeNull()
    return t
  }

  it('本轮结束（完成效果期间）点后面那张：它挪到最前，仍显示留下的那一帧，不变成空白；原来最前那张退后、留住最后一帧', async () => {
    const t = await twoCards()
    // 本轮结束：电脑操控在完成态不取流——画面源 mount 什么都不挂、不交画面。
    const done = (id: string, activeAt: number) => t.src.card(id, { activeAt, done: true, mount: () => () => {} })
    t.src.set([done('tab1', 1), done('tab2', 2)])

    t.view.bringToFront(t.keyOf('tab1'))

    expect(t.ids()).toEqual(['tab1', 'tab2'])
    expect(t.lastFrame('tab1'), '完成态轮到最前：画面源不再画，留下的那一帧不能撤').not.toBeNull()
    expect(t.lastFrame('tab2'), '原来最前那张退后，留住它的最后一帧').not.toBeNull()
  })

  it('进行中的卡片换到最前照旧：画面源交出画面就撤掉留下的那一帧，免得盖在上面', async () => {
    const t = await twoCards()

    t.view.bringToFront(t.keyOf('tab1'))

    expect(t.ids()).toEqual(['tab1', 'tab2'])
    expect(t.src.streaming('tab1'), '它开始取流').toBe(1)
    expect(t.lastFrame('tab1'), '进行中轮到最前：留下的那一帧撤掉').toBeNull()
    expect(t.container('tab1')!.querySelector('video'), '画面源新挂的画面').not.toBeNull()
    expect(t.lastFrame('tab2'), '原来最前那张退后，留住它的最后一帧').not.toBeNull()
  })
})

describe('收起成胶囊时按一张算放不放得下、停在哪（组件）', () => {
  // 对话区只有 200 宽：一张卡片放得下（200 − 24 = 176 宽），叠着几张时整叠往里错开 28×(n−1)，2 张起卡片就缩到长边 160 以下、
  // 放不下了（长边低于 160 算放不下；原来用 76 宽，一张缩到 52 也算放得下）。
  const NARROW = { left: 100, top: 50, width: 200, height: 600 }
  type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  /** 胶囊贴在角上的两条边：停左边的角量 left、右边的量 right，上边的量 top、下边的量 bottom（同组件的写法）。 */
  const edgesOf = (capsule: HTMLElement, corner: Corner) => ({
    [corner.endsWith('left') ? 'left' : 'right']: capsule.style[corner.endsWith('left') ? 'left' : 'right'],
    [corner.startsWith('top') ? 'top' : 'bottom']: capsule.style[corner.startsWith('top') ? 'top' : 'bottom'],
  })
  const expected = (corner: Corner) => ({ [corner.endsWith('left') ? 'left' : 'right']: '12px', [corner.startsWith('top') ? 'top' : 'bottom']: '8px' })
  /** 叠着 count 张、停在 corner（拖过去的），收起成胶囊。 */
  async function collapsedAt(count: number, corner: Corner) {
    const ids = Array.from({ length: count }, (_, index) => `tab${index + 1}`)
    const t = await ui(src => ids.map((id, index) => src.card(id, { activeAt: index + 1 })), NARROW)
    await act(async () => { await t.view.setCorner(corner) })
    await settleRender()
    await act(async () => { t.view.collapse() })
    await settleRender()
    return document.querySelector<HTMLElement>('.agent-view-capsule')
  }

  it.each<[number, Corner]>([
    [4, 'top-right'],
    [5, 'top-right'],
    [5, 'top-left'],
    [5, 'bottom-left'],
    [5, 'bottom-right'],
  ])('叠着 %d 张、停在 %s、对话区窄到整叠放不下而一张放得下：收起成胶囊照常停在原来的角，最多 3 个图标', async (count, corner) => {
    const ids = Array.from({ length: count }, (_, index) => `tab${index + 1}`)
    const t = await ui(src => ids.map((id, index) => src.card(id, { activeAt: index + 1 })), NARROW)
    await act(async () => { await t.view.setCorner(corner) })
    await settleRender()
    expect(document.querySelectorAll('[data-agent-view-card]'), '前提：展开时整叠放不下，这次不显示（现有规则）').toHaveLength(0)

    await act(async () => { t.view.collapse() })
    await settleRender()

    const capsule = document.querySelector<HTMLElement>('.agent-view-capsule')
    expect(capsule, '胶囊只有一个，按一张卡片算放得下').not.toBeNull()
    expect(t.view.store.getState().corner, '角不变').toBe(corner)
    expect(edgesOf(capsule!, corner), '停在原来的角：距左右边 12、距上下边 8').toEqual(expected(corner))
    expect(document.querySelectorAll('.agent-view-capsule-icon'), '胶囊里最多 3 个图标').toHaveLength(3)
  })

  it.each<Corner>(['top-right', 'bottom-left'])('胶囊停在哪不随叠着几张变（停在 %s）：叠 1 张与叠 5 张时同一个位置', async corner => {
    const position = async (count: number) => {
      const capsule = await collapsedAt(count, corner)
      const at = capsule ? edgesOf(capsule, corner) : null
      for (const close of cleanup.splice(0).reverse()) await close()
      document.body.replaceChildren()
      return at
    }
    const one = await position(1)
    expect(one, '前提：叠 1 张时胶囊显示').not.toBeNull()
    expect(await position(5)).toEqual(one)
  })
})

describe('「飞」还没播完又换序，先取消还在播的动画（组件）', () => {
  /**
   * jsdom 没有 Web Animations：给卡片元素装上 `animate` 与 `getAnimations` 的替身，按卡片记下「开始播」「取消」的先后。
   * 替身播出去的动画一直停在播放中（不会自己播完），正好是「还没播完」的样子。
   */
  function installAnimations() {
    const log: string[] = []
    const running = new Map<Element, { cancel(): void; playState: string }[]>()
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>
    const saved = { animate: proto.animate, getAnimations: proto.getAnimations }
    proto.animate = function (this: HTMLElement) {
      const key = this.getAttribute('data-agent-view-card') ?? '?'
      const list = running.get(this) ?? []
      const animation = {
        playState: 'running',
        cancel: () => { if (animation.playState === 'idle') return; animation.playState = 'idle'; log.push(`cancel:${key}`); running.set(this, (running.get(this) ?? []).filter(item => item !== animation)) },
        finish() {}, play() {}, pause() {}, finished: new Promise(() => {}), onfinish: null, oncancel: null,
        addEventListener() {}, removeEventListener() {},
      }
      running.set(this, [...list, animation])
      log.push(`animate:${key}`)
      return animation
    }
    proto.getAnimations = function (this: HTMLElement) { return [...(running.get(this) ?? [])] }
    cleanup.push(() => { proto.animate = saved.animate; proto.getAnimations = saved.getAnimations })
    return log
  }

  it('换到最前的动画还在播时又换一次：每张要再飞的卡片先取消它还在播的那段，再开始新的', async () => {
    const log = installAnimations()
    const t = await ui(src => ['tab1', 'tab2', 'tab3'].map((id, index) => src.card(id, { activeAt: index + 1 })))
    const keyOf = (id: string) => t.cardOf(id)!.getAttribute('data-agent-view-card')!
    const keys = { tab1: keyOf('tab1'), tab2: keyOf('tab2'), tab3: keyOf('tab3') }

    await act(async () => { t.view.bringToFront(keys.tab1) })
    await settleRender()
    expect(t.front()).toBe('tab1')
    const first = log.splice(0)
    expect(first.filter(entry => entry.startsWith('animate:')).length, '前提：换序时卡片飞过去').toBeGreaterThan(0)

    // 上一段还在播（替身不会自己播完），马上又把 tab2 点到最前。
    await act(async () => { t.view.bringToFront(keys.tab2) })
    await settleRender()
    expect(t.front()).toBe('tab2')
    expect(log.some(entry => entry.startsWith('animate:')), '前提：第二次换序时卡片又飞了').toBe(true)

    for (const [id, key] of Object.entries(keys)) {
      const flewAgain = log.indexOf(`animate:${key}`)
      if (flewAgain < 0 || !first.includes(`animate:${key}`)) continue
      const cancelled = log.indexOf(`cancel:${key}`)
      expect(cancelled, `${id}：上一段还在播，要先取消再飞：${log.join(' ')}`).toBeGreaterThanOrEqual(0)
      expect(cancelled, `${id}：取消要在新的一段开始之前：${log.join(' ')}`).toBeLessThan(flewAgain)
    }
  })
})

// @vitest-environment jsdom
// 画中画浮层的组件测试：「隐藏」菜单的鼠标点击、展开态的完成效果、拖动不出对话区、避开「来源」摘要卡。
// 用真实的画中画核心与真实组件，只把画面源换成假的；按真实 DOM 与可访问名称操作。
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentViewOverlay } from '@/components/react/chat/AgentView'
import { createAgentView, type ReactAgentView } from '@/stores/react/agent-view'
import { AGENT_VIEW_KEYS, type AgentViewCard, type AgentViewSource } from '@/lib/agent-view/agent-view-source'
import type { PersistenceService } from '@/types/persistence'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.replaceChildren() })

/**
 * jsdom 不实现指针捕获。这里按浏览器的行为补上：setPointerCapture 之后，pointerup 改投给捕获它的元素；
 * click 投给按下与松手两个目标最近的共同祖先（UI Events 规范）。这样能复现「点菜单项被画面抢走」。
 */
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
/** 一次完整的鼠标点击：pointerdown → pointerup → click，按指针捕获改投目标。 */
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

function memoryPrefs() {
  const values = new Map<string, unknown>()
  return { values, port: { get: async (key: string, fallback: unknown) => values.has(key) ? values.get(key) : fallback, set: async (key: string, value: unknown) => { values.set(key, value) } } as unknown as Pick<PersistenceService, 'get' | 'set'> }
}
/** 假画面源：会话 a 上的卡片；focus 是 spy，用来断言「点击没有穿透成跳转」。 */
function fakeSource() {
  const listeners = new Set<(cards: readonly AgentViewCard[]) => void>()
  let cards: AgentViewCard[] = []
  const focus = vi.fn()
  const card = (id: string, fields: Partial<AgentViewCard> = {}): AgentViewCard => ({ id, label: `${id}.test`, icon: `https://${id}.test/favicon.ico`, aspect: 4 / 3, activeAt: 1, done: false, cursor: null, unavailable: false, mount: () => () => {}, focus, ...fields })
  const source: AgentViewSource = { watch(sessionId, listener) { if (sessionId !== 'a') { listener([]); return () => {} } listeners.add(listener); listener(cards); return () => { listeners.delete(listener) } } }
  return { source, focus, set(next: AgentViewCard[]) { cards = next; for (const listener of [...listeners]) listener(cards) }, card }
}

/** 对话区：局部坐标原点在 (100, 50)，宽 800、高 600；children 里可以放要避开的元素（输入框、摘要卡）。 */
const AREA = { left: 100, top: 50, width: 800, height: 600 }
const box = (rect: { left: number; top: number; width: number; height: number }) => () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height, x: rect.left, y: rect.top, toJSON() {} }) as DOMRect

/** prepare：首次渲染之前往对话区里放子元素（例如嵌套的消息区、输入框、摘要卡）。 */
async function setup(cards: (src: ReturnType<typeof fakeSource>) => AgentViewCard[] = src => [src.card('tab1')], prepare?: (area: HTMLElement) => void) {
  installPointerCapture()
  const f = await renderFixture()
  cleanup.push(() => f.dispose())
  const prefs = memoryPrefs(), view: ReactAgentView = createAgentView(prefs.port)
  cleanup.push(() => view.dispose())
  await view.connect()
  const src = fakeSource()
  cleanup.push(view.addSource(src.source))
  view.setCurrentSession('a')
  const area = document.createElement('section')
  area.getBoundingClientRect = box(AREA)
  document.body.append(area)
  prepare?.(area)
  await act(async () => { src.set(cards(src)) })
  await f.render(h(AgentViewOverlay, { view, area: { current: area }, sessionId: 'a' }))
  await settleRender()
  const t = f.app.foundation.messages.t
  const group = () => document.querySelector<HTMLElement>(`[role="group"][aria-label="${t('chat.agentView.title')}"]`)
  /** 画中画此刻的落点（对话区局部坐标），取自内联样式。 */
  const rectOf = (node: HTMLElement) => ({ left: parseFloat(node.style.left), top: parseFloat(node.style.top), width: parseFloat(node.style.width), height: parseFloat(node.style.height) })
  return { ...f, view, src, prefs, area, t, group, rectOf, rerender: () => f.render(h(AgentViewOverlay, { view, area: { current: area }, sessionId: 'a' })) }
}
const intersects = (a: { left: number; top: number; width: number; height: number }, b: typeof a) => a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height

// ── 1. 用鼠标点「隐藏」菜单里的两项 ──────────────────────────────────────────

async function openHideMenu(t: Awaited<ReturnType<typeof setup>>) {
  const trigger = t.group()!.querySelector<HTMLElement>(`button[aria-label="${t.t('chat.agentView.hide')}"]`)
  expect(trigger, '画中画上有「隐藏」按钮').not.toBeNull()
  await mouseClick(trigger!)
  const item = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent?.trim() === label)
  expect(item(t.t('chat.agentView.hideSession')), '「隐藏」菜单已打开').toBeDefined()
  return item
}

it('场景 1：鼠标点「只隐藏这个对话」——照常生效（这个对话记成隐藏、画中画消失），点击不穿透到画面、不跳到侧栏标签', async () => {
  const t = await setup()
  const item = await openHideMenu(t)
  await mouseClick(item(t.t('chat.agentView.hideSession'))!)
  await settleRender()
  expect(t.src.focus).not.toHaveBeenCalled()
  expect(t.view.store.getState().sessions.a).toBe('hidden')
  expect(t.view.store.getState().visible).toBe(false)
  expect(t.group()).toBeNull()
})

it('场景 1：鼠标点「隐藏全部在跑的对话」——照常生效（打开总是隐藏、这个对话记成隐藏），点击不穿透到画面', async () => {
  const t = await setup()
  const item = await openHideMenu(t)
  await mouseClick(item(t.t('chat.agentView.hideAllRunning'))!)
  await settleRender()
  expect(t.src.focus).not.toHaveBeenCalled()
  expect(t.view.store.getState().alwaysHide).toBe(true)
  expect(t.view.store.getState().sessions.a).toBe('hidden')
  expect(t.group()).toBeNull()
})

// ── 3. 画中画展开着时本轮结束：卡片显示网站图标加对勾，「画面不可用」时也要盖在上面 ──

/** 卡片里的完成效果：sr-only 的「已完成」所在的那一层；它里面要有网站图标。 */
function doneLayer(root: HTMLElement, label: string) {
  const text = [...root.querySelectorAll<HTMLElement>('*')].find(node => node.children.length === 0 && node.textContent === label)
  return text?.parentElement ?? null
}
function unavailableLayer(root: HTMLElement, label: string) {
  return [...root.querySelectorAll<HTMLElement>('*')].find(node => [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent?.includes(label))) ?? null
}

it('场景 3：展开态本轮结束——卡片显示网站图标加对勾；卡片「画面不可用」时完成效果同样出现，并且盖在「画面不可用」之上', async () => {
  const t = await setup(src => [src.card('ok', { activeAt: 2, done: true }), src.card('lost', { activeAt: 1, done: true, unavailable: true })])
  expect(t.view.store.getState().collapsed).toBe(false)
  const cards = [...t.group()!.querySelectorAll<HTMLElement>('[data-agent-view-card]')]
  expect(cards).toHaveLength(2)
  for (const [index, id] of ['ok', 'lost'].entries()) {
    const card = cards[index]!, done = doneLayer(card, t.t('chat.agentView.done'))
    expect(done, `卡片 ${id} 显示完成效果`).not.toBeNull()
    expect(done!.querySelector(`img[src="https://${id}.test/favicon.ico"]`), `卡片 ${id} 的完成效果里有网站图标`).not.toBeNull()
    expect(done!.querySelector('svg'), `卡片 ${id} 的完成效果里有对勾`).not.toBeNull()
  }
  // 「画面不可用」那一张：完成效果在 DOM 里排在「画面不可用」层之后（同层级后来者画在上面），或者「画面不可用」层已不显示。
  const lost = cards[1]!, done = doneLayer(lost, t.t('chat.agentView.done'))!, unavailable = unavailableLayer(lost, t.t('chat.agentView.unavailable'))
  if (unavailable) expect(unavailable.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

// ── 4. 拖动画中画：卡片始终留在对话区以内 ─────────────────────────────────────

it.each([
  ['往左下拖出很远', -5000, 5000],
  ['往右上拖出很远', 5000, -5000],
])('场景 4：%s——拖动中卡片始终留在对话区以内', async (_label, dx, dy) => {
  const t = await setup()
  const stack = t.group()!, screen = stack.querySelector<HTMLElement>(`button[aria-label="${t.t('chat.agentView.focus', { label: 'tab1.test' })}"]`) ?? stack
  const start = { x: AREA.left + 600, y: AREA.top + 100 }
  await act(async () => {
    screen.dispatchEvent(pointer('pointerdown', start.x, start.y))
    // 按下后指针被画中画捕获，移动投给捕获者。
    ;(captured ?? screen).dispatchEvent(pointer('pointermove', start.x + dx / 100, start.y + dy / 100))
    ;(captured ?? screen).dispatchEvent(pointer('pointermove', start.x + dx, start.y + dy))
  })
  const rect = t.rectOf(t.group()!)
  expect(t.view.store.getState().gesture).toBe('drag')
  expect(rect.left).toBeGreaterThanOrEqual(0)
  expect(rect.top).toBeGreaterThanOrEqual(0)
  expect(rect.left + rect.width).toBeLessThanOrEqual(AREA.width)
  expect(rect.top + rect.height).toBeLessThanOrEqual(AREA.height)
  await act(async () => { (captured ?? screen).dispatchEvent(pointer('pointerup', start.x + dx, start.y + dy)) })
})

// ── 5. 画中画停在右上角，对话区右上角有「来源」摘要卡：像避开输入框一样避开它 ──────────

/** 「来源」摘要卡：与真实的 ChatSummaryCard 同一个根（aside.chat-summary-card），按真实样式贴在对话区右上角。 */
function addSummaryCard(area: HTMLElement) {
  const summary = document.createElement('aside')
  summary.className = 'chat-summary-card'
  summary.setAttribute('aria-label', 'summary')
  // 真实样式：宽 272（--chat-summary-width: 17rem）、距右 12、距顶 8；高取 200。对话区 800 宽时局部坐标是左 516、上 8。
  // （对齐「来源」卡片之前用的是左 500、上 12、宽 288，只为压住默认落点。）
  const local = { left: 800 - 12 - 272, top: 8, width: 272, height: 200 }
  summary.getBoundingClientRect = box({ left: AREA.left + local.left, top: AREA.top + local.top, width: local.width, height: local.height })
  area.append(summary)
  return local
}

it('场景 5：停在右上角时避开「来源」摘要卡，不盖住它——对齐到它正下方：右边同一条线，上下隔 12', async () => {
  const t = await setup()
  const summary = addSummaryCard(t.area)
  // 摘要卡出现后重新量一次（真实界面里由 ResizeObserver 或重渲染触发）。
  await act(async () => { window.dispatchEvent(new Event('resize')) })
  await t.rerender(); await settleRender()
  const rect = t.rectOf(t.group()!)
  expect(t.view.store.getState().corner).toBe('top-right')
  expect(intersects(rect, summary)).toBe(false)
  // 默认长边 272，卡片 4:3 → 272×204；右边 788 与摘要卡右边对齐，顶边 8 + 200 + 12 = 220。
  expect(rect).toEqual({ left: 516, top: 220, width: 272, height: 204 })
  expect(rect.left + rect.width).toBe(summary.left + summary.width)
  expect(rect.top - (summary.top + summary.height)).toBe(12)
})

it('场景：没有来源卡片——画中画停在右上角距右 12、距顶 8，正好是来源卡片本来的位置', async () => {
  const t = await setup()
  expect(t.rectOf(t.group()!)).toEqual({ left: 800 - 12 - 272, top: 8, width: 272, height: 204 })
})

it('场景 5：收起成胶囊时同样避开「来源」摘要卡', async () => {
  const t = await setup()
  const summary = addSummaryCard(t.area)
  await act(async () => { window.dispatchEvent(new Event('resize')) })
  await act(async () => { t.view.collapse() })
  await t.rerender(); await settleRender()
  const capsule = document.querySelector<HTMLElement>(`button[aria-label="${t.t('chat.agentView.expand')}"]`)
  expect(capsule, '收成了胶囊').not.toBeNull()
  // 胶囊停在右上角，与展开时的小窗共用落点：上边在摘要卡底下 12（220），右边与摘要卡对齐（距右 12）。
  // 胶囊和卡片共用同一套落点，跟着用新边距。
  expect(parseFloat(capsule!.style.top)).toBe(summary.top + summary.height + 12)
  expect(parseFloat(capsule!.style.right)).toBe(12)
})

// ── 7. 画中画卡片的高度不超过对话区可用的高度；调大小手柄始终落在可见范围内 ──────────────

it('场景 7：竖长画面（宽高比 0.8）长边调到 400 时放不下高度，小窗按比例缩小、整个留在对话区里（手柄所在的角也在可见范围内）', async () => {
  const t = await setup(src => [src.card('tall', { aspect: 0.8 })])
  // 长边上限是 400：0.8 时 320×400。对话区改矮成 800×400（可用高度 400 − 8 − 8 = 384），才放不下。
  t.area.getBoundingClientRect = box({ ...AREA, height: 400 })
  await act(async () => { window.dispatchEvent(new Event('resize')) })
  await act(async () => { await t.view.setWidth(400) })
  await t.rerender(); await settleRender()
  const rect = t.rectOf(t.group()!)
  // 缩到正好放下：高约 384，距顶 8。
  expect(Math.abs(rect.height - 384)).toBeLessThanOrEqual(1)
  expect(rect.top).toBe(8)
  expect(rect.top + rect.height).toBeLessThanOrEqual(400)
  expect(rect.left).toBeGreaterThanOrEqual(0)
  expect(rect.left + rect.width).toBeLessThanOrEqual(AREA.width)
  // 偏好里的长边仍是用户调的 400：缩小只是显示时放不下，不改用户的选择。
  expect(t.view.store.getState().width).toBe(400)
})

// ── 对话区可用宽度比记的长边还窄 ─────────────────────

it('场景：对话区宽 300（可用 300 − 24 = 276）、记的长边 400——卡片缩到 276 宽、保持比例、左右各留 12；偏好仍是 400；对话区变宽后恢复', async () => {
  const t = await setup()
  await act(async () => { await t.view.setWidth(400) })
  t.area.getBoundingClientRect = box({ ...AREA, width: 300 })
  await act(async () => { window.dispatchEvent(new Event('resize')) })
  await t.rerender(); await settleRender()
  const narrow = t.rectOf(t.group()!)
  expect(narrow.width).toBe(276)
  expect(Math.abs(narrow.height - 276 / (4 / 3))).toBeLessThanOrEqual(1)
  expect(narrow.left).toBe(12)
  expect(narrow.left + narrow.width).toBe(300 - 12)
  expect(t.view.store.getState().width).toBe(400)
  // 对话区重新变宽：恢复长边 400（4:3 时 400×300）。
  t.area.getBoundingClientRect = box(AREA)
  await act(async () => { window.dispatchEvent(new Event('resize')) })
  await t.rerender(); await settleRender()
  expect(t.rectOf(t.group()!)).toMatchObject({ width: 400, height: 300 })
  expect(t.view.store.getState().width).toBe(400)
})

// ── 调大小手柄上的点击与无按键移动 ───────────────────────────────────────────

/** 带指定按键状态的指针事件（buttons 为 0 表示没有按键按着）。 */
const pointerWith = (type: string, x: number, y: number, buttons: number) => new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: x, clientY: y })
const resizeHandle = (t: Awaited<ReturnType<typeof setup>>) => {
  const handle = t.group()!.querySelector<HTMLElement>('.agent-view-resize')
  expect(handle, '画中画上有调大小手柄').not.toBeNull()
  return handle!
}

it('只在调大小手柄上点一下、不拖（或只动不到 4 像素）：不开始调大小，不写宽度偏好，也不跳到侧栏标签', async () => {
  const t = await setup()
  await mouseClick(resizeHandle(t))
  await settleRender()
  expect(t.view.store.getState().gesture).toBeNull()
  expect(t.prefs.values.has(AGENT_VIEW_KEYS.width)).toBe(false)
  // 按下后只挪 3 像素再松手：同样不算调大小。
  const handle = resizeHandle(t)
  await act(async () => {
    handle.dispatchEvent(pointerWith('pointerdown', 300, 300, 1))
    ;(captured ?? handle).dispatchEvent(pointerWith('pointermove', 303, 300, 1))
    ;(captured ?? handle).dispatchEvent(pointerWith('pointerup', 303, 300, 0))
  })
  await settleRender()
  expect(t.view.store.getState().gesture).toBeNull()
  expect(t.prefs.values.has(AGENT_VIEW_KEYS.width)).toBe(false)
  expect(t.view.store.getState().width).toBe(272)
  expect(t.src.focus).not.toHaveBeenCalled()
})

it('调大小途中收到没有按键按着的移动事件（松手被别处截走）：放弃这次手势，不写偏好，之后的移动不再调大小', async () => {
  const t = await setup()
  const handle = resizeHandle(t)
  await act(async () => {
    handle.dispatchEvent(pointerWith('pointerdown', 300, 300, 1))
    ;(captured ?? handle).dispatchEvent(pointerWith('pointermove', 240, 300, 1))
  })
  expect(t.view.store.getState().gesture, '前提：移动过阈值后开始调大小').toBe('resize')
  const sizing = t.rectOf(t.group()!).width
  await act(async () => {
    ;(captured ?? handle).dispatchEvent(pointerWith('pointermove', 200, 300, 0))
    ;(captured ?? handle).dispatchEvent(pointerWith('pointermove', 150, 300, 0))
  })
  await settleRender()
  expect(t.view.store.getState().gesture).toBeNull()
  // 放弃后小窗回到原来的宽度，不再跟着后面的移动变。
  expect(t.rectOf(t.group()!).width).toBe(272)
  expect(sizing).not.toBe(272)
  await act(async () => { (captured ?? handle).dispatchEvent(pointerWith('pointerup', 150, 300, 0)) })
  await settleRender()
  expect(t.prefs.values.has(AGENT_VIEW_KEYS.width)).toBe(false)
  expect(t.view.store.getState().width).toBe(272)
})

// ── 调大小手柄：按比例缩放，位移换算到长边 ──────────────────
// 手柄只在停靠角的对角；水平、竖直两个位移取较大的那个，按宽高比换算后加到长边上。
// 「往外」按手柄所在的角定：停右上角时手柄在左下，往左、往下变大；停左下角时手柄在右上，往右、往上变大。

/** 按手柄往外拖：axis 为 horizontal 或 vertical，distance 是往外的像素数。返回拖动中（松手前）的小窗落点。 */
async function dragHandleOutward(t: Awaited<ReturnType<typeof setup>>, corner: 'top-right' | 'bottom-left', axis: 'horizontal' | 'vertical', distance: number) {
  const out = corner === 'top-right' ? { x: -1, y: 1 } : { x: 1, y: -1 }
  const dx = axis === 'horizontal' ? out.x * distance : 0, dy = axis === 'vertical' ? out.y * distance : 0
  const handle = resizeHandle(t)
  await act(async () => {
    handle.dispatchEvent(pointerWith('pointerdown', 300, 300, 1))
    ;(captured ?? handle).dispatchEvent(pointerWith('pointermove', 300 + dx, 300 + dy, 1))
  })
  expect(t.view.store.getState().gesture, '前提：移动过阈值后开始调大小').toBe('resize')
  const during = t.rectOf(t.group()!)
  await act(async () => { (captured ?? handle).dispatchEvent(pointerWith('pointerup', 300 + dx, 300 + dy, 0)) })
  await settleRender()
  return during
}
async function setupSized(aspect: number, long: number, corner: 'top-right' | 'bottom-left') {
  const t = await setup(src => [src.card('tab1', { aspect })])
  await act(async () => { await t.view.setWidth(long); await t.view.setCorner(corner) })
  await t.rerender(); await settleRender()
  return t
}

it.each(['top-right', 'bottom-left'] as const)('场景：竖版画面（3:4）、记的长边 320，往外竖直拖 40px（停 %s）——长边变成 360（卡片 270×360），松手写进偏好的是 360', async corner => {
  const t = await setupSized(3 / 4, 320, corner)
  const during = await dragHandleOutward(t, corner, 'vertical', 40)
  expect({ width: during.width, height: during.height }).toEqual({ width: 270, height: 360 })
  expect(t.view.store.getState().width).toBe(360)
  expect(t.prefs.values.get(AGENT_VIEW_KEYS.width)).toBe(360)
})

it.each(['top-right', 'bottom-left'] as const)('场景：竖版画面（3:4）、记的长边 320，往外水平拖 30px（停 %s）——30 按宽高比换算成 40，长边变成 360', async corner => {
  const t = await setupSized(3 / 4, 320, corner)
  const during = await dragHandleOutward(t, corner, 'horizontal', 30)
  expect({ width: during.width, height: during.height }).toEqual({ width: 270, height: 360 })
  expect(t.view.store.getState().width).toBe(360)
  expect(t.prefs.values.get(AGENT_VIEW_KEYS.width)).toBe(360)
})

// 横版（16:9）：长边就是宽。与现在的做法一致，现在就是绿的，作为回归保护留着。
it.each([
  ['top-right', '水平', 48, 'horizontal'],
  ['top-right', '竖直', 27, 'vertical'],
  ['bottom-left', '水平', 48, 'horizontal'],
  ['bottom-left', '竖直', 27, 'vertical'],
] as const)('场景：横版画面（16:9）、记的长边 300，停 %s 往外%s拖 %dpx——取较大的位移换算成长边：变成 348（卡片 348×196）', async (corner, _label, distance, axis) => {
  const t = await setupSized(16 / 9, 300, corner)
  const during = await dragHandleOutward(t, corner, axis, distance)
  expect(during.width).toBe(348)
  expect(Math.abs(during.height - 348 / (16 / 9))).toBeLessThanOrEqual(1)
  expect(t.view.store.getState().width).toBe(348)
  expect(t.prefs.values.get(AGENT_VIEW_KEYS.width)).toBe(348)
})

// ── 窄屏弹出的来源卡片 ─────────────
// 窄屏点开来源卡片时，卡片是新插进 DOM 的（插在对话区的子孙节点里），不改变任何已观察元素的尺寸，也没有窗口 resize。
// 这里只做真实的 DOM 插入、移除，不派发 resize，不调用 ResizeObserver 回调（夹具里的 ResizeObserver 是不会回调的替身；
// MutationObserver 是 jsdom 的真实实现）。

/** 对话区里的消息舞台：摘要卡与流式输出的文字都插在这里面，不是对话区的直接子节点。 */
function addStage(area: HTMLElement) {
  const stage = document.createElement('div')
  stage.className = 'react-chat-message-stage'
  const messages = document.createElement('div')
  messages.setAttribute('role', 'log')
  stage.append(messages)
  area.append(stage)
  return { stage, messages }
}
/** 一张按真实样式摆放的来源卡片（宽 272、距右 12、距顶 8，高 200），还没插进 DOM。 */
function summaryCard() {
  const summary = document.createElement('aside')
  summary.className = 'chat-summary-card'
  summary.setAttribute('aria-label', 'summary')
  summary.getBoundingClientRect = box({ left: AREA.left + 800 - 12 - 272, top: AREA.top + 8, width: 272, height: 200 })
  return summary
}
const flushMicro = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

it('场景：画中画显示着，之后才插入来源卡片（新插入，不派发 resize、不改已观察元素的尺寸）——画中画移到来源卡片下方隔 12', async () => {
  let stage!: HTMLElement
  const t = await setup(undefined, area => { stage = addStage(area).stage })
  expect(t.rectOf(t.group()!), '前提：没有来源卡片时停在距右 12、距顶 8').toEqual({ left: 516, top: 8, width: 272, height: 204 })
  await act(async () => { stage.append(summaryCard()); await flushMicro() })
  await settleRender()
  // 来源卡片底边 8 + 200 = 208，再隔 12：顶边 220；右边与来源卡片对齐在 788。
  expect(t.rectOf(t.group()!)).toEqual({ left: 516, top: 220, width: 272, height: 204 })
})

it('场景：再移除来源卡片——画中画回到距右 12、距顶 8', async () => {
  const summary = summaryCard()
  const t = await setup(undefined, area => { addStage(area).stage.append(summary) })
  expect(t.rectOf(t.group()!), '前提：一开始就有来源卡片时停在它下方隔 12').toEqual({ left: 516, top: 220, width: 272, height: 204 })
  await act(async () => { summary.remove(); await flushMicro() })
  await settleRender()
  expect(t.rectOf(t.group()!)).toEqual({ left: 516, top: 8, width: 272, height: 204 })
})

it('对照：对话里流式输出文字（插入的既不是输入框也不是来源卡片）——画中画落点不变，也不重新测量', async () => {
  let messages!: HTMLElement
  const t = await setup(undefined, area => { messages = addStage(area).messages })
  const before = t.rectOf(t.group()!)
  // 判断「没重新测量」：重新测量一定要读对话区自己的 getBoundingClientRect；数它被调用的次数。
  const measured = vi.spyOn(t.area, 'getBoundingClientRect')
  await act(async () => {
    const reply = document.createElement('article')
    messages.append(reply)
    for (let i = 0; i < 20; i++) {
      const paragraph = document.createElement('p')
      paragraph.textContent = `第 ${i} 段`
      reply.append(paragraph)
      paragraph.append(document.createTextNode('，继续流式输出'))
      paragraph.firstChild!.textContent += '…'
      await flushMicro()
    }
  })
  await settleRender()
  expect(t.rectOf(t.group()!)).toEqual(before)
  expect(measured, '流式输出期间不应重新测量对话区').not.toHaveBeenCalled()
})

// ── 只有叠在最前的那张取流 ──────────────────────────────

/** 挂上就往容器里放一个 video、停止时撤掉，模拟画面源；按卡片记下挂了几次。 */
function videoMount(mounts: Map<string, number>, id: string) {
  return (container: HTMLElement) => {
    mounts.set(id, (mounts.get(id) ?? 0) + 1)
    const video = document.createElement('video'); container.append(video)
    return () => { video.remove() }
  }
}
const videoOf = (key: string) => document.querySelector(`[data-agent-view-card="${CSS.escape(key)}"] .agent-view-frame video`)

it('叠着三张卡片——只有最前那张取流、有视频；后面两张只有底色，没有视频', async () => {
  const mounts = new Map<string, number>()
  const t = await setup(src => ['tab1', 'tab2', 'tab3'].map((id, index) => src.card(id, { activeAt: index + 1, mount: videoMount(mounts, id) })))
  const cards = t.view.store.getState().cards
  expect(cards.map(entry => entry.card.id)).toEqual(['tab3', 'tab2', 'tab1'])
  expect(document.querySelectorAll('[data-agent-view-card]'), '三张都叠着显示').toHaveLength(3)
  expect(videoOf(cards[0]!.key), '最前那张有视频').not.toBeNull()
  expect(videoOf(cards[1]!.key), '后面的没有视频').toBeNull()
  expect(videoOf(cards[2]!.key)).toBeNull()
  expect([mounts.get('tab3') ?? 0, mounts.get('tab2') ?? 0, mounts.get('tab1') ?? 0]).toEqual([1, 0, 0])
})

it('最前那张退场后，下一张轮到最前开始取流、出视频；离开的那张撤掉视频', async () => {
  const mounts = new Map<string, number>()
  const t = await setup(src => ['tab1', 'tab2'].map((id, index) => src.card(id, { activeAt: index + 1, mount: videoMount(mounts, id) })))
  const [front, next] = t.view.store.getState().cards
  expect(videoOf(next!.key), '前提：不在最前时没有视频').toBeNull()
  await act(async () => { t.src.set([t.src.card('tab1', { activeAt: 1, mount: videoMount(mounts, 'tab1') })]) })
  await settleRender()
  expect(videoOf(front!.key)).toBeNull()
  expect(videoOf(next!.key), '轮到最前就出视频').not.toBeNull()
  expect(document.querySelectorAll('.agent-view-frame video')).toHaveLength(1)
})

it('场景：「来源」摘要卡被内容撑满右侧整列，停在右上角的画中画放不下就不显示（MR !73 评审：不压成 1 像素、不跑出对话区）', async () => {
  const t = await setup(undefined, area => {
    const summary = document.createElement('aside')
    summary.className = 'chat-summary-card'
    summary.setAttribute('aria-label', 'summary')
    // 真实样式 max-height: calc(100% - 16px)：对话区高 600 时最高 584，正好占满距顶 8 到距底 8 的整列。
    summary.getBoundingClientRect = box({ left: AREA.left + 800 - 12 - 272, top: AREA.top + 8, width: 272, height: 584 })
    area.append(summary)
  })
  expect(t.view.store.getState().corner).toBe('top-right')
  expect(t.group(), '放不下时小窗不显示').toBeNull()
  expect(document.querySelector('.agent-view-capsule'), '胶囊同样不显示').toBeNull()
})

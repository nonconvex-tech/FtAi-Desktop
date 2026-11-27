// @vitest-environment jsdom
// 画中画浮层的组件测试：「隐藏」菜单的鼠标点击、展开态的完成效果、避开「来源」摘要卡。
// 拖动画中画：松手吸附到角，每一轮从右上角打开、拖到的角不写偏好；调过的大小记进偏好。
// 用真实的画中画核心与真实组件，只把画面源换成假的；按真实 DOM 与可访问名称操作。
import { act, createElement as h, Fragment } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentViewOverlay } from '@/components/react/chat/AgentView'
import { AgentViewIndicator } from '@/components/react/layout/workspace-view'
import { createAgentView, type ReactAgentView } from '@/stores/react/agent-view'
import { AGENT_VIEW_KEYS, type AgentViewCard, type AgentViewSource } from '@/lib/agent-view/agent-view-source'
import type { PersistenceService } from '@/types/persistence'
import { renderFixture, settleRender } from './helpers/react-render'
import { paintingMount } from './helpers/agent-view'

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
/** 假画面源：会话 a 上的卡片，挂上就交出画面；focus 是 spy，用来断言「点击没有穿透成跳转」。 */
function fakeSource() {
  const listeners = new Set<(cards: readonly AgentViewCard[]) => void>()
  let cards: AgentViewCard[] = []
  const focus = vi.fn()
  const card = (id: string, fields: Partial<AgentViewCard> = {}): AgentViewCard => ({ id, label: `${id}.test`, icon: `https://${id}.test/favicon.ico`, aspect: 4 / 3, activeAt: 1, done: false, cursor: null, mount: paintingMount, focus, ...fields })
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

// ── 3. 画中画展开着时本轮结束：卡片显示网站图标加对勾 ──
// 「画面不可用」那一层已经去掉：没画面的卡片不显示，见文件末尾。

/** 卡片里的完成效果：sr-only 的「已完成」所在的那一层；它里面要有网站图标。 */
function doneLayer(root: HTMLElement, label: string) {
  const text = [...root.querySelectorAll<HTMLElement>('*')].find(node => node.children.length === 0 && node.textContent === label)
  return text?.parentElement ?? null
}

it('场景 3：展开态本轮结束——卡片显示网站图标加对勾', async () => {
  const t = await setup(src => [src.card('ok', { done: true })])
  expect(t.view.store.getState().collapsed).toBe(false)
  const card = t.group()!.querySelector<HTMLElement>('[data-agent-view-card]')!
  const done = doneLayer(card, t.t('chat.agentView.done'))
  expect(done, '显示完成效果').not.toBeNull()
  expect(done!.querySelector('img[src="https://ok.test/favicon.ico"]'), '完成效果里有网站图标').not.toBeNull()
  expect(done!.querySelector('svg'), '完成效果里有对勾').not.toBeNull()
})

// ── 4. 拖动吸附：松手吸到判定出的角；越过离原来那一边 1/3 处就换边；角不写偏好 ──────

it.each([
  ['往左下拖出很远', -5000, 5000, 'bottom-left'],
  ['往右上拖出很远', 5000, -5000, 'top-right'],
  ['往左拖 300', -300, 0, 'top-left'],
  ['往左拖 150（中心没过中线，但越过了离右边 1/3 处）', -150, 0, 'top-left'],
  ['往左拖 100（没越过离右边 1/3 处）', -100, 0, 'top-right'],
] as const)('场景 4：按住画中画%s——松手吸附到 %s，角不写偏好', async (_label, dx, dy, expected) => {
  const t = await setup()
  const before = t.rectOf(t.group()!)
  expect(before).toMatchObject({ top: 8 })
  expect(before.left + before.width).toBe(AREA.width - 12)
  const stack = t.group()!, screen = stack.querySelector<HTMLElement>(`button[aria-label="${t.t('chat.agentView.focus', { label: 'tab1.test' })}"]`) ?? stack
  const start = { x: AREA.left + 600, y: AREA.top + 100 }
  await act(async () => {
    screen.dispatchEvent(pointer('pointerdown', start.x, start.y))
    ;(captured ?? screen).dispatchEvent(pointer('pointermove', start.x + Math.sign(dx) * 10, start.y + Math.sign(dy) * 10))
    ;(captured ?? screen).dispatchEvent(pointer('pointermove', start.x + dx, start.y + dy))
  })
  expect(t.view.store.getState().gesture, '移动过阈值后开始拖动').toBe('drag')
  await act(async () => { (captured ?? screen).dispatchEvent(pointer('pointerup', start.x + dx, start.y + dy)) })
  await settleRender()
  expect(t.view.store.getState()).toMatchObject({ gesture: null, corner: expected })
  // 旧版本记停靠角的键：现在不读也不写。
  expect(t.prefs.values.has('agentView.corner'), '不写停的角').toBe(false)
  expect(t.src.focus, '拖动不算点卡片').not.toHaveBeenCalled()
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

it('场景：对话区宽 300（可用 300 − 24 = 276）、调过的长边 400——卡片缩到 276 宽、保持比例、左右各留 12；长边仍是 400；对话区变宽后恢复', async () => {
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

type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
const CORNERS = ['top-right', 'top-left', 'bottom-left', 'bottom-right'] as const satisfies readonly Corner[]

/** 按手柄往外拖：axis 为 horizontal 或 vertical，distance 是往外的像素数。返回拖动中（松手前）的小窗落点。 */
async function dragHandleOutward(t: Awaited<ReturnType<typeof setup>>, corner: Corner, axis: 'horizontal' | 'vertical', distance: number) {
  // 手柄在停靠角的对角：停在右边的角时手柄在左边，往左变大；停在上边的角时手柄在下边，往下变大。
  const out = { x: corner.endsWith('right') ? -1 : 1, y: corner.startsWith('top') ? 1 : -1 }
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
async function setupSized(aspect: number, long: number, corner: Corner) {
  const t = await setup(src => [src.card('tab1', { aspect })])
  await act(async () => { await t.view.setWidth(long); await t.view.setCorner(corner) })
  await t.rerender(); await settleRender()
  return t
}

// 四个角各一遍（手柄在停靠角的对角）；调过的长边记进偏好。
it.each(CORNERS)('场景：竖版画面（3:4）、调过的长边 320，往外竖直拖 40px（停 %s）——长边变成 360（卡片 270×360），记进偏好', async corner => {
  const t = await setupSized(3 / 4, 320, corner)
  const during = await dragHandleOutward(t, corner, 'vertical', 40)
  expect({ width: during.width, height: during.height }).toEqual({ width: 270, height: 360 })
  expect(t.view.store.getState().width).toBe(360)
  expect(t.prefs.values.get(AGENT_VIEW_KEYS.width)).toBe(360)
})

it.each(CORNERS)('场景：竖版画面（3:4）、调过的长边 320，往外水平拖 30px（停 %s）——30 按宽高比换算成 40，长边变成 360', async corner => {
  const t = await setupSized(3 / 4, 320, corner)
  const during = await dragHandleOutward(t, corner, 'horizontal', 30)
  expect({ width: during.width, height: during.height }).toEqual({ width: 270, height: 360 })
  expect(t.view.store.getState().width).toBe(360)
  expect(t.prefs.values.get(AGENT_VIEW_KEYS.width)).toBe(360)
})

// 横版（16:9）：长边就是宽。
it.each(CORNERS.flatMap(corner => [
  [corner, '水平', 48, 'horizontal'],
  [corner, '竖直', 27, 'vertical'],
] as const))('场景：横版画面（16:9）、调过的长边 300，停 %s 往外%s拖 %dpx——取较大的位移换算成长边：变成 348（卡片 348×196）', async (corner, _label, distance, axis) => {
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

/** 挂上就往容器里放一个 video 并交出、停止时撤掉，模拟画面源；按卡片记下挂了几次。 */
function videoMount(mounts: Map<string, number>, id: string) {
  return (container: HTMLElement, onPicture: (picture: HTMLVideoElement | null) => void) => {
    mounts.set(id, (mounts.get(id) ?? 0) + 1)
    return paintingMount(container, onPicture)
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

it('场景：「来源」摘要卡被内容撑满右侧整列，停在右上角的画中画放不下——换到放得下的左上角（原来是不显示）；摘要卡变矮后回到右上角', async () => {
  let summaryRect = { left: AREA.left + 800 - 12 - 272, top: AREA.top + 8, width: 272, height: 584 }
  const t = await setup(undefined, area => {
    const summary = document.createElement('aside')
    summary.className = 'chat-summary-card'
    summary.setAttribute('aria-label', 'summary')
    // 真实样式 max-height: calc(100% - 16px)：对话区高 600 时最高 584，正好占满距顶 8 到距底 8 的整列。
    summary.getBoundingClientRect = () => box(summaryRect)()
    area.append(summary)
  })
  expect(t.view.store.getState().corner, '停的角不变').toBe('top-right')
  expect(t.group(), '换个角照常显示').not.toBeNull()
  expect(t.rectOf(t.group()!)).toMatchObject({ left: 12, top: 8 })

  summaryRect = { ...summaryRect, height: 200 }
  await act(async () => { window.dispatchEvent(new Event('resize')) })
  await settleRender()
  const back = t.rectOf(t.group()!)
  expect(back.left + back.width, '右上角空出来后回去').toBe(AREA.width - 12)
})

/** 盖满整个对话区的「来源」卡片：四个角都没有可停的空间。 */
function blockEverything(area: HTMLElement) {
  const blocker = document.createElement('aside')
  blocker.className = 'chat-summary-card'
  blocker.setAttribute('aria-label', 'summary')
  blocker.getBoundingClientRect = box(AREA)
  area.append(blocker)
}

it('四个角都放不下——小窗与胶囊都不显示，报给核心，满 1 秒后顶栏出「操控中」', async () => {
  const t = await setup(undefined, blockEverything)
  expect(t.group()).toBeNull()
  await act(async () => { t.view.collapse() })
  await settleRender()
  expect(document.querySelector('.agent-view-capsule'), '胶囊同样不显示').toBeNull()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)) })
  expect(t.view.store.getState().unseen).toBe('a')
})

// ── 没画面就不展示 ────────────────────────────────────
// 看不见靠样式（visibility: hidden），jsdom 不算样式，这里按读屏能不能读到（aria-hidden）断言，画面容器要留在页面里继续取流。

const cardIn = (t: Awaited<ReturnType<typeof setup>>, key: string) => t.group()!.querySelector<HTMLElement>(`[data-agent-view-card="${key}"]`)!
/** 挂上后先不交画面的 mount（还没画出第一帧），`paint()` 时往最近挂上的容器里放一个 video 并交出；记下挂上的容器。 */
function pendingMount() {
  const containers: HTMLElement[] = []
  let report: ((picture: HTMLVideoElement | null) => void) | undefined
  return {
    containers,
    mount: (container: HTMLElement, onPicture: (picture: HTMLVideoElement | null) => void) => { containers.push(container); report = onPicture; return () => {} },
    paint: () => { const video = document.createElement('video'); containers.at(-1)!.append(video); report!(video) },
  }
}

it('只有一张、还没画出第一帧——画中画整个看不见、读屏读不到，画面容器留在页面里照常取流；画出第一帧后原地显示，不重新取流', async () => {
  const pending = pendingMount(), containers = pending.containers
  const t = await setup(src => [src.card('tab1', { mount: pending.mount })])
  expect(t.group(), '容器要留在页面里').not.toBeNull()
  expect(t.group()!.getAttribute('aria-hidden')).toBe('true')
  expect(containers).toHaveLength(1)
  expect(t.group()!.contains(containers[0]!), '取流挂在画中画给的容器里').toBe(true)

  await act(async () => { pending.paint() })
  await settleRender()
  expect(t.group()!.hasAttribute('aria-hidden')).toBe(false)
  expect(containers, '不重新取流').toHaveLength(1)
  expect(t.group()!.contains(containers[0]!), '还是原来那个容器').toBe(true)
})

it('叠着两张、最前那张还没画面——只显示后面那张：它占最前的位置、悬停显示它的名字，点它切到它自己的窗口；最前那张出画面后叠回它前面', async () => {
  const focus1 = vi.fn(), focus2 = vi.fn(), pending = pendingMount()
  const t = await setup(src => [src.card('tab1', { activeAt: 1, focus: focus1 })])
  await act(async () => { t.src.set([t.src.card('tab1', { activeAt: 1, focus: focus1 }), t.src.card('tab2', { activeAt: 2, focus: focus2, mount: pending.mount })]) })
  await settleRender()
  const [front, back] = t.view.store.getState().cards
  expect([front!.card.id, back!.card.id]).toEqual(['tab2', 'tab1'])
  expect(t.group()!.hasAttribute('aria-hidden')).toBe(false)
  expect(cardIn(t, front!.key).getAttribute('aria-hidden'), '最前那张没画面：不显示').toBe('true')
  expect(cardIn(t, back!.key).hasAttribute('aria-hidden')).toBe(false)
  expect(cardIn(t, back!.key).hasAttribute('data-depth'), '它占最前的位置，不往里错开').toBe(false)
  expect(t.group()!.querySelector('.agent-view-controls')!.textContent, '悬停显示它的名字').toContain('tab1.test')

  const bring = vi.spyOn(t.view, 'bringToFront')
  const screen = cardIn(t, back!.key).querySelector<HTMLElement>(`button[aria-label="${t.t('chat.agentView.focus', { label: 'tab1.test' })}"]`)
  expect(screen, '看得见的最上面那张是「转到」').not.toBeNull()
  await mouseClick(screen!)
  expect(focus1, '切到它自己的窗口').toHaveBeenCalledTimes(1)
  expect(focus2).not.toHaveBeenCalled()
  expect(bring, '不调换叠放').not.toHaveBeenCalled()

  await act(async () => { pending.paint() })
  await settleRender()
  expect(cardIn(t, front!.key).hasAttribute('aria-hidden'), '出画面了就显示').toBe(false)
  expect(cardIn(t, back!.key).hasAttribute('data-depth'), '后面那张退回第二层').toBe(true)
  expect(t.group()!.querySelector('.agent-view-controls')!.textContent).toContain('tab2.test')
})

it('后面没画面的卡片不占层数——对话区只放得下一两张时，叠着三张、只有最前那张有画面，照常显示', async () => {
  // 对话区 200 宽：一张卡片放得下（176 宽），叠着三张时整叠往里错开两步就放不下了（与胶囊用例同样的窄对话区；长边低于 160 算放不下）。
  const t = await setup(src => ['tab1', 'tab2', 'tab3'].map((id, index) => src.card(id, { activeAt: index + 1 })), area => {
    area.getBoundingClientRect = box({ left: 100, top: 50, width: 200, height: 600 })
  })
  expect(t.view.store.getState().cards.map(entry => entry.card.id), '前提：叠着三张，后两张从没在最前取过流').toEqual(['tab3', 'tab2', 'tab1'])
  expect(t.group()).not.toBeNull()
  expect(t.group()!.hasAttribute('aria-hidden')).toBe(false)
})

it('卡片都没画面时收起——胶囊照常显示', async () => {
  const t = await setup(src => [src.card('tab1', { mount: pendingMount().mount })])
  await act(async () => { t.view.collapse() })
  await settleRender()
  expect(document.querySelector(`button[aria-label="${t.t('chat.agentView.expand')}"]`)).not.toBeNull()
})

it('画中画开着、卡片都没画面满 1 秒——顶栏出「操控中」，提示「点击转到被控的窗口或标签」，点它转到叠放最前那张的窗口；出了画面就收回', async () => {
  const f = await renderFixture()
  cleanup.push(() => f.dispose())
  const view = f.app.agentView
  await view.connect()
  const focus = vi.fn(), pending = pendingMount()
  const card: AgentViewCard = { id: 'w1', label: 'App', aspect: 4 / 3, activeAt: 1, done: false, cursor: null, mount: pending.mount, focus }
  cleanup.push(view.addSource({ watch(sessionId, listener) { listener(sessionId === 'a' ? [card] : []); return () => {} } }))
  view.setCurrentSession('a')
  const area = document.createElement('section')
  area.getBoundingClientRect = box(AREA)
  document.body.append(area)
  await f.render(h(Fragment, null, h(AgentViewIndicator, { sessionId: 'a' }), h(AgentViewOverlay, { view, area: { current: area }, sessionId: 'a' })))
  await settleRender()
  const t = f.app.foundation.messages.t
  const indicator = () => document.querySelector<HTMLElement>(`button[aria-label="${t('chat.agentView.indicatorFocus')}"]`)
  expect(indicator(), '不到 1 秒不出').toBeNull()

  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)) })
  expect(indicator()).not.toBeNull()
  await act(async () => { indicator()!.click() })
  expect(focus, '转到最前那张的窗口').toHaveBeenCalledTimes(1)

  await act(async () => { pending.paint() })
  await settleRender()
  expect(indicator(), '出了画面就收回').toBeNull()
})

it('对照：隐藏了这个对话时顶栏的「操控中」照旧：提示「点击显示画中画」，点它重新显示', async () => {
  const f = await renderFixture()
  cleanup.push(() => f.dispose())
  const view = f.app.agentView
  await view.connect()
  const card: AgentViewCard = { id: 'w1', label: 'App', aspect: 4 / 3, activeAt: 1, done: false, cursor: null, mount: () => () => {}, focus: vi.fn() }
  cleanup.push(view.addSource({ watch(sessionId, listener) { listener(sessionId === 'a' ? [card] : []); return () => {} } }))
  view.setCurrentSession('a')
  await act(async () => { await view.hideSession('a') })
  await f.render(h(AgentViewIndicator, { sessionId: 'a' }))
  await settleRender()
  const t = f.app.foundation.messages.t
  const indicator = document.querySelector<HTMLElement>(`button[aria-label="${t('chat.agentView.indicator')}"]`)
  expect(indicator).not.toBeNull()
  await act(async () => { indicator!.click() })
  expect(view.store.getState().sessions.a).toBe('shown')
})

// ── 叠放时每张卡片保持自己的比例（照 Codex 26.1117 实测） ──────────────────────

const sizeOf = (node: HTMLElement) => ({ width: parseFloat(node.style.width), height: parseFloat(node.style.height) })

it('叠着一横一竖两张：后面的竖卡片按自己的比例画（长边与最前那张相同），不跟最前那张变形', async () => {
  const t = await setup(src => [src.card('tall', { aspect: 0.5, activeAt: 1 }), src.card('wide', { aspect: 16 / 9, activeAt: 2 })])
  const [front, back] = t.view.store.getState().cards
  expect([front!.card.id, back!.card.id]).toEqual(['wide', 'tall'])
  expect(sizeOf(t.group()!), '整个小窗按最前那张定位').toEqual({ width: 272, height: 153 })
  expect(sizeOf(cardIn(t, front!.key))).toEqual({ width: 272, height: 153 })
  expect(sizeOf(cardIn(t, back!.key)), '后面的竖卡片：高是长边 272，宽按 1:2').toEqual({ width: 136, height: 272 })
})

it('点后面的竖卡片挪到最前：小窗变成它的形状，退到后面的横卡片保持自己的比例', async () => {
  const t = await setup(src => [src.card('tall', { aspect: 0.5, activeAt: 1 }), src.card('wide', { aspect: 16 / 9, activeAt: 2 })])
  const [wide, tall] = t.view.store.getState().cards
  await act(async () => { t.view.bringToFront(tall!.key) })
  await settleRender()
  expect(t.view.store.getState().cards.map(entry => entry.card.id)).toEqual(['tall', 'wide'])
  expect(sizeOf(t.group()!)).toEqual({ width: 136, height: 272 })
  expect(sizeOf(cardIn(t, tall!.key))).toEqual({ width: 136, height: 272 })
  expect(sizeOf(cardIn(t, wide!.key))).toEqual({ width: 272, height: 153 })
})

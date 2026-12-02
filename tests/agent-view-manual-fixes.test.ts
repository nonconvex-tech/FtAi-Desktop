// @vitest-environment jsdom
// 画中画手动验收后的修复（核心一层：真实的画中画核心与假画面源）。
//
// A. 拖动松手吸附到角，每一轮弹出、重启应用都从右上角打开，拖到的角不写偏好；调过的大小记进偏好
//    `agentView.width`，新一轮、重启都保持，超范围宽度夹回 400。
// B. 收起时状态里仍是整叠（最多 5 张）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentView, type ReactAgentView } from '@/stores/react/agent-view'
import { AGENT_VIEW_KEYS, type AgentViewCard, type AgentViewSource } from '@/lib/agent-view/agent-view-source'
import type { PersistenceService } from '@/types/persistence'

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

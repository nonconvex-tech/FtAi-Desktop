// @vitest-environment jsdom
// 画中画在真实应用编排里的接线：当前对话、切走、新聊天页、用户自己开标签、隐藏时不展开侧栏、无人值守、点画面。
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentViewCard, AgentViewSource } from '@/lib/agent-view/agent-view-source'
import { browserApplication } from './helpers/browser-application'
import type { ReactAgentView } from '@/stores/react/agent-view'
import type { Message } from '@/types'
import { hostSession } from './helpers/react-application'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); document.body.replaceChildren() })
async function fixture() { const f = await browserApplication(); cleanup.push(f.dispose); return f }
/** 画中画核心挂在应用上（app.agentView）；还没接上时给出断言失败而不是类型错误。 */
function agentViewOf(app: object): ReactAgentView {
  const view = (app as { agentView?: ReactAgentView }).agentView
  expect(view, '应用上应挂着画中画核心 app.agentView').toBeDefined()
  return view!
}
const ids = (view: ReactAgentView) => view.store.getState().cards.map(entry => entry.card.id)

describe('场景：侧栏收着，agent 在本对话里开始操控内置浏览器', () => {
  it('侧栏不展开，标签在侧栏里成为当前标签；画中画出现这张卡片', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    expect(f.shell.panels.current().open).toBe(false)
    const { tab } = await f.open()
    expect(f.shell.panels.current().open).toBe(false)
    expect(f.shell.panels.current().sideActive).toBe(tab.id)
    expect(f.app.browserRuntime.store.getState().panels.has('a')).toBe(false)
    expect(view.store.getState().visible).toBe(true)
    expect(ids(view)).toEqual([tab.id])
  })
})

describe('场景：切到别的对话，或进新聊天页', () => {
  it('画中画不显示；切回来后恢复显示', async () => {
    const f = await fixture(), view = agentViewOf(f.app), { tab } = await f.open()
    f.app.workspace.selectSession('b')
    expect(view.store.getState().visible).toBe(false)
    f.app.workspace.selectSession('a')
    expect(view.store.getState().visible).toBe(true)
    expect(ids(view)).toEqual([tab.id])
    expect(f.app.workspace.newChat()).toBe(true)
    expect(view.store.getState().visible).toBe(false)
  })
  it('后台对话被操控：不出现在当前对话的画中画里，切过去才显示', async () => {
    const f = await fixture(), view = agentViewOf(f.app), { tab } = await f.open('b')
    expect(view.store.getState().visible).toBe(false)
    f.app.workspace.selectSession('b')
    expect(ids(view)).toEqual([tab.id])
  })
})

describe('场景：用户自己在侧栏里开标签浏览，没有 agent 操控', () => {
  it('照旧展开侧栏，不出现画中画', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    f.shell.panels.openBrowser('side', undefined, 'https://user.test/')
    expect(f.shell.panels.current().open).toBe(true)
    expect(view.store.getState().visible).toBe(false)
    expect(view.store.getState().cards).toEqual([])
  })
})

describe('补充：开了「总是隐藏画中画」或隐藏了这个对话时，agent 打开标签同样不展开侧栏', () => {
  it('总是隐藏：不展开侧栏、不出现画中画，顶栏出现「操控中」', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    await view.setAlwaysHide(true)
    const { tab } = await f.open()
    expect(f.shell.panels.current().open).toBe(false)
    expect(f.shell.panels.current().sideActive).toBe(tab.id)
    expect(view.store.getState().visible).toBe(false)
    expect(view.store.getState().indicators.has('a')).toBe(true)
  })
  it('只隐藏这个对话：再开标签同样不展开侧栏，也不切当前标签', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    const first = await f.open()
    await view.hideSession('a')
    const { tab } = await f.open()
    expect(f.shell.panels.current().open).toBe(false)
    expect(f.shell.panels.current().sideActive).toBe(first.tab.id)
    expect(tab.id).not.toBe(first.tab.id)
    expect(view.store.getState().visible).toBe(false)
  })
})

describe('场景：定时任务等无人值守的轮次操控内置浏览器', () => {
  it('本轮由定时任务发起：不弹画中画，也不展开侧栏', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    const note: Message = { id: 'schedule-note:1', sessionId: 'a', role: 'system', content: 'daily', createdAt: 1, status: 'done', turnId: 'a:1', systemNote: { kind: 'schedule', scheduleIds: ['daily'] } }
    f.app.workspace.updateMessages('a', messages => [...messages, note])
    await f.open('a', 1)
    expect(view.store.getState().visible).toBe(false)
    expect(view.store.getState().cards).toEqual([])
    expect(f.shell.panels.current().open).toBe(false)
  })
  it('同一对话下一轮有人看着时照常弹出', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    const note: Message = { id: 'schedule-note:1', sessionId: 'a', role: 'system', content: 'daily', createdAt: 1, status: 'done', turnId: 'a:1', systemNote: { kind: 'schedule', scheduleIds: ['daily'] } }
    f.app.workspace.updateMessages('a', messages => [...messages, note])
    await f.open('a', 1)
    const { tab } = await f.open('a', 2)
    expect(ids(view)).toEqual([tab.id])
  })
})

describe('场景：点画中画的画面', () => {
  it('侧栏展开并显示那个标签', async () => {
    const f = await fixture(), view = agentViewOf(f.app), first = await f.open(), second = await f.open()
    expect(f.shell.panels.current().open).toBe(false)
    view.store.getState().cards.find(entry => entry.card.id === first.tab.id)!.card.focus()
    expect(f.shell.panels.current().open).toBe(true)
    expect(f.shell.panels.current().sideActive).toBe(first.tab.id)
    expect(f.shell.panels.current().sideActive).not.toBe(second.tab.id)
  })
  // 走查发现（修法：点画中画直接展开右栏）：右栏展开过一次、再用顶栏收起后，
  // 浏览器记的「面板开着」还在，点画中画时它和当前标签都没变，右栏就不展开了。
  it('右栏展开过、用顶栏收起后，再点同一张画面：右栏重新展开并显示那个标签', async () => {
    const f = await fixture(), view = agentViewOf(f.app), { tab } = await f.open()
    const card = () => view.store.getState().cards.find(entry => entry.card.id === tab.id)!.card
    card().focus()
    expect(f.shell.panels.current().open).toBe(true)
    f.shell.panels.toggleSide()
    expect(f.shell.panels.current().open).toBe(false)
    card().focus()
    expect(f.shell.panels.current().open).toBe(true)
    expect(f.shell.panels.current().sideActive).toBe(tab.id)
  })
  it('收起后 agent 又开了新标签，点画中画最前那张（新标签）：右栏展开并显示新标签', async () => {
    const f = await fixture(), view = agentViewOf(f.app), first = await f.open()
    view.store.getState().cards.find(entry => entry.card.id === first.tab.id)!.card.focus()
    f.shell.panels.toggleSide()
    const second = await f.open()
    // 收着时 agent 新开的页不展开右栏，也不切当前标签（照 Codex）。
    expect(f.shell.panels.current().open).toBe(false)
    expect(f.shell.panels.current().sideActive).toBe(first.tab.id)
    view.store.getState().cards.find(entry => entry.card.id === second.tab.id)!.card.focus()
    expect(f.shell.panels.current().open).toBe(true)
    expect(f.shell.panels.current().sideActive).toBe(second.tab.id)
  })
})

/**
 * 电脑操控那一路的替身：给对话 a 推一张应用窗口卡片。只用来看它在右栏显示浏览器时还在不在。
 */
function desktopSource(sessionId = 'a'): AgentViewSource {
  const card: AgentViewCard = {
    id: 'window-1', label: '文本编辑', icon: null, aspect: 16 / 10, activeAt: 1, done: false, cursor: null,
    mount: () => () => {}, focus: () => {},
  }
  return { watch: (id, listener) => { listener(id === sessionId ? [card] : []); return () => {} } }
}

/**
 * 右栏宿主的替身：夹具没渲染右栏组件，浏览器运行时拿不到宿主，标签永远不算「显示在窗口里」。
 * 照右栏的做法（`manageLayout` + `registerHost`）：右栏开着时给它显示的那个标签登记一个落在窗口里的宿主，收起或换走时撤掉。
 * jsdom 量不出尺寸，几何直接给（jsdom 窗口 1024×768）。
 */
function sideHost(f: Awaited<ReturnType<typeof fixture>>) {
  const element = document.createElement('div')
  element.getBoundingClientRect = () => ({ left: 600, top: 60, width: 400, height: 600, right: 1000, bottom: 660, x: 600, y: 60, toJSON() {} }) as DOMRect
  document.body.append(element)
  f.app.browserRuntime.manageLayout(true)
  let release: (() => void) | undefined, registered: string | undefined
  const sync = () => {
    const { open, sideActive } = f.shell.panels.current()
    const id = open && sideActive ? sideActive : undefined
    if (id === registered) return
    release?.(); release = undefined; registered = id
    if (id) release = f.app.browserRuntime.registerHost(id, element)
  }
  const unsubscribe = f.shell.panels.store.subscribe(sync)
  sync()
  cleanup.push(async () => { unsubscribe(); release?.(); element.remove() })
}

// 右栏正显示着这个对话的内置浏览器时，压掉这个对话的全部内置浏览器卡片——
// 右栏顶部的标签条已经列着所有标签，画中画再显示其他被控标签是重复的；电脑操控的卡片别处看不到，照常显示。
describe('场景：右栏正显示着这个对话的内置浏览器', () => {
  it('agent 开了两个标签，点其中一张展开右栏：两张浏览器卡片都不显示；收起右栏后两张都回来', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    sideHost(f)
    const first = await f.open(), second = await f.open()
    expect(ids(view).sort()).toEqual([first.tab.id, second.tab.id].sort())
    view.store.getState().cards.find(entry => entry.card.id === second.tab.id)!.card.focus()
    expect(f.shell.panels.current().open).toBe(true)
    expect(f.shell.panels.current().sideActive).toBe(second.tab.id)
    expect(ids(view)).toEqual([])
    f.shell.panels.toggleSide()
    expect(f.shell.panels.current().open).toBe(false)
    expect(ids(view).sort()).toEqual([first.tab.id, second.tab.id].sort())
  })
  it('右栏显示的是用户自己开的标签、agent 在操作没显示的那个：agent 那张卡片同样不显示', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    sideHost(f)
    const { tab } = await f.open()
    expect(ids(view)).toEqual([tab.id])
    f.shell.panels.openBrowser('side', undefined, 'https://user.test/')
    expect(f.shell.panels.current().open).toBe(true)
    expect(f.shell.panels.current().sideActive).not.toBe(tab.id)
    expect(ids(view)).toEqual([])
  })
  it('同一对话里电脑操控的卡片：右栏显示着浏览器时照常显示，浏览器卡片全部不显示', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    sideHost(f)
    const remove = view.addSource(desktopSource())
    cleanup.push(async () => { remove() })
    const first = await f.open(), second = await f.open()
    expect(ids(view).sort()).toEqual([first.tab.id, second.tab.id, 'window-1'].sort())
    view.store.getState().cards.find(entry => entry.card.id === first.tab.id)!.card.focus()
    expect(f.shell.panels.current().open).toBe(true)
    expect(ids(view)).toEqual(['window-1'])
  })
})

describe('场景：侧聊里的 agent 操控内置浏览器', () => {
  it('主对话的画中画不显示它（「当前对话」只看主对话）', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    f.services.chat.forkSideChat.mockImplementation(async () => { f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [hostSession('side-1')] }); return 'side-1' })
    expect(await f.app.sideChats.open('a')).toBe(true)
    expect(f.app.sideChats.selected('a')?.sessionId).toBe('side-1')
    const { tab } = await f.open('side-1')
    expect(tab.sessionId).toBe('side-1')
    expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
    expect(view.store.getState().visible).toBe(false)
    expect(view.store.getState().cards).toEqual([])
  })
})

describe('场景：会话被接替（换成新的会话 id）', () => {
  it('卡片跟到新会话：接替后当前对话是新会话，画中画照常显示这张卡片', async () => {
    const f = await fixture(), view = agentViewOf(f.app), { tab } = await f.open('a')
    f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b'), hostSession('a2')], sideChats: [] })
    expect(await f.app.replacements.replace('a', 'a2')).toBe(true)
    expect(f.app.workspace.store.getState().currentSessionId).toBe('a2')
    expect(view.store.getState().visible).toBe(true)
    expect(ids(view)).toEqual([tab.id])
    // 原来那一轮的控制随接替断开：迁过去的卡片是「本轮已结束」。
    expect(view.store.getState().cards[0]?.card.done).toBe(true)
  })
  it('这个对话记的显示/隐藏跟到新会话：隐藏过的接替后仍隐藏，顶栏出现「操控中」', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    await f.open('a')
    await view.hideSession('a')
    f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b'), hostSession('a2')], sideChats: [] })
    expect(await f.app.replacements.replace('a', 'a2')).toBe(true)
    expect(view.store.getState().sessions).toMatchObject({ a2: 'hidden' })
    expect(view.store.getState().sessions).not.toHaveProperty('a')
    expect(view.store.getState().visible).toBe(false)
    expect(view.store.getState().indicators.has('a2')).toBe(true)
  })
})

describe('场景：丢弃一个出过画中画的侧聊；归档一个出过画中画的对话', () => {
  it('侧聊在跑时操控浏览器也不留下记录（画中画只订阅主对话与在跑的主对话）；丢弃侧聊不动普通对话的记录；归档普通对话后记录保留', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    f.services.chat.forkSideChat.mockImplementation(async () => { f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [hostSession('side-1')] }); return 'side-1' })
    await f.open('a')
    await view.hideSession('b')
    expect(view.store.getState().sessions).toEqual({ a: 'shown', b: 'hidden' })
    expect(await f.app.sideChats.open('a')).toBe(true)
    // 侧聊这一轮在跑，agent 在侧聊里操控内置浏览器。
    await f.app.chat.ensureHistory('side-1')
    f.app.chat.store.setState(state => ({ sessions: new Map(state.sessions).set('side-1', { ...state.sessions.get('side-1')!, running: true }) }))
    const { tab } = await f.open('side-1')
    expect(tab.sessionId).toBe('side-1')
    expect(view.store.getState().sessions).not.toHaveProperty('side-1')
    // 丢弃侧聊：普通对话的记录不受影响。
    expect(await f.app.sideChats.discard('side-1')).toBe(true)
    expect(view.store.getState().sessions).toEqual({ a: 'shown', b: 'hidden' })
    // 归档普通对话：还能恢复，记录保留。
    expect(await f.app.sessionOperations.archive('a')).toBe(true)
    expect(f.app.workspace.getSession('a')?.archived).toBe(true)
    expect(view.store.getState().sessions).toEqual({ a: 'shown', b: 'hidden' })
    // 偏好里从没写过侧聊的记录。
    const writes = f.services.foundation.persistence.set.mock.calls.filter(([key]) => key === 'agentView.sessions')
    expect(writes.every(([, value]) => !Object.hasOwn(value as object, 'side-1'))).toBe(true)
    expect(writes.at(-1)?.[1]).toEqual({ a: 'shown', b: 'hidden' })
  })
})

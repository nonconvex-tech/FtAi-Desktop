// @vitest-environment jsdom
// 画中画在真实应用编排里的接线：当前对话、切走、新聊天页、用户自己开标签、隐藏时不展开侧栏、无人值守、点画面。
import { afterEach, describe, expect, it } from 'vitest'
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
  it('只隐藏这个对话：再开标签同样不展开侧栏', async () => {
    const f = await fixture(), view = agentViewOf(f.app)
    await f.open()
    await view.hideSession('a')
    const { tab } = await f.open()
    expect(f.shell.panels.current().open).toBe(false)
    expect(f.shell.panels.current().sideActive).toBe(tab.id)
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

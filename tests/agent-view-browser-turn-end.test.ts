// @vitest-environment jsdom
/**
 * 照 Codex：一轮结束（不论什么原因）时，画中画里这个对话的浏览器卡片立刻退场，不显示对勾，不论标签关没关。
 *
 * - 画面源（内置浏览器给画中画的卡片）：轮末之后不再给出这一轮的卡片，而不是标成 done 等核心计时退场。
 * - 画中画核心：轮末之后马上没有这些卡片，也没有处在完成态的卡片。
 * - 下一轮 agent 再操作留下来的标签，卡片照常回来。
 *
 * 宿主在一轮结束时（完成、中断、出错都一样）推轮末帧，界面不区分原因。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import type { ReactAgentView } from '@/stores/react/agent-view'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
import { agentTabsApp } from './helpers/browser-agent-turn'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const syncCleanup: (() => void)[] = []
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
  for (const dispose of syncCleanup.splice(0).reverse()) dispose()
  document.body.replaceChildren()
  vi.useRealTimers()
})

async function sourceFixture() {
  const f = await browserRuntimeFixture(syncCleanup)
  const listener = vi.fn<(cards: readonly AgentViewCard[]) => void>()
  syncCleanup.push(f.runtime.viewSource.watch('a', listener))
  const cards = (): readonly AgentViewCard[] => listener.mock.calls.at(-1)?.[0] ?? []
  /** 用户自己开的标签，这一轮被 agent 读过（轮末不会被关掉）。 */
  async function userTabUsed(turn = 1) {
    const tab = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const backends = await f.context('a', turn)
    expect(await backends.builtin.resolveTab(tab.id)).toMatchObject({ status: 'ok' })
    return tab
  }
  return { ...f, cards, userTabUsed }
}

describe('画面源：轮末之后不再给出这一轮的卡片', () => {
  it('留下来的标签（用户的页）：轮末之后没有它的卡片，也没有 done 的卡片', async () => {
    const f = await sourceFixture()
    const tab = await f.userTabUsed()
    expect(f.cards().map(card => card.id)).toEqual([tab.id])

    f.executor.finishTurn('a', 'a:1', true)

    expect(f.runtime.store.getState().tabs.has(tab.id)).toBe(true)
    expect(f.cards()).toEqual([])
  })

  it('agent 开的页：轮末之后同样没有卡片', async () => {
    const f = await sourceFixture()
    const { target } = await f.open('a', 1)
    expect(f.cards().map(card => card.id)).toEqual([target.tabId])

    f.executor.finishTurn('a', 'a:1', true)

    expect(f.cards().some(card => card.id === target.tabId)).toBe(false)
    expect(f.cards().some(card => card.done)).toBe(false)
  })

  it('下一轮 agent 再操作留下来的标签：卡片回来，是进行中', async () => {
    const f = await sourceFixture()
    const tab = await f.userTabUsed(1)
    f.executor.finishTurn('a', 'a:1', true)
    expect(f.cards()).toEqual([])

    const next = await f.context('a', 2)
    expect(await next.builtin.resolveTab(tab.id)).toMatchObject({ status: 'ok' })

    expect(f.cards()).toHaveLength(1)
    expect(f.cards()[0]).toMatchObject({ id: tab.id, done: false })
  })

  it('宿主重新连上（按这一轮结束处理）：同样不再给出卡片', async () => {
    const f = await sourceFixture()
    const tab = await f.userTabUsed()
    expect(f.cards().map(card => card.id)).toEqual([tab.id])

    f.executor.reset()

    expect(f.cards()).toEqual([])
  })
})

describe('画中画核心：轮末之后卡片立刻退场，不显示对勾', () => {
  function agentViewOf(app: object): ReactAgentView {
    const view = (app as { agentView?: ReactAgentView }).agentView
    expect(view, '应用上应挂着画中画核心 app.agentView').toBeDefined()
    return view!
  }

  it('agent 开的页与用户的页都在操作：轮末之后核心里马上没有这些卡片，也没有完成态的卡片', async () => {
    const f = await agentTabsApp(cleanup), view = agentViewOf(f.app)
    const user = f.userTab('a', 'https://user.test/inbox')
    f.shell.panels.setSideOpen(false)
    const { tab } = await f.open('a', 1)
    await f.call('browser_read', { tabId: user.id }, 'a', 1)
    const ids = () => view.store.getState().cards.map(entry => entry.card.id)
    expect(ids()).toEqual(expect.arrayContaining([tab.id, user.id]))

    // 轮末之后同步检查：退场不等核心给完成态卡片的停留时间
    f.endTurn('a', 1)

    expect(ids()).not.toContain(tab.id)
    expect(ids()).not.toContain(user.id)
    expect(view.store.getState().cards.some(entry => entry.card.done)).toBe(false)
  })
})

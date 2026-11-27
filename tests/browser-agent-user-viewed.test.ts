// @vitest-environment jsdom
/**
 * 用户自己在右栏看过的 agent 标签，轮末不关；没做完的一轮（用户按停止）一个都不关。
 *
 * 轮末只按模型的标记收标签，会把用户正看着、正要接手的页收走：
 * - 用户点画中画卡片或在标签条切到 agent 的标签、展开右栏看到它，都算显示过，与模型要求显示一样此后不再关；
 *   判据与 `browser_tabs` 的 shown 相同（落点可见、与窗口有交集），不管是谁让它显示的。
 * - 用户按停止（以及出错、宿主退出）时这一轮没做完：用过的标签只释放，用户能在标签条找到 agent 做到一半的页接着做。
 * - 用户从没看过、这一轮正常做完的临时标签照常关掉。
 *
 * 走浏览器运行时：那里有真实的落点判据（右栏宿主有尺寸，标签显示在它里面）与真实的 webview；轮末经执行器推来，
 * 与宿主推轮末帧之后的那一步相同。模型要求显示的一路见 browser-agent-shown-keep.test.ts。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); document.body.replaceChildren() })

async function fixture() {
  const f = await browserRuntimeFixture(cleanup)
  const state = () => f.runtime.store.getState()
  const shown = () => [...f.runtime.viewSource.shownTabs()]
  /** agent 在这一轮开一个标签，停在真实网页上（空白页不算网页）。 */
  async function agentPage(turn = 1) {
    const opened = await f.open('a', turn)
    opened.frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: `https://proof.test/page-${turn}` }))
    return opened.target.tabId
  }
  /** 画中画这个对话最近一次推来的卡片。 */
  function cards() {
    let latest: readonly AgentViewCard[] = []
    cleanup.push(f.runtime.viewSource.watch('a', next => { latest = next }))
    return (id: string) => latest.find(card => card.id === id)
  }
  /** agent 在这一轮又用到这个标签（读一次页面）。 */
  async function use(id: string, turn: number) {
    const backends = await f.context('a', turn)
    expect(await backends.builtin.resolveTab(id)).toMatchObject({ status: 'ok' })
  }
  const end = (turn: number) => f.executor.finishTurn('a', `a:${turn}`, true)
  const stop = (turn: number) => f.executor.finishTurn('a', `a:${turn}`, false)
  return { ...f, state, shown, agentPage, cards, use, end, stop }
}

describe('用户自己在右栏看过的 agent 标签：轮末不关', () => {
  it('点画中画卡片在右栏看 agent 的检索页：轮末不关，右栏不收起；之后收起右栏、下一轮被用到又没标记也不关', async () => {
    const f = await fixture()
    const card = f.cards()
    const id = await f.agentPage(1)
    expect(f.shown()).toEqual([])

    card(id)!.focus()
    expect(f.shown()).toEqual([id])

    f.end(1)
    expect(f.state().tabs.has(id)).toBe(true)
    expect(f.state().panels.has('a')).toBe(true)
    expect(f.shown()).toEqual([id])

    f.runtime.showPanel('a', false)
    await f.use(id, 2)
    f.end(2)
    expect(f.state().tabs.has(id)).toBe(true)
  })

  it('在标签条里切到 agent 的标签：轮末不关', async () => {
    const f = await fixture()
    const user = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const id = await f.agentPage(1)
    expect(f.shown()).toEqual([user.id])

    f.runtime.select(id)
    expect(f.shown()).toEqual([id])

    f.end(1)
    expect(f.state().tabs.has(id)).toBe(true)
  })

  it('agent 的第一个标签是标签条上的当前标签，用户展开右栏看到它：轮末不关', async () => {
    const f = await fixture()
    const id = await f.agentPage(1)
    expect(f.state().active.get('a')).toBe(id)
    expect(f.shown()).toEqual([])

    f.runtime.showPanel('a', true)
    expect(f.shown()).toEqual([id])
    f.runtime.showPanel('a', false)

    f.end(1)
    expect(f.state().tabs.has(id)).toBe(true)
  })

  it('交接页：上一轮标了交接，用户打开看过（登录或填写），这一轮模型读了一次却没重标：不关', async () => {
    const f = await fixture()
    const id = await f.agentPage(1)
    const backends = await f.context('a', 1)
    expect(backends.builtin.keepTab(id, 'handoff')).toBe(true)
    f.end(1)
    expect(f.state().tabs.has(id)).toBe(true)

    // 用户在两轮之间打开这一页登录，看完收起右栏
    f.runtime.select(id)
    f.runtime.showPanel('a', false)

    await f.use(id, 2)
    f.end(2)
    expect(f.state().tabs.has(id)).toBe(true)
  })

  it('用户从没看过的临时标签（右栏一直显示着用户自己的标签）：轮末照常关掉', async () => {
    const f = await fixture()
    const user = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const id = await f.agentPage(1)
    expect(f.shown()).toEqual([user.id])

    f.end(1)

    expect(f.state().tabs.has(id)).toBe(false)
    expect(f.state().tabs.has(user.id)).toBe(true)
  })

  it('用户停在别的对话：这个对话的右栏开着也不算看过，轮末照常关掉', async () => {
    const f = await fixture()
    f.select('b')
    const id = await f.agentPage(1)
    f.runtime.showPanel('a', true)
    expect(f.shown()).toEqual([])

    f.end(1)
    expect(f.state().tabs.has(id)).toBe(false)
  })
})

describe('用户按停止（这一轮没做完）：一个都不关', () => {
  it('只在画中画里看着 agent 填表时按停止：页面不关、只释放，用户能在标签条找到它接手；接手看过之后正常做完的下一轮也不关', async () => {
    const f = await fixture()
    const user = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const id = await f.agentPage(1)
    const handle = f.state().tabs.get(id)?.webContentsId
    expect(f.shown()).toEqual([user.id])

    f.stop(1)

    expect(f.state().tabs.has(id)).toBe(true)
    expect(f.state().tabs.get(id)?.turnId).toBeUndefined()
    expect(f.services.agent.detach).toHaveBeenCalledWith(id, handle)

    // 用户在标签条里切过去接着填，再让 agent 继续
    f.runtime.select(id)
    await f.use(id, 2)
    f.end(2)
    expect(f.state().tabs.has(id)).toBe(true)
  })

  it('停止时没去看、下一轮 agent 接着用并正常做完：没看过也没标记的临时页那时照常关掉', async () => {
    const f = await fixture()
    const user = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const id = await f.agentPage(1)

    f.stop(1)
    expect(f.state().tabs.has(id)).toBe(true)

    await f.use(id, 2)
    f.end(2)
    expect(f.state().tabs.has(id)).toBe(false)
    expect(f.state().tabs.has(user.id)).toBe(true)
  })
})

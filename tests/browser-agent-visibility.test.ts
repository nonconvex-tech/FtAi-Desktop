// @vitest-environment jsdom
/**
 * 照 Codex：agent 开的标签不自动成为侧栏的当前标签；要不要把浏览器显示给用户，由模型决定（`browser_open` 的 `visible`
 * 与 `browser_show`）。
 *
 * - 开标签：没要求显示时只加进这个对话的标签条，不成为当前标签、不展开右栏，用户在看的标签不变。
 * - 显示：这个对话是当前对话时右栏展开并切到那个标签；用户停在别的对话时现在不展开，结果里带 `pending: true`，
 *   用户切回这个对话时再展开并切过去。
 * - 收起：右栏正显示这个标签时收起，否则什么都不变，调用照常成功。
 * - 列标签：每个标签带 `shown`，即此刻是否正显示在右栏。
 *
 * 前三组走真实应用编排（右栏是真实的面板 store，调用经宿主推来的调用帧执行）；列标签走浏览器运行时，那里有真实的落点判据。
 * 子 agent、侧聊与无人值守的一轮不能显示，由宿主拒绝（apps/rust-host/plugins/browser/tests/service.rs）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentTabsApp, modelField, modelJson } from './helpers/browser-agent-turn'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
import { browserToolServiceDesktop } from '@/services/desktop/browser-tool'

const cleanup: (() => Promise<void>)[] = []
const syncCleanup: (() => void)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
  for (const dispose of syncCleanup.splice(0).reverse()) dispose()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('agent 开标签不切当前标签', () => {
  it('没要求显示：标签加进这个对话的标签条，不成为当前标签，右栏不展开；用户之前在看的标签仍是当前标签', async () => {
    const f = await agentTabsApp(cleanup)
    const user = f.userTab('a', 'https://user.test/inbox')
    expect(f.panel().sideActive).toBe(user.id)
    f.shell.panels.setSideOpen(false)
    expect(f.panel().open).toBe(false)

    const { tab } = await f.open('a', 1)

    expect(tab.openedBy).toBe('agent')
    expect(f.panel().side.map(item => item.id)).toContain(tab.id)
    expect(f.panel().sideActive).toBe(user.id)
    expect(f.panel().open).toBe(false)
    expect(f.active('a')).toBe(user.id)
  })

  it('右栏已由用户展开、正显示用户的标签：agent 开不显示的新标签（不给 visible 或给 false），右栏仍显示用户的标签，焦点不动', async () => {
    const f = await agentTabsApp(cleanup)
    const user = f.userTab('a', 'https://user.test/inbox')
    expect(f.panel().open).toBe(true)
    const revision = f.shell.panels.store.getState().focusRevision

    await f.open('a', 1)
    await f.call('browser_open', { url: 'https://proof.test/hidden', visible: false })

    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(user.id)
    expect(f.active('a')).toBe(user.id)
    expect(f.panel().side).toHaveLength(3)
    expect(f.shell.panels.store.getState().focusRevision).toBe(revision)
  })

  it('对话里原本没有标签：agent 开的第一个标签是标签条上的当前标签，但不展开右栏；再开第二个不切过去', async () => {
    const f = await agentTabsApp(cleanup)
    expect(f.panel().side).toHaveLength(0)

    const first = await f.open('a', 1)

    expect(f.active('a')).toBe(first.tab.id)
    expect(f.panel().sideActive).toBe(first.tab.id)
    expect(f.panel().open).toBe(false)

    const second = await f.open('a', 1)

    expect(f.panel().side.map(item => item.id)).toEqual([first.tab.id, second.tab.id])
    expect(f.active('a')).toBe(first.tab.id)
    expect(f.panel().sideActive).toBe(first.tab.id)
    expect(f.panel().open).toBe(false)
  })
})

describe('agent 要求显示', () => {
  it('开标签时要求显示，且这个对话是当前对话：右栏展开并切到这个标签', async () => {
    const f = await agentTabsApp(cleanup)
    const user = f.userTab('a', 'https://user.test/inbox')
    f.shell.panels.setSideOpen(false)

    const outcome = await f.call('browser_open', { url: 'https://proof.test/shown', visible: true })
    expect(outcome).toMatchObject({ kind: 'page' })
    expect(modelField(outcome, 'pending'), '当前对话里显示不用等').toBe(false)
    const tab = f.lastTab()

    expect(tab.id).not.toBe(user.id)
    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(tab.id)
    expect(f.active('a')).toBe(tab.id)
  })

  it('对话里还没有标签时开标签要求显示：右栏展开到这个标签', async () => {
    const f = await agentTabsApp(cleanup)
    expect(f.panel().open).toBe(false)

    await f.call('browser_open', { url: 'https://proof.test/first', visible: true })

    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(f.lastTab().id)
  })

  it('显示已开着的标签：右栏展开并切到它，结果是 visible: true、pending: false', async () => {
    const f = await agentTabsApp(cleanup)
    await f.open('a', 1)
    // 显示第二个：第一个本来就是标签条上的当前标签
    const { tab } = await f.open('a', 1)
    expect(f.panel().open).toBe(false)

    expect(modelJson(await f.show(tab.id, true))).toMatchObject({ status: 'ok', visible: true, pending: false })

    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(tab.id)
    expect(f.active('a')).toBe(tab.id)
  })

  it('显示用户自己开的标签：同样展开到它', async () => {
    const f = await agentTabsApp(cleanup)
    const user = f.userTab('a', 'https://user.test/inbox')
    await f.open('a', 1)
    f.shell.panels.setSideOpen(false)

    expect(modelJson(await f.show(user.id, true))).toMatchObject({ status: 'ok', visible: true })

    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(user.id)
  })

  it('用户停在别的对话：现在不展开，结果说明等切回去才显示（pending: true）；用户切回这个对话时展开并切到那个标签', async () => {
    const f = await agentTabsApp(cleanup)
    f.app.workspace.selectSession('b')
    await f.open('a', 1)
    const { tab } = await f.open('a', 1)

    expect(modelJson(await f.show(tab.id, true))).toMatchObject({ status: 'ok', visible: true, pending: true })

    expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
    expect(f.panel().open).toBe(false)
    expect(f.panel().side.some(item => item.id === tab.id)).toBe(false)

    f.app.workspace.selectSession('a')

    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(tab.id)
  })

  it('开标签时要求显示而用户停在别的对话：结果带 pending: true，现在不展开，切回这个对话时展开并切到那个标签', async () => {
    const f = await agentTabsApp(cleanup)
    f.app.workspace.selectSession('b')

    const outcome = await f.call('browser_open', { url: 'https://proof.test/later', visible: true })
    expect(modelField(outcome, 'pending')).toBe(true)
    const tab = f.lastTab()
    expect(f.panel().open).toBe(false)

    f.app.workspace.selectSession('a')

    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(tab.id)
  })

  it('用户停在「已安排」页（当前对话仍是这个对话）：现在不展开；回到聊天页时展开并切到那个标签', async () => {
    const f = await agentTabsApp(cleanup, { automations: true })
    const { tab } = await f.open('a', 1)
    // 「已安排」页里主列显示的不是首页的当前对话；当前对话 id 一直是 a，回到聊天页时它不变
    f.shell.openAutomations()
    expect(f.shell.store.getState().coreView).toBe('automations')

    expect(modelJson(await f.show(tab.id, true))).toMatchObject({ status: 'ok', visible: true, pending: true })
    expect(f.app.workspace.store.getState().currentSessionId).toBe('a')

    f.shell.openHome()
    // 回到聊天页时右栏先整理作用域，展开在这之后
    await Promise.resolve()

    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(tab.id)
  })

  it('等切回再显示只生效一次：切回展开后用户收起，再切走、切回不再展开', async () => {
    const f = await agentTabsApp(cleanup)
    f.app.workspace.selectSession('b')
    const { tab } = await f.open('a', 1)
    await f.show(tab.id, true)
    f.app.workspace.selectSession('a')
    expect(f.panel().open).toBe(true)

    f.shell.panels.setSideOpen(false)
    f.app.workspace.selectSession('b')
    f.app.workspace.selectSession('a')

    expect(f.panel().open).toBe(false)
  })

  it('等切回期间 agent 又要求收起这个标签：切回时不展开', async () => {
    const f = await agentTabsApp(cleanup)
    f.app.workspace.selectSession('b')
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.show(tab.id, true))).toMatchObject({ status: 'ok', pending: true })

    expect(modelJson(await f.show(tab.id, false))).toMatchObject({ status: 'ok', visible: false })
    f.app.workspace.selectSession('a')

    expect(f.panel().open).toBe(false)
  })

  it.each([
    ['不存在的标签', 'missing'],
    ['别的对话的标签', 'other'],
  ] as const)('显示%s：以找不到标签拒绝，右栏不变', async (_label, which) => {
    const f = await agentTabsApp(cleanup)
    const other = await f.open('b', 1)
    const tabId = which === 'missing' ? 'browser:missing' : other.tab.id

    expect(modelJson(await f.show(tabId, true, 'a', 1))).toMatchObject({ status: 'error', code: 'browser_tab_not_found' })

    expect(f.panel().open).toBe(false)
    expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  })
})

describe('agent 要求收起', () => {
  it('右栏正显示这个标签：右栏收起，结果是 visible: false、pending: false', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    f.shell.panels.activate(tab.id)
    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(tab.id)

    expect(modelJson(await f.show(tab.id, false))).toMatchObject({ status: 'ok', visible: false, pending: false })

    expect(f.panel().open).toBe(false)
  })

  it('右栏显示着别的标签：什么都不变，调用照常成功', async () => {
    const f = await agentTabsApp(cleanup)
    const user = f.userTab('a', 'https://user.test/inbox')
    const { tab } = await f.open('a', 1)
    expect(f.panel().open).toBe(true)

    expect(modelJson(await f.show(tab.id, false))).toMatchObject({ status: 'ok', visible: false })

    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(user.id)
    expect(f.tabs().has(tab.id)).toBe(true)
  })

  it('右栏收着：什么都不变，调用照常成功', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(f.panel().open).toBe(false)

    expect(modelJson(await f.show(tab.id, false))).toMatchObject({ status: 'ok', visible: false })

    expect(f.panel().open).toBe(false)
    expect(f.tabs().has(tab.id)).toBe(true)
  })
})

describe('agent 列出标签：每个标签带「此刻是否正显示在右栏」', () => {
  async function fixture() {
    const f = await browserRuntimeFixture(syncCleanup)
    const agent = await f.open('a', 1)
    // 用户自己开的标签：右栏展开并显示它
    const user = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const list = async () => {
      const backends = await f.context('a', 1)
      const outcome = await browserToolServiceDesktop.run('browser_tabs', {}, backends)
      expect(outcome.kind).toBe('tabs')
      const tabs = (outcome as { tabs: Array<Record<string, unknown>> }).tabs.filter(tab => tab.browser === 'builtin')
      return (id: string) => tabs.find(tab => tab.id === id)
    }
    return { ...f, agentTab: agent.target.tabId, userTab: user.id, list }
  }

  it('右栏显示着的标签 shown 为 true，标签条上的其他标签为 false', async () => {
    const f = await fixture()
    const tab = await f.list()
    expect(tab(f.userTab)?.shown).toBe(true)
    expect(tab(f.agentTab)?.shown).toBe(false)
  })

  it('右栏收起后都为 false', async () => {
    const f = await fixture()
    f.runtime.showPanel('a', false)
    const tab = await f.list()
    expect(tab(f.userTab)?.shown).toBe(false)
    expect(tab(f.agentTab)?.shown).toBe(false)
  })

  it('用户切到别的对话后都为 false', async () => {
    const f = await fixture()
    f.select('b')
    const tab = await f.list()
    expect(tab(f.userTab)?.shown).toBe(false)
    expect(tab(f.agentTab)?.shown).toBe(false)
  })

  it('不再带 active：「正显示」只由 shown 表示', async () => {
    const f = await fixture()
    const tab = await f.list()
    for (const id of [f.userTab, f.agentTab]) {
      expect(tab(id), id).toBeDefined()
      expect(tab(id), id).not.toHaveProperty('active')
      expect(typeof tab(id)?.shown, id).toBe('boolean')
    }
  })
})

describe('agent 标签里弹出的新页', () => {
  // 网页自己开的新页（`open-url`，`activate: true`）归弹出它的标签所在的对话与所有者
  async function fixture() {
    const f = await browserRuntimeFixture(syncCleanup)
    const state = () => f.runtime.store.getState()
    const popup = (opener: { tabId: string; webContentsId: number }) => {
      f.event({ type: 'open-url', guestWebContentsId: opener.webContentsId, url: 'https://popup.test/', activate: true })
      const tab = [...state().tabs.values()].at(-1)!
      expect(tab).toMatchObject({ url: 'https://popup.test/', openedBy: 'agent', sessionId: 'a' })
      return tab
    }
    return { ...f, state, popup }
  }

  it('弹出它的标签正显示在右栏：新页跟过去，成为当前标签', async () => {
    const f = await fixture()
    const { target } = await f.open('a', 1)
    f.runtime.select(target.tabId)
    expect([...f.runtime.viewSource.shownTabs()]).toEqual([target.tabId])

    const tab = f.popup(target)

    expect(f.state().active.get('a')).toBe(tab.id)
    expect(f.state().panels.has('a')).toBe(true)
  })

  it('弹出它的标签没显示在右栏（右栏显示着用户的标签）：不切，用户的标签仍是当前标签', async () => {
    const f = await fixture()
    const user = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const backends = await f.context('a', 1), pending = backends.builtin.openTab()
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const opener = (await pending)!
    expect([...f.runtime.viewSource.shownTabs()]).toEqual([user.id])

    const tab = f.popup(opener)

    expect(f.state().active.get('a')).toBe(user.id)
    expect(f.state().active.get('a')).not.toBe(tab.id)
    expect([...f.runtime.viewSource.shownTabs()]).toEqual([user.id])
  })

  it('弹出它的标签没显示在右栏（右栏收着）：不切，也不展开', async () => {
    const f = await fixture()
    const { target } = await f.open('a', 1)
    expect(f.state().panels.has('a')).toBe(false)

    const tab = f.popup(target)

    expect(f.state().active.get('a')).not.toBe(tab.id)
    expect(f.state().panels.has('a')).toBe(false)
  })
})

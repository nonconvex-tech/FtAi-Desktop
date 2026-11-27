// @vitest-environment jsdom
/**
 * 照 Codex：一轮正常做完时，agent 在这一轮用过的临时标签被关掉，除非模型用 `browser_keep` 把它标成「交付」或「交接」。
 *
 * - 「这一轮用过」：这一轮里 agent 对它做过任何浏览器调用（开、读、截图、操作都算）。
 * - 显示给用户过的不关（模型要求显示的见 browser-agent-shown-keep.test.ts，用户自己在右栏看过的见
 *   browser-agent-user-viewed.test.ts，那里有真实的落点判据）。
 * - 这一轮没做完（用户按停止、出错、宿主退出）：一个都不关，只释放。
 * - 交付：留下，之后几轮都不再关（从此算普通标签）。
 * - 交接：只保打标记的那一轮；下一轮又被用到、那一轮没再标，就在那一轮结束时关掉；没被用到就不动。
 * - 同一个标签一轮里标了几次，按最后一次算。
 * - 用户自己开的标签不关，只释放控制；给它打标记照常成功。
 * - 给不存在或不属于这个对话的标签打标记，以找不到标签拒绝。
 * - 上一轮的 agent 标签（这一轮没被用到、也没标记）不动。
 *
 * 走真实应用编排：右栏是真实的面板 store，调用与轮末经宿主推来的帧执行，结果按宿主的整理方式变成模型拿到的 JSON。
 * 规则本身的纯函数见 browser-turn-end-plan.test.ts。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentTabsApp, modelJson, panelPreferences } from './helpers/browser-agent-turn'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); document.body.replaceChildren() })

const ok = { status: 'ok' }

describe('交付', () => {
  it('一轮里开了 3 个标签、只把 1 个标成交付：轮末另外 2 个关掉，标了的留下；之后几轮被用到也不再关', async () => {
    const f = await agentTabsApp(cleanup)
    const first = await f.open('a', 1), kept = await f.open('a', 1), third = await f.open('a', 1)
    expect(modelJson(await f.keep(kept.tab.id, 'deliverable', 'a', 1))).toMatchObject(ok)

    f.endTurn('a', 1)

    expect(f.tabs().has(first.tab.id)).toBe(false)
    expect(f.tabs().has(third.tab.id)).toBe(false)
    expect(f.tabs().has(kept.tab.id)).toBe(true)
    expect(f.tabs().get(kept.tab.id)?.turnId).toBeUndefined()

    for (const turn of [2, 3]) {
      await f.call('browser_click', { tabId: kept.tab.id, ref: 'e1' }, 'a', turn)
      expect(f.tabs().get(kept.tab.id)?.turnId).toBe(`a:${turn}`)
      f.endTurn('a', turn)
      expect(f.tabs().has(kept.tab.id), `第 ${turn} 轮结束后`).toBe(true)
    }
  })

  it('别的对话的标签不受这个对话的轮末影响', async () => {
    const f = await agentTabsApp(cleanup)
    const mine = await f.open('a', 1), theirs = await f.open('b', 1)

    f.endTurn('a', 1)

    expect(f.tabs().has(mine.tab.id)).toBe(false)
    expect(f.tabs().has(theirs.tab.id)).toBe(true)
    expect(f.tabs().get(theirs.tab.id)?.turnId).toBe('b:1')
  })
})

describe('交接', () => {
  it('这一轮标成交接：这一轮结束时留下', async () => {
    const f = await agentTabsApp(cleanup)
    const handed = await f.open('a', 1), scratch = await f.open('a', 1)
    expect(modelJson(await f.keep(handed.tab.id, 'handoff', 'a', 1))).toMatchObject(ok)

    f.endTurn('a', 1)

    expect(f.tabs().has(handed.tab.id)).toBe(true)
    expect(f.tabs().has(scratch.tab.id)).toBe(false)
  })

  it('上一轮标成交接、这一轮 agent 又在它上面操作但没再标：这一轮结束时关掉', async () => {
    const f = await agentTabsApp(cleanup)
    const handed = await f.open('a', 1)
    expect(modelJson(await f.keep(handed.tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)
    expect(f.tabs().has(handed.tab.id)).toBe(true)

    await f.call('browser_read', { tabId: handed.tab.id }, 'a', 2)
    f.endTurn('a', 2)

    expect(f.tabs().has(handed.tab.id)).toBe(false)
  })

  it('上一轮标成交接、这一轮 agent 没用到它：不关', async () => {
    const f = await agentTabsApp(cleanup)
    const handed = await f.open('a', 1)
    expect(modelJson(await f.keep(handed.tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)

    // 这一轮只用了另一个标签
    const scratch = await f.open('a', 2)
    f.endTurn('a', 2)

    expect(f.tabs().has(handed.tab.id)).toBe(true)
    expect(f.tabs().has(scratch.tab.id)).toBe(false)
  })

  it('每一轮都重新标交接：每一轮结束都留下', async () => {
    const f = await agentTabsApp(cleanup)
    const handed = await f.open('a', 1)
    for (const turn of [1, 2]) {
      if (turn > 1) await f.call('browser_read', { tabId: handed.tab.id }, 'a', turn)
      expect(modelJson(await f.keep(handed.tab.id, 'handoff', 'a', turn))).toMatchObject(ok)
      f.endTurn('a', turn)
      expect(f.tabs().has(handed.tab.id), `第 ${turn} 轮结束后`).toBe(true)
    }
  })
})

describe('一轮里标了几次：按最后一次算', () => {
  it('先标交接、后标交付：按交付算，下一轮被用到也不关', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.keep(tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    expect(modelJson(await f.keep(tab.id, 'deliverable', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)
    expect(f.tabs().has(tab.id)).toBe(true)

    await f.call('browser_read', { tabId: tab.id }, 'a', 2)
    f.endTurn('a', 2)

    expect(f.tabs().has(tab.id)).toBe(true)
  })

  it('同一种标记标两次：照常成功，与标一次相同', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1), scratch = await f.open('a', 1)
    expect(modelJson(await f.keep(tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    expect(modelJson(await f.keep(tab.id, 'handoff', 'a', 1))).toMatchObject(ok)

    f.endTurn('a', 1)

    expect(f.tabs().has(tab.id)).toBe(true)
    expect(f.tabs().has(scratch.tab.id)).toBe(false)
  })
})

describe('用户自己开的标签', () => {
  it.each([
    ['只在上面操作', false],
    ['操作并打标记', true],
  ] as const)('agent %s：轮末不关，只释放控制；打标记的调用照常成功', async (_label, mark) => {
    const f = await agentTabsApp(cleanup)
    const user = f.userTab('a', 'https://user.test/inbox')
    const scratch = await f.open('a', 1)
    await f.call('browser_click', { tabId: user.id, ref: 'e1' }, 'a', 1)
    const handle = f.tabs().get(user.id)?.webContentsId
    expect(f.tabs().get(user.id)?.turnId).toBe('a:1')
    if (mark) expect(modelJson(await f.keep(user.id, 'handoff', 'a', 1))).toMatchObject(ok)

    f.endTurn('a', 1)

    expect(f.tabs().has(user.id)).toBe(true)
    expect(f.tabs().get(user.id)?.turnId).toBeUndefined()
    expect(f.services.browserRuntime.agent.detach).toHaveBeenCalledWith(user.id, handle)
    expect(f.tabs().has(scratch.tab.id)).toBe(false)
  })
})

describe('标记找不到的标签', () => {
  it('不存在的标签：以找不到标签拒绝', async () => {
    const f = await agentTabsApp(cleanup)
    await f.open('a', 1)
    expect(modelJson(await f.keep('browser:missing', 'deliverable', 'a', 1))).toMatchObject({ status: 'error', code: 'browser_tab_not_found' })
  })

  it('别的对话的标签：以找不到标签拒绝，那个标签也没被标上（它那一轮结束时照样关掉）', async () => {
    const f = await agentTabsApp(cleanup)
    await f.open('a', 1)
    const theirs = await f.open('b', 1)

    expect(modelJson(await f.keep(theirs.tab.id, 'deliverable', 'a', 1))).toMatchObject({ status: 'error', code: 'browser_tab_not_found' })

    f.endTurn('b', 1)
    expect(f.tabs().has(theirs.tab.id)).toBe(false)
  })
})

// 轮末正显示在右栏的 agent 标签不关、右栏不收起：它已算显示过，见 browser-agent-user-viewed.test.ts
describe('用户按停止（这一轮没做完）', () => {
  it('这一轮的临时标签都不关，只释放（断开调试、清掉轮次）；没标记的、标过交接的都一样', async () => {
    const f = await agentTabsApp(cleanup)
    const scratch = await f.open('a', 1), handed = await f.open('a', 1)
    expect(modelJson(await f.keep(handed.tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    const handle = f.tabs().get(scratch.tab.id)?.webContentsId

    f.stopTurn('a', 1)

    for (const { tab } of [scratch, handed]) {
      expect(f.tabs().has(tab.id), tab.id).toBe(true)
      expect(f.tabs().get(tab.id)?.turnId, tab.id).toBeUndefined()
    }
    expect(f.services.browserRuntime.agent.detach).toHaveBeenCalledWith(scratch.tab.id, handle)
  })

  it('下一轮 agent 接着用、正常做完而没标记：那时照常关掉', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    f.stopTurn('a', 1)
    expect(f.tabs().has(tab.id)).toBe(true)

    await f.call('browser_read', { tabId: tab.id }, 'a', 2)
    f.endTurn('a', 2)

    expect(f.tabs().has(tab.id)).toBe(false)
  })
})

describe('上一轮的 agent 标签', () => {
  it('这一轮没被用到、也没标记：这一轮结束时不动它', async () => {
    const f = await agentTabsApp(cleanup)
    // 上一轮留下来的 agent 标签（例如重启后从快照恢复的）：归 agent，没有轮次，也没有标记
    const earlier = f.app.browserRuntime.openUserTab('a', 'https://proof.test/earlier', { openedBy: 'agent' })!
    expect(earlier.openedBy).toBe('agent')
    expect(earlier.turnId).toBeUndefined()

    const scratch = await f.open('a', 2)
    f.endTurn('a', 2)

    expect(f.tabs().has(earlier.id)).toBe(true)
    expect(f.tabs().has(scratch.tab.id)).toBe(false)
  })
})

describe('交付只表示轮末不关', () => {
  it('交付的标签仍算 agent 开的：browser_close 能关', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.keep(tab.id, 'deliverable', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)
    expect(f.tabs().has(tab.id)).toBe(true)

    expect(modelJson(await f.call('browser_close', { tabId: tab.id }, 'a', 2))).toMatchObject({ status: 'ok', result: 'closed' })

    expect(f.tabs().has(tab.id)).toBe(false)
  })

  it('交付的标签不算交给用户：browser_tabs 里 handedOver 为 false', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.keep(tab.id, 'deliverable', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)

    const listed = await f.listed('a', 2)

    expect(listed(tab.id)).toMatchObject({ handedOver: false })
    expect(f.tabs().get(tab.id)?.openedBy).toBe('agent')
  })

  it('之后改标记按最后一次算：第 1 轮标交付、第 3 轮标交接、第 4 轮用到却没再标，第 4 轮结束时关掉', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.keep(tab.id, 'deliverable', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)

    // 第 2 轮没用到它
    const scratch = await f.open('a', 2)
    f.endTurn('a', 2)
    expect(f.tabs().has(scratch.tab.id)).toBe(false)
    expect(f.tabs().has(tab.id)).toBe(true)

    await f.call('browser_read', { tabId: tab.id }, 'a', 3)
    expect(modelJson(await f.keep(tab.id, 'handoff', 'a', 3))).toMatchObject(ok)
    f.endTurn('a', 3)
    expect(f.tabs().has(tab.id), '第 3 轮结束后（这一轮标了交接）').toBe(true)

    await f.call('browser_read', { tabId: tab.id }, 'a', 4)
    f.endTurn('a', 4)
    expect(f.tabs().has(tab.id), '第 4 轮结束后（交接只保第 3 轮）').toBe(false)
  })
})

describe('标记与「显示过」随标签快照持久化', () => {
  /** 用第一份应用存下右栏快照，再用它起第二份应用（相当于重启），返回恢复后的应用。 */
  async function restart(mark: (f: Awaited<ReturnType<typeof agentTabsApp>>) => Promise<string>) {
    const prefs = panelPreferences()
    const first = await agentTabsApp(cleanup, { shell: { panelPreferences: prefs } })
    const tabId = await mark(first)
    first.shell.panels.persist()
    const saved = prefs.writeScopes.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined
    expect(saved, '应写下右栏快照').toBeDefined()
    const second = await agentTabsApp(cleanup, { shell: { panelPreferences: panelPreferences(saved) } })
    await vi.waitFor(() => expect(second.tabs().has(tabId)).toBe(true))
    return { app: second, tabId }
  }

  it.each([
    ['交付', 'deliverable'],
    ['交接', 'handoff'],
  ] as const)('标了%s的标签存快照再恢复：标记还在（用途与打标记的那一轮都在）', async (_label, purpose) => {
    const { app, tabId } = await restart(async (f) => {
      const { tab } = await f.open('a', 1)
      // 标记是标签记录上的状态；这里直接写进记录，只看存与取
      f.app.browserRuntime.store.setState(state => ({ tabs: new Map(state.tabs).set(tab.id, { ...state.tabs.get(tab.id)!, keep: { purpose, turnId: 'a:1' } }) }))
      return tab.id
    })

    expect(app.tabs().get(tabId)).toMatchObject({ openedBy: 'agent', keep: { purpose, turnId: 'a:1' } })
  })

  it('显示过的标签存快照再恢复：仍算显示过，被用到而没标记也不关', async () => {
    const { app, tabId } = await restart(async (f) => {
      await f.call('browser_open', { url: 'https://proof.test/shown', visible: true }, 'a', 1)
      const tab = f.lastTab()
      f.endTurn('a', 1)
      expect(f.tabs().get(tab.id)?.displayed).toBe(true)
      return tab.id
    })

    expect(app.tabs().get(tabId)).toMatchObject({ openedBy: 'agent', displayed: true })
    await app.call('browser_read', { tabId }, 'a', 2)
    app.endTurn('a', 2)
    expect(app.tabs().has(tabId)).toBe(true)
  })

  it('没有标记的标签恢复后也没有标记', async () => {
    const { app, tabId } = await restart(async (f) => (await f.open('a', 1)).tab.id)
    expect(app.tabs().get(tabId)?.keep).toBeUndefined()
    expect(app.tabs().get(tabId)?.displayed).toBeUndefined()
  })

  it('恢复后交付的标签被用到而没再标：轮末不关', async () => {
    const { app, tabId } = await restart(async (f) => {
      const { tab } = await f.open('a', 1)
      expect(modelJson(await f.keep(tab.id, 'deliverable', 'a', 1))).toMatchObject(ok)
      f.endTurn('a', 1)
      return tab.id
    })

    await app.call('browser_read', { tabId }, 'a', 2)
    expect(app.tabs().get(tabId)?.turnId).toBe('a:2')
    app.endTurn('a', 2)

    expect(app.tabs().has(tabId)).toBe(true)
  })
})

describe('宿主重新连上', () => {
  it('这一轮的临时标签不关，只释放（断开调试、清掉轮次）', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    const handle = f.tabs().get(tab.id)?.webContentsId

    f.reconnect()

    expect(f.tabs().has(tab.id)).toBe(true)
    expect(f.tabs().get(tab.id)?.turnId).toBeUndefined()
    expect(f.services.browserRuntime.agent.detach).toHaveBeenCalledWith(tab.id, handle)
  })
})

describe('Chrome 的标签', () => {
  it('browser_keep 照常成功、不起作用：不向 Chrome 发任何请求，轮末也不为它收尾 Chrome', async () => {
    const f = await agentTabsApp(cleanup, { chrome: true })
    const chrome = f.services.browserRuntime.chrome
    await f.open('a', 1)

    expect(modelJson(await f.keep('external:instance-a:42', 'deliverable', 'a', 1))).toMatchObject(ok)

    for (const method of ['status', 'groupList', 'openTab', 'readTab', 'closeTab', 'act'] as const) {
      expect(chrome[method], method).not.toHaveBeenCalled()
    }
    f.endTurn('a', 1)
    expect(chrome.turnEnd).not.toHaveBeenCalled()
  })
})

describe('browser_show 也算这一轮用过', () => {
  // 显示（visible: true）过的标签按交付留下（见 browser-agent-shown-keep.test.ts），所以这里用收起来看「算用过」
  it('agent 的临时标签这一轮只被 browser_show 收起过、没标记：轮末关掉', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.keep(tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)
    expect(f.tabs().has(tab.id)).toBe(true)

    expect(modelJson(await f.show(tab.id, false, 'a', 2))).toMatchObject(ok)
    expect(f.tabs().get(tab.id)?.turnId).toBe('a:2')
    f.endTurn('a', 2)

    expect(f.tabs().has(tab.id)).toBe(false)
  })
})

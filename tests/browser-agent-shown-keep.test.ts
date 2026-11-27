// @vitest-environment jsdom
/**
 * 模型要求显示给用户的 agent 标签，轮末不关。
 *
 * 用户已经看到（或马上就要看到）的页面不该在轮末被收走；模型也常常不会主动去标 `browser_keep`。规则：
 * - 要求过显示（`browser_open` 带 `visible: true`，或 `browser_show` 显示，含用户在别的对话、等切回再显示）就记为显示过，
 *   轮末不关，之后几轮被用到也不关。
 * - 模型的标记改变不了这一点：显示之后标交接、或先标交接再显示，下一轮被用到又没重标也不关。
 * - 收起（`visible: false`）不算显示过。
 * - 用户自己在右栏看过的同样不关，见 browser-agent-user-viewed.test.ts。
 * - 与 Codex 不同（Codex 只靠模型自己标），是有意的。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { agentTabsApp, modelJson } from './helpers/browser-agent-turn'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); document.body.replaceChildren() })

const ok = { status: 'ok' }

describe('显示过的 agent 标签：没标记也留下', () => {
  it('browser_open 带 visible: true 打开、没调 browser_keep：轮末留下，之后几轮被用到也不关', async () => {
    const f = await agentTabsApp(cleanup)
    await f.call('browser_open', { url: 'https://proof.test/shown', visible: true }, 'a', 1)
    const tab = f.lastTab()
    expect(f.panel().sideActive).toBe(tab.id)

    f.endTurn('a', 1)
    expect(f.tabs().has(tab.id)).toBe(true)
    expect(f.tabs().get(tab.id)?.displayed).toBe(true)
    expect(f.tabs().get(tab.id)?.keep).toBeUndefined()

    for (const turn of [2, 3]) {
      await f.call('browser_click', { tabId: tab.id, ref: 'e1' }, 'a', turn)
      f.endTurn('a', turn)
      expect(f.tabs().has(tab.id), `第 ${turn} 轮结束后`).toBe(true)
    }
  })

  it('browser_open 带 visible: true 而本对话已有同地址的标签（复用）：复用的那个标签同样留下', async () => {
    const f = await agentTabsApp(cleanup)
    await f.call('browser_open', { url: 'https://proof.test/again' }, 'a', 1)
    const tab = f.lastTab()
    await f.call('browser_open', { url: 'https://proof.test/again', visible: true }, 'a', 1)
    expect(f.lastTab().id).toBe(tab.id)

    f.endTurn('a', 1)

    expect(f.tabs().has(tab.id)).toBe(true)
  })

  it('browser_show 显示过的临时标签、没标记：轮末留下', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.show(tab.id, true, 'a', 1))).toMatchObject(ok)

    f.endTurn('a', 1)

    expect(f.tabs().has(tab.id)).toBe(true)
  })

  it('用户停在别的对话、等切回再显示，也算显示过：轮末留下', async () => {
    const f = await agentTabsApp(cleanup)
    f.app.workspace.selectSession('b')
    const outcome = await f.call('browser_open', { url: 'https://proof.test/later', visible: true }, 'a', 1)
    const tab = f.lastTab()
    expect(f.panel().open).toBe(false)
    expect(outcome).toBeTruthy()

    f.endTurn('a', 1)

    expect(f.tabs().has(tab.id)).toBe(true)
  })

  it('上一轮标了交接、这一轮只被显示过（这一轮没标）：留下，下一轮被用到也不关', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.keep(tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)

    expect(modelJson(await f.show(tab.id, true, 'a', 2))).toMatchObject(ok)
    f.endTurn('a', 2)
    expect(f.tabs().has(tab.id)).toBe(true)

    await f.call('browser_click', { tabId: tab.id, ref: 'e1' }, 'a', 3)
    f.endTurn('a', 3)
    expect(f.tabs().has(tab.id)).toBe(true)
  })
})

describe('模型的标记改变不了「显示过就不关」', () => {
  // 交接页常常是给用户登录、填写的页：标记只记模型的打算，用户看过之后页上可能已有用户的内容
  it('显示之后标交接、下一轮被用到又没重标：仍不关', async () => {
    const f = await agentTabsApp(cleanup)
    await f.call('browser_open', { url: 'https://proof.test/handoff', visible: true }, 'a', 1)
    const tab = f.lastTab()
    expect(modelJson(await f.keep(tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)
    expect(f.tabs().has(tab.id)).toBe(true)

    await f.call('browser_click', { tabId: tab.id, ref: 'e1' }, 'a', 2)
    f.endTurn('a', 2)

    expect(f.tabs().has(tab.id)).toBe(true)
  })

  it('这一轮先标交接、再显示：标记照旧是交接，下一轮被用到又没重标也不关', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.keep(tab.id, 'handoff', 'a', 1))).toMatchObject(ok)
    expect(modelJson(await f.show(tab.id, true, 'a', 1))).toMatchObject(ok)
    f.endTurn('a', 1)
    expect(f.tabs().get(tab.id)).toMatchObject({ displayed: true, keep: { purpose: 'handoff' } })

    await f.call('browser_click', { tabId: tab.id, ref: 'e1' }, 'a', 2)
    f.endTurn('a', 2)

    expect(f.tabs().has(tab.id)).toBe(true)
  })
})

describe('收起不算显示过', () => {
  it('只被收起（visible: false）过、没标记的临时标签：轮末关掉', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.show(tab.id, false, 'a', 1))).toMatchObject(ok)

    f.endTurn('a', 1)

    expect(f.tabs().has(tab.id)).toBe(false)
  })

  it('browser_open 带 visible: false：与不带一样，轮末关掉', async () => {
    const f = await agentTabsApp(cleanup)
    await f.call('browser_open', { url: 'https://proof.test/hidden', visible: false }, 'a', 1)
    const tab = f.lastTab()

    f.endTurn('a', 1)

    expect(f.tabs().has(tab.id)).toBe(false)
  })
})

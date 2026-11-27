// @vitest-environment jsdom
/**
 * 要求显示的标签在显示之前不出画中画卡片。
 *
 * `browser_open` 带 `visible: true` 时，页面打开成功后才展开右栏；从开标签到展开之间，画中画若照常给出卡片，
 * 用户会看到它闪一下就被右栏压掉。所以开标签时先说明「等着显示」，这段时间画面源不给它的卡片：
 * - 显示（或收起）之后照常给出；
 * - 页面没打开成功、不显示时，取消等待，卡片照常出现（标签还在、agent 在操作它）；
 * - 不要求显示的标签与原来一样，开出来就有卡片。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import { runBuiltinTool } from '@/services/desktop/browser-tool-builtin'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
import { BUILTIN_OPENED, builtinContext } from './helpers/browser-tool-fixtures'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const syncCleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of syncCleanup.splice(0).reverse()) dispose()
  document.body.replaceChildren()
})

async function sourceFixture() {
  const f = await browserRuntimeFixture(syncCleanup)
  const listener = vi.fn<(cards: readonly AgentViewCard[]) => void>()
  syncCleanup.push(f.runtime.viewSource.watch('a', listener))
  const cards = (): readonly AgentViewCard[] => listener.mock.calls.at(-1)?.[0] ?? []
  /** agent 开一个标签；awaitShow 为 true 时说明这个标签等着显示。 */
  async function openAgent(awaitShow: boolean) {
    const backends = await f.context('a', 1)
    const pending = (backends.builtin.openTab as (options?: { awaitShow?: boolean }) => ReturnType<typeof backends.builtin.openTab>)(awaitShow ? { awaitShow: true } : undefined)
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const target = (await pending)!
    return { backends, target }
  }
  return { ...f, cards, openAgent }
}

describe('画面源：等着显示的标签', () => {
  it('开标签时说明等着显示：显示之前没有它的卡片；显示之后卡片出现', async () => {
    const f = await sourceFixture()
    const { backends, target } = await f.openAgent(true)

    expect(f.cards().some(card => card.id === target.tabId)).toBe(false)

    expect(backends.builtin.showTab(target.tabId, true)).toMatchObject({ pending: false })

    expect(f.cards().map(card => card.id)).toContain(target.tabId)
  })

  it('页面没打开成功、取消等待：卡片照常出现', async () => {
    const f = await sourceFixture()
    const { backends, target } = await f.openAgent(true)
    expect(f.cards().some(card => card.id === target.tabId)).toBe(false)

    ;(backends.builtin as unknown as { cancelAwaitShow(tabId: string): void }).cancelAwaitShow(target.tabId)

    expect(f.cards().map(card => card.id)).toContain(target.tabId)
  })

  it('等着显示时被要求收起：等待结束，卡片照常出现', async () => {
    const f = await sourceFixture()
    const { backends, target } = await f.openAgent(true)

    expect(backends.builtin.showTab(target.tabId, false)).toMatchObject({ pending: false })

    expect(f.cards().map(card => card.id)).toContain(target.tabId)
  })

  it('宿主重连后：等着显示的记录随之作废，这个标签下一轮被 agent 用到时照常出卡片', async () => {
    const f = await sourceFixture()
    const { target } = await f.openAgent(true)

    // 重连只释放、不关标签（分不清那些轮次是否真的结束了），标签留着
    f.executor.reset()
    const next = await f.context('a', 2)
    expect(await next.builtin.resolveTab(target.tabId)).toMatchObject({ status: 'ok' })

    expect(f.cards().map(card => card.id)).toContain(target.tabId)
  })

  it('要显示时这次调用已作废：不显示，等待也到此为止，卡片照常出现', async () => {
    const f = await sourceFixture()
    const controller = new AbortController()
    const backends = await f.context('a', 1, controller.signal)
    const pending = backends.builtin.openTab({ awaitShow: true })
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const target = (await pending)!
    expect(f.cards().some(card => card.id === target.tabId)).toBe(false)

    controller.abort()

    expect(backends.builtin.showTab(target.tabId, true)).toBeNull()
    expect(f.cards().map(card => card.id)).toContain(target.tabId)
  })

  it('网页 4 秒内没挂上、开标签返回空：等待撤掉，卡片照常出现（标签还在）', async () => {
    const f = await sourceFixture()
    vi.useFakeTimers()
    try {
      const backends = await f.context('a', 1)
      const pending = backends.builtin.openTab({ awaitShow: true })
      await vi.advanceTimersByTimeAsync(4000)

      expect(await pending).toBeNull()
      const tab = [...f.runtime.store.getState().tabs.values()].at(-1)!
      expect(f.cards().map(card => card.id)).toContain(tab.id)
    } finally {
      vi.useRealTimers()
    }
  })

  it('不要求显示的标签：与原来一样，开出来就有卡片', async () => {
    const f = await sourceFixture()
    const { target } = await f.openAgent(false)

    expect(f.cards().map(card => card.id)).toContain(target.tabId)
  })
})

describe('browser_open 怎样用「等着显示」', () => {
  const ok = { ok: true, data: { url: 'https://proof.test/', title: 't' } }

  it('visible: true 且打开成功：开标签时说明等着显示，之后显示它', async () => {
    const showTab = vi.fn(() => ({ pending: false })), cancelAwaitShow = vi.fn()
    const context = builtinContext({ showTab, cancelAwaitShow, invoke: vi.fn(async () => ok) } as never)

    const outcome = await runBuiltinTool('browser_open', { url: 'https://proof.test/', visible: true }, context as never)

    expect((context as unknown as { openTab: ReturnType<typeof vi.fn> }).openTab).toHaveBeenCalledWith({ awaitShow: true })
    expect(showTab).toHaveBeenCalledWith(BUILTIN_OPENED.tabId, true)
    expect(cancelAwaitShow).not.toHaveBeenCalled()
    expect(outcome.kind).toBe('page')
  })

  it('visible: true 但页面没打开成功：取消等待，不显示', async () => {
    const showTab = vi.fn(() => ({ pending: false })), cancelAwaitShow = vi.fn()
    const failed = { ok: false, error: { code: 'navigation_failed', message: 'navigation_failed' } }
    const context = builtinContext({ showTab, cancelAwaitShow, invoke: vi.fn(async () => failed) } as never)

    const outcome = await runBuiltinTool('browser_open', { url: 'https://proof.test/', visible: true }, context as never)

    expect(outcome.kind).toBe('error')
    expect(cancelAwaitShow).toHaveBeenCalledWith(BUILTIN_OPENED.tabId)
    expect(showTab).not.toHaveBeenCalled()
  })

  it('不带 visible 或 visible: false：开标签时不说明等着显示，也不取消', async () => {
    for (const args of [{ url: 'https://proof.test/' }, { url: 'https://proof.test/', visible: false }]) {
      const showTab = vi.fn(() => ({ pending: false })), cancelAwaitShow = vi.fn()
      const context = builtinContext({ showTab, cancelAwaitShow, invoke: vi.fn(async () => ok) } as never)

      await runBuiltinTool('browser_open', args, context as never)

      const openTab = (context as unknown as { openTab: ReturnType<typeof vi.fn> }).openTab
      expect(openTab.mock.calls[0]?.[0]?.awaitShow ?? false, JSON.stringify(args)).toBe(false)
      expect(cancelAwaitShow).not.toHaveBeenCalled()
      expect(showTab).not.toHaveBeenCalled()
    }
  })
})

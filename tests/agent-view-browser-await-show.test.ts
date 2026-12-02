// @vitest-environment jsdom
/**
 * `browser_open` 带 `visible: true` 时，开标签时先说明「等着显示」，页面打开成功后再显示；没打开成功则取消等待。
 */
import { describe, expect, it, vi } from 'vitest'
import { runBuiltinTool } from '@/services/desktop/browser-tool-builtin'
import { BUILTIN_OPENED, builtinContext } from './helpers/browser-tool-fixtures'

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

import { afterEach, expect, it, vi } from 'vitest'
import { appearanceService } from '@/services/appearance.service'
import { foundationBrowser } from './helpers/foundation-browser'

const ipc = vi.hoisted(() => ({ nativeTheme: vi.fn(async () => {}), zoom: vi.fn() }))
vi.mock('@/lib/ipc', () => ({ hasDesktopBridge: () => true, setZoomFactor: ipc.zoom }))
vi.mock('@/services/window-chrome.service', () => ({ windowChromeService: { setNativeTheme: ipc.nativeTheme } }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it('主题读写复用 ftai-theme 原始字符串，auto 交还原生系统；缩放复用现有桥', async () => {
  const browser = foundationBrowser()
  browser.storage.set('ftai-theme', 'dark')
  expect(appearanceService.readTheme()).toBe('dark')
  appearanceService.writeTheme('light')
  expect([...browser.storage]).toEqual([['ftai-theme', 'light']])
  await appearanceService.syncNativeTheme('auto')
  expect(ipc.nativeTheme).toHaveBeenCalledWith(null)
  appearanceService.setZoom(1.2)
  expect(ipc.zoom).toHaveBeenCalledWith(1.2)
})

it('跨窗口存储事件只接受原主题键或 clear，卸载立即撤监听', () => {
  const browser = foundationBrowser()
  const handler = vi.fn()
  const stop = appearanceService.onThemeChanged(handler)
  browser.emit('storage', { key: 'other', newValue: 'dark', storageArea: browser.localStorage })
  browser.emit('storage', { key: 'ftai-theme', newValue: 'dark', storageArea: {} })
  expect(handler).not.toHaveBeenCalled()
  browser.emit('storage', { key: 'ftai-theme', newValue: 'dark', storageArea: browser.localStorage })
  browser.emit('storage', { key: null, newValue: null, storageArea: browser.localStorage })
  expect(handler.mock.calls).toEqual([['dark'], [null]])
  stop()
  expect(browser.listeners.get('storage')?.size).toBe(0)
})

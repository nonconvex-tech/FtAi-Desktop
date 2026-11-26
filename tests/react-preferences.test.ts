import { afterEach, expect, it, vi } from 'vitest'
import { createMessages } from '@/i18n/react'
import { createPreferences } from '@/stores/react/preferences'
import { applicationFixture, deferred } from './helpers/react-application'
import { foundationBrowser, flushFoundation } from './helpers/foundation-browser'

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals() })

it('沿用偏好键恢复语言、主题、透明度；即时更新 html.lang、CSS 类和原生主题', async () => {
  const browser = foundationBrowser()
  const f = applicationFixture().services.foundation
  const saved: Record<string, unknown> = { 'settings:locale': 'en-US', 'settings:sidebar-translucent': true }
  f.persistence.get.mockImplementation(async (key, fallback) => saved[key] ?? fallback)
  f.appearance.readTheme.mockReturnValue('dark')
  const messages = createMessages()
  const preferences = createPreferences(f.persistence, f.appearance, messages)
  const ready = preferences.connect()
  expect(browser.classes.has('dark')).toBe(true)
  await ready
  expect(browser.root.lang).toBe('en-US')
  expect(browser.classes.has('sidebar-translucent-disabled')).toBe(false)
  const change = preferences.setLocale('zh-CN')
  expect(browser.root.lang).toBe('zh-CN')
  await change
  await preferences.setSidebarTranslucent(false)
  preferences.setTheme('light')
  expect(browser.classes.has('dark')).toBe(false)
  expect(browser.classes.has('theme-no-transition')).toBe(true)
  browser.flushFrames()
  browser.flushFrames()
  expect(browser.classes.has('theme-no-transition')).toBe(false)
  expect(f.appearance.writeTheme).toHaveBeenCalledWith('light')
  expect(f.persistence.set).toHaveBeenCalledWith('settings:locale', 'zh-CN')
  expect(f.persistence.set).toHaveBeenCalledWith('settings:sidebar-translucent', false)
  await flushFoundation()
  expect(f.appearance.syncNativeTheme.mock.calls.map(call => call[0])).toEqual(['dark', 'light'])
  preferences.dispose()
  messages.dispose()
})

it('仅跟随系统时响应语言/主题变化，原生 auto 不因系统变色重复同步', async () => {
  const browser = foundationBrowser(['en-US'])
  const f = applicationFixture().services.foundation
  const messages = createMessages()
  const preferences = createPreferences(f.persistence, f.appearance, messages)
  await preferences.connect()
  await flushFoundation()
  browser.setLanguages(['zh-TW'])
  browser.setDark(true)
  expect(browser.root.lang).toBe('zh-CN')
  expect(preferences.store.getState().dark).toBe(true)
  expect(f.appearance.syncNativeTheme).toHaveBeenCalledTimes(1)
  await preferences.setLocale('en-US')
  preferences.setTheme('light')
  browser.setLanguages(['zh-CN'])
  browser.setDark(true)
  expect(browser.root.lang).toBe('en-US')
  expect(preferences.store.getState().dark).toBe(false)
  preferences.dispose()
  expect(browser.mediaListeners.size).toBe(0)
  expect(browser.listeners.get('languagechange')?.size).toBe(0)
  messages.dispose()
})

it('慢水合不能覆盖用户的新选择，快速修改的持久化按顺序完成', async () => {
  const browser = foundationBrowser()
  const f = applicationFixture().services.foundation
  const load = deferred<unknown>()
  const firstSave = deferred<void>()
  f.persistence.get.mockImplementation(() => load.promise)
  f.persistence.set.mockReturnValueOnce(firstSave.promise)
  const messages = createMessages()
  const preferences = createPreferences(f.persistence, f.appearance, messages)
  const ready = preferences.connect()
  const first = preferences.setLocale('en-US')
  const second = preferences.setLocale('zh-CN')
  const translucent = preferences.setSidebarTranslucent(false)
  await flushFoundation()
  expect(f.persistence.set).toHaveBeenCalledTimes(1)
  load.resolve(true)
  await ready
  expect(browser.root.lang).toBe('zh-CN')
  expect(preferences.store.getState().sidebarTranslucent).toBe(false)
  firstSave.resolve()
  await Promise.all([first, second, translucent])
  expect(f.persistence.set.mock.calls).toEqual([
    ['settings:locale', 'en-US'], ['settings:locale', 'zh-CN'], ['settings:sidebar-translucent', false],
  ])
  preferences.dispose()
  messages.dispose()
})

it('卸载撤掉监听和动画帧，迟到读取、存储事件及待发的原生写入不再改界面', async () => {
  const browser = foundationBrowser()
  const f = applicationFixture()
  const load = deferred<unknown>()
  f.services.foundation.persistence.get.mockImplementation(() => load.promise)
  const messages = createMessages()
  const preferences = createPreferences(f.services.foundation.persistence, f.services.foundation.appearance, messages)
  const ready = preferences.connect()
  preferences.setTheme('dark')
  preferences.dispose()
  const snapshot = preferences.store.getState()
  const lang = browser.root.lang
  load.resolve('en-US')
  await ready
  f.events.theme.stale[0]?.('light')
  browser.setLanguages(['en-US'])
  browser.setDark(false)
  await flushFoundation()
  expect(preferences.store.getState()).toBe(snapshot)
  expect(browser.root.lang).toBe(lang)
  expect(browser.frames.size).toBe(0)
  expect(browser.classes.has('theme-no-transition')).toBe(false)
  expect(f.services.foundation.appearance.syncNativeTheme).not.toHaveBeenCalled()
  messages.dispose()
})

import { afterEach, expect, it, vi } from 'vitest'
import { createKeybindings } from '@/stores/react/keybindings'
import { CORE_KEYBINDINGS } from '@/lib/keybinding-utils'
import { applicationFixture, deferred } from './helpers/react-application'
import { foundationBrowser } from './helpers/foundation-browser'

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals() })

it('旧 toggleTerminal 迁移、别名和未启用功能的自定义键位保持原语义', async () => {
  const persistence = applicationFixture().services.foundation.persistence
  persistence.get.mockResolvedValue({ toggleTerminal: 'mod+shift+j', 'feature:late:open': 'mod+shift+l', unknown: 'mod+u', newChat: 'shift+n' })
  const keys = createKeybindings(persistence)
  await keys.connect()
  expect(keys.store.getState().overrides).toEqual({ toggleBottomDock: 'mod+shift+j', 'feature:late:open': 'mod+shift+l' })
  expect(keys.store.getState().byCombo.has('mod+shift+l')).toBe(false)
  const run = vi.fn()
  const remove = keys.registerAction('feature:late:open', run, 'mod+l')
  expect(keys.store.getState().byCombo.get('mod+shift+l')).toBe('feature:late:open')
  remove()
  expect(keys.store.getState().byCombo.has('mod+shift+l')).toBe(false)
  expect(keys.store.getState().overrides['feature:late:open']).toBe('mod+shift+l')
  await keys.resetBinding('toggleBottomDock')
  for (const combo of CORE_KEYBINDINGS.find(binding => binding.id === 'toggleBottomDock')?.aliasKeys ?? []) {
    expect(keys.store.getState().byCombo.get(combo)).toBe('toggleBottomDock')
  }
  keys.dispose()
})

it('仅已登记动作阻止默认行为，录制、IME、重复键和编辑区 Alt 键让位', async () => {
  const browser = foundationBrowser()
  const keys = createKeybindings(applicationFixture().services.foundation.persistence)
  await keys.connect()
  await keys.connect()
  expect(browser.listeners.get('keydown')?.size).toBe(1)
  expect(browser.key().defaultPrevented).toBe(false)
  const run = vi.fn()
  const remove = keys.registerAction('newChat', run)
  expect(browser.key().defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledTimes(1)
  browser.key({ isComposing: true })
  browser.key({ repeat: true })
  browser.key({ defaultPrevented: true })
  keys.setRecording(true)
  browser.key()
  keys.setRecording(false)
  expect(run).toHaveBeenCalledTimes(1)
  await keys.setBinding('newChat', 'alt+n')
  const editable = { tagName: 'TEXTAREA' } as unknown as EventTarget
  expect(browser.key({ metaKey: false, ctrlKey: false, altKey: true, target: editable }).defaultPrevented).toBe(false)
  remove()
  keys.dispose()
  expect(browser.listeners.get('keydown')?.size).toBe(0)
})

it('水合中修改只覆盖改过的项目，保存要等合并完其余已存键位', async () => {
  const persistence = applicationFixture().services.foundation.persistence
  const loaded = deferred<unknown>()
  persistence.get.mockReturnValue(loaded.promise)
  const keys = createKeybindings(persistence)
  const ready = keys.connect()
  const saved = keys.setBinding('newChat', 'mod+shift+n')
  expect(keys.store.getState().effective.get('newChat')).toBe('mod+shift+n')
  loaded.resolve({ newChat: 'mod+alt+n', openSearch: 'mod+shift+k', 'feature:offline:open': 'mod+shift+p' })
  await Promise.all([ready, saved])
  const expected = { newChat: 'mod+shift+n', openSearch: 'mod+shift+k', 'feature:offline:open': 'mod+shift+p' }
  expect(keys.store.getState().overrides).toEqual(expected)
  expect(persistence.set).toHaveBeenCalledWith('settings:keybindings', expected)
  keys.dispose()
})

it('卸载后的水合与重复撤销不恢复键位和监听', async () => {
  const browser = foundationBrowser()
  const persistence = applicationFixture().services.foundation.persistence
  const loaded = deferred<unknown>()
  persistence.get.mockReturnValue(loaded.promise)
  const keys = createKeybindings(persistence)
  const ready = keys.connect()
  const remove = keys.registerAction('newChat', vi.fn())
  keys.dispose()
  const state = keys.store.getState()
  remove()
  loaded.resolve({ newChat: 'mod+shift+n' })
  await ready
  expect(keys.store.getState()).toBe(state)
  expect(browser.listeners.get('keydown')?.size).toBe(0)
})

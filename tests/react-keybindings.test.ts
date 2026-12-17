import { expect, it, vi } from 'vitest'
import { createKeybindings } from '@/stores/react/keybindings'
import { CORE_KEYBINDINGS } from '@/lib/keybinding-utils'
import { applicationFixture, deferred } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))

it('旧 toggleTerminal 迁移、别名和未启用功能的自定义键位保持原语义', async () => {
  const persistence = applicationFixture().services.foundation.persistence
  persistence.get.mockResolvedValue({ toggleTerminal: 'mod+shift+j', 'feature:late:open': 'mod+shift+l', unknown: 'mod+u', newChat: 'shift+n' })
  const keys = createKeybindings(persistence)
  await keys.connect()
  expect(keys.store.getState().overrides).toEqual({ focusTerminal: 'mod+shift+j', 'feature:late:open': 'mod+shift+l' })
  expect(keys.store.getState().byCombo.has('mod+shift+l')).toBe(false)
  const run = vi.fn()
  const remove = keys.registerAction('feature:late:open', run, 'mod+l')
  expect(keys.store.getState().byCombo.get('mod+shift+l')).toBe('feature:late:open')
  remove()
  expect(keys.store.getState().byCombo.has('mod+shift+l')).toBe(false)
  expect(keys.store.getState().overrides['feature:late:open']).toBe('mod+shift+l')
  await keys.resetBinding('focusTerminal')
  for (const combo of CORE_KEYBINDINGS.find(binding => binding.id === 'focusTerminal')?.aliasKeys ?? []) {
    expect(keys.store.getState().byCombo.get(combo)).toBe('focusTerminal')
  }
  keys.dispose()
})

it('终端唤起保留底栏自定义键；已有新绑定时不被旧值覆盖', async () => {
  const persistence = applicationFixture().services.foundation.persistence
  for (const [saved, expected] of [
    [{ toggleBottomDock: 'mod+alt+j', toggleTerminal: 'mod+shift+j' }, 'mod+alt+j'],
    [{ focusTerminal: 'mod+u', toggleBottomDock: 'mod+alt+j' }, 'mod+u'],
  ] as const) {
    persistence.get.mockResolvedValue(saved)
    const keys = createKeybindings(persistence)
    await keys.connect()
    expect(keys.store.getState().byCombo.get(expected)).toBe('focusTerminal')
    expect(keys.store.getState().byCombo.has('mod+j')).toBe(false)
    await keys.resetBinding('focusTerminal')
    expect(keys.store.getState().byCombo.get('mod+j')).toBe('focusTerminal')
    keys.dispose()
  }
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


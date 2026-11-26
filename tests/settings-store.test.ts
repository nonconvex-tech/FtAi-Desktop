import { afterEach, expect, it, vi } from 'vitest'
import { panelsFixture } from './helpers/react-panels'
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()); vi.unstubAllGlobals() })
it('重复点当前设置页，许可子视图回到常规根页', async () => {
  const f = await panelsFixture(cleanup)
  f.shell.openSettings('general'); f.shell.setSettingsDetail('licenses'); f.shell.openSettings('general')
  expect(f.shell.store.getState().settingsDetail).toBeNull()
})
it('切到另一 tab 再回来，不续上许可子视图', async () => {
  const f = await panelsFixture(cleanup)
  f.shell.openSettings('general'); f.shell.setSettingsDetail('licenses'); f.shell.openSettings('keybindings'); f.shell.openSettings('general')
  expect(f.shell.store.getState().settingsDetail).toBeNull()
})
it('重新打开设置时回到 tab 根页面', async () => {
  const f = await panelsFixture(cleanup)
  f.shell.openSettings('general'); f.shell.setSettingsDetail('licenses'); f.shell.closeSettings(); f.shell.openSettings('general')
  expect(f.shell.store.getState().settingsDetail).toBeNull()
})

import { afterEach, expect, it, vi } from 'vitest'
import { createFoundation } from '@/stores/react/foundation'
import { applicationFixture } from './helpers/react-application'
import { foundationBrowser } from './helpers/foundation-browser'
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()); vi.unstubAllGlobals() })
async function fixture() { const browser = foundationBrowser(), f = applicationFixture(), runtime = createFoundation(f.services.foundation); cleanup.push(runtime.dispose); await runtime.connect(); return { browser, ...f, runtime } }
it('默认不启用半透明侧栏，保留 disabled 类及原偏好键', async () => {
  const f = await fixture(); expect(f.runtime.preferences.store.getState().sidebarTranslucent).toBe(false)
  expect(f.browser.classes.has('sidebar-translucent-disabled')).toBe(true)
  expect(f.services.foundation.persistence.get).toHaveBeenCalledWith('settings:sidebar-translucent', false)
})
it.each([true,false])('设置半透明 %s 时立即修改类并写入原键', async enabled => {
  const f = await fixture(); await f.runtime.preferences.setSidebarTranslucent(enabled)
  expect(f.runtime.preferences.store.getState().sidebarTranslucent).toBe(enabled)
  expect(f.browser.classes.has('sidebar-translucent-disabled')).toBe(!enabled)
  expect(f.services.foundation.persistence.set).toHaveBeenCalledWith('settings:sidebar-translucent', enabled)
})

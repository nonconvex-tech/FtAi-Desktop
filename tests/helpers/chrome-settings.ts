import { createChromeSettings } from '@/stores/react/browser-settings'
import { windowChromeService } from '@/services/window-chrome.service'
import type { BrowserExternalService } from '@/services/browser-external.service'
import { browserSettingsFixture } from './react-browser-settings'

/** 场景将旧的焦点 EventTarget 换为本代窗口端口；查询、竞态与重试均由产品控制器处理。 */
export function chromeSettings(service: Partial<BrowserExternalService>, options?: { focusTarget?: EventTarget }) {
  const f = browserSettingsFixture()
  return createChromeSettings({ ...f.settings, chrome: { ...f.chrome, ...service } as BrowserExternalService,
    window: options?.focusTarget ? { onFocusChanged(handler) {
      const focus = () => handler(true)
      options.focusTarget!.addEventListener('focus', focus)
      return () => options.focusTarget!.removeEventListener('focus', focus)
    } } : windowChromeService,
  })
}

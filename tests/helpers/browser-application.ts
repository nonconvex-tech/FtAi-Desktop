import { vi, expect } from 'vitest'
import { browserToolServiceDesktop as browserToolService } from '@/services/desktop/browser-tool'
import { renderFixture } from './react-render'
import { applicationFixture, browserCall, hostSession } from './react-application'
import { automationServices } from './react-automations'
// 画中画取流会主动播放视频，jsdom 没有 play()，换成替身（见文件说明）。
import './media-play'
import type { BrowserToolName } from '@/services/browser-tool.service'
import { BROWSER_EXTENSION_PACKAGE } from '@/stores/react/browser-settings'
import { featureAvailabilityChannel } from './react-browser-settings'

/** 真实应用编排、面板和 Guest 资源层；只在执行端口模拟原生导航与 dom-ready，不接账号、模型或网络。 */
/**
 * `shell`：传给壳层的服务（例如右栏偏好，用来存取标签快照）。
 * `automations`：接上「已安排」服务，壳层的 `openAutomations()` 才能真的打开「已安排」页。
 * `chrome`：远程开关放开 Chrome 扩展（能力键 `@ftai/browser-extension` 可用），浏览器调用才有 Chrome 那一套后端；不给时按不开放。
 */
export async function browserApplication(options: { shell?: Parameters<typeof renderFixture>[1]; automations?: boolean; chrome?: boolean } = {}) {
  const ports = applicationFixture()
  if (options.chrome) ports.services.featureAvailability = featureAvailabilityChannel({ [BROWSER_EXTENSION_PACKAGE]: { available: true, internalOnly: false } }).service
  ports.services.browserRuntime.execution.run.mockImplementation(browserToolService.run)
  if (options.automations) {
    const { service } = automationServices(ports, [])
    ports.services.automations = service
    ports.services.sessionOperations.schedules = service.schedules
  }
  const f = await renderFixture(ports, options.shell)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  f.app.workspace.selectSession('a')
  const layer = document.createElement('div'); document.body.append(layer)
  let handle = 100, call = 0, opened = 0
  const ready = () => {
    for (const frame of layer.querySelectorAll('webview')) {
      if (frame.hasAttribute('data-test-ready')) continue
      frame.setAttribute('data-test-ready', '')
      const id = ++handle
      Object.defineProperty(frame, 'getWebContentsId', { value: () => id })
      Object.assign(frame, { loadURL: vi.fn(async () => {}), stop: vi.fn(), focus: vi.fn() })
      frame.dispatchEvent(new Event('dom-ready'))
    }
  }
  const observer = new MutationObserver(ready); observer.observe(layer, { childList: true, subtree: true })
  f.services.browserRuntime.execution.invoke.mockImplementation(async (_contract, payload) => {
    const frame = layer.querySelector(`[data-browser-tab-id="${payload.tabId}"] webview`)
    if ('url' in payload && typeof payload.url === 'string') frame?.dispatchEvent(Object.assign(new Event('did-navigate'), { url: payload.url }))
    return { ok: true, data: { ...(typeof payload.url === 'string' ? { url: payload.url } : {}), title: 'page', text: 'body' } } as never
  })
  f.app.browserRuntime.setLayer(layer)
  await vi.waitFor(() => expect(f.app.browserTools.store.getState().executorReady).toBe(true))
  const run = async (tool: BrowserToolName, args: Record<string, unknown> = {}, sessionId = 'a', turn = 1) => {
    const id = `call-${++call}`
    f.events.call.emit({ ...browserCall(id, sessionId, turn), tool, arguments: args })
    await vi.waitFor(() => expect(f.services.browser.complete.mock.calls.some(([own]) => own === id)).toBe(true))
    return f.services.browser.complete.mock.calls.find(([own]) => own === id)![1]
  }
  return { ...f, layer, run,
    // 同一对话里已停在同一地址的标签会被复用，每次开页用不同的地址，才是新开标签。
    async open(sessionId = 'a', turn = 1) { const outcome = await run('browser_open', { url: `https://proof.test/page-${++opened}` }, sessionId, turn); return { outcome, tab: [...f.app.browserRuntime.store.getState().tabs.values()].at(-1)! } },
    async dispose() { observer.disconnect(); await f.dispose(); layer.remove() },
  }
}

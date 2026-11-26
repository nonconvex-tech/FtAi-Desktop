import { vi } from 'vitest'
import { createBrowser } from '@/stores/react/browser'
import type { BrowserToolBackends } from '@/services/browser-tool.service'
import type { BrowserToolExecutor } from '@/stores/react/browser-tools'
import { applicationFixture, browserCall } from './react-application'
// 画中画取流会主动播放视频，jsdom 没有 play()，换成替身（见文件说明）。
import './media-play'
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
/** `unattended`：画中画用的无人值守判据（本轮由定时任务发起），不给时都按有人看着。 */
export async function browserRuntimeFixture(cleanup: (() => void)[], options: { unattended?: (sessionId: string, turnId: string) => boolean } = {}) {
  const services = applicationFixture().services.browserRuntime
  let selected = 'a', executor!: BrowserToolExecutor, cancelled!: (event: { conversationId: string }) => void, event!: (event: unknown) => void
  const sessions = new Set(['a', 'b'])
  services.chrome.onControlCancelled.mockImplementation(handler => { cancelled = handler; return vi.fn() })
  services.guest.onGuestEvent.mockImplementation(handler => { event = handler; return vi.fn() })
  const runtime = createBrowser(services, { available: id => sessions.has(id), retained: id => sessions.has(id), currentSession: () => selected, title: id => id.toUpperCase(), t: key => key, ...(options.unattended ? { unattended: options.unattended } : {}) })
  cleanup.push(() => runtime.dispose())
  const layer = document.createElement('div'), host = document.createElement('div')
  document.body.append(layer, host)
  host.getBoundingClientRect = () => ({ left: 200, top: 100, width: 500, height: 400, right: 700, bottom: 500, x: 200, y: 100, toJSON() {} })
  runtime.connect(value => { executor = value; return () => value.reset() })
  runtime.setLayer(layer); await flush()
  runtime.setHost(host, true)
  async function context(sessionId = 'a', turn = 1, signal = new AbortController().signal) {
    let backends!: BrowserToolBackends
    services.execution.run.mockImplementationOnce(async (_tool, _args, value) => { backends = value; return { kind: 'tabs', tabs: [] } })
    await executor.execute(browserCall('call', sessionId, turn), signal)
    return backends
  }
  let nextId = 100
  function ready(frame = layer.querySelector('webview')!) {
    const id = ++nextId
    Object.defineProperty(frame, 'getWebContentsId', { configurable: true, value: () => id })
    frame.dispatchEvent(new Event('dom-ready'))
    return id
  }
  async function open(sessionId = 'a', turn = 1) {
    const backends = await context(sessionId, turn), pending = backends.builtin.openTab()
    const frame = [...layer.querySelectorAll('webview')].at(-1)!
    ready(frame)
    return { backends, target: (await pending)!, frame }
  }
  return { runtime, services, layer, host, context, ready, open, get executor() { return executor }, sessions, cancelled: id => cancelled({ conversationId: id }), event: value => event(value), select: id => { selected = id; runtime.syncGeometry() } }
}

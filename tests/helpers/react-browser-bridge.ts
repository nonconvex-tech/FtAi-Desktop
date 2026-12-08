import { vi } from 'vitest'
import { createBrowser, type BrowserTab } from '@/stores/react/browser'
import { createBrowserTools } from '@/stores/react/browser-tools'
import { browserToolServiceDesktop as browserToolService } from '@/services/desktop/browser-tool'
import { browserGuestService } from '@/services/browser-guest.service'
import { browserAgentService } from '@/services/browser-agent.service'
import { browserExternalService } from '@/services/browser-external.service'
import { translate } from '@/i18n'
import { bridgeModule } from './browser-bridge-stub'
import type { Session } from '@/types'

const sessions = new Map<string, Session>()
let selected: string | null = null
let runtime: ReturnType<typeof createBrowser> | undefined
let tools: ReturnType<typeof createBrowserTools> | undefined
let layer: HTMLElement | undefined, observer: MutationObserver | undefined
let nextId = 100
const handles = new Map<string, number>()

/** 旧接线用例的场景数据改接真实 React 执行器；仅模拟会话目录和 Guest 的 dom-ready，不实现工具行为。 */
export function resetBrowserFixture() {
  tools?.dispose(); runtime?.dispose(); observer?.disconnect(); layer?.remove()
  runtime = undefined; tools = undefined; observer = undefined; layer = undefined
  sessions.clear(); handles.clear(); selected = null
}
export function seedSession(id: string, patch: Partial<Session> = {}) {
  sessions.set(id, { id, title: `对话 ${id}`, projectId: null, messages: [], createdAt: 1, updatedAt: 1, permissionMode: 'full', cwd: `/tmp/${id}`, ...patch } as Session)
}
export const sessionFixture = {
  get currentSessionId() { return selected }, set currentSessionId(id: string | null) { selected = id },
  getSessionById: (id: string) => sessions.get(id),
}
function getRuntime() {
  if (!runtime) throw new Error('connectBrowserFixture must run first')
  return runtime
}
function patch(id: string, value: Partial<BrowserTab>) {
  const model = getRuntime(), state = model.store.getState(), tab = state.tabs.get(id)
  if (tab) model.store.setState({ tabs: new Map(state.tabs).set(id, { ...tab, ...value }) })
}
function ready() {
  for (const frame of layer?.querySelectorAll('webview') ?? []) {
    if (frame.hasAttribute('data-fixture-ready')) continue
    frame.setAttribute('data-fixture-ready', '')
    const id = frame.parentElement!.dataset.browserTabId!
    if (!handles.has(id)) handles.set(id, ++nextId)
    Object.defineProperty(frame, 'getWebContentsId', { value: () => handles.get(id)!, configurable: true })
    Object.assign(frame, { loadURL: vi.fn(async () => {}), stop: vi.fn(), focus: vi.fn() })
    frame.dispatchEvent(new Event('dom-ready'))
  }
}
/**
 * `options` 替换运行时的部分宿主回调（不传时用缺省的宿主回调）：
 * `unattended` 判定这一轮是不是无人值守（应用里按这一轮的消息有没有定时任务提示行判，见 application.ts）。
 */
export function connectBrowserFixture(options: { unattended?: (sessionId: string, turnId: string) => boolean } = {}) {
  if (runtime) return
  layer = document.createElement('div'); document.body.append(layer)
  tools = createBrowserTools(bridgeModule.browserToolBridge as never)
  runtime = createBrowser({ execution: browserToolService, guest: browserGuestService, agent: browserAgentService, chrome: browserExternalService, chromeEnabled: true,
    permission: bridgeModule.browserToolBridge.requestPermission as never }, {
    available: id => !!sessions.get(id) && !sessions.get(id)?.archived, retained: id => sessions.has(id),
    currentSession: () => selected, title: id => sessions.get(id)?.title || translate('session.newSession'), t: translate,
    ...(options.unattended ? { unattended: options.unattended } : {}),
  })
  tools.connect(); runtime.connect(value => tools!.attach(value)); runtime.setLayer(layer)
  observer = new MutationObserver(ready); observer.observe(layer, { childList: true, subtree: true }); ready()
}
export function browserFixture() { return { runtime: getRuntime(), tools: tools!, layer: layer! } }
export const panelFixture = {
  openAgentBrowserTab(id: string, turnId: string) {
    const tab = getRuntime().openUserTab(id)!
    patch(tab.id, { openedBy: 'agent', userSiteOrigin: undefined, turnId })
    return tab
  },
  openBrowser(url: string) { return getRuntime().openUserTab(selected!, url) },
  get activeTabId() { return getRuntime().store.getState().active.get(selected!) },
  updateBrowserTab: patch,
  attachBrowserGuest(id: string, handle: number) { handles.set(id, handle); patch(id, { webContentsId: handle }); ready() },
  findBrowserTab(id: string) {
    const tab = getRuntime().store.getState().tabs.get(id)
    return tab ? { ...tab, agentTurnId: tab.turnId, agentControlling: !!tab.turnId } : undefined
  },
}
export function isTabArmedForCapture(id: string) {
  return layer?.querySelector(`[data-browser-tab-id="${id}"]`)?.style.opacity === '0'
}

export async function waitForBrowserFixture() {
  const model = getRuntime()
  for (let i = 0; i < 100 && !model.store.getState().ready; i++) await Promise.resolve()
  if (!model.store.getState().ready) throw new Error("browser_fixture_not_ready")
}

// @vitest-environment jsdom
import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFeaturePlatform, FeatureService } from '@/feature-service'
import { createApplication } from '@/stores/react/application'
import { createFeatureHost } from '@/stores/react/feature-host'
import { applicationFixture, hostSession } from './helpers/react-application'
import { electronTray, fakeMainWindow } from './helpers/electron-tray'

/**
 * 托盘里电脑操控这一块的整条链路：真的电脑操控插件（界面一半）→ 核心（`FeatureHost` 与应用）→ 真的菜单服务
 * （`appMenuService`）→ 一座假的 preload 桥 → 真的主进程托盘（`TrayManager` + `registerTrayIpc`），点击再沿原路回来。
 *
 * 宿主连接换成桩（`busy` 推占用、`stop` 记下请求）；主窗口是替身，记下显示与聚焦。
 * - 点会话项「打开对话：<标题>」：主窗口被调出，那个对话被打开；
 * - 点普通项「停止使用 <应用>」：经桥调 `ftaiComputerUse.stop`，主窗口不动。
 */

const host = vi.hoisted(() => ({
  push: undefined as ((namespaces: unknown) => void) | undefined,
  request: vi.fn<(method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  stream: vi.fn<(method: string, params: unknown, onItem: (item: unknown) => void, signal?: AbortSignal) => Promise<void>>(),
}))

vi.mock('electron', async () => (await import('./helpers/electron-tray')).electron)
vi.mock('../packages/client/app/src/client/services/rust/rust-client', async (original) => ({
  ...(await original<object>()),
  rustRequest: host.request,
  rustStream: host.stream,
  rustWatch: (_method: string, _params: unknown, onItem: (item: unknown) => void) => {
    host.push = onItem
    return () => {}
  },
}))
// SDK 的 /app 运行时由应用的公开入口提供（构建时改写为 @ftai/client-app）：这里换成应用真实的实现。
vi.mock('../packages/plugin-sdk/lib/app.js', async () => await import('@/public-api'))
// 内部 SDK 同理换成应用真实的内部入口，只把埋点与调主窗口换成替身。
vi.mock('../packages/plugin-sdk-internal/lib/app.js', async () => ({ ...(await import('@/internal-api')), track: vi.fn(), showMainWindow: vi.fn(async () => {}) }))
vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { provideRustPluginRemotes } = await import('../packages/client/app/src/client/services/rust/plugin-remote.rust')
const computerUse = await import('../packages/plugins/computer-use/src/client/index')
const { appMenuService } = await import('@/services/app-menu.service')
const { bindServiceMessages } = await import('@/i18n')
const { TrayManager } = await import('../apps/electron/main/tray-manager')
const { registerTrayIpc } = await import('../apps/electron/main/ipc/tray.ipc')

const BUSY = 'ftaiComputerUse.busy'
const STOP = 'ftaiComputerUse.stop'
const CALCULATOR = { sessionId: 's1', bundleId: 'com.apple.calculator', appName: '计算器' }

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  host.request.mockReset()
  host.stream.mockReset()
  host.push = undefined
  electronTray.reset()
  document.body.replaceChildren()
})

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)) }

async function fixture() {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))

  // 主进程一侧：真的托盘，主窗口是替身。
  const win = fakeMainWindow()
  registerTrayIpc(new TrayManager({ getMainWindow: () => win as never, onQuit: vi.fn() }))
  // 假的 preload 桥：invoke 交给主进程注册的处理器，on 收主进程经 webContents.send 推来的事件。
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  win.webContents.send.mockImplementation((channel: string, ...payload: unknown[]) => {
    for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload[0])
  })
  const electronAPI = {
    platform: 'darwin',
    async invoke(channel: string, payload?: unknown) {
      const handler = electronTray.handlers.get(channel)
      if (!handler) throw new Error(`unregistered channel ${channel}`)
      return handler({}, payload)
    },
    on(channel: string, listener: (payload: unknown) => void) {
      let set = listeners.get(channel)
      if (!set) listeners.set(channel, (set = new Set()))
      set.add(listener)
      return () => { set!.delete(listener) }
    },
    getZoomFactor: () => 1,
    setZoomFactor: () => {},
    getPathForFile: () => '',
  }
  Object.defineProperty(window, 'electronAPI', { value: electronAPI, configurable: true })
  cleanups.push(() => { delete (window as unknown as { electronAPI?: unknown }).electronAPI })

  // 渲染进程一侧：应用的托盘同步与托盘事件走真的菜单服务，其余服务照旧是夹具。
  const f = applicationFixture()
  f.services.foundation.menu = {
    ...f.services.foundation.menu,
    syncTray: appMenuService.syncTray,
    onTraySessionOpen: appMenuService.onTraySessionOpen,
    onTraySectionItem: appMenuService.onTraySectionItem,
  } as typeof f.services.foundation.menu
  f.events.sessions.subscribe.mockImplementation(handler => {
    f.events.sessions.handlers.add(handler)
    handler({ ready: true, sessions: [hostSession('a', { title: '修复登录', updatedAt: 2 }), hostSession('s1', { title: '整理周报' })], sideChats: [] })
    return () => { f.events.sessions.handlers.delete(handler) }
  })
  const app = createApplication(f.services)
  const unbind = bindServiceMessages(app.foundation.messages)
  await app.ready
  await app.foundation.preferences.setLocale('zh-CN')
  const platform = createFeaturePlatform()
  platform.messages.apply('zh-CN')
  const root = new Context()
  new FeatureService(root, platform)

  const opened: { method: string; params: unknown; push(item: unknown): void; signal: AbortSignal | undefined }[] = []
  host.stream.mockImplementation((method, params, onItem, signal) => new Promise<void>(resolve => {
    opened.push({ method, params, push: onItem, signal })
    signal?.addEventListener('abort', () => resolve(), { once: true })
  }))
  host.request.mockImplementation(async () => null)

  const bridge = root.plugin({ name: 'client', apply: (ctx: Context) => { provideRustPluginRemotes(ctx) } })
  await bridge
  host.push!([])
  const plugin = root.plugin(computerUse as never)
  await plugin
  await vi.waitFor(() => {
    expect(platform.registry.store.getState().registrations.some(registration => registration.feature.id === 'computer-use')).toBe(true)
  })
  const features = createFeatureHost(platform.registry, app)
  features.start()

  cleanups.push(async () => {
    features.dispose()
    await plugin.dispose()
    await bridge.dispose()
    platform.dispose()
    app.dispose()
    unbind()
  })
  const live = (method: string) => opened.filter(stream => stream.method === method && stream.signal?.aborted !== true)
  /** 主进程此刻托盘菜单里「电脑操控」那一行的子菜单。 */
  const submenu = () => electronTray.template.find(item => item.label === '电脑操控')?.submenu as { label: string; click?: () => void }[] | undefined
  async function busy(value: unknown) {
    await vi.waitFor(() => { expect(live(BUSY).length, '要经应用的桥订阅 ftaiComputerUse.busy').toBeGreaterThan(0) })
    live(BUSY).at(-1)!.push(value)
    await settle()
  }
  return { app, win, submenu, busy }
}

describe('托盘里电脑操控这一块的整条链路', () => {
  it('点「打开对话：整理周报」：主窗口被调出，那个对话被打开', async () => {
    const f = await fixture()
    f.app.workspace.selectSession('a')
    await f.busy(CALCULATOR)
    await vi.waitFor(() => {
      expect(f.submenu()?.map(item => item.label), '主进程的托盘菜单里要有电脑操控这一块').toEqual(['停止使用 计算器', '打开对话：整理周报'])
    })
    f.submenu()!.find(item => item.label === '打开对话：整理周报')!.click!()
    await settle()
    expect(f.win.show).toHaveBeenCalled()
    expect(f.win.focus).toHaveBeenCalled()
    await vi.waitFor(() => { expect(f.app.workspace.store.getState().currentSessionId).toBe('s1') })
  })

  it('点「停止使用 计算器」：经桥调 ftaiComputerUse.stop，参数是那个对话；主窗口不动，也不切对话', async () => {
    const f = await fixture()
    f.app.workspace.selectSession('a')
    await f.busy(CALCULATOR)
    await vi.waitFor(() => { expect(f.submenu()?.[0]?.label).toBe('停止使用 计算器') })
    f.submenu()![0]!.click!()
    await settle()
    expect(host.request.mock.calls.filter(call => call[0] === STOP).map(call => call[1])).toEqual([{ sessionId: 's1' }])
    expect(f.win.show).not.toHaveBeenCalled()
    expect(f.win.focus).not.toHaveBeenCalled()
    expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  })
})

// @vitest-environment jsdom
import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFeaturePlatform, FeatureService } from '@/feature-service'
import type { TrayMenuExtras } from '@/services/app-menu.service'
import { createApplication } from '@/stores/react/application'
import { createFeatureHost } from '@/stores/react/feature-host'
import { applicationFixture, hostSession } from './helpers/react-application'

/**
 * 托盘菜单里电脑操控的一块接到应用里的样子（跨边界契约：核心 ↔ 插件的 `trayMenu`，插件 ↔ Rust 宿主的 `busy` / `stop`）。
 *
 * 用真的 Cordis 上下文挂上应用的功能服务与 Rust 宿主插件的桥（`services/rust/plugin-remote.rust.ts`），激活电脑操控插件的
 * 界面一半（`packages/plugins/computer-use/src/client/index.ts`），起应用的 `FeatureHost`；宿主连接换成桩，按宿主协议收发。
 * 断言落在菜单服务的边界上（夹具的 `menu.syncTray` 与 `onTraySectionItem`）。
 *
 * 宿主一侧的两个方法已有（`apps/rust-host/plugins/computer-use/src/lib.rs`）：`ftaiComputerUse.busy` 不带参数，
 * 先推当前占用、之后变化时推，形状 `{ sessionId, bundleId, appName } | null`；`ftaiComputerUse.stop` 参数 `{ sessionId }`。
 */

const host = vi.hoisted(() => ({
  push: undefined as ((namespaces: unknown) => void) | undefined,
  request: vi.fn<(method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  stream: vi.fn<(method: string, params: unknown, onItem: (item: unknown) => void, signal?: AbortSignal) => Promise<void>>(),
}))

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
// 内部 SDK 同理换成应用真实的内部入口，只把埋点与调主窗口换成替身（测试里没有主进程）。
vi.mock('../packages/plugin-sdk-internal/lib/app.js', async () => ({ ...(await import('@/internal-api')), track: vi.fn(), showMainWindow: vi.fn(async () => {}) }))
vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { RustHostError } = await import('../packages/client/app/src/client/services/rust/rust-client')
const { provideRustPluginRemotes } = await import('../packages/client/app/src/client/services/rust/plugin-remote.rust')
const computerUse = await import('../packages/plugins/computer-use/src/client/index')

const BUSY = 'ftaiComputerUse.busy'
const STOP = 'ftaiComputerUse.stop'
const VIEWS = 'ftaiComputerUse.views'
const SECTION_ID = 'feature:computer-use'
const ICON = 'data:image/png;base64,iVBORw0KGgo='
const CALCULATOR = { sessionId: 's1', bundleId: 'com.apple.calculator', appName: '计算器' }

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  host.request.mockReset()
  host.stream.mockReset()
  host.push = undefined
  document.body.replaceChildren()
})

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)) }

/** 宿主协议上打开的一个流：测试往里推条目，或让它以宿主错误结束。 */
interface Opened { method: string; params: unknown; push(item: unknown): void; fail(error: unknown): void; signal: AbortSignal | undefined }

async function fixture() {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = applicationFixture()
  f.events.sessions.subscribe.mockImplementation(handler => {
    f.events.sessions.handlers.add(handler)
    handler({ ready: true, sessions: [hostSession('a', { title: '修复登录', updatedAt: 2 }), hostSession('s1', { title: '整理周报' })], sideChats: [] })
    return () => { f.events.sessions.handlers.delete(handler) }
  })
  const app = createApplication(f.services)
  await app.ready
  await app.foundation.preferences.setLocale('zh-CN')
  const platform = createFeaturePlatform()
  platform.messages.apply('zh-CN')
  const root = new Context()
  new FeatureService(root, platform)

  const opened: Opened[] = []
  host.stream.mockImplementation((method, params, onItem, signal) => new Promise<void>((resolve, reject) => {
    opened.push({ method, params, push: onItem, fail: reject, signal })
    signal?.addEventListener('abort', () => resolve(), { once: true })
  }))
  host.request.mockImplementation(async () => null)

  const bridge = root.plugin({ name: 'client', apply: (ctx: Context) => { provideRustPluginRemotes(ctx) } })
  await bridge
  host.push!([])
  const plugin = root.plugin(computerUse as never)
  await plugin
  const feature = () => platform.registry.store.getState().registrations.find(registration => registration.feature.id === 'computer-use')?.feature
  await vi.waitFor(() => { expect(feature()).toBeDefined() })

  const features = createFeatureHost(platform.registry, app)
  features.start()

  cleanups.push(async () => {
    features.dispose()
    await plugin.dispose()
    await bridge.dispose()
    platform.dispose()
    app.dispose()
  })
  const live = (method: string) => opened.filter(stream => stream.method === method && stream.signal?.aborted !== true)
  const calls = () => f.services.foundation.menu.syncTray.mock.calls as unknown as [unknown, TrayMenuExtras | undefined][]
  /** 最近一次同步给托盘的电脑操控这一块。 */
  const section = () => calls().at(-1)?.[1]?.sections.find(each => each.id === SECTION_ID)
  /** 往还开着的 busy 流推一条。 */
  async function pushBusy(value: unknown) {
    await vi.waitFor(() => { expect(live(BUSY).length, '要经应用的桥订阅 ftaiComputerUse.busy').toBeGreaterThan(0) })
    live(BUSY).at(-1)!.push(value)
    await settle()
  }
  return { f, app, root, plugin, feature, opened, live, section, pushBusy, click: async (itemId: string) => { f.events.traySectionItem.emit({ sectionId: SECTION_ID, itemId }); await settle() } }
}

describe('托盘菜单里电脑操控的一块接进应用', () => {
  it('应用的桥登记了 busy 与 stop；插件经 trayMenu 交出这一块，busy 按契约不带参数订阅', async () => {
    const f = await fixture()
    const port = f.root.get('remote.ftaiComputerUse') as unknown as Record<string, unknown>
    expect(typeof port.busy, '桥要登记 ftaiComputerUse.busy').toBe('function')
    expect(typeof port.stop, '桥要登记 ftaiComputerUse.stop').toBe('function')
    expect(f.feature()?.trayMenu, '电脑操控插件要经 trayMenu 注册托盘里的一块').toBeDefined()
    await vi.waitFor(() => { expect(f.live(BUSY).length).toBeGreaterThan(0) })
    expect(f.live(BUSY).at(-1)!.params).toBeNull()
  })

  it('没有对话在用电脑：托盘最上面是「电脑操控」，子菜单只有灰色的「没有进行中的操控」', async () => {
    const f = await fixture()
    await f.pushBusy(null)
    expect(f.section()).toEqual({ id: SECTION_ID, label: '电脑操控', icons: [], items: [], emptyLabel: '没有进行中的操控' })
  })

  it('某个对话正在操控计算器：子菜单有「停止使用 计算器」与核心按标题画的「打开对话：整理周报」，图标取这个对话画中画卡片里同一应用的图标', async () => {
    const f = await fixture()
    await f.pushBusy(CALCULATOR)
    expect(f.section()?.items).toEqual([
      { kind: 'action', id: expect.any(String), label: '停止使用 计算器', enabled: true },
      { kind: 'session', sessionId: 's1', label: '打开对话：整理周报' },
    ])

    await vi.waitFor(() => {
      expect(f.live(VIEWS).some(stream => (stream.params as { sessionId: string }).sessionId === 's1'), '要订阅这个对话的卡片').toBe(true)
    })
    for (const stream of f.live(VIEWS).filter(each => (each.params as { sessionId: string }).sessionId === 's1')) {
      stream.push([{ windowId: 3, bundleId: 'com.apple.calculator', label: '计算器', icon: ICON, aspect: 1, activeAt: 1, done: false, cursor: null }])
    }
    await settle()
    expect(f.section()?.icons).toEqual([ICON])
  })

  it('有对话在用电脑：交给托盘的这一块带 active（菜单栏图标旁据此画进行中的圆点）；没有时不带', async () => {
    const f = await fixture()
    await f.pushBusy(CALCULATOR)
    expect(f.section()?.active).toBe(true)

    await f.pushBusy(null)
    expect(f.section()).not.toHaveProperty('active')
  })

  it('点「停止使用」：经应用的桥调 ftaiComputerUse.stop，参数是那个对话；之后 busy 推 null，回到「没有进行中的操控」', async () => {
    const f = await fixture()
    await f.pushBusy(CALCULATOR)
    const stop = f.section()?.items.find(item => item.kind === 'action' && item.label === '停止使用 计算器')
    expect(stop).toBeDefined()
    await f.click((stop as { id: string }).id)
    expect(host.request.mock.calls.filter(call => call[0] === STOP).map(call => call[1])).toEqual([{ sessionId: 's1' }])

    await f.pushBusy(null)
    expect(f.section()?.items).toEqual([])
    expect(f.section()?.emptyLabel).toBe('没有进行中的操控')
  })

  it('连接断开：桥重开 busy 流，托盘按重开后宿主先推的当前状态更新', async () => {
    const f = await fixture()
    await f.pushBusy(CALCULATOR)
    expect(f.section()?.items).toHaveLength(2)
    const first = f.live(BUSY).at(-1)!
    first.fail(new RustHostError('disconnected', 'disconnected'))
    await vi.waitFor(() => {
      expect(f.live(BUSY).filter(stream => stream !== first).length, '断开后要重开 busy 流').toBeGreaterThan(0)
    }, { timeout: 3_000 })
    f.live(BUSY).filter(stream => stream !== first).at(-1)!.push(null)
    await settle()
    expect(f.section()?.items).toEqual([])
  })

  it('停用电脑操控插件：托盘里这一块消失，busy 与卡片流随之取消', async () => {
    const f = await fixture()
    await f.pushBusy(CALCULATOR)
    expect(f.section()).toBeDefined()
    await f.plugin.dispose()
    await settle()
    expect(f.section()).toBeUndefined()
    expect(f.live(BUSY)).toHaveLength(0)
    expect(f.live(VIEWS)).toHaveLength(0)
  })
})

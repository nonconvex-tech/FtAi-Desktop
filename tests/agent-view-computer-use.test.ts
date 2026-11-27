// @vitest-environment jsdom
import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import contract from '../apps/rust-host/plugins/computer-use/tests/fixtures/views-contract.json'
import { createFeaturePlatform, FeatureService } from '@/feature-service'
import { createApplication } from '@/stores/react/application'
import { createFeatureHost } from '@/stores/react/feature-host'
import { applicationFixture } from './helpers/react-application'
import { AGENT_VIEW_DONE_LINGER_MS } from '@/lib/agent-view/agent-view-source'

/**
 * 画中画：电脑操控这一路接到应用里的样子（跨边界契约）。
 *
 * 用真的 Cordis 上下文挂上应用的功能服务与 Rust 宿主插件的桥（`services/rust/plugin-remote.rust.ts`），激活电脑操控插件的
 * 界面一半（`packages/plugins/computer-use/src/client/index.ts`），起应用的 `FeatureHost`（它把插件给的 `viewSource` 登记进
 * 画中画核心）；宿主连接换成桩，按宿主协议收发。jsdom 里没有 WebCodecs：`VideoDecoder` / `EncodedVideoChunk` 换成替身。
 *
 * - 插件经 `FeatureDefinition.viewSource` 交出画面源，核心显示它的卡片；插件停用时卡片随之撤掉；
 * - 与 Rust 一侧（apps/rust-host/plugins/computer-use/tests/views_remote.rs）读同一份 `views-contract.json`，锁住方法名、参数
 *   字段、卡片与帧条目的字段；
 * - 只有叠在最前、显示着的卡片取流（与内置浏览器同一规则），点画面调 `focusWindow`。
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
vi.mock('../packages/plugin-sdk-internal/lib/app.js', () => ({ track: vi.fn() }))
vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { provideRustPluginRemotes } = await import('../packages/client/app/src/client/services/rust/plugin-remote.rust')
const computerUse = await import('../packages/plugins/computer-use/src/client/index')

/** WebCodecs 的替身：记下配置与交进来的编码数据；`output` 是解出一帧时要调的回调。 */
const codecs = vi.hoisted(() => ({ decoders: [] as { configured: unknown[]; decoded: unknown[]; closed: number; output: (frame: unknown) => void }[] }))
class FakeVideoDecoder {
  record: { configured: unknown[]; decoded: unknown[]; closed: number; output: (frame: unknown) => void }
  state = 'unconfigured'
  constructor(init: { output(frame: unknown): void }) {
    this.record = { configured: [], decoded: [], closed: 0, output: frame => init.output(frame) }
    codecs.decoders.push(this.record)
  }
  configure(config: unknown) { this.record.configured.push(config); this.state = 'configured' }
  decode(chunk: unknown) { this.record.decoded.push(chunk) }
  close() { this.record.closed++; this.state = 'closed' }
  static async isConfigSupported() { return { supported: true } }
}
class FakeEncodedVideoChunk {
  constructor(readonly init: { type: string; timestamp: number; data: ArrayBufferView | ArrayBuffer }) {}
  get type() { return this.init.type }
  get timestamp() { return this.init.timestamp }
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  host.request.mockReset()
  host.stream.mockReset()
  host.push = undefined
  codecs.decoders.length = 0
  document.body.replaceChildren()
})

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)) }

/** 宿主协议上打开的一个流。 */
interface Opened { method: string; params: unknown; push(item: unknown): void; signal: AbortSignal | undefined }

async function fixture() {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('VideoDecoder', FakeVideoDecoder)
  vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({ drawImage: vi.fn(), clearRect: vi.fn() }) as unknown as CanvasRenderingContext2D)
  const app = createApplication(applicationFixture().services)
  await app.ready
  const platform = createFeaturePlatform()
  platform.messages.apply('zh-CN')
  const root = new Context()
  new FeatureService(root, platform)

  const opened: Opened[] = []
  host.stream.mockImplementation((method, params, onItem, signal) => {
    opened.push({ method, params, push: onItem, signal })
    return new Promise<void>(resolve => { signal?.addEventListener('abort', () => resolve(), { once: true }) })
  })
  host.request.mockImplementation(async (method) => method === contract.cursorSetting.method ? { showCursor: true } : null)

  const bridge = root.plugin({ name: 'client', apply: (ctx: Context) => { provideRustPluginRemotes(ctx) } })
  await bridge
  host.push!([])
  const plugin = root.plugin(computerUse as never)
  await plugin
  const feature = () => platform.registry.store.getState().registrations.find(registration => registration.feature.id === 'computer-use')?.feature
  await vi.waitFor(() => { expect(feature()).toBeDefined() })

  const features = createFeatureHost(platform.registry, app)
  features.start()
  await app.agentView.connect()
  app.agentView.setCurrentSession(contract.session)

  cleanups.push(async () => {
    features.dispose()
    await plugin.dispose()
    await bridge.dispose()
    platform.dispose()
    app.dispose()
  })
  const live = (method: string) => opened.filter(stream => stream.method === method && stream.signal?.aborted !== true)
  return { app, root, plugin, feature, opened, live }
}

/** 核心此刻显示的卡片。 */
const shownCards = (app: Awaited<ReturnType<typeof fixture>>['app']) => app.agentView.store.getState().cards

describe('电脑操控的画面源接进画中画', () => {
  it('插件经 viewSource 交出画面源；核心经应用的桥按契约订阅这个会话的卡片，推来契约里的卡片就显示', async () => {
    // 插件保留完成态卡片的时长与核心的退场计时同值（Rust 一侧的 DONE_LINGER_MS 由 views_board.rs 对同一份契约核对）。
    expect(AGENT_VIEW_DONE_LINGER_MS).toBe(contract.doneLingerMs)
    const f = await fixture()
    expect(f.feature()?.viewSource, '电脑操控插件要经 viewSource 注册画面源').toBeDefined()

    await vi.waitFor(() => { expect(f.live(contract.views.method).length, '要订阅 ftaiComputerUse.views').toBeGreaterThan(0) })
    expect(f.live(contract.views.method).at(-1)!.params).toEqual(contract.views.params)

    f.live(contract.views.method).at(-1)!.push([contract.card])
    await settle()

    const cards = shownCards(f.app)
    expect(cards.map(entry => entry.card.id)).toEqual([String(contract.card.windowId)])
    expect(cards[0]!.card).toMatchObject({
      label: contract.card.label, icon: contract.card.icon, aspect: contract.card.aspect, activeAt: contract.card.activeAt,
      done: false, cursor: contract.card.cursor,
    })
  })

  it('卡片挂上容器时按契约取帧，契约里的条目配置并喂给解码器', async () => {
    const f = await fixture()
    await vi.waitFor(() => { expect(f.live(contract.views.method).length).toBeGreaterThan(0) })
    f.live(contract.views.method).at(-1)!.push([contract.card])
    await settle()
    const [entry] = shownCards(f.app)
    const container = document.createElement('div')
    document.body.append(container)
    cleanups.push(f.app.agentView.attach(entry!.key, container))

    await vi.waitFor(() => { expect(f.live(contract.frames.method).length, '叠在最前、显示着的卡片要取流').toBe(1) })
    const frames = f.live(contract.frames.method)[0]!
    expect(frames.params).toEqual(contract.frames.params)
    for (const item of contract.frameItems) frames.push(item)
    await settle()

    expect(codecs.decoders).toHaveLength(1)
    expect(codecs.decoders[0]!.configured[0]).toMatchObject({ codec: contract.frameItems[0]!.codec, codedWidth: 800, codedHeight: 600 })
    expect(codecs.decoders[0]!.decoded).toHaveLength(1)
    expect(container.querySelector('canvas')).not.toBeNull()
    expect(shownCards(f.app)[0]!.hasPicture, '还没解出第一帧：画中画不显示它').toBe(false)

    codecs.decoders[0]!.output({ displayWidth: 800, displayHeight: 600, close() {} })
    await settle()
    expect(shownCards(f.app)[0]!.hasPicture, '解出第一帧画上画布：插件交出画面，画中画显示它').toBe(true)
  })

  it('进入完成效果后停止取流：经桥的帧推送取消、画面保留最后一帧；下一轮又操控同一窗口时重新开一路', async () => {
    const f = await fixture()
    await vi.waitFor(() => { expect(f.live(contract.views.method).length).toBeGreaterThan(0) })
    const views = f.live(contract.views.method).at(-1)!
    views.push([contract.card])
    await settle()
    const [entry] = shownCards(f.app)
    const container = document.createElement('div')
    document.body.append(container)
    cleanups.push(f.app.agentView.attach(entry!.key, container))
    await vi.waitFor(() => { expect(f.live(contract.frames.method)).toHaveLength(1) })
    for (const item of contract.frameItems) f.live(contract.frames.method)[0]!.push(item)
    await settle()

    // 本轮结束：卡片变成完成态（完成效果显示 30 秒，卡片还在）。
    views.push([{ ...contract.card, done: true, cursor: null }])
    await settle()

    expect(shownCards(f.app)[0]!.card.done).toBe(true)
    expect(f.live(contract.frames.method), '完成效果期间不再取流').toHaveLength(0)
    expect(container.querySelector('canvas'), '画面保留最后一帧').not.toBeNull()
    expect(codecs.decoders.every(decoder => decoder.closed === 1), '解码器关掉').toBe(true)

    // 下一轮又操控了同一个窗口：回到进行中，重新开一路。
    views.push([{ ...contract.card, activeAt: contract.card.activeAt + 1_000 }])
    await settle()
    expect(f.live(contract.frames.method), '回到进行中，重新取流（只一路）').toHaveLength(1)
  })

  it('点画面：经应用的桥按契约调 focusWindow', async () => {
    const f = await fixture()
    await vi.waitFor(() => { expect(f.live(contract.views.method).length).toBeGreaterThan(0) })
    f.live(contract.views.method).at(-1)!.push([contract.card])
    await settle()

    shownCards(f.app)[0]!.card.focus()
    await settle()

    expect(host.request.mock.calls.filter(call => call[0] === contract.focusWindow.method).map(call => call[1])).toEqual([contract.focusWindow.params])
  })

  it('插件停用：它的卡片从画中画撤掉，卡片流随之取消', async () => {
    const f = await fixture()
    await vi.waitFor(() => { expect(f.live(contract.views.method).length).toBeGreaterThan(0) })
    f.live(contract.views.method).at(-1)!.push([contract.card])
    await settle()
    expect(shownCards(f.app)).toHaveLength(1)

    await f.plugin.dispose()
    await settle()

    expect(shownCards(f.app)).toHaveLength(0)
    expect(f.live(contract.views.method)).toHaveLength(0)
  })

  it('光标开关经应用的桥按契约读写', async () => {
    const f = await fixture()
    const port = f.root.get('remote.ftaiComputerUse') as unknown as {
      cursorSetting(): Promise<{ ok: boolean; value?: unknown }>
      setCursorSetting(params: unknown): Promise<{ ok: boolean; value?: unknown }>
    }

    expect(typeof port.cursorSetting, '桥要登记 ftaiComputerUse.cursorSetting').toBe('function')
    expect(typeof port.setCursorSetting, '桥要登记 ftaiComputerUse.setCursorSetting').toBe('function')
    const read = await port.cursorSetting()
    await port.setCursorSetting(contract.setCursorSetting.params)

    expect(read).toEqual({ ok: true, value: { showCursor: true } })
    const sent = (method: string) => host.request.mock.calls.filter(call => call[0] === method).map(call => call[1])
    expect(sent(contract.cursorSetting.method)).toEqual([contract.cursorSetting.params])
    expect(sent(contract.setCursorSetting.method)).toEqual([contract.setCursorSetting.params])
  })
})

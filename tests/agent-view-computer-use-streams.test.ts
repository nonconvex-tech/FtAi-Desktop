// @vitest-environment jsdom
import { setImmediate } from 'node:timers/promises'
import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import contract from '../apps/rust-host/plugins/computer-use/tests/fixtures/views-contract.json'
import { createFeaturePlatform, FeatureService } from '@/feature-service'
import { createApplication } from '@/stores/react/application'
import { createFeatureHost } from '@/stores/react/feature-host'
import { applicationFixture } from './helpers/react-application'

/**
 * 一张卡片只开一条取流，退场时全部释放。整段锁：画中画核心 → 电脑操控的界面一半
 * （`createComputerUseViewSource`）→ 应用的桥（`plugin-remote.rust.ts`）→ 宿主协议客户端（`rust-client.ts`，不打桩）→
 * 假 WebSocket。以线上的帧为准：发出的 `ftaiComputerUse.frames` 请求里，没有 `cancel` 的就是宿主那边还在取的流。
 *
 * 实机：每出一张卡片小程序都有两行「开始取流」、相隔不到几十毫秒，退场只有一行「已释放」；页面每张卡片各建了两个解码器。
 * 画中画组件给卡片挂容器用的是 `useLayoutEffect`，同一次提交里又会同步重量一次（放不下时整个返回 null、撤掉容器），
 * 于是核心在同一个同步块里「挂上、停掉、再挂上」。这里用核心的 `attach` 原样做这一串。
 */
const ipc = vi.hoisted(() => ({ call: vi.fn<(...args: unknown[]) => Promise<unknown>>() }))
vi.mock('../packages/client/app/src/client/lib/ipc', async (original) => ({
  ...(await original<object>()),
  call: ipc.call,
}))
vi.mock('../packages/plugin-sdk/lib/app.js', async () => await import('@/public-api'))
vi.mock('../packages/plugin-sdk-internal/lib/app.js', () => ({ track: vi.fn() }))
vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { provideRustPluginRemotes } = await import('../packages/client/app/src/client/services/rust/plugin-remote.rust')
const computerUse = await import('../packages/plugins/computer-use/src/client/index')

type Sent = { id?: number; method?: string; params?: unknown; cancel?: number }

/** 假 WebSocket：宿主一侧由用例驱动（同 `rust-client-release.test.ts`）。 */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static readonly all: FakeSocket[] = []
  readyState = FakeSocket.CONNECTING
  readonly sent: Sent[] = []
  constructor(readonly url: string) { super(); FakeSocket.all.push(this) }
  send(data: string): void { if (this.readyState === FakeSocket.OPEN) this.sent.push(JSON.parse(data) as Sent) }
  close(): void { if (this.readyState < FakeSocket.CLOSING) this.readyState = FakeSocket.CLOSING }
  accept(): void { this.readyState = FakeSocket.OPEN; this.dispatchEvent(new Event('open')) }
  push(frame: object): void { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })) }
}

/** WebCodecs 的替身：记下建了几个、关了几个。 */
const decoders: { closed: number }[] = []
class FakeVideoDecoder {
  record = { closed: 0 }
  state = 'unconfigured'
  constructor(_init: unknown) { decoders.push(this.record) }
  configure() { this.state = 'configured' }
  decode() {}
  close() { this.record.closed++; this.state = 'closed' }
}
class FakeEncodedVideoChunk { constructor(readonly init: unknown) {} }

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeSocket.all.length = 0
  decoders.length = 0
  document.body.replaceChildren()
})

const flush = async () => { for (let i = 0; i < 10; i++) await setImmediate() }

const FRAMES = 'ftaiComputerUse.frames'
const VIEWS = 'ftaiComputerUse.views'

describe('一张卡片只开一条取流，退场时全部释放', () => {
  it('同一个同步块里挂上、停掉、再挂上：线上只留一路帧推送、只留一个解码器；收起、切走、退场都释放', async () => {
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    vi.stubGlobal('VideoDecoder', FakeVideoDecoder)
    vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({ drawImage: vi.fn(), clearRect: vi.fn() }) as unknown as CanvasRenderingContext2D)
    ipc.call.mockImplementation(async () => 'ws://127.0.0.1:1/?token=t')

    const app = createApplication(applicationFixture().services)
    await app.ready
    const platform = createFeaturePlatform()
    platform.messages.apply('zh-CN')
    const root = new Context()
    new FeatureService(root, platform)
    const bridge = root.plugin({ name: 'client', apply: (ctx: Context) => { provideRustPluginRemotes(ctx) } })
    await bridge

    // 桥订阅命名空间清单：连上、推一份空清单，核心插件的命名空间（含 ftaiComputerUse）挂上。
    for (let tries = 0; FakeSocket.all.length < 1 && tries < 50; tries++) await flush()
    const socket = FakeSocket.all[0]!
    socket.accept()
    await flush()
    const namespaces = socket.sent.find(frame => frame.method === 'pluginRemote.namespaces')
    expect(namespaces, '桥要订阅命名空间清单').toBeDefined()
    socket.push({ id: namespaces!.id, item: [] })
    const plugin = root.plugin(computerUse as never)
    await plugin
    await vi.waitFor(() => { expect(platform.registry.store.getState().registrations.some(registration => registration.feature.viewSource)).toBe(true) })

    const features = createFeatureHost(platform.registry, app)
    features.start()
    await app.agentView.connect()
    app.agentView.setCurrentSession(contract.session)
    cleanups.push(async () => { features.dispose(); await plugin.dispose(); await bridge.dispose(); platform.dispose(); app.dispose() })

    /** 宿主那边还开着的某个方法的订阅：发了请求、没发 cancel 的。 */
    const live = (method: string) => {
      const cancelled = new Set(socket.sent.flatMap(frame => (frame.cancel === undefined ? [] : [frame.cancel])))
      return socket.sent.filter(frame => frame.method === method && !cancelled.has(frame.id!))
    }

    // 宿主推这个会话的卡片（推给还开着的那一路 views）。
    await vi.waitFor(() => { expect(live(VIEWS).length).toBeGreaterThan(0) })
    const views = live(VIEWS).at(-1)!
    socket.push({ id: views.id, item: [contract.card] })
    await vi.waitFor(() => { expect(app.agentView.store.getState().cards).toHaveLength(1) })
    const key = app.agentView.store.getState().cards[0]!.key

    /** 宿主那边还在取的帧推送。 */
    const liveFrames = () => live(FRAMES)
    const liveDecoders = () => decoders.filter(decoder => decoder.closed === 0).length

    // 组件挂上容器，同一次提交里同步重量、撤掉容器，再挂上（放得下了）。
    const first = document.createElement('div')
    const second = document.createElement('div')
    document.body.append(first, second)
    const detachFirst = app.agentView.attach(key, first)
    detachFirst()
    const detachSecond = app.agentView.attach(key, second)
    await flush()

    expect(liveFrames(), '一张卡片显示期间，宿主那边只取一路').toHaveLength(1)
    expect(liveDecoders(), '解码器只留一个').toBe(1)

    // 收起：停流。
    app.agentView.collapse()
    await flush()
    expect(liveFrames(), '收起后不再取流').toHaveLength(0)
    expect(liveDecoders()).toBe(0)
    app.agentView.expand()
    await flush()
    expect(liveFrames()).toHaveLength(1)

    // 切到别的对话：停流；切回来再取一路。
    app.agentView.setCurrentSession('another-session')
    await flush()
    expect(liveFrames(), '切走后不再取流').toHaveLength(0)
    app.agentView.setCurrentSession(contract.session)
    await flush()
    expect(liveFrames()).toHaveLength(1)

    // 卡片退场（宿主撤掉了这张卡片）：停流。切走再切回可能重订了 views，推给还开着的那一路。
    socket.push({ id: live(VIEWS).at(-1)!.id, item: [] })
    await flush()
    expect(liveFrames(), '卡片退场后不再取流').toHaveLength(0)
    expect(liveDecoders()).toBe(0)
    detachSecond()
  })
})

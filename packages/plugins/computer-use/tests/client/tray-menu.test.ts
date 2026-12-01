/**
 * 菜单栏图标菜单里电脑操控的一块（界面一半，`createComputerUseTrayMenu`），照 Codex 菜单栏菜单的「Computer Use」。
 *
 * 用假 remote（`busy` / `views` 流、`stop`）与假 `$stream` 驱动；文案用插件自己的中英两份
 * （`src/client/i18n/`，与入口一样并上 `locale/*.json` 的 `meta` 作 `feature`），按 Intlify 的具名插值取值。
 *
 * 覆盖：没有操控时的空状态、正在操控时的普通项与会话项和图标、点「停止使用」、应用与对话变化、切换语言、快照稳定、
 * 占用流出错、重复点与过时的项、撤销后释放订阅。会话项的文字与点击（打开对话、调出主窗口）归应用，见根目录的用例。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FeatureTrayActionItem, FeatureTraySection, MessageLocale, MessageScope } from '@ftai/plugin-sdk/features'
import type {
  ReconnectingStream,
  ReconnectingStreamOptions,
  RemoteResult,
  RemoteStream,
} from '@ftai/plugin-sdk/remote'
import type { ComputerUseBusy } from '../../src/client/host-remote.ts'
import type { ComputerUseViewCard, ComputerUseViewsParams } from '../../src/client/host-types.ts'
import { createComputerUseTrayMenu } from '../../src/client/tray-menu.ts'
import zhCN from '../../src/client/i18n/zh-CN.ts'
import enUS from '../../src/client/i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'

// ── 假的宿主流 ───────────────────────────────────────────────────────────────

/** 一次打开的流：测试往里推条目、让它出错；记下它有没有被取消（中止 signal 或 dispose）。 */
class FakeStream<T> implements RemoteStream<T> {
  private queue: { item?: T; error?: unknown }[] = []
  private wake: (() => void) | undefined
  disposed = false

  constructor(
    readonly params: unknown,
    readonly signal: AbortSignal | undefined,
  ) {
    signal?.addEventListener('abort', () => this.poke(), { once: true })
  }

  get cancelled(): boolean {
    return this.disposed || this.signal?.aborted === true
  }

  push(item: T) {
    this.queue.push({ item })
    this.poke()
  }
  fail(code: string) {
    this.queue.push({ error: Object.assign(new Error(code), { code }) })
    this.poke()
  }
  dispose() {
    this.disposed = true
    this.poke()
  }
  private poke() {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.cancelled) return
      const next = this.queue.shift()
      if (!next) {
        await new Promise<void>((resolve) => {
          this.wake = resolve
        })
        continue
      }
      if (next.error !== undefined) throw next.error
      yield next.item as T
    }
  }
}

/** 调用参数里的取消信号（调用方可能把它放在最后一个参数）。 */
const signalOf = (args: unknown[]) => args.find((arg): arg is AbortSignal => arg instanceof AbortSignal)

function fakeRemote() {
  const busy: FakeStream<ComputerUseBusy | null>[] = []
  const views: FakeStream<ComputerUseViewCard[]>[] = []
  const remote = {
    busy: vi.fn((...args: unknown[]) => {
      const stream = new FakeStream<ComputerUseBusy | null>(null, signalOf(args))
      busy.push(stream)
      return stream
    }),
    views: vi.fn((params: ComputerUseViewsParams, ...rest: unknown[]) => {
      const stream = new FakeStream<ComputerUseViewCard[]>(params, signalOf(rest))
      views.push(stream)
      return stream
    }),
    stop: vi.fn(async (_params: { sessionId: string }): Promise<RemoteResult<null>> => ({ ok: true, value: null })),
  }
  return {
    remote,
    /** 还开着的占用流（最近打开的那一个）。 */
    busy: () => busy.filter((stream) => !stream.cancelled).at(-1),
    busyStreams: busy,
    /** 这个对话还开着的卡片流。 */
    views: (sessionId: string) =>
      views.filter((stream) => !stream.cancelled && (stream.params as ComputerUseViewsParams).sessionId === sessionId),
    viewStreams: views,
  }
}

/** 假的 `$stream`：只开一次，不重开（断开重开由应用的桥负责，见根目录的端到端用例）。 */
function fakeStreams() {
  const opened: { disposed: boolean }[] = []
  return {
    opened,
    streams: {
      $stream: vi.fn(<Item,>(options: ReconnectingStreamOptions<Item>): ReconnectingStream<Item> => {
        const controller = new AbortController()
        const record = { disposed: false }
        opened.push(record)
        return {
          async *[Symbol.asyncIterator]() {
            for await (const value of options.open(controller.signal)) {
              if (record.disposed) return
              yield { value, accept() {} }
            }
            if (!record.disposed) throw options.ended(false)
          },
          async dispose() {
            record.disposed = true
            controller.abort()
          },
        }
      }),
    },
  }
}

// ── 假的文案作用域：插件自己的中英文案 ──────────────────────────────────────

type Table = Record<string, unknown>
const TABLES: Record<MessageLocale, Table> = {
  'zh-CN': { ...zhCN, feature: zhMeta.meta },
  'en-US': { ...enUS, feature: enMeta.meta },
}

function fakeMessages(initial: MessageLocale = 'zh-CN') {
  let locale = initial
  let snapshot = { preference: locale, locale } as const satisfies { preference: MessageLocale; locale: MessageLocale }
  const listeners = new Set<() => void>()
  const lookup = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Table)[part] : undefined), TABLES[locale])
  const scope: MessageScope = {
    t(key, named) {
      const value = lookup(key)
      // 缺的键原样返回（同 Intlify 找不到时的行为），断言据此认出没有文案
      if (typeof value !== 'string') return key
      return value.replace(/\{(\w+)\}/g, (whole, name: string) => (named && name in named ? String(named[name]) : whole))
    },
    n: (value) => String(value),
    d: (value) => String(value),
    locale: () => locale,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return {
    scope,
    setLocale(next: MessageLocale) {
      locale = next
      snapshot = { preference: next, locale: next }
      for (const listener of [...listeners]) listener()
    },
    listeners: () => listeners.size,
  }
}

// ── 夹具 ─────────────────────────────────────────────────────────────────────

const ICON = 'data:image/png;base64,iVBORw0KGgo='
const CALCULATOR: ComputerUseBusy = { sessionId: 's1', bundleId: 'com.apple.calculator', appName: '计算器' }
const TEXT_EDIT: ComputerUseBusy = { sessionId: 's1', bundleId: 'com.apple.TextEdit', appName: '文本编辑' }

function card(bundleId: string, patch: Partial<ComputerUseViewCard> = {}): ComputerUseViewCard {
  return { windowId: 7, bundleId, label: bundleId, aspect: 4 / 3, activeAt: 1, done: false, cursor: null, ...patch }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const flush = async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve()
}

function setup(options: { locale?: MessageLocale } = {}) {
  const host = fakeRemote()
  const reconnecting = fakeStreams()
  const messages = fakeMessages(options.locale)
  const warn = vi.fn()
  const tray = createComputerUseTrayMenu({
    remote: host.remote,
    streams: reconnecting.streams,
    messages: messages.scope,
    warn,
  })
  const changed = vi.fn()
  const unsubscribe = tray.subscribe(changed)
  cleanups.push(() => {
    unsubscribe()
    tray.dispose()
  })
  const section = (): FeatureTraySection => {
    const snapshot = tray.getSnapshot()
    expect(snapshot, '电脑操控插件注册着时这一块一直在').not.toBeNull()
    return snapshot!
  }
  /** 子菜单各项：普通项写它的文字，会话项写 `会话:<id>`。 */
  const shape = () => section().items.map((item) => (item.kind === 'session' ? `会话:${item.sessionId}` : item.label))
  const action = (prefix: string): FeatureTrayActionItem => {
    const item = section().items.find((candidate): candidate is FeatureTrayActionItem => candidate.kind === 'action' && candidate.label.startsWith(prefix))
    expect(item, `子菜单里要有以「${prefix}」开头的普通项`).toBeDefined()
    return item!
  }
  /** 往还开着的占用流推一条。 */
  const pushBusy = async (value: ComputerUseBusy | null) => {
    await vi.waitFor(() => {
      expect(host.busy(), '要订阅宿主的 busy').toBeDefined()
    })
    host.busy()!.push(value)
    await flush()
  }
  return { host, reconnecting, messages, warn, tray, changed, section, shape, action, pushBusy }
}

// ── 用例 ─────────────────────────────────────────────────────────────────────

describe('菜单栏图标菜单里电脑操控的一块', () => {
  it('没有对话在用电脑：这一行是「电脑操控」，子菜单只有灰色的「没有进行中的操控」，不放图标', async () => {
    const f = setup()
    await f.pushBusy(null)
    expect(f.section()).toEqual({ label: '电脑操控', icons: [], items: [], emptyLabel: '没有进行中的操控' })
  })

  it('某个对话正在操控计算器：子菜单是能点的普通项「停止使用 计算器」，和那个对话的会话项（只给会话 id，文字归应用）', async () => {
    const f = setup()
    await f.pushBusy(null)
    const before = f.changed.mock.calls.length
    await f.pushBusy(CALCULATOR)
    expect(f.changed.mock.calls.length, '内容变了要通知').toBeGreaterThan(before)
    expect(f.section().label).toBe('电脑操控')
    const [stop, session] = f.section().items
    expect(stop).toMatchObject({ kind: 'action', label: '停止使用 计算器', enabled: true })
    expect(typeof (stop as FeatureTrayActionItem).id).toBe('string')
    expect(session, '会话项只带会话 id').toEqual({ kind: 'session', sessionId: 's1' })
    expect(f.section().items).toHaveLength(2)
  })

  it('图标取这个对话画中画卡片里同一应用的图标；没有同一应用的卡片、或卡片没有图标时不放', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    await vi.waitFor(() => {
      expect(f.host.views('s1').length, '要订阅这个对话的卡片').toBeGreaterThan(0)
    })
    expect(f.host.views('s1').at(-1)!.params).toEqual({ sessionId: 's1' })
    expect(f.section().icons).toEqual([])

    f.host.views('s1').at(-1)!.push([card('com.apple.TextEdit', { icon: ICON }), card('com.apple.calculator', { windowId: 8 })])
    await flush()
    expect(f.section().icons, '别的应用的图标不算，同一应用的卡片没有图标就不放').toEqual([])

    f.host.views('s1').at(-1)!.push([card('com.apple.calculator', { windowId: 8, icon: ICON })])
    await flush()
    expect(f.section().icons).toEqual([ICON])
  })

  it('点「停止使用」：调 stop，参数是那个对话；之后占用推 null，子菜单回到「没有进行中的操控」', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    f.tray.select(f.action('停止使用').id)
    await flush()
    expect(f.host.remote.stop).toHaveBeenCalledTimes(1)
    expect(f.host.remote.stop).toHaveBeenCalledWith({ sessionId: 's1' })

    await f.pushBusy(null)
    expect(f.section().items).toEqual([])
    expect(f.section().emptyLabel).toBe('没有进行中的操控')
  })

  it('重复点「停止使用」：在途时只发一次 stop；失败只记警告、不抛错，之后再点会再发', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    let settle!: (result: RemoteResult<null>) => void
    f.host.remote.stop.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)))
    const stopId = f.action('停止使用').id
    f.tray.select(stopId)
    f.tray.select(stopId)
    await flush()
    expect(f.host.remote.stop, '在途时重复点只发一次').toHaveBeenCalledTimes(1)

    settle({ ok: false, error: { code: 'disconnected', message: 'disconnected' } as never })
    await flush()
    expect(f.warn, '失败要记警告').toHaveBeenCalled()

    expect(() => f.tray.select(stopId)).not.toThrow()
    await flush()
    expect(f.host.remote.stop, '上一次结束后再点会再发').toHaveBeenCalledTimes(2)
  })

  it('点的是已经过时的一项（占用换成了别的对话）：不会停掉另一个对话', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    const staleStop = f.action('停止使用').id
    await f.pushBusy({ sessionId: 's2', bundleId: 'com.apple.Photos', appName: '照片' })
    expect(f.shape(), '会话项跟着换成新对话').toEqual(['停止使用 照片', '会话:s2'])

    f.tray.select(staleStop)
    await flush()
    expect(f.host.remote.stop).not.toHaveBeenCalledWith({ sessionId: 's2' })
  })

  it('被操控的应用换了：子菜单跟着更新，图标按新应用重找', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    await vi.waitFor(() => {
      expect(f.host.views('s1').length).toBeGreaterThan(0)
    })
    f.host.views('s1').at(-1)!.push([card('com.apple.calculator', { icon: ICON }), card('com.apple.TextEdit', { windowId: 9 })])
    await flush()
    expect(f.section().icons).toEqual([ICON])

    const before = f.changed.mock.calls.length
    await f.pushBusy(TEXT_EDIT)
    expect(f.changed.mock.calls.length).toBeGreaterThan(before)
    expect(f.shape()).toEqual(['停止使用 文本编辑', '会话:s1'])
    expect(f.section().icons, '文本编辑的卡片没有图标').toEqual([])
  })

  it('换成另一个对话在用电脑：停掉原对话的卡片订阅，改订新对话的', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    await vi.waitFor(() => {
      expect(f.host.views('s1').length).toBeGreaterThan(0)
    })
    await f.pushBusy({ sessionId: 's2', bundleId: 'com.apple.Photos', appName: '照片' })
    await vi.waitFor(() => {
      expect(f.host.views('s2').length).toBeGreaterThan(0)
    })
    expect(f.host.views('s1'), '原对话的卡片订阅要停掉').toHaveLength(0)

    await f.pushBusy(null)
    await flush()
    expect(f.host.views('s2'), '没有占用时不订阅卡片').toHaveLength(0)
  })

  it('切换中英文：这一行、空状态与「停止使用」的文字跟着变，不用重新创建；会话项不变', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    const zh = f.section()
    expect(zh.label).toBe('电脑操控')
    expect(zh.emptyLabel).toBe('没有进行中的操控')

    const before = f.changed.mock.calls.length
    f.messages.setLocale('en-US')
    await flush()
    expect(f.changed.mock.calls.length, '切换语言要通知').toBeGreaterThan(before)
    expect(f.section().label).toBe('Computer use')
    expect(f.section().emptyLabel).toBe('No active sessions')
    expect(f.shape(), '应用名照宿主给的').toEqual(['Stop using 计算器', '会话:s1'])

    f.messages.setLocale('zh-CN')
    await flush()
    expect(f.section()).toEqual(zh)
  })

  it('内容不变时快照是同一个对象；占用推来同样的值后仍是同一个对象', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    const first = f.tray.getSnapshot()
    expect(f.tray.getSnapshot()).toBe(first)
    await f.pushBusy({ ...CALCULATOR })
    expect(f.tray.getSnapshot()).toBe(first)
  })

  it('占用流以别的错误结束：记警告，回到「没有进行中的操控」，不留能点的「停止使用」', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    f.host.busy()!.fail('internal')
    await flush()
    expect(f.warn).toHaveBeenCalled()
    expect(f.section().items).toEqual([])
    expect(f.section().emptyLabel).toBe('没有进行中的操控')
  })

  it('不认得的项 id：什么也不做，不抛错', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    expect(() => f.tray.select('nope')).not.toThrow()
    expect(() => f.tray.select('')).not.toThrow()
    await flush()
    expect(f.host.remote.stop).not.toHaveBeenCalled()
  })

  it('dispose：停掉占用与卡片的订阅，退订文案；之后点「停止使用」不再生效，重复调用不出错', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    await vi.waitFor(() => {
      expect(f.host.views('s1').length).toBeGreaterThan(0)
    })
    const stopId = f.action('停止使用').id

    f.tray.dispose()
    await flush()
    expect(f.host.busyStreams.every((stream) => stream.cancelled), '占用流要停掉').toBe(true)
    expect(f.reconnecting.opened.every((stream) => stream.disposed), '经 $stream 开的流要停掉').toBe(true)
    expect(f.host.viewStreams.every((stream) => stream.cancelled), '卡片流要停掉').toBe(true)
    expect(f.messages.listeners(), '退订文案').toBe(0)

    f.tray.select(stopId)
    await flush()
    expect(f.host.remote.stop).not.toHaveBeenCalled()
    expect(() => f.tray.dispose()).not.toThrow()
  })
})

describe('点了「停止使用」不等宿主', () => {
  it('点「停止使用」：不等占用推 null，子菜单立刻回到「没有进行中的操控」，图标去掉，不再算进行中', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    let settle!: (result: RemoteResult<null>) => void
    f.host.remote.stop.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)))

    f.tray.select(f.action('停止使用').id)
    await flush()

    expect(f.section().items).toEqual([])
    expect(f.section().icons).toEqual([])
    expect(f.section().active ?? false).toBe(false)
    expect(f.changed, '要通知托盘重新同步').toHaveBeenCalled()
    settle({ ok: true, value: null })
    await flush()
    expect(f.section().items).toEqual([])
  })

  it('停止失败：回到正在操控的样子，「停止使用」又能点', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    f.host.remote.stop.mockResolvedValueOnce({ ok: false, error: { code: 'disconnected', message: 'disconnected' } as never })

    f.tray.select(f.action('停止使用').id)
    await flush()

    expect(f.shape()).toEqual(['停止使用 计算器', '会话:s1'])
    expect(f.section().active).toBe(true)
  })

  it('占用先推来 null、stop 的结果后到：同一对话下一轮再用电脑时照常显示「停止使用」，算进行中', async () => {
    const f = setup()
    await f.pushBusy(CALCULATOR)
    let settle!: (result: RemoteResult<null>) => void
    f.host.remote.stop.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)))
    f.tray.select(f.action('停止使用').id)
    await flush()

    // 宿主的停止同步释放了占用，轮询先把 null 推来，stop 的应答随后才到
    await f.pushBusy(null)
    settle({ ok: true, value: null })
    await flush()
    expect(f.section().items).toEqual([])

    await f.pushBusy(CALCULATOR)
    expect(f.shape()).toEqual(['停止使用 计算器', '会话:s1'])
    expect(f.section().active).toBe(true)
  })
})

describe('进行中的标记（托盘图标上的圆点）', () => {
  it('有对话在用电脑时这一块算进行中；没有时不算', async () => {
    const f = setup()
    await flush()
    expect(f.section().active ?? false).toBe(false)

    await f.pushBusy(CALCULATOR)
    expect(f.section().active).toBe(true)

    await f.pushBusy(null)
    expect(f.section().active ?? false).toBe(false)
  })
})

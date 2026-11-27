// @vitest-environment jsdom
/**
 * 画中画：电脑操控这一路的画面源（界面一半，`createComputerUseViewSource`）。
 *
 * 用假 remote（`views` / `frames` 流、`focusWindow`）与 `VideoDecoder` 替身驱动（jsdom 里没有 WebCodecs）。
 *
 * 场景「agent 本轮第一次操控某个应用」（卡片、画面、光标）、「点画中画的画面」、「目标窗口最小化」
 * （保留最后一帧）、「小程序没有屏幕录制权限，或取流失败」（经 `onPicture` 交 null，不报错；挂上之后、画出第一帧之前不交画面），第四节「取流」（只在 `mount`
 * 时取流，调返回的函数就停）与第五节「渲染进程」；失败路径按第六节覆盖重复 `mount` / 重复停止。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentViewCard } from '@ftai/plugin-sdk/features'
import type { RemoteResult, RemoteStream } from '@ftai/plugin-sdk/remote'
import type {
  ComputerUseFocusWindowParams,
  ComputerUseFrameItem,
  ComputerUseFramesParams,
  ComputerUseViewCard,
  ComputerUseViewsParams,
} from '../../src/client/host-types.ts'
import {
  VIEW_FPS,
  VIEW_MAX_EDGE,
  createComputerUseViewSource,
  type ViewDecoder,
  type ViewFrame,
} from '../../src/client/view-source.ts'

// ── 假的宿主流 ───────────────────────────────────────────────────────────────

/** 一次打开的流：测试往里推条目、让它正常结束或出错；记下它有没有被取消（中止 signal 或 dispose）。 */
class FakeStream<T> implements RemoteStream<T> {
  private queue: { item?: T; end?: true; error?: unknown }[] = []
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
  end() {
    this.queue.push({ end: true })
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
      if (next.end) return
      if (next.error) throw next.error
      yield next.item as T
    }
  }
}

function fakeRemote() {
  const views: FakeStream<ComputerUseViewCard[]>[] = []
  const frames: FakeStream<ComputerUseFrameItem>[] = []
  const focus: ComputerUseFocusWindowParams[] = []
  let focusResult: RemoteResult<null> = { ok: true, value: null }
  const remote = {
    views(params: ComputerUseViewsParams, signal?: AbortSignal) {
      const stream = new FakeStream<ComputerUseViewCard[]>(params, signal)
      views.push(stream)
      return stream
    },
    frames(params: ComputerUseFramesParams, signal?: AbortSignal) {
      const stream = new FakeStream<ComputerUseFrameItem>(params, signal)
      frames.push(stream)
      return stream
    },
    async focusWindow(params: ComputerUseFocusWindowParams) {
      focus.push(params)
      return focusResult
    },
  }
  return {
    remote,
    views,
    frames,
    focus,
    failFocus() {
      focusResult = { ok: false, error: { code: 'unknown_window', message: 'gone', details: {} } as never }
    },
  }
}

// ── VideoDecoder 替身与画布 ──────────────────────────────────────────────────

interface FakeDecoder extends ViewDecoder {
  configured: Parameters<ViewDecoder['configure']>[0][]
  decoded: Parameters<ViewDecoder['decode']>[0][]
  closed: number
  /** 模拟解码出一帧。 */
  emit(): FakeFrame
  /** 模拟解码出错。 */
  crash(error?: unknown): void
}

interface FakeFrame extends ViewFrame {
  closed: boolean
}

function fakeDecoders() {
  const decoders: FakeDecoder[] = []
  const createDecoder = vi.fn((init: { output(frame: ViewFrame): void; error(error: unknown): void }) => {
    const decoder: FakeDecoder = {
      configured: [],
      decoded: [],
      closed: 0,
      configure(config) {
        this.configured.push(config)
      },
      decode(chunk) {
        this.decoded.push(chunk)
      },
      close() {
        this.closed++
      },
      emit() {
        const frame: FakeFrame = {
          displayWidth: 800,
          displayHeight: 600,
          closed: false,
          close() {
            this.closed = true
          },
        }
        init.output(frame)
        return frame
      },
      crash(error = new Error('decode failed')) {
        init.error(error)
      },
    }
    decoders.push(decoder)
    return decoder
  })
  return { decoders, createDecoder }
}

const drawImage = vi.fn()
beforeEach(() => {
  drawImage.mockReset()
  // jsdom 没有画布实现：给一个只记 drawImage 的 2d 上下文。
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ({ drawImage, clearRect: vi.fn() }) as unknown as CanvasRenderingContext2D,
  )
})
afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

/** 排空几轮微任务：流的推送要过几跳 Promise。 */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const CARD: ComputerUseViewCard = {
  windowId: 11,
  bundleId: 'com.apple.TextEdit',
  label: '文本编辑',
  icon: 'data:image/png;base64,AAAA',
  aspect: 800 / 600,
  activeAt: 1_700_000_000_000,
  done: false,
  cursor: { x: 0.5, y: 0.25, pulse: 1 },
}

/** 与真实小程序一致的解码配置：固定出 Annex B（关键帧前带 SPS/PPS），没有 `description`。 */
const CONFIG: ComputerUseFrameItem = {
  kind: 'config',
  codec: 'avc1.640032',
  width: 800,
  height: 600,
}

function frameItem(n: number): ComputerUseFrameItem {
  // base64 的 "frame0"、"frame1"……
  return { kind: 'frame', data: btoa(`frame${n}`), key: n === 0, ts: n * 33_333 }
}

function setup() {
  const host = fakeRemote()
  const { decoders, createDecoder } = fakeDecoders()
  const warn = vi.fn()
  const source = createComputerUseViewSource({ remote: host.remote, createDecoder, warn })
  /** 订阅一个会话，交回每次推来的卡片组。 */
  function watch(sessionId = 's') {
    const pushes: (readonly AgentViewCard[])[] = []
    const stop = source.watch(sessionId, (cards) => pushes.push(cards))
    return { pushes, stop, latest: () => pushes.at(-1) ?? [] }
  }
  /** 宿主推一组卡片，交回画面源换出来的那张。 */
  async function pushCards(cards: ComputerUseViewCard[], index = host.views.length - 1) {
    host.views[index]!.push(cards)
    await settle()
  }
  return { host, decoders, warn, source, watch, pushCards }
}

/**
 * 卡片挂进一个新容器，交回容器、停止函数，以及这一路经 `onPicture` 交出的画面：`reports` 是每次交的，
 * `shown()` 是此刻有没有画面（最近一次交的不是 null；交出的必须是容器里的那块画布）。
 */
function mountCard(card: AgentViewCard) {
  const container = document.createElement('div')
  document.body.append(container)
  const reports: (HTMLVideoElement | HTMLCanvasElement | null)[] = []
  const stop = card.mount(container, (picture) => reports.push(picture))
  const shown = () => {
    const picture = reports.at(-1) ?? null
    if (picture) expect(picture, '交出的是容器里的画布').toBe(container.querySelector('canvas'))
    return picture !== null
  }
  return { container, stop, reports, shown }
}

const bytes = (data: Uint8Array) => new TextDecoder().decode(data)

// ── 卡片 ─────────────────────────────────────────────────────────────────────

describe('卡片', () => {
  it('订阅时先同步推一次空数组，订阅宿主这个会话的卡片', () => {
    const { host, watch } = setup()
    const { pushes } = watch('s')

    expect(pushes, '画面源的约定：订阅时先同步推当前整组').toEqual([[]])
    expect(host.views).toHaveLength(1)
    expect(host.views[0]!.params).toEqual({ sessionId: 's' })
  })

  it('宿主推来的卡片换成画中画的卡片：id 是窗口号，其余字段原样，画面可用', async () => {
    const { watch, pushCards } = setup()
    const watched = watch('s')

    await pushCards([CARD])

    const [card] = watched.latest()
    expect(card).toMatchObject({
      id: '11',
      label: '文本编辑',
      icon: 'data:image/png;base64,AAAA',
      aspect: 800 / 600,
      activeAt: 1_700_000_000_000,
      done: false,
      cursor: { x: 0.5, y: 0.25, pulse: 1 },
    })
    expect(typeof card!.mount).toBe('function')
    expect(typeof card!.focus).toBe('function')
  })

  it('本轮结束：卡片变完成、光标为空，原样转给核心', async () => {
    const { watch, pushCards } = setup()
    const watched = watch('s')

    await pushCards([CARD])
    await pushCards([{ ...CARD, done: true, cursor: null }])

    expect(watched.latest()[0]).toMatchObject({ id: '11', done: true, cursor: null })
  })

  it('窗口关掉：宿主撤掉那张卡片，画中画里随之没有', async () => {
    const { watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD, { ...CARD, windowId: 12, label: '打开' }])
    expect(watched.latest().map((card) => card.id)).toEqual(['11', '12'])

    await pushCards([CARD])

    expect(watched.latest().map((card) => card.id)).toEqual(['11'])
  })

  it('取消订阅就停掉宿主的卡片流，之后的推送不再转给核心', async () => {
    const { host, watch } = setup()
    const watched = watch('s')

    watched.stop()
    await settle()

    expect(host.views[0]!.cancelled).toBe(true)
    const before = watched.pushes.length
    host.views[0]!.push([CARD])
    await settle()
    expect(watched.pushes.length).toBe(before)
  })

  it('点画面：调宿主的 focusWindow，带会话与窗口号', async () => {
    const { host, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])

    watched.latest()[0]!.focus()
    await settle()

    expect(host.focus).toEqual([{ sessionId: 's', windowId: 11 }])
  })

  it('切前台失败只记警告，不抛错', async () => {
    const { host, warn, watch, pushCards } = setup()
    host.failFocus()
    const watched = watch('s')
    await pushCards([CARD])

    expect(() => watched.latest()[0]!.focus()).not.toThrow()
    await settle()

    expect(warn).toHaveBeenCalled()
  })
})

// ── 取流与解码 ───────────────────────────────────────────────────────────────

describe('取流', () => {
  it('挂上才取流：按长边 800、30 帧向宿主要这个窗口的画面，在容器里放一块画布', async () => {
    const { host, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    expect(host.frames, '没挂上之前不取流').toHaveLength(0)

    const { container } = mountCard(watched.latest()[0]!)

    expect(VIEW_MAX_EDGE).toBe(800)
    expect(VIEW_FPS).toBe(30)
    expect(host.frames).toHaveLength(1)
    expect(host.frames[0]!.params).toEqual({ sessionId: 's', windowId: 11, maxEdge: 800, fps: 30 })
    expect(container.querySelectorAll('canvas')).toHaveLength(1)
  })

  it('第一条配置解码器，之后每条一帧解成字节交给解码器，解出的帧画到画布上并关掉', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { container } = mountCard(watched.latest()[0]!)

    host.frames[0]!.push(CONFIG)
    host.frames[0]!.push(frameItem(0))
    host.frames[0]!.push(frameItem(1))
    await settle()

    expect(decoders).toHaveLength(1)
    const decoder = decoders[0]!
    expect(decoder.configured).toHaveLength(1)
    const config = decoder.configured[0]!
    expect(config).toMatchObject({ codec: 'avc1.640032', codedWidth: 800, codedHeight: 600 })
    expect(config, '配置里没有 description：按 Annex B 配解码器，不给 avcC').not.toHaveProperty('description')
    expect(decoder.decoded.map((chunk) => [chunk.type, chunk.timestamp, bytes(chunk.data)])).toEqual([
      ['key', 0, 'frame0'],
      ['delta', 33_333, 'frame1'],
    ])

    const canvas = container.querySelector('canvas')!
    expect([canvas.width, canvas.height]).toEqual([800, 600])
    const frame = decoder.emit()
    expect(drawImage).toHaveBeenCalledTimes(1)
    expect(drawImage.mock.calls[0]![0]).toBe(frame)
    expect(frame.closed, '画完要关掉帧，释放显存').toBe(true)
  })

  it('兼容：配置带 description（AVCC 码流）时转成字节交给解码器', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    mountCard(watched.latest()[0]!)

    // base64 的 "\x01\x64\x00\x28"
    host.frames[0]!.push({ ...CONFIG, description: 'AWQAKA==' } as ComputerUseFrameItem)
    host.frames[0]!.push(frameItem(0))
    await settle()

    const config = decoders[0]!.configured[0]!
    expect(config).toMatchObject({ codec: 'avc1.640032', codedWidth: 800, codedHeight: 600 })
    expect([...config.description!]).toEqual([0x01, 0x64, 0x00, 0x28])
    expect(decoders[0]!.decoded.map((chunk) => bytes(chunk.data))).toEqual(['frame0'])
  })

  it('停止：中止宿主的帧推送、关掉解码器、移走画布；重复停止不出错', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { container, stop } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    await settle()

    stop()
    await settle()

    expect(host.frames[0]!.cancelled).toBe(true)
    expect(decoders[0]!.closed).toBe(1)
    expect(container.querySelector('canvas')).toBeNull()
    expect(() => stop()).not.toThrow()
    expect(decoders[0]!.closed, '只关一次').toBe(1)
  })

  it('停止之后宿主迟到的帧不再交给解码器', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { stop } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    await settle()
    stop()

    host.frames[0]!.push(frameItem(0))
    await settle()

    expect(decoders[0]!.decoded).toHaveLength(0)
  })

  it('同一张卡片挂两次：各取一路，停掉一路不影响另一路', async () => {
    const { host, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const card = watched.latest()[0]!

    const first = mountCard(card)
    const second = mountCard(card)
    expect(host.frames).toHaveLength(2)

    first.stop()
    await settle()

    expect(host.frames[0]!.cancelled).toBe(true)
    expect(host.frames[1]!.cancelled).toBe(false)
    expect(second.container.querySelector('canvas')).not.toBeNull()
    second.stop()
  })

  it('帧推送正常结束（窗口关掉）：不算失败，画布留着最后一帧', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { container, shown } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    host.frames[0]!.push(frameItem(0))
    await settle()
    decoders[0]!.emit()

    host.frames[0]!.end()
    await settle()

    expect(shown()).toBe(true)
    expect(container.querySelector('canvas'), '最后一帧留在画布上').not.toBeNull()
  })

  it('窗口最小化时宿主不再推帧：画布停在最后一帧，不报错', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { container, shown } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    host.frames[0]!.push(frameItem(0))
    await settle()
    decoders[0]!.emit()

    // 一段时间没有新帧。
    await settle()

    expect(shown()).toBe(true)
    expect(container.querySelector('canvas')).not.toBeNull()
    expect(drawImage).toHaveBeenCalledTimes(1)
  })
})

describe('取流中窗口改尺寸', () => {
  it('帧之间又来一条解码配置：按新尺寸重新配置解码器、画布跟着改尺寸，之后的帧照常解', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { container, reports } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    host.frames[0]!.push(frameItem(0))
    await settle()
    decoders[0]!.emit()

    host.frames[0]!.push({ ...CONFIG, width: 480, height: 800 } as ComputerUseFrameItem)
    host.frames[0]!.push(frameItem(1))
    await settle()

    const configured = decoders.flatMap((decoder) => decoder.configured)
    expect(configured.map((config) => [config.codedWidth, config.codedHeight])).toEqual([
      [800, 600],
      [480, 800],
    ])
    const canvas = container.querySelector('canvas')!
    expect([canvas.width, canvas.height]).toEqual([480, 800])
    const decoded = decoders.flatMap((decoder) => decoder.decoded)
    expect(decoded.map((chunk) => bytes(chunk.data))).toEqual(['frame0', 'frame1'])
    expect(reports, '画出过第一帧，改尺寸不再报').toEqual([canvas])
  })
})

// ── 取流失败：算没画面 ───────────────────────────────────────────────────────────────

describe('进入完成效果后停止取流', () => {
  it('卡片变成完成态：帧推送取消、解码器关掉，画布留着最后一帧；点它照样切前台', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { container, reports } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    host.frames[0]!.push(frameItem(0))
    await settle()
    decoders[0]!.emit()
    expect(drawImage).toHaveBeenCalledTimes(1)

    await pushCards([{ ...CARD, done: true, cursor: null }])

    expect(host.frames[0]!.cancelled, '一进完成效果，帧推送就取消').toBe(true)
    expect(decoders[0]!.closed, '解码器随之关掉').toBe(1)
    expect(container.querySelectorAll('canvas'), '画面保留最后一帧').toHaveLength(1)
    expect(host.frames, '完成态期间不再开新的帧推送').toHaveLength(1)
    expect(reports, '停流不再报：画布上还是最后一帧').toEqual([container.querySelector('canvas')])

    watched.latest()[0]!.focus()
    await settle()
    expect(host.focus).toEqual([{ sessionId: 's', windowId: 11 }])
  })

  it('完成效果期间下一轮又操控了同一个窗口：回到进行中、重新开一路，旧的那路不再开着', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { container } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    await settle()
    await pushCards([{ ...CARD, done: true, cursor: null }])

    await pushCards([{ ...CARD, activeAt: CARD.activeAt + 1_000, done: false }])

    expect(host.frames, '重新开一路帧推送').toHaveLength(2)
    expect(host.frames[0]!.cancelled).toBe(true)
    expect(host.frames[1]!.cancelled).toBe(false)
    expect(host.frames[1]!.params).toEqual({ sessionId: 's', windowId: 11, maxEdge: 800, fps: 30 })
    host.frames[1]!.push(CONFIG)
    host.frames[1]!.push(frameItem(0))
    await settle()
    const live = decoders.filter((decoder) => decoder.closed === 0)
    expect(live, '只留一个解码器').toHaveLength(1)
    expect(live[0]!.decoded.map((chunk) => bytes(chunk.data))).toEqual(['frame0'])
    expect(container.querySelectorAll('canvas'), '画布只有一块').toHaveLength(1)
  })

  it('完成态下停止（卡片退场）：画布移走，不重复关解码器、不出错', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { container, stop } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    await settle()
    await pushCards([{ ...CARD, done: true, cursor: null }])

    expect(() => stop()).not.toThrow()

    expect(container.querySelector('canvas')).toBeNull()
    expect(decoders.every((decoder) => decoder.closed <= 1)).toBe(true)
    expect(host.frames.every((frames) => frames.cancelled)).toBe(true)
  })
})

describe('取流失败：算没画面', () => {
  it('帧推送报错（没有屏幕录制权限）：已经画出的画面交 null，不抛错', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { shown } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    host.frames[0]!.push(frameItem(0))
    await settle()
    decoders[0]!.emit()
    expect(shown(), '前提：画出过第一帧').toBe(true)

    host.frames[0]!.fail('view_unavailable')
    await settle()

    expect(shown()).toBe(false)
  })

  it('解码出错：交 null，不抛错', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { reports } = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    await settle()

    expect(() => decoders[0]!.crash()).not.toThrow()
    await settle()

    expect(reports).toEqual([null])
  })

  it('解码器配置时就抛错（浏览器不支持这个编解码器）：同样只是算没画面', async () => {
    const host = fakeRemote()
    const createDecoder = vi.fn(() => ({
      configure() {
        throw new Error('NotSupportedError')
      },
      decode() {},
      close() {},
    }))
    const source = createComputerUseViewSource({ remote: host.remote, createDecoder, warn: vi.fn() })
    const pushes: (readonly AgentViewCard[])[] = []
    source.watch('s', (cards) => pushes.push(cards))
    host.views[0]!.push([CARD])
    await settle()
    const { reports } = mountCard(pushes.at(-1)![0]!)

    host.frames[0]!.push(CONFIG)
    await settle()

    expect(reports).toEqual([null])
  })

  it('失败之后宿主重推卡片：这一路不重开、不再报画面', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const { reports } = mountCard(watched.latest()[0]!)
    host.frames[0]!.fail('view_unavailable')
    await settle()

    await pushCards([{ ...CARD, activeAt: CARD.activeAt + 1 }])
    decoders[0]!.emit()
    await settle()

    expect(host.frames, '要再挂一次才重开').toHaveLength(1)
    expect(reports).toEqual([null])
  })

  it('再挂一次、画出第一帧后恢复成可用（只拿到解码配置还不算）', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const first = mountCard(watched.latest()[0]!)
    host.frames[0]!.fail('view_unavailable')
    await settle()
    first.stop()

    const second = mountCard(watched.latest()[0]!)
    host.frames[1]!.push(CONFIG)
    host.frames[1]!.push(frameItem(0))
    await settle()
    expect(second.shown(), '还没画出来').toBe(false)

    decoders.at(-1)!.emit()
    await settle()
    expect(second.shown()).toBe(true)
  })
})

// ── 画出第一帧之前算没画面 ────────────────────────────
// 画中画按 `onPicture` 交的决定画不画这张卡片：挂上时算没有画面，画出第一帧才交出画布。

describe('画出第一帧之前算没画面', () => {
  it('挂上时不交画面；只来了解码配置、帧送进了解码器也不交；第一帧画上画布后交出这块画布', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])

    const { reports, shown } = mountCard(watched.latest()[0]!)
    expect(reports, '挂上时不用报：画中画默认没有画面').toEqual([])

    host.frames[0]!.push(CONFIG)
    host.frames[0]!.push(frameItem(0))
    await settle()
    expect(shown()).toBe(false)

    decoders[0]!.emit()
    await settle()
    expect(shown()).toBe(true)
    expect(reports, '只交一次').toHaveLength(1)
  })

  it('完成态时挂上（不取流，画布是空的）：一直不交画面，画中画显示它自己留下的那一帧', async () => {
    const { host, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([{ ...CARD, done: true, cursor: null }])

    const { reports } = mountCard(watched.latest()[0]!)
    await settle()

    expect(host.frames, '完成态不取流').toHaveLength(0)
    expect(reports).toEqual([])
  })

  it('已经停掉的那一路迟到的帧，不算新挂上的那一路画出了第一帧', async () => {
    const { host, decoders, watch, pushCards } = setup()
    const watched = watch('s')
    await pushCards([CARD])
    const first = mountCard(watched.latest()[0]!)
    host.frames[0]!.push(CONFIG)
    await settle()
    first.stop()

    const second = mountCard(watched.latest()[0]!)
    decoders[0]!.emit()
    await settle()

    expect(first.reports, '停掉的那一路不再报').toEqual([])
    expect(second.reports, '旧的那一路的帧不算新的一路的').toEqual([])
  })
})

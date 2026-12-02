// @vitest-environment jsdom
/**
 * 画中画：电脑操控这一路的画面源（界面一半，`createComputerUseViewSource`）。
 *
 * 用假 remote（`views` / `frames` 流、`focusWindow`）与 `VideoDecoder` 替身驱动（jsdom 里没有 WebCodecs）。
 *
 * 只核对订阅时同步推一次当前整组、并向宿主订阅这个会话的卡片。
 */
import { describe, expect, it, vi } from 'vitest'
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

// ── VideoDecoder 替身 ────────────────────────────────────────────────────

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
  return { host, decoders, warn, source, watch }
}

// ── 卡片 ─────────────────────────────────────────────────────────────────────

describe('卡片', () => {
  it('订阅时先同步推一次空数组，订阅宿主这个会话的卡片', () => {
    const { host, watch } = setup()
    const { pushes } = watch('s')

    expect(pushes, '画面源的约定：订阅时先同步推当前整组').toEqual([[]])
    expect(host.views).toHaveLength(1)
    expect(host.views[0]!.params).toEqual({ sessionId: 's' })
  })
})

/**
 * 主进程 Chrome 动作层的画中画预览（`ChromeAgentController.preview`）。
 *
 * 补截不改变模型的坐标参照：视口没变时照常按模型自己那张截图换算，不因补截报「要先重截」，
 * 也不悄悄换成补截那张的尺寸；没有参照、或视口已经变了，补截也不能顶替模型的截图。
 * 本轮没对这个标签发过调试命令、或这一轮已经结束，主进程拒绝预览（preview_unavailable）；预览途中这一轮结束的，
 * 不论那条截图命令随后失败回来还是照常成功返回，都同样拒绝，不交回这一帧。
 *
 * 端口是一个按调试命令回结果的轻量替身，照 Chrome 的规则出图：截图的像素 = clip 宽高 × scale × 设备像素比，
 * 按请求的格式给出只有文件头的 JPEG 或 PNG。断言只看控制器交回的动作结果、帧与错误码，不看端口收到了哪些命令。
 * 点击、按键之后控制器要等一小段「是否引起跳转」，用假定时器推过去。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExternalBrowserError } from '@shared/browser/external/protocol'
import { ChromeAgentController, type ChromeDebugChannel } from '../apps/electron/main/browser/external/chrome-agent-controller'

const TAB = 'external:instance-a:42'
const OTHER_TAB = 'external:instance-a:43'
const CONVERSATION = 'c1'
const TARGET = { conversationId: CONVERSATION, title: '对话', tabId: TAB }

/** 只有文件头的图片：JPEG 带 SOF0（高、宽），PNG 带 IHDR（宽、高），够读出尺寸。 */
function imageBytes(format: unknown, width: number, height: number): Buffer {
  if (format === 'jpeg') {
    return Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff,
      0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
    ])
  }
  const size = Buffer.alloc(8)
  size.writeUInt32BE(width, 0)
  size.writeUInt32BE(height, 4)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]),
    size, Buffer.from([8, 2, 0, 0, 0, 0, 0, 0, 0]),
  ])
}

/** dataUrl 里 JPEG 的宽高；不是 JPEG（前缀或文件头不对）时返回 null。 */
function jpegSize(dataUrl: string): { width: number; height: number } | null {
  const prefix = 'data:image/jpeg;base64,'
  if (!dataUrl.startsWith(prefix)) return null
  const bytes = Buffer.from(dataUrl.slice(prefix.length), 'base64')
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  for (let at = 2; at + 9 < bytes.length; at++) {
    if (bytes[at] === 0xff && bytes[at + 1] >= 0xc0 && bytes[at + 1] <= 0xc2) {
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) }
    }
  }
  return null
}

/** 轻量端口：视口与设备像素比可在用例中途改（模拟用户改了窗口大小）。 */
function fakePort() {
  const page = { viewport: { width: 1280, height: 800 }, devicePixelRatio: 2 }
  const channel: ChromeDebugChannel = {
    async debuggerSend(raw: unknown) {
      const { method, params = {} } = raw as { method: string; params?: Record<string, any> }
      const { width, height } = page.viewport
      switch (method) {
        case 'Page.getLayoutMetrics':
          return { cssVisualViewport: { clientWidth: width, clientHeight: height, pageX: 0, pageY: 0 }, cssContentSize: { width, height: height * 3 } }
        case 'Runtime.evaluate':
          return { result: { value: page.devicePixelRatio } }
        case 'Page.captureScreenshot': {
          const clip = params.clip ?? { width, height, scale: 1 }
          const scale = typeof clip.scale === 'number' ? clip.scale : 1
          const imageWidth = Math.round(clip.width * scale * page.devicePixelRatio)
          const imageHeight = Math.round(clip.height * scale * page.devicePixelRatio)
          return { data: imageBytes(params.format, imageWidth, imageHeight).toString('base64') }
        }
        default:
          return {}
      }
    },
    subscribeDebugger: () => () => {},
  }
  return { page, channel }
}

/**
 * 在端口外包一层：`hold()` 之后到达的截图命令挂起，直到 `fail(error)` 让它们以这个错误失败，
 * 或 `release()` 放行、让它们照原端口的结果成功返回（放行后不再挂起新的截图命令）；
 * `screenshotHeld` 在第一条截图命令挂起时兑现（事件驱动，不轮询）。其余命令照原端口回。
 */
function holdScreenshots(base: ChromeDebugChannel) {
  let holding = false
  const pending: { raw: unknown; resolve: (value: unknown) => void; reject: (error: unknown) => void }[] = []
  let arrived!: () => void
  const screenshotHeld = new Promise<void>((resolve) => { arrived = resolve })
  const channel: ChromeDebugChannel = {
    async debuggerSend(raw: unknown) {
      if (holding && (raw as { method?: string }).method === 'Page.captureScreenshot') {
        return await new Promise((resolve, reject) => { pending.push({ raw, resolve, reject }); arrived() })
      }
      return await base.debuggerSend(raw)
    },
    subscribeDebugger: listener => base.subscribeDebugger(listener),
  }
  return {
    channel,
    screenshotHeld,
    hold() { holding = true },
    fail(error: unknown) { for (const { reject } of pending.splice(0)) reject(error) },
    release() {
      holding = false
      for (const { raw, resolve, reject } of pending.splice(0)) base.debuggerSend(raw).then(resolve, reject)
    },
  }
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: any }
/** 等一个控制器调用结束：先挂上结果处理（免得拒绝时先报未处理），再把假定时器推完。 */
async function settled<T>(promise: Promise<T>): Promise<Settled<T>> {
  const outcome = promise.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  await vi.runAllTimersAsync()
  return await outcome
}
async function act(controller: ChromeAgentController, fields: Record<string, unknown>, target = TARGET) {
  const outcome = await settled(controller.act({ ...target, ...fields } as never))
  if (!outcome.ok) throw outcome.error
  return outcome.value as { ok: true; data: any } | { ok: false; error: { code: string } }
}
async function preview(controller: ChromeAgentController, tabId = TAB, conversationId = CONVERSATION) {
  return await settled(controller.preview(conversationId, tabId))
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('补截不改变模型的坐标参照', () => {
  it('视口没变：模型截图后补截一张，模型按自己那张截图的坐标照常点击，同一块区域截图前后结果一样', async () => {
    const { channel } = fakePort()
    const controller = new ChromeAgentController(channel)
    const shot = await act(controller, { kind: 'screenshot' })
    expect(shot.ok).toBe(true)
    const { width, height } = (shot as { data: { width: number; height: number } }).data
    const region = { x: 0, y: 0, width: Math.floor(width / 2), height: Math.floor(height / 2) }
    const regionBefore = await act(controller, { kind: 'screenshot', region })

    const frame = await preview(controller)
    expect(frame.ok, frame.ok ? '' : String(frame.error?.code ?? frame.error)).toBe(true)

    // 模型截图右下角的最后一个像素：补截那张若更小，这一点就在它的范围之外
    const click = await act(controller, { kind: 'click', x: width - 1, y: height - 1 })
    expect(click.ok, JSON.stringify(click)).toBe(true)
    const regionAfter = await act(controller, { kind: 'screenshot', region })
    expect(regionAfter).toEqual(regionBefore)
  })

  it('补截前用户改了视口：补截照常取新视口，模型按旧截图的坐标点击仍报要先重截', async () => {
    const { page, channel } = fakePort()
    const controller = new ChromeAgentController(channel)
    expect((await act(controller, { kind: 'screenshot' })).ok).toBe(true)
    page.viewport = { width: 1000, height: 800 }

    const frame = await preview(controller)
    expect(frame.ok, frame.ok ? '' : String(frame.error?.code ?? frame.error)).toBe(true)

    const click = await act(controller, { kind: 'click', x: 10, y: 10 })
    expect(click).toMatchObject({ ok: false, error: { code: 'screenshot_required' } })
  })

  it('本轮还没截过图：对标签动过之后补截一张，按坐标点击仍报要先重截', async () => {
    const { channel } = fakePort()
    const controller = new ChromeAgentController(channel)
    expect((await act(controller, { kind: 'press', key: 'Enter' })).ok).toBe(true)

    const frame = await preview(controller)
    expect(frame.ok, frame.ok ? '' : String(frame.error?.code ?? frame.error)).toBe(true)

    const click = await act(controller, { kind: 'click', x: 10, y: 10 })
    expect(click).toMatchObject({ ok: false, error: { code: 'screenshot_required' } })
  })
})

describe('本轮没对标签发过调试命令、或这一轮已经结束时，主进程拒绝预览', () => {
  it('从没对这个标签发过调试命令：报 preview_unavailable', async () => {
    const { channel } = fakePort()
    const controller = new ChromeAgentController(channel)
    const outcome = await preview(controller)
    expect(outcome.ok).toBe(false)
    expect((outcome as { error: unknown }).error).toMatchObject({ code: 'preview_unavailable' })
  })

  it('本轮动过的是别的标签、这个标签没动过：报 preview_unavailable；动过的那个标签可以预览', async () => {
    const { channel } = fakePort()
    const controller = new ChromeAgentController(channel)
    expect((await act(controller, { kind: 'press', key: 'Enter' })).ok).toBe(true)

    const other = await preview(controller, OTHER_TAB)
    expect(other.ok).toBe(false)
    expect((other as { error: unknown }).error).toMatchObject({ code: 'preview_unavailable' })
    const own = await preview(controller, TAB)
    expect(own.ok, own.ok ? '' : String(own.error?.code ?? own.error)).toBe(true)
  })

  it('这一轮结束（endTurn）之后：报 preview_unavailable；下一轮再动过这个标签又能预览', async () => {
    const { channel } = fakePort()
    const controller = new ChromeAgentController(channel)
    expect((await act(controller, { kind: 'press', key: 'Enter' })).ok).toBe(true)
    const during = await preview(controller)
    expect(during.ok, during.ok ? '' : String(during.error?.code ?? during.error)).toBe(true)

    controller.endTurn(CONVERSATION)
    const after = await preview(controller)
    expect(after.ok).toBe(false)
    expect((after as { error: unknown }).error).toMatchObject({ code: 'preview_unavailable' })

    expect((await act(controller, { kind: 'press', key: 'Enter' })).ok).toBe(true)
    const next = await preview(controller)
    expect(next.ok, next.ok ? '' : String(next.error?.code ?? next.error)).toBe(true)
  })

  it('预览途中这一轮结束、那条截图命令随后以 turn_stopped 失败：报 preview_unavailable，不是 turn_stopped', async () => {
    const port = holdScreenshots(fakePort().channel)
    const controller = new ChromeAgentController(port.channel)
    expect((await act(controller, { kind: 'press', key: 'Enter' })).ok).toBe(true)

    port.hold()
    // 先挂上结果处理，免得这一轮结束时预览先被拒绝、报未处理
    const outcome = controller.preview(CONVERSATION, TAB)
      .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
    await port.screenshotHeld

    controller.endTurn(CONVERSATION)
    port.fail(new ExternalBrowserError('turn_stopped'))
    await vi.runAllTimersAsync()
    const result = await outcome

    expect(result.ok).toBe(false)
    expect((result as { error: unknown }).error).toMatchObject({ code: 'preview_unavailable' })
  })

  it('预览途中这一轮结束、那条截图命令随后照常成功返回：报 preview_unavailable，不交回这一帧', async () => {
    const port = holdScreenshots(fakePort().channel)
    const controller = new ChromeAgentController(port.channel)
    expect((await act(controller, { kind: 'press', key: 'Enter' })).ok).toBe(true)

    port.hold()
    // 先挂上结果处理，免得这一轮结束时预览先被拒绝、报未处理
    const outcome = controller.preview(CONVERSATION, TAB)
      .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
    await port.screenshotHeld

    controller.endTurn(CONVERSATION)
    port.release()
    await vi.runAllTimersAsync()
    const result = await outcome

    expect(result.ok).toBe(false)
    expect((result as { error: unknown }).error).toMatchObject({ code: 'preview_unavailable' })
  })

  it('预览成功：交回的是 JPEG，宽高与图里的一致，宽高比是当前视口的', async () => {
    const { page, channel } = fakePort()
    const controller = new ChromeAgentController(channel)
    expect((await act(controller, { kind: 'press', key: 'Enter' })).ok).toBe(true)

    const outcome = await preview(controller)
    expect(outcome.ok, outcome.ok ? '' : String(outcome.error?.code ?? outcome.error)).toBe(true)
    const frame = (outcome as { value: { dataUrl: string; width: number; height: number } }).value
    expect(jpegSize(frame.dataUrl), 'dataUrl 应是 JPEG').toEqual({ width: frame.width, height: frame.height })
    // 宽高各自取整，比例允许 1 像素的取整差
    expect(Math.abs(frame.width / frame.height - page.viewport.width / page.viewport.height)).toBeLessThan(1 / Math.min(frame.width, frame.height) * 2)
  })
})

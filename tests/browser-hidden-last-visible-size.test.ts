// @vitest-environment jsdom
// 内置浏览器的标签不在侧栏里显示时（移出视口保活、为截图、为画中画取流），网页按「这个标签上次在侧栏里显示时的尺寸」排版，
// 从没在侧栏里显示过才按 1280×720（照 Codex：`lastVisibleBounds ?? {width:1280,height:720}`）。
// 这样点画中画展开侧栏、再收起，只有第一次展开时网页会按侧栏尺寸重排一次，之后来回切换比例不变；画中画的比例随之是侧栏的比例。
// 窗口放不下这个尺寸时等比缩到窗口里（与 1280×720 时同一规则）；整页截图撑大期间显示在侧栏里，不把撑大的尺寸记下。
// 侧栏尺寸要稳定一段时间才记：右栏收放时网页仍按侧栏排版、宽度一帧帧变化，动画中途的尺寸不能记。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { armedFallbackRect, browserEntryPlacement, hiddenEntrySize, VISIBLE_SIZE_SETTLE_MS } from '@/lib/browser/browser-entry-placement'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.restoreAllMocks() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
/** 等侧栏里的尺寸稳定到会被记下（真实计时）。 */
const settle = () => new Promise(resolve => setTimeout(resolve, VISIBLE_SIZE_SETTLE_MS + 60))

const VIEWPORT = { width: 1600, height: 900 }
const PANEL = { width: 365, height: 712 }

describe('落点（纯函数）：不在侧栏显示时按上次的侧栏尺寸', () => {
  it('给了上次的侧栏尺寸：移出视口保活时按它排版', () => {
    const place = browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: false, viewport: VIEWPORT, hiddenSize: PANEL })
    expect(place.mode).toBe('parked')
    expect({ width: place.rect.width, height: place.rect.height }).toEqual(PANEL)
  })
  it('给了上次的侧栏尺寸：为截图、取流留在窗口里时同样按它排版，仍放在窗口右下角只留 2×2', () => {
    const place = browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: true, viewport: VIEWPORT, hiddenSize: PANEL })
    expect(place).toStrictEqual({ mode: 'armed', rect: { left: VIEWPORT.width - 2, top: VIEWPORT.height - 2, ...PANEL } })
    expect(armedFallbackRect(VIEWPORT, PANEL)).toStrictEqual({ left: VIEWPORT.width - 2, top: VIEWPORT.height - 2, ...PANEL })
  })
  it('没给（从没在侧栏显示过）：照旧 1280×720', () => {
    const place = browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: false, viewport: VIEWPORT, hiddenSize: null })
    expect({ width: place.rect.width, height: place.rect.height }).toEqual({ width: 1280, height: 720 })
  })
  it('上次的尺寸比现在的窗口大：等比缩到窗口里放得下', () => {
    expect(hiddenEntrySize({ width: 1000, height: 600 }, { width: 1500, height: 900 })).toEqual({ width: 1000, height: 600 })
    expect(hiddenEntrySize({ width: 800, height: 900 }, { width: 1200, height: 900 })).toEqual({ width: 800, height: 600 })
    expect(hiddenEntrySize({ width: 1600, height: 500 }, PANEL)).toEqual({ width: 256, height: 500 })
  })
  it('上次的尺寸比窗口小：不放大', () => {
    expect(hiddenEntrySize(VIEWPORT, PANEL)).toEqual(PANEL)
  })
  it('在侧栏里显示时照旧按侧栏，整页截图撑大照旧按撑大的尺寸', () => {
    const host = { left: 1200, top: 60, width: 400, height: 800 }
    expect(browserEntryPlacement({ visible: true, hostRect: host, armedForCapture: false, viewport: VIEWPORT, hiddenSize: PANEL })).toStrictEqual({ mode: 'visible', rect: host })
    const shot = browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: true, viewport: VIEWPORT, hiddenSize: PANEL, captureSurface: { width: 800, height: 3000 } })
    expect({ width: shot.rect.width, height: shot.rect.height }).toEqual({ width: 800, height: 900 })
  })
})

describe('内置浏览器运行时：标签记住上次在侧栏里的尺寸', () => {
  /** 窗口 1600×900；测试夹具的侧栏宿主是 500×400。 */
  async function setup() {
    vi.stubGlobal('innerWidth', VIEWPORT.width); vi.stubGlobal('innerHeight', VIEWPORT.height)
    const f = await browserRuntimeFixture(cleanup)
    const openStream = vi.fn(async (_id: number): Promise<MediaStream | null> => ({ getTracks: () => [Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn() })] }) as unknown as MediaStream)
    ;(f.services.guest as { openStream?: typeof openStream }).openStream = openStream
    const opened = await f.open()
    opened.frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://proof.test/' }))
    const box = (frame: Element) => frame.parentElement as HTMLElement
    const size = (frame = opened.frame) => ({ width: parseFloat(box(frame).style.width), height: parseFloat(box(frame).style.height) })
    const left = (frame = opened.frame) => parseFloat(box(frame).style.left)
    const resizeHost = (width: number, height: number) => {
      f.host.getBoundingClientRect = () => ({ left: 200, top: 100, width, height, right: 200 + width, bottom: 100 + height, x: 200, y: 100, toJSON() {} })
      f.runtime.syncGeometry()
    }
    return { ...f, ...opened, size, left, resizeHost }
  }
  /** 像画中画核心一样订阅并挂上最前那张卡片的画面，返回最近一次推来的卡片。 */
  function watchView(f: Awaited<ReturnType<typeof setup>>) {
    let latest: readonly AgentViewCard[] = [], unmount: (() => void) | undefined
    cleanup.push(f.runtime.viewSource.watch('a', next => { latest = next; if (!unmount && next[0]) { unmount = () => {}; unmount = next[0].mount(document.createElement('div')) } }))
    cleanup.push(() => unmount?.())
    return () => latest
  }

  it('从没在侧栏里显示过：按 1280×720 排版', async () => {
    const f = await setup()
    expect(f.left()).toBeLessThan(0)
    expect(f.size()).toEqual({ width: 1280, height: 720 })
  })

  it('在侧栏里显示过之后收起：沿用侧栏的尺寸，不回到 1280×720', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    expect(f.size()).toEqual({ width: 500, height: 400 })
    await settle()
    f.runtime.showPanel('a', false)
    expect(f.left()).toBeLessThan(0)
    expect(f.size()).toEqual({ width: 500, height: 400 })
  })

  it('再次展开、收起：尺寸一直不变', async () => {
    const f = await setup()
    for (let i = 0; i < 3; i++) {
      f.runtime.select(f.target.tabId); expect(f.size()).toEqual({ width: 500, height: 400 }); await settle()
      f.runtime.showPanel('a', false); expect(f.size()).toEqual({ width: 500, height: 400 })
    }
  })

  it('显示着时侧栏被拉宽：收起后按拉宽后的尺寸', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    await settle()
    f.resizeHost(640, 480)
    expect(f.size()).toEqual({ width: 640, height: 480 })
    await settle()
    f.runtime.showPanel('a', false)
    expect(f.size()).toEqual({ width: 640, height: 480 })
  })

  it('画中画取流时按上次的侧栏尺寸、仍在窗口右下角只留 2×2，卡片的宽高比随之是侧栏的比例', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    await settle()
    f.runtime.showPanel('a', false)
    const cards = watchView(f)
    await flush()
    expect(f.left()).toBe(VIEWPORT.width - 2)
    expect(f.size()).toEqual({ width: 500, height: 400 })
    expect(cards()[0]!.aspect).toBeCloseTo(500 / 400, 5)
  })

  it('为截图留在窗口里时按上次的侧栏尺寸，主进程收到的 armed 尺寸也是它', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    await settle()
    f.runtime.showPanel('a', false)
    await f.backends.builtin.withTabArmedForCapture(f.target.tabId, async () => {
      expect(f.size()).toEqual({ width: 500, height: 400 })
      await f.backends.builtin.invoke({} as never, { tabId: f.target.tabId, webContentsId: f.target.webContentsId })
      expect(f.services.execution.invoke.mock.calls.at(-1)?.[1]).toMatchObject({ armed: { width: 500, height: 400 } })
    })
  })

  it('别的标签在侧栏里显示、侧栏被拉宽：不改这个标签记下的尺寸', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    await settle()
    f.runtime.showPanel('a', false)
    const other = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    f.runtime.select(other.id)
    f.resizeHost(700, 300)
    await settle()
    expect(f.size()).toEqual({ width: 500, height: 400 })
  })

  it('整页截图撑大期间正显示在侧栏里：不把撑大的尺寸记下', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    await settle()
    f.event({ type: 'agent-capture-surface', guestWebContentsId: f.target.webContentsId, size: { width: 1200, height: 5000 } })
    await settle()
    f.event({ type: 'agent-capture-surface', guestWebContentsId: f.target.webContentsId, size: null })
    f.runtime.showPanel('a', false)
    expect(f.size()).toEqual({ width: 500, height: 400 })
  })

  it('窗口缩小到放不下上次的尺寸：等比缩到窗口里', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    f.resizeHost(800, 600)
    await settle()
    f.runtime.showPanel('a', false)
    vi.stubGlobal('innerWidth', 600); vi.stubGlobal('innerHeight', 700)
    f.runtime.syncGeometry()
    expect(f.size()).toEqual({ width: 600, height: 450 })
  })

  it('收起动画中途（侧栏一帧帧变窄到 0）：只记收起前稳定的尺寸', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    await settle()
    for (const width of [240, 147, 86, 27, 15]) f.resizeHost(width, 400)
    f.runtime.showPanel('a', false)
    expect(f.left()).toBeLessThan(0)
    expect(f.size()).toEqual({ width: 500, height: 400 })
  })

  it('展开后还没稳定就收起：不记，照旧 1280×720', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    f.runtime.showPanel('a', false)
    await settle()
    expect(f.size()).toEqual({ width: 1280, height: 720 })
  })

  it('展开动画（侧栏一帧帧变宽）：记稳定之后的最终尺寸', async () => {
    const f = await setup()
    f.resizeHost(121, 400)
    f.runtime.select(f.target.tabId)
    for (const width of [316, 351, 362]) f.resizeHost(width, 400)
    f.resizeHost(365, 400)
    await settle()
    f.runtime.showPanel('a', false)
    expect(f.size()).toEqual({ width: 365, height: 400 })
  })
})

// @vitest-environment jsdom
// 标签不在侧栏里显示时（移出视口、为截图、为画中画取流），从没在侧栏里停稳过的网页按 1280×720 排版（停稳过的沿用上次的侧栏尺寸，
// 见 browser-hidden-last-visible-size.test.ts）；窗口放不下时取窗口里放得下的最大 16:9。在侧栏里显示时照旧按侧栏尺寸；整页截图撑大的规则不变。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserEntryPlacement, HIDDEN_ENTRY_SIZE, hiddenEntrySize, type BrowserEntryPlacementInput } from '@/lib/browser/browser-entry-placement'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
import { deferred } from './helpers/react-application'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.restoreAllMocks() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

describe('不在侧栏显示时的排版尺寸（纯函数）', () => {
  it.each([
    ['窗口比 1280×720 大', 1440, 900, 1280, 720],
    ['窗口正好 1280×720', 1280, 720, 1280, 720],
    ['大窗口不放大', 2560, 1440, 1280, 720],
    ['窗口 1000×700（宽度受限）', 1000, 700, 1000, 563],
    ['窗口 500×500（宽度受限）', 500, 500, 500, 281],
    ['窗口 1600×600（高度受限）', 1600, 600, 1067, 600],
    ['jsdom 默认窗口 1024×768', 1024, 768, 1024, 576],
  ])('%s：窗口 %d×%d → %d×%d', (_label, width, height, expectedWidth, expectedHeight) => {
    expect(HIDDEN_ENTRY_SIZE).toEqual({ width: 1280, height: 720 })
    const size = hiddenEntrySize({ width, height })
    expect(size).toEqual({ width: expectedWidth, height: expectedHeight })
    // 放得下：宽高都不超过窗口。
    expect(size.width).toBeLessThanOrEqual(width)
    expect(size.height).toBeLessThanOrEqual(height)
  })

  it('视口为 0×0 或任一边为 0 时回退到 1280×720，且宽高均 ≥ 1', () => {
    for (const viewport of [
      { width: 0, height: 0 },
      { width: 0, height: 700 },
      { width: 1000, height: 0 },
    ]) {
      const size = hiddenEntrySize(viewport)
      expect(size).toEqual({ width: 1280, height: 720 })
      expect(size.width).toBeGreaterThanOrEqual(1)
      expect(size.height).toBeGreaterThanOrEqual(1)
    }
  })
})

describe('webview 落点：三种不在侧栏显示的放法用同一个尺寸', () => {
  const VIEWPORT = { width: 1440, height: 900 }
  const HOST = { left: 1000, top: 60, width: 420, height: 800 }
  const input = (overrides: Partial<BrowserEntryPlacementInput> = {}): BrowserEntryPlacementInput => ({ visible: false, hostRect: HOST, armedForCapture: false, viewport: VIEWPORT, ...overrides })

  it('移出视口（parked）：按 1280×720 排版，不再沿用侧栏最后的尺寸；仍在视口外', () => {
    const placement = browserEntryPlacement(input())
    expect(placement.mode).toBe('parked')
    expect(placement.rect).toMatchObject({ width: 1280, height: 720 })
    expect(placement.rect.left + placement.rect.width).toBeLessThanOrEqual(0)
  })
  it('为截图（armed）：按 1280×720 排版，不再是半窗宽 × 整窗高；放在窗口右下角，只留 2 像素在窗口内', () => {
    const placement = browserEntryPlacement(input({ armedForCapture: true }))
    expect(placement.mode).toBe('armed')
    expect(placement.rect).toStrictEqual({ left: 1440 - 2, top: 900 - 2, width: 1280, height: 720 })
  })
  it('窗口小于 1280×720：parked 与 armed 都取窗口里放得下的最大 16:9', () => {
    const small = { width: 1000, height: 700 }
    expect(browserEntryPlacement(input({ viewport: small })).rect).toMatchObject({ width: 1000, height: 563 })
    expect(browserEntryPlacement(input({ viewport: small, armedForCapture: true })).rect).toStrictEqual({ left: 1000 - 2, top: 700 - 2, width: 1000, height: 563 })
  })
  it('在侧栏里显示：照旧按侧栏尺寸；整页截图撑大：规则不变', () => {
    // 与上面三条同在一条里：单看这两项现在就成立，这条要和新规则一起才算锁住（parked 也按新尺寸）。
    expect(browserEntryPlacement(input({ visible: true })).rect).toStrictEqual(HOST)
    // 整页截图撑大：尺寸规则不变（与窗口取小）；也放在窗口右下角。
    expect(browserEntryPlacement(input({ visible: true, armedForCapture: true, captureSurface: { width: 800, height: 3000 } })).rect).toStrictEqual({ left: 1440 - 2, top: 900 - 2, width: 800, height: 900 })
    expect(browserEntryPlacement(input()).rect).toMatchObject({ width: 1280, height: 720 })
  })
})

/**
 * 画中画实时取流时，Chromium 会把用户的鼠标指针画进画面，
 * 只要指针落在网页所占的那块窗口区域里。透明网页原先铺在窗口左上角 1280×720，几乎整个窗口都在这块里。
 * 挪到窗口右下角、只留 2×2 像素在窗口内，指针只有进这 2×2 才会被画进去；网页留在窗口里，截图与取流照常出画面。
 */
describe('透明留在窗口里的网页：窗口内只占右下角 2×2 像素', () => {
  /** 落点与窗口的交集。 */
  const overlap = (rect: { left: number; top: number; width: number; height: number }, viewport: { width: number; height: number }) => ({
    left: Math.max(rect.left, 0),
    top: Math.max(rect.top, 0),
    width: Math.min(rect.left + rect.width, viewport.width) - Math.max(rect.left, 0),
    height: Math.min(rect.top + rect.height, viewport.height) - Math.max(rect.top, 0),
  })

  it.each([
    ['窗口 1440×900', 1440, 900],
    ['窗口 1000×700（排版尺寸缩到 1000×563）', 1000, 700],
    ['窗口 500×500（排版尺寸缩到 500×281）', 500, 500],
    ['大窗口 2560×1440', 2560, 1440],
  ])('%s：为截图或取流挪进窗口时，与窗口的交集正好是右下角 2×2', (_label, width, height) => {
    const viewport = { width, height }
    const placement = browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: true, viewport })
    expect(placement.mode).toBe('armed')
    expect(overlap(placement.rect, viewport)).toStrictEqual({ left: width - 2, top: height - 2, width: 2, height: 2 })
    // 排版尺寸不受落点影响：网页不因为换了位置而重排。
    expect({ width: placement.rect.width, height: placement.rect.height }).toStrictEqual(hiddenEntrySize(viewport))
  })

  it.each([
    ['整页比窗口小（800×600）', { width: 800, height: 600 }, { width: 800, height: 600 }],
    ['整页又长又宽（2400×3000），尺寸与窗口取小', { width: 2400, height: 3000 }, { width: 1440, height: 900 }],
  ])('整页截图撑大，%s：与窗口的交集同样只有右下角 2×2', (_label, surface, expectedSize) => {
    const viewport = { width: 1440, height: 900 }
    const placement = browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: true, viewport, captureSurface: surface })
    expect(placement.mode).toBe('armed')
    expect(overlap(placement.rect, viewport)).toStrictEqual({ left: 1438, top: 898, width: 2, height: 2 })
    expect({ width: placement.rect.width, height: placement.rect.height }).toStrictEqual(expectedSize)
  })

  it('停在设置页、宿主几何在两屏之外时要截图：同样挪到右下角', () => {
    const viewport = { width: 1440, height: 900 }
    const placement = browserEntryPlacement({ visible: true, hostRect: { left: 1000 - 2 * 1440, top: 60, width: 420, height: 800 }, armedForCapture: true, viewport })
    expect(placement.mode).toBe('armed')
    expect(overlap(placement.rect, viewport)).toStrictEqual({ left: 1438, top: 898, width: 2, height: 2 })
  })

  it('标签正在侧栏里给用户看：照旧铺在侧栏里，不挪', () => {
    const viewport = { width: 1440, height: 900 }, host = { left: 1000, top: 60, width: 420, height: 800 }
    expect(browserEntryPlacement({ visible: true, hostRect: host, armedForCapture: true, viewport })).toStrictEqual({ mode: 'visible', rect: host })
  })
})

describe('内置浏览器运行时：webview 的实际落点', () => {
  /** 窗口 1600×900：没在侧栏里停稳过、不在侧栏显示时应按 1280×720。 */
  async function setup(viewport = { width: 1600, height: 900 }) {
    vi.stubGlobal('innerWidth', viewport.width); vi.stubGlobal('innerHeight', viewport.height)
    const f = await browserRuntimeFixture(cleanup)
    const openStream = vi.fn(async (_id: number): Promise<MediaStream | null> => ({ getTracks: () => [Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn() })] }) as unknown as MediaStream)
    ;(f.services.guest as { openStream?: typeof openStream }).openStream = openStream
    const { target, frame, backends } = await f.open()
    frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://proof.test/' }))
    const box = frame.parentElement as HTMLElement
    const size = () => ({ width: parseFloat(box.style.width), height: parseFloat(box.style.height) })
    const left = () => parseFloat(box.style.left)
    const top = () => parseFloat(box.style.top)
    return { ...f, target, frame, backends, box, size, left, top }
  }

  it('agent 开页后（侧栏收着、移出视口）：按 1280×720 排版', async () => {
    const f = await setup()
    expect(f.left()).toBeLessThan(0)
    expect(f.size()).toEqual({ width: 1280, height: 720 })
  })
  it('为截图挪进视口：同样 1280×720，主进程收到的 armed 尺寸也是 1280×720', async () => {
    const f = await setup(), capture = deferred<void>()
    const running = f.backends.builtin.withTabArmedForCapture(f.target.tabId, async () => {
      expect(f.left()).toBe(1600 - 2); expect(f.top()).toBe(900 - 2); expect(f.size()).toEqual({ width: 1280, height: 720 })
      await f.backends.builtin.invoke({} as never, { tabId: f.target.tabId, webContentsId: f.target.webContentsId })
      expect(f.services.execution.invoke.mock.calls.at(-1)?.[1]).toMatchObject({ armed: { width: 1280, height: 720 } })
      await capture.promise
    })
    capture.resolve(); await running
  })
  it('为画中画取流：同样 1280×720，卡片的宽高比是 16:9', async () => {
    const f = await setup()
    let latest: readonly AgentViewCard[] = [], unmount: (() => void) | undefined
    // 订阅者像画中画核心一样：拿到卡片就 mount（先占位，防自己重入）。
    cleanup.push(f.runtime.viewSource.watch('a', next => { latest = next; if (!unmount && next[0]) { unmount = () => {}; unmount = next[0].mount(document.createElement('div'), () => {}) } }))
    cleanup.push(() => unmount?.())
    await flush()
    // 取流时网页挪到窗口右下角，只留 2×2 像素在窗口内，用户的鼠标不会被画进画中画。
    expect(f.left()).toBe(1600 - 2)
    expect(f.top()).toBe(900 - 2)
    expect(f.size()).toEqual({ width: 1280, height: 720 })
    expect(latest[0]!.aspect).toBeCloseTo(16 / 9, 5)
  })
  it('在侧栏里刚显示、还没停稳就收起：不记侧栏的尺寸，仍是 1280×720', async () => {
    const f = await setup()
    f.runtime.select(f.target.tabId)
    expect(f.size()).toEqual({ width: 500, height: 400 })
    f.runtime.showPanel('a', false)
    expect(f.left()).toBeLessThan(0)
    expect(f.size()).toEqual({ width: 1280, height: 720 })
  })
  it('窗口小于 1280×720（1000×700）：取窗口里放得下的最大 16:9，即 1000×563', async () => {
    const f = await setup({ width: 1000, height: 700 })
    expect(f.size()).toEqual({ width: 1000, height: 563 })
    await f.backends.builtin.withTabArmedForCapture(f.target.tabId, async () => { expect(f.size()).toEqual({ width: 1000, height: 563 }) })
  })
})

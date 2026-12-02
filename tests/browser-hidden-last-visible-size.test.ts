// @vitest-environment jsdom
// 内置浏览器的标签不在侧栏里显示时（移出视口保活、为截图、为画中画取流），网页按「这个标签上次在侧栏里显示时的尺寸」排版，
// 从没在侧栏里显示过才按 1280×720（照 Codex：`lastVisibleBounds ?? {width:1280,height:720}`）。
// 这样点画中画展开侧栏、再收起，只有第一次展开时网页会按侧栏尺寸重排一次，之后来回切换比例不变；画中画的比例随之是侧栏的比例。
// 窗口放不下这个尺寸时等比缩到窗口里（与 1280×720 时同一规则）；整页截图撑大期间显示在侧栏里，不把撑大的尺寸记下。
// 侧栏尺寸要稳定一段时间才记：右栏收放时网页仍按侧栏排版、宽度一帧帧变化，动画中途的尺寸不能记。
import { describe, expect, it } from 'vitest'
import { armedFallbackRect, browserEntryPlacement, hiddenEntrySize } from '@/lib/browser/browser-entry-placement'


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

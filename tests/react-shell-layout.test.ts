import { expect, it, vi } from 'vitest'
import { createShellLayout } from '@/stores/react/shell-layout'
import { createWindowChrome, type WindowChromePort } from '@/stores/react/window-chrome'
import { channel, deferred } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

function layoutFixture(width: string | null = '420', open = true) {
  const preferences = { read: vi.fn(() => ({ width, open })), writeWidth: vi.fn(), writeOpen: vi.fn() }
  return { preferences, layout: createShellLayout(preferences) }
}

it('恢复存储宽度，窗口收窄与自动开合只改变渲染，不改写首选宽度或开合 cookie', () => {
  const { layout, preferences } = layoutFixture()
  expect(layout.width()).toBe(420)
  layout.measure(1600); layout.measure(600)
  expect(layout.width()).toBeLessThan(420)
  expect(layout.store.getState().preferredWidth).toBe(420)
  layout.setAutoOpen(false)
  expect(layout.store.getState()).toMatchObject({ open: false, autoCollapsed: true })
  layout.measure(1000); layout.setAutoOpen(true)
  expect(layout.store.getState()).toMatchObject({ open: true, autoCollapsed: false })
  expect(layout.width()).toBe(420)
  expect(preferences.writeWidth).not.toHaveBeenCalled(); expect(preferences.writeOpen).not.toHaveBeenCalled()
  layout.dispose()
})

it('测量尚未就绪、切无侧栏视图、改变内容需求都不污染偏好；用户手动收起不自动恢复', () => {
  const { layout, preferences } = layoutFixture('440')
  layout.measure(0); layout.measure(NaN)
  expect(layout.width()).toBe(440)
  layout.measure(1200); layout.configure(false); layout.toggle()
  expect(layout.store.getState().open).toBe(true)
  expect(preferences.writeOpen).not.toHaveBeenCalled()
  layout.configure(true)
  expect(layout.store.getState().open).toBe(true)
  layout.setOpen(false); layout.measure(2000)
  expect(layout.store.getState()).toMatchObject({ open: false, autoCollapsed: false, preferredWidth: 440 })
  expect(preferences.writeOpen.mock.calls).toEqual([[false]])
  expect(preferences.writeWidth).not.toHaveBeenCalled()
  layout.dispose()
})

it('显式展开在窄窗口里直接展开，写开合偏好', () => {
  const { layout, preferences } = layoutFixture('420', false)
  layout.measure(700); layout.setOpen(true)
  expect(layout.store.getState()).toMatchObject({ open: true, autoCollapsed: false })
  expect(preferences.writeOpen).toHaveBeenCalledWith(true)
  layout.dispose()
})

it('拖动只在结束时保存宽度；跨收起阈值还原手势前的首选值，重新展开仍是原宽度', () => {
  const { layout, preferences } = layoutFixture('360')
  layout.measure(1600)
  expect(layout.beginResize(100)).toBe(true)
  layout.resize(150)
  expect(layout.width()).toBe(410)
  expect(preferences.writeWidth).not.toHaveBeenCalled()
  layout.finishResize(); expect(preferences.writeWidth.mock.calls).toEqual([[410]])
  expect(layout.beginResize(100)).toBe(true)
  layout.resize(120); layout.resize(-300); layout.finishResize()
  expect(layout.store.getState()).toMatchObject({ open: false, preferredWidth: 410 })
  expect(preferences.writeWidth.mock.calls).toEqual([[410]])
  expect(preferences.writeOpen.mock.calls).toEqual([[false]])
  layout.toggle(); expect(layout.width()).toBe(410)
  layout.dispose()
})

it('自动收起可贴窗左缘窥视，手动收起不能窥视；销毁后的测量、拖动和操作不再修改状态', () => {
  const { layout } = layoutFixture()
  layout.measure(1200); layout.setAutoOpen(false); layout.peek(4)
  expect(layout.store.getState().peeking).toBe(true)
  layout.peek(900); expect(layout.store.getState().peeking).toBe(false)
  layout.setOpen(false); layout.peek(4); expect(layout.store.getState().peeking).toBe(false)
  layout.dispose()
  const state = layout.store.getState()
  layout.measure(1800); layout.toggle(); layout.setAutoOpen(true); layout.configure(true); layout.beginResize(0); layout.resize(100)
  expect(layout.store.getState()).toBe(state)
})

function windowFixture() {
  const events = { focus: channel<[boolean]>('focus', []), resize: channel<[]>('resize', []), maximize: channel<[boolean]>('maximize', []) }
  const service = {
    getTrafficLightGeometry: vi.fn<WindowChromePort['getTrafficLightGeometry']>(async () => ({ centerY: 23, trailingX: 80 })),
    isFullscreen: vi.fn(async () => false), isFocused: vi.fn(async () => true), isMaximized: vi.fn(async () => false),
    minimize: vi.fn(async () => {}), toggleMaximize: vi.fn(async () => {}), close: vi.fn(async () => {}),
    onFocusChanged: events.focus.subscribe, onResized: events.resize.subscribe, onMaximizedChanged: events.maximize.subscribe,
  } satisfies WindowChromePort
  return { service, events }
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

it('窗口事件先于异步初始化注册；迟到焦点和几何结果不能覆盖新事件或销毁后的快照', async () => {
  const f = windowFixture(), focus = deferred<boolean>(), geometry = deferred<{ centerY: number; trailingX: number } | null>()
  f.service.isFocused.mockReturnValue(focus.promise); f.service.getTrafficLightGeometry.mockReturnValue(geometry.promise)
  const window = createWindowChrome(f.service)
  expect(Object.values(f.events).every(event => event.handlers.size === 1)).toBe(true)
  f.events.focus.emit(false); focus.resolve(true); await flush()
  expect(window.store.getState().focused).toBe(false)
  window.dispose(); const state = window.store.getState()
  geometry.resolve({ centerY: 50, trailingX: 100 }); await flush()
  for (const handler of f.events.focus.stale) handler(true)
  expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
  expect(window.store.getState()).toBe(state)
  window.toggleMaximize(); expect(f.service.toggleMaximize).not.toHaveBeenCalled()
})

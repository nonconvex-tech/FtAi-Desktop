import { afterEach, expect, it, vi } from 'vitest'
import { createShellLayout } from '@/stores/react/shell-layout'
import { createWindowChrome, type WindowChromePort } from '@/stores/react/window-chrome'
import { layoutPreferencesService } from '@/services/layout-preferences.service'
import { channel, deferred } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function layoutFixture(width: string | null = '420', open = true) {
  const preferences = { read: vi.fn(() => ({ width, open })), writeWidth: vi.fn(), writeOpen: vi.fn() }, ensure = vi.fn()
  return { preferences, ensure, layout: createShellLayout(preferences, ensure) }
}

it('恢复旧总宽度，窗口收窄与自动恢复只改变渲染，不改写首选宽度或开合 cookie', () => {
  const { layout, preferences } = layoutFixture()
  expect(layout.width()).toBe(368)
  layout.measure(1600); layout.measure(800)
  expect(layout.width()).toBeLessThan(368)
  expect(layout.store.getState().preferredWidth).toBe(368)
  layout.measure(700)
  expect(layout.store.getState()).toMatchObject({ open: false, autoCollapsed: true })
  layout.measure(780)
  expect(layout.store.getState().open).toBe(false)
  layout.measure(1000)
  expect(layout.store.getState()).toMatchObject({ open: true, autoCollapsed: false })
  expect(layout.width()).toBe(368)
  expect(preferences.writeWidth).not.toHaveBeenCalled(); expect(preferences.writeOpen).not.toHaveBeenCalled()
  layout.dispose()
})

it('测量尚未就绪、切无侧栏视图、改变内容需求都不污染偏好；用户手动收起不自动恢复', () => {
  const { layout, preferences } = layoutFixture('500')
  layout.measure(0); layout.measure(NaN)
  expect(layout.width()).toBe(448)
  layout.measure(1200); layout.configure(false, 440); layout.toggle()
  expect(layout.store.getState().open).toBe(true)
  expect(preferences.writeOpen).not.toHaveBeenCalled()
  layout.configure(true, 1000)
  expect(layout.store.getState().open).toBe(true)
  layout.setOpen(false); layout.measure(2000)
  expect(layout.store.getState()).toMatchObject({ open: false, autoCollapsed: false, preferredWidth: 448 })
  expect(preferences.writeOpen.mock.calls).toEqual([[false]])
  expect(preferences.writeWidth).not.toHaveBeenCalled()
  layout.dispose()
})

it('显式展开在窄窗口请求向左撑宽；不等待窗口回包，也不覆盖另一侧的开合状态', () => {
  const { layout, ensure, preferences } = layoutFixture('420', false)
  layout.measure(700); layout.setOpen(true)
  expect(layout.store.getState()).toMatchObject({ open: true, autoCollapsed: false })
  expect(ensure).toHaveBeenCalledWith(790)
  expect(preferences.writeOpen).toHaveBeenCalledWith(true)
  layout.dispose()
})

it('拖动只在结束时保存总宽度；跨收起阈值还原手势前的首选值，重新展开仍是原宽度', () => {
  const { layout, preferences } = layoutFixture()
  layout.measure(1600)
  expect(layout.beginResize(100)).toBe(true)
  layout.resize(150)
  expect(layout.width()).toBe(418)
  expect(preferences.writeWidth).not.toHaveBeenCalled()
  layout.finishResize(); expect(preferences.writeWidth.mock.calls).toEqual([[470]])
  expect(layout.beginResize(100)).toBe(true)
  layout.resize(120); layout.resize(-300); layout.finishResize()
  expect(layout.store.getState()).toMatchObject({ open: false, preferredWidth: 418 })
  expect(preferences.writeWidth.mock.calls).toEqual([[470]])
  expect(preferences.writeOpen.mock.calls).toEqual([[false]])
  layout.toggle(); expect(layout.width()).toBe(418)
  layout.dispose()
})

it('自动收起可贴边窥视，手动收起不能窥视；销毁后的测量、拖动和操作不再修改状态', () => {
  const { layout } = layoutFixture()
  layout.measure(1200); layout.measure(700); layout.peek(54)
  expect(layout.store.getState().peeking).toBe(true)
  layout.peek(900); expect(layout.store.getState().peeking).toBe(false)
  layout.setOpen(false); layout.peek(54); expect(layout.store.getState().peeking).toBe(false)
  layout.dispose()
  const state = layout.store.getState()
  layout.measure(1800); layout.toggle(); layout.configure(true, 720); layout.beginResize(0); layout.resize(100)
  expect(layout.store.getState()).toBe(state)
})

it('本地服务读取原始 localStorage 与精确 cookie 名，写入不引入 persistence 命名空间', () => {
  const values = new Map([['sidebar-width', '476'], ['ftai:sidebar-width', '100']]), writes: string[] = []
  let cookies = 'other_sidebar_state=false; sidebar_state=true'
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) })
  vi.stubGlobal('document', { get cookie() { return cookies }, set cookie(value: string) { writes.push(value); cookies = value } })
  expect(layoutPreferencesService.read()).toEqual({ width: '476', open: true })
  cookies = 'sidebar_state=false; other=true'
  expect(layoutPreferencesService.read().open).toBe(false)
  layoutPreferencesService.writeWidth(500); layoutPreferencesService.writeOpen(true)
  expect(values.get('sidebar-width')).toBe('500'); expect(values.get('ftai:sidebar-width')).toBe('100')
  expect(writes).toEqual(['sidebar_state=true; path=/; max-age=604800'])
})

function windowFixture() {
  const events = { focus: channel<[boolean]>('focus', []), resize: channel<[]>('resize', []), maximize: channel<[boolean]>('maximize', []) }
  const service = {
    getTrafficLightGeometry: vi.fn<WindowChromePort['getTrafficLightGeometry']>(async () => ({ centerY: 23, trailingX: 80 })),
    isFullscreen: vi.fn(async () => false), isFocused: vi.fn(async () => true), isMaximized: vi.fn(async () => false),
    minimize: vi.fn(async () => {}), toggleMaximize: vi.fn(async () => {}), close: vi.fn(async () => {}), ensureMinWidth: vi.fn(async () => true),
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
  window.ensureWidth(800); window.toggleMaximize(); expect(f.service.ensureMinWidth).not.toHaveBeenCalled(); expect(f.service.toggleMaximize).not.toHaveBeenCalled()
})

it('普通缩放不重读红绿灯，退出全屏立即读并延后补读；继续 resize 不取消补读，销毁撤销计时器', async () => {
  vi.useFakeTimers()
  const f = windowFixture(), window = createWindowChrome(f.service); await flush()
  expect(f.service.getTrafficLightGeometry).toHaveBeenCalledTimes(1)
  f.events.resize.emit(); await flush()
  expect(f.service.getTrafficLightGeometry).toHaveBeenCalledTimes(1)
  f.service.isFullscreen.mockResolvedValue(true); f.events.resize.emit(); await flush()
  expect(window.store.getState().fullscreen).toBe(true)
  f.service.isFullscreen.mockResolvedValue(false); f.events.resize.emit(); await flush()
  expect(f.service.getTrafficLightGeometry).toHaveBeenCalledTimes(2)
  f.events.resize.emit(); await flush(); await vi.advanceTimersByTimeAsync(600)
  expect(f.service.getTrafficLightGeometry).toHaveBeenCalledTimes(3)
  f.service.isFullscreen.mockResolvedValue(true); f.events.resize.emit(); await flush()
  f.service.isFullscreen.mockResolvedValue(false); f.events.resize.emit(); await flush()
  window.dispose(); await vi.advanceTimersByTimeAsync(1000)
  expect(f.service.getTrafficLightGeometry).toHaveBeenCalledTimes(4)
  expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
})

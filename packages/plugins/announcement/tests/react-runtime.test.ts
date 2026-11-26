import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAnnouncements } from '../src/client/react/runtime.ts'
import type { Announcement } from '../src/client/announcement.ts'
const item = (id: string, displayType: 'banner' | 'modal' = 'banner'): Announcement => ({ id, title: id, content: '**proof**', displayType, severity: 'info', ctaLabel: null, ctaUrl: null, dismissible: true })
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
let cleanups: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('window', new EventTarget()) })
afterEach(() => { for (const cleanup of cleanups) cleanup(); cleanups = []; vi.useRealTimers(); vi.unstubAllGlobals() })
function setup(active = vi.fn(async (_signal: AbortSignal) => [item('first'), item('second'), item('modal', 'modal')])) {
  const receipt = vi.fn(async () => {}), warn = vi.fn(), runtime = createAnnouncements({ active, receipt }, warn)
  runtime.setSubject('A'); cleanups.push(runtime.dispose)
  return { runtime, active, receipt, warn }
}
it('启动延迟十秒，横幅与弹窗各取服务端顺序第一条，定时器只建一份', async () => {
  const { runtime, active } = setup(); runtime.start(); runtime.start()
  await vi.advanceTimersByTimeAsync(9999); expect(active).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1); expect(active).toHaveBeenCalledTimes(1)
  expect(runtime.visible('banner')?.id).toBe('first'); expect(runtime.visible('modal')?.id).toBe('modal')
  await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000); expect(active).toHaveBeenCalledTimes(2)
})
it('触达与关闭本地去重，关闭后展示下一条', async () => {
  const { runtime, receipt } = setup(); runtime.start(); await vi.advanceTimersByTimeAsync(10000)
  runtime.impression('first'); runtime.impression('first'); runtime.dismiss('first'); runtime.dismiss('first')
  expect(receipt.mock.calls).toEqual([['first', 'impression'], ['first', 'dismiss']]); expect(runtime.visible('banner')?.id).toBe('second')
})
it('点公告按钮只经埋点记一次，不发回执；没有主体时不记', async () => {
  const receipt = vi.fn(async () => {}), track = vi.fn(), runtime = createAnnouncements({ active: async () => [item('modal', 'modal')], receipt }, vi.fn(), track)
  cleanups.push(runtime.dispose)
  runtime.ctaClicked(item('modal', 'modal')); expect(track).not.toHaveBeenCalled()
  runtime.setSubject('A'); runtime.ctaClicked(item('modal', 'modal'))
  expect(track).toHaveBeenCalledExactlyOnceWith('cta.click', { announcement_id: 'modal', display_type: 'modal' }); expect(receipt).not.toHaveBeenCalled()
})
it('切换主体立即清空、取消旧请求，旧结果不能盖新主体', async () => {
  const pending = deferred<Announcement[]>(), active = vi.fn(async (_signal: AbortSignal) => pending.promise)
  const { runtime } = setup(active); runtime.start(); await vi.advanceTimersByTimeAsync(10000)
  const signal = active.mock.calls[0]![0]
  active.mockImplementation(async () => [item('B')]); runtime.setSubject('B'); await vi.advanceTimersByTimeAsync(0)
  expect(signal.aborted).toBe(true); expect(runtime.visible('banner')?.id).toBe('B')
  pending.resolve([item('A')]); await vi.advanceTimersByTimeAsync(0); expect(runtime.visible('banner')?.id).toBe('B')
})
it('登出清除当前公告且不发新请求，同账号不同公司独立刷新', async () => {
  const { runtime, active } = setup(); runtime.start(); await vi.advanceTimersByTimeAsync(10000)
  runtime.setSubject('A/company2'); await vi.advanceTimersByTimeAsync(0); expect(active).toHaveBeenCalledTimes(2)
  runtime.setSubject(null); expect(runtime.visible('banner')).toBe(null); await runtime.refresh(); expect(active).toHaveBeenCalledTimes(2)
})
it('焦点刷新遵守十五分钟间隔，失败保留结果，可再次刷新', async () => {
  const { runtime, active, warn } = setup(); runtime.start(); await vi.advanceTimersByTimeAsync(10000)
  window.dispatchEvent(new Event('focus')); expect(active).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(15 * 60 * 1000); active.mockRejectedValueOnce(new Error('offline')); window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(0)
  expect(warn).toHaveBeenCalledTimes(1); expect(runtime.visible('banner')?.id).toBe('first')
  window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(0); expect(active).toHaveBeenCalledTimes(3)
})
it('撤销取消请求、轮询和窗口监听，迟到结果不发布', async () => {
  const pending = deferred<Announcement[]>(), active = vi.fn(async (_signal: AbortSignal) => pending.promise)
  const { runtime } = setup(active), listener = vi.fn(); runtime.subscribe(listener); runtime.start(); await vi.advanceTimersByTimeAsync(10000)
  runtime.dispose(); const calls = listener.mock.calls.length; pending.resolve([item('late')]); await vi.advanceTimersByTimeAsync(7 * 60 * 60 * 1000); window.dispatchEvent(new Event('focus'))
  expect(active).toHaveBeenCalledTimes(1); expect(active.mock.calls[0]![0].aborted).toBe(true); expect(listener).toHaveBeenCalledTimes(calls); expect(vi.getTimerCount()).toBe(0)
})
it('重连刷新当前主体，断开作废已在途的读取', async () => {
  const { runtime, active } = setup(); runtime.start(); await vi.advanceTimersByTimeAsync(10000); runtime.connected(); await vi.advanceTimersByTimeAsync(0)
  runtime.disconnected(); expect(active).toHaveBeenCalledTimes(2)
})

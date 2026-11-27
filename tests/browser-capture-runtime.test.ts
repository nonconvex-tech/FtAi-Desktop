// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
import { deferred } from './helpers/react-application'
const cleanup: (() => void)[] = []
/** 捕获期间网页挪到窗口右下角、只留 2 像素在窗口内；jsdom 窗口宽 1024。 */
const ARMED_LEFT = `${1024 - 2}px`
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()); document.body.replaceChildren() })
async function fixture() {
  const f = await browserRuntimeFixture(cleanup), a = await f.open(), b = await f.open('b')
  for (const value of [a, b]) value.frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://proof.test' }))
  f.select('b')
  const container = a.frame.parentElement!
  return { ...f, a, b, container, capture: <T>(run: () => Promise<T>) => a.backends.builtin.withTabArmedForCapture(a.target.tabId, run) }
}
it('捕获期间透明进入视口，结果和异常均归还原落点', async () => {
  const f = await fixture(), before = f.container.style.cssText
  expect(await f.capture(async () => { expect(f.container.style.opacity).toBe('0'); expect(f.container.style.left).toBe(ARMED_LEFT); return 'shot' })).toBe('shot')
  expect(f.container.style.cssText).toBe(before)
  await expect(f.capture(async () => { throw new Error('capture failed') })).rejects.toThrow('capture failed')
  expect(f.container.style.cssText).toBe(before)
})
it('不同标签并发捕获，先完成者不能复位另一标签', async () => {
  const f = await fixture(), first = deferred<void>(), second = deferred<void>(), startedA = deferred<void>(), startedB = deferred<void>()
  f.select('none')
  const a = f.capture(async () => { startedA.resolve(); await first.promise }), b = f.b.backends.builtin.withTabArmedForCapture(f.b.target.tabId, async () => { startedB.resolve(); await second.promise })
  await Promise.all([startedA.promise, startedB.promise]); expect(f.container.style.opacity).toBe('0'); expect(f.b.frame.parentElement!.style.opacity).toBe('0')
  first.resolve(); await a; expect(f.container.style.opacity).toBe('1'); expect(f.b.frame.parentElement!.style.opacity).toBe('0')
  second.resolve(); await b; expect(f.b.frame.parentElement!.style.opacity).toBe('1')
})
it('同标签嵌套按所有者计数，内层完成不提前复位', async () => {
  const f = await fixture()
  await f.capture(async () => { await f.capture(async () => { expect(f.container.style.opacity).toBe('0') }); expect(f.container.style.opacity).toBe('0') })
  expect(f.container.style.opacity).toBe('1')
})
it('同步写入真实 DOM 落点后执行截图回调，无需 Vue 提交等待', async () => {
  const f = await fixture(), trace: string[] = []
  const pending = f.capture(async () => { trace.push('capture'); expect(f.container.style.left).toBe(ARMED_LEFT) })
  trace.push('same stack'); await pending; expect(trace).toEqual(['capture', 'same stack'])
})
it('正常可见页可接收指针；隐藏捕获和整页撑大期间禁用，归还后恢复', async () => {
  // agent 开页不展开侧栏，这里由用户显式展开 a 的侧栏，标签才是「正常可见页」。
  const f = await fixture(); f.runtime.showPanel('a', true); f.select('a'); expect(f.a.frame.style.pointerEvents).toBe('auto')
  f.select('b')
  await f.capture(async () => { expect(f.a.frame.style.pointerEvents).toBe('none') })
  f.select('a'); expect(f.a.frame.style.pointerEvents).toBe('auto')
  f.event({ type: 'agent-capture-surface', guestWebContentsId: f.a.target.webContentsId, size: { width: 3000, height: 3000 } })
  expect(f.a.frame.style.pointerEvents).toBe('none')
  f.event({ type: 'agent-capture-surface', guestWebContentsId: f.a.target.webContentsId, size: null })
  expect(f.a.frame.style.pointerEvents).toBe('auto')
})
it('离开窗口的设置页几何和收起面板都用固定捕获尺寸，不污染用户视图', async () => {
  const f = await fixture(); f.select('a'); f.runtime.setHost(null, false)
  await f.capture(async () => { expect(f.container.style.left).toBe(ARMED_LEFT); expect(f.a.frame.style.pointerEvents).toBe('none') })
  expect(f.container.style.left).toContain('-')
})

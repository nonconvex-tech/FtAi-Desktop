// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
const cleanup: (() => void)[] = []
// 光标显隐只走透明度：is-active / is-idle 为显示，二者都没有即隐藏（位置保留）
const shown = (cursor: HTMLElement) => cursor.classList.contains('is-active') || cursor.classList.contains('is-idle')
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren() })
async function fixture(controlled = true, openedBy: 'agent' | 'user' = 'agent') {
  const f = await browserRuntimeFixture(cleanup), a = await f.open()
  const tab = f.runtime.store.getState().tabs.get(a.target.tabId)!
  const control = (active: boolean) => {
    f.runtime.store.setState(state => ({ tabs: new Map(state.tabs).set(tab.id, { ...state.tabs.get(tab.id)!, openedBy, turnId: active ? 'a:2' : undefined }) }))
    f.runtime.syncGeometry()
  }
  control(controlled)
  const container = a.frame.parentElement!, cursor = container.querySelector<HTMLElement>('.react-browser-agent-cursor')!
  const pointer = (x: number, y: number, phase: 'click' | 'move' = 'click') => f.event({ type: 'agent-pointer', guestWebContentsId: a.target.webContentsId, x, y, phase })
  return { ...f, ...a, container, cursor, pointer, control }
}
it('首次指针才显示落点，移动保持位置；同点连击每次重新触发点击动画', async () => {
  const f = await fixture(); expect(shown(f.cursor)).toBe(false)
  f.pointer(120, 80, 'move'); expect(shown(f.cursor)).toBe(true); expect(f.cursor.style.transform).toBe('translate(120px,80px)')
  const add = vi.spyOn(f.cursor.classList, 'add'), remove = vi.spyOn(f.cursor.classList, 'remove')
  f.pointer(10, 10); f.pointer(10, 10)
  expect(add.mock.calls.filter(([name]) => name === 'is-click')).toHaveLength(2)
  expect(remove.mock.calls.filter(([name]) => name === 'is-click')).toHaveLength(2)
})
it('动作间停留，1999ms 仍活跃，2000ms 变淡但不消失', async () => {
  const f = await fixture(); vi.useFakeTimers(); f.pointer(50, 60)
  await vi.advanceTimersByTimeAsync(1999); expect(f.cursor.classList.contains('is-idle')).toBe(false)
  await vi.advanceTimersByTimeAsync(1); expect(f.cursor.classList.contains('is-idle')).toBe(true); expect(f.cursor.classList.contains('is-active')).toBe(false)
  expect(shown(f.cursor)).toBe(true); expect(f.cursor.style.transform).toBe('translate(50px,60px)')
})
it.each(['agent', 'user'] as const)('%s 页轮末撤销光标和光晕，迟到事件与定时器不能复活', async openedBy => {
  const f = await fixture(true, openedBy); vi.useFakeTimers(); f.pointer(50, 60)
  expect(f.container.classList.contains('is-agent-controlled')).toBe(true)
  f.control(false); f.pointer(300, 400); f.pointer(310, 410, 'move')
  expect(shown(f.cursor)).toBe(false); expect(f.cursor.style.transform).toBe('translate(50px,60px)')
  expect(f.container.classList.contains('is-agent-controlled')).toBe(false)
  await vi.advanceTimersByTimeAsync(5000); expect(shown(f.cursor)).toBe(false)
})
it.each(['agent', 'user'] as const)('%s 页未被控制时不显示光标或光晕', async openedBy => {
  const f = await fixture(false, openedBy); f.pointer(1, 2)
  expect(shown(f.cursor)).toBe(false); expect(f.container.classList.contains('is-agent-controlled')).toBe(false)
})
it('新一轮立即亮光晕，等本轮第一次指针才显示光标', async () => {
  const f = await fixture(); f.pointer(50, 60); f.control(false); f.control(true)
  expect(f.container.classList.contains('is-agent-controlled')).toBe(true); expect(shown(f.cursor)).toBe(false)
  f.pointer(70, 80, 'move'); expect(shown(f.cursor)).toBe(true); expect(f.cursor.style.transform).toBe('translate(70px,80px)')
})

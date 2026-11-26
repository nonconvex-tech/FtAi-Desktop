// @vitest-environment jsdom
// 画中画在取流时打开设置页（设置页盖住整个工作区）。
// 预期：画中画不显示，停止取流（取流的 webview 退回移出视口）；关掉设置页后恢复。
// 用真实应用编排、真实 shell、真实内置浏览器画面源与真实画中画组件，只替身取流服务。
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentViewOverlay } from '@/components/react/chat/AgentView'
import { browserApplication } from './helpers/browser-application'
import { settleRender } from './helpers/react-render'

const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); document.body.replaceChildren() })
const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })

it('场景 6：取流中打开设置页——画中画不显示、停止取流（webview 退回移出视口）；关掉设置页后恢复显示和取流', async () => {
  const f = await browserApplication()
  cleanup.push(() => f.dispose())
  const streams: { stop: ReturnType<typeof vi.fn> }[] = []
  const openStream = vi.fn(async () => { const track = Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn() }); streams.push(track); return { getTracks: () => [track] } as unknown as MediaStream })
  ;(f.services.browserRuntime.guest as { openStream?: typeof openStream }).openStream = openStream
  const area = document.createElement('section')
  area.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} }) as DOMRect
  document.body.append(area)
  const { tab } = await f.open('a')
  await f.render(h(AgentViewOverlay, { view: f.app.agentView, area: { current: area }, sessionId: 'a' }))
  await settleRender(); await flush()
  const t = f.app.foundation.messages.t
  const group = () => document.querySelector(`[role="group"][aria-label="${t('chat.agentView.title')}"]`)
  const guest = () => f.layer.querySelector<HTMLElement>(`[data-browser-tab-id="${tab.id}"]`)!
  const inViewport = () => { const left = parseFloat(guest().style.left); return left >= 0 && left < window.innerWidth }
  // 取流中：画中画显示，被控标签留在视口内、透明度 0。
  expect(group()).not.toBeNull()
  expect(openStream).toHaveBeenCalledTimes(1)
  expect(inViewport()).toBe(true); expect(guest().style.opacity).toBe('0')

  await act(async () => { f.shell.openSettings('general') }); await settleRender(); await flush()
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  expect(group()).toBeNull()
  expect(streams[0]!.stop).toHaveBeenCalled()
  expect(inViewport()).toBe(false)

  await act(async () => { f.shell.closeSettings() }); await settleRender(); await flush()
  expect(group()).not.toBeNull()
  expect(openStream).toHaveBeenCalledTimes(2)
  expect(inViewport()).toBe(true)
})

/*
 * 右栏切到「完整视图」盖住对话时，主列只加了 invisible 与 inert、没有卸载，对话区照常有尺寸。
 * 预期同设置页：画中画不显示、停止取流；回到对话后恢复显示和取流。
 * 完整视图里显示的要是另一个标签：显示的就是被控标签时，那张卡片本来就被压掉，测不出这一条。
 */
it.each([
  ['在完整视图里切回对话那一格', (f: Awaited<ReturnType<typeof browserApplication>>) => f.shell.panels.showMainView()],
  ['退出完整视图', (f: Awaited<ReturnType<typeof browserApplication>>) => f.shell.panels.toggleFullView()],
])('右栏切到完整视图、盖住对话——画中画不显示、停止取流；%s后恢复显示和取流', async (_label, back) => {
  const f = await browserApplication()
  cleanup.push(() => f.dispose())
  const streams: { stop: ReturnType<typeof vi.fn> }[] = []
  const openStream = vi.fn(async () => { const track = Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn() }); streams.push(track); return { getTracks: () => [track] } as unknown as MediaStream })
  ;(f.services.browserRuntime.guest as { openStream?: typeof openStream }).openStream = openStream
  const area = document.createElement('section')
  area.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} }) as DOMRect
  document.body.append(area)
  // 先开的标签给右栏显示，后开的是画中画最前的被控标签。
  const { tab: other } = await f.open('a')
  const { tab } = await f.open('a')
  await f.render(h(AgentViewOverlay, { view: f.app.agentView, area: { current: area }, sessionId: 'a' }))
  await settleRender(); await flush()
  const t = f.app.foundation.messages.t
  const group = () => document.querySelector(`[role="group"][aria-label="${t('chat.agentView.title')}"]`)
  const live = () => streams.filter(item => item.stop.mock.calls.length === 0).length
  await act(async () => { f.shell.panels.activate(other.id) }); await settleRender(); await flush()
  expect(f.app.agentView.store.getState().cards[0]?.card.id, '前提：最前的是被控标签').toBe(tab.id)
  expect(group(), '前提：右栏分屏显示另一个标签时画中画照常显示').not.toBeNull()
  expect(live(), '前提：正在取流').toBeGreaterThan(0)

  await act(async () => { f.shell.panels.toggleFullView() }); await settleRender(); await flush()
  expect(f.shell.panels.store.getState().fullView, '前提：进了完整视图').toBe(true)
  expect(f.shell.panels.store.getState().mainViewActive, '前提：对话被盖住').toBe(false)
  expect(group(), '完整视图盖住对话：画中画不显示').toBeNull()
  expect(live(), '停止取流').toBe(0)
  const opened = openStream.mock.calls.length

  await act(async () => { back(f) }); await settleRender(); await flush()
  expect(group(), '回到对话：画中画恢复显示').not.toBeNull()
  expect(openStream.mock.calls.length, '重新取流').toBeGreaterThan(opened)
  expect(live()).toBeGreaterThan(0)
})

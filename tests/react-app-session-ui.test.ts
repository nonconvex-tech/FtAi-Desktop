// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ShellProvider } from '@/composables/react/useShell'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Workspace } from '@/components/react/chat/Workspace'
import { applicationFixture, approval, hostSession } from './helpers/react-application'
import { usePluginAttachFiles, usePluginSessionActivity } from '@/composables/react/usePluginSessionActivity'
import type { ChatItem } from '@/types'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import { paintingMount } from './helpers/agent-view'

vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

/** 一个普通会话与一个外部应用（profile `demo`）声明不列出的会话；`declared` 时有功能声明这个应用并带视图。 */
async function fixture(declared: boolean) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} }); vi.stubGlobal('CSS', {})
  const f = applicationFixture(), app = createApplication(f.services); await app.ready; await app.foundation.preferences.setLocale('zh-CN')
  const model = { model: { providerName: 'p', model: 'm' }, permissionMode: 'request' as const }
  f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', model), hostSession('od', { ...model, title: 'Landing page', app: { profile: 'demo', listed: false, editable: false } }),
    hostSession('sa', { ...model, title: 'Ticket', app: { profile: '@ftai/plugin-example', listed: false, editable: true } })], sideChats: [] })
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features)
  if (declared) registry.register({ id: 'designer', name: () => 'Designer', description: () => '', externalApp: { profile: 'demo' },
    view: { component: () => createElement('div', { 'data-designer-view': true }), toolbar: { title: () => 'Designer' } } })
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  const render = async () => act(async () => root.render(createElement(StrictMode, null, createElement(ApplicationProvider, { application: app }, createElement(CoreMessagesProvider, { messages: app.foundation.messages }, createElement(ShellProvider, { shell }, createElement(TooltipProvider, null, createElement(Workspace, { application: app, features, showSidebar: false }))))))))
  features.start()
  expect(app.chatNavigation.openSession('od')).toBe(true)
  await app.chat.ensureHistory('od')
  await render()
  cleanups.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); app.dispose(); element.remove() })
  return { ...f, app, shell, features, element }
}

it('不列出的会话只读：输入框换成提示，名称取声明了这个应用的功能，「打开」进它的视图', async () => {
  const f = await fixture(true)
  expect(f.element.querySelector('[contenteditable]')).toBeNull()
  const notice = f.element.querySelector('[role="status"]')!
  expect(notice.textContent).toContain('这个对话由 Designer 创建，请在 Designer 中查看和继续。')
  const open = [...notice.querySelectorAll('button')].find(button => button.textContent === '打开 Designer')!
  await act(async () => open.click())
  expect(f.features.store.getState().view).toBe('feature:designer')
  // 回到普通会话照常有输入框
  await act(async () => { f.app.chatNavigation.openSession('a') })
  expect(f.element.querySelector('[contenteditable]')).not.toBeNull()
  // 一方插件建的不列出的会话照常能对话
  await act(async () => { f.app.chatNavigation.openSession('sa') })
  await f.app.chat.ensureHistory('sa')
  expect(f.element.querySelector('[contenteditable]')).not.toBeNull()
})

it('没有功能声明这个应用时写 profile 名、不放按钮；有待审批时换成审批卡', async () => {
  const f = await fixture(false)
  const notice = f.element.querySelector('[role="status"]')!
  expect(notice.textContent).toContain('这个对话由 demo 创建')
  expect(notice.querySelector('button')).toBeNull()
  await act(async () => f.events.interaction.emit(approval('ask', 'od')))
  expect(f.element.textContent).not.toContain('这个对话由 demo 创建')
  expect(f.element.textContent).toContain('pwd')
})

it('插件的「添加文件」（对话来源）对不列出的会话不给入口，普通会话照常给', async () => {
  const f = await fixture(true)
  const Probe = ({ id }: { id: string }) => createElement('span', { 'data-attach': id }, String(!!usePluginAttachFiles(id)))
  const probes = document.createElement('div'); document.body.append(probes); const root = createRoot(probes)
  await act(async () => root.render(createElement(ApplicationProvider, { application: f.app }, createElement(CoreMessagesProvider, { messages: f.app.foundation.messages }, createElement(Probe, { id: 'od' }), createElement(Probe, { id: 'a' })))))
  expect(probes.querySelector('[data-attach="od"]')?.textContent).toBe('false')
  expect(probes.querySelector('[data-attach="a"]')?.textContent).toBe('true')
  await act(async () => root.unmount()); probes.remove()
})

it('给插件的会话活动按模型调的工具名记：内置可视化是 show_widget，不当成某个 MCP 服务器的工具', async () => {
  const f = await fixture(false)
  const card = (id: string, server: string, tool: string): ChatItem => ({ type: 'mcpToolCall', id, server, tool, status: 'completed', arguments: {}, resourceUri: `ui://${server}/view.html`, result: { content: [] }, durationMs: 1 })
  await act(async () => f.app.workspace.updateMessages('a', () => [{ id: 'm', sessionId: 'a', role: 'assistant', content: '', status: 'done', createdAt: 1,
    blocks: [{ type: 'tool', item: card('chart', 'ftai_visualize', 'show_widget') }, { type: 'tool', item: card('plot', 'charts', 'plot') }] }]))
  const Probe = () => createElement('span', { 'data-tools': true }, usePluginSessionActivity('a').map(item => item.kind === 'tool' ? item.tool : item.kind).join(','))
  const probes = document.createElement('div'); document.body.append(probes); const root = createRoot(probes)
  await act(async () => root.render(createElement(ApplicationProvider, { application: f.app }, createElement(Probe))))
  expect(probes.querySelector('[data-tools]')?.textContent).toBe('show_widget,mcp__charts__plot')
  await act(async () => root.unmount()); probes.remove()
})

/** 对话区与提示条的几何桩：jsdom 不排版，按真实界面的位置给出矩形。 */
const rectAt = (left: number, top: number, width: number, height: number) => () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect

it('画中画停在下方的角时避开外部应用的提示条，与避开输入框一样隔 12；换成审批卡后同样不盖住', async () => {
  const f = await fixture(false)
  const view = f.app.agentView
  // 假画面源：只在不列出的会话 od 上有一张 16:9 的卡片（外部应用照样能驱动 agent 操控内置浏览器）
  const card: AgentViewCard = { id: 'tab1', label: 'tab1.test', aspect: 16 / 9, activeAt: 1, done: false, cursor: null, mount: paintingMount, focus: vi.fn() }
  const off = view.addSource({ watch(sessionId, listener) { listener(sessionId === 'od' ? [card] : []); return () => {} } })
  cleanups.push(async () => { off() })
  await act(async () => { await view.setCorner('bottom-left') })
  // 对话区 800×600；提示条贴底（输入框容器 bottom-1，即离底 4），高 80
  const area = f.element.querySelector<HTMLElement>('[data-chat-main]')!
  area.getBoundingClientRect = rectAt(0, 0, 800, 600)
  const notice = f.element.querySelector('[role="status"]')!.closest<HTMLElement>('.react-composer-shell')!
  notice.getBoundingClientRect = rectAt(0, 516, 800, 80)
  await act(async () => { window.dispatchEvent(new Event('resize')) })
  const group = () => f.element.querySelector<HTMLElement>('[role="group"][aria-label="画中画"]')!
  const placed = () => { const node = group(); return { left: parseFloat(node.style.left), top: parseFloat(node.style.top), width: parseFloat(node.style.width), height: parseFloat(node.style.height) } }
  // 默认长边 272，16:9 → 272×153；左 12；下沿在提示条上方 12：516 − 12 = 504，所以顶 351
  expect(placed()).toEqual({ left: 12, top: 351, width: 272, height: 153 })
  // 有待审批时提示条换成审批卡（同一个根），审批卡更高：画中画跟着上移，仍隔 12
  await act(async () => f.events.interaction.emit(approval('ask', 'od')))
  expect(f.element.textContent).toContain('pwd')
  notice.getBoundingClientRect = rectAt(0, 396, 800, 200)
  await act(async () => { window.dispatchEvent(new Event('resize')) })
  expect(placed()).toEqual({ left: 12, top: 396 - 12 - 153, width: 272, height: 153 })
})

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
import { TooltipProvider } from '../packages/design-system/src/index.ts'
import { Workspace } from '@/components/react/chat/Workspace'
import { applicationFixture, hostSession } from './helpers/react-application'
import { usePluginAttachFiles, usePluginSessionActivity } from '@/composables/react/usePluginSessionActivity'
import type { ChatItem } from '@/types'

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

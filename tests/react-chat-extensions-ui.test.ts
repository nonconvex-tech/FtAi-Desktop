// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppChat } from '@ftai/plugin-sdk/app'
import { useChat, Button } from '@/public-api'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Workspace } from '@/components/react/chat/Workspace'
import { applicationFixture, hostSession, question } from './helpers/react-application'
import './helpers/no-layout'

vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} }); vi.stubGlobal('CSS', {})
  const f = applicationFixture(), app = createApplication(f.services); await app.ready; await app.foundation.preferences.setLocale('en-US')
  const main = ['a', 'b'].map(id => hostSession(id, { model: { providerName: 'p', model: 'm' }, permissionMode: 'request' }))
  f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
  f.events.sessions.emit({ ready: true, sessions: main, sideChats: [] }); app.workspace.selectSession('a'); await app.chat.ensureHistory('a')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features)
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  let api: AppChat
  const Header = () => { api = useChat(); return createElement(Button, { 'data-sdk-header': true, variant: 'ghost', size: 'xs', onClick: () => api.openSession('b') }, api.sessionId) }
  const remove = registry.register({ id: 'proof', name: () => 'Proof', description: () => '', chatHeader: Header,
    markdownBlocks: [{ lang: 'proof', parse: value => value || null, component: ({ data }) => createElement('span', { 'data-proof-block': true }, data) }],
    sessionDriver: { drives: id => id === 'external' },
  })
  const render = async (active = true) => act(async () => root.render(createElement(StrictMode, null, createElement(ApplicationProvider, { application: app }, createElement(CoreMessagesProvider, { messages: app.foundation.messages }, createElement(TooltipProvider, null, createElement(Workspace, { application: app, features, active })))))))
  features.start(); await render()
  cleanups.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); app.dispose(); element.remove() })
  return { ...f, app, registry, features, shell, element, render, main, remove, api: () => api! }
}

it('真实注册的会话驱动端保留外部提问，撤销后新请求恢复空答回退，不暴露或启动第二套状态', async () => {
  const f = await fixture()
  await act(async () => f.events.interaction.emit(question('external-1', 'external')))
  expect(f.app.interactions.store.getState().requests.map(request => request.id)).toContain('external-1')
  expect(f.services.chat.answerQuestion).not.toHaveBeenCalled()
  await act(async () => f.remove())
  await act(async () => f.events.interaction.emit(question('external-2', 'external')))
  expect(f.services.chat.answerQuestion).toHaveBeenCalledWith('external-2', null)
  expect(f.app.interactions.store.getState().requests.map(request => request.id)).not.toContain('external-2')
})

// @vitest-environment jsdom
// 设置「集成」组里点「画中画」，能进入这一页，看到「总是隐藏画中画」开关，开关能切换。
// 渲染真实的 AppShell，按侧栏按钮的可访问名称点击。
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { AppShell } from '@/components/react/AppShell'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/platform-info', () => ({ isMac: true, isWindows: false }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren() })

async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('CSS', {})
  const f = applicationFixture(), application = createApplication(f.services); await application.ready
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  application.workspace.selectSession('a')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, application)
  const shell = createShell(application, features, async () => {}, { layoutPreferences: { read: () => ({ width: '420', open: true }), writeWidth: vi.fn(), writeOpen: vi.fn() } })
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  await act(async () => root.render(h(ApplicationProvider, { application }, h(CoreMessagesProvider, { messages: application.foundation.messages }, h(TooltipProvider, null, h(AppShell, { application, features, shell }))))))
  cleanups.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); application.dispose(); element.remove() })
  return { ...f, application, shell, element, t: application.foundation.messages.t }
}
const click = (node: Element) => act(async () => { node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 })) })

it('场景 2：设置「集成」组里点「画中画」能进入这一页，「总是隐藏画中画」开关能切换', async () => {
  const f = await fixture()
  await act(async () => { f.shell.openSettings() })
  const entry = [...f.element.querySelectorAll<HTMLButtonElement>('button[data-sidebar="menu-button"]')].find(button => button.textContent?.trim() === f.t('settings.tabs.agentView'))
  expect(entry, '「集成」组里有「画中画」入口').toBeDefined()
  await click(entry!)
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  expect(f.shell.store.getState().settingsId).toBe('agentView')
  expect(entry!.getAttribute('aria-current')).toBe('page')
  const toggle = f.element.querySelector<HTMLElement>(`[role="switch"][aria-label="${f.t('settings.agentView.alwaysHide.title')}"]`)
  expect(toggle, '页里有「总是隐藏画中画」开关').not.toBeNull()
  expect(toggle!.getAttribute('aria-checked')).toBe('false')
  await click(toggle!)
  expect(f.application.agentView.store.getState().alwaysHide).toBe(true)
  expect(toggle!.getAttribute('aria-checked')).toBe('true')
  await click(toggle!)
  expect(f.application.agentView.store.getState().alwaysHide).toBe(false)
})

it('场景 2：从别处直达「画中画」设置页（程序打开）同样能进入', async () => {
  const f = await fixture()
  await act(async () => { f.shell.openSettings('agentView') })
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  expect(f.shell.store.getState().settingsId).toBe('agentView')
  expect(f.element.querySelector(`[role="switch"][aria-label="${f.t('settings.agentView.alwaysHide.title')}"]`)).not.toBeNull()
})

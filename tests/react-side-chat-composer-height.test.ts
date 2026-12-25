// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import type { PanelTab } from '@/stores/react/panel-state'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ShellProvider } from '@/composables/react/useShell'
import { ChatFeatures } from '@/components/react/chat/context'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { TabContent } from '@/components/react/panels/TabContent'
import { applicationFixture, hostSession } from './helpers/react-application'
import './helpers/no-layout'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren() })

it('侧聊从创建中转为 ready 后重新测量输入框高度，消息底部留白同步避让', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('CSS', { highlights: undefined })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  // 记录被观察的节点，并把输入框外层撑到 180px，验证避让高度跟着实测值走而不是停在默认 112。
  const observed: Element[] = []
  vi.stubGlobal('ResizeObserver', class {
    observe(element: Element) { observed.push(element) }
    unobserve() {}
    disconnect() {}
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.querySelector(':scope > [data-composer]') ? 180 : 0 },
  })
  const f = applicationFixture(), app = createApplication(f.services)
  await app.ready
  f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
  const session = hostSession('side-1', { model: { providerName: 'p', model: 'm' } })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { model: { providerName: 'p', model: 'm' } })], sideChats: [session] })
  app.workspace.selectSession('a'); await app.chat.ensureHistory('a')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features, async () => {})
  // 复现创建顺序：tab 先拿到 sessionId，此时 status 仍是 creating，输入框尚未挂载；之后才变 ready。
  const creating = { id: 't1', kind: 'sideChat' as const, sourceId: 'a', sessionId: 'side-1', status: 'creating' as const }
  app.sideChats.store.setState({ tabs: new Map([[creating.id, creating]]) })
  const element = document.createElement('div'); document.body.append(element)
  const root = createRoot(element)
  const render = () => act(async () => root.render(
    h(ApplicationProvider, { application: app },
      h(CoreMessagesProvider, { messages: app.foundation.messages },
        h(ShellProvider, { shell },
          h(ChatFeatures, { host: features },
            h(TooltipProvider, null, h(TabContent, { tab: creating as unknown as PanelTab, visible: true }))))))))
  await render()
  expect(element.querySelector('[data-composer]')).toBeNull()
  const ready = { ...creating, status: 'ready' as const }
  await act(async () => { app.sideChats.store.setState({ tabs: new Map([[ready.id, ready]]) }) })
  await render()
  expect(element.querySelector('[data-composer]')).not.toBeNull()
  expect(observed.some(node => node.querySelector(':scope > [data-composer]'))).toBe(true)
  const column = element.querySelector('.react-chat-scroll-host')?.firstElementChild as HTMLElement | null
  expect(column?.style.paddingBottom).toBe('184px')
  await act(async () => root.unmount())
  shell.dispose(); features.dispose(); registry.dispose(); app.dispose()
})

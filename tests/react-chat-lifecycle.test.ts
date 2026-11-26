// @vitest-environment jsdom
import { act, createElement as h, useEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createReactRenderer } from '@/lib/react-renderer'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { AppShell } from '@/components/react/AppShell'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren() })

it('完整聊天外壳十轮 StrictMode 重挂不重建应用，销毁只解绑运行并丢弃迟到增量', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  vi.stubGlobal('CSS', {})
  const f = applicationFixture(), registry = createFeatureRegistry(), element = document.createElement('div')
  document.body.append(element)
  let app!: ReturnType<typeof createApplication>, creations = 0, setups = 0, cleanups = 0
  const owned = new Set<object>()
  // 将会话级 IO 的所有权也计入平衡；组件额外 effect 不能重复申请这些资源。
  for (const method of ['watchQueue', 'watchTodos', 'watchTurnOutputs'] as const) {
    f.services.chat[method].mockImplementation(() => { const token = {}; owned.add(token); return () => { expect(owned.delete(token)).toBe(true) } })
  }
  function Probe() { useEffect(() => { setups++; return () => { cleanups++ } }, []); return null }
  const renderer = createReactRenderer(() => {
    creations++; app = createApplication(f.services)
    const features = createFeatureHost(registry, app), shell = createShell(app, features)
    return { content: h(ApplicationProvider, { application: app }, h(CoreMessagesProvider, { messages: app.foundation.messages }, h(TooltipProvider, null, h(Probe), h(AppShell, { application: app, features, shell })))), dispose() { shell.dispose(); features.dispose(); app.dispose() } }
  })
  let unmount: (() => void) | undefined
  try {
    for (let cycle = 0; cycle < 10; cycle++) {
      await act(async () => {
        unmount = renderer.mount(element); await app.ready
        f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
        f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { model: { providerName: 'p', model: 'm' } }), hostSession('b', { model: { providerName: 'p', model: 'm' } })], sideChats: [] })
        app.workspace.selectSession('a'); await app.chat.ensureHistory('a'); app.composer.setText('a', 'draft '+cycle)
      })
      expect(creations).toBe(cycle + 1)
      expect(setups).toBe((cycle + 1) * 2)
      expect(element.querySelectorAll('[data-ftai-renderer="react"]')).toHaveLength(1)
      expect(Object.values(f.events).every(event => event.handlers.size === 1)).toBe(true)
      expect(app.workspace.getSession('a')).not.toBeNull()
      const old = app, gate = deferred<void>(), stop = vi.fn()
      let running!: Promise<boolean>
      await act(async () => {
        running = app.chat.consume('a', options => {
          options.stop?.addEventListener('abort', stop)
          return (async function* () {
            yield { type: 'turn-started', turnId: 'a:1', operation: 'turn' } as const
            yield { type: 'text-delta', delta: 'before detach', itemId: 'text' } as const
            await gate.promise
            yield { type: 'text-delta', delta: 'stale tail', itemId: 'text' } as const
          })()
        })
        await Promise.resolve()
      })
      expect(app.workspace.messages.get('a').some(message => message.content === 'before detach')).toBe(true)
      expect(owned.size).toBeGreaterThan(0)
      await act(async () => { unmount!(); await running })
      const settled = old.workspace.store.getState()
      expect(cleanups).toBe((cycle + 1) * 2)
      expect(old.store.getState().phase).toBe('disposed')
      expect(owned.size).toBe(0)
      expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
      expect(old.interactions.store.getState().requests).toEqual([])
      expect(old.browserRuntime.store.getState().tabs.size).toBe(0)
      expect(old.mcpApps.store.getState().entries.size).toBe(0)
      expect(stop).not.toHaveBeenCalled()
      gate.resolve(); await act(async () => { await Promise.resolve() })
      expect(old.workspace.store.getState()).toBe(settled)
      expect(old.workspace.messages.get('a').some(message => message.content.includes('stale tail'))).toBe(false)
      expect(element.children).toHaveLength(0)
    }
    expect(f.services.provider.listCustomProviders).toHaveBeenCalledTimes(10)
    expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  } finally { await act(async () => unmount?.()); renderer.dispose(); registry.dispose() }
})

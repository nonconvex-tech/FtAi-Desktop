// @vitest-environment jsdom
// 回归：真实画中画核心按 React 的时序挂容器（渲染后在 layout effect 里 attach），一张卡片只 mount 一次。
import { act, createElement as h, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createAgentView, type ReactAgentView } from '@/stores/react/agent-view'
import type { PersistenceService } from '@/types/persistence'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.restoreAllMocks() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

/** 与真实组件的 CardView 同一时序：渲染出画面容器，layout effect 里交给核心。 */
function Card({ view, entryKey }: { view: ReactAgentView; entryKey: string }) {
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { const node = frame.current; return node ? view.attach(entryKey, node) : undefined }, [view, entryKey])
  return h('div', { ref: frame, 'data-frame': entryKey })
}
function Overlay({ view }: { view: ReactAgentView }) {
  const state = useSyncExternalStore(view.store.subscribe, view.store.getState)
  return h('div', null, state.cards.map(entry => h(Card, { key: entry.key, view, entryKey: entry.key })))
}

// 假画面源在 mount 里同步推一次换了宽高比的新卡片（任何画面源都可能这样），核心也只 mount 一次。
it('核心层：画面源在 mount 里同步推一次新卡片时，按 React 时序挂容器，同一张卡片也只 mount 一次', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const values = new Map<string, unknown>()
  const view = createAgentView({ get: async (key: string, fallback: unknown) => values.has(key) ? values.get(key) : fallback, set: async (key: string, value: unknown) => { values.set(key, value) } } as unknown as Pick<PersistenceService, 'get' | 'set'>)
  cleanup.push(() => view.dispose())
  await view.connect()
  const listeners = new Set<(cards: readonly AgentViewCard[]) => void>()
  const push = (aspect: number) => { const next = [card(aspect)]; for (const listener of [...listeners]) listener(next) }
  const mount = vi.fn((_container: HTMLElement) => { push(0.5); return () => {} })
  const card = (aspect: number) => ({ id: 'w1', label: 'App', aspect, activeAt: 1, done: false, cursor: null, mount, focus: () => {} })
  cleanup.push(view.addSource({ watch(sessionId, listener) { if (sessionId !== 'a') { listener([]); return () => {} } listeners.add(listener); listener([card(4 / 3)]); return () => { listeners.delete(listener) } } }))
  view.setCurrentSession('a')
  const el = document.createElement('div'); document.body.append(el)
  const root = createRoot(el)
  cleanup.push(() => { act(() => root.unmount()) })
  await act(async () => { root.render(h(Overlay, { view })); await flush() })
  expect(view.store.getState().cards).toHaveLength(1)
  expect(view.store.getState().cards[0]!.card.aspect).toBe(0.5)
  expect(mount).toHaveBeenCalledTimes(1)
})

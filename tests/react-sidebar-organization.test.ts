// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import type { SidebarServices } from '@/stores/react/sidebar'
import { layoutPreferencesService } from '@/services/layout-preferences.service'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Sidebar } from '@/components/react/sidebar/Sidebar'
import { SidebarDialogs } from '@/components/react/sidebar/SidebarDialogs'
import { visibleSessionIds } from '@/lib/sidebar-list'
import { applicationFixture, hostSession } from './helpers/react-application'

/**
 * 侧栏的组织方式、会话状态、「需要处理」视图、多选批量与会话快捷键。
 * 渲染真实的侧栏，按 DOM 与 store 的状态核对。
 */
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
  document.body.replaceChildren()
})

const HOUR = 60 * 60 * 1000
/** 宿主记已读的会话：没结束过一轮、没标过未读。标未读走 workspace.markUnread（服务是桩，界面先按预期改好）。 */
const tracked = { readState: { lastTurnEnd: null, readAt: 0, markedUnread: false } }
async function fixture(options: { projects?: number; loose?: number } = {}) {
  // 时钟停在今天中午（只换 Date）：按天分组与相对时间的用例在凌晨跑时，「1 小时前」不能落到昨天
  vi.useFakeTimers({ now: new Date().setHours(12, 0, 0, 0), toFake: ['Date'] })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = applicationFixture(),
    app = createApplication(f.services)
  await app.ready
  await app.foundation.preferences.setLocale('en-US')
  const now = Date.now()
  f.events.projects.emit({
    ready: true,
    projects: Array.from({ length: options.projects ?? 2 }, (_, i) => ({ id: `p${i}`, name: `Project ${i}`, folderPath: `/p${i}`, createdAt: 1, updatedAt: 1 }))
  })
  f.events.sessions.emit({
    ready: true,
    sessions: [
      hostSession('ask', { ...tracked, title: 'Asks approval', projectId: 'p0', updatedAt: now - 1 * HOUR }),
      hostSession('quiz', { ...tracked, title: 'Asks a question', projectId: 'p0', updatedAt: now - 2 * HOUR }),
      hostSession('idle', { ...tracked, title: 'Idle in project', projectId: 'p1', updatedAt: now - 3 * HOUR }),
      ...Array.from({ length: options.loose ?? 3 }, (_, i) => hostSession(`loose${i}`, { ...tracked, title: `Loose ${i}`, updatedAt: now - (4 + i) * HOUR })),
      hostSession('old', { ...tracked, title: 'Old chat', updatedAt: now - 72 * HOUR }),
      hostSession('pin', { ...tracked, title: 'Pinned chat', pinned: true, updatedAt: now - 5 * HOUR })
    ],
    sideChats: []
  })
  app.chatNavigation.openSession('pin')
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app)
  const archived: string[] = []
  const ports = {
    project: { create: vi.fn(), rename: vi.fn(async () => {}), remove: vi.fn(async () => {}), reorder: vi.fn(async () => {}) },
    files: { createProjectDir: vi.fn() },
    homeDirectory: vi.fn(async () => '/tmp'),
    chooseDirectory: vi.fn(async () => undefined),
    reveal: vi.fn(async () => {}),
    schedules: { catalog: vi.fn(async () => [{ sessionId: 'loose1', status: 'active' }]), onChanged: () => () => {} },
    git: { status: vi.fn(async () => ({ branch: '' })), probe: vi.fn(), comparisonOptions: vi.fn(), checkout: vi.fn(), createBranch: vi.fn() }
  } as unknown as SidebarServices
  const shell = createShell(app, features, async () => {}, { sidebar: ports, layoutPreferences: layoutPreferencesService })
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  await act(async () =>
    root.render(h(StrictMode, null, h(ApplicationProvider, { application: app },
      h(CoreMessagesProvider, { messages: app.foundation.messages }, h(TooltipProvider, null, h(Sidebar, { application: app, shell }), h(SidebarDialogs, { app, shell }))))))
  )
  cleanups.push(async () => {
    await act(async () => root.unmount())
    shell.dispose(); features.dispose(); registry.dispose(); app.dispose(); element.remove()
  })
  const row = (id: string) => element.querySelector<HTMLElement>(`[data-session-row="${id}"]`)
  const press = (init: KeyboardEventInit) => act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init })) })
  return { ...f, app, shell, element, row, press, archived, registry }
}

it('session shortcuts step through the visible order, jump to the nth row and to the next chat needing attention', async () => {
  const f = await fixture()
  const current = () => f.app.workspace.store.getState().currentSessionId
  const order = visibleSessionIds(f.shell.sidebar.list())
  expect(order[0]).toBe('pin')
  await f.press({ key: '”', code: 'BracketRight', ctrlKey: true, altKey: true })
  expect(current()).toBe(order[1])
  await f.press({ key: '“', code: 'BracketLeft', ctrlKey: true, altKey: true })
  await f.press({ key: '“', code: 'BracketLeft', ctrlKey: true, altKey: true })
  // 首尾相接
  expect(current()).toBe(order.at(-1))
  await f.press({ key: '3', code: 'Digit3', ctrlKey: true })
  expect(current()).toBe(order[2])
  act(() => f.app.workspace.markUnread('loose2'))
  await f.press({ key: 'a', code: 'KeyA', ctrlKey: true, altKey: true })
  expect(current()).toBe('loose2')
  // 标为未读、置顶当前会话
  await f.press({ key: 'U', code: 'KeyU', ctrlKey: true, shiftKey: true })
  expect(f.services.session.markUnread).toHaveBeenLastCalledWith('loose2')
  expect(f.app.workspace.getSession('loose2')!.readState!.markedUnread).toBe(true)
  await f.press({ key: 'p', code: 'KeyP', ctrlKey: true, altKey: true })
  expect(f.services.session.pin).toHaveBeenCalledWith('loose2')
})

it('a chat a feature marks carries its icon while idle, gives way to status, and follows invalidate', async () => {
  const f = await fixture()
  let marked = new Set(['loose0'])
  const remove = f.registry.register({ id: 'assistant', name: () => 'Assistant', description: () => '', sessionMark: { marks: (id) => marked.has(id), icon: () => null, label: () => 'Created by the assistant' } })
  const mark = (id: string) => f.row(id)?.querySelector('[aria-label="Created by the assistant"]') ?? null
  await act(async () => {})
  expect(mark('loose0')).not.toBeNull()
  expect(mark('pin')).toBeNull()
  act(() => f.app.workspace.markUnread('loose0'))
  expect(mark('loose0')).toBeNull()
  act(() => f.app.workspace.markRead('loose0'))
  expect(mark('loose0')).not.toBeNull()
  marked = new Set()
  await act(async () => f.registry.invalidate())
  expect(mark('loose0')).toBeNull()
  remove()
})

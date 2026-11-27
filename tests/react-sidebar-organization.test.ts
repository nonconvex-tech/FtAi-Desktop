// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { createSidebar, type SidebarServices } from '@/stores/react/sidebar'
import { layoutPreferencesService } from '@/services/layout-preferences.service'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Sidebar } from '@/components/react/sidebar/Sidebar'
import { SidebarDialogs } from '@/components/react/sidebar/SidebarDialogs'
import { applicationFixture, approval, hostSession } from './helpers/react-application'

/**
 * 侧栏的组织方式、会话状态、「需要处理」视图、多选批量与会话快捷键（docs/features/sidebar-session-list.md 第一步）。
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

it('rows show approval and input-needed tags; a collapsed project sums them; the header counts what needs attention', async () => {
  const f = await fixture()
  // 提问要等会话接上运行流才进请求列表（interactions.routeQuestion），这里用两条审批；待输入的优先级见 sidebar-sessions 的单测
  await act(async () => {
    f.events.interaction.emit(approval('a1', 'ask'))
    f.events.interaction.emit(approval('a2', 'quiz'))
  })
  act(() => f.app.workspace.markUnread('loose0'))
  expect(f.row('ask')!.textContent).toContain('Approval')
  expect(f.row('loose0')!.querySelector('[aria-label="Unread reply"]')).not.toBeNull()
  // 空闲的会话：各分区行内都不显示相对时间（对齐 Codex）
  expect(f.row('loose1')!.textContent).toBe('Loose 1')
  expect(f.row('idle')!.textContent).toBe('Idle in project')
  // 头部数字：待审批、待输入与未读，运行中不计
  expect(f.element.querySelector('button[aria-label="Needs attention: 3"]')).not.toBeNull()
  // 项目收起后组头直接显示组内最高优先级的单个状态（对齐 Codex，不显示数字计数）
  act(() => f.shell.sidebar.toggle('project:p0'))
  expect(f.element.querySelector('[data-project-row="p0"]')!.textContent).toBe('Project 0Approval')
})

it('switching to one list renders a flat recent list without day splits or inline project names, and the choice is remembered', async () => {
  const f = await fixture()
  act(() => f.shell.sidebar.setOrganization('list'))
  const sections = [...f.element.querySelectorAll<HTMLElement>('[data-sidebar-section]')].map((s) => s.dataset.sidebarSection)
  expect(sections).toEqual(['pinned', 'chats'])
  // 单一列表不写行内项目名也不显示相对时间（对齐 Codex）
  expect(f.row('ask')!.textContent).toBe('Asks approval')
  expect(f.row('loose1')!.textContent).toBe('Loose 1')
  expect(localStorage.getItem('ftai.sidebar-organization')).toBe('list')
  // 重开的侧栏读回同一个选择
  const again = createSidebar(f.app, createFeatureHost(createFeatureRegistry(), f.app), layoutPreferencesService)
  expect(again.store.getState().organization).toBe('list')
  again.dispose()
})

it('the "Needs attention" view lists priority, pinned, then day groups with two-line context; a read chat stays until "Clear read"', async () => {
  const f = await fixture()
  await act(async () => {
    f.events.interaction.emit(approval('a1', 'ask'))
    f.events.interaction.emit(approval('a2', 'quiz'))
  })
  act(() => f.app.workspace.markUnread('loose0'))
  act(() => f.shell.sidebar.toggleAttention())
  const sections = [...f.element.querySelectorAll<HTMLElement>('[data-sidebar-section]')].map((s) => s.dataset.sidebarSection)
  expect(sections[0]).toBe('attention')
  expect(sections[1]).toBe('pinned')
  expect(sections[2]).toBe('today')
  // 双行副文本展示项目上下文
  expect(f.row('ask')!.querySelector('[data-session-secondary]')!.textContent).toBe('Project 0')
  const attention = () =>
    [...f.element.querySelectorAll<HTMLElement>('[data-sidebar-section="attention"] [data-session-row]')].map((row) => row.dataset.sessionRow)
  expect(attention()).toEqual(['ask', 'quiz', 'loose0'])
  // 打开未读的那条：它已读了，但留在分区里
  act(() => { f.app.chatNavigation.openSession('loose0') })
  expect(f.app.workspace.getSession('loose0')!.readState!.markedUnread).toBe(false)
  expect(f.services.session.markRead).toHaveBeenCalledWith('loose0')
  expect(attention()).toEqual(['ask', 'quiz', 'loose0'])
  const clear = [...f.element.querySelectorAll('button')].find((button) => button.textContent === 'Clear read')!
  await act(async () => clear.click())
  expect(attention()).toEqual(['ask', 'quiz'])
  // 退出视图回到普通列表；开关不保存
  act(() => f.shell.sidebar.toggleAttention())
  expect(f.element.querySelector('[data-sidebar-section="attention"]')).toBeNull()
})

it('"Chats" shows 10 at a time; a project beyond the first 5 stays when it has something pending', async () => {
  const f = await fixture({ projects: 8, loose: 13 })
  const chats = () => f.element.querySelectorAll('[data-sidebar-section="chats"] [data-session-row]').length
  // 13 条无项目会话加 old：先 10 条
  expect(chats()).toBe(10)
  const more = [...f.element.querySelectorAll('[data-sidebar-section="chats"] button')].find((b) => b.textContent === 'Expand') as HTMLButtonElement
  await act(async () => more.click())
  expect(chats()).toBe(14)
  // 截断的项目里有待审批时照常显示
  expect(f.element.querySelector('[data-project-group="p7"]')).toBeNull()
  await act(async () => f.events.sessions.emit({ ready: true, sessions: [hostSession('far', { projectId: 'p7' })], sideChats: [] }))
  await act(async () => f.events.interaction.emit(approval('a2', 'far')))
  expect(f.element.querySelector('[data-project-group="p7"]')).not.toBeNull()
  expect(f.element.querySelector('[data-project-group="p6"]')).toBeNull()
})

it('shift and ctrl clicks multi-select visible rows; Esc clears; batch archive confirms, archives once and undoes together', async () => {
  const f = await fixture()
  act(() => { f.app.chatNavigation.openSession('loose0') })
  const button = (id: string) => f.row(id)!.querySelector('[data-sidebar="menu-button"]') as HTMLButtonElement
  const click = (id: string, init: MouseEventInit = {}) => act(async () => { button(id).dispatchEvent(new MouseEvent('click', { bubbles: true, ...init })) })
  // 第一次 Shift 点击以当前会话为锚点
  await click('old', { shiftKey: true })
  expect([...f.shell.sidebar.store.getState().selection].sort()).toEqual(['loose0', 'loose1', 'loose2', 'old'])
  expect(f.app.workspace.store.getState().currentSessionId).toBe('loose0')
  await click('loose1', { ctrlKey: true })
  expect([...f.shell.sidebar.store.getState().selection].sort()).toEqual(['loose0', 'loose2', 'old'])
  expect(f.element.querySelector('[data-sidebar-batch]')!.textContent).toContain('3 selected')
  await f.press({ key: 'Escape' })
  expect(f.shell.sidebar.store.getState().selection.size).toBe(0)
  expect(f.element.querySelector('[data-sidebar-batch]')).toBeNull()

  // 五条里有一条在运行：确认框写明四条会归档、跳过运行中的那条、带定时任务的一并删除任务
  await act(async () => f.app.sessionOperations.setPinned('loose2', true))
  for (const id of ['loose0', 'loose1', 'loose2', 'old', 'idle']) await click(id, { ctrlKey: true })
  vi.spyOn(f.app.sessionOperations, 'canOperate').mockImplementation((id, action) => action !== 'archive' || id !== 'idle')
  const archiveButton = [...f.element.querySelectorAll('[data-sidebar-batch] button')].find((b) => b.textContent === 'Archive') as HTMLButtonElement
  await act(async () => archiveButton.click())
  const dialog = document.body.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('Archive 4 chats?')
  expect(dialog.textContent).toContain('1 scheduled task bound to them')
  expect(dialog.textContent).toContain("1 running chat won't be archived.")
  vi.restoreAllMocks()
  const confirm = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Archive') as HTMLButtonElement
  await act(async () => confirm.click())
  expect(f.services.session.archive.mock.calls.map(([id]) => id).sort()).toEqual(['loose0', 'loose1', 'loose2', 'old'])
  const notice = f.app.foundation.notices.store.getState().notice!
  expect(notice.message).toBe('Archived 4 chats')
  // 撤销恢复整批，原来置顶的仍置顶
  await act(async () => notice.actions![0]!.onClick())
  expect(f.services.session.unarchive.mock.calls.map(([id]) => id).sort()).toEqual(['loose0', 'loose1', 'loose2', 'old'])
  expect(f.services.session.pin).toHaveBeenCalledWith('loose2')
  expect(f.app.workspace.getSession('loose2')!.pinned).toBe(true)
})

it('session shortcuts step through the visible order, jump to the nth row and to the next chat needing attention', async () => {
  const f = await fixture()
  const current = () => f.app.workspace.store.getState().currentSessionId
  const order = f.shell.sidebar.store.getState().order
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

it('a turn that ended in error shows the error mark until read; one the user stopped is not unread', async () => {
  const f = await fixture()
  const now = Date.now()
  const end = (reason: string) => ({ readState: { lastTurnEnd: { at: now, reason }, readAt: 0, markedUnread: false } })
  await act(async () => f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('loose0', { title: 'Loose 0', ...end('error') }), hostSession('loose1', { title: 'Loose 1', ...end('aborted') })],
    sideChats: []
  }))
  expect(f.row('loose0')!.querySelector('[aria-label="Something went wrong"]')).not.toBeNull()
  expect(f.row('loose1')!.querySelector('[aria-label="Unread reply"]')).toBeNull()
  act(() => { f.app.chatNavigation.openSession('loose0') })
  expect(f.services.session.markRead).toHaveBeenCalledWith('loose0')
  expect(f.row('loose0')!.querySelector('[aria-label="Something went wrong"]')).toBeNull()
})

it('a chat a controller has open carries the open mark, named after the driving feature, until it stops driving', async () => {
  const f = await fixture()
  let driven = new Set(['loose1'])
  const remove = f.registry.register({ id: 'remote', name: () => 'Remote control', description: () => '', sessionDriver: { drives: (id) => driven.has(id) } })
  const mark = (id: string) => f.row(id)?.querySelector('[data-driven-mark] [aria-label]')?.getAttribute('aria-label') ?? null
  await act(async () => {})
  expect(mark('loose1')).toBe('Accessed from another device via Remote control')
  expect(mark('pin')).toBeNull()
  // 驱动的会话变了：功能 invalidate 后行上跟着变
  driven = new Set()
  await act(async () => f.registry.invalidate())
  expect(mark('loose1')).toBeNull()
  remove()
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

it('Codex alignment: single indicator hides schedule clock under unread, hover has only pin+archive, only active title double-click renames, auto-reveal expands collapsed project, and running chat prompts stop-and-archive', async () => {
  const f = await fixture()
  // 1. 单指示器：loose1 绑着活跃定时任务，空闲时显示时钟；标未读后时钟让位给未读圆点
  expect(f.row('loose1')!.querySelector('[aria-label="Has an active automation"]')).not.toBeNull()
  act(() => f.app.workspace.markUnread('loose1'))
  expect(f.row('loose1')!.querySelector('[aria-label="Unread reply"]')).not.toBeNull()
  expect(f.row('loose1')!.querySelector('[aria-label="Has an active automation"]')).toBeNull()

  // 2. hover 行内按钮只有置顶与归档，没有「更多」按钮
  expect(f.row('loose0')!.querySelector('button[aria-label="Pin chat"]')).not.toBeNull()
  expect(f.row('loose0')!.querySelector('button[aria-label="Archive chat"]')).not.toBeNull()
  expect(f.row('loose0')!.querySelector('button[aria-label="More"]')).toBeNull()

  // 3. 只有当前激活行双击标题才会弹出重命名，非激活行双击不弹
  const inactiveTitle = f.row('loose0')!.querySelector('[data-session-title]')!
  await act(async () => { inactiveTitle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  act(() => { f.app.chatNavigation.openSession('loose0') })
  await act(async () => { f.row('loose0')!.querySelector('[data-session-title]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Rename chat')
  const cancelBtn = [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement
  await act(async () => cancelBtn.click())

  // 4. 自动定位：收起 p1，切换到里面的 idle 会话，p1 自动展开并渲染出 idle
  act(() => f.shell.sidebar.toggle('project:p1'))
  expect(f.row('idle')).toBeNull()
  act(() => { f.app.chatNavigation.openSession('idle') })
  expect(f.shell.sidebar.isOpen('project:p1')).toBe(true)
  expect(f.row('idle')).not.toBeNull()

  // 5. 归档运行中会话：点击行内归档按钮弹出「停止并归档此对话？」，确认后停止并归档
  await act(async () => {
    f.app.chat.store.setState((state) => ({
      sessions: new Map(state.sessions).set('loose0', { ...state.sessions.get('loose0')!, running: true })
    }))
  })
  const archiveBtn = f.row('loose0')!.querySelector('button[aria-label="Archive chat"]') as HTMLButtonElement
  expect(archiveBtn.disabled).toBe(false)
  await act(async () => archiveBtn.click())
  const dialog = document.body.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('Stop and archive this chat?')
  // 模拟停止后变空闲，再点击确认按钮
  const stopSpy = vi.spyOn(f.app.sending, 'stop').mockImplementation(() => {
    f.app.chat.store.setState((state) => ({
      sessions: new Map(state.sessions).set('loose0', { ...state.sessions.get('loose0')!, running: false })
    }))
    return true
  })
  const confirmStop = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Stop and archive') as HTMLButtonElement
  await act(async () => confirmStop.click())
  expect(stopSpy).toHaveBeenCalledWith('loose0')
  expect(f.services.session.archive).toHaveBeenCalledWith('loose0')
})

it('Priority view avoids overflow-hidden around sticky content, marks multiline rows, prevents rapid double-click rename on inactive rows, and respects prevented Esc', async () => {
  const f = await fixture()

  // 1. 快速双击未激活行（先 detail=1 click 再 dblclick）只切换会话，不弹重命名弹窗
  const loose0Title = f.row('loose0')!.querySelector('[data-session-title]')!
  await act(async () => {
    loose0Title.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    loose0Title.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))
  })
  expect(f.app.workspace.store.getState().currentSessionId).toBe('loose0')
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()

  // 2. 多选时 defaultPrevented 的 Esc（如已被菜单/弹窗消费）不清空多选
  const btn = (id: string) => f.row(id)!.querySelector('[data-sidebar="menu-button"]') as HTMLButtonElement
  await act(async () => { btn('loose1').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })) })
  expect(f.shell.sidebar.store.getState().selection.has('loose1')).toBe(true)
  const preventedEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  preventedEsc.preventDefault()
  await act(async () => { window.dispatchEvent(preventedEsc) })
  expect(f.shell.sidebar.store.getState().selection.has('loose1')).toBe(true)
  await f.press({ key: 'Escape' })
  expect(f.shell.sidebar.store.getState().selection.size).toBe(0)

  // 3. 开启「需要处理」（Priority 视图）：粘顶内容不包在 overflow-hidden 里，双行条目带 data-multiline="true" 且动作按钮用 top-1.5
  await act(async () => f.shell.sidebar.toggleAttention())
  expect(f.element.querySelector('[data-sticky-sections="true"]')).not.toBeNull()
  const stickyContent = f.element.querySelector('[data-sidebar-section="attention"] .sidebar-sticky-content')!
  expect(stickyContent).not.toBeNull()
  expect(stickyContent.parentElement?.className ?? '').not.toContain('overflow-hidden')
  const priorityRow = f.row('loose0')!
  expect(priorityRow.querySelector('[data-sidebar="menu-button"]')?.getAttribute('data-multiline')).toBe('true')
  const actions = priorityRow.querySelector('[data-row-actions]')!
  expect(actions.className).toContain('top-1.5')
  expect(actions.className).not.toContain('top-1/2')
})

// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Sidebar } from '@/components/react/sidebar/Sidebar'
import { SearchDialog } from '@/components/react/sidebar/SearchDialog'
import { visibleSessionIds } from '@/lib/sidebar-list'
import { applicationFixture, hostSession } from './helpers/react-application'
import { renderFixture } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  }))
  const f = applicationFixture(),
    app = createApplication(f.services)
  await app.ready
  await app.foundation.preferences.setLocale('en-US')
  f.events.projects.emit({
    ready: true,
    projects: Array.from({ length: 8 }, (_, i) => ({
      id: `p${i}`,
      name: `Project ${i}`,
      folderPath: `/p${i}`,
      createdAt: 1,
      updatedAt: 1
    }))
  })
  f.events.sessions.emit({
    ready: true,
    sessions: [
      ...Array.from({ length: 8 }, (_, i) =>
        hostSession(`s${i}`, { title: `Search ${i}`, projectId: 'p0', updatedAt: 20 - i })
      ),
      hostSession('pin', { title: 'Pinned', pinned: true, projectId: 'p0' }),
      hostSession('loose', { title: 'Loose' }),
      hostSession('archived', { title: 'Search archived', archived: true })
    ],
    sideChats: []
  })
  app.chatNavigation.openSession('loose')
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app),
    shell = createShell(app, features)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  await act(async () =>
    root.render(
      h(
        StrictMode,
        null,
        h(
          ApplicationProvider,
          { application: app },
          h(
            CoreMessagesProvider,
            { messages: app.foundation.messages },
            h(
              TooltipProvider,
              null,
              h(Sidebar, { application: app, shell }),
              h(SearchDialog, { app, shell })
            )
          )
        )
      )
    )
  )
  cleanups.push(async () => {
    await act(async () => root.unmount())
    shell.dispose()
    features.dispose()
    registry.dispose()
    app.dispose()
    element.remove()
  })
  const click = async (el: Element | null) => {
    expect(el).not.toBeNull()
    await act(async () => (el as HTMLButtonElement).click())
  }
  return { ...f, app, shell, registry, features, element, click }
}

it('分组避免重复置顶，项目与项目内分页不同；折叠与设置重挂仍读同一偏好', async () => {
  const f = await fixture()
  expect(f.element.querySelectorAll('[data-session-row="pin"]')).toHaveLength(1)
  expect(f.element.querySelectorAll('[data-project-row]')).toHaveLength(5)
  expect(f.element.querySelectorAll('[data-project-group="p0"] [data-session-row]')).toHaveLength(5)

  // 文案保持原有键；不依赖翻译字符串选择真实分页按钮。
  const expand = (section: string) =>
    [...f.element.querySelectorAll<HTMLButtonElement>(`${section} button`)].find(
      (el) => el.textContent === f.app.foundation.messages.t('sidebar.expandItems')
    )!
  await f.click(expand('[data-project-group="p0"]'))
  expect(f.element.querySelectorAll('[data-project-group="p0"] [data-session-row]')).toHaveLength(8)
  await f.click(expand('[data-sidebar-section="projects"]'))
  expect(f.element.querySelectorAll('[data-project-row]')).toHaveLength(8)
  await f.click(f.element.querySelector('[data-project-row="p0"] [aria-expanded]'))
  expect(f.element.querySelector('[data-project-group="p0"] [data-session-row]')).toBeNull()
  expect(f.shell.sidebar.isOpen('project:p0')).toBe(false)
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
})

it('搜索 Mod+数字仅弹窗生效；输入法回车不选择，关闭后不残留处理器', async () => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.openSearch())
  const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!
  await act(async () => {
    f.shell.sidebar.setQuery('Search')
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })
    )
  })
  expect(f.shell.sidebar.store.getState().searchOpen).toBe(true)
  await act(async () =>
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true })
    )
  )
  expect(f.app.workspace.store.getState().currentSessionId).toBe('s1')
  expect(f.shell.sidebar.store.getState().searchOpen).toBe(false)
  // 关闭后 Mod+1 回到全局快捷键：打开侧栏可见的第一条（置顶的），不再按搜索结果选，也不重新打开搜索
  await act(async () =>
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true })
    )
  )
  expect(f.app.workspace.store.getState().currentSessionId).toBe(visibleSessionIds(f.shell.sidebar.list())[0])
  expect(f.shell.sidebar.store.getState().searchOpen).toBe(false)
})

it('正文命中并进结果，打开时带上要定位的消息；只命中标题的不定位', async () => {
  const f = await fixture()
  f.services.session.search.mockImplementation(async (_query, onResult) =>
    onResult({
      hits: [
        { sessionId: 'loose', matchKind: 'content', scattered: false, snippet: '聊到 Search 的一句', role: 'assistant', messageSeq: 7 },
        // 归档的不在界面的目录里，宿主那一刻还没过滤掉也不列出
        { sessionId: 'archived', matchKind: 'content', scattered: false, snippet: 'Search', role: 'user', messageSeq: 1 }
      ],
      indexing: false
    })
  )
  const rows = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await act(async () => { f.app.chatNavigation.openSession('s0') })
  await act(async () => f.shell.sidebar.openSearch())
  await act(async () => f.shell.sidebar.setQuery('Search'))
  // 标题不等正文：先按标题列出
  expect(rows()).toHaveLength(8)
  await act(async () => vi.runOnlyPendingTimers())
  expect(rows()).toHaveLength(9)

  // 换了词、新结果还没回来：旧词的会话不留在列表里，这时按回车什么都不打开
  await act(async () => f.shell.sidebar.setQuery('blueberry'))
  expect(rows()).toHaveLength(0)
  await act(async () => document.querySelector('[role="combobox"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect(f.app.workspace.store.getState().currentSessionId).toBe('s0')
  expect(f.shell.sidebar.store.getState().searchOpen).toBe(true)

  await act(async () => f.shell.sidebar.setQuery('Search'))
  await act(async () => vi.runOnlyPendingTimers())
  await act(async () => rows()[8]!.click())
  expect(f.app.workspace.store.getState().currentSessionId).toBe('loose')
  expect(f.app.chatNavigation.store.getState().target).toEqual({ sessionId: 'loose', messageSeq: 7, role: 'assistant', terms: ['search'] })
  // 历史还没读完就后退：定位作废，再前进回来不会突然滚走
  await act(async () => f.shell.history.back())
  expect(f.app.workspace.store.getState().currentSessionId).toBe('s0')
  await act(async () => f.shell.history.forward())
  expect(f.app.workspace.store.getState().currentSessionId).toBe('loose')
  expect(f.app.chatNavigation.store.getState().target).toBeNull()

  await act(async () => f.shell.sidebar.openSearch())
  await act(async () => f.shell.sidebar.setQuery('Search 3'))
  await act(async () => rows()[0]!.click())
  expect(f.app.workspace.store.getState().currentSessionId).toBe('s3')
  expect(f.app.chatNavigation.store.getState().target).toBeNull()
})

it('功能会话组只加载一次，默认折叠；撤销后成员回平铺，不遗留旧行', async () => {
  const f = await fixture(),
    load = vi.fn(async () => {}),
    Row = ({ open }: { open: boolean }) =>
      h('button', { type: 'button', 'data-proof-group': true }, open ? 'close group' : 'open group')
  let remove!: () => void
  await act(async () => {
    remove = f.registry.register({
      id: 'groups-proof',
      name: () => '',
      description: () => '',
      sessionGroups: {
        load,
        groupOf: (id) => (['s0', 's1'].includes(id) ? { id: 'one', createdAt: 1 } : null),
        orderSessions: (_id, sessions) => [...sessions],
        defaultOpen: () => false,
        row: Row
      }
    })
  })
  expect(load).toHaveBeenCalledTimes(1)
  expect(f.element.querySelector('[data-session-row="s0"]')).toBeNull()
  await f.click(f.element.querySelector('[data-proof-group]'))
  expect(f.element.querySelector('[data-session-row="s0"]')).not.toBeNull()
  await act(async () => remove())
  expect(f.element.querySelector('[data-proof-group]')).toBeNull()
  expect(f.element.querySelector('[data-session-row="s0"]')).not.toBeNull()
})

it('会话目录未就绪时只显示骨架；「对话」组只收无项目会话，项目已不在目录里的会话不并入', async () => {
  const f = await renderFixture()
  cleanups.push(f.dispose)
  f.events.sessions.emit({
    ready: true,
    sessions: [
      hostSession('free', { title: 'Free' }),
      hostSession('orphan', { title: 'Orphan', projectId: 'gone' })
    ],
    sideChats: []
  })
  await f.render(h(Sidebar, { application: f.app, shell: f.shell }))
  expect(f.el.querySelector('[aria-busy="true"]')).toBeNull()
  expect(f.el.querySelector('[data-sidebar-section="chats"] [data-session-row="free"]')).not.toBeNull()
  expect(f.el.querySelector('[data-session-row="orphan"]')).toBeNull()
  // 启动阶段侧栏已挂载，目录首次到齐前（workspace.ready 为 false）不先闪出空分组文案。
  await act(async () => f.app.workspace.store.setState({ ready: false }))
  expect(f.el.querySelector('[aria-busy="true"]')).not.toBeNull()
  expect(f.el.querySelector('[data-sidebar-section]')).toBeNull()
})

it('上下文子列表置顶展示时保留下方项目与对话可见可交互，撤掉后恢复常规布局', async () => {
  const f = await renderFixture()
  cleanups.push(f.dispose)
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('free', { title: 'Free chat' })],
    sideChats: []
  })
  const pane = h('aside', { 'data-test-context': 'automations' }, 'Scheduled tasks')
  await f.render(h(Sidebar, { application: f.app, shell: f.shell, contextPane: pane }))

  expect(f.el.querySelector('.react-shell-context-pane [data-test-context="automations"]')).not.toBeNull()
  expect(f.el.querySelector('[data-sidebar-context-divider]')).not.toBeNull()
  const keepalive = f.el.querySelector<HTMLElement>('.react-shell-sidebar-keepalive')!
  expect(keepalive.hidden).toBe(false)
  expect(keepalive.hasAttribute('inert')).toBe(false)
  expect(f.el.querySelector('[data-session-row="free"]')).not.toBeNull()

  await f.render(h(Sidebar, { application: f.app, shell: f.shell, contextPane: null }))
  expect(f.el.querySelector('.react-shell-context-pane')).toBeNull()
  expect(f.el.querySelector('[data-sidebar-context-divider]')).toBeNull()
  expect(f.el.querySelector('[data-session-row="free"]')).not.toBeNull()
})

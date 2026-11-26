// @vitest-environment jsdom
import { act, createElement as h, Profiler, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createWorkbench } from '@/stores/react/workbench'
import { createWorkspace } from '@/stores/react/workspace'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { AppShell } from '@/components/react/AppShell'
import { createMarkdown } from '@/composables/react/markdown'
import { createMessages } from '@/i18n/react'
import type { AutomationServices } from '@/stores/react/automations'
import { hostSession } from './helpers/react-application'
import { scheduledTask } from './helpers/react-automations'
import { workbenchFixture } from './helpers/react-workbench'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/platform-info', () => ({ isMac: true, isWindows: false }))

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

async function shellFixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  }))
  const observers = new Set<object>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {
        observers.add(this)
      }
      unobserve() {}
      disconnect() {
        observers.delete(this)
      }
    }
  )
  vi.stubGlobal('CSS', { escape: (value: string) => value })

  const rect = (x: number, y: number, width: number, height: number) => ({
    x,
    y,
    left: x,
    top: y,
    width,
    height,
    right: x + width,
    bottom: y + height,
    toJSON() {}
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.closest('[hidden]')) return rect(0, 0, 0, 0)
    return this.classList.contains('react-panel-workspace')
      ? rect(300, 44, 1140, 856)
      : rect(0, 0, 520, 600)
  })

  const f = workbenchFixture()
  const task = scheduledTask('task-1', { sessionId: 'scheduled', title: 'Daily check', prompt: 'check repo' })
  const automations: AutomationServices = {
    schedules: {
      catalog: vi.fn(async () => [task]),
      onChanged: vi.fn(() => () => {}),
      create: vi.fn(async () => task),
      update: vi.fn(async () => task),
      pause: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      trigger: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      transfer: vi.fn(async () => {}),
      history: vi.fn(async () => ({ records: [] })),
      deliveryOutcome: vi.fn(async () => 'completed' as const)
    },
    session: f.services.session,
    tracking: {
      trackScheduleCreate: vi.fn(),
      trackScheduleUpdate: vi.fn(),
      trackScheduleToggle: vi.fn(),
      trackScheduleRunNow: vi.fn(),
      trackScheduleDelete: vi.fn()
    }
  }
  f.services.automations = automations
  f.services.sessionOperations.schedules = automations.schedules
  const listDir = vi.fn(async (_root: string, dir: string) => {
    if (dir === '/repo') {
      return [
        { name: 'src', path: '/repo/src', isDirectory: true },
        { name: 'README.md', path: '/repo/README.md', isDirectory: false }
      ]
    }
    if (dir === '/repo/src') {
      return [{ name: 'index.ts', path: '/repo/src/index.ts', isDirectory: false }]
    }
    return []
  })
  f.workbench.tree.listDir = listDir
  f.services.workbench = f.workbench
  f.services.content.files.read.mockResolvedValue({
    exists: true,
    isFile: true,
    isDirectory: false,
    tooLarge: false,
    sizeBytes: 120,
    text: Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = ${i + 1}`).join('\n'),
    mimeType: 'text/typescript',
    base64: null
  })

  const app = createApplication(f.services)
  await app.ready
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('a', { title: 'Perf chat', cwd: '/repo' }), hostSession('scheduled')],
    sideChats: []
  })
  app.workspace.selectSession('a')
  app.workspace.updateMessages('a', () => [
    {
      id: 'm1',
      sessionId: 'a',
      role: 'assistant',
      content: 'Initial response with `code`',
      createdAt: 1,
      status: 'done'
    }
  ])

  const registry = createFeatureRegistry()
  const features = createFeatureHost(registry, app)
  const shell = createShell(app, features)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  let commits = 0
  const onRender = () => {
    commits += 1
  }

  await act(async () => {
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
              h(
                Profiler,
                { id: 'shell', onRender },
                h(AppShell, { application: app, features, shell })
              )
            )
          )
        )
      )
    )
  })
  await act(async () => {
    shell.panels.setSize(1140, 856, 300, 44)
  })

  cleanups.push(async () => {
    await act(async () => root.unmount())
    shell.dispose()
    features.dispose()
    registry.dispose()
    app.dispose()
    element.remove()
    expect(observers.size).toBe(0)
  })

  return {
    ...f,
    app,
    features,
    registry,
    shell,
    element,
    listDir,
    resetCommits: () => {
      commits = 0
    },
    getCommits: () => commits
  }
}

it('切到定时任务后左栏动画期 panels.setSize 不触发无效外壳提交，且跨视图切换不播放右栏宽度退场动画', async () => {
  const f = await shellFixture()
  const animateCalls: Array<{ target: HTMLElement; props: string[] }> = []
  const animateMock = vi.fn(function (this: HTMLElement, frames: Keyframe[]) {
    const props = [...new Set((frames ?? []).flatMap((frame) => Object.keys(frame)))]
    animateCalls.push({ target: this, props })
    return {
      finished: Promise.resolve(),
      cancel: vi.fn()
    } as unknown as Animation
  })
  HTMLElement.prototype.animate = animateMock

  await act(async () => {
    f.shell.panels.openFile('/repo/src/index.ts', 'a')
  })
  await vi.waitFor(() => {
    expect(f.element.querySelectorAll('[data-source-line]').length).toBe(120)
  })

  // 同视图手动收起/展开右栏：仍正常触发面板宽度过渡动画
  animateCalls.length = 0
  await act(async () => {
    f.shell.panels.toggleSide()
  })
  expect(animateCalls.some((item) => item.props.includes('width'))).toBe(true)

  await act(async () => {
    f.shell.panels.toggleSide()
  })
  animateCalls.length = 0

  // 跨一级视图切换（首页 -> 定时任务）：不播放右栏宽度挤压退场动画
  await act(async () => {
    f.shell.openAutomations()
  })
  expect(animateCalls.some((item) => item.props.includes('width'))).toBe(false)
  await vi.waitFor(() => {
    expect(f.element.textContent).toContain('Daily check')
  })

  // 模拟左栏 240ms 宽度过渡的连续 panels.setSize：右栏关闭时不触发 AppShell/PanelWorkspace/AutomationsView 冗余提交
  f.resetCommits()
  await act(async () => {
    for (let i = 1; i <= 15; i += 1) {
      f.shell.panels.setSize(1140 + i * 16, 856, 300 - i * 16, 44)
    }
  })
  expect(f.getCommits()).toBe(0)
})

it('文件树 reveal 对已加载目录保持幂等，不重复请求 listDir', async () => {
  const f = await shellFixture()
  const tree = f.app.workbench.tree('/repo')

  await tree.reveal('/repo/src/index.ts')
  const callsAfterFirst = f.listDir.mock.calls.length
  expect(callsAfterFirst).toBeGreaterThanOrEqual(2)

  // 再次 reveal 同一路径（例如切视图返回或重复点开文件）：已缓存目录不重复发 IPC
  await tree.reveal('/repo/src/index.ts')
  expect(f.listDir.mock.calls.length).toBe(callsAfterFirst)
})

it('主对话与侧栏跨一级视图保活：切到定时任务再返回不重建 DOM、保留草稿，且隐藏期屏蔽 Esc 停止', async () => {
  const f = await shellFixture()
  const stop = vi.spyOn(f.app.sending, 'stop').mockReturnValue(true)
  await act(async () => {
    await f.app.chat.ensureHistory('a')
    f.app.chat.store.setState((state) => ({
      sessions: new Map(state.sessions).set('a', {
        ...state.sessions.get('a')!,
        running: true
      })
    }))
    f.app.composer.setText('a', 'keep alive draft')
  })

  const chatMainBefore = f.element.querySelector('[data-chat-main]')
  const sidebarBefore = f.element.querySelector('[data-sidebar="sidebar"]')
  expect(chatMainBefore).not.toBeNull()
  expect(sidebarBefore).not.toBeNull()

  // 切到定时任务：主对话与侧栏仍留在 DOM 中但处于 inert + aria-hidden，不响应两次 Esc
  await act(async () => {
    f.shell.openAutomations()
  })
  expect(f.element.contains(chatMainBefore)).toBe(true)
  expect(f.element.querySelector('[data-chat-main]:not([aria-hidden] [data-chat-main])')).not.toBe(chatMainBefore)
  expect(f.element.querySelector('[data-sidebar="sidebar"]')).toBe(sidebarBefore)
  expect(chatMainBefore?.closest('[inert]')).not.toBeNull()
  expect(chatMainBefore?.closest('[aria-hidden="true"]')).not.toBeNull()
  expect(sidebarBefore?.closest('[inert]')).not.toBeNull()

  const pressEsc = () =>
    act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
  await pressEsc()
  await pressEsc()
  expect(stop).not.toHaveBeenCalled()

  // 切回首页：复用同一 DOM 节点与草稿，且两次 Esc 恢复停止当前会话
  await act(async () => {
    f.shell.openHome()
  })
  expect(f.element.querySelector('[data-chat-main]')).toBe(chatMainBefore)
  expect(f.element.querySelector('[data-sidebar="sidebar"]')).toBe(sidebarBefore)
  expect(chatMainBefore?.closest('[inert]')).toBeNull()
  expect(f.app.workspace.drafts.get('a').draft).toBe('keep alive draft')

  await pressEsc()
  expect(stop).not.toHaveBeenCalled()
  await pressEsc()
  expect(stop).toHaveBeenCalledWith('a')
})

it('已安排页查看同一会话时不会覆盖首页的滚动位置', async () => {
  const fixture = await shellFixture()
  await act(async () => {
    fixture.app.workspace.selectSession('scheduled')
    fixture.shell.openAutomations()
  })
  // 首次进入已安排页不自动选中任务，这里手动打开同一会话的任务。
  await vi.waitFor(() => expect(fixture.app.automations!.task('task-1')).toBeTruthy())
  await act(async () => fixture.app.automations!.select(fixture.app.automations!.task('task-1')!))
  const scheduledList = fixture.element.querySelector<HTMLElement>('.react-panel-workspace [data-chat-message-list]:not([inert] *)')!
  expect(scheduledList).toBeTruthy()
  await act(async () => {
    fixture.app.workspace.setScrollTop('scheduled', 40)
    scheduledList.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
    scheduledList.scrollTop = 100
    scheduledList.dispatchEvent(new Event('scroll'))
  })
  expect(fixture.app.workspace.scrollTop('scheduled')).toBe(40)
})

it('流式消息更新不触发已打开文件面板的源码 DOM 重建', async () => {
  const f = await shellFixture()
  await act(async () => {
    f.shell.panels.openFile('/repo/src/index.ts', 'a')
  })
  await vi.waitFor(() => {
    expect(f.element.querySelectorAll('[data-source-line]').length).toBe(120)
  })
  const firstLine = f.element.querySelector('[data-source-line="1"]')
  const lastLine = f.element.querySelector('[data-source-line="120"]')
  const treeItem = f.element.querySelector('[role="treeitem"]')

  await act(async () => {
    for (let i = 0; i < 10; i += 1) {
      f.app.workspace.updateMessages('a', (messages) => [
        ...messages.slice(0, -1),
        {
          ...messages[messages.length - 1]!,
          content: `streaming chunk ${i}`,
          status: 'streaming'
        }
      ])
    }
  })

  expect(f.element.querySelector('[data-source-line="1"]')).toBe(firstLine)
  expect(f.element.querySelector('[data-source-line="120"]')).toBe(lastLine)
  expect(f.element.querySelector('[role="treeitem"]')).toBe(treeItem)
})

it('共享 Markdown 引擎按语言输出文案互不串味，静态正文命中缓存而本机图片仍按实例读取', async () => {
  const zh = createMessages('zh-CN')
  const en = createMessages('en-US')
  const zhParser = createMarkdown(zh.t)
  const enParser = createMarkdown(en.t)
  const sample = '| A | B |\n| - | - |\n| 1 | 2 |\n\n```text\nhello\n```'
  const readImage = vi.fn(async () => 'data:image/png;base64,AAAA')

  // 先等代码高亮模块就绪，确保命中高亮完成态缓存
  const warm = zhParser.prepare(sample, { locale: 'zh-CN', readImage })
  if (warm.resolve) await warm.resolve()

  const zhFirst = zhParser.prepare(sample, { locale: 'zh-CN', readImage })
  const zhSecond = zhParser.prepare(sample, { locale: 'zh-CN', readImage })
  const enFirst = enParser.prepare(sample, { locale: 'en-US', readImage })

  // 中英文文案隔离
  const zhHtml = zhFirst.nodes.map((node) => ('html' in node ? node.html : '')).join('')
  const enHtml = enFirst.nodes.map((node) => ('html' in node ? node.html : '')).join('')
  expect(zhHtml).toContain(zh.t('chat.table.copy'))
  expect(enHtml).toContain(en.t('chat.table.copy'))
  expect(zhHtml).not.toEqual(enHtml)

  // 同语言同内容的非流式静态文档复用缓存节点
  expect(zhSecond.nodes).toBe(zhFirst.nodes)

  // 含本机图片的文档不走跨实例静态缓存：新实例必须重新读取文件
  const imgParserA = createMarkdown(en.t)
  const imgParserB = createMarkdown(en.t)
  await imgParserA.render('![pic](./pic.png)', { cwd: '/repo', locale: 'en-US', readImage })
  await imgParserB.render('![pic](./pic.png)', { cwd: '/repo', locale: 'en-US', readImage })
  expect(readImage).toHaveBeenCalledTimes(2)

  zh.dispose()
  en.dispose()
})

it('审阅控制器 refresh 采用 stale-while-revalidate：未变更时不清空重建 contents，仅更新变更项并清理已移除文件', async () => {
  const f = workbenchFixture()
  f.services.workbench = f.workbench
  const diffA = '@@ -1 +1 @@\n-oldA\n+newA\n'
  const diffB = '@@ -1 +1 @@\n-oldB\n+newB\n'
  const diffA2 = '@@ -1 +1 @@\n-oldA\n+updatedA\n'
  let changes = [
    {
      path: 'src/a.ts',
      oldPath: null,
      indexStatus: ' ',
      worktreeStatus: 'M',
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false
    },
    {
      path: 'src/b.ts',
      oldPath: null,
      indexStatus: ' ',
      worktreeStatus: 'M',
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false
    }
  ]
  let currentDiffA = diffA
  let currentAfterA = 'newA'
  f.mocks.git.statusPage.mockImplementation(async () => ({
    repoRoot: '/repo',
    branch: 'main',
    changes,
    total: changes.length,
    nextOffset: null
  }))
  f.mocks.git.diff.mockImplementation(async (_cwd: string, path: string) =>
    path === 'src/a.ts' ? currentDiffA : diffB
  )
  f.mocks.git.fileVersions.mockImplementation(async (_cwd: string, path: string) => ({
    old: { exists: true, text: path === 'src/a.ts' ? 'oldA' : 'oldB', base64: null, mimeType: null, tooLarge: false },
    new: { exists: true, text: path === 'src/a.ts' ? currentAfterA : 'newB', base64: null, mimeType: null, tooLarge: false }
  }))

  const workspace = createWorkspace(
    f.services.foundation.persistence,
    f.services.session,
    (key) => key
  )
  await workspace.hydrate()
  workspace.applyCatalog({
    ready: true,
    sessions: [hostSession('a', { cwd: '/repo' })],
    sideChats: []
  })
  const workbench = createWorkbench(f.workbench, workspace)
  const controller = workbench.review({
    sessionId: 'a',
    cwd: '/repo',
    project: true,
    scope: 'unstaged',
    showWhitespace: true
  })
  cleanups.push(async () => {
    controller.dispose()
    workbench.dispose()
    workspace.dispose()
  })

  await controller.setVisible(true)
  expect(controller.store.getState().entries.map((e) => e.path)).toEqual(['src/a.ts', 'src/b.ts'])
  for (const entry of controller.store.getState().entries) await controller.load(entry)
  const firstContents = controller.store.getState().contents
  const firstEntryA = firstContents.get('src/a.ts')
  const firstEntryB = firstContents.get('src/b.ts')
  expect(firstEntryA?.diff).toBe(diffA)
  expect(firstEntryB?.diff).toBe(diffB)

  // 模拟切走再切回：refresh 期间不得清空 contents，且后台校验未变化时保持原 Map 与条目引用
  let wipedDuringRefresh = false
  const unsub = controller.store.subscribe((s) => {
    if (s.contents.size === 0) wipedDuringRefresh = true
  })
  await controller.setVisible(false)
  await controller.setVisible(true)
  for (const entry of controller.store.getState().entries) await controller.load(entry)
  unsub()
  expect(wipedDuringRefresh).toBe(false)
  expect(controller.store.getState().contents).toBe(firstContents)
  expect(controller.store.getState().contents.get('src/a.ts')).toBe(firstEntryA)
  expect(controller.store.getState().contents.get('src/b.ts')).toBe(firstEntryB)

  // 文件 A 改动且文件 B 被移除：A 更新为新 diff，B 被裁剪
  currentDiffA = diffA2
  currentAfterA = 'updatedA'
  changes = [
    {
      path: 'src/a.ts',
      oldPath: null,
      indexStatus: ' ',
      worktreeStatus: 'M',
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false
    }
  ]
  await controller.refresh()
  for (const entry of controller.store.getState().entries) await controller.load(entry)
  expect(controller.store.getState().contents.get('src/a.ts')?.diff).toBe(diffA2)
  expect(controller.store.getState().contents.has('src/b.ts')).toBe(false)
})

it('审阅面板打开时在首页与定时任务间来回切换：未变更的 diff 行 DOM 节点保持原位不重建', async () => {
  const f = await shellFixture()
  f.mocks.git.statusPage.mockResolvedValue({
    repoRoot: '/repo',
    branch: 'main',
    changes: [
      {
        path: 'src/a.ts',
        oldPath: null,
        indexStatus: ' ',
        worktreeStatus: 'M',
        staged: false,
        unstaged: true,
        untracked: false,
        conflicted: false
      }
    ],
    total: 1,
    nextOffset: null
  })
  f.mocks.git.diff.mockResolvedValue('@@ -1 +1 @@\n-before\n+after\n')
  f.mocks.git.fileVersions.mockResolvedValue({
    old: { exists: true, text: 'before', base64: null, mimeType: null, tooLarge: false },
    new: { exists: true, text: 'after', base64: null, mimeType: null, tooLarge: false }
  })
  await act(async () => {
    const sessions = new Map(f.app.workspace.store.getState().sessions)
    sessions.set('a', { ...sessions.get('a')!, projectId: 'p', cwd: '/repo' })
    f.app.workspace.store.setState({
      sessions,
      projects: [{ id: 'p', name: 'repo', folderPath: '/repo' } as never]
    })
    f.shell.panels.setReviewState(f.shell.panels.store.getState().scopeKey!, { scope: 'unstaged' })
    f.shell.panels.openReview('a')
  })
  await vi.waitFor(() => {
    expect(f.element.querySelectorAll('[data-review-row]').length).toBeGreaterThanOrEqual(2)
  })
  const rowsBefore = [...f.element.querySelectorAll('[data-review-row]')]

  await act(async () => {
    f.shell.openAutomations()
  })
  await act(async () => {
    f.shell.openHome()
  })
  await vi.waitFor(() => {
    const body = f.element.querySelector('.react-panel-body:not([hidden])')
    expect(body?.querySelectorAll('[data-review-row]').length).toBe(rowsBefore.length)
  })
  const rowsAfter = [...f.element.querySelectorAll('[data-review-row]')]
  expect(rowsAfter).toEqual(rowsBefore)
})

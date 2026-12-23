// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  moveProjectWithinDevice,
  orderPinnedItems,
  orderPinnedSessions,
  pinnedProjectKey,
  pinnedSessionKey,
  reorderPinnedOrder,
  resolveProjectInsertBefore,
  sanitizePinnedOrder,
  type PinnedItemKey
} from '@/lib/sidebar-order'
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
import { shouldCancelSidebarPointerMove } from '@/components/react/sidebar/SidebarSortable'
import { visibleSessionIds } from '@/lib/sidebar-list'
import type { Project, Session } from '@/types'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
  document.body.replaceChildren()
})

const makeSession = (id: string, updatedAt = 100): Session => ({
  id,
  projectId: null,
  title: id,
  updatedAt,
  pinned: true
})

const makeProject = (id: string, options: Partial<Project> = {}): Project => ({
  id,
  name: `Project ${id}`,
  folderPath: `/${id}`,
  createdAt: 1,
  updatedAt: 1,
  ...options
})

describe('sidebar-order 纯逻辑', () => {
  it('清洗置顶顺序键：过滤非法项并去重', () => {
    expect(
      sanitizePinnedOrder([
        'session:a',
        'project:p1',
        'session:a',
        'session:',
        'project:',
        'invalid:x',
        42,
        null
      ])
    ).toEqual(['session:a', 'project:p1'])
    expect(sanitizePinnedOrder('not-an-array')).toEqual([])
  })

  it('无持久化顺序时沿用默认布局（置顶对话在上、置顶项目在下）；有顺序时支持混排且新置顶项排最前', () => {
    const sessions = [makeSession('s1', 200), makeSession('s2', 100)]
    const projects = [makeProject('p1', { pinned: true }), makeProject('p2', { pinned: true })]

    expect(orderPinnedItems([], sessions, projects).map((item) => item.key)).toEqual([
      'session:s1',
      'session:s2',
      'project:p1',
      'project:p2'
    ])

    const saved: PinnedItemKey[] = ['project:p2', 'session:s2', 'project:p1']
    expect(orderPinnedItems(saved, sessions, projects).map((item) => item.key)).toEqual([
      'session:s1', // 未在 saved 中的新置顶项排最前
      'project:p2',
      'session:s2',
      'project:p1'
    ])
  })

  it('置顶区拖拽重排保留暂不可见的远程项顺序，且前后拖结果与视觉一致', () => {
    const saved: PinnedItemKey[] = ['session:a', 'session:offline', 'project:p1', 'session:b']
    const visible: PinnedItemKey[] = ['session:a', 'project:p1', 'session:b']

    // 向后拖：session:a 拖到 project:p1 位置（排到 project:p1 之后）
    const afterForward = reorderPinnedOrder(saved, visible, 'session:a', 'project:p1')
    expect(afterForward).toEqual(['session:offline', 'project:p1', 'session:a', 'session:b'])

    // 向前拖：session:b 拖到 project:p1 位置（排到 project:p1 之前）
    const afterBackward = reorderPinnedOrder(afterForward, ['project:p1', 'session:a', 'session:b'], 'session:b', 'project:p1')
    expect(afterBackward).toEqual(['session:offline', 'session:b', 'project:p1', 'session:a'])
  })

  it('需要处理视图的置顶会话顺序复用混排顺序', () => {
    const sessions = [makeSession('s1', 300), makeSession('s2', 200), makeSession('s3', 100)]
    const saved: PinnedItemKey[] = ['project:p1', 'session:s3', 'session:s1']
    expect(orderPinnedSessions(saved, sessions).map((s) => s.id)).toEqual(['s2', 's3', 's1'])
  })

  it('项目分页截断时精确换算 workspace.insertBefore 锚点，拖至可见末尾不掉出截断区', () => {
    const all = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']
    const visible = ['p0', 'p1', 'p2', 'p3', 'p4', 'p7']

    // 把 p0 拖到 p4 位置：应插在 p5 之前（排第 5 位），而不是传 null 扔到 p7 之后
    expect(resolveProjectInsertBefore(all, visible, 'p0', 'p4')).toEqual({
      changed: true,
      beforeProjectId: 'p5'
    })
    // 把 p0 拖到 p7（末项）位置：传 null 移到末尾
    expect(resolveProjectInsertBefore(all, visible, 'p0', 'p7')).toEqual({
      changed: true,
      beforeProjectId: null
    })
    // 把 p7 向前拖到 p1 位置：插在 p1 之前
    expect(resolveProjectInsertBefore(all, visible, 'p7', 'p1')).toEqual({
      changed: true,
      beforeProjectId: 'p1'
    })
    // 拖到自己身上：不变化
    expect(resolveProjectInsertBefore(all, visible, 'p1', 'p1')).toEqual({
      changed: false,
      beforeProjectId: null
    })
  })

  it('同设备乐观移动项目不跨设备越界', () => {
    const projects = [
      makeProject('l1'),
      makeProject('l2'),
      makeProject('r1', { device: 'dev-1' }),
      makeProject('r2', { device: 'dev-1' })
    ]
    // 本机项目 l1 移到本机末尾（beforeProjectId = null）应停在 l2 后、r1 前
    expect(moveProjectWithinDevice(projects, 'l1', null).map((p) => p.id)).toEqual(['l2', 'l1', 'r1', 'r2'])
    // 拒绝跨设备锚点
    expect(moveProjectWithinDevice(projects, 'l1', 'r1').map((p) => p.id)).toEqual(['l1', 'l2', 'r1', 'r2'])
    // 远程设备项目 r2 移到 r1 之前
    expect(moveProjectWithinDevice(projects, 'r2', 'r1').map((p) => p.id)).toEqual(['l1', 'l2', 'r2', 'r1'])
  })
})

describe('侧边栏置顶混排与项目拖拽集成行为', () => {
  async function mountSidebar(options: {
    saved?: Record<string, unknown>
    projects?: { id: string; name: string; folderPath: string; createdAt: number; updatedAt: number; device?: string }[]
    sessions?: ReturnType<typeof hostSession>[]
    reorderMock?: ReturnType<typeof vi.fn>
  } = {}) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))

    const f = applicationFixture()
    const storeMap = new Map<string, unknown>(Object.entries(options.saved ?? {}))
    f.services.foundation.persistence.get.mockImplementation(async (key, fallback) =>
      storeMap.has(key) ? (storeMap.get(key) as typeof fallback) : fallback
    )
    f.services.foundation.persistence.set.mockImplementation(async (key, value) => {
      storeMap.set(key, structuredClone(value))
    })

    const app = createApplication(f.services)
    await app.ready
    await app.foundation.preferences.setLocale('en-US')

    f.events.projects.emit({
      ready: true,
      projects: options.projects ?? [
        { id: 'p0', name: 'Project 0', folderPath: '/p0', createdAt: 1, updatedAt: 1 },
        { id: 'p1', name: 'Project 1', folderPath: '/p1', createdAt: 1, updatedAt: 1 },
        { id: 'p2', name: 'Project 2', folderPath: '/p2', createdAt: 1, updatedAt: 1 }
      ]
    })
    f.events.sessions.emit({
      ready: true,
      sessions: options.sessions ?? [
        hostSession('s1', { title: 'Pinned 1', pinned: true, updatedAt: 200 }),
        hostSession('s2', { title: 'Pinned 2', pinned: true, updatedAt: 100 }),
        hostSession('u1', { title: 'Unpinned 1', projectId: 'p0', updatedAt: 150 })
      ],
      sideChats: []
    })

    const reorder = options.reorderMock ?? vi.fn(async () => {})
    const ports = {
      project: {
        create: vi.fn(),
        rename: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
        reorder
      },
      files: { createProjectDir: vi.fn() },
      homeDirectory: vi.fn(async () => '/tmp'),
      chooseDirectory: vi.fn(async () => undefined),
      reveal: vi.fn(async () => {}),
      schedules: { catalog: vi.fn(async () => []), onChanged: () => () => {} },
      git: { status: vi.fn(async () => ({ branch: '' })), probe: vi.fn(), comparisonOptions: vi.fn(), checkout: vi.fn(), createBranch: vi.fn() }
    } as unknown as SidebarServices

    const registry = createFeatureRegistry()
    const features = createFeatureHost(registry, app)
    const shell = createShell(app, features, async () => {}, { sidebar: ports, layoutPreferences: layoutPreferencesService })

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
            h(CoreMessagesProvider, { messages: app.foundation.messages }, h(TooltipProvider, null, h(Sidebar, { application: app, shell })))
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

    const pinnedDomKeys = () =>
      [...element.querySelectorAll<HTMLElement>('[data-sidebar-section="pinned"] [data-sortable-id]')].map(
        (el) => el.dataset.sortableId!
      )
    const projectDomIds = () =>
      [...element.querySelectorAll<HTMLElement>('[data-sidebar-section="projects"] [data-project-group]')].map(
        (el) => el.dataset.projectGroup!
      )

    return { ...f, app, shell, element, storeMap, reorder, pinnedDomKeys, projectDomIds }
  }

  it('置顶区支持对话与项目混排、持久化恢复、发新消息不打乱顺序，且新置顶排最前', async () => {
    const f = await mountSidebar({
      saved: { 'project:pinned-ids': ['p0'] }
    })

    // 初始默认顺序：置顶对话在上（s1, s2），置顶项目在下（p0）
    expect(f.pinnedDomKeys()).toEqual(['session:s1', 'session:s2', 'project:p0'])

    // 把置顶项目 p0 拖到 s1 前面，形成 [project:p0, session:s1, session:s2]
    await act(async () => {
      f.shell.sidebar.reorderPinned(
        [pinnedSessionKey('s1'), pinnedSessionKey('s2'), pinnedProjectKey('p0')],
        pinnedProjectKey('p0'),
        pinnedSessionKey('s1')
      )
    })
    expect(f.pinnedDomKeys()).toEqual(['project:p0', 'session:s1', 'session:s2'])
    expect(f.storeMap.get('sidebar:pinned-order')).toEqual(['project:p0', 'session:s1', 'session:s2'])

    // s2 再次发送消息（updatedAt 超过 s1），手动混排顺序纹丝不动
    await act(async () => {
      f.events.sessions.emit({
        ready: true,
        sessions: [
          hostSession('s1', { title: 'Pinned 1', pinned: true, updatedAt: 200 }),
          hostSession('s2', { title: 'Pinned 2', pinned: true, updatedAt: 9999 }),
          hostSession('u1', { title: 'Unpinned 1', projectId: 'p0', updatedAt: 150 })
        ],
        sideChats: []
      })
    })
    expect(f.pinnedDomKeys()).toEqual(['project:p0', 'session:s1', 'session:s2'])

    // 快捷键可见顺序同步跟随混排顺序：先 p0 下的 u1，再 s1，再 s2
    expect(visibleSessionIds(f.shell.sidebar.list())).toEqual(['u1', 's1', 's2'])

    // 新置顶一个项目 p1，默认排在置顶区最前，旧混排顺序保留
    await act(async () => {
      await f.shell.sidebar.togglePin('p1')
    })
    expect(f.pinnedDomKeys()).toEqual(['project:p1', 'project:p0', 'session:s1', 'session:s2'])

    // 取消置顶 p0 后从顺序中移除
    await act(async () => {
      await f.shell.sidebar.togglePin('p0')
    })
    expect(f.pinnedDomKeys()).toEqual(['project:p1', 'session:s1', 'session:s2'])
    expect(f.storeMap.get('sidebar:pinned-order')).toEqual(['project:p1', 'session:s1', 'session:s2'])
  })

  it('项目拖拽乐观更新并调用宿主 reorder；宿主失败时回滚顺序并弹出错误提示', async () => {
    const reorder = vi.fn(async () => {})
    const f = await mountSidebar({ reorderMock: reorder })

    expect(f.projectDomIds()).toEqual(['p0', 'p1', 'p2'])
    // 确认项目行挂上了可拖拽把手
    expect(f.element.querySelectorAll('[data-sidebar-section="projects"] [data-sortable-handle]').length).toBe(3)

    // 把 p2 拖到 p0 前面
    await act(async () => {
      await f.shell.sidebar.reorderProject(['p0', 'p1', 'p2'], 'p2', 'p0')
    })
    expect(reorder).toHaveBeenCalledWith('p2', 'p0')
    expect(f.projectDomIds()).toEqual(['p2', 'p0', 'p1'])

    // 下一次调用模拟宿主失败：应回滚到 ['p2', 'p0', 'p1'] 并提示错误
    reorder.mockRejectedValueOnce(new Error('disk full'))
    await act(async () => {
      const ok = await f.shell.sidebar.reorderProject(['p2', 'p0', 'p1'], 'p1', 'p2')
      expect(ok).toBe(false)
    })
    expect(f.projectDomIds()).toEqual(['p2', 'p0', 'p1'])
    expect(f.app.foundation.notices.store.getState().notice?.type).toBe('error')
  })

  it('多选态下禁用侧边栏拖拽把手', async () => {
    const f = await mountSidebar()
    expect(f.element.querySelectorAll('[data-sidebar-section="pinned"] [data-sortable-handle]').length).toBe(2)
    expect(f.element.querySelectorAll('[data-sidebar-section="projects"] [data-sortable-handle]').length).toBe(3)

    await act(async () => {
      f.shell.sidebar.select('s1', 'toggle')
    })
    expect(f.element.querySelectorAll('[data-sortable-handle]').length).toBe(0)
  })

  it('鼠标主键已松开的 pointermove 判定为需取消，触摸/手写笔与按住左键不受影响', () => {
    expect(shouldCancelSidebarPointerMove({ pointerType: 'mouse', buttons: 0 })).toBe(true)
    expect(shouldCancelSidebarPointerMove({ pointerType: 'mouse', buttons: 2 })).toBe(true)
    expect(shouldCancelSidebarPointerMove({ pointerType: 'mouse', buttons: 1 })).toBe(false)
    expect(shouldCancelSidebarPointerMove({ pointerType: 'mouse', buttons: 3 })).toBe(false)
    expect(shouldCancelSidebarPointerMove({ pointerType: 'touch', buttons: 0 })).toBe(false)
    expect(shouldCancelSidebarPointerMove({ pointerType: 'pen', buttons: 0 })).toBe(false)
  })

  it('置顶区拖拽中被窗口失焦、丢 pointerup 或切换多选打断后，置顶项目与置顶对话点击不卡死', async () => {
    const makePointerEvent = (
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      init: { clientX: number; clientY: number; button?: number; buttons?: number; pointerType?: string }
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: init.button ?? 0,
        buttons: init.buttons ?? 1,
        clientX: init.clientX,
        clientY: init.clientY
      })
      Object.defineProperty(event, 'isPrimary', { value: true })
      Object.defineProperty(event, 'pointerType', { value: init.pointerType ?? 'mouse' })
      return event
    }

    const f = await mountSidebar({
      saved: { 'project:pinned-ids': ['p0'] }
    })

    const pinnedProjectButton = () =>
      f.element.querySelector<HTMLButtonElement>('[data-sidebar-section="pinned"] [data-project-row="p0"] [data-sidebar="menu-button"]')!
    const pinnedSessionButton = (id: string) =>
      f.element.querySelector<HTMLButtonElement>(`[data-sidebar-section="pinned"] [data-session-row="${id}"] [data-sidebar="menu-button"]`)!

    // 场景 1：拖动置顶项激活后触发 window.blur（模拟截图遮罩接管焦点并吃掉 pointerup）
    await act(async () => {
      pinnedProjectButton().dispatchEvent(makePointerEvent('pointerdown', { clientX: 20, clientY: 20, buttons: 1 }))
      document.dispatchEvent(makePointerEvent('pointermove', { clientX: 20, clientY: 40, buttons: 1 }))
    })
    expect(f.element.querySelector('[data-sidebar-section="pinned"] [data-dragging-active="true"]')).not.toBeNull()

    await act(async () => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(f.element.querySelector('[data-sidebar-section="pinned"] [data-dragging-active="true"]')).toBeNull()

    // 失焦恢复后：置顶项目可正常折叠/展开，置顶对话可正常点击切换
    await act(async () => {
      pinnedProjectButton().click()
    })
    expect(f.shell.sidebar.isOpen('project:p0')).toBe(false)
    await act(async () => {
      pinnedProjectButton().click()
    })
    expect(f.shell.sidebar.isOpen('project:p0')).toBe(true)
    await act(async () => {
      pinnedSessionButton('s2').click()
    })
    expect(f.app.workspace.store.getState().currentSessionId).toBe('s2')

    // 场景 2：按下后 pointerup 被外部吞掉，回窗移动时 buttons === 0 应取消而非激活幽灵拖拽
    await act(async () => {
      pinnedSessionButton('s1').dispatchEvent(makePointerEvent('pointerdown', { clientX: 20, clientY: 20, buttons: 1 }))
      document.dispatchEvent(makePointerEvent('pointermove', { clientX: 20, clientY: 45, buttons: 0 }))
    })
    expect(f.element.querySelector('[data-sidebar-section="pinned"] [data-dragging-active="true"]')).toBeNull()
    await act(async () => {
      pinnedSessionButton('s1').click()
    })
    expect(f.app.workspace.store.getState().currentSessionId).toBe('s1')

    // 场景 3：拖拽激活中途进入多选导致 DndContext 卸载，退出多选重挂后置顶区点击不受残留状态阻塞
    await act(async () => {
      pinnedProjectButton().dispatchEvent(makePointerEvent('pointerdown', { clientX: 20, clientY: 20, buttons: 1 }))
      document.dispatchEvent(makePointerEvent('pointermove', { clientX: 20, clientY: 45, buttons: 1 }))
    })
    expect(f.element.querySelector('[data-sidebar-section="pinned"] [data-dragging-active="true"]')).not.toBeNull()
    await act(async () => {
      f.shell.sidebar.select('s1', 'toggle')
    })
    await act(async () => {
      f.shell.sidebar.clearSelection()
    })
    expect(f.element.querySelector('[data-sidebar-section="pinned"] [data-dragging-active="true"]')).toBeNull()
    await act(async () => {
      pinnedProjectButton().click()
    })
    expect(f.shell.sidebar.isOpen('project:p0')).toBe(false)
    await act(async () => {
      pinnedSessionButton('s2').click()
    })
    expect(f.app.workspace.store.getState().currentSessionId).toBe('s2')
  })
})

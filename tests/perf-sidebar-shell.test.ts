// @vitest-environment jsdom
import { act, createElement as h, Fragment, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { OverflowLabel } from '@/components/react/sidebar/OverflowLabel'
import { Sidebar } from '@/components/react/sidebar/Sidebar'
import { SearchDialog } from '@/components/react/sidebar/SearchDialog'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it('OverflowLabel 共享单个 ResizeObserver，0x0 隐藏态保留溢出态且溢出切换不重建 observer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

  type MockObserverRecord = {
    callback: ResizeObserverCallback
    observed: Set<Element>
    observeCalls: number
    unobserveCalls: number
    disconnectCalls: number
  }
  const records: MockObserverRecord[] = []
  vi.stubGlobal(
    'ResizeObserver',
    class MockResizeObserver {
      private record: MockObserverRecord
      constructor(callback: ResizeObserverCallback) {
        this.record = {
          callback,
          observed: new Set(),
          observeCalls: 0,
          unobserveCalls: 0,
          disconnectCalls: 0
        }
        records.push(this.record)
      }
      observe(target: Element) {
        this.record.observeCalls += 1
        this.record.observed.add(target)
      }
      unobserve(target: Element) {
        this.record.unobserveCalls += 1
        this.record.observed.delete(target)
      }
      disconnect() {
        this.record.disconnectCalls += 1
        this.record.observed.clear()
      }
    }
  )

  let clientWidth = 100
  let scrollWidth = 240
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('sidebar-overflow-label') ? clientWidth : 0
  })
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('sidebar-overflow-label-copy') ? scrollWidth : 0
  })

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  // 一次挂载 20 个 OverflowLabel，只应创建一个共享 ResizeObserver
  await act(async () => {
    root.render(
      h(
        Fragment,
        null,
        Array.from({ length: 20 }, (_, i) => h(OverflowLabel, { key: i, text: `Very long session title ${i}` }))
      )
    )
  })

  expect(records).toHaveLength(1)
  const shared = records[0]!
  expect(shared.observed.size).toBe(40) // 20 * (viewport + primary)
  const observeCallsAfterMount = shared.observeCalls
  const disconnectCallsAfterMount = shared.disconnectCalls

  const labels = [...container.querySelectorAll<HTMLElement>('.sidebar-overflow-label')]
  expect(labels).toHaveLength(20)
  // 首次测量即判定溢出且距离包含默认 16px 间距，无需重跑 effect 重建 observer
  expect(labels[0]!.dataset.overflowing).toBe('true')
  expect(labels[0]!.querySelectorAll('.sidebar-overflow-label-copy')).toHaveLength(2)
  expect(labels[0]!.style.getPropertyValue('--sidebar-label-scroll-offset')).toBe('-256px')
  expect(shared.observeCalls).toBe(observeCallsAfterMount)
  expect(shared.disconnectCalls).toBe(disconnectCallsAfterMount)

  // 模拟容器进入 display: none，尺寸变为 0x0 并触发 ResizeObserver 回调：不得清空溢出态
  clientWidth = 0
  scrollWidth = 0
  await act(async () => {
    shared.callback(
      labels.map((target) => ({ target }) as ResizeObserverEntry),
      {} as ResizeObserver
    )
  })
  expect(labels[0]!.dataset.overflowing).toBe('true')
  expect(labels[0]!.querySelectorAll('.sidebar-overflow-label-copy')).toHaveLength(2)
  expect(shared.disconnectCalls).toBe(0)

  // 恢复宽度且不再溢出时才清除溢出态，依然不重建 observer
  clientWidth = 300
  scrollWidth = 240
  await act(async () => {
    shared.callback(
      [{ target: labels[0]! } as ResizeObserverEntry],
      {} as ResizeObserver
    )
  })
  expect(labels[0]!.dataset.overflowing).toBeUndefined()
  expect(labels[0]!.querySelectorAll('.sidebar-overflow-label-copy')).toHaveLength(1)
  expect(records).toHaveLength(1)
  expect(shared.observeCalls).toBe(observeCallsAfterMount)

  // 全部卸载后自动释放共享 observer
  await act(async () => root.unmount())
  expect(shared.disconnectCalls).toBe(1)
  expect(shared.observed.size).toBe(0)
})

async function sidebarFixture(sessionCount = 12, projectCount = 3) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  }))

  const f = applicationFixture()
  const app = createApplication(f.services)
  await app.ready
  await app.foundation.preferences.setLocale('en-US')

  f.events.projects.emit({
    ready: true,
    projects: Array.from({ length: projectCount }, (_, i) => ({
      id: `p${i}`,
      name: `Project ${i}`,
      folderPath: `/p${i}`,
      createdAt: 1,
      updatedAt: 1
    }))
  })
  f.events.sessions.emit({
    ready: true,
    sessions: Array.from({ length: sessionCount }, (_, i) =>
      hostSession(`s${i}`, {
        title: `Chat ${i}`,
        projectId: i < 4 ? 'p0' : null,
        pinned: i === 0,
        updatedAt: 1000 - i
      })
    ),
    sideChats: []
  })
  app.chatNavigation.openSession('s0')

  const registry = createFeatureRegistry()
  const features = createFeatureHost(registry, app)
  const shell = createShell(app, features)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)

  cleanups.push(async () => {
    await act(async () => root.unmount())
    shell.dispose()
    features.dispose()
    registry.dispose()
    app.dispose()
    element.remove()
  })

  return { ...f, app, registry, features, shell, element, root }
}

it('SearchDialog 关闭态下 workspace.store 变更零过滤零排序，打开态分页渲染且支持键盘与滚动增量', async () => {
  const f = await sidebarFixture(120, 4)
  const visibleIdsSpy = vi.spyOn(f.app.workspace, 'visibleIds')

  await act(async () => {
    f.root.render(
      h(
        StrictMode,
        null,
        h(
          ApplicationProvider,
          { application: f.app },
          h(
            CoreMessagesProvider,
            { messages: f.app.foundation.messages },
            h(TooltipProvider, null, h(SearchDialog, { app: f.app, shell: f.shell }))
          )
        )
      )
    )
  })

  // 关闭态挂载与多次 workspace 变更均不触发 visibleIds 排序与过滤
  expect(visibleIdsSpy).not.toHaveBeenCalled()
  await act(async () => {
    f.app.workspace.selectSession('s1')
    f.app.workspace.applyMetadata('s2', { title: 'Renamed while closed' })
    f.app.workspace.applyMetadata('s3', { pinned: true })
  })
  expect(visibleIdsSpy).not.toHaveBeenCalled()

  // 打开搜索：首屏分页只渲染前 50 条，而非一次性 120 条
  await act(async () => f.shell.sidebar.openSearch())
  expect(visibleIdsSpy).toHaveBeenCalled()
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(50)

  // 滚底增量加载下一批
  const viewport = document.querySelector<HTMLElement>('[data-scroll-area-viewport]')!
  Object.defineProperty(viewport, 'scrollHeight', { value: 2000, configurable: true })
  Object.defineProperty(viewport, 'clientHeight', { value: 300, configurable: true })
  viewport.scrollTop = 1650
  await act(async () => {
    viewport.dispatchEvent(new Event('scroll'))
  })
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(100)

  // 键盘 ArrowUp 从首项回绕到末项，自动扩展渲染窗口并激活末项
  const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  })
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(120)
  const activeOption = document.querySelector('[role="option"][aria-selected="true"]')
  expect(activeOption?.id).toContain('s119')

  // 悬停切换高亮生效且不重新触发 visibleIds 排序
  visibleIdsSpy.mockClear()
  const thirdOption = document.querySelectorAll<HTMLElement>('[role="option"]')[2]!
  await act(async () => {
    thirdOption.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
  expect(thirdOption.getAttribute('aria-selected')).toBe('true')
  expect(visibleIdsSpy).not.toHaveBeenCalled()
})

it('切换 settingsOpen 或 feature view 时非当前选中的 SessionRow 渲染次数为 0，且多选勾选不重渲染其他已选行', async () => {
  const f = await sidebarFixture(10, 2)
  const canOperateSpy = vi.spyOn(f.app.sessionOperations, 'canOperate')

  await act(async () => {
    f.root.render(
      h(
        ApplicationProvider,
        { application: f.app },
        h(
          CoreMessagesProvider,
          { messages: f.app.foundation.messages },
          h(TooltipProvider, null, h(Sidebar, { application: f.app, shell: f.shell }))
        )
      )
    )
  })

  // 当前选中 s0，其余可见行（s1..s9）均未选中
  const renderedIds = () => new Set(canOperateSpy.mock.calls.map(([id]) => id))
  expect(f.element.querySelectorAll('[data-session-row]').length).toBeGreaterThanOrEqual(8)

  // 1. 开/关设置页：仅当前选中行 s0 需要切换 isActive，其他所有行渲染次数为 0
  canOperateSpy.mockClear()
  await act(async () => f.shell.openSettings())
  expect([...renderedIds()].filter((id) => id !== 's0')).toEqual([])

  canOperateSpy.mockClear()
  await act(async () => f.shell.closeSettings())
  expect([...renderedIds()].filter((id) => id !== 's0')).toEqual([])

  // 2. 切换功能视图：同样只有当前选中行 s0 可能变化，非选中行渲染次数为 0
  const removeView = f.registry.register({
    id: 'demo-perf-view',
    name: () => 'Demo',
    description: () => '',
    view: {
      component: () => null,
      rail: { label: () => 'Demo', icon: () => null, activeIcon: () => null, order: 40 },
      toolbar: { title: () => 'Demo' }
    }
  })
  canOperateSpy.mockClear()
  await act(async () => f.shell.openView('demo-perf-view'))
  expect([...renderedIds()].filter((id) => id !== 's0')).toEqual([])

  canOperateSpy.mockClear()
  await act(async () => f.shell.openHome())
  expect([...renderedIds()].filter((id) => id !== 's0')).toEqual([])
  removeView()

  // 3. 多选勾选第三行时，前两行已选行不再因 batchKey 变化而重渲染
  await act(async () => {
    f.shell.sidebar.select('s4', 'toggle')
    f.shell.sidebar.select('s5', 'toggle')
  })
  canOperateSpy.mockClear()
  await act(async () => {
    f.shell.sidebar.select('s6', 'toggle')
  })
  expect(renderedIds().has('s6')).toBe(true)
  expect(renderedIds().has('s4')).toBe(false)
  expect(renderedIds().has('s5')).toBe(false)

  // 4. 仅修改单条会话标题时，Sidebar 不重排、只有被重命名的行重渲染，关闭态 ProjectHoverCard 不触发扫描
  const visibleIdsSpy = vi.spyOn(f.app.workspace, 'visibleIds')
  canOperateSpy.mockClear()
  await act(async () => {
    f.app.workspace.applyMetadata('s4', { title: 'Updated title only' })
  })
  expect(visibleIdsSpy).not.toHaveBeenCalled()
  expect([...renderedIds()]).toEqual(['s4'])
})

it('Sidebar 不对列表挂载 MutationObserver，且可见会话顺序仍与渲染结果一致', async () => {
  const f = await sidebarFixture(10, 2)
  const observedTargets: Node[] = []
  const OriginalMutationObserver = globalThis.MutationObserver
  vi.stubGlobal(
    'MutationObserver',
    class SpyMutationObserver extends OriginalMutationObserver {
      override observe(target: Node, options?: MutationObserverInit) {
        observedTargets.push(target)
        return super.observe(target, options)
      }
    }
  )

  await act(async () => {
    f.root.render(
      h(
        StrictMode,
        null,
        h(
          ApplicationProvider,
          { application: f.app },
          h(
            CoreMessagesProvider,
            { messages: f.app.foundation.messages },
            h(TooltipProvider, null, h(Sidebar, { application: f.app, shell: f.shell }))
          )
        )
      )
    )
  })

  // Sidebar 列表子树上没有任何 MutationObserver
  expect(observedTargets.filter((target) => f.element.contains(target))).toEqual([])

  const domOrder = () =>
    [...f.element.querySelectorAll<HTMLElement>('[data-session-row]')].map((el) => el.dataset.sessionRow!)
  expect(f.shell.sidebar.store.getState().order).toEqual(domOrder())

  // 折叠项目后 order 同步更新且不含折叠掉的行
  await act(async () => f.shell.sidebar.toggle('project:p0'))
  expect(f.shell.sidebar.store.getState().order).toEqual(domOrder())
  expect(f.shell.sidebar.store.getState().order).not.toContain('s1')

  // 切换到单一列表模式后 order 同步更新
  await act(async () => f.shell.sidebar.setOrganization('list'))
  expect(f.shell.sidebar.store.getState().order).toEqual(domOrder())
})

// @vitest-environment jsdom
import { act, createElement as h, StrictMode, useEffect, useState } from 'react'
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
import { usePluginPanels } from '@/composables/react/usePluginPanels'
import { applicationFixture, hostSession } from './helpers/react-application'
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/platform-info', () => ({ isMac: true, isWindows: false }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  }))
  const observers = new Set<object>(),
    workspaceMeasures = new Set<() => void>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {}
      observe(element: HTMLElement) {
        observers.add(this)
        if (element.classList.contains('react-panel-workspace'))
          workspaceMeasures.add(this.callback)
      }
      unobserve() {}
      disconnect() {
        observers.delete(this)
        workspaceMeasures.delete(this.callback)
      }
    }
  )
  vi.stubGlobal('CSS', {})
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
      ? rect(340, 44, 936, 852)
      : rect(0, 0, 300, 500)
  })
  const f = applicationFixture(),
    app = createApplication(f.services)
  await app.ready
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('a', { cwd: '/repo' }), hostSession('b', { cwd: '/other' })],
    sideChats: []
  })
  app.workspace.selectSession('a')
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app),
    shell = createShell(app, features),
    element = document.createElement('div')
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
            h(TooltipProvider, null, h(AppShell, { application: app, features, shell }))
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
    expect(observers.size).toBe(0)
  })
  return {
    ...f,
    app,
    registry,
    features,
    shell,
    element,
    p: shell.panels,
    measureWorkspace: () => {
      for (const measure of workspaceMeasures) measure()
    }
  }
}
const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
it('跨侧/底部、左右、全屏、设置及会话切换保持同一插件 DOM 和本地草稿；隐藏退出焦点与无障碍导航', async () => {
  const f = await fixture(),
    disposed = vi.fn()
  let api: ReturnType<typeof usePluginPanels> | undefined
  function Tool({tab}: {tab: Record<string,unknown>}) {
    expect(Object.keys(tab).sort()).toEqual(['data','id','kind'])
    const [text, setText] = useState('local state')
    api = usePluginPanels()
    return h('textarea', {
      'data-sample': true,
      value: text,
      onChange: (e: any) => setText(e.target.value)
    })
  }
  await act(async () => {
    f.registry.register({
      id: 'tool',
      name: () => '',
      description: () => '',
      sidePanelTab: {
        component: Tool,
        icon: () => null,
        title: () => 'tool tab',
        surfaces: ['side', 'bottom'],
        create: { label: () => '', available: () => true, data: () => ({}) },
        dispose: disposed
      }
    })
    f.p.openFeature('tool')
  })
  const node = f.element.querySelector('textarea[data-sample]')!,
    id = f.p.current().side[0].id
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      f.p.move(id, 'bottom')
      f.p.move(id, 'left')
      f.p.toggleFullView()
      f.p.showMainView()
    })
    expect(node.closest('[role="tabpanel"]')?.hasAttribute('inert')).toBe(true)
    await act(async () => {
      f.p.activate(id)
      f.shell.openSettings()
    })
    expect(node.closest('[role="tabpanel"]')?.hasAttribute('inert')).toBe(true)
    await act(async () => {
      f.shell.closeSettings()
      f.app.workspace.selectSession('b')
      f.app.workspace.selectSession('a')
      f.p.activate(id)
    })
    expect(f.element.querySelector('textarea[data-sample]')).toBe(node)
    expect((node as HTMLTextAreaElement).value).toBe('local state')
  }
  expect(api?.scopeKey).toBe('chat:a')
  await act(async () => f.p.close([id]))
  expect(disposed).toHaveBeenCalledTimes(1)
  expect(f.element.querySelector('textarea[data-sample]')).toBeNull()
})
it('右键菜单锚定标签、键盘切换选中项，关闭最后一项回主视图且可恢复浏览器', async () => {
  const f = await fixture(),
    t = f.app.foundation.messages.t
  await act(async () => {
    f.p.openBrowser('side', undefined, 'https://example.test/a')
    f.p.openBrowser('side', undefined, 'https://example.test/b')
  })
  const tabs = Array.from(f.element.querySelectorAll<HTMLElement>('[role="tab"]'))
  expect(tabs).toHaveLength(2)
  // 轨道整体退出拖窗：滚出去的标签还压在标题栏上，自己不能再声明区域。
  const track = f.element.querySelector('[role="tablist"]')!
  expect(track.classList.contains('window-no-drag-clip')).toBe(true)
  expect(track.querySelector('.window-no-drag')).toBeNull()
  await act(async () =>
    tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
  )
  expect(tabs[0].getAttribute('aria-selected')).toBe('true')
  await act(async () =>
    tabs[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  )
  const move = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
    (e) => e.textContent === t('sidePanel.tabMenu.common.moveToBottom')
  )!
  expect(move).toBeTruthy()
  await click(move)
  // 菜单动作等菜单退场后执行
  await act(async () => vi.waitFor(() => expect(f.p.current().bottom).toHaveLength(1)))
  expect(f.p.current().side).toHaveLength(1)
  await act(async () =>
    f.p.close([...f.p.current().side, ...f.p.current().bottom].map((tab) => tab.id))
  )
  expect(f.p.current().open).toBe(false)
  expect(f.p.current().bottomOpen).toBe(false)
  expect(f.element.querySelector('[data-chat-main]')?.closest('[hidden]')).toBeNull()
  await act(async () => f.p.reopen())
  expect(f.p.current().bottom).toHaveLength(1)
})
it('双浏览器落点复用同一 Guest，隐藏只停放；显式关闭释放选中节点', async () => {
  const f = await fixture()
  await act(async () => {
    f.p.openBrowser('side', undefined, 'https://example.test/a')
    f.p.openBrowser('bottom', undefined, 'https://example.test/b')
  })
  const frames = Array.from(f.element.querySelectorAll('webview'))
  expect(frames).toHaveLength(2)
  for (let i = 0; i < 10; i++)
    await act(async () => {
      const a = f.p.current().side[0].id,
        b = f.p.current().bottom[0].id
      f.p.move(a, 'bottom')
      f.p.move(b, 'right')
      f.p.toggleFullView()
      f.p.showMainView()
      f.p.activate(b)
      f.shell.openSettings()
      f.shell.closeSettings()
      f.app.workspace.selectSession('b')
      f.app.workspace.selectSession('a')
    })
  expect(Array.from(f.element.querySelectorAll('webview'))).toEqual(frames)
  const before = frames[0]
  await act(async () => f.p.close([f.p.current().side[0].id]))
  expect(f.element.querySelectorAll('webview')).toHaveLength(1)
  expect(before.isConnected || frames[1].isConnected).toBe(true)
})
it('撤销功能不调用已撤销定义的 dispose，旧 SDK hook 句柄不能创建新标签', async () => {
  const f = await fixture(),
    dispose = vi.fn()
  let api: ReturnType<typeof usePluginPanels> | undefined,
    remove = () => {}
  function Tool() {
    api = usePluginPanels()
    useEffect(() => () => {}, [])
    return h('input', { 'data-private': 'kept' })
  }
  await act(async () => {
    remove = f.registry.register({
      id: 'tool',
      name: () => '',
      description: () => '',
      sidePanelTab: {
        component: Tool,
        icon: () => null,
        title: () => '',
        surfaces: ['side', 'bottom'],
        create: { label: () => '', available: () => true, data: () => ({}) },
        dispose
      }
    })
    f.p.openFeature('tool')
  })
  await act(async () => remove())
  expect(dispose).not.toHaveBeenCalled()
  expect(f.element.querySelector('[data-private]')).toBeNull()
  expect(api!.openFeatureTab('tool')).toBe(false)
})

it('设置隐藏的零尺寸不改有效工作区宽度', async () => {
  const f = await fixture()
  vi.stubGlobal('innerWidth', 1280)
  await act(async () => f.p.openBrowser('side', undefined, 'https://example.test/'))
  for (let i = 0; i < 3; i++) {
    await act(async () => f.shell.openSettings())
    await act(async () => f.measureWorkspace())
    expect(f.p.store.getState().width).toBe(936)
    await act(async () => f.shell.closeSettings())
    await act(async () => f.measureWorkspace())
  }
})

it('拖动右栏手柄（照 Codex）：不足 160 收起、拖回来重新展开，拖过最宽进完整视图；拖动期间手柄一直在', async () => {
  const f = await fixture()
  await act(async () => f.p.openBrowser('side', undefined, 'https://example.test/'))
  await act(async () => f.measureWorkspace())
  const handle = () => document.querySelector('.change-sidebar-resize-handle')
  const pointer = (type: string, clientX: number) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    return event
  }
  const element = handle()!
  expect(element).not.toBeNull()
  // 工作区 936、没存过偏好时默认宽度是 584（也是最宽）；右栏在右，向右拖变窄。
  const fire = (type: string, x: number) => act(async () => { element.dispatchEvent(pointer(type, x)) })
  await fire('pointerdown', 1000)
  await fire('pointermove', 1000 + 434)
  expect(f.p.current().open).toBe(false)
  expect(handle()).toBe(element)
  await fire('pointermove', 1000 + 184)
  expect(f.p.current().open).toBe(true)
  expect(f.p.store.getState().ratio).toBeCloseTo(80 / 264, 6)
  await fire('pointermove', 1000 - 300)
  expect(f.p.store.getState().fullView).toBe(true)
  expect(handle()).toBe(element)
  await fire('pointermove', 1000)
  expect(f.p.store.getState().fullView).toBe(false)
  await fire('pointerup', 1000)
  // 松手在不足 160 时保持收起
  await fire('pointerdown', 1000)
  await fire('pointermove', 1000 + 500)
  await fire('pointerup', 1000 + 500)
  expect(f.p.current().open).toBe(false)
})

it('底部面板为空时只打开首选落点在底部的功能；完整视图切到标签时主列只设 invisible', async () => {
  const f = await fixture(),
    tab = (id: string, surfaces: ('side' | 'bottom')[]) => ({
      id,
      name: () => '',
      description: () => '',
      sidePanelTab: {
        component: () => h('div'),
        icon: () => null,
        title: () => id,
        surfaces,
        create: { label: () => '', available: () => true, data: () => ({}) }
      }
    })
  await act(async () => {
    f.registry.register(tab('side-first', ['side', 'bottom']))
  })
  expect(f.p.store.getState().bottomAvailable).toBe(true)
  await act(async () => f.p.toggleBottom())
  expect(f.p.current().bottom).toHaveLength(0)
  await act(async () => {
    f.registry.register(tab('bottom-first', ['bottom', 'side']))
  })
  await act(async () => f.p.toggleBottom())
  expect(f.p.current().bottom.map((item) => item.kind)).toEqual(['feature:bottom-first'])
  // 主列保留排版，只隐藏并退出交互
  await act(async () => {
    f.p.openBrowser('side', undefined, 'https://example.test/')
    f.p.toggleFullView()
  })
  const main = f.element.querySelector<HTMLElement>('#panel-main-view')!
  expect(f.p.store.getState().mainViewActive).toBe(false)
  expect(main.hidden).toBe(false)
  expect(main.classList.contains('invisible')).toBe(true)
  expect(main.hasAttribute('inert')).toBe(true)
  await act(async () => f.p.showMainView())
  expect(main.classList.contains('invisible')).toBe(false)
  expect(main.hasAttribute('inert')).toBe(false)
})

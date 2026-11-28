// @vitest-environment jsdom
import { act, createElement, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { ChatFeatures } from '@/components/react/chat/context'
import { McpAppAnchor, McpAppLayer, McpAppPanel } from '@/components/react/chat/McpApps'
import { Message } from '@/components/react/chat/Message'
import { mcpAppKey } from '@/stores/react/mcp-apps'
import type { ChatItem, Message as ChatMessage } from '@/types'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

type McpItem = Extract<ChatItem, { type: 'mcpToolCall' }>
const mcpItem = (id = 'vis-1'): McpItem => ({
  type: 'mcpToolCall',
  id,
  server: 'ftai_visualize',
  tool: 'show_widget',
  status: 'completed',
  resourceUri: 'ui://ftai-visualize/widget.html',
  arguments: { title: 'Chart', widget_code: '<svg></svg>' },
  result: { content: [{ type: 'text', text: 'ok' }] },
  durationMs: 1,
})

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function domFixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))

  // jsdom 尚未内置 moveBefore：在原型上挂可观测的原子搬迁实现，验证组件按真实 Chromium 路径调用它。
  const moveCalls: Array<{ target: HTMLElement; node: Node }> = []
  const originalMoveBefore = (HTMLElement.prototype as { moveBefore?: unknown }).moveBefore
  Object.defineProperty(HTMLElement.prototype, 'moveBefore', {
    configurable: true,
    writable: true,
    value: function moveBefore(this: HTMLElement, node: Node, child: Node | null) {
      expect(node.isConnected).toBe(true)
      expect(this.isConnected).toBe(true)
      moveCalls.push({ target: this, node })
      this.insertBefore(node, child)
    },
  })

  const f = applicationFixture()
  const application = createApplication(f.services)
  await application.ready
  const registry = createFeatureRegistry()
  const features = createFeatureHost(registry, application)
  features.start()
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('session-a', { title: 'A' }), hostSession('session-b', { title: 'B' })],
    sideChats: [],
  })
  application.workspace.selectSession('session-a')

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const render = async (child: ReactNode) => {
    await act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(
            ApplicationProvider,
            { application },
            createElement(
              CoreMessagesProvider,
              { messages: application.foundation.messages },
              createElement(
                ChatFeatures,
                { host: features },
                createElement(TooltipProvider, null, child),
              ),
            ),
          ),
        ),
      )
    })
  }

  cleanups.push(async () => {
    await act(async () => root.unmount())
    features.dispose()
    registry.dispose()
    application.dispose()
    container.remove()
    if (originalMoveBefore === undefined) {
      delete (HTMLElement.prototype as { moveBefore?: unknown }).moveBefore
    } else {
      Object.defineProperty(HTMLElement.prototype, 'moveBefore', {
        configurable: true,
        writable: true,
        value: originalMoveBefore,
      })
    }
  })

  return { application, container, render, moveCalls }
}

it('内联 MCP App 挂载在锚点内随原生滚动流渲染；切全屏、切会话、开设置与折叠均经 moveBefore 保留同一 iframe 且不挂 window scroll 监听', async () => {
  const scrollAdds: string[] = []
  const origAdd = window.addEventListener.bind(window)
  vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'scroll') scrollAdds.push(type)
    return origAdd(type, listener, options)
  }) as typeof window.addEventListener)

  const f = await domFixture()
  const item = mcpItem('vis-1')
  const key = mcpAppKey('session-a', item.id)

  const view = (session: 'session-a' | 'session-b', layerVisible = true) =>
    createElement(
      'div',
      null,
      createElement(
        'div',
        { 'data-scroll-host': 'true', style: { overflowY: 'auto', height: '400px' } },
        session === 'session-a' ? createElement(McpAppAnchor, { sessionId: 'session-a', item }) : null,
      ),
      createElement(McpAppPanel, null),
      createElement(McpAppLayer, { visible: layerVisible }),
    )

  await f.render(view('session-a', true))

  const anchorA = f.container.querySelector('[data-mcp-app-inline-host="vis-1"]') as HTMLElement
  const stash = f.container.querySelector('[data-mcp-app-stash="true"]') as HTMLElement
  const surface = anchorA.querySelector('[data-mcp-app-key]') as HTMLElement
  const iframe = surface.querySelector('iframe') as HTMLIFrameElement
  expect(anchorA).not.toBeNull()
  expect(surface).not.toBeNull()
  expect(iframe).not.toBeNull()
  expect(surface.dataset.mcpAppParked).toBeUndefined()
  // 活跃态绝不向 window 注册捕获阶段 scroll 监听器
  expect(scrollAdds).toHaveLength(0)

  // 1. 切到侧栏 fullscreen：经 moveBefore 迁入面板宿主，iframe DOM 身份不变
  await act(async () => { f.application.mcpApps.setMode(key, 'fullscreen') })
  const panelHost = f.container.querySelector('[data-mcp-app-panel-host="vis-1"]') as HTMLElement
  expect(panelHost).not.toBeNull()
  expect(panelHost.contains(surface)).toBe(true)
  expect(panelHost.querySelector('iframe')).toBe(iframe)
  expect(f.moveCalls.some(call => call.target === panelHost && call.node === surface)).toBe(true)

  // 2. 切回 inline：从面板宿主撤离并经 moveBefore 回到锚点，iframe 身份不变
  await act(async () => { f.application.mcpApps.setMode(key, 'inline') })
  expect(anchorA.contains(surface)).toBe(true)
  expect(anchorA.querySelector('iframe')).toBe(iframe)

  // 3. 切会话（卸载 Session A 的 McpAppAnchor）：卸载前同步撤离回 stash，iframe 不断连、不重建
  f.moveCalls.length = 0
  await act(async () => { f.application.workspace.selectSession('session-b') })
  await f.render(view('session-b', true))
  expect(f.container.querySelector('[data-mcp-app-inline-host="vis-1"]')).toBeNull()
  expect(stash.contains(surface)).toBe(true)
  expect(surface.dataset.mcpAppParked).toBe('true')
  expect(surface.querySelector('iframe')).toBe(iframe)
  expect(f.moveCalls.some(call => call.target === stash && call.node === surface)).toBe(true)

  // 4. 切回 Session A：新锚点挂载后经 moveBefore 接回同一个 surface 与 iframe
  f.moveCalls.length = 0
  await act(async () => { f.application.workspace.selectSession('session-a') })
  await f.render(view('session-a', true))
  const anchorA2 = f.container.querySelector('[data-mcp-app-inline-host="vis-1"]') as HTMLElement
  expect(anchorA2).not.toBe(anchorA)
  expect(anchorA2.contains(surface)).toBe(true)
  expect(anchorA2.querySelector('iframe')).toBe(iframe)
  expect(surface.dataset.mcpAppParked).toBeUndefined()
  expect(f.moveCalls.some(call => call.node === surface)).toBe(true)

  // 5. 打开设置（layerVisible=false）与折叠：停泊回保活仓并冻结高度；恢复后回到原锚点
  await f.render(view('session-a', false))
  expect(stash.contains(surface)).toBe(true)
  expect(surface.dataset.mcpAppParked).toBe('true')
  await f.render(view('session-a', true))
  expect(anchorA2.contains(surface)).toBe(true)

  await act(async () => { f.application.mcpApps.toggle(key) })
  expect(stash.contains(surface)).toBe(true)
  await act(async () => { f.application.mcpApps.toggle(key) })
  expect(anchorA2.contains(surface)).toBe(true)
  expect(anchorA2.querySelector('iframe')).toBe(iframe)

  // 6. 关闭实例：移除命令式壳节点，不留残余 DOM
  await act(async () => { f.application.mcpApps.close(key) })
  expect(f.container.querySelector('[data-mcp-app-key]')).toBeNull()
  expect(stash.children).toHaveLength(0)
})

it('prefersBorder 为 true 时锚点补足上下 2px 描边高度，确保内层 iframe 不因边框缩窄触发误滚', async () => {
  const f = await domFixture()
  const borderedItem: McpItem = {
    type: 'mcpToolCall',
    id: 'third-party-bordered',
    server: 'demo-server',
    tool: 'render_card',
    status: 'completed',
    resourceUri: 'ui://demo-server/card.html',
    arguments: {},
    result: { content: [{ type: 'text', text: 'ok' }] },
    durationMs: 1,
  }
  const key = mcpAppKey('session-a', borderedItem.id)

  await f.render(
    createElement(
      'div',
      null,
      createElement(McpAppAnchor, { sessionId: 'session-a', item: borderedItem }),
      createElement(McpAppLayer, { visible: true }),
    ),
  )

  const anchor = f.container.querySelector('[data-mcp-app-inline-host="third-party-bordered"]') as HTMLElement
  expect(anchor.style.height).toBe('240px')

  // 模拟资源声明 prefersBorder: true 与 App 上报 400px 高度
  await act(async () => {
    const state = f.application.mcpApps.store.getState()
    const current = state.entries.get(key)!
    f.application.mcpApps.store.setState({
      entries: new Map(state.entries).set(key, { ...current, prefersBorder: true, height: 400 }),
    })
  })

  expect(anchor.style.height).toBe('402px')
  const surface = anchor.querySelector('[data-mcp-app-key]') as HTMLElement
  expect(surface.className).toContain('border')
})

it('流式结束切换折叠布局时，内置可视化经 moveBefore 迁至常显区且不重建 iframe，展开与收起执行过程不影响画布', async () => {
  const f = await domFixture()
  const vis = mcpItem('vis-stream')
  const buildMessage = (status: 'streaming' | 'done'): ChatMessage => ({
    id: 'msg-vis',
    sessionId: 'session-a',
    role: 'assistant',
    content: '',
    status,
    createdAt: 1,
    endedAt: status === 'done' ? 5000 : undefined,
    blocks: [
      { type: 'tool', item: { type: 'commandExecution', id: 'cmd-1', command: 'echo 1', status: 'completed' } as ChatItem },
      { type: 'tool', item: vis },
      { type: 'text', text: '结论在此', phase: 'final_answer' },
    ],
  })
  const view = (status: 'streaming' | 'done') =>
    createElement(
      'div',
      null,
      createElement(
        'div',
        { 'data-scroll-host': 'true', style: { overflowY: 'auto', height: '400px' } },
        createElement(Message, { entry: { message: buildMessage(status), turnHistory: [], turnContinues: false, turnProgressAnchor: false } }),
      ),
      createElement(McpAppLayer, { visible: true }),
    )

  await f.render(view('streaming'))
  const anchorBefore = f.container.querySelector('[data-mcp-app-inline-host="vis-stream"]') as HTMLElement
  const surface = anchorBefore.querySelector('[data-mcp-app-key]') as HTMLElement
  const iframe = surface.querySelector('iframe') as HTMLIFrameElement
  expect(iframe).not.toBeNull()

  // 流式结束：执行过程收起，画布从流式区迁至常显卡片区，复用同一 surface 与 iframe
  f.moveCalls.length = 0
  await f.render(view('done'))
  const header = f.container.querySelector<HTMLButtonElement>('.chat-turn-header')!
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect(f.container.querySelector('[data-tool-id="cmd-1"]')).toBeNull()
  const anchorAfter = f.container.querySelector('[data-mcp-app-inline-host="vis-stream"]') as HTMLElement
  expect(anchorAfter).not.toBeNull()
  expect(anchorAfter.contains(surface)).toBe(true)
  expect(anchorAfter.querySelector('iframe')).toBe(iframe)
  expect(surface.dataset.mcpAppParked).toBeUndefined()
  expect(f.moveCalls.some(call => call.node === surface)).toBe(true)

  // 展开与收起执行过程时，画布锚点与 iframe 均不受影响
  await act(async () => header.click())
  expect(header.getAttribute('aria-expanded')).toBe('true')
  expect(f.container.querySelector('[data-tool-id="cmd-1"]')).not.toBeNull()
  expect(anchorAfter.querySelector('iframe')).toBe(iframe)
  await act(async () => header.click())
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect(f.container.querySelector('[data-tool-id="cmd-1"]')).toBeNull()
  expect(anchorAfter.querySelector('iframe')).toBe(iframe)
})

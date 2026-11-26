// @vitest-environment jsdom
import DOMPurify from 'dompurify'
import { act, createElement as h, StrictMode, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createMarkdown } from '@/composables/react/markdown'
import { createMessages } from '@/i18n/react'
import * as presentation from '@/composables/react/chat-presentation'
import * as messageEditLib from '@/lib/chat-message-edit'
import { createMessageReference } from '@/lib/chat-reference'
import { chatTurnId } from '@/services/chat.service'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ChatFeatures } from '@/components/react/chat/context'
import { Markdown } from '@/components/react/chat/Markdown'
import { Message } from '@/components/react/chat/Message'
import { MessageList } from '@/components/react/chat/MessageList'
import { TurnRail } from '@/components/react/chat/TurnRail'
import { useSessionSubAgents } from '@/components/react/chat/SubAgent'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { applicationFixture, hostSession } from './helpers/react-application'
import type { Message as ChatMessage } from '@/types'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  document.body.replaceChildren()
})

async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
}

async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('CSS', {})
  const f = applicationFixture(), app = createApplication(f.services)
  await app.ready
  await app.foundation.preferences.setLocale('en-US')
  app.browserRuntime.setLayer(document.createElement('div'))
  f.events.models.emit({
    providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }],
    defaultSelection: { providerName: 'p', model: 'm' },
  })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { model: { providerName: 'p', model: 'm' } })], sideChats: [] })
  app.workspace.selectSession('a')
  await app.chat.ensureHistory('a')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  const render = async (child: ReturnType<typeof h>) => {
    await act(async () => root.render(
      h(StrictMode, null,
        h(ApplicationProvider, { application: app },
          h(CoreMessagesProvider, { messages: app.foundation.messages },
            h(TooltipProvider, null,
              h(ChatFeatures, { host: features }, child),
            ),
          ),
        ),
      ),
    ))
  }
  cleanups.push(async () => {
    await act(async () => root.unmount())
    features.dispose()
    registry.dispose()
    app.dispose()
    element.remove()
  })
  return { ...f, app, registry, features, element, render }
}

function makeConversation(turns: number, sessionId = 'a'): ChatMessage[] {
  const list: ChatMessage[] = []
  for (let i = 1; i <= turns; i += 1) {
    const turnId = chatTurnId(sessionId, i)
    list.push(
      { id: `u${i}`, sessionId, role: 'user', content: `question ${i}`, status: 'done', createdAt: i * 10, turnId },
      { id: `a${i}`, sessionId, role: 'assistant', content: `answer ${i}`, status: 'done', createdAt: i * 10 + 1, endedAt: i * 10 + 2, turnId },
    )
  }
  return list
}

it('流式 Markdown 增量追加段落时，已定稿块 DOM 节点 identity 保持不变，且 CodeHtml 不因 html 变化重绑事件', async () => {
  const f = await fixture()
  await f.render(h(Markdown, { source: '第一段\n\n第二段', streaming: true }))

  const initialBlocks = [...f.element.querySelectorAll<HTMLDivElement>('.markdown-html')]
  expect(initialBlocks).toHaveLength(2)
  const firstWrapper = initialBlocks[0]!
  const firstParagraph = firstWrapper.querySelector('p')!
  const secondWrapper = initialBlocks[1]!

  const addSpy = vi.spyOn(secondWrapper, 'addEventListener')
  const removeSpy = vi.spyOn(secondWrapper, 'removeEventListener')

  // 增长第二段并追加第三段：第一段容器和 <p> DOM 引用都不得重建，第二段不反复拆装 click 监听
  await f.render(h(Markdown, { source: '第一段\n\n第二段继续增长\n\n第三段', streaming: true }))

  const nextBlocks = [...f.element.querySelectorAll<HTMLDivElement>('.markdown-html')]
  expect(nextBlocks).toHaveLength(3)
  expect(nextBlocks[0]).toBe(firstWrapper)
  expect(nextBlocks[0]!.querySelector('p')).toBe(firstParagraph)
  expect(nextBlocks[1]).toBe(secondWrapper)
  expect(addSpy).not.toHaveBeenCalledWith('click', expect.any(Function))
  expect(removeSpy).not.toHaveBeenCalledWith('click', expect.any(Function))
})

it('流式未闭合代码块推迟高亮与清洗，闭合或流结束后才执行高亮与清洗', async () => {
  const { t } = createMessages('zh-CN')
  const renderer = createMarkdown(t)
  // 先预热 highlight.js，确保已就绪
  const warm = renderer.prepare('```ts\nconst warm = 1\n```', { locale: 'zh-CN', readImage: async () => undefined })
  if (warm.resolve) await warm.resolve()

  const sanitize = vi.spyOn(DOMPurify, 'sanitize')
  const first = renderer.prepare('```ts\nconst a = 1', { locale: 'zh-CN', cache: false, streaming: true, readImage: async () => undefined })
  const second = renderer.prepare('```ts\nconst a = 1\nconst b = 2', { locale: 'zh-CN', cache: false, streaming: true, readImage: async () => undefined })
  expect(sanitize).not.toHaveBeenCalled()
  expect(first.nodes[0]?.type).toBe('html')
  expect(second.nodes[0]?.type).toBe('html')
  expect(second.nodes[0] && 'html' in second.nodes[0] ? second.nodes[0].html : '').not.toContain('hljs-keyword')

  // 闭合后立即做完整高亮与清洗
  const closed = renderer.prepare('```ts\nconst a = 1\nconst b = 2\n```', { locale: 'zh-CN', cache: false, streaming: true, readImage: async () => undefined })
  expect(sanitize).toHaveBeenCalledTimes(1)
  expect(closed.nodes[0]?.type).toBe('fence')
  expect(closed.nodes[0] && 'html' in closed.nodes[0] ? closed.nodes[0].html : '').toContain('hljs-keyword')
})

it('流式 Message 不调用 markdownAsText，且计时器下沉为叶子不周期性重渲整条 Message', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  const asText = vi.spyOn(presentation, 'markdownAsText')
  const layoutSpy = vi.spyOn(presentation, 'messageLayout')

  const streamingMessage: ChatMessage = {
    id: 'm-stream',
    sessionId: 'a',
    role: 'assistant',
    content: '正在输出正文',
    status: 'streaming',
    createdAt: Date.now() - 2000,
    blocks: [
      { type: 'text', itemId: 't1', text: '正在输出正文' },
    ],
  }
  await f.render(h(Message, { entry: { message: streamingMessage, turnHistory: [], turnContinues: false, turnProgressAnchor: false } }))
  expect(asText).not.toHaveBeenCalled()

  layoutSpy.mockClear()
  // 经过 1500ms 计时刷新：只有秒级计时叶子更新，Message 本体不再重算 messageLayout
  await act(async () => { vi.advanceTimersByTime(1500) })
  expect(layoutSpy).not.toHaveBeenCalled()
  expect(asText).not.toHaveBeenCalled()

  // 流结束后才惰性计算 copyText
  const doneMessage: ChatMessage = { ...streamingMessage, status: 'done', endedAt: Date.now() }
  await f.render(h(Message, { entry: { message: doneMessage, turnHistory: [], turnContinues: false, turnProgressAnchor: false } }))
  expect(asText).toHaveBeenCalled()
})

it('无批注会话下 AnnotationEditor 与 Message 不执行批注 querySelectorAll，且编辑草稿打字不唤醒历史 Message', async () => {
  const f = await fixture()
  const messages = makeConversation(6)
  f.app.workspace.updateMessages('a', () => messages)

  const qsaSpy = vi.spyOn(Element.prototype, 'querySelectorAll')
  await f.render(h(MessageList, { sessionId: 'a' }))
  await settle()

  const annotationQueries = qsaSpy.mock.calls.filter(([selector]) =>
    typeof selector === 'string' && (
      selector.includes('data-chat-annotation-marker') ||
      selector.includes('data-chat-annotation-highlight')
    ),
  )
  expect(annotationQueries).toHaveLength(0)

  // 进入编辑最后一条用户消息 u6 并连续打字：历史消息不重算 messageLayout
  const layoutSpy = vi.spyOn(presentation, 'messageLayout')
  const canForkSpy = vi.spyOn(f.app.threads, 'canFork')
  await act(async () => { f.app.threads.beginEdit('a', 'u6') })
  layoutSpy.mockClear()
  canForkSpy.mockClear()

  await act(async () => {
    f.app.threads.update('a', { content: 'edited 1' })
    f.app.threads.update('a', { content: 'edited 12' })
    f.app.threads.update('a', { content: 'edited 123' })
  })

  expect(layoutSpy).not.toHaveBeenCalled()
  expect(canForkSpy).not.toHaveBeenCalled()

  // 添加带 selection 的批注后，高亮正常挂载，删除后正常清理
  const targetSegment = f.element.querySelector<HTMLElement>('[data-message-id="a1"] [data-quote-segment-id]')!
  const ref = createMessageReference({
    messageId: 'a1',
    role: 'assistant',
    content: 'answer',
    selection: { segmentId: targetSegment.dataset.quoteSegmentId!, start: 0, end: 6 },
  })
  await act(async () => { f.app.threads.cancel('a') })
  await act(async () => { f.app.workspace.updateLocal('a', { draftReferences: [ref] }) })
  expect(f.element.querySelectorAll('[data-chat-annotation-highlight]')).toHaveLength(1)
  expect(f.element.querySelectorAll('[data-chat-annotation-marker]')).toHaveLength(1)

  await act(async () => { f.app.workspace.updateLocal('a', { draftReferences: [] }) })
  expect(f.element.querySelectorAll('[data-chat-annotation-highlight]')).toHaveLength(0)
  expect(f.element.querySelectorAll('[data-chat-annotation-marker]')).toHaveLength(0)
})

it('MessageList 的 canEdit/canFork 在列表级仅计算一次，不再在每个 MessageAction 重复扫描，且遵循 paused', async () => {
  const f = await fixture()
  const messages = makeConversation(10)
  f.app.workspace.updateMessages('a', () => messages)

  const forkableSpy = vi.spyOn(messageEditLib, 'getForkableAssistantMessageIds')
  const showsEditSpy = vi.spyOn(messageEditLib, 'showsMessageEdit')
  const threadCanForkSpy = vi.spyOn(f.app.threads, 'canFork')

  await f.render(h(MessageList, { sessionId: 'a' }))

  // 10 轮 = 10 个 fork 按钮 + 1 个 edit 按钮：StrictMode 下至多列表级调用 1 次（StrictMode 双调 <= 2），绝非 10~20 次
  expect(forkableSpy.mock.calls.length).toBeLessThanOrEqual(2)
  expect(showsEditSpy).not.toHaveBeenCalled()
  expect(threadCanForkSpy).not.toHaveBeenCalled()
  expect(f.element.querySelectorAll('[aria-label="Edit message"]')).toHaveLength(1)
  expect(f.element.querySelectorAll('[aria-label="Fork from this response"]')).toHaveLength(10)

  // paused=true 时后台消息更新不穿透触发重算
  forkableSpy.mockClear()
  await f.render(h(MessageList, { sessionId: 'a', paused: true }))
  forkableSpy.mockClear()
  await act(async () => {
    f.app.workspace.updateMessages('a', prev => [
      ...prev,
      { id: 'a11', sessionId: 'a', role: 'assistant', content: 'bg', status: 'done', createdAt: 999, turnId: chatTurnId('a', 11) },
    ])
  })
  expect(forkableSpy).not.toHaveBeenCalled()
})

it('useSessionSubAgents 取消每帧 JSON.stringify/parse，流式增量保持数组引用稳定', async () => {
  const f = await fixture()
  const base: ChatMessage = {
    id: 'm1',
    sessionId: 'a',
    role: 'assistant',
    content: 'hi',
    status: 'streaming',
    createdAt: 1,
    blocks: [{ type: 'subagent', sessionId: 'child-1', label: 'worker' }],
  }
  f.app.workspace.updateMessages('a', () => [base])

  const snapshots: readonly unknown[] = []
  function Probe() {
    const { agents } = useSessionSubAgents('a')
    snapshots.push(agents)
    return h('output', null, String(agents.length))
  }

  const stringifySpy = vi.spyOn(JSON, 'stringify')
  const parseSpy = vi.spyOn(JSON, 'parse')
  await f.render(h(Probe))
  const firstRef = snapshots.at(-1)
  const renderCountAfterMount = snapshots.length
  stringifySpy.mockClear()
  parseSpy.mockClear()

  // 流式文本增量不改变 subagent 列表：不触发 JSON.stringify/parse，也不触发重渲染
  await act(async () => {
    f.app.workspace.updateMessages('a', prev => [{ ...prev[0]!, content: 'hi more text' }])
  })
  expect(stringifySpy).not.toHaveBeenCalled()
  expect(parseSpy).not.toHaveBeenCalled()
  expect(snapshots).toHaveLength(renderCountAfterMount)
  expect(snapshots.at(-1)).toBe(firstRef)
})

it('历史消息启用 content-visibility 标记（保留末尾 3 条），TurnRail 与 MessageAction 按需共享/懒挂载 Tooltip', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  const messages = makeConversation(6) // 12 条消息
  f.app.workspace.updateMessages('a', () => messages)

  await f.render(h(MessageList, { sessionId: 'a' }))

  const articles = [...f.element.querySelectorAll<HTMLElement>('article[data-message-id]')]
  expect(articles).toHaveLength(12)
  // 前 9 条（12 - 3）已定稿历史消息带 react-chat-message-historical，后 3 条不带
  for (let i = 0; i < 9; i += 1) {
    expect(articles[i]!.classList.contains('react-chat-message-historical')).toBe(true)
  }
  for (let i = 9; i < 12; i += 1) {
    expect(articles[i]!.classList.contains('react-chat-message-historical')).toBe(false)
  }

  // 静息态零 Tooltip 挂载
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)

  // MessageAction 悬停 400ms 后懒挂载 Tooltip，移开后立即卸载
  const forkButton = f.element.querySelector<HTMLButtonElement>('[aria-label="Fork from this response"]')!
  await act(async () => { forkButton.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })) })
  await act(async () => { vi.advanceTimersByTime(420) })
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
  await act(async () => { forkButton.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)

  // 独立验证 TurnRail：6 轮挂载时静息零 Tooltip，悬停 400ms 后弹出单一共享预览，移开后立即卸载
  const entries = presentation.presentMessages(messages)
  const box = (left: number, top: number) => ({
    x: left, y: top, left, top, right: left + 300, bottom: top + 20, width: 300, height: 20, toJSON() {},
  })
  function RailHarness() {
    const host = useRef<HTMLDivElement>(null)
    const column = useRef<HTMLDivElement>(null)
    return h('div', { ref: host },
      h('div', { ref: column }),
      h(TurnRail, { entries, host, column, bottomInset: 0, onJump: () => {} }),
    )
  }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    // 给 column 留足左侧 gutter (>= 48px) 让 TurnRail 显示
    if (this.parentElement && this.parentElement.children[0] === this && this.childElementCount === 0) return box(80, 0)
    return box(0, 0)
  })
  await f.render(h(RailHarness))

  const railButtons = [...f.element.querySelectorAll<HTMLButtonElement>('.chat-turn-rail-item')]
  expect(railButtons).toHaveLength(6)
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)

  await act(async () => { railButtons[0]!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })) })
  await act(async () => { vi.advanceTimersByTime(420) })
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('question 1')

  const list = f.element.querySelector<HTMLElement>('.chat-turn-rail-list')!
  await act(async () => { list.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)
})

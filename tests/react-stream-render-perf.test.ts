// @vitest-environment jsdom
import DOMPurify from 'dompurify'
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createMarkdown } from '@/composables/react/markdown'
import { createMessages } from '@/i18n/react'
import { applyRunEvent, editMessage, type RunCursor } from '@/stores/react/chat-messages'
import { finalizeAssistantMessage } from '@/lib/chat-stream-blocks'
import { markMessageInterrupted } from '@/lib/chat-interruption'
import type { ChatStreamEvent } from '@/services/chat.service'
import type { ChatItem, Message } from '@/types'
import { MessageList } from '@/components/react/chat/MessageList'
import { hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

const DOCUMENT = [
  '# 标题', '',
  '第一段，含行内公式 $a^2+b^2=c^2$ 与 [引用链接][ref]。', '',
  '- 列表一', '- 列表二', '',
  '| 列 | 值 |', '| --- | --- |', '| a | 1 |', '',
  '```ts', 'const value = 1', '```', '',
  '$$', 'E = mc^2', '$$', '',
  '> 引用块', '',
  '[ref]: https://example.com', '',
  '最后一段仍在增长，包含 **加粗** 与 `代码`。',
].join('\n')

function chunks(source: string, size: number) {
  const out: string[] = []
  for (let end = size; end < source.length + size; end += size) out.push(source.slice(0, Math.min(end, source.length)))
  return out
}

it('流式 Markdown 按块复用已写完的块，结果与整篇渲染一致', () => {
  const { t } = createMessages('zh-CN'), options = { locale: 'zh-CN', cache: false, readImage: async () => undefined }
  const streaming = createMarkdown(t)
  let last: ReturnType<typeof streaming.prepare> | undefined
  for (const source of chunks(DOCUMENT, 7)) last = streaming.prepare(source, options)
  // 逐个增量复用块缓存得到的结果，必须与一个全新渲染器一次渲染全文完全相同。
  expect(last!.nodes).toEqual(createMarkdown(t).prepare(DOCUMENT, options).nodes)

  // 末尾段落再增长一个字：前面的块都命中缓存，只清洗正在增长的那一块。
  const sanitize = vi.spyOn(DOMPurify, 'sanitize')
  streaming.prepare(DOCUMENT + '尾', options)
  expect(sanitize).toHaveBeenCalledTimes(1)
})

it('流式 Markdown 在引用定义变化时不复用旧块', () => {
  const { t } = createMessages('zh-CN'), options = { locale: 'zh-CN', cache: false, readImage: async () => undefined }
  const renderer = createMarkdown(t), html = (source: string) => renderer.prepare(source, options).nodes.map(node => node.type === 'stock-card' ? '' : node.html).join('')
  html('见 [文档][d]。\n\n[d]: https://a.example')
  expect(html('见 [文档][d]。\n\n[d]: https://b.example')).toContain('https://b.example')
})

/** 深度冻结：任何原地修改都会在严格模式下抛错，用来守住「写时复制，不改旧快照」。 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function tool(id: string, status: string): ChatItem {
  return { type: 'dynamicToolCall', id, tool: 'run', status, arguments: {}, contentItems: [{ type: 'inputText', text: 'x'.repeat(10) }] } as unknown as ChatItem
}

it('流式事件只替换被改动的消息与 block，旧快照不被修改', () => {
  const sessionId = 's1', cursor: RunCursor = { operation: 'turn' }, take = () => undefined
  let messages: Message[] = []
  const events: ChatStreamEvent[] = [
    { type: 'turn-started', turnId: 'turn-1', operation: 'turn' },
    { type: 'reasoning-delta', itemId: 'r1', delta: '想' },
    { type: 'reasoning-delta', itemId: 'r1', delta: '一想' },
    { type: 'tool-lifecycle', event: { stage: 'started', item: tool('t1', 'inProgress') } },
    { type: 'tool-lifecycle', event: { stage: 'completed', item: tool('t1', 'completed') } },
    { type: 'step-start', step: { id: 'step-1', title: 'a', status: 'running', startedAt: 1 } as never },
    { type: 'step-end', stepId: 'step-1', status: 'done' as never },
    { type: 'tool-lifecycle', event: { stage: 'started', item: tool('t2', 'inProgress') } },
    { type: 'text-delta', delta: '你', itemId: 'x1' },
    { type: 'text-delta', delta: '好', itemId: 'x1' },
    { type: 'text-phase', itemId: 'x1', phase: 'final_answer' as never },
    { type: 'reasoning-full', itemId: 'r1', text: '整块', endedAt: 5 },
    { type: 'retrying', error: { message: 'e' } as never },
    { type: 'error', error: { message: 'e2' } as never },
  ]
  for (const event of events) {
    const before = deepFreeze(messages)
    messages = applyRunEvent(sessionId, before, cursor, event, take, false)
    if (event.type === 'text-delta' && event.delta === '好') {
      // 只有正在增长的正文块是新的，思考块与已完成的工具条目沿用旧引用，渲染可以跳过它们。
      const [previous] = before, [next] = messages
      expect(next!.blocks!.slice(0, -1)).toEqual(previous!.blocks!.slice(0, -1))
      next!.blocks!.slice(0, -1).forEach((block, index) => expect(block).toBe(previous!.blocks![index]))
      expect(next!.blocks!.at(-1)).not.toBe(previous!.blocks!.at(-1))
    }
  }
  const assistant = messages[0]!
  expect(assistant.content).toBe('你好')
  expect(assistant.blocks?.find(block => block.type === 'reasoning')).toMatchObject({ text: '想一想', endedAt: expect.any(Number) })
  expect(assistant.steps?.[0]).toMatchObject({ status: 'done', endedAt: expect.any(Number) })

  // 收口路径（中断、结束）同样只改副本。
  const frozen = deepFreeze(messages)
  expect(() => editMessage(frozen, assistant.id, message => markMessageInterrupted(message, 'user', 10))).not.toThrow()
  expect(() => editMessage(frozen, assistant.id, message => finalizeAssistantMessage(message, false, true))).not.toThrow()
  const interrupted = editMessage(frozen, assistant.id, message => markMessageInterrupted(message, 'user', 10))[0]!
  expect(interrupted.blocks?.find(block => block.type === 'tool' && block.item.id === 't2')).toMatchObject({ item: { status: 'failed' } })
})


it('隐藏的对话视图暂停跟随消息：流式输出不在后台渲染，回到前台取最新', async () => {
  const f = await renderFixture()
  try {
    f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
    await settleRender()
    const user = (id: string, content: string): Message => ({ id, sessionId: 'a', role: 'user', content, status: 'done', createdAt: 1, turnId: 't-'+id })
    f.app.workspace.updateMessages('a', () => [user('u1', '第一条')])
    await f.render(h(MessageList, { sessionId: 'a' }))
    expect(f.el.textContent).toContain('第一条')
    await f.render(h(MessageList, { sessionId: 'a', paused: true }))
    await act(async () => { f.app.workspace.updateMessages('a', list => [...list, user('u2', '后台到达')]) })
    expect(f.el.textContent).not.toContain('后台到达')
    await f.render(h(MessageList, { sessionId: 'a' }))
    expect(f.el.textContent).toContain('后台到达')
  } finally { await f.dispose() }
})

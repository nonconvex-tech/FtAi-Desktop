// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createMarkdown } from '@/composables/react/markdown'
import { createMessages } from '@/i18n/react'
import type { Message } from '@/types'
import { MessageList } from '@/components/react/chat/MessageList'
import { hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('流式 Markdown 在引用定义变化时不复用旧块', () => {
  const { t } = createMessages('zh-CN'), options = { locale: 'zh-CN', cache: false, readImage: async () => undefined }
  const renderer = createMarkdown(t), html = (source: string) => renderer.prepare(source, options).nodes.map(node => node.type === 'stock-card' ? '' : node.html).join('')
  html('见 [文档][d]。\n\n[d]: https://a.example')
  expect(html('见 [文档][d]。\n\n[d]: https://b.example')).toContain('https://b.example')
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

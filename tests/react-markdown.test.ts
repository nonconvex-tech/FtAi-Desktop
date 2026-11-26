// @vitest-environment jsdom
import { createElement, act, StrictMode, Profiler, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createMarkdown } from '@/composables/react/markdown'
import { createMessages } from '@/i18n/react'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ChatFeatures } from '@/components/react/chat/context'
import { Markdown, MarkdownView } from '@/components/react/chat/Markdown'
import { Message } from '@/components/react/chat/Message'
import { Blocks } from '@/components/react/chat/Blocks'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'
import * as presentation from '@/composables/react/chat-presentation'
import type { ChatBlock, Message as ChatMessage } from '@/types'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks() })
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) }) }
async function until(check: () => boolean) { for (let i = 0; i < 100 && !check(); i++) await settle(); expect(check()).toBe(true) }
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = applicationFixture(), application = createApplication(f.services)
  await application.ready; expect(application.store.getState().phase).toBe('ready'); await application.foundation.preferences.setLocale('en-US')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, application), element = document.createElement('div')
  document.body.append(element); const root = createRoot(element)
  const render = async (child: ReactNode) => { await act(async () => root.render(createElement(StrictMode, null,
    createElement(ApplicationProvider, { application }, createElement(CoreMessagesProvider, { messages: application.foundation.messages }, createElement(TooltipProvider, null, createElement(ChatFeatures, { host: features }, child))))))) }
  cleanups.push(async () => { await act(async () => root.unmount()); features.dispose(); registry.dispose(); application.dispose(); element.remove() })
  return { ...f, application, registry, features, element, render }
}
it('Markdown 禁止 HTML/脚本，表格、CJK 强调、公式和转义代码保持可用，所有链接只留确认占位', async () => {
  const messages = createMessages('zh-CN'), parser = createMarkdown(messages.t)
  const nodes = await parser.render('<img src=x onerror=alert(1)>\n\n**加粗。**后续\n\n[外部](https://example.test/path)\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n$E=mc^2$\n\n```js\nconst x = "<script>";\n```', { readImage: vi.fn(async () => undefined) })
  const html = nodes.map(node => node.html).join('')
  expect(html).not.toContain('<img src='); expect(html).toContain('&lt;img'); expect(html).toContain('<strong>加粗。</strong>'); expect(html).toContain('<table>'); expect(html).toContain('katex'); expect(html).not.toContain('<math'); expect(html).toContain('data-resource-href="https://example.test/path"'); expect(html).toContain('href="#"'); expect(html).toContain('code-block-card'); expect(html).not.toContain('<script>')
  messages.dispose()
})
it('模型网络图片转换成链接；本机图片只经注入读取，未闭合或嵌套围栏不变成插件卡片', async () => {
  const messages = createMessages('en-US'), parser = createMarkdown(messages.t), read = vi.fn(async () => 'data:image/png;base64,cHJvb2Y=')
  const nodes = await parser.render('![remote](https://evil.test/collect.png)\n\n![local](./proof.png)\n\n```proof\n{"v":1}\n```\n\n> ```proof\n> nested\n> ```\n\n```proof\npartial', { cwd: '/tmp', readImage: read })
  const html = nodes.map(node => node.html).join('')
  expect(html).not.toContain('src="https://'); expect(html).toContain('data-resource-href="https://evil.test/collect.png"'); expect(html).toContain('src="data:image/png;base64,'); expect(read).toHaveBeenCalledExactlyOnceWith('/tmp/proof.png')
  expect(nodes.filter(node => node.type === 'fence')).toHaveLength(1)
  const trusted = await parser.render('![user](https://example.test/p.png)', { readImage: read, allowRemoteImages: true })
  expect(trusted[0]?.html).toContain('src="https://example.test/p.png"')
  messages.dispose()
})
it('插件代码块可注册和撤销；解析失败保留原文，不可通过中键点击绕过链接确认', async () => {
  const f = await fixture(), source = '```proof\n{"text":"card"}\n```\n\n[link](https://example.test)\n\n[![wrapped](https://images.test/proof.png)](https://target.test)'
  await f.render(createElement(Markdown, { source }))
  await until(() => !!f.element.querySelector('.code-block-card'))
  let remove = () => {}
  await act(async () => { remove = f.registry.register({ id: 'proof', name: () => 'proof', description: () => '', markdownBlocks: [{ lang: 'proof', parse: JSON.parse, component: ({ data }: { data: { text: string } }) => createElement('strong', { 'data-proof': true }, data.text) }] }) })
  await until(() => f.element.querySelector('[data-proof]')?.textContent === 'card')
  await act(async () => remove())
  expect(f.element.querySelector('[data-proof]')).toBeNull(); expect(f.element.querySelector('.code-block-card')).not.toBeNull()
  const anchor = f.element.querySelector('a')!
  await act(async () => anchor.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })))
  expect(f.application.content.store.getState().target?.value).toBe('https://example.test')
  expect(f.services.content.links.open).not.toHaveBeenCalled()
  f.application.content.close()
  const wrapped = f.element.querySelector('.markdown-image-remote')!
  await act(async () => wrapped.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true, cancelable: true })))
  expect(f.application.content.store.getState().target?.value).toBe('https://target.test')
  f.application.content.close()
  const ignored = document.createElement('span'); ignored.dataset.resourceLinkIgnore = 'true'; anchor.append(ignored)
  await act(async () => ignored.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true, cancelable: true })))
  expect(f.application.content.store.getState().target).toBeNull()
})
it('迟到本机图片不能覆盖更新后的 Markdown，代码复制保持原文', async () => {
  const f = await fixture(), image = deferred<import('@/services/file-viewer.service').FileViewSnapshot>()
  f.services.content.files.stat.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, sizeBytes: 1 }); f.services.content.files.read.mockReturnValue(image.promise)
  await f.render(createElement(Markdown, { source: '![old](/tmp/old.png)' })); await settle()
  await f.render(createElement(Markdown, { source: '```ts\nconst proof = "<tag>";\n```' }))
  await until(() => !!f.element.querySelector('[data-code-block-copy]'))
  image.resolve({ exists: true, isFile: true, isDirectory: false, tooLarge: false, sizeBytes: 1, text: null, mimeType: 'image/png', base64: 'b2xk' }); await settle()
  expect(f.element.querySelector('img')).toBeNull()
  await act(async () => (f.element.querySelector('[data-code-block-copy]') as HTMLElement).click())
  expect(f.services.content.report.copyMarkdown).toHaveBeenCalledWith('const proof = "<tag>";\n')
})
it.each([Markdown, MarkdownView])('纯文本长流在本次提交就显示最新内容，不经 effect 逐段补交旧文本（%#）', async Component => {
  const f = await fixture(), commits: string[] = []
  const render = (source: string) => f.render(createElement(Profiler, { id: 'stream', onRender: () => commits.push(f.element.querySelector('.markdown-view')?.textContent ?? '') }, createElement(Component, { source })))
  await render('begin')
  for (let index = 1; index <= 60; index++) {
    commits.length = 0
    const source = Array.from({ length: index }, (_, line) => `line ${line}`).join('\n')
    await render(source)
    // 每个增量只需一次提交；不能先交旧正文，再由派生 state 触发第二次更新。
    expect(commits).toHaveLength(1)
    expect(commits[0]).toContain(`line ${index - 1}`)
  }
})
it.each([undefined, '/explicit'])('滚动、草稿和同会话其他消息的增量不重算未变化气泡（cwd=%s）', async cwd => {
  const f = await fixture(), layout = vi.spyOn(presentation, 'messageLayout')
  const stable: ChatMessage = { id: 'stable', sessionId: 'a', role: 'assistant', content: 'stable body', status: 'done', createdAt: 1 }
  const changing: ChatMessage = { ...stable, id: 'changing', content: 'begin' }
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { cwd: '/source' })], sideChats: [] })
  f.application.workspace.updateMessages('a', () => [stable, changing])
  const entry = { message: stable, turnHistory: [], turnContinues: false, turnProgressAnchor: false }
  await f.render(createElement(Message, { entry, cwd }))
  await settle(); layout.mockClear()
  // 保留真实计算，只观察气泡本体；卡片的独立订阅可以更新，不能以整棵子树零提交作为前提。
  // 使用真实工作区更新，不靠渲染时长门槛判断是否重复计算。
  await act(async () => { f.application.workspace.setScrollTop('a', 120); f.application.workspace.updateLocal('a', { draft: 'keep draft' }) })
  expect(layout).not.toHaveBeenCalled()
  await act(async () => { f.application.workspace.updateMessages('a', messages => messages.map(message => message.id === changing.id ? { ...message, content: 'begin tail' } : message)) })
  expect(layout).not.toHaveBeenCalled()
  expect(f.element.textContent).toContain('stable body')
  expect(f.application.workspace.messages.get('a').at(-1)?.content).toBe('begin tail')
})
it('来源项目目录变化仍更新历史图片，显式 cwd 不受其他会话和项目更新影响', async () => {
  const f = await fixture()
  f.services.content.files.stat.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, sizeBytes: 1 })
  f.services.content.files.read.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, text: null, base64: 'AAAA', mimeType: 'image/png', tooLarge: false, sizeBytes: 1 })
  const project = { id: 'p', name: 'source', folderPath: '/history', createdAt: 1, updatedAt: 1 }
  f.events.projects.emit({ ready: true, projects: [project] })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { projectId: 'p' }), hostSession('b', { cwd: '/foreground' })], sideChats: [] })
  f.application.workspace.selectSession('b')
  const message: ChatMessage = { id: 'image', sessionId: 'a', role: 'assistant', content: '![history](proof.png)', status: 'done', createdAt: 1 }
  const entry = { message, turnHistory: [], turnContinues: false, turnProgressAnchor: false }
  await f.render(createElement(Message, { entry }))
  await until(() => f.services.content.files.read.mock.calls.some(([path]) => path === '/history/proof.png'))
  await act(async () => { f.events.projects.emit({ ready: true, projects: [{ ...project, folderPath: '/moved' }] }) })
  await until(() => f.services.content.files.read.mock.calls.some(([path]) => path === '/moved/proof.png'))
  await f.render(createElement(Message, { entry, cwd: '/explicit' }))
  await until(() => f.services.content.files.read.mock.calls.some(([path]) => path === '/explicit/proof.png'))
  f.services.content.files.read.mockClear()
  await act(async () => { f.events.projects.emit({ ready: true, projects: [{ ...project, folderPath: '/other' }] }) })
  expect(f.services.content.files.read).not.toHaveBeenCalled()
  expect(f.element.querySelector('img')?.src).toBe('data:image/png;base64,AAAA')
})
it('准备文档不启动 IO，本机图片占位安全；图片完成后链接和高亮不丢失', async () => {
  const messages = createMessages('en-US'), parser = createMarkdown(messages.t), image = deferred<string | undefined>(), readImage = vi.fn(() => image.promise)
  const prepared = parser.prepare('[target](https://example.test/proof)\n\n![local](./proof.png)\n\n```ts\nconst x = 1\n```', { cwd: '/tmp', readImage })
  expect(readImage).not.toHaveBeenCalled()
  expect(prepared.nodes.map(node => node.html).join('')).not.toContain('src="./proof.png"')
  const resolved = prepared.resolve!()
  expect(readImage).toHaveBeenCalledExactlyOnceWith('/tmp/proof.png')
  image.resolve('data:image/png;base64,cHJvb2Y=')
  const html = (await resolved).map(node => node.html).join('')
  expect(html).toContain('data-resource-href="https://example.test/proof"')
  expect(html).toContain('src="data:image/png;base64,cHJvb2Y="')
  expect(html).toContain('hljs-keyword')
  messages.dispose()
})
it('最终回答开始时折叠轨迹，用户展开后增量不再收起；MCP App 位置在轮末保持 DOM 身份', async () => {
  const f = await fixture()
  let message: ChatMessage = { id: 'm', sessionId: 'a', role: 'assistant', createdAt: Date.now(), status: 'streaming', content: 'answer', blocks: [
    { type: 'text', itemId: 'work', text: 'working', phase: 'commentary' }, { type: 'text', itemId: 'answer', text: 'answer', phase: 'final_answer' },
  ] }
  let progressAnchor = false
  const row = () => createElement(Message, { entry: { message, turnHistory: [], turnContinues: progressAnchor, turnProgressAnchor: progressAnchor } })
  await f.render(row()); await until(() => f.element.textContent!.includes('answer'))
  expect(f.element.querySelector('.chat-turn-header')?.getAttribute('aria-expanded')).toBe('false')
  await act(async () => (f.element.querySelector('.chat-turn-header') as HTMLElement).click())
  message = { ...message, content: 'answer tail', blocks: [message.blocks![0], { ...message.blocks![1], text: 'answer tail' }] as ChatMessage['blocks'] }; await f.render(row())
  expect(f.element.querySelector('.chat-turn-header')?.getAttribute('aria-expanded')).toBe('true')
  await act(async () => (f.element.querySelector('.chat-turn-header') as HTMLElement).click())
  message = { ...message, blocks: [{ type: 'tool', item: { type: 'mcpToolCall', id: 'app', server: 's', tool: 't', arguments: {}, status: 'completed', resourceUri: 'ui://app', result: { content: [] }, durationMs: 1 } }, message.blocks![1]] }; await f.render(row())
  const anchor = f.element.querySelector('[data-mcp-app-inline-host="app"]'); expect(anchor).not.toBeNull()
  message = { ...message, status: 'done', endedAt: Date.now() }; await f.render(row())
  expect(f.element.querySelector('[data-mcp-app-inline-host="app"]')).toBe(anchor)
  expect(f.element.querySelector('iframe')).toBeNull()
  const error = { kind: 'provider' as const, title: 'test', message: 'failed', recoverable: true }
  message = { ...message, status: 'error', retryState: { status: 'failed', attempt: 1, error, startedAt: 1, updatedAt: 2 }, blocks: [{ type: 'tool', item: { type: 'contextCompaction', id: 'compact', status: 'completed' } }, { type: 'error', text: 'failed', error }] }
  await f.render(row())
  expect(f.element.querySelectorAll('[data-tool-id="compact"]')).toHaveLength(1)
  expect(f.element.querySelector('.chat-turn-header')).toBeNull()
  expect(f.element.textContent).not.toContain('Retrying')
  vi.spyOn(Date, 'now').mockReturnValue(10000)
  progressAnchor = true
  message = { ...message, status: 'done', retryState: undefined, createdAt: Date.now()-3500, endedAt: Date.now()-2500, blocks: [{ type: 'text', text: 'ongoing work' }] }
  await f.render(row())
  expect(f.element.querySelector('.chat-turn-header')?.textContent).toContain(f.application.foundation.messages.t('chat.message.workingFor', { duration: '3s' }))
  await f.render(createElement(Message, { entry: { message, turnHistory: [], turnContinues: false, turnProgressAnchor: false }, embedded: true }))
  expect(f.element.querySelector('.chat-turn-status')).toBeNull()
  expect(f.element.querySelector('.chat-turn-header')).toBeNull()
  message = { ...message, status: 'streaming', blocks: [{ type: 'tool', item: { type: 'contextCompaction', id: 'active', status: 'inProgress' } }] }
  await f.render(row())
  expect(f.element.querySelectorAll('[role="status"]')).toHaveLength(0)
})

it('子 Agent 的回报与结束是轨迹里的一行：按委派时记下的名字和即时语言显示，回报正文只在展开后显示', async () => {
  const f = await fixture()
  f.application.workspace.applyCatalog({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  const record: ChatMessage = { id: 'parent', role: 'assistant', sessionId: 'a', content: '', status: 'done', createdAt: 1, blocks: [{ type: 'subagent', sessionId: 'child', label: 'proof child' }] }
  f.application.workspace.updateMessages('a', () => [record])
  let note: Extract<ChatBlock, { type: 'subagentNote' }> = { type: 'subagentNote', itemId: 'subagent-note:2', subAgentSessionId: 'child', event: 'message', text: 'private report body' }
  const row = () => createElement(Blocks, { blocks: [note], sessionId: 'a' })
  await f.render(row())
  expect(f.element.querySelector('.transcript-row')?.textContent).toContain('Sub-agent “proof child” sent a message'); expect(f.element.textContent).not.toContain('private report body')
  await act(async () => f.element.querySelector('button')!.click())
  expect(f.element.textContent).toContain('private report body')
  note = { ...note, itemId: 'subagent-note:3', event: 'settled', text: '' }; await f.render(row())
  // 结束没有正文：是不能点的静态行，没有展开箭头
  expect(f.element.textContent).toContain('Sub-agent “proof child” ended'); expect(f.element.querySelector('button')).toBeNull(); expect(f.element.querySelector('.transcript-row-static')).not.toBeNull()
  await act(async () => { await f.application.foundation.preferences.setLocale('zh-CN') })
  expect(f.element.textContent).toContain('子 Agent「proof child」已结束')
  f.application.workspace.updateMessages('a', () => [])
  await f.render(row()); expect(f.element.textContent).toContain('子 Agent 已结束')
})
it('表格卡片：复制放 HTML 与 Markdown，下载经菜单选格式、以上方标题命名；生成中不响应，插件的 MarkdownView 没有按钮', async () => {
  const f = await fixture(), source = '**齐备度**\n\n| A | B |\n|:-|-:|\n| **x** | 1,000 |'
  const copy = () => f.element.querySelector<HTMLButtonElement>('[data-table-action="copy"]')!
  await f.render(createElement(Markdown, { source, streaming: true }))
  expect(f.element.querySelector('.markdown-view')?.hasAttribute('data-streaming')).toBe(true)
  await act(async () => copy().click())
  expect(f.services.content.tables.copy).not.toHaveBeenCalled()

  await f.render(createElement(Markdown, { source }))
  expect(f.element.querySelector('.markdown-view')?.hasAttribute('data-streaming')).toBe(false)
  expect(copy().getAttribute('aria-label')).toBe('Copy table')
  await act(async () => copy().click())
  expect(f.services.content.tables.copy).toHaveBeenCalledWith(
    '<table><thead><tr><th style="text-align:left">A</th><th style="text-align:right">B</th></tr></thead><tbody><tr><td style="text-align:left"><b>x</b></td><td style="text-align:right">1,000</td></tr></tbody></table>',
    '| A | B |\n| :--- | ---: |\n| x | 1,000 |')
  await until(() => copy().classList.contains('is-copied'))

  await act(async () => f.element.querySelector<HTMLButtonElement>('[data-table-action="download"]')!.click())
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  expect(items.map(item => item.textContent)).toEqual(['CSV', 'Excel (.xlsx)'])
  await act(async () => items[0]!.click())
  await until(() => f.services.content.tables.save.mock.calls.length === 1)
  const [name, format, contents] = f.services.content.tables.save.mock.calls[0]!
  expect(name).toMatch(/^齐备度_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.csv$/); expect(format).toBe('csv'); expect(contents).toBe('﻿A,B\r\nx,"1,000"\r\n')

  await f.render(createElement(MarkdownView, { source }))
  expect(f.element.querySelector('table')).not.toBeNull(); expect(f.element.querySelector('[data-table-block]')).toBeNull()
})

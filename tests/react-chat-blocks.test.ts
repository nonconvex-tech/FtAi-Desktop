// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Blocks, ErrorCard, Tool } from '@/components/react/chat/Blocks'
import { Markdown } from '@/components/react/chat/Markdown'
import type { ChatBlock, ChatItem } from '@/types'
import { failureError, knownError } from '@/lib/chat-error'
import { renderFixture, settleRender } from './helpers/react-render'
import { deferred } from './helpers/react-application'

// 核对消息块实际渲染的结构与文案。
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllGlobals(); document.body.replaceChildren() })
async function fixture() { const f = await renderFixture(); cleanup.push(f.dispose); return f }
const text = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
it('错误卡：标题与说明按错误码取当前语言的文案，首屏只留 HTTP 状态；原文只在技术详情里，复制完整诊断', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  await f.render(h(ErrorCard, { error: failureError({ code: 'RATE_LIMIT', message: 'tools.53.custom.input_schema: unsupported', status: 429 }), retryCount: 2 }))
  const card = f.el.querySelector('section[role=alert]')!
  expect(card.className).toContain('flex'); expect(card.querySelector('svg')).not.toBeNull()
  expect(text(card.querySelector('h3'))).toBe(t('chat.error.title.overloaded'))
  expect(text(card.querySelector('p'))).toBe(t('chat.error.message.overloaded'))
  expect(text(card.querySelector('.text-2xs'))).toBe('HTTP 429')
  const summary = card.querySelector('summary')!
  expect(text(summary)).toBe(t('chat.error.card.technicalDetails')); expect(summary.querySelector('svg')).not.toBeNull()
  expect(card.querySelector('pre')?.textContent).toBe('tools.53.custom.input_schema: unsupported')
  expect(text(card)).toContain(t('chat.error.card.troubleshootingOnly'))
  const copy = [...card.querySelectorAll('button')].find(button => text(button) === t('chat.error.card.copyDetails'))!
  await act(async () => copy.click())
  const copied = f.services.content.report.copyMarkdown.mock.calls.at(-1)?.[0] as string
  expect(copied).toContain(t('chat.error.card.diagnosticCode', { value: 'RATE_LIMIT' })); expect(copied).toContain(t('chat.error.card.retryCount', { count: 2 })); expect(copied).toContain('HTTP 429')
  // 不认识的错误码按「回复未能完成」显示，错误码进技术详情
  await f.render(h(ErrorCard, { error: failureError({ code: 'MY_PLUGIN_CODE', message: 'x' }) }))
  expect(text(f.el.querySelector('h3'))).toBe(t('chat.error.title.unknown'))
  // 界面知道含义的错误：说明是它自己的文案，没有技术详情
  await f.render(h(ErrorCard, { error: knownError('chat.attachments.tooManyImages') }))
  expect(text(f.el.querySelector('p'))).toBe(t('chat.attachments.tooManyImages'))
  expect(f.el.querySelector('details')).toBeNull()
})

it('额度用尽且会话走 FtAi 托管路由时显示「查看额度」，打开账户页', async () => {
  const f = await fixture(), open = vi.spyOn(f.shell, 'openSettings'), quota = failureError({ code: 'QUOTA', message: 'Insufficient Balance', status: 402 })
  const seed = (providerName: string) => act(async () => f.app.workspace.store.setState(state => ({ sessions: new Map(state.sessions).set('s', { id: 's', selectedProviderName: providerName } as never) })))
  await seed('ftai')
  await f.render(h(ErrorCard, { error: quota, sessionId: 's' }))
  const button = [...f.el.querySelectorAll('button')].find(entry => text(entry) === f.app.foundation.messages.t('chat.error.card.openQuotaSettings'))!
  await act(async () => button.click())
  expect(open).toHaveBeenCalledWith('account')
  await seed('openai')
  await f.render(h(ErrorCard, { error: quota, sessionId: 's' }))
  expect(text(f.el)).not.toContain(f.app.foundation.messages.t('chat.error.card.openQuotaSettings'))
})

it('上下文压缩是普通工具行；失败时展开看「错误：…」', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  await f.render(h(Tool, { item: { type: 'contextCompaction', id: 'compact', status: 'completed' } }))
  expect(text(f.el.querySelector('.transcript-row-verb'))).toBe(t('chat.tool.compacted')); expect(text(f.el.querySelector('.transcript-row-title'))).toBe(t('chat.tool.context'))
  expect(f.el.querySelector('.transcript-row-button')).toBeNull()
  await f.render(h(Tool, { item: { type: 'contextCompaction', id: 'compact', status: 'failed', error: { message: 'too long' } } }))
  const row = f.el.querySelector<HTMLButtonElement>('.transcript-row-button.is-error')!
  await act(async () => row.click())
  expect(text(f.el.querySelector('.transcript-detail-error'))).toBe(t('chat.tool.error', { value: 'too long' }))
})

it('已决策的提问收成一行「模型提问 → 答案」，保密题不回显；未决策的不在消息流里', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const questions = [{ id: 'a', header: '范围', question: '?' }, { id: 'b', header: '口令', question: '?', isSecret: true }]
  const blocks: ChatBlock[] = [{ type: 'userInput', blockId: 'done', requestId: 'r1', questions, decided: true, answers: { a: ['全部'], b: ['secret'] } }, { type: 'userInput', blockId: 'open', requestId: 'r2', questions }]
  await f.render(h(Blocks, { blocks }))
  expect(f.el.querySelectorAll('details')).toHaveLength(0)
  const line = text(f.el)
  expect(line).toContain(`${t('chat.questions.title')}→`); expect(line).toContain(t('chat.questions.separator')); expect(line).not.toContain('secret')
  expect(f.el.querySelector('.text-success')).not.toBeNull()
})

it('read 显示读取动词、文件路径与行号范围；文本 read 不可展开', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const item = { type: 'toolCall', id: 'read', tool: 'read', arguments: { path: '/repo/src/main.ts' }, status: 'completed', output: 'Returned lines: 10 - 20\ncode', error: null, durationMs: 1 } as ChatItem
  await f.render(h(Tool, { item, cwd: '/repo' }))
  const row = f.el.querySelector('.transcript-row')!
  expect(row.classList.contains('transcript-row-static')).toBe(true)
  expect(text(row.querySelector('.transcript-row-verb'))).toBe(t('chat.tool.read'))
  expect(row.querySelector('[aria-label="src/main.ts"]')).not.toBeNull()
  expect(text(row.querySelector('.transcript-row-meta'))).toBe(t('chat.tool.readLineRangeMeta', { start: 10, end: 20 }))
})

it('命令卡：shell、耗时、$ 提示行与「命令/输出」复制按钮；无输出时显示空态', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const item = { type: 'commandExecution', id: 'cmd', command: "/bin/zsh -lc 'ls -la'", cwd: '/repo', status: 'completed', aggregatedOutput: '', durationMs: 1500 } as ChatItem
  await f.render(h(Tool, { item }))
  const row = f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!
  expect(row.querySelector('.transcript-row-title')?.className).toContain('font-mono')
  await act(async () => row.click())
  const card = f.el.querySelector('.transcript-command-card')!
  expect(text(card.querySelector('.transcript-command-shell'))).toBe('zsh'); expect(text(card.querySelector('.transcript-command-duration'))).toBe('1.5s')
  expect(text(card.querySelector('.transcript-command-prompt'))).toBe('$'); expect(text(card.querySelector('.transcript-command-text'))).toBe('ls -la')
  expect([...card.querySelectorAll('.transcript-command-copy-btn')].map(text)).toEqual([t('chat.tool.command')])
  expect(text(card.querySelector('.transcript-command-empty'))).toBe(t('chat.tool.noOutputSuccess'))
  expect(f.el.querySelector('.transcript-item-details')?.className).not.toContain('space-y')
})

it('命令有说明时主行显示说明、不带「已运行」前缀，展开后命令卡保留完整命令', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const item = { type: 'commandExecution', id: 'cmd', command: 'ls -la\npwd', displayTitle: '查看工作区文件', cwd: '/repo', status: 'completed', aggregatedOutput: 'a.txt', durationMs: 1 } as ChatItem
  await f.render(h(Tool, { item }))
  const row = f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!
  expect(text(row.querySelector('.transcript-row-title'))).toBe('查看工作区文件')
  expect(row.querySelector('.transcript-row-title')?.className).not.toContain('font-mono')
  expect(row.querySelector('.transcript-row-verb')).toBeNull()
  expect(row.textContent).not.toContain(t('chat.tool.ran'))
  await act(async () => row.click())
  const command = f.el.querySelector('.transcript-command-text')!
  expect(command.textContent).toBe('ls -la\npwd'); expect(command.className).toContain('whitespace-pre-wrap')
})

it('宿主的 read 用 file_path：行内显示路径，没读完时按「Showing lines」给出行号范围', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const item = { type: 'toolCall', id: 'read', tool: 'read', arguments: { file_path: '/repo/src/main.ts', offset: 5 }, status: 'completed', output: '<content>\n5: a\n(Showing lines 5-9 of 40. Use offset=10 to continue.)\n</content>', error: null, durationMs: 1 } as ChatItem
  await f.render(h(Tool, { item, cwd: '/repo' }))
  const row = f.el.querySelector('.transcript-row')!
  expect(row.querySelector('[data-activity-icon="read"]')).not.toBeNull()
  expect(row.querySelector('[aria-label="src/main.ts"]')).not.toBeNull()
  expect(text(row.querySelector('.transcript-row-meta'))).toBe(t('chat.tool.readLineRangeMeta', { start: 5, end: 9 }))
})

it('read_image 显示「已读取 + 文件路径」与右侧缩略图，展开后直接预览图片且不暴露内部 XML 包装', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const png = 'data:image/png;base64,AAAA'
  f.services.content.chat.readImageAttachment.mockResolvedValue(png)
  const item = {
    type: 'toolCall', id: 'ri', tool: 'read_image', arguments: { file_path: '/repo/12-run-end.png' }, status: 'completed',
    output: '<path>/repo/12-run-end.png</path>\n<type>image</type>', resultImages: [{ sessionId: 's1', attachmentId: 'sha256:img1' }], error: null, durationMs: 1,
  } as ChatItem
  await f.render(h(Tool, { item, cwd: '/repo' }))
  const row = f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!
  expect(row.querySelector('[data-activity-icon="read"]')).not.toBeNull()
  expect(text(row.querySelector('.transcript-row-verb'))).toBe(t('chat.tool.read'))
  expect(row.querySelector('[aria-label="12-run-end.png"]')).not.toBeNull()
  expect(f.el.querySelector<HTMLImageElement>('.transcript-thumbs img')?.src).toBe(png)
  await act(async () => row.click())
  expect(f.el.querySelector('.transcript-thumbs')).toBeNull()
  const details = f.el.querySelector('.transcript-item-details')!
  expect(details.textContent).not.toContain('<path>')
  expect(details.querySelector<HTMLImageElement>('img')?.src).toBe(png)
})

it('行首图标按种类区分：运行中转圈，失败标红，有标题的命令中止后换成停止图标并留读屏文字', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const command = (patch: Partial<Extract<ChatItem, { type: 'commandExecution' }>>) => ({ type: 'commandExecution', id: 'cmd', command: 'ls', displayTitle: '列出文件', cwd: '/repo', status: 'completed', aggregatedOutput: '', durationMs: 1, ...patch }) as ChatItem
  const icon = () => f.el.querySelector('.transcript-row-icon')?.getAttribute('data-activity-icon')
  await f.render(h(Tool, { item: command({}) }))
  expect(icon()).toBe('command'); expect(f.el.querySelector('.sr-only')).toBeNull()
  await f.render(h(Tool, { item: command({ status: 'inProgress' }) }))
  expect(icon()).toBe('running'); expect(text(f.el.querySelector('.sr-only'))).toBe(t('chat.tool.running'))
  await f.render(h(Tool, { item: command({ status: 'failed' }) }))
  expect(icon()).toBe('command'); expect(f.el.querySelector('.transcript-row.is-error')).not.toBeNull(); expect(text(f.el.querySelector('.sr-only'))).toBe(t('chat.tool.runFailed'))
  await f.render(h(Tool, { item: command({ aborted: true }) }))
  expect(icon()).toBe('aborted'); expect(text(f.el.querySelector('.sr-only'))).toBe(t('chat.tool.runAborted'))
  await f.render(h(Tool, { item: { type: 'toolCall', id: 'g', tool: 'grep', arguments: {}, status: 'completed', output: 'x', error: null, durationMs: 1 } }))
  expect(icon()).toBe('search')
})

it('两段正文之间的连续步骤折成一组：组头是图标加分类摘要，点开逐条列出', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const command = (id: string): ChatBlock => ({ type: 'tool', item: { type: 'commandExecution', id, command: 'ls', cwd: '/repo', status: 'completed', aggregatedOutput: '', durationMs: 1 } })
  const read: ChatBlock = { type: 'tool', item: { type: 'toolCall', id: 'read', tool: 'read', arguments: { file_path: '/repo/a.ts' }, status: 'completed', output: 'x', error: null, durationMs: 1 } }
  await f.render(h(Blocks, { blocks: [{ type: 'text', text: '先看看', itemId: 't1' }, command('c1'), read, command('c2'), { type: 'text', text: '看完了', itemId: 't2' }], cwd: '/repo' }))
  const group = f.el.querySelector('[data-activity-group]')!, header = group.querySelector<HTMLButtonElement>(':scope > button')!
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect(header.querySelector('.transcript-row-icon')?.getAttribute('data-activity-icon')).toBe('read')
  const summary = header.querySelector('.transcript-row-title')!
  expect(text(summary)).toBe([t('chat.tool.activity.read', { count: 1 }), t('chat.tool.activity.command', { count: 2 })].join(t('chat.tool.activity.separator')))
  expect(summary.classList.contains('is-sentence')).toBe(true)
  expect(group.querySelectorAll('[data-tool-id]')).toHaveLength(0)
  await act(async () => header.click())
  expect([...group.querySelectorAll('[data-tool-id]')].map(row => row.getAttribute('data-tool-id'))).toEqual(['c1', 'read', 'c2'])
})

it('生成中位于末尾的组头显示正在执行的那一步；不在末尾时换回摘要', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const blocks: ChatBlock[] = [
    { type: 'tool', item: { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/repo', status: 'completed', aggregatedOutput: '', durationMs: 1 } },
    { type: 'tool', item: { type: 'commandExecution', id: 'c2', command: 'pwd', displayTitle: '查看当前目录', cwd: '/repo', status: 'inProgress', aggregatedOutput: null, durationMs: null } },
  ]
  await f.render(h(Blocks, { blocks, streaming: true, live: true }))
  let header = f.el.querySelector('[data-activity-group] > button')!
  expect(header.classList.contains('is-running')).toBe(true)
  expect(text(header.querySelector('.transcript-row-title'))).toBe('查看当前目录')
  expect(header.querySelector('.transcript-row-icon')?.getAttribute('data-activity-icon')).toBe('running')
  await f.render(h(Blocks, { blocks, streaming: true, live: false }))
  header = f.el.querySelector('[data-activity-group] > button')!
  expect(header.classList.contains('is-running')).toBe(false)
  expect(text(header.querySelector('.transcript-row-title'))).toBe(t('chat.tool.activity.command', { count: 2 }))
})

it('能力包自带的 MCP 工具行尾标出来源；参数与结果同一张分节卡片', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const item = { type: 'mcpToolCall', id: 'mcp', server: 'quotes', pack: 'pack-x', tool: 'lookup', status: 'completed', arguments: { symbol: 'AAPL' }, resourceUri: '', result: { content: [] }, durationMs: 1 } as unknown as ChatItem
  await f.render(h(Tool, { item }))
  expect(text(f.el.querySelector('.rounded-full'))).toBe(t('chat.tool.fromPlugin', { name: 'pack-x' }))
  await act(async () => f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!.click())
  expect([...f.el.querySelectorAll('.transcript-detail-card .transcript-detail-label')].map(text)).toEqual([t('chat.tool.argumentsLabel'), t('chat.tool.resultLabel')])
})

it('思考进行中显示「思考」，结束后满 15 秒挂出耗时；正文按弱化的 prose 排版', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  await f.render(h(Blocks, { blocks: [{ type: 'reasoning', itemId: 'r', text: 'step', startedAt: Date.now() }], streaming: true }))
  expect(text(f.el.querySelector('.transcript-row-title'))).toBe(t('chat.reasoning.item'))
  await f.render(h(Blocks, { blocks: [{ type: 'reasoning', itemId: 'r', text: 'step', startedAt: 0, endedAt: 20_000 }] }))
  expect(text(f.el.querySelector('.transcript-row-title'))).toBe(t('chat.reasoning.done'))
  expect(text(f.el.querySelector('.transcript-row-meta'))).toMatch(/^· .*20/)
  await act(async () => f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!.click())
  expect(f.el.querySelector('.markdown-view')?.className).toContain('transcript-detail-prose')
})

it('本机图片读到之前不闪「图片无法显示」，读不到才显示占位', async () => {
  const f = await fixture(), read = deferred<import('@/services/file-viewer.service').FileViewSnapshot>()
  f.services.content.files.stat.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, sizeBytes: 1 }); f.services.content.files.read.mockReturnValue(read.promise)
  await f.render(h(Markdown, { source: '![chart](/tmp/chart.png)' })); await settleRender()
  expect(f.el.querySelector('.markdown-image-unavailable')).toBeNull(); expect(f.el.querySelector('img')).toBeNull()
  await act(async () => read.resolve({ exists: true, isFile: true, isDirectory: false, tooLarge: false, sizeBytes: 1, text: null, mimeType: 'image/png', base64: 'AAAA' })); await settleRender()
  expect(f.el.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
  f.services.content.files.read.mockResolvedValue({ exists: false, isFile: false, isDirectory: false, tooLarge: false, sizeBytes: 0, text: null, mimeType: null, base64: null })
  await f.render(h(Markdown, { source: '![gone](/tmp/gone.png)' })); await settleRender()
  expect(f.el.querySelector('.markdown-image-unavailable')).not.toBeNull()
})

it('正文链接悬停时在上方浮出真实地址，移开即撤下', async () => {
  const f = await fixture()
  await f.render(h(Markdown, { source: '[docs](https://example.test/guide)' }))
  const link = f.el.querySelector('a[data-resource-href]')!
  await act(async () => link.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
  expect([...document.querySelectorAll('[role=tooltip]')].map(text)).toContain('https://example.test/guide')
  await act(async () => link.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })))
  expect(document.querySelector('[role=tooltip]')).toBeNull()
})

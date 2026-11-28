// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Outputs } from '@/components/react/chat/Outputs'
import { MessageImage, ToolResultImages } from '@/components/react/chat/Images'
import { ContentDialog, TurnFileDiff } from '@/components/react/chat/ContentDialog'
import { Message } from '@/components/react/chat/Message'
import { applicationFixture, hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'
import type { Message as ChatMessage, TurnChangeSummary } from '@/types'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
async function fixture() { const f = await renderFixture(); cleanup.push(f.dispose); return f }
const IMAGE = 'data:image/png;base64,AAAA'
function summary(count: number): TurnChangeSummary {
  return { sessionId: 'a', seq: 1, recordedAt: 1, turnId: 't1', cwd: '/repo', total: count, files: Array.from({ length: count }, (_, index) => ({ path: `src/f${index}.ts`, kind: 'update' as const, added: index + 1, removed: 1 })) }
}
function message(patch: Partial<ChatMessage>): ChatMessage { return { id: 'm', sessionId: 'a', role: 'assistant', content: '', status: 'done', createdAt: 1, ...patch } }
const buttons = (root: ParentNode = document) => [...root.querySelectorAll<HTMLButtonElement>('button')]
const byLabel = (label: string) => buttons().find(button => button.getAttribute('aria-label') === label)

it('本轮改动卡：多文件显示合计与剩余数量，展开后列出全部；单文件头部直接给路径', async () => {
  const f = await fixture()
  await f.render(h(Outputs, { message: message({ turnChanges: summary(5) }) }))
  const card = f.el.querySelector<HTMLElement>('section[aria-label="本轮已编辑 5 个文件"]')!
  expect(card.querySelector('header')?.textContent).toContain('已编辑 5 个文件')
  expect(card.querySelector('header')?.textContent).toContain('+15−5')
  expect(buttons(card).some(button => button.textContent === '审核')).toBe(true)
  const toggle = card.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  expect(toggle.textContent).toBe('再显示 2 个文件'); expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(card.querySelectorAll('[aria-label^="src/f"]')).toHaveLength(3)
  await act(async () => toggle.click())
  expect(toggle.textContent).toBe('收起文件'); expect(card.querySelectorAll('[aria-label^="src/f"]')).toHaveLength(5)
  const preview = vi.spyOn(f.app.content, 'previewDiff').mockResolvedValue()
  await act(async () => card.querySelector<HTMLElement>('[aria-label="src/f4.ts"]')!.closest('button')!.click())
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ turnId: 't1' }), 4)

  await f.render(h(Outputs, { message: message({ turnChanges: summary(1) }) }))
  const single = f.el.querySelector<HTMLElement>('section[aria-label="本轮已编辑 1 个文件"]')!
  expect(single.querySelector('header')?.textContent).toContain('已编辑src/f0.ts')
  expect(single.querySelector('button[aria-expanded]')).toBeNull()
})

it('报告卡用图标按钮复制与导出，产物打开失败的原因留在卡片上', async () => {
  const f = await fixture()
  f.services.content.files.stat.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, sizeBytes: 1 })
  f.services.content.documents.targets.mockResolvedValue([{ id: 'word', label: 'Word', kind: 'application', isDefault: true }])
  f.services.content.documents.open.mockRejectedValue(Object.assign(new Error('gone'), { code: 'targetUnavailable' }))
  await f.render(h(Outputs, { message: message({ report: { title: '周报', markdown: '# 正文' }, presentedFiles: [{ path: '/repo/out.docx' }] }) }))
  await settleRender()
  await act(async () => byLabel('复制')!.click()); await act(async () => byLabel('导出 Markdown')!.click())
  expect(f.services.content.report.copyMarkdown).toHaveBeenCalledWith('# 正文')
  expect(f.services.content.report.exportMarkdown).toHaveBeenCalledWith('周报', '# 正文')
  const trigger = buttons(f.el).find(button => button.textContent === '打开方式')!
  await act(async () => trigger.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
  await settleRender()
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(entry => entry.textContent === 'Word')!
  await act(async () => item.click()); await settleRender()
  expect(document.querySelector('[role="menu"]')).toBeNull()
  expect(f.el.querySelector('[role="alert"]')?.textContent).toBe('所选应用已不可用，请重新选择')
})

it('打开方式菜单末尾可打开所在文件夹：不依赖应用列表，文件已删时提示在卡片上', async () => {
  const f = await fixture()
  f.services.content.files.stat.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, sizeBytes: 1 })
  f.services.content.documents.targets.mockRejectedValue(new Error('enumerate failed'))
  await f.render(h(Outputs, { message: message({ presentedFiles: [{ path: '/repo/out.xlsx' }] }) }))
  await settleRender()
  const reveal = async () => {
    const trigger = buttons(f.el).find(button => button.textContent === '打开方式')!
    await act(async () => trigger.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
    await settleRender()
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(entry => entry.textContent === '打开所在文件夹')!
    await act(async () => item.click()); await settleRender()
  }
  await reveal()
  expect(f.services.content.links.reveal).toHaveBeenCalledWith('/repo/out.xlsx')
  expect(f.el.querySelector('[role="alert"]')).toBeNull()
  f.services.content.files.stat.mockResolvedValue({ exists: false, isFile: false, isDirectory: false, sizeBytes: 0 })
  await reveal()
  expect(f.services.content.links.reveal).toHaveBeenCalledTimes(1)
  expect(f.el.querySelector('[role="alert"]')?.textContent).toBe('文档已不存在')
})

it('灯箱铺满视口：右上角下载与关闭，百分比相对原图，多图显示序号；不可下载时不出下载键', async () => {
  const f = await fixture()
  await f.render(h(MessageImage, { source: IMAGE, name: '截图', gallery: [{ source: IMAGE, name: '一' }, { source: IMAGE, name: '二' }], index: 0 }))
  await settleRender()
  await act(async () => f.el.querySelector('button')!.click())
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.className).toContain('h-screen'); expect(dialog.className).toContain('w-screen')
  expect(byLabel('下载图片')).toBeDefined(); expect(byLabel('关闭')).toBeDefined()
  const img = dialog.querySelector('img')!
  Object.defineProperty(img, 'naturalWidth', { value: 200 }); Object.defineProperty(img, 'naturalHeight', { value: 100 })
  await act(async () => img.dispatchEvent(new Event('load')))
  expect(img.style.width).toBe('200px')
  const reset = byLabel('恢复适合窗口的大小')!
  expect(reset.textContent).toBe('100%'); expect(byLabel('放大图片')!.disabled).toBe(false)
  await act(async () => byLabel('放大图片')!.click()); expect(reset.textContent).toBe('125%')
  expect(dialog.textContent).toContain('第 1 项，共 2 项')
  await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  expect(dialog.textContent).toContain('第 2 项，共 2 项'); expect(reset.textContent).toBe('100%')
  await act(async () => byLabel('关闭')!.click())

  await f.render(h(MessageImage, { source: IMAGE, name: '结果', downloadable: false }))
  await settleRender()
  await act(async () => f.el.querySelector('button')!.click())
  expect(byLabel('下载图片')).toBeUndefined()
})

it('灯箱点击空白遮罩关闭，点击图片、禁用翻页键、工具条或放大后拖拽平移不误关', async () => {
  const f = await fixture()
  await f.render(h(MessageImage, { source: IMAGE, name: '截图', gallery: [{ source: IMAGE, name: '一' }, { source: IMAGE, name: '二' }], index: 0 }))
  await settleRender()
  const trigger = f.el.querySelector('button')!
  await act(async () => trigger.click())
  let dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  let backdrop = dialog.querySelector<HTMLElement>('[data-lightbox-backdrop]')!
  let img = dialog.querySelector<HTMLImageElement>('img')!
  Object.defineProperty(img, 'naturalWidth', { value: 400 }); Object.defineProperty(img, 'naturalHeight', { value: 300 })
  await act(async () => img.dispatchEvent(new Event('load')))

  // 1) 点击图片本身、禁用的「上一张」外层与底部缩放胶囊不会关闭
  await act(async () => img.click())
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  const disabledPrevWrapper = byLabel('上一张图片')!.parentElement!
  await act(async () => disabledPrevWrapper.click())
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  const zoomPill = byLabel('恢复适合窗口的大小')!.parentElement!
  await act(async () => zoomPill.click())
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()

  // 2) 从图片按下拖到遮罩松手，或在遮罩上拖拽超过阈值（无论是否进入指针捕获）都不会误关
  const viewport = backdrop.parentElement!
  Object.defineProperty(viewport, 'clientWidth', { value: 500, configurable: true })
  Object.defineProperty(viewport, 'clientHeight', { value: 400, configurable: true })
  await act(async () => {
    img.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 200, clientY: 200 }))
    backdrop.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: 20, clientY: 200 }))
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 20, clientY: 200 }))
  })
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  await act(async () => {
    backdrop.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 2, clientX: 100, clientY: 100 }))
    backdrop.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 2, clientX: 130, clientY: 120 }))
    backdrop.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 2, clientX: 130, clientY: 120 }))
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 130, clientY: 120 }))
  })
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()

  // 放大到超出视口（canPan = true）：拖拽平移松手不关，在放大图片上原地点击（click 重定向到视口）也不关
  await act(async () => { byLabel('放大图片')!.click(); byLabel('放大图片')!.click(); byLabel('放大图片')!.click() })
  await act(async () => {
    backdrop.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 3, clientX: 100, clientY: 100 }))
    viewport.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 3, clientX: 130, clientY: 120 }))
    viewport.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 3, clientX: 130, clientY: 120 }))
    viewport.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 130, clientY: 120 }))
  })
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  await act(async () => {
    img.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 4, clientX: 200, clientY: 200 }))
    viewport.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 4, clientX: 200, clientY: 200 }))
    viewport.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 200, clientY: 200 }))
  })
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()

  // 3) 放大态下原地点击图片外侧空白遮罩（click 被指针捕获重定向到视口）仍可正常关闭灯箱
  await act(async () => {
    backdrop.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 5, clientX: 20, clientY: 120 }))
    viewport.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 5, clientX: 20, clientY: 120 }))
    viewport.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 20, clientY: 120 }))
  })
  expect(document.querySelector('[role="dialog"]')).toBeNull()

  // 4) 普通适配态点击图片周围的视口遮罩，以及上下留白带的 DialogContent 遮罩均可关闭灯箱
  await act(async () => trigger.click())
  dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  backdrop = dialog.querySelector<HTMLElement>('[data-lightbox-backdrop]')!
  await act(async () => {
    backdrop.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 6, clientX: 20, clientY: 120 }))
    backdrop.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 6, clientX: 20, clientY: 120 }))
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 20, clientY: 120 }))
  })
  expect(document.querySelector('[role="dialog"]')).toBeNull()

  await act(async () => trigger.click())
  dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog).not.toBeNull()
  await act(async () => {
    dialog.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7, clientX: 20, clientY: 20 }))
    dialog.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 7, clientX: 20, clientY: 20 }))
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 20, clientY: 20 }))
  })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it('工具结果图：读取期间一行提示，读不到的合并成一条错误，其余进同一画廊且有描边', async () => {
  const f = await fixture()
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  f.services.content.chat.readImageAttachment.mockImplementation(async (_session: string, id: string) => { await gate; return id === 'ok' ? IMAGE : '' })
  await f.render(h(ToolResultImages, { images: [{ sessionId: 'a', attachmentId: 'ok' }, { sessionId: 'a', attachmentId: 'bad' }] }))
  expect(f.el.querySelector('.transcript-detail-empty')?.textContent).toBe('正在加载图片预览')
  await act(async () => { finish(); await gate }); await settleRender()
  expect(f.el.querySelector('.transcript-detail-empty')).toBeNull()
  expect(f.el.querySelectorAll('img.transcript-tool-result-image')).toHaveLength(1)
  expect(f.el.querySelectorAll('.transcript-detail-error')).toHaveLength(1)
  await act(async () => f.el.querySelector('button')!.click())
  expect(byLabel('下载图片')).toBeUndefined()
})

it('单文件对比：单列行号按增删取旧/新行号，折叠行不可展开', async () => {
  const f = await fixture()
  const before = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
  const after = before.replace('line 18\n', 'line 18 changed\n')
  f.services.content.changes.contents.mockResolvedValue({ before: { kind: 'text', text: before }, after: { kind: 'text', text: after } } as never)
  await f.render(h(ContentDialog))
  f.app.content.attachWorkspace({ file: () => false, review: () => false, browser: () => false })
  await act(async () => f.app.content.previewDiff({ ...summary(1), files: [{ path: 'src/a.ts', kind: 'update', added: 1, removed: 1 }] }, 0))
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.querySelector('h2')?.textContent).toBe('src/a.ts+1−1')
  const removed = dialog.querySelector<HTMLElement>('.review-diff-line-remove')!, added = dialog.querySelector<HTMLElement>('.review-diff-line-add')!
  expect(removed.querySelectorAll(':scope > span')).toHaveLength(1); expect(removed.querySelector('span')?.textContent).toBe('18')
  expect(added.querySelector('span')?.textContent).toBe('18'); expect(added.className).toContain('before:bg-success')
  const fold = [...dialog.querySelectorAll('div')].find(node => node.textContent === '14 行未修改')!
  expect(fold.tagName).toBe('DIV'); expect(dialog.querySelector('button[aria-label^="展开"]')).toBeNull()
})

it('对比读取中显示转圈与「正在读取 diff」；链接解析期间不打开内容弹窗', async () => {
  const f = await fixture()
  let finish!: (value: null) => void
  f.services.content.changes.contents.mockReturnValue(new Promise(resolve => { finish = resolve }) as never)
  await f.render(h(ContentDialog))
  f.app.content.attachWorkspace({ file: () => false, review: () => false, browser: () => false })
  let pending!: Promise<void>
  await act(async () => { pending = f.app.content.previewDiff(summary(1), 0) })
  const status = document.querySelector<HTMLElement>('[role="dialog"] [role="status"]')!
  expect(status.textContent).toBe('正在读取 diff'); expect(status.querySelector('svg.animate-spin')).not.toBeNull()
  await act(async () => { finish(null); await pending })
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('改动内容已不可用')
  await act(async () => f.app.content.close())
  f.services.content.links.resolve.mockReturnValue(new Promise(() => {}) as never)
  await act(async () => { void f.app.content.requestLink('https://example.test') })
  expect(f.app.content.store.getState().pending).toBe('link'); expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it('悬停预览里的单文件对比：打开时才读两侧内容，读取中转圈，记录里的二进制直接提示', async () => {
  const f = await fixture()
  let finish!: (value: unknown) => void
  f.services.content.changes.contents.mockReturnValue(new Promise(resolve => { finish = resolve }) as never)
  const changes = { ...summary(2), files: [{ path: 'src/a.ts', kind: 'update' as const, added: 1, removed: 1 }, { path: 'logo.png', kind: 'update' as const, added: 0, removed: 0, binary: true }] }
  await f.render(h(TurnFileDiff, { summary: changes, index: 0 }))
  expect(f.services.content.changes.contents).toHaveBeenCalledWith(changes, 0)
  expect(f.el.textContent).toBe('正在读取 diff')
  await act(async () => finish({ before: { kind: 'text', text: 'a\n' }, after: { kind: 'text', text: 'b\n' } }))
  expect(f.el.querySelector('.review-diff-line-add')?.textContent).toContain('b')
  await f.render(h(TurnFileDiff, { summary: changes, index: 1 }))
  expect(f.el.textContent).toBe('二进制文件内容已更改')
})

it('图片缩略图沿用附件卡外框，读不到时显示大号占位图标', async () => {
  const f = await fixture()
  await f.render(h(MessageImage, { source: IMAGE, name: '附件', thumbnail: true }))
  await settleRender()
  const frame = f.el.querySelector('button')!
  for (const name of ['rounded-xl', 'border-border/70', 'shadow-xs', 'hover:bg-accent/80', 'size-20']) expect(frame.classList.contains(name)).toBe(true)
  await f.render(h(MessageImage, { path: '/tmp/missing.png', name: '丢失', thumbnail: true, compact: true }))
  await settleRender()
  const placeholder = f.el.querySelector<HTMLElement>('span[title="丢失"]')!
  expect(placeholder.classList.contains('size-[54px]')).toBe(true); expect(placeholder.querySelector('svg')?.classList.contains('size-6')).toBe(true)
})

it('打开聊天卡在回答生成时就显示，其余产出等整轮结束', async () => {
  const f = await fixture()
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b', { title: '新对话' })], sideChats: [] })
  const blocks = [{ type: 'tool' as const, item: { id: 't', type: 'toolCall' as const, tool: 'chat_create', status: 'completed' as const, createdSessionId: 'b' } }]
  await f.render(h(Message, { entry: { message: message({ status: 'streaming', blocks, turnChanges: summary(1) } as Partial<ChatMessage>), turnHistory: [], turnContinues: false, turnProgressAnchor: false } }))
  expect(buttons(f.el).some(button => button.textContent === '打开聊天')).toBe(true)
  expect(f.el.querySelector('section[aria-label^="本轮已编辑"]')).toBeNull()
})

it('带 MCP App 的一轮结束后：执行过程默认收起且可点标题展开/收起，App 始终留在视野里', async () => {
  const f = await fixture()
  const blocks = [
    { type: 'tool', item: { type: 'commandExecution', id: 'cmd', command: 'echo ok', status: 'completed' } },
    { type: 'tool', item: { type: 'mcpToolCall', id: 'app', server: 's', tool: 'show_panel', arguments: {}, status: 'completed', resourceUri: 'ui://app', result: { content: [] } } },
    { type: 'tool', item: { type: 'mcpToolCall', id: 'vis', server: 'ftai_visualize', tool: 'show_widget', arguments: { title: '图表' }, status: 'completed', resourceUri: 'ui://ftai-visualize/widget.html', result: { content: [] } } },
    { type: 'text', text: '好了', phase: 'final_answer' },
  ] as ChatMessage['blocks']
  await f.render(h(Message, { entry: { message: message({ blocks }), turnHistory: [], turnContinues: false, turnProgressAnchor: false } }))
  const header = f.el.querySelector<HTMLButtonElement>('.chat-turn-header')!
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect(f.el.querySelector('[data-tool-id="cmd"]')).toBeNull()
  expect(f.el.querySelector('[data-tool-id="app"]')?.closest('[hidden]')).toBeNull()
  expect(f.el.querySelector('[data-tool-id="vis"]')?.closest('[hidden]')).toBeNull()
  // 点标题展开执行过程，再点一次可以重新收起；期间两类 MCP App 始终可见
  await act(async () => header.click())
  expect(header.getAttribute('aria-expanded')).toBe('true')
  expect(f.el.querySelector('[data-tool-id="cmd"]')).not.toBeNull()
  expect(f.el.querySelector('[data-tool-id="app"]')?.closest('[hidden]')).toBeNull()
  expect(f.el.querySelector('[data-tool-id="vis"]')?.closest('[hidden]')).toBeNull()
  await act(async () => header.click())
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect(f.el.querySelector('[data-tool-id="cmd"]')).toBeNull()
  expect(f.el.querySelector('[data-tool-id="app"]')?.closest('[hidden]')).toBeNull()
  expect(f.el.querySelector('[data-tool-id="vis"]')?.closest('[hidden]')).toBeNull()
  // 只有 MCP App 与正文、没有其他执行步骤时，不渲染空的折叠头
  const appOnly = blocks!.slice(1)
  await f.render(h(Message, { entry: { message: message({ id: 'm2', blocks: appOnly }), turnHistory: [], turnContinues: false, turnProgressAnchor: false } }))
  expect(f.el.querySelector('.chat-turn-header')).toBeNull()
  expect(f.el.querySelector('[data-tool-id="app"]')).not.toBeNull()
  expect(f.el.querySelector('[data-tool-id="vis"]')).not.toBeNull()
})

it('回答操作行的模型与用量：点开列出这一轮的模型与 token 数，缓存命中为零时不列，没报用量时显示破折号', async () => {
  const f = await fixture()
  const turnUsage = { models: [{ providerName: 'ftai', model: 'deepseek-v4-flash' }, { providerName: 'custom', model: 'm' }], tokens: { inputTokens: 12345, cachedInputTokens: 10000, outputTokens: 678 } }
  await f.render(h(Message, { entry: { message: message({ content: '好了', turnUsage }), turnHistory: [], turnContinues: false, turnProgressAnchor: false } }))
  await act(async () => byLabel('模型与用量')!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  await settleRender()
  const rows = () => [...document.querySelectorAll('[data-turn-usage] dt')].map(term => [term.textContent, term.nextElementSibling?.textContent])
  // 账号给的路由只写模型名，其余带提供方；目录里没有时用 id
  expect(rows()).toEqual([['模型', 'deepseek-v4-flashcustom / m'], ['输入 Token', '12,345'], ['其中缓存命中', '10,000'], ['输出 Token', '678'], ['合计 Token', '13,023']])

  await f.render(h(Message, { entry: { message: message({ id: 'n', content: '好了', turnUsage: { models: [{ providerName: 'ftai', model: 'x' }] } }), turnHistory: [], turnContinues: false, turnProgressAnchor: false } }))
  await settleRender()
  expect(rows()).toEqual([['模型', 'x'], ['输入 Token', '—'], ['输出 Token', '—'], ['合计 Token', '—']])
  await f.render(h(Message, { entry: { message: message({ id: 'o', content: '好了' }), turnHistory: [], turnContinues: false, turnProgressAnchor: false } }))
  expect(byLabel('模型与用量')).toBeUndefined()
})

function dataQuery(id: string, ftshareLimit?: object) {
  return { type: 'tool' as const, item: { id, type: 'toolCall' as const, tool: 'data_query', arguments: { source_id: 'ftshare', node_id: 'stock/k' }, status: 'completed' as const, output: 'GET https://market.ft.tech/gateway/k → 429\n\n{}', error: null, durationMs: 1, ...ftshareLimit ? { ftshareLimit } : {} } }
}
const turn = (blocks: unknown[], patch: Partial<ChatMessage> = {}) => ({ message: message({ status: 'streaming', blocks, ...patch } as Partial<ChatMessage>), turnHistory: [], turnContinues: false, turnProgressAnchor: false })

/** 带「数据源」设置页的应用：提示卡的设置入口只在这个页面存在时出现。 */
async function fixtureWithDataSources() {
  const base = applicationFixture()
  const dataSourcesSettings = {
    data: { getDataSourceMarket: vi.fn(async () => ({ sources: [] })), installDataSource: vi.fn(), uninstallDataSource: vi.fn(async () => {}), setDataSourceEnabled: vi.fn(async () => ({})), setDataSourceCategoryEnabled: vi.fn(async () => ({})), onDataSourcesChanged: vi.fn(() => () => {}) },
    credentials: { status: vi.fn(async () => ({ sourceId: 'ftshare', configuredFields: [] })), set: vi.fn(), clear: vi.fn() },
  }
  const f = await renderFixture({ ...base, services: { ...base.services, dataSourcesSettings } as typeof base.services })
  cleanup.push(f.dispose)
  return f
}

it('FTShare 限额提示卡：一轮只出一张、额度用完优先；未登录给填 Key 引导与两个入口，设置直达 FTShare 详情', async () => {
  const f = await fixtureWithDataSources()
  const blocks = [
    dataQuery('q1', { kind: 'burstRateLimit', authMode: 'unauthenticatedSignedOut', status: 429 }),
    dataQuery('q2', { kind: 'quotaLimit', authMode: 'unauthenticatedSignedOut', status: 429, gatewayCode: 'anonymous_rate_limited', retryAfterSeconds: 86058, rateLimit: 500 }),
    dataQuery('q3', { kind: 'burstRateLimit', authMode: 'unauthenticatedSignedOut', status: 429 }),
  ]
  await f.render(h(Message, { entry: turn(blocks) }))
  const cards = f.el.querySelectorAll<HTMLElement>('section[aria-label="FTShare 限额提示"]')
  expect(cards).toHaveLength(1)
  const card = cards[0]!
  expect(card.dataset.ftshareLimit).toBe('quotaLimit'); expect(card.getAttribute('role')).toBe('status')
  expect([...card.querySelectorAll('p')].map(p => p.textContent)).toEqual([
    'FTShare 调用额度已达上限',
    '匿名免费额度已用完。限额 500 次，约 23小时 55分钟后可重试。',
    '建议前往「设置 → 数据源 → FTShare」填写你的 FTShare API Key，或登录 FtAi 账号自动绑定 Key。',
  ])
  // 次级的官网在前，主操作的设置在后
  expect(buttons(card).map(button => button.textContent)).toEqual(['前往 FtAi 官网', '前往数据源设置'])
  const link = vi.spyOn(f.app.content, 'requestLink').mockResolvedValue()
  await act(async () => buttons(card)[0]!.click())
  expect(link).toHaveBeenCalledWith('https://ftai.chat/ftshare')
  await act(async () => buttons(card)[1]!.click())
  expect(f.shell.store.getState()).toMatchObject({ settingsOpen: true, settingsId: 'dataSources', settingsDetail: 'ftshare' })
})

it('FTShare 限额提示卡：自动带账号 Key 时只给官网，已登录缺 Key 引导去官网取 Key；没有受限的一轮没有卡', async () => {
  const f = await fixtureWithDataSources()
  await f.render(h(Message, { entry: turn([dataQuery('q1', { kind: 'routeNotAllowed', authMode: 'accountKey', status: 403, gatewayCode: 'route_not_allowed' })]) }))
  let card = f.el.querySelector<HTMLElement>('section[aria-label="FTShare 限额提示"]')!
  expect([...card.querySelectorAll('p')].map(p => p.textContent)).toEqual(['当前套餐暂不支持该 FTShare 接口', '你的 FtAi 账号当前套餐不包含这个接口，可前往官网查看套餐或升级。'])
  expect(buttons(card).map(button => button.textContent)).toEqual(['前往 FtAi 官网'])
  // 轨迹行常显状态文字；展开的详情照旧，不再放一张卡
  const row = f.el.querySelector<HTMLElement>('[data-tool-id="q1"]')!
  expect(row.querySelector('[data-ftshare-limit]')?.textContent).toBe('· 套餐受限')
  await act(async () => row.querySelector<HTMLButtonElement>('button')!.click())
  expect(row.querySelector('.transcript-item-details')?.textContent).toContain('→ 429')
  expect(row.querySelector('section[aria-label="FTShare 限额提示"]')).toBeNull()

  await f.render(h(Message, { entry: turn([dataQuery('q2', { kind: 'quotaLimit', authMode: 'unauthenticatedSignedIn', status: 429, retryAfterSeconds: 42 })], { id: 'n' }) }))
  card = f.el.querySelector<HTMLElement>('section[aria-label="FTShare 限额提示"]')!
  expect([...card.querySelectorAll('p')].map(p => p.textContent)).toEqual([
    'FTShare 调用额度已达上限',
    '这次查询没有带上 API Key，匿名免费额度已用完。约 42秒后可重试。',
    '请前往 FtAi 官网获取 API Key，并在「设置 → 数据源 → FTShare」中填写。',
  ])
  expect(buttons(card).map(button => button.textContent)).toEqual(['前往 FtAi 官网', '前往数据源设置'])

  // 应用里没有数据源设置页时只留官网
  const bare = await fixture()
  await bare.render(h(Message, { entry: turn([dataQuery('q4', { kind: 'quotaLimit', authMode: 'manualKey', status: 429 })], { id: 'p' }) }))
  expect(buttons(bare.el.querySelector<HTMLElement>('section[aria-label="FTShare 限额提示"]')!).map(button => button.textContent)).toEqual(['前往 FtAi 官网'])

  await f.render(h(Message, { entry: turn([dataQuery('q3')], { id: 'o' }) }))
  expect(f.el.querySelector('section[aria-label="FTShare 限额提示"]')).toBeNull()
  expect(f.el.querySelector('[data-tool-id="q3"] [data-ftshare-limit]')).toBeNull()
})

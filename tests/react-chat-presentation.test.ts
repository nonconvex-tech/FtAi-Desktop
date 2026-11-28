import { expect, it } from 'vitest'
import { messageLayout, presentMessages, formatDuration, conversationTurns, turnPreview } from '@/composables/react/chat-presentation'
import { markdownPlainText } from '@/lib/markdown-plain-text'
import { wordSegments, mergeSegments } from '@/composables/react/diff'
import { parseUnifiedDiff, createFullFileDiff } from '@/lib/change-display'
import type { ChatBlock, Message } from '@/types'
const message = (id: string): Message => ({ id, sessionId: 'a', role: 'assistant', content: '', status: 'streaming', createdAt: 1 })
it('只在明确最终回答阶段折叠，思考隐藏不吞正文，MCP App 不提前换布局', () => {
  const m: Message = { ...message('m'), blocks: [{ type: 'reasoning', text: 'thought', startedAt: 1 }, { type: 'text', text: 'working', itemId: 'working', phase: 'commentary' }, { type: 'text', text: 'answer', itemId: 'answer', phase: 'final_answer' }] }
  expect(messageLayout(m, false)).toMatchObject({ collapsed: true, answer: [{ text: 'answer' }], intermediate: [{ type: 'text', text: 'working' }] })
  expect(messageLayout({ ...m, blocks: m.blocks!.slice(0, 2) }, false).collapsed).toBe(false)
  m.blocks!.unshift({ type: 'tool', item: { type: 'mcpToolCall', id: 'app', server: 's', tool: 't', arguments: {}, status: 'completed', resourceUri: 'ui://app', result: { content: [] }, durationMs: 1 } })
  expect(messageLayout(m, true).collapsed).toBe(false)
})
it('写完回答再交付文件时，交付工具和思考不打断回答，回答与收尾都是正文；其他工具之前的仍算过程', () => {
  const tool = (id: string, tool: string): ChatBlock => ({ type: 'tool', item: { type: 'toolCall', id, tool, arguments: {}, status: 'completed', output: null, error: null, durationMs: 1 } })
  const command: ChatBlock = { type: 'tool', item: { type: 'commandExecution', id: 'c', command: 'python verify.py', status: 'completed' } as never }
  const sendFile: ChatBlock = { type: 'tool', item: { type: 'dynamicToolCall', id: 's', namespace: 'ftai_app', tool: 'send_file', arguments: {}, status: 'completed', contentItems: null, success: true, durationMs: 1 } }
  const done = (blocks: ChatBlock[]): Message => ({ ...message('m'), status: 'done', blocks })
  const texts = (blocks: readonly ChatBlock[]) => blocks.map(block => block.type === 'text' ? block.text : block.type)
  const delivered = done([{ type: 'text', text: '先核实' }, command, { type: 'reasoning', text: 'ok', startedAt: 1 }, { type: 'text', text: '原理与改法' }, tool('p', 'present'), { type: 'reasoning', text: 'tail', startedAt: 2 }, { type: 'text', text: '附件已交付' }])
  expect(texts(messageLayout(delivered, false).answer)).toEqual(['原理与改法', '附件已交付'])
  expect(texts(messageLayout(delivered, false).intermediate)).toEqual(['先核实', 'tool', 'tool'])
  expect(turnPreview({ id: 'u', prompt: { ...message('u'), role: 'user', content: '再讲一次' }, reply: delivered }).reply).toBe('原理与改法 附件已交付')
  // 交付后没有收尾、send_file 同样不打断
  expect(texts(messageLayout(done([command, { type: 'text', text: '结论' }, tool('p', 'present')]), false).answer)).toEqual(['结论'])
  expect(texts(messageLayout(done([command, { type: 'text', text: '结论' }, sendFile, { type: 'text', text: '收尾' }]), false).answer)).toEqual(['结论', '收尾'])
  // 其他工具照旧切开：回答之后又跑了命令，之前的正文算过程
  expect(texts(messageLayout(done([{ type: 'text', text: '初稿' }, tool('r', 'read'), { type: 'text', text: '收尾' }]), false).answer)).toEqual(['收尾'])
  // 浏览器截图属过程观察：留在 intermediate、不进 specials，也会像普通工具一样切开前置正文与最终回答
  const screenshot: ChatBlock = { type: 'tool', item: { type: 'dynamicToolCall', id: 'shot-1', namespace: 'ftai_browser', tool: 'browser_screenshot', arguments: { tabId: 'browser:a1', display_title: '查看登录弹窗' }, status: 'completed', contentItems: [{ type: 'inputImage', imageUrl: 'ftai-attachment:a/att-1' }, { type: 'inputText', text: '{"status":"ok"}' }], success: true, durationMs: 1 } }
  const withScreenshot = messageLayout(done([{ type: 'text', text: '先截张图看看' }, screenshot, { type: 'text', text: '这是最终结论', phase: 'final_answer' }]), false)
  expect(texts(withScreenshot.answer)).toEqual(['这是最终结论'])
  expect(withScreenshot.specials).toEqual([])
  expect(withScreenshot.intermediate).toEqual([{ type: 'text', text: '先截张图看看' }, screenshot])
  // 标明为过程说明的正文不并进后面的最终回答
  expect(texts(messageLayout(done([{ type: 'text', text: '我来交付', phase: 'commentary' }, tool('p', 'present'), { type: 'text', text: '结论', phase: 'final_answer' }]), false).answer)).toEqual(['结论'])
  // MCP App（含内置可视化 show_widget）进 specials 常显、不进入折叠过程：
  // 1. App 之后已有总结正文时，App 前的过渡文字留在折叠过程，避免错位排到 App 下方；
  // 2. App 之后没有正文时，跨过 App 保留其紧邻的非过程正文；
  // 3. 失败条目仍归入过程轨迹。
  const widget: ChatBlock = { type: 'tool', item: { type: 'mcpToolCall', id: 'vis', server: 'ftai_visualize', tool: 'show_widget', status: 'completed', arguments: { title: '图表' }, resourceUri: 'ui://ftai-visualize/widget.html', result: { content: [] }, durationMs: 1 } }
  const thirdPartyApp: ChatBlock = { type: 'tool', item: { type: 'mcpToolCall', id: 'app', server: 'maps', tool: 'view', status: 'completed', arguments: {}, resourceUri: 'ui://maps/view.html', result: { content: [] }, durationMs: 1 } }
  const failedApp: ChatBlock = { type: 'tool', item: { type: 'mcpToolCall', id: 'bad', server: 'ftai_visualize', tool: 'show_widget', status: 'failed', arguments: {}, resourceUri: 'ui://ftai-visualize/widget.html', result: { content: [] }, durationMs: 1 } }
  const withAppsAndSummary = messageLayout(done([command, { type: 'text', text: '下面画图：' }, widget, thirdPartyApp, { type: 'text', text: '总结如下' }]), false)
  expect(withAppsAndSummary.specials).toEqual([widget, thirdPartyApp])
  expect(withAppsAndSummary.intermediate).toEqual([command, { type: 'text', text: '下面画图：' }])
  expect(texts(withAppsAndSummary.answer)).toEqual(['总结如下'])
  const withAppAtEnd = messageLayout(done([command, { type: 'text', text: '结论如下' }, widget]), false)
  expect(withAppAtEnd.specials).toEqual([widget])
  expect(withAppAtEnd.intermediate).toEqual([command])
  expect(texts(withAppAtEnd.answer)).toEqual(['结论如下'])
  const withCommentaryAndApp = messageLayout(done([command, { type: 'text', text: '正在画图', phase: 'commentary' }, widget]), false)
  expect(withCommentaryAndApp.specials).toEqual([widget])
  expect(withCommentaryAndApp.intermediate).toEqual([command, { type: 'text', text: '正在画图', phase: 'commentary' }])
  expect(withCommentaryAndApp.answer).toEqual([])
  const withFailedApp = messageLayout(done([command, failedApp, { type: 'text', text: '兜底说明' }]), false)
  expect(withFailedApp.specials).toEqual([])
  expect(withFailedApp.intermediate).toEqual([command, failedApp])
})
it('Orchestrator 的交接是过程：随轨迹折叠，不算回答，也不单独铺在正文里', () => {
  const exit: ChatBlock = { type: 'tool', item: { type: 'toolCall', id: 'p', tool: 'exit_plan_mode', arguments: { plan: '# 计划' }, status: 'completed', output: null, error: null, durationMs: 1 } }
  const back: ChatBlock = { type: 'handback', itemId: 'b', text: '做完了' }
  const done = (blocks: ChatBlock[]): Message => ({ ...message('m'), status: 'done', blocks })
  const layout = messageLayout(done([{ type: 'text', text: '计划如下' }, exit, { type: 'text', text: '改好了' }, back, { type: 'text', text: '已完成并验证' }]), false)
  expect(layout.specials).toHaveLength(0)
  expect(layout.intermediate).toEqual([{ type: 'text', text: '计划如下' }, exit, { type: 'text', text: '改好了' }, back])
  expect(layout.answer).toMatchObject([{ text: '已完成并验证' }])
})
it('普通增量只替换变化消息的展示投影，不影响已发布的旧快照', () => {
  const a = { ...message('a'), status: 'done' as const, content: 'old' }, b = message('b'), initial = presentMessages([a, b])
  const next = presentMessages([a, { ...b, content: 'delta' }], initial)
  expect(next[0]).toBe(initial[0]); expect(next[1]).not.toBe(initial[1]); expect(initial[1]?.message.content).toBe('')
})
it('耗时按中英文单位格式化，零低位省略，不改变原 formatDur 的单位组合', () => {
  expect(formatDuration(65_900, 'en-US')).toBe('1m 5s'); expect(formatDuration(65_900, 'zh-CN')).toBe('1分钟 5秒')
  expect(formatDuration(3_600_000, 'en-US')).toBe('1h'); expect(formatDuration(0, 'zh-CN')).toBe('0秒')
})
it('词级差异和语法 token 合并不丢原始字符或缩进，整行底色仍由原 diff 解析决定', () => {
  const rows = parseUnifiedDiff(createFullFileDiff('a.ts', 'const old = 1;\n', 'const next = 2;\n', true)), words = wordSegments(rows)
  for (const [index, segments] of words) {
    const row = rows[index], tokens = [{ text: row.text.slice(0, 5), className: 'hljs-keyword' }, { text: row.text.slice(5), className: '' }]
    const merged = mergeSegments(segments, tokens)
    expect(merged.map(part => part.text).join('')).toBe(row.text)
    expect(merged.some(part => part.changed)).toBe(true); expect(merged[0]?.className).toBe('hljs-keyword')
  }
})

it('消息复制用插件 plainText，未知、解析失败和未闭合的围栏原文保留', async () => {
  const { markdownAsText } = await import('@/composables/react/chat-presentation')
  const source = 'before\n```proof\n{"text":"visible card"}\n```\nafter'
  const blocks = new Map([['proof', { parse: JSON.parse, plainText: (data: unknown) => (data as { text: string }).text }]])
  expect(markdownAsText(source, blocks)).toBe('before\nvisible card\nafter')
  expect(markdownAsText(source, new Map())).toBe(source)
  const invalid = '```proof\nnot json\n```', partial = '```proof\n{"text":"waiting"}'
  expect(markdownAsText(invalid, blocks)).toBe(invalid); expect(markdownAsText(partial, blocks)).toBe(partial)
})
it('消息导航按用户气泡分轮，回复取下一条用户气泡前的最后一条助手消息；没变的轮沿用旧对象', () => {
  const user = (id: string): Message => ({ id, sessionId: 'a', role: 'user', content: id, status: 'done', createdAt: 1 })
  const goal: Message = { id: 'g', sessionId: 'a', role: 'system', content: 'goal', status: 'done', createdAt: 1, systemNote: { kind: 'goalPrompt' } as Message['systemNote'] }
  const first = { ...message('r1'), status: 'done' as const }, second = { ...message('r2'), status: 'done' as const }
  const history = [message('intro'), user('u1'), first, second, goal, user('u2')], turns = conversationTurns(presentMessages(history))
  expect(turns.map(turn => [turn.id, turn.reply?.id])).toEqual([['u1', 'r2'], ['g', undefined], ['u2', undefined]])
  const streaming = { ...message('r3'), content: 'partial' }
  const next = conversationTurns(presentMessages([...history, streaming]), turns)
  expect(next[0]).toBe(turns[0]); expect(next[1]).toBe(turns[1]); expect(next[2]).not.toBe(turns[2]); expect(next[2]?.reply).toBe(streaming)
})
it('预览只取摘要与最终回答的纯文本，出错的回复不显示', () => {
  const prompt: Message = { id: 'u', sessionId: 'a', role: 'user', content: '很长的模板原文', status: 'done', createdAt: 1, promptDigest: { summary: '**整理**周报' } as Message['promptDigest'] }
  const reply: Message = { ...message('r'), status: 'done', blocks: [{ type: 'text', text: 'working', itemId: 'w', phase: 'commentary' }, { type: 'tool', item: { type: 'commandExecution', id: 'c', command: 'ls', status: 'completed' } as never }, { type: 'text', text: '## 结论\n\n已写入 `notion`。', itemId: 'f', phase: 'final_answer' }] }
  expect(turnPreview({ id: 'u', prompt, reply })).toEqual({ prompt: '整理周报', reply: '结论 已写入 notion。' })
  expect(turnPreview({ id: 'u', prompt, reply: { ...reply, status: 'error' } }).reply).toBe('')
  expect(turnPreview({ id: 'u', prompt: { ...prompt, promptDigest: undefined }, reply: { ...message('p'), content: '直答' } })).toEqual({ prompt: '很长的模板原文', reply: '直答' })
})
it('Markdown 摘录去掉标记与代码块，中文加粗不留星号，超长截断', () => {
  expect(markdownPlainText('- 第一项\n- [链接](https://a.b) ![图](x.png)\n\n```ts\nconst a = 1\n```\n> **加粗。**后续', 100)).toBe('第一项 链接 图 加粗。后续')
  expect(markdownPlainText('abcdef', 3)).toBe('abc…')
})

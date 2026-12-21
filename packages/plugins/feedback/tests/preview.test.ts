/**
 * 会话预览：按会话日志的顺序列出用户与 FtAi 的消息、附加的上下文与工具调用；系统消息、请求头等不列出；
 * 正文按上限截断（不切开代理对）；坏行与认不出的事件跳过；大小是整份日志的 UTF-8 字节数。
 */
import { describe, expect, it } from 'vitest'
import { PREVIEW_TEXT_MAX, PREVIEW_TOOL_TEXT_MAX, sessionPreview } from '../src/preview.ts'

// 宿主写下的工具结果都带 surfaceOp: 'append'
const line = (type: string, data: unknown) =>
  JSON.stringify({ type, seq: 0, time: 0, data, ...(type === 'tool/result' ? { surfaceOp: 'append' } : {}) })
const text = (value: string) => ({ type: 'text', text: value })

describe('会话预览', () => {
  it('按顺序整理成条目，取最后的标题，工具结果按调用 id 补上', () => {
    const log = [
      JSON.stringify({ type: 'session', version: 4, id: 's1', cwd: '/w' }),
      line('system/message', { message: { role: 'system', content: [text('You are FtAi.')] } }),
      line('user/message', { content: [text('Current working directory: "/w".')], source: { kind: 'runtime-context' }, role: 'user' }),
      line('user/message', { content: [text('帮我'), text('看看'), { type: 'image', attachment: { attachmentId: 'i1' } }], source: { kind: 'user' }, role: 'user' }),
      line('session/title', { title: '第一版' }),
      line('request/header', { header: { tools: [{ name: 'bash' }] } }),
      line('assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: '想一想' }, text('我先列目录。'), { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } }),
      line('tool/call', { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' }),
      line('tool/call', { callId: 'c2', name: 'read', arguments: '{"path":"a"}' }),
      line('tool/result', { message: { role: 'tool', toolCallId: 'c1', content: [text('a\nb')] } }),
      line('tool/result', { message: { role: 'tool', toolCallId: 'ghost', content: [text('orphan')] } }),
      line('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c3', name: 'x', arguments: '{}' }] } }),
      line('session/title', { title: '列出目录' }),
      'not json',
      '',
    ].join('\n')
    expect(sessionPreview(log)).toEqual({
      title: '列出目录',
      bytes: Buffer.byteLength(log, 'utf8'),
      items: [
        { kind: 'context', text: 'Current working directory: "/w".', truncated: false },
        { kind: 'user', text: '帮我看看', images: 1, truncated: false },
        { kind: 'assistant', text: '我先列目录。', truncated: false },
        { kind: 'tool', name: 'bash', input: '{"command":"ls"}', output: 'a\nb', truncated: false },
        { kind: 'tool', name: 'read', input: '{"path":"a"}', output: '', truncated: false },
      ],
    })
  })

  it('正文按上限截断，不切开代理对；工具的参数或结果超长都算截断', () => {
    const long = 'a'.repeat(PREVIEW_TEXT_MAX - 1) + '😀' + 'tail'
    const log = [
      line('user/message', { content: [text(long)], source: { kind: 'user' } }),
      line('tool/call', { callId: 'c1', name: 'bash', arguments: 'x'.repeat(PREVIEW_TOOL_TEXT_MAX + 1) }),
      line('tool/call', { callId: 'c2', name: 'bash', arguments: '{}' }),
      line('tool/result', { message: { toolCallId: 'c1', content: [text('ok')] } }),
      line('tool/result', { message: { toolCallId: 'c2', content: [text('y'.repeat(PREVIEW_TOOL_TEXT_MAX + 1))] } }),
    ].join('\n')
    const [user, first, second] = sessionPreview(log).items
    expect(user).toEqual({ kind: 'user', text: 'a'.repeat(PREVIEW_TEXT_MAX - 1), images: 0, truncated: true })
    expect(first).toMatchObject({ input: 'x'.repeat(PREVIEW_TOOL_TEXT_MAX), output: 'ok', truncated: true })
    expect(second).toMatchObject({ input: '{}', output: 'y'.repeat(PREVIEW_TOOL_TEXT_MAX), truncated: true })
  })

  it('表层替换（surfaceOp）的 tool/result 不覆盖原始工具输出', () => {
    const log = [
      line('tool/call', { callId: 'c1', name: 'read', arguments: '{"path":"a"}' }),
      line('tool/result', { message: { toolCallId: 'c1', content: [text('full original output')] } }),
      JSON.stringify({
        type: 'tool/result',
        seq: 3,
        time: 0,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        data: { message: { toolCallId: 'c1', content: [text('[... tool result middle pruned ...]')] } },
      }),
    ].join('\n')
    expect(sessionPreview(log).items).toEqual([
      { kind: 'tool', name: 'read', input: '{"path":"a"}', output: 'full original output', truncated: false },
    ])
  })

  it('没有标题与内容时为空', () => {
    expect(sessionPreview('')).toEqual({ title: null, bytes: 0, items: [] })
  })
})

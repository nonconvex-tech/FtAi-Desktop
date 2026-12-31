import { describe, expect, it } from 'vitest'
import { findMessageTarget, focusSnippet, hasEveryTerm, mergeSearchRows, searchTerms, termRanges } from '@/lib/session-search'
import { messagesFromSessionEvents } from '@/services/rust/chat-history'
import { RunTranslator } from '@/services/rust/chat-events'
import { applyRunEvent, type RunCursor } from '@/stores/react/chat-messages'
import type { SessionEvent } from '@/services/rust/session-events'
import type { SessionSearchHit } from '@/types/host/session-search'
import type { Message } from '@/types'

const content = (sessionId: string, patch: Partial<SessionSearchHit> = {}): SessionSearchHit =>
  ({ sessionId, matchKind: 'content', scattered: false, snippet: `片段 ${sessionId}`, role: 'user', messageSeq: 1, matchedAt: 1, ...patch })

describe('关键词', () => {
  it('按空白拆开、去重，标题要有全部关键词', () => {
    expect(searchTerms('  茅台  Q3 茅台 ')).toEqual(['茅台', 'q3'])
    expect(searchTerms('   ')).toEqual([])
    expect(hasEveryTerm('贵州茅台 Q3 营收', ['茅台', 'q3'])).toBe(true)
    expect(hasEveryTerm('贵州茅台 Q3 营收', ['茅台', '净利'])).toBe(false)
  })

  it('标出各个关键词的全部位置，重叠与相接的并成一段', () => {
    expect(termRanges('Deep and deep', ['deep'])).toEqual([[0, 4], [9, 13]])
    expect(termRanges('贵州茅台酒', ['茅台', '台酒', '贵州'])).toEqual([[0, 5]])
    expect(termRanges('没有', ['茅台'])).toEqual([])
  })

  it('片段太靠后的命中往前挪，不切开表情这样的字符', () => {
    expect(focusSnippet('看看茅台', ['茅台'])).toBe('看看茅台')
    const long = focusSnippet(`…${'🎉'.repeat(40)}茅台走势`, ['茅台'])
    expect(long).toBe(`…${'🎉'.repeat(16)}茅台走势`)
  })
})

describe('合并结果', () => {
  const sessions = new Map([
    ['pinned', { title: '茅台周报', updatedAt: 1 }],
    ['titled', { title: '茅台月报', updatedAt: 9 }],
    ['old', { title: 'a', updatedAt: 2 }],
    ['new', { title: 'b', updatedAt: 8 }],
    ['spread', { title: 'c', updatedAt: 99 }],
    ['none', { title: 'd', updatedAt: 100 }],
  ])
  const visible = [...sessions.keys()]
  const merge = (terms: string[], hits: SessionSearchHit[], outdated?: boolean) => mergeSearchRows(visible, id => sessions.get(id), terms, hits, outdated)

  it('标题命中保持目录的顺序在前，其后按整条命中、分散命中与更新时间排', () => {
    const rows = merge(['茅台'], [content('spread', { scattered: true }), content('old'), content('new'), content('titled')])
    expect(rows.map(row => row.id)).toEqual(['pinned', 'titled', 'new', 'old', 'spread'])
    // 只有标题命中的没有片段；标题与正文都命中的带着片段
    expect(rows[0]!.content).toBeUndefined()
    expect(rows[1]!.content).toEqual({ snippet: '片段 titled', role: 'user', messageSeq: 1 })
  })

  it('还是上一个词的命中：只留片段里有当前全部关键词的，标题命中的也不带旧片段', () => {
    const hits = [content('old', { snippet: '茅台 Q3 营收' }), content('new', { snippet: '茅台酒' }), content('titled', { snippet: '茅台' })]
    // 接着往下输入：仍然成立的留着
    expect(merge(['茅台', 'q3'], hits, true).map(row => row.id)).toEqual(['old'])
    // 换了词：一条都不留，回车不会打开旧词的会话
    expect(merge(['五粮液'], hits, true)).toEqual([])
    expect(merge(['月报'], hits, true)).toEqual([{ id: 'titled' }])
    // 同一个词的结果到了就照宿主给的列，片段不必有全部关键词（分散在几条消息里）
    expect(merge(['茅台', '汾酒'], [content('old', { snippet: '茅台', scattered: true })]).map(row => row.id)).toEqual(['old'])
  })

  it('目录里看不到的会话不出现，没有关键词时列出全部', () => {
    expect(merge(['茅台'], [content('side-chat')]).map(row => row.id)).toEqual(['pinned', 'titled'])
    expect(merge([], [content('old')]).map(row => row.id)).toEqual(visible)
  })
})

describe('命中的消息在界面上是哪一条', () => {
  const at = (type: string, seq: number, data: unknown) => ({ type, seq, time: seq, data }) as unknown as SessionEvent
  const text = (seq: number, value: string) => at('assistant/message', seq, { turn: 1, step: seq, message: { content: [{ type: 'text', text: value }] } })
  const log = [
    at('turn/start', 1, { turn: 1 }),
    at('step/start', 2, { turn: 1, step: 1 }),
    at('user/message', 3, { content: [{ type: 'text', text: '看看茅台' }], source: { kind: 'user', rpcId: 'm-client' } }),
    at('tool/call', 4, { turn: 1, callId: 'c', name: 'bash', arguments: '{}' }),
    text(5, '先查一下'),
    at('tool/result', 6, { turn: 1, message: { toolCallId: 'c', content: [] } }),
    text(7, '茅台涨了'),
    at('turn/end', 8, { turn: 1, reason: { kind: 'completed' } }),
  ]

  it('从历史还原的：助手消息的 id 取自第一个事件，要按正文段落找', () => {
    const messages = messagesFromSessionEvents('s', '/w', log)
    const assistant = messages.find(message => message.role === 'assistant')!
    expect(assistant.id).toBe('assistant:4')
    expect(findMessageTarget(messages, { messageSeq: 3, role: 'user' })).toEqual({ messageId: 'user:3' })
    expect(findMessageTarget(messages, { messageSeq: 5, role: 'assistant' })).toEqual({ messageId: assistant.id, textIndex: 0 })
    expect(findMessageTarget(messages, { messageSeq: 7, role: 'assistant' })).toEqual({ messageId: assistant.id, textIndex: 1 })
    expect(findMessageTarget(messages, { messageSeq: 99, role: 'assistant' })).toBeUndefined()
  })

  it('刚聊出来的：消息用界面自己的 id，同样对得上', () => {
    const translator = new RunTranslator('s', 0, '/w'), cursor: RunCursor = { operation: 'turn' }
    let messages: Message[] = []
    const chunk = { type: 'transient', event: { type: 'assistant/live-chunk', seq: 0, time: 1, data: { attemptId: 'a', turn: 1, step: 7, chunk: { type: 'text-delta', text: '茅台' } } } }
    const settle = (event: SessionEvent) => ({ type: 'event', event })
    for (const entry of [...log.slice(0, 6).map(settle), chunk, ...log.slice(6).map(settle)]) {
      for (const event of translator.translate([entry] as unknown as Parameters<RunTranslator['translate']>[0])) messages = applyRunEvent('s', messages, cursor, event, () => undefined, false)
    }
    const [user, assistant] = [messages.find(message => message.role === 'user')!, messages.find(message => message.role === 'assistant')!]
    expect(user.id).toBe('m-client')
    expect(findMessageTarget(messages, { messageSeq: 3, role: 'user' })).toEqual({ messageId: user.id })
    expect(findMessageTarget(messages, { messageSeq: 5, role: 'assistant' })).toEqual({ messageId: assistant.id, textIndex: 0 })
    expect(findMessageTarget(messages, { messageSeq: 7, role: 'assistant' })).toEqual({ messageId: assistant.id, textIndex: 1 })
  })

  it('定时任务的提醒按投递 id 找，从历史还原的与刚收到的一样', () => {
    const text = '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "schedule-a"\noccurrence_at: 2026-10-17T00:00:00.000Z\nreminder_prompt_json: "汇总"'
    const log = [at('turn/start', 1, { turn: 1 }), at('user/message', 2, { role: 'user', id: 'run-1', content: [{ type: 'text', text }], source: { kind: 'schedule' } })]
    const translator = new RunTranslator('s', 0, '/w'), cursor: RunCursor = { operation: 'turn' }
    let live: Message[] = []
    for (const event of translator.translate(log.map(event => ({ type: 'event', event })) as unknown as Parameters<RunTranslator['translate']>[0])) live = applyRunEvent('s', live, cursor, event, () => undefined, false)
    for (const messages of [messagesFromSessionEvents('s', '/w', log), live]) {
      expect(findMessageTarget(messages, { deliveryId: 'run-1' })).toEqual({ messageId: 'schedule-note:2' })
      expect(findMessageTarget(messages, { deliveryId: 'gone' })).toBeUndefined()
    }
  })
})

import { expect, it } from 'vitest'
import { isUnchangedFailedInput } from '@/lib/chat-edit-retry'
import { confirmsFailedInput } from '@/services/rust/chat-edit-retry'
import { messagesFromSessionEvents } from '@/services/rust/chat-history'
import type { SessionEvent } from '@/services/rust/session-events'
import type { ChatUserInput, Message } from '@/types'

const events: SessionEvent[] = [
  { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
  { seq: 2, time: 2, type: 'step/start', data: { turn: 1, step: 1 } },
  { seq: 3, time: 3, type: 'user/message', data: { id: 'm', source: { kind: 'user', rpcId: 'client' }, content: [{ type: 'text', text: 'continue' }] } },
  { seq: 4, time: 4, type: 'user/message', data: { id: 'ctx', source: { kind: 'runtime-context' }, content: [] } },
  { seq: 5, time: 5, type: 'step/end', data: { turn: 1, step: 1 } },
  { seq: 6, time: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: '' } } } },
]
const [user, answer] = messagesFromSessionEvents('parent', '', events)
const input: ChatUserInput = { content: 'continue', attachments: [], references: [], reviewComments: [], skills: [] }

it('宿主失败历史和实时气泡都能核对到这次用户请求，之前的子任务不影响重试', () => {
  const earlier: Message = { ...answer!, turnId: 'parent:0', id: 'old', blocks: [{ type: 'subagent', sessionId: 'child' }] }
  expect(isUnchangedFailedInput([earlier, user!, answer!], user!, input)).toBe(true)
  expect(confirmsFailedInput(events, user!)).toBe(true)
  const live = { ...user!, id: 'client' }
  expect(isUnchangedFailedInput([live, { ...answer!, responseToClientUserMessageId: 'client' }], live, input)).toBe(true)
  expect(confirmsFailedInput(events, live)).toBe(true)
})

it('完整比对原始收据、引用选区与评论、审阅快照及行内技能身份和顺序', () => {
  const attachment = { id: 'f', kind: 'file' as const, path: '', name: 'a', hostAttachment: { sessionId: 'parent', attachmentId: 'saved' }, createdAt: 1 }
  const origin = { type: 'message' as const, messageId: 'before', role: 'assistant' as const, selection: { segmentId: 's', start: 1, end: 4 } }
  const reference = { id: 'r', kind: 'snapshot' as const, origin, content: 'src', comment: 'keep', createdAt: 1 }
  const comment = { id: 'line', origin: 'file' as const, path: 'a', side: 'right' as const, startLine: 1, endLine: 2, comment: 'review', snapshot: 'abc', sourceIdentity: 's', scopeId: 'f', contextIdentity: 'c', createdAt: 1 }
  const skill = { id: '/project/review', path: '/project/review', name: 'review', displayName: 'Review', scope: 'project' }
  const second = { ...skill, name: 'check', id: '/project/check', path: '/project/check' }
  const rich: ChatUserInput = { content: '/review /check continue', attachments: [attachment], references: [reference], reviewComments: [comment], skills: [skill, second] }
  const original = { ...user!, ...rich }
  const retry = (update: Partial<ChatUserInput>) => isUnchangedFailedInput([original, answer!], original, { ...structuredClone(rich), ...update })
  expect(retry({})).toBe(true)
  expect(retry({ content: rich.content + ' now' })).toBe(false)
  expect(retry({ attachments: [{ ...attachment, hostAttachment: { ...attachment.hostAttachment, attachmentId: 'other' } }] })).toBe(false)
  expect(retry({ references: [{ ...reference, origin: { ...origin, selection: { ...origin.selection, start: 0 } } }] })).toBe(false)
  expect(retry({ references: [{ ...reference, comment: 'new' }] })).toBe(false)
  expect(retry({ reviewComments: [{ ...comment, snapshot: 'changed' }] })).toBe(false)
  expect(retry({ skills: [{ ...skill, path: '/global/review' }, second] })).toBe(false)
  expect(retry({ skills: [second, skill] })).toBe(false)
  expect(retry({ skills: [skill, second, skill] })).toBe(false)
})

it('只接续对应的最后一条单独失败请求，排除插话、其他轮次、已停止、部分输出和产出', () => {
  const retry = (last: Partial<Message>) => isUnchangedFailedInput([user!, { ...answer!, ...last }], user!, input)
  expect(retry({ status: 'done' })).toBe(false)
  expect(retry({ status: 'stopped' })).toBe(false)
  expect(retry({ turnId: 'parent:2' })).toBe(false)
  expect(retry({ responseToClientUserMessageId: 'another' })).toBe(false)
  expect(retry({ content: 'partial' })).toBe(false)
  expect(retry({ blocks: [{ type: 'subagent', sessionId: 'child' }] })).toBe(false)
  expect(retry({ presentedFiles: [{ seq: 10, path: '/result' }] })).toBe(false)
  expect(isUnchangedFailedInput([{ ...user!, id: 'before' }, answer!, user!, answer!], user!, input)).toBe(false)
  expect(isUnchangedFailedInput([user!, answer!, { ...answer!, turnId: 'parent:2' }], user!, input)).toBe(false)
})

it('宿主的模型切换提示不改变原始输入，同名文件的不同附件收据不能混用', () => {
  const file: SessionEvent = { seq: 3, time: 3, type: 'user/message', data: { id: 'm', source: { kind: 'user', rpcId: 'client' }, content: [
    { type: 'file', attachment: { name: 'a', bytes: 42, attachmentId: 'original' } },
  ] } }
  const notice: SessionEvent = { seq: 4, time: 4, type: 'user/message', data: { id: 'selection', source: { kind: 'model-selection' }, content: [] } }
  const history = [...events.slice(0, 2), file, notice, ...events.slice(4)]
  const [recorded] = messagesFromSessionEvents('parent', '', history)
  expect(confirmsFailedInput(history, recorded!)).toBe(true)
  expect(confirmsFailedInput(history, { ...recorded!, attachments: [{ ...recorded!.attachments![0]!, hostAttachment: { sessionId: 'parent', attachmentId: 'other' } }] })).toBe(false)
})

it('宿主缺少失败收尾、记录不符、内部投递或不可见工具调用，都阻止原会话重试', () => {
  const ended = events[5]!
  const beforeEnd = events.slice(0, -1)
  expect(confirmsFailedInput(beforeEnd, user!)).toBe(false)
  expect(confirmsFailedInput(events, { ...user!, content: 'another prompt' })).toBe(false)
  expect(confirmsFailedInput(events, { ...user!, backendItemId: 'user:99' })).toBe(false)
  expect(confirmsFailedInput(events, { ...user!, clientUserMessageId: 'another' })).toBe(false)
  for (const kind of ['user', 'agent-message', 'subagent-settled', 'tool-jobs']) {
    const extra: SessionEvent = { seq: 5, time: 5, type: 'user/message', data: { id: 'another', source: { kind }, content: [] } }
    expect(confirmsFailedInput([...events.slice(0, 4), extra, ended], user!)).toBe(false)
  }
  const tool: SessionEvent = { seq: 5, time: 5, type: 'tool/call', data: { turn: 1, step: 1, callId: 'ask', name: 'ask_user_question', arguments: '{}' } }
  expect(confirmsFailedInput([...events.slice(0, 4), tool, ended], user!)).toBe(false)
  expect(confirmsFailedInput([...beforeEnd, { type: 'turn/end', seq: 6, time: 6, data: { turn: 1, reason: { kind: 'completed' } } }], user!)).toBe(false)
  expect(confirmsFailedInput([...events, { type: 'turn/start', seq: 7, time: 7, data: { turn: 2 } }], user!)).toBe(false)
  expect(confirmsFailedInput([...events, { type: 'session/end-seed', seq: 7, time: 7, data: { inherited: true } }], user!)).toBe(false)
})

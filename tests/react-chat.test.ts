import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChat } from '@/stores/react/chat'
import { createWorkspace } from '@/stores/react/workspace'
import { chatTurnId } from '@/services/chat.service'
import type { ChatStreamEvent, SessionQueue } from '@/services/chat.service'
import type { ChatUserInput, Message, TurnOutput } from '@/types'
import { applicationFixture, channel, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })
const input = (content: string): ChatUserInput => ({ content, attachments: [], references: [], reviewComments: [], skills: [] })
const start = (id: string, turn = 1): ChatStreamEvent => ({ type: 'turn-started', turnId: chatTurnId(id, turn), operation: 'turn' })
const user = (id: string, content: string, turn = 1, clientUserMessageId?: string): ChatStreamEvent => ({
  type: 'user-message', turnId: chatTurnId(id, turn), itemId: 'host-' + content, input: input(content), clientUserMessageId,
})
const text = (delta: string, itemId = 'text'): ChatStreamEvent => ({ type: 'text-delta', delta, itemId })
const done: ChatStreamEvent = { type: 'done', messageId: 'done' }
const historyMessage = (id: string, content: string, turn = 1): Message => ({
  id: 'history-' + id + '-' + turn, sessionId: id, role: 'assistant', content, createdAt: 1, status: 'done', turnId: chatTurnId(id, turn),
})
async function fixture(connect = true, onTurnDone?: Parameters<typeof createChat>[4]) {
  const app = applicationFixture(), trace: string[] = []
  const workspace = createWorkspace(app.services.foundation.persistence, app.services.session, key => key)
  await workspace.hydrate()
  workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  const queues = new Map<string, ReturnType<typeof channel<[SessionQueue]>>>()
  const outputs = new Map<string, ReturnType<typeof channel<[string, TurnOutput]>>>()
  const unseen = new Set<string>()
  const service = app.services.chat
  service.hasUnseenRun.mockImplementation(id => unseen.has(id))
  service.watchQueue.mockImplementation((id, handler) => {
    const event = channel<[SessionQueue]>('queue-' + id, trace, [{ running: false, items: [] }])
    queues.set(id, event); return event.subscribe(handler)
  })
  service.watchTurnOutputs.mockImplementation((id, handler) => {
    const event = channel<[string, TurnOutput]>('outputs-' + id, trace)
    outputs.set(id, event); return event.subscribe(handler)
  })
  const chat = createChat(workspace, service, undefined, undefined, onTurnDone)
  if (connect) chat.connect()
  const messages = (id = 'a') => workspace.messages.get(id)
  const state = (id = 'a') => chat.store.getState().sessions.get(id)!
  const dispose = () => { chat.dispose(); workspace.dispose() }
  return { ...app, workspace, chat, service, queues, outputs, unseen, messages, state, dispose }
}

it('一轮结束时把模型与用量记到这一轮的回答上；对话完成交给埋点，手动压缩的完成不交', async () => {
  const onTurnDone = vi.fn(), f = await fixture(true, onTurnDone)
  await f.chat.ensureHistory('a')
  const turnUsage = { models: [{ providerName: 'ftai', model: 'm' }], tokens: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2 } }
  const finished: ChatStreamEvent = { type: 'done', messageId: 'done', samplingRequestCount: 1, turnUsage }
  try {
    expect(await f.chat.consume('a', async function* () { yield start('a'); yield text('answer'); yield finished })).toBe(true)
    expect(f.messages().at(-1)).toMatchObject({ role: 'assistant', content: 'answer', turnUsage })
    expect(onTurnDone).toHaveBeenCalledWith('a', finished)
    onTurnDone.mockClear()
    expect(await f.chat.consume('a', async function* () {
      yield { type: 'turn-started', turnId: 'a:compact:1', operation: 'compaction' }; yield done
    }, { operation: 'compaction' })).toBe(true)
    expect(onTurnDone).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

it('主动输入只认领同轮成功，跟随补放、取消和后续自动轮次不计入', async () => {
  const f = await fixture(), completed: string[] = []
  await f.chat.ensureHistory('a')
  const finish = (turn: number): ChatStreamEvent => ({ type: 'done', messageId: chatTurnId('a', turn) })
  for (const id of ['replayed', 'cancelled', 'manual', 'steer', 'stopped'])
    f.chat.rememberPayload('a', id, { ...input(id), editorContent: id }, () => completed.push(id))
  try {
    await f.chat.consume('a', async function* () {
      yield start('a'); yield user('a', 'replayed', 1, 'replayed'); yield finish(1)
    }, { source: 'follow' })
    await f.chat.consume('a', async function* () {
      yield start('a', 2); yield user('a', 'cancelled', 2, 'cancelled'); yield { type: 'interrupted' }
      yield start('a', 3); yield finish(3)
      yield start('a', 4); yield user('a', 'manual', 4, 'manual'); yield finish(4)
      yield start('a', 5)
      yield { type: 'schedule-note', itemId: 'scheduled', turnId: chatTurnId('a', 5), reminders: [] }
      yield user('a', 'steer', 5, 'steer'); yield finish(5)
      yield start('a', 6); yield user('a', 'stopped', 6, 'stopped'); f.chat.stop('a'); yield finish(6)
    })
    expect(completed).toEqual(['manual'])
  } finally { f.dispose() }
})

it('失败历史可重试，销毁后的不可取消读取与残留订阅不能写回', async () => {
  const f = await fixture(false), error = new Error('offline'), retry = deferred<Message[]>()
  f.service.loadHistory.mockRejectedValueOnce(error).mockReturnValueOnce(retry.promise)
  f.chat.connect()
  expect(await f.chat.ensureHistory('a')).toBe(false)
  expect(f.state()).toMatchObject({ history: 'error', historyError: error })
  const reading = f.chat.ensureHistory('a')
  await Promise.resolve()
  f.chat.dispose()
  const snapshot = f.workspace.store.getState(), state = f.chat.store.getState()
  retry.resolve([historyMessage('a', 'late')])
  expect(await reading).toBe(false)
  f.outputs.get('a')?.stale[0]?.(chatTurnId('a', 1), { kind: 'presented', seq: 2, files: [{ seq: 2, path: '/late' }] })
  f.events.running.stale[0]?.('a')
  expect(f.workspace.store.getState()).toBe(snapshot)
  expect(f.chat.store.getState()).toBe(state)
  f.dispose()
})

it('同一窗口内 A/B 并发独立，停止 A 请求宿主并保留停放队列，B 继续完成', async () => {
  const f = await fixture(), aReady = deferred<void>(), bReady = deferred<void>(), bEnd = deferred<void>()
  await f.chat.ensureHistory('a'); await f.chat.ensureHistory('b')
  const a = f.chat.consume('a', async function* ({ stop: signal }) {
    yield start('a'); yield text('A'); aReady.resolve()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    yield { type: 'interrupted', cause: 'user', endedAt: Date.now() }
  })
  const b = f.chat.consume('b', async function* () { yield start('b'); yield text('B'); bReady.resolve(); await bEnd.promise; yield done })
  await Promise.all([aReady.promise, bReady.promise])
  f.queues.get('a')!.emit({ running: false, items: [{ id: 'parked', steering: false, input: input('later') }] })
  expect(f.chat.stop('a')).toBe(true)
  await a
  expect(f.state().running).toBe(false)
  expect(f.messages().at(-1)).toMatchObject({ content: 'A', status: 'stopped', interruption: { source: 'user' } })
  expect(f.state().queue).toMatchObject({ running: false, items: [{ id: 'parked' }] })
  expect(f.state('b').running).toBe(true)
  bEnd.resolve(); await b
  expect(f.messages('b').at(-1)).toMatchObject({ content: 'B', status: 'done' })
  f.dispose()
})

it('销毁只清本地资源；没有 abort，也不允许旧代运行结束覆盖新实例或写未读偏好', async () => {
  const f = await fixture(), reached = deferred<void>(), release = deferred<void>()
  await f.chat.ensureHistory('a')
  let signal!: AbortSignal
  const run = f.chat.consume('a', async function* (value) { signal = value.stop!; yield start('a'); reached.resolve(); await release.promise; yield text('late') })
  await reached.promise
  f.chat.dispose()
  const snapshot = f.workspace.store.getState()
  expect(await run).toBe(false)
  expect(signal.aborted).toBe(false)
  release.resolve(); await Promise.resolve(); await Promise.resolve()
  expect(f.workspace.store.getState()).toBe(snapshot)
  expect([...f.queues.values(), ...f.outputs.values()].every(event => event.handlers.size === 0)).toBe(true)
  expect(f.events.running.handlers.size).toBe(0)
  f.dispose()
})

it('自主轮次整轮重放沿用气泡，多个已结束但未交完的轮次不重复文本或条目', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  for (let attempt = 0; attempt < 3; attempt++) await f.chat.consume('a', async function* () {
    yield start('a', 1); yield text('first'); yield { type: 'tool-lifecycle', event: { stage: 'started', item: { id: 'exec', type: 'commandExecution', command: 'pwd', cwd: '/tmp', status: 'inProgress', aggregatedOutput: null, durationMs: null } } }; yield done
    yield start('a', 2); yield text('second'); yield done
  })
  expect(f.messages().map(message => [message.turnId, message.content])).toEqual([['a:1', 'first'], ['a:2', 'second']])
  expect(f.messages()[0].blocks?.filter(block => block.type === 'tool')).toHaveLength(1)
  f.dispose()
})

it('停着的队列先于本次发送显示，助手占位只接自己的用户消息，host item id 重放不重复用户气泡', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  f.workspace.updateMessages('a', () => [
    { id: 'mine', clientUserMessageId: 'mine', sessionId: 'a', role: 'user', content: 'my copy', createdAt: 1, status: 'done' },
    { id: 'placeholder', responseToClientUserMessageId: 'mine', sessionId: 'a', role: 'assistant', content: '', createdAt: 2, status: 'streaming' },
  ])
  await f.chat.consume('a', async function* () {
    yield start('a'); yield user('a', 'parked'); yield text('queue answer'); yield done
    yield start('a', 2); yield user('a', 'my host copy', 2, 'mine'); yield text('my answer'); yield done
  }, { initialUserMessageId: 'mine' })
  expect(f.messages().map(m => m.content)).toEqual(['parked', 'queue answer', 'my copy', 'my answer'])
  expect(f.messages().at(-1)?.id).toBe('placeholder')
  await f.chat.consume('a', async function* () { yield start('a'); yield user('a', 'parked'); yield text('queue answer'); yield done })
  expect(f.messages().filter(m => m.role === 'user' && m.backendItemId === 'host-parked')).toHaveLength(1)
  f.dispose()
})

it('正文阶段、思考全文、工具生命周期与重试撤销保持顺序，重试恢复不改旧快照', async () => {
  const f = await fixture(), barrier = deferred<void>(), reached = deferred<void>()
  await f.chat.ensureHistory('a')
  const error = { kind: 'connection' as const, title: 'test', message: 'retry', recoverable: true }
  const run = f.chat.consume('a', async function* () {
    yield start('a'); yield { type: 'reasoning-delta', itemId: 'r', delta: 'thought', startedAt: 2 }
    yield { type: 'reasoning-full', itemId: 'r', text: 'summary', startedAt: 2, endedAt: 4 }
    yield text('discard', 'bad')
    yield { type: 'retrying', error, discardItemIds: ['bad'], attempt: 1 }; reached.resolve(); await barrier.promise
    yield text('answer', 'good'); yield { type: 'text-phase', itemId: 'good', phase: 'final_answer' }
    yield { type: 'tool-lifecycle', event: { stage: 'started', item: { id: 'tool', type: 'contextCompaction', status: 'inProgress' } } }
    yield { type: 'tool-lifecycle', event: { stage: 'completed', item: { id: 'tool', type: 'contextCompaction', status: 'completed' } } }
    yield { type: 'subagent-started', sessionId: 'child', label: 'worker' }; yield { type: 'subagent-started', sessionId: 'child' }
    yield { type: 'goal-completed', rounds: 2 }; yield done
  })
  await reached.promise
  const snapshot = f.messages()[0]!
  expect(snapshot.content).toBe('')
  expect(snapshot.retryState?.status).toBe('retrying')
  barrier.resolve(); await run
  const message = f.messages()[0]!
  expect(message).toMatchObject({ content: 'answer', reasoning: 'thought', status: 'done', completedGoalRounds: 2 })
  expect(message.retryState).toBeUndefined()
  expect(snapshot.retryState?.status).toBe('retrying')
  expect(message.blocks).toMatchObject([
    { type: 'reasoning', text: 'thought', startedAt: 2, endedAt: 4 }, { type: 'text', text: 'answer', phase: 'final_answer' },
    { type: 'tool', item: { id: 'tool', status: 'completed' } }, { type: 'subagent', sessionId: 'child', label: 'worker' },
  ])
  f.dispose()
})

it('子 agent 回报记进当前助手消息不分段，任务提醒把同一轮分段，后段产出挂在最后助手上', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  await f.chat.consume('a', async function* () {
    yield start('a'); yield text('before')
    yield { type: 'subagent-note', itemId: 'note', turnId: chatTurnId('a', 1), subAgentSessionId: 'child', event: 'message', text: 'report' }
    yield text('after')
    yield { type: 'schedule-note', itemId: 'reminder', turnId: chatTurnId('a', 1), reminders: [{ scheduleId: 'task', prompt: 'reminder' }] }
    yield text('last'); yield done
    yield { type: 'turn-output', turnId: chatTurnId('a', 1), output: { kind: 'presented', seq: 7, files: [{ seq: 7, path: '/last' }] } }
  })
  expect(f.messages().map(m => [m.role, m.content])).toEqual([['assistant', 'beforeafter'], ['system', 'reminder'], ['assistant', 'last']])
  expect(f.messages()[0]?.blocks?.map(block => block.type)).toEqual(['text', 'subagentNote', 'text'])
  expect(f.messages()[0]?.blocks?.[1]).toMatchObject({ itemId: 'note', subAgentSessionId: 'child', event: 'message', text: 'report' })
  expect(f.messages()[1]?.systemNote).toMatchObject({ kind: 'schedule', scheduleIds: ['task'] })
  expect(f.messages().at(-1)?.presentedFiles).toHaveLength(1)
  f.dispose()
})

it('Orchestrator 的交接不切分这一轮：交回记成助手消息里的一个块；这一轮从规划开始，交给执行模型之后是执行，交回之后又是规划', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  const phases: (string | undefined)[] = []
  await f.chat.consume('a', async function* () {
    yield start('a'); phases.push(f.state().orchestratorPhase)
    yield { type: 'orchestrator-note', itemId: 'handoff', turnId: chatTurnId('a', 1), form: 'handoff', text: '' }
    yield text('doing'); phases.push(f.state().orchestratorPhase)
    yield { type: 'orchestrator-note', itemId: 'back', turnId: chatTurnId('a', 1), form: 'handback', text: 'two callers left', requested: true }
    yield text('report'); phases.push(f.state().orchestratorPhase)
    yield done
  })
  expect(phases).toEqual(['planning', 'executing', 'planning'])
  expect(f.messages().map(m => m.role)).toEqual(['assistant'])
  expect(f.messages()[0]?.blocks?.map(block => block.type === 'handback' ? `handback:${block.requested}:${block.text}` : block.type)).toEqual(['text', 'handback:true:two callers left', 'text'])
  f.dispose()
})

it('中断和业务错误只结束当轮，压缩及后续轮次仍在同一归并链', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  const error = { kind: 'provider' as const, title: 'test', message: 'failed', recoverable: true }
  await f.chat.consume('a', async function* () {
    yield { type: 'turn-started', turnId: 'compact', operation: 'compaction' }; yield text('compact'); yield { type: 'interrupted', cause: 'autoReviewLimit' }
    yield start('a', 2); yield text('partial'); yield { type: 'error', error }
    yield start('a', 3); yield text('done'); yield done
  }, { operation: 'compaction' })
  expect(f.messages().map(m => [m.status, m.operation])).toEqual([['stopped', 'compaction'], ['error', 'turn'], ['done', 'turn']])
  expect(f.messages()[0]?.interruption?.source).toBe('autoReviewLimit')
  expect(f.messages()[1]?.blocks?.at(-1)).toMatchObject({ type: 'error', error })
  f.dispose()
})

it('历史先于用户确认时以 client id 对齐本机气泡和占位，不重复 host 气泡或覆盖原输入', async () => {
  const f = await fixture(false)
  f.workspace.updateMessages('a', () => [
    { id: 'client', clientUserMessageId: 'client', sessionId: 'a', role: 'user', content: 'local original', createdAt: 1, status: 'done' },
    { id: 'placeholder', responseToClientUserMessageId: 'client', sessionId: 'a', role: 'assistant', content: 'live prefix', createdAt: 2, status: 'streaming' },
  ])
  f.service.loadHistory.mockResolvedValueOnce([
    historyMessage('a', 'old'),
    { id: 'host-user', clientUserMessageId: 'client', backendItemId: 'item', sessionId: 'a', role: 'user', content: 'host copy', createdAt: 3, status: 'done', turnId: chatTurnId('a', 2) },
    historyMessage('a', 'stale assistant', 2),
  ])
  f.chat.connect(); await f.chat.ensureHistory('a')
  expect(f.messages().map(m => m.content)).toEqual(['old', 'local original', 'live prefix'])
  expect(f.messages()[1]).toMatchObject({ backendItemId: 'item', turnId: chatTurnId('a', 2) })
  expect(f.messages()[2]).toMatchObject({ id: 'placeholder', turnId: chatTurnId('a', 2), status: 'streaming' })
  f.dispose()
})

it('侧聊尚未开始读就被撤销时，不发请求；同 id 重新出现可重新读取', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  f.workspace.applyCatalog({ ready: true, sessions: [], sideChats: [hostSession('side')] })
  const old = f.chat.ensureHistory('side')
  f.workspace.applyCatalog({ ready: true, sessions: [], sideChats: [] })
  expect(await old).toBe(false)
  expect(f.chat.store.getState().sessions.has('side')).toBe(false)
  f.workspace.applyCatalog({ ready: true, sessions: [], sideChats: [hostSession('side')] })
  f.service.loadHistory.mockResolvedValueOnce([historyMessage('side', 'new')])
  expect(await f.chat.ensureHistory('side')).toBe(true)
  expect(f.messages('side')[0]?.content).toBe('new')
  f.dispose()
})

it('接手释放后的同 id 会话：旧读取和旧流迟到结束不会覆盖新消费者', async () => {
  const f = await fixture(), oldReady = deferred<void>(), late = deferred<void>(), newReady = deferred<void>(), finish = deferred<void>()
  await f.chat.ensureHistory('a')
  const old = f.chat.consume('a', async function* () { yield start('a'); yield text('old'); oldReady.resolve(); await late.promise; yield text('late') })
  await oldReady.promise
  f.chat.releaseSession('a')
  const taking = f.chat.consume('a', async function* () { yield start('a'); yield text('new'); newReady.resolve(); await finish.promise; yield done })
  await newReady.promise
  expect(await old).toBe(false)
  late.resolve(); await Promise.resolve(); await Promise.resolve()
  expect(f.state().running).toBe(true)
  expect(f.messages().at(-1)?.content).toBe('new')
  finish.resolve(); expect(await taking).toBe(true)
  expect(f.messages().at(-1)).toMatchObject({ content: 'new', status: 'done' })
  f.dispose()
})

it('事件刚唤醒读取就解绑时不入库，也不把正常 detach 当成运行错误', async () => {
  const f = await fixture(), ready = deferred<void>(), wake = deferred<void>()
  await f.chat.ensureHistory('a')
  const run = f.chat.consume('a', async function* () {
    yield start('a'); yield user('a', 'once'); yield text('kept'); ready.resolve()
    await wake.promise; yield text('must not append'); yield done
  })
  await ready.promise
  const before = f.messages()
  wake.resolve(); f.chat.cancelLocal('a')
  expect(await run).toBe(false)
  expect(f.messages()).toBe(before)
  expect(f.messages().at(-1)?.content).toBe('kept')
  expect(f.state()).toMatchObject({ running: false, runError: null })
  f.dispose()
})

it('宿主确认之前失败或旧队列结束后流异常退出，最初占位也会收口', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  const seed = () => f.workspace.updateMessages('a', () => [
    { id: 'mine', clientUserMessageId: 'mine', sessionId: 'a', role: 'user', content: 'local', createdAt: 1, status: 'done' },
    { id: 'initial', responseToClientUserMessageId: 'mine', sessionId: 'a', role: 'assistant', content: '', createdAt: 2, status: 'streaming' },
  ])
  seed()
  await f.chat.consume('a', async function* () {
    yield start('a'); yield { type: 'error', error: { kind: 'provider', title: 'test', message: 'rejected', recoverable: true } }
  }, { initialUserMessageId: 'mine' })
  expect(f.messages().filter(message => message.role === 'assistant')).toHaveLength(1)
  expect(f.messages()[1]?.status).toBe('error')
  seed()
  await f.chat.consume('a', async function* () {
    yield start('a'); yield user('a', 'parked'); yield text('old queue'); yield done
    throw new Error('before acceptance')
  }, { initialUserMessageId: 'mine' })
  expect(f.messages().some(message => message.status === 'streaming')).toBe(false)
  expect(f.messages().find(message => message.id === 'initial')?.status).toBe('stopped')
  f.dispose()
})

describe('发送后马上停止：输入还在宿主队列里', () => {
  const seed = (f: Awaited<ReturnType<typeof fixture>>) => f.workspace.updateMessages('a', () => [
    { id: 'mine', clientUserMessageId: 'mine', sessionId: 'a', role: 'user', content: 'local', createdAt: 1, status: 'done' },
    { id: 'initial', responseToClientUserMessageId: 'mine', sessionId: 'a', role: 'assistant', content: '', createdAt: 2, status: 'streaming' },
  ])
  const queued = (running: boolean): SessionQueue => ({ running, items: [{ id: 'host-mine', clientUserMessageId: 'mine', steering: false, input: input('expanded') }] })
  const payload = { ...input('local'), editorContent: 'local draft' }

  it('流先结束、队列后到：气泡与占位撤下，只在队列卡片里，且用界面留的那份输入', async () => {
    const f = await fixture()
    await f.chat.ensureHistory('a')
    seed(f)
    f.chat.rememberPayload('a', 'mine', payload)
    await f.chat.consume('a', async function* () {}, { initialUserMessageId: 'mine' })
    expect(f.messages().map(message => message.status)).toEqual(['done', 'stopped'])
    f.queues.get('a')!.emit(queued(false))
    expect(f.messages()).toEqual([])
    expect(f.state().queue.items.map(item => item.payload.editorContent)).toEqual(['local draft'])
    f.dispose()
  })

  it('队列先到、流后结束（包括开了一轮就停）：结束时撤下，不留「已停止」', async () => {
    const f = await fixture()
    await f.chat.ensureHistory('a')
    seed(f)
    f.queues.get('a')!.emit(queued(true))
    await f.chat.consume('a', async function* () {
      yield start('a')
      f.queues.get('a')!.emit(queued(false))
      // 运行没结束时不撤：宿主还可能记下它
      expect(f.messages()).toHaveLength(2)
    }, { initialUserMessageId: 'mine' })
    expect(f.messages()).toEqual([])
    f.dispose()
  })

  it('宿主还在运行时队列里的不算停着；宿主记下之后气泡有了轮次，留在对话里', async () => {
    const f = await fixture()
    await f.chat.ensureHistory('a')
    seed(f)
    f.queues.get('a')!.emit(queued(true))
    expect(f.messages()).toHaveLength(2)
    await f.chat.consume('a', async function* () {
      yield start('a'); yield user('a', 'host copy', 1, 'mine')
      yield { type: 'interrupted', cause: 'user' }
    }, { initialUserMessageId: 'mine' })
    f.queues.get('a')!.emit({ running: false, items: [] })
    expect(f.messages().map(message => [message.role, message.status])).toEqual([['user', 'done'], ['assistant', 'stopped']])
    expect(f.messages()[0]?.turnId).toBe(chatTurnId('a', 1))
    f.dispose()
  })

  it('不在队列里（提交失败）的气泡留着，占位只收口一次', async () => {
    const f = await fixture()
    await f.chat.ensureHistory('a')
    seed(f)
    f.queues.get('a')!.emit({ running: false, items: [] })
    await f.chat.consume('a', async function* () {}, { initialUserMessageId: 'mine' })
    expect(f.messages().map(message => [message.role, message.status])).toEqual([['user', 'done'], ['assistant', 'stopped']])
    f.dispose()
  })
})

it('流以 error 事件收尾时不自动补跟，避免远端断线后微任务自旋并反复追加错误气泡', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  const disconnectError = { kind: 'connection' as const, title: 'disconnected', message: 'device is not connected', recoverable: true }
  f.unseen.add('a')
  f.service.followSession.mockImplementation(async function* () {
    yield { type: 'error', error: disconnectError }
  })
  try {
    // 先有进展后以 error 收尾（如跟到一半远端断线），不触发 followUnseen 补跟
    await f.chat.consume('a', async function* () {
      yield start('a'); yield text('partial'); yield { type: 'error', error: disconnectError }
    })
    expect(f.service.followSession).not.toHaveBeenCalled()
    expect(f.messages()).toHaveLength(1)

    // 直接通过 followUnseen 启动且流立即返回 error，只尝试一次即停止，不自旋循环
    const stopped = deferred<void>()
    const unsubscribe = f.chat.store.subscribe((next, before) => {
      if (before.sessions.get('a')?.running && !next.sessions.get('a')?.running) stopped.resolve()
    })
    f.chat.followUnseen('a')
    await stopped.promise
    unsubscribe()
    expect(f.service.followSession).toHaveBeenCalledTimes(1)
    expect(f.messages()).toHaveLength(2)
  } finally { f.dispose() }
})

it('同一流中前轮出错但后续轮次正常完成时，仍可继续补跟后续运行', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  const err = { kind: 'provider' as const, title: 'test', message: 'failed', recoverable: true }
  const followed = deferred<void>()
  f.unseen.add('a')
  f.service.followSession.mockImplementation(async function* () {
    f.unseen.delete('a')
    yield start('a', 3); yield text('next'); yield done
    followed.resolve()
  })
  try {
    await f.chat.consume('a', async function* () {
      yield start('a', 1); yield text('bad'); yield { type: 'error', error: err }
      yield start('a', 2); yield text('ok'); yield done
    })
    await followed.promise
    expect(f.service.followSession).toHaveBeenCalledTimes(1)
  } finally { f.dispose() }
})

it('轮次产出已落到目标消息且无旧段残留时，重放产出保持消息数组引用稳定', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  try {
    await f.chat.consume('a', async function* () {
      yield start('a', 1); yield text('answer'); yield done
      yield { type: 'turn-output', turnId: chatTurnId('a', 1), output: { kind: 'presented', seq: 7, files: [{ seq: 7, path: '/report.md' }] } }
    })
    const before = f.messages()
    const notify = vi.fn()
    const unsubscribe = f.workspace.messages.store.subscribe(notify)
    // turn-started 不改动消息且 beforeTarget 为空会触发 replayOutputs；无变化时不应生成新数组或唤醒订阅者
    await f.chat.consume('a', async function* () {
      yield start('a', 2)
    })
    unsubscribe()
    expect(f.messages()).toBe(before)
    expect(notify).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

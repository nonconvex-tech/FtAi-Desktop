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

it('长流正文逐段更新，运行元数据没变化时不重复发布给控件订阅者', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  const changed = vi.fn(), remove = f.chat.store.subscribe(changed)
  try {
    expect(await f.chat.consume('a', async function* () {
      yield start('a'); yield text('begin')
      const before = f.state()
      changed.mockClear()
      for (let index = 0; index < 60; index++) {
        yield text(' tail')
        expect(f.messages().at(-1)?.content).toBe('begin' + ' tail'.repeat(index + 1))
        expect(f.state()).toBe(before)
      }
      expect(changed).not.toHaveBeenCalled()
      yield done
    })).toBe(true)
    expect(f.state().running).toBe(false)
    expect(changed).toHaveBeenCalled()
  } finally { remove(); f.dispose() }
})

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

it('只读取打开的会话，合并同会话请求；切 B 后 A 的迟到历史仍只写 A', async () => {
  const f = await fixture(false), a = deferred<Message[]>(), b = deferred<Message[]>()
  f.service.loadHistory.mockImplementation(session => session.id === 'a' ? a.promise : b.promise)
  f.chat.connect()
  const first = f.chat.ensureHistory('a')
  expect(f.chat.ensureHistory('a')).toBe(first)
  await Promise.resolve()
  expect(f.service.loadHistory).toHaveBeenCalledTimes(1)
  f.workspace.selectSession('b')
  const second = f.chat.ensureHistory('b')
  await Promise.resolve()
  expect(f.service.loadHistory).toHaveBeenCalledTimes(2)
  b.resolve([historyMessage('b', 'B')]); await second
  const beforeB = f.workspace.getSession('b')
  a.resolve([historyMessage('a', 'A')]); await first
  expect(f.workspace.getSession('b')).toBe(beforeB)
  expect(f.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.messages().map(m => m.content)).toEqual(['A'])
  expect(f.messages('b').map(m => m.content)).toEqual(['B'])
  await f.chat.ensureHistory('a')
  expect(f.service.loadHistory).toHaveBeenCalledTimes(2)
  expect(f.queues.size).toBe(2)
  f.dispose()
  expect([...f.queues.values(), ...f.outputs.values()].every(event => event.handlers.size === 0)).toBe(true)
})

it('历史与运行交错时整轮以内存为准，client id 保留本机输入；其他会话和未变消息引用稳定', async () => {
  const f = await fixture(false), load = deferred<Message[]>(), delta = deferred<void>()
  f.service.loadHistory.mockReturnValue(load.promise); f.chat.connect()
  const reading = f.chat.ensureHistory('a')
  const local = { ...input('local'), editorContent: 'chip local', attachments: [{ id: 'file', name: 'proof', path: '/tmp/proof', kind: 'file' as const, size: 3, createdAt: 1 }] }
  f.chat.rememberPayload('a', 'client', local)
  const b = f.workspace.getSession('b')
  const running = f.chat.consume('a', async function* () {
    yield start('a', 2); yield user('a', 'host-copy', 2, 'client'); yield text('new')
    await delta.promise; yield text(' tail'); yield done
  })
  await vi.waitFor(() => expect(f.messages().at(-1)?.content).toBe('new'))
  const userSnapshot = f.messages()[0], assistantSnapshot = f.messages()[1]
  load.resolve([historyMessage('a', 'older'), { ...historyMessage('a', 'stale', 2), status: 'streaming' }])
  await reading
  expect(f.messages().map(m => m.content)).toEqual(['older', 'local', 'new'])
  expect(f.messages()[1]).toMatchObject({ backendItemId: 'host-host-copy', clientUserMessageId: 'client', attachments: [{ path: '/tmp/proof' }] })
  expect(f.messages()[1]).toBe(userSnapshot)
  const old = f.messages()[0]
  delta.resolve(); await running
  expect(f.messages()[0]).toBe(old)
  expect(f.messages()[1]).toBe(userSnapshot)
  expect(assistantSnapshot?.content).toBe('new')
  expect(f.messages().at(-1)?.content).toBe('new tail')
  expect(f.workspace.getSession('b')).toBe(b)
  f.dispose()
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

it('产出早于历史时缓存，流与订阅重复到达幂等，轮末后新改动和空列表可覆盖', async () => {
  const f = await fixture(false), load = deferred<Message[]>()
  f.service.loadHistory.mockReturnValue(load.promise); f.chat.connect()
  const reading = f.chat.ensureHistory('a'); await Promise.resolve()
  const turnId = chatTurnId('a', 1), output: TurnOutput = { kind: 'presented', seq: 3, files: [{ seq: 3, path: '/proof' }] }
  f.outputs.get('a')!.emit(turnId, output)
  load.resolve([historyMessage('a', 'answer')]); await reading
  expect(f.messages()[0]?.presentedFiles).toHaveLength(1)
  const before = f.messages()[0]
  f.outputs.get('a')!.emit(turnId, structuredClone(output))
  expect(f.messages()[0]).toBe(before)
  await f.chat.consume('a', async function* () { yield { type: 'turn-output', turnId, output } })
  expect(f.messages()[0]?.presentedFiles).toHaveLength(1)
  f.outputs.get('a')!.emit(turnId, { kind: 'changes', changes: { sessionId: 'a', recordedAt: 1, cwd: '/test', seq: 9, turnId, files: [], total: 0 } })
  f.outputs.get('a')!.emit(turnId, { kind: 'changes', changes: { sessionId: 'a', recordedAt: 1, cwd: '/test', seq: 8, turnId, files: [], total: 2 } })
  expect(f.messages()[0]?.turnChanges).toMatchObject({ seq: 9, total: 0 })
  f.dispose()
})

it('后台跟随默认关闭；早到运行通知待目录出现后接上，连续通知不重复开流', async () => {
  const f = await fixture(), release = deferred<void>()
  await f.chat.ensureHistory('a')
  f.unseen.add('late')
  f.events.running.emit('late')
  expect(f.service.followSession).not.toHaveBeenCalled()
  f.service.followSession.mockImplementation(async function* (id) { f.unseen.delete(id); yield start(id); yield text('background'); await release.promise; yield done })
  f.chat.setFollowingEnabled(true)
  expect(f.service.followSession).not.toHaveBeenCalled()
  f.workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b'), hostSession('late')], sideChats: [] })
  f.events.running.emit('late'); f.events.running.emit('late')
  await vi.waitFor(() => expect(f.workspace.messages.get('late').at(-1)?.content).toBe('background'))
  expect(f.service.followSession).toHaveBeenCalledTimes(1)
  release.resolve()
  await vi.waitFor(() => expect(f.state('late').running).toBe(false))
  f.dispose()
})

it('一段流跨多轮和插话，done 不解除运行占用，结束瞬间新起的运行由 unseen 补跟', async () => {
  const f = await fixture(), afterDone = deferred<void>()
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  f.service.followSession.mockImplementationOnce(async function* (id) {
    f.unseen.delete(id); yield start(id, 3); yield text('third'); yield done
  })
  const running = f.chat.consume('a', async function* () {
    yield start('a'); yield user('a', 'question'); yield text('first'); yield done
    await afterDone.promise
    yield start('a', 2); yield user('a', 'queued', 2); yield text('before'); yield user('a', 'steer', 2); yield text('after'); yield done
    f.unseen.add('a'); f.events.running.emit('a')
  })
  await vi.waitFor(() => expect(f.messages().at(-1)?.status).toBe('done'))
  expect(f.state().running).toBe(true)
  expect(await f.chat.consume('a', async function* () { throw new Error('must not open') })).toBe(false)
  afterDone.resolve(); await running
  await vi.waitFor(() => expect(f.messages().at(-1)?.content).toBe('third'))
  await vi.waitFor(() => expect(f.state().running).toBe(false))
  expect(f.messages().map(m => [m.role, m.content])).toEqual([
    ['user', 'question'], ['assistant', 'first'], ['user', 'queued'], ['assistant', 'before'], ['user', 'steer'], ['assistant', 'after'], ['assistant', 'third'],
  ])
  expect(f.service.followSession).toHaveBeenCalledTimes(1)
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

it('退出本地跟随不 abort 宿主；pending next 返回前不能宣称已释放，迟到事件不入库', async () => {
  const f = await fixture(), reached = deferred<void>(), release = deferred<void>()
  await f.chat.ensureHistory('a')
  let signal!: AbortSignal, detach!: AbortSignal, released = false
  const run = f.chat.consume('a', async function* (value) {
    signal = value.stop!; detach = value.detach!
    try { yield start('a'); yield text('kept'); reached.resolve(); await release.promise; yield text('late') }
    finally { released = true }
  })
  await reached.promise
  f.chat.cancelLocal('a')
  expect(await run).toBe(false)
  expect(signal.aborted).toBe(false)
  expect(detach.aborted).toBe(true)
  expect(released).toBe(false)
  expect(f.state().running).toBe(false)
  const snapshot = f.messages()
  release.resolve()
  await vi.waitFor(() => expect(released).toBe(true))
  expect(f.messages()).toBe(snapshot)
  expect(f.messages().at(-1)?.content).toBe('kept')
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

it('遵守新契约的 pending next 在 detach 时立即释放，宿主 stop 保持未触发', async () => {
  const f = await fixture(), reached = deferred<void>()
  let stop!: AbortSignal, detached!: AbortSignal, released = false
  const run = f.chat.consume('a', async function* (options) {
    stop = options.stop!; detached = options.detach!
    try {
      yield start('a'); yield text('background'); reached.resolve()
      await new Promise<void>(resolve => detached.addEventListener('abort', () => resolve(), { once: true }))
    } finally { released = true }
  })
  await reached.promise; f.chat.cancelLocal('a'); await run
  await vi.waitFor(() => expect(released).toBe(true))
  expect(stop.aborted).toBe(false); expect(detached.aborted).toBe(true)
  expect(f.messages().at(-1)).toMatchObject({ content: 'background', status: 'streaming' })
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

it('流失败收口且不自旋重试，重连的运行通知可重新跟随；不重发输入', async () => {
  const f = await fixture(), error = new Error('connection closed')
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  f.unseen.add('a')
  f.service.followSession.mockImplementationOnce(async function* () { yield start('a'); yield text('partial'); throw error })
  f.events.running.emit('a')
  await vi.waitFor(() => expect(f.state().runError).toBe(error))
  expect(f.state().running).toBe(false)
  expect(f.messages().at(-1)).toMatchObject({ status: 'stopped', interruption: { source: 'streamEnded' } })
  await Promise.resolve(); expect(f.service.followSession).toHaveBeenCalledTimes(1)
  f.service.followSession.mockImplementationOnce(async function* (id) { f.unseen.delete(id); yield start(id, 2); yield text('reconnected'); yield done })
  f.events.running.emit('a')
  await vi.waitFor(() => expect(f.messages().at(-1)?.content).toBe('reconnected'))
  await vi.waitFor(() => expect(f.state().running).toBe(false))
  expect(f.state().runError).toBeNull()
  expect(f.service.followSession).toHaveBeenCalledTimes(2)
  f.dispose()
})

it('在跟的流接着的运行不记待补：停止后目录变化不再起跟随，提问也不再等它', async () => {
  const f = await fixture(), reported = deferred<void>()
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  const stopping = f.chat.consume('a', async function* (options) {
    yield start('a'); f.events.running.emit('a'); reported.resolve()
    await new Promise(resolve => options.stop?.addEventListener('abort', resolve, { once: true }))
    yield { type: 'interrupted', cause: 'user', endedAt: Date.now() }
  })
  await reported.promise
  expect(f.chat.stop('a')).toBe(true); await stopping
  expect(f.chat.awaitsRun('a')).toBe(false)
  f.workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b'), hostSession('fork')], sideChats: [] })
  expect(f.service.followSession).not.toHaveBeenCalled()
  expect(f.state().running).toBe(false)
  // 之后宿主真的又开始一轮：运行通知照常跟随。
  f.service.followSession.mockImplementationOnce(async function* () { yield start('a', 2); yield text('next'); yield done })
  f.events.running.emit('a')
  await vi.waitFor(() => expect(f.messages().at(-1)?.content).toBe('next'))
  f.dispose()
})

it('解绑中的旧流不再交付：期间到达的运行通知仍记待补，重新启用后跟随', async () => {
  const f = await fixture(), started = deferred<void>()
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  const hanging = f.chat.consume('a', async function* () { yield start('a'); started.resolve(); await new Promise(() => {}) }, { source: 'follow' })
  await started.promise
  f.chat.setFollowingEnabled(false)
  f.events.running.emit('a')
  await hanging
  f.service.followSession.mockImplementationOnce(async function* () { yield start('a', 2); yield text('resumed'); yield done })
  f.chat.setFollowingEnabled(true)
  await vi.waitFor(() => expect(f.messages().at(-1)?.content).toBe('resumed'))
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

it('侧聊目录撤销会释放订阅，迟到历史和旧回调不能重建状态', async () => {
  const f = await fixture(), load = deferred<Message[]>()
  await f.chat.ensureHistory('a')
  f.workspace.applyCatalog({ ready: true, sessions: [], sideChats: [hostSession('side')] })
  f.service.loadHistory.mockReturnValueOnce(load.promise)
  const reading = f.chat.ensureHistory('side'); await Promise.resolve()
  const queue = f.queues.get('side')!
  f.workspace.applyCatalog({ ready: true, sessions: [], sideChats: [] })
  load.resolve([historyMessage('side', 'late')]); await reading
  queue.stale[0]?.({ running: true, items: [] })
  expect(queue.handlers.size).toBe(0)
  expect(f.workspace.getSession('side')).toBeNull()
  expect(f.chat.store.getState().sessions.has('side')).toBe(false)
  f.dispose()
})

it('运行通知可信，即使 unseen 快照未更新也跟随；同轮新段接替已到达的产出', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  const output: TurnOutput = { kind: 'presented', seq: 1, files: [{ seq: 1, path: '/once' }] }
  f.service.followSession.mockImplementationOnce(async function* () {
    yield start('a'); yield user('a', 'first'); yield text('before')
    yield { type: 'turn-output', turnId: chatTurnId('a', 1), output }
    yield user('a', 'steer'); yield text('after'); yield done
  })
  expect(f.service.hasUnseenRun('a')).toBe(false)
  f.events.running.emit('a')
  await vi.waitFor(() => expect(f.messages().at(-1)?.status).toBe('done'))
  expect(f.service.followSession).toHaveBeenCalledTimes(1)
  expect(f.messages().flatMap(m => m.presentedFiles ?? [])).toHaveLength(1)
  expect(f.messages().at(-1)?.presentedFiles).toEqual(output.files)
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

it('pending 草稿以同一 id 转正时，早到的运行通知不因列表 id 未变化而丢失', async () => {
  const f = await fixture()
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  f.workspace.newChat()
  const id = f.workspace.store.getState().currentSessionId!
  const ids = f.workspace.store.getState().sessionIds
  f.service.followSession.mockImplementationOnce(async function* () { yield start(id); yield text('accepted'); yield done })
  f.events.running.emit(id)
  expect(f.service.followSession).not.toHaveBeenCalled()
  f.workspace.applyCatalog({ ready: true, sessions: [hostSession(id)], sideChats: [] })
  expect(f.workspace.store.getState().sessionIds).toBe(ids)
  await vi.waitFor(() => expect(f.messages(id).at(-1)?.content).toBe('accepted'))
  expect(f.service.followSession).toHaveBeenCalledTimes(1)
  f.dispose()
})

it('同一调用栈关闭再启用跟随：旧消费者结束后仍补接未交完的轮次', async () => {
  const f = await fixture(), started = deferred<void>()
  await f.chat.ensureHistory('a')
  f.unseen.add('a')
  f.service.followSession.mockImplementationOnce(async function* (_id, options) {
    yield start('a'); yield user('a', 'once'); yield text('prefix'); started.resolve()
    await new Promise<void>(resolve => options?.detach?.addEventListener('abort', () => resolve(), { once: true }))
  }).mockImplementationOnce(async function* () {
    f.unseen.delete('a'); yield start('a'); yield user('a', 'once'); yield text('complete'); yield done
  })
  f.chat.setFollowingEnabled(true)
  await started.promise
  const assistant = f.messages().find(message => message.role === 'assistant')!.id
  f.chat.setFollowingEnabled(false)
  f.chat.setFollowingEnabled(true)
  await vi.waitFor(() => expect(f.service.followSession).toHaveBeenCalledTimes(2))
  await vi.waitFor(() => expect(f.state().running).toBe(false))
  expect(f.messages().map(message => [message.role, message.content])).toEqual([['user', 'once'], ['assistant', 'complete']])
  expect(f.messages()[1]?.id).toBe(assistant)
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

it('普通本地解绑不会自动恢复；关闭再启用又关闭时也不会补开流', async () => {
  const f = await fixture(), started = deferred<void>()
  await f.chat.ensureHistory('a')
  f.unseen.add('a')
  f.service.followSession.mockImplementation(async function* (_id, options) {
    yield start('a'); started.resolve()
    await new Promise<void>(resolve => options?.detach?.addEventListener('abort', () => resolve(), { once: true }))
  })
  f.chat.setFollowingEnabled(true)
  await started.promise
  f.chat.cancelLocal('a')
  await vi.waitFor(() => expect(f.state().running).toBe(false))
  expect(f.service.followSession).toHaveBeenCalledTimes(1)
  f.chat.setFollowingEnabled(false); f.chat.setFollowingEnabled(true)
  await vi.waitFor(() => expect(f.service.followSession).toHaveBeenCalledTimes(2))
  f.chat.setFollowingEnabled(false); f.chat.setFollowingEnabled(true); f.chat.setFollowingEnabled(false)
  await vi.waitFor(() => expect(f.state().running).toBe(false))
  expect(f.service.followSession).toHaveBeenCalledTimes(2)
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

it('断线错误后从轮首补放：复用原气泡并撤掉旧错误，不重复输入或正文', async () => {
  const f = await fixture(), ready = deferred<void>(), offline = deferred<void>()
  await f.chat.ensureHistory('a')
  f.chat.setFollowingEnabled(true)
  f.service.followSession.mockImplementationOnce(async function* () {
    f.unseen.delete('a')
    yield start('a'); yield user('a', 'once'); yield text('prefix suffix'); yield done
  })
  const sending = f.chat.consume('a', async function* () {
    yield start('a'); yield user('a', 'once'); yield text('prefix '); ready.resolve()
    await offline.promise
    yield { type: 'error', error: { kind: 'unknown', title: 'test', message: 'disconnected', recoverable: true } }
  })
  await ready.promise
  const id = f.messages().at(-1)!.id
  f.unseen.add('a'); f.events.running.emit('a'); offline.resolve()
  await sending
  await vi.waitFor(() => expect(f.messages().at(-1)?.status).toBe('done'))
  expect(f.messages().map(message => [message.role, message.content])).toEqual([['user', 'once'], ['assistant', 'prefix suffix']])
  expect(f.messages()[1]).toMatchObject({ id, turnId: chatTurnId('a', 1) })
  expect(f.messages()[1]?.blocks?.some(block => block.type === 'error')).toBe(false)
  expect(f.messages()[1]?.error).toBeUndefined()
  expect(f.state()).toMatchObject({ running: false, runError: null })
  expect(f.service.streamMessage).not.toHaveBeenCalled()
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

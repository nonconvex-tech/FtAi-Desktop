import { afterEach, expect, it, vi } from 'vitest'
import type { ChatGoal, ChatTodo, Message } from '@/types'
import type { SubAgentStatus } from '@/services/sub-agent.service'
import { createWorkspace } from '@/stores/react/workspace'
import { createGoals } from '@/stores/react/goals'
import { createSubAgents } from '@/stores/react/sub-agents'
import { createChat } from '@/stores/react/chat'
import { channel, deferred, applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).reverse().forEach(dispose => dispose()) })
const goal = (revision = 1): ChatGoal => ({ id: 'goal', revision, objective: 'objective', phase: 'active', roundsStarted: revision, maxRounds: 256, armed: true })
async function fixture() {
  const f = applicationFixture(), workspace = createWorkspace(f.services.foundation.persistence, f.services.session, key => key)
  await workspace.hydrate(); workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  workspace.selectSession('a'); cleanup.push(() => workspace.dispose())
  return { ...f, workspace }
}

it('Goal 当前订阅随会话切换释放，后台变化按会话刷新；旧读取不能覆盖较新的 watch', async () => {
  const f = await fixture(), changed = channel<[string]>('changed', []), watches = new Map<string, ReturnType<typeof channel<[ChatGoal | null]>>>()
  f.services.goal.watch.mockImplementation((id, handler) => { const event = channel<[ChatGoal | null]>(id, [], [null]); watches.set(id, event); return event.subscribe(handler) })
  f.services.goal.onChanged.mockImplementation(changed.subscribe)
  const pending = deferred<ChatGoal | null>(); f.services.goal.get.mockImplementation(() => pending.promise)
  const goals = createGoals(f.workspace, f.services.goal); cleanup.push(goals.dispose)
  watches.get('a')!.emit(goal()); changed.emit('a'); watches.get('a')!.emit(goal(3)); pending.resolve(goal(2))
  await vi.waitFor(() => expect(f.services.goal.get).toHaveBeenCalled())
  expect(goals.store.getState().goals.get('a')?.revision).toBe(3)
  f.workspace.selectSession('b'); expect(watches.get('a')!.stops[0]).toHaveBeenCalledTimes(1)
  watches.get('a')!.stale[0](goal(99)); expect(goals.store.getState().goals.get('a')?.revision).toBe(3)
  const late = deferred<ChatGoal | null>(); f.services.goal.get.mockImplementation(() => late.promise)
  changed.emit('a'); goals.dispose(); late.resolve(goal(4)); await Promise.resolve(); await Promise.resolve()
  expect(goals.store.getState().goals.size).toBe(0); expect(changed.handlers.size).toBe(0)
})

it('Goal 重挂十轮订阅获取/释放平衡，后台通知不读取从未看过的会话', async () => {
  const f = await fixture(), changed = channel<[string]>('changed', []), watch = channel<[ChatGoal | null]>('watch', [], [null])
  f.services.goal.watch.mockImplementation((_id, handler) => watch.subscribe(handler)); f.services.goal.onChanged.mockImplementation(changed.subscribe)
  for (let i = 0; i < 10; i++) {
    const goals = createGoals(f.workspace, f.services.goal); changed.emit('unread'); goals.dispose()
    expect(watch.handlers.size).toBe(0); expect(changed.handlers.size).toBe(0)
  }
  expect(watch.subscribe).toHaveBeenCalledTimes(10); expect(watch.stops.every(stop => stop.mock.calls.length === 1)).toBe(true)
  expect(f.services.goal.get).not.toHaveBeenCalled()
})

it('Todo 是宿主整份镜像，下一轮空清单移除；A/B 回调隔离且销毁后不回写', async () => {
  const f = await fixture(), events = new Map<string, ReturnType<typeof channel<[ChatTodo[]]>>>()
  f.services.chat.watchTodos.mockImplementation((id, handler) => { const event = channel<[ChatTodo[]]>(id, [], [[]]); events.set(id, event); return event.subscribe(handler) })
  const chat = createChat(f.workspace, f.services.chat); cleanup.push(chat.dispose); chat.connect(); await chat.ensureHistory('a'); await chat.ensureHistory('b')
  events.get('a')!.emit([{ content: 'A', status: 'inProgress' }]); events.get('b')!.emit([{ content: 'B', status: 'completed' }])
  expect(chat.store.getState().sessions.get('a')!.todos[0].content).toBe('A'); events.get('a')!.emit([])
  expect(chat.store.getState().sessions.get('a')!.todos).toEqual([]); expect(chat.store.getState().sessions.get('b')!.todos[0].content).toBe('B')
  chat.dispose(); for (const event of events.values()) { expect(event.stops[0]).toHaveBeenCalledTimes(1); event.stale[0]([{ content: 'late', status: 'pending' }]) }
  expect(chat.store.getState().sessions.size).toBe(0)
})

it('多个胶囊共享状态，面板关闭释放内容；切换与重试后的迟到结果不会串入新子会话', async () => {
  const f = await fixture(), statuses = new Map<string, ReturnType<typeof channel<[SubAgentStatus]>>>(), streams: { id: string; messages: (messages: Message[]) => void; failed: () => void; stop: ReturnType<typeof vi.fn> }[] = []
  f.services.subAgent.watchStatus.mockImplementation((id, handler) => { const event = channel<[SubAgentStatus]>(id, [], ['running']); statuses.set(id, event); return event.subscribe(handler) })
  f.services.subAgent.watchSession.mockImplementation((id, _cwd, handler) => { const stop = vi.fn(); streams.push({ id, ...handler, stop }); return stop })
  const sub = createSubAgents(f.workspace, f.services.subAgent); cleanup.push(sub.dispose)
  const a = sub.retain('child'), b = sub.retain('child'); expect(f.services.subAgent.watchStatus).toHaveBeenCalledTimes(1)
  expect(sub.open({ parentId: 'a', sessionId: 'child', cwd: '/a', label: 'first' })).toBe(true)
  statuses.get('child')!.emit('completed'); expect(sub.store.getState().statuses.get('child')).toBe('completed')
  streams[0].failed(); expect(sub.store.getState().panel?.failed).toBe(true)
  sub.retry(); expect(streams[0].stop).toHaveBeenCalledTimes(1)
  streams[0].messages([{ id: 'late', role: 'assistant', sessionId: 'child', content: 'late', status: 'done', createdAt: 1 }]); expect(sub.store.getState().panel?.messages).toEqual([])
  streams[1].messages([{ id: 'kept', sessionId: 'child', role: 'assistant', content: 'kept', status: 'done', createdAt: 1 }]); streams[1].failed(); sub.retry()
  expect(sub.store.getState().panel?.messages[0].content).toBe('kept'); expect(sub.store.getState().panel?.loaded).toBe(true)
  sub.open({ parentId: 'a', sessionId: 'next', cwd: '/a', label: 'next' }); expect(streams[2].stop).toHaveBeenCalledTimes(1)
  streams[1].failed(); expect(sub.store.getState().panel?.failed).toBe(false)
  f.workspace.selectSession('b'); expect(sub.store.getState().panel).toBeNull(); expect(streams[3].stop).toHaveBeenCalledTimes(1)
  expect(f.workspace.store.getState().sessionIds).toEqual(['a', 'b']); a(); b(); expect(statuses.get('child')!.stops[0]).toHaveBeenCalledTimes(1)
  expect(sub.store.getState().statuses.size).toBe(0)
})

it('子 Agent 状态/内容十轮打开关闭平衡，销毁后的残留组件清理不再写 store', async () => {
  const f = await fixture(), stops: ReturnType<typeof vi.fn>[] = []
  f.services.subAgent.watchStatus.mockImplementation(() => { const stop = vi.fn(); stops.push(stop); return stop })
  f.services.subAgent.watchSession.mockImplementation(() => { const stop = vi.fn(); stops.push(stop); return stop })
  const sub = createSubAgents(f.workspace, f.services.subAgent)
  for (let i = 0; i < 10; i++) { sub.open({ parentId: 'a', sessionId: 'child'+i, cwd: '/a', label: 'task' }); sub.close() }
  expect(stops).toHaveLength(20); expect(stops.every(stop => stop.mock.calls.length === 1)).toBe(true)
  const release = sub.retain('last'); sub.dispose(); const changed = vi.fn(); sub.store.subscribe(changed); release()
  expect(changed).not.toHaveBeenCalled(); expect(stops.at(-1)).toHaveBeenCalledTimes(1)
})

it('宿主自主连续轮次与子 Agent 回报按父轮次归并，重复运行通知不打开第二条消费者', async () => {
  const f = await fixture(), wait = deferred<void>(), chat = createChat(f.workspace, f.services.chat)
  cleanup.push(chat.dispose); chat.connect(); chat.setFollowingEnabled(true)
  f.services.chat.followSession.mockImplementation(async function* () {
    yield { type: 'turn-started', turnId: 'a:1', operation: 'turn' }; await wait.promise
    yield { type: 'text-delta', delta: 'before' }; yield { type: 'subagent-started', sessionId: 'child', label: 'work' }
    yield { type: 'subagent-note', subAgentSessionId: 'child', turnId: 'a:1', itemId: 'report', event: 'message', text: 'report' }
    yield { type: 'text-delta', delta: 'after' }; yield { type: 'done', messageId: 'one' }
    yield { type: 'turn-started', turnId: 'a:2', operation: 'turn' }; yield { type: 'text-delta', delta: 'two' }
    yield { type: 'goal-completed', rounds: 2 }; yield { type: 'done', messageId: 'two' }
  })
  // 跟随先读历史再开流；两次运行通知只占住一个消费者
  f.events.running.emit('a'); f.events.running.emit('a'); expect(chat.store.getState().sessions.get('a')?.running).toBe(true)
  await vi.waitFor(() => expect(f.services.chat.followSession).toHaveBeenCalledTimes(1)); f.events.running.emit('a')
  expect(f.services.chat.followSession).toHaveBeenCalledTimes(1)
  expect(f.services.chat.loadHistory.mock.invocationCallOrder[0]).toBeLessThan(f.services.chat.followSession.mock.invocationCallOrder[0])
  wait.resolve(); await vi.waitFor(() => expect(chat.store.getState().sessions.get('a')?.running).toBe(false))
  const messages = f.workspace.messages.get('a')
  // 子 Agent 的回报是这一轮轨迹里的一步，不把父轮次切段
  expect(messages.map(m => m.content)).toEqual(['beforeafter', 'two'])
  expect(messages.map(m => m.turnId)).toEqual(['a:1', 'a:2'])
  expect(messages[0]?.blocks?.some(block => block.type === 'subagentNote' && block.itemId === 'report')).toBe(true)
  expect(messages.at(-1)?.completedGoalRounds).toBe(2); expect(f.workspace.messages.get('b')).toEqual([])
})

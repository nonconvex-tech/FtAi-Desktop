import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import type { Message, SessionWorktree } from '@/types'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => void)[] = []
afterEach(() => { disposers.splice(0).forEach(dispose => dispose()) })
const tree: SessionWorktree = { id: 'tree', path: '/repo/tree', branch: 'task', baseBranch: 'main', projectPath: '/repo', createdAt: 1 }
const message = (id: string, sessionId: string): Message => ({ id, sessionId, role: 'user', content: id, status: 'done', createdAt: 1 })
async function fixture() {
  const f = applicationFixture(), app = createApplication(f.services); await app.ready
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { pinned: true }), hostSession('b'), hostSession('c')], sideChats: [] })
  app.workspace.selectSession('a')
  app.workspace.updateLocal('a', { draft: 'source', draftGoal: true, promptHistory: ['one'] })
  app.workspace.setScrollPosition('a', { top: 120, contentKey: '1:old', savedAt: 1000 })
  app.workspace.bindWorktree('a', tree)
  app.workspace.updateMessages('a', () => [message('old', 'a')])
  f.services.chat.loadHistory.mockImplementation(async session => [message('new', session.id)])
  await app.workspace.flushLocal()
  disposers.push(() => app.dispose())
  return { ...f, app, replace: app.replacements.replace, tasks: f.services.sessionOperations.schedules.transfer }
}

it('先读历史、迁移任务与绑定并落盘，再改面板和归档；消息/滚动/未读不从旧会话搬入', async () => {
  const f = await fixture(), task = deferred<void>(), trace: string[] = []
  f.tasks.mockImplementationOnce(async () => { trace.push('tasks'); await task.promise })
  f.services.session.archive.mockImplementationOnce(async id => {
    trace.push('archive')
    expect(id).toBe('a')
    expect(f.app.workspace.getSession('a')?.worktree).toBeUndefined()
    expect(f.app.workspace.getSession('b')?.worktree).toEqual(tree)
    const saved = f.services.foundation.persistence.set.mock.calls.filter(([key]) => key === 'session:local-state').at(-1)?.[1]
    expect(saved).toMatchObject({ b: { worktree: tree, draft: 'source' } })
  })
  const run = f.replace('a', 'b')
  expect(f.app.workspace.store.getState().operatingSessionIds.has('a')).toBe(true)
  expect(f.replace('a', 'b')).toBe(run)
  await vi.waitFor(() => expect(f.tasks).toHaveBeenCalledExactlyOnceWith('a', 'b'))
  expect(f.app.workspace.store.getState().operatingSessionIds.has('b')).toBe(true)
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('a')?.worktree).toEqual(tree)
  task.resolve(); expect(await run).toBe(true)
  expect(trace).toEqual(['tasks', 'archive'])
  expect(f.services.session.pin).toHaveBeenCalledExactlyOnceWith('b')
  expect(f.app.workspace.getSession('b')).toMatchObject({ pinned: true })
  expect(f.app.workspace.drafts.get('b')).toMatchObject({ draft: 'source', draftGoal: true, promptHistory: ['one'] })
  expect(f.app.workspace.messages.get('b')).toEqual([message('new', 'b')])
  expect(f.app.workspace.scrollPosition('b')).toBeUndefined()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.services.sessionOperations.worktree.remove).not.toHaveBeenCalled()
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.app.replacements.store.getState().sessions.get('a')).toMatchObject({ stage: 'done', running: false })
  expect(await f.replace('a', 'b')).toBe(true)
  expect(f.services.session.archive).toHaveBeenCalledTimes(1)
})

it('任务迁移部分失败不归档、不动绑定/面板；原对重试只补剩余任务，不重新置顶', async () => {
  const f = await fixture(), rows = new Map([['t1', 'a'], ['t2', 'a']])
  f.tasks.mockImplementationOnce(async () => { rows.set('t1', 'b'); throw new Error('second row failed') })
  expect(await f.replace('a', 'b')).toBe(false)
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('a')?.worktree).toEqual(tree)
  expect(f.app.workspace.getSession('a')?.archived).toBeUndefined()
  expect(f.app.workspace.store.getState().operatingSessionIds.size).toBe(0)
  expect(f.app.replacements.store.getState().sessions.get('a')).toMatchObject({ newId: 'b', stage: 'tasks' })
  expect(await f.replace('a', 'c')).toBe(false)
  f.tasks.mockImplementationOnce(async () => { for (const [id, owner] of rows) if (owner === 'a') rows.set(id, 'b') })
  expect(await f.replace('a', 'b')).toBe(true)
  expect([...rows.values()]).toEqual(['b', 'b'])
  expect(f.services.session.pin).toHaveBeenCalledTimes(1)
})

it('读取历史或置顶失败时不迁任务和归档，旧会话本机状态仍可用', async () => {
  const f = await fixture()
  f.services.chat.loadHistory.mockRejectedValueOnce(new Error('history'))
  expect(await f.replace('a', 'b')).toBe(false)
  expect(f.tasks).not.toHaveBeenCalled()
  f.services.session.pin.mockRejectedValueOnce(new Error('pin'))
  expect(await f.replace('a', 'b')).toBe(false)
  expect(f.tasks).not.toHaveBeenCalled()
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('a')).toMatchObject({ worktree: tree })
  expect(f.app.workspace.drafts.get('a')).toMatchObject({ draft: 'source' })
})

it('目标在等待中有新草稿不覆盖；重试使用来源最新草稿，并补迁失败期间新增的任务', async () => {
  const f = await fixture(), task = deferred<void>()
  f.tasks.mockReturnValueOnce(task.promise)
  const run = f.replace('a', 'b'); await vi.waitFor(() => expect(f.tasks).toHaveBeenCalled())
  f.app.composer.setText('b', 'target edit'); f.app.composer.setText('a', 'latest source')
  task.resolve(); expect(await run).toBe(false)
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.app.workspace.drafts.get('b').draft).toBe('target edit')
  f.app.composer.setText('b', '')
  expect(await f.replace('a', 'b')).toBe(true)
  expect(f.tasks).toHaveBeenCalledTimes(2)
  expect(f.app.workspace.drafts.get('b').draft).toBe('latest source')
})

it('本机落盘失败禁止归档；重试不再复制草稿或清理工作树，重新确认任务迁移', async () => {
  const f = await fixture(); let fail = true
  f.services.foundation.persistence.set.mockImplementation(async (key, value) => {
    if (fail && key === 'session:local-state' && (value as Record<string, { worktree?: SessionWorktree }>).b?.worktree) { fail = false; throw new Error('disk') }
  })
  expect(await f.replace('a', 'b')).toBe(false)
  expect(f.services.session.archive).not.toHaveBeenCalled()
  f.app.composer.setText('b', 'new target edit')
  expect(await f.replace('a', 'b')).toBe(true)
  expect(f.app.workspace.drafts.get('b').draft).toBe('new target edit')
  expect(f.tasks).toHaveBeenCalledTimes(2)
  expect(f.services.sessionOperations.worktree.remove).not.toHaveBeenCalled()
})

it('归档失败保留已迁关联和目标；提示重试同一对会话，用户后来选择 C 不被抢回', async () => {
  const f = await fixture(), task = deferred<void>()
  f.tasks.mockReturnValueOnce(task.promise)
  f.services.session.archive.mockRejectedValueOnce(new Error('archive'))
  const run = f.replace('a', 'b'); await vi.waitFor(() => expect(f.tasks).toHaveBeenCalled())
  f.app.workspace.selectSession('c'); task.resolve(); expect(await run).toBe(false)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('c')
  expect(f.app.workspace.getSession('b')?.worktree).toEqual(tree)
  expect(f.app.workspace.getSession('a')?.archived).toBeUndefined()
  const notice = f.app.foundation.notices.store.getState().notice!
  f.app.foundation.notices.runAction(notice.id, 0)
  await vi.waitFor(() => expect(f.app.replacements.store.getState().sessions.get('a')?.stage).toBe('done'))
  expect(f.tasks).toHaveBeenCalledTimes(2)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('c')
})

it('归档失败后旧会话又有新任务，同一对重试补迁新任务，不反向搬走接手方自己的任务', async () => {
  const f = await fixture(), rows = new Map([['first', 'a'], ['target-own', 'b']])
  f.tasks.mockImplementation(async (from, to) => { for (const [id, owner] of rows) if (owner === from) rows.set(id, to) })
  f.services.session.archive.mockRejectedValueOnce(new Error('offline'))
  expect(await f.replace('a', 'b')).toBe(false)
  rows.set('late', 'a')
  expect(await f.replace('a', 'b')).toBe(true)
  expect([...rows.values()]).toEqual(['b', 'b', 'b'])
  expect(f.tasks.mock.calls).toEqual([['a', 'b'], ['a', 'b']])
})

it('子任务转交失败时保留原会话，已转交后归档失败只续做剩余步骤', async () => {
  const f = await fixture()
  const child: Message = { ...message('child', 'b'), role: 'assistant', blocks: [{ type: 'subagent', sessionId: 'child-session' }] }
  f.services.chat.loadHistory.mockResolvedValue([child])
  f.services.chat.transferWork.mockRejectedValueOnce(new Error('not ready')).mockResolvedValueOnce(1).mockRejectedValue(new Error('already transferred'))
  expect(await f.replace('a', 'b')).toBe(false)
  expect(f.app.workspace.getSession('a')).toMatchObject({ worktree: tree, pinned: true })
  expect(f.app.workspace.getSession('a')?.archived).not.toBe(true)
  expect(f.app.workspace.getSession('b')?.pinned).not.toBe(true)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  f.services.session.archive.mockRejectedValueOnce(new Error('offline'))
  expect(await f.replace('a', 'b')).toBe(false)
  expect(f.app.workspace.getSession('b')).toMatchObject({ worktree: tree, pinned: true })
  expect(await f.replace('a', 'b')).toBe(true)
  expect(f.app.workspace.getSession('a')?.archived).toBe(true)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
})

it('远程接替或撤回轮之前没有子任务，均不需要本机工作转交能力', async () => {
  const f = await fixture()
  f.services.chat.transferWork.mockRejectedValue(new Error('local only'))
  expect(await f.replace('a', 'b')).toBe(true)
  const remote = await fixture()
  remote.events.sessions.emit({ ready: true, sessions: [hostSession('a', { device: 'remote' }), hostSession('b', { device: 'remote' })], sideChats: [] })
  remote.services.chat.loadHistory.mockResolvedValue([{ ...message('child', 'b'), role: 'assistant', blocks: [{ type: 'subagent', sessionId: 'child-session' }] }])
  remote.services.chat.transferWork.mockRejectedValue(new Error('local only'))
  expect(await remote.replace('a', 'b')).toBe(true)
  expect(remote.app.workspace.getSession('b')?.device).toBe('remote')
})

it.each([true, false])('接替后已打开的子面板按新归属读取内容，旧缓存不越过接替边界（已转交 %s）', async transferred => {
  const f = await fixture()
  const task = { id: 'child-session', runId: 'run', groupId: 'group', label: 'child', state: 'paused' as const, startedAt: 1, controllable: true }
  const child: Message = { ...message('child', 'b'), role: 'assistant', blocks: [{ type: 'subagent', sessionId: task.id, label: task.label }] }
  f.services.chat.loadHistory.mockResolvedValueOnce([child])
  f.services.chat.transferWork.mockResolvedValue(transferred ? 1 : 0)
  f.services.subAgent.watchWork.mockImplementation((id, receive) => {
    receive({ tasks: id === 'a' || transferred ? [task] : [], jobs: [], paused: false, blocked: false })
    return () => {}
  })
  f.services.subAgent.watchSession.mockImplementation((id, _cwd, handlers, parentId) => {
    handlers.messages([message(`visible-to-${parentId}`, id)])
    return () => {}
  })
  expect(f.app.subAgents.open({ parentId: 'a', sessionId: task.id, cwd: '/repo', label: task.label })).toBe(true)
  expect(f.app.subAgents.store.getState().panel?.messages).toEqual([message('visible-to-a', task.id)])
  expect(await f.replace('a', 'b')).toBe(true)
  expect(f.app.subAgents.store.getState().panel).toMatchObject({ parentId: 'b', historical: !transferred,
    messages: transferred ? [message('visible-to-b', task.id)] : [] })
})

it('目标已有独立 MCP App 时不开始迁移或覆盖资源，运行中的其他会话不受影响', async () => {
  const f = await fixture()
  const item = { type: 'mcpToolCall' as const, id: 'same-call', server: 'maps', tool: 'view', status: 'completed' as const, resourceUri: 'ui://view', arguments: {}, result: { content: [] }, durationMs: 1 }
  f.services.chat.loadHistory.mockResolvedValueOnce([{ ...message('own-tool', 'b'), role: 'assistant', blocks: [{ type: 'tool', item }] }])
  f.app.mcpApps.ensure('a', item); f.app.mcpApps.ensure('b', item)
  const entries = [...f.app.mcpApps.store.getState().entries.values()].map(entry => entry.instanceId)
  expect(await f.replace('a', 'b')).toBe(false)
  expect(f.tasks).not.toHaveBeenCalled()
  expect([...f.app.mcpApps.store.getState().entries.values()].map(entry => entry.instanceId)).toEqual(entries)
  expect(f.app.workspace.getSession('a')?.worktree).toEqual(tree)
})

it('十轮等待目标和销毁都释放目录观察及事务占用，迟到目录不复活旧任务', async () => {
  for (let i = 0; i < 10; i++) {
    const f = await fixture(), run = f.replace('a', 'late')
    f.app.dispose(); const state = f.app.workspace.store.getState()
    expect(await run).toBe(false)
    f.events.sessions.stale[0]?.({ ready: true, sessions: [hostSession('late')], sideChats: [] })
    expect(f.app.workspace.store.getState()).toBe(state)
    expect(f.app.workspace.store.getState().operatingSessionIds.size).toBe(0)
    expect(f.events.sessions.handlers.size).toBe(0)
    expect(f.app.replacements.store.getState().sessions.size).toBe(0)
    expect(f.services.session.archive).not.toHaveBeenCalled()
  }
})

it('早归档目录确认可覆盖迟到错误，不回退到新草稿，也不重复完成通知', async () => {
  const f = await fixture()
  f.services.session.archive.mockImplementationOnce(async () => {
    f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { archived: true }), hostSession('b'), hostSession('c')], sideChats: [] })
    throw new Error('response lost')
  })
  expect(await f.replace('a', 'b')).toBe(true)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.services.sessionOperations.releaseChromeGroup).toHaveBeenCalledExactlyOnceWith('a')
})

it('销毁期间已发出的迁移可完成，随后不再改绑定、归档或重发输入', async () => {
  const f = await fixture(), task = deferred<void>()
  f.tasks.mockReturnValueOnce(task.promise)
  const run = f.replace('a', 'b'); await vi.waitFor(() => expect(f.tasks).toHaveBeenCalled())
  f.app.dispose(); const state = f.app.workspace.store.getState(); task.resolve()
  expect(await run).toBe(false)
  expect(f.app.workspace.store.getState()).toBe(state)
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.app.replacements.store.getState().sessions.size).toBe(0)
})

it('侧聊接替只搬本机状态和归档旧侧聊，不切主会话；不同项目和独立目标拒绝', async () => {
  const f = await fixture()
  f.services.chat.forkSideChat.mockImplementationOnce(async () => {
    f.events.sessions.emit({ ready: true, sessions: [], sideChats: [hostSession('side1'), hostSession('side2')] }); return 'side1'
  })
  expect(await f.app.sideChats.open('c')).toBe(true)
  f.app.workspace.updateLocal('side1', { draft: 'side' }); f.app.workspace.selectSession('c')
  expect(await f.replace('side1', 'side2')).toBe(true)
  expect(f.app.workspace.drafts.get('side2').draft).toBe('side')
  expect(f.app.workspace.store.getState().currentSessionId).toBe('c')
  expect(f.services.session.pin).not.toHaveBeenCalled()
  expect(await f.replace('a', 'side2')).toBe(false)
  expect(await f.replace('a', 'a')).toBe(false)
  f.app.workspace.updateLocal('b', { worktree: tree })
  expect(await f.replace('a', 'b')).toBe(false)
})

import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import type { Message, SessionWorktree } from '@/types'
import type { BrowserTab } from '@/stores/react/browser'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => void)[] = []
afterEach(() => { disposers.splice(0).forEach(dispose => dispose()); vi.useRealTimers(); vi.unstubAllGlobals() })
const tree: SessionWorktree = { id: 'tree', path: '/repo/tree', branch: 'task', baseBranch: 'main', projectPath: '/repo', createdAt: 1 }
const message = (id: string, sessionId: string): Message => ({ id, sessionId, role: 'user', content: id, status: 'done', createdAt: 1 })
async function fixture() {
  const f = applicationFixture(), app = createApplication(f.services); await app.ready
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { pinned: true }), hostSession('b'), hostSession('c')], sideChats: [] })
  app.workspace.selectSession('a')
  app.workspace.updateLocal('a', { draft: 'source', draftGoal: true, promptHistory: ['one'] })
  app.workspace.setScrollTop('a', 120)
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
  expect(f.app.workspace.scrollTop('b')).toBeUndefined()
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

it('入口拒绝都给提示：旧会话别的前提不满足用通用文案，被别的操作占着也一样；应用退出途中不提示', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t, notice = () => f.app.foundation.notices.store.getState().notice
  const handoff = { ...tree, handoff: { kind: 'detached' } } as unknown as SessionWorktree
  f.app.workspace.bindWorktree('a', handoff)
  expect(await f.replace('a', 'b')).toBe(false)
  expect(notice()?.message).toBe(t('chatWorkspace.replacementUnavailable'))
  f.app.foundation.notices.dismissNotice()
  f.app.workspace.bindWorktree('a', tree)
  expect(f.app.workspace.getSession('a')?.worktree?.handoff).toBeUndefined()
  const release = f.app.workspace.acquireOperation('a')!
  expect(await f.replace('a', 'b')).toBe(false)
  expect(notice()?.message).toBe(t('chatWorkspace.replacementUnavailable'))
  release()
  expect(f.tasks).not.toHaveBeenCalled()
  f.app.foundation.notices.dismissNotice()
  const replace = f.replace, shown = vi.spyOn(f.app.foundation.notices, 'showNotice')
  f.app.dispose()
  expect(await replace('a', 'b')).toBe(false)
  expect(shown).not.toHaveBeenCalled()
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

it('父面板改绑只保留新历史仍有的子 Agent，内容订阅不重建', async () => {
  const f = await fixture(), release = vi.fn()
  const child: Message = { ...message('child', 'b'), role: 'assistant', blocks: [{ type: 'subagent', sessionId: 'child-session', label: 'child' }] }
  f.services.chat.loadHistory.mockResolvedValueOnce([child])
  f.services.subAgent.watchSession.mockReturnValueOnce(release)
  expect(f.app.subAgents.open({ parentId: 'a', sessionId: 'child-session', cwd: '/repo', label: 'child' })).toBe(true)
  expect(await f.replace('a', 'b')).toBe(true)
  expect(f.app.subAgents.store.getState().panel?.parentId).toBe('b')
  expect(f.services.subAgent.watchSession).toHaveBeenCalledTimes(1)
  expect(release).not.toHaveBeenCalled()
  f.app.subAgents.close(); expect(release).toHaveBeenCalledTimes(1)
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

it('等待目录持有来源占用，目标到齐后完成；超时和销毁撤掉等待及占用', async () => {
  const f = await fixture(), run = f.replace('a', 'late')
  expect(f.app.workspace.store.getState().operatingSessionIds.has('a')).toBe(true)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('late')], sideChats: [] })
  expect(await run).toBe(true)
  vi.useFakeTimers()
  const missing = f.replace('c', 'missing'); await vi.advanceTimersByTimeAsync(10_000)
  expect(await missing).toBe(false)
  const waiting = f.replace('c', 'missing'); f.app.dispose()
  expect(await waiting).toBe(false)
  expect(f.app.workspace.store.getState().operatingSessionIds.size).toBe(0)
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

it('实际应用接线迁移浏览器与文件面板归属，稳定标签保留，旧会话归档不关新标签', async () => {
  const f = await fixture(), tab: BrowserTab = { id: 'tab', sessionId: 'a', url: 'about:blank', title: 'proof', openedBy: 'agent', turnId: 'a:1', generation: 0, timedOut: false }
  // 内置浏览器不再为「没有 window」的环境开分支，往它的 store 里放标签后它要按窗口大小算落点。
  // 这个文件的其余用例依赖 node 环境（整文件换 jsdom 时有失败，与本改动无关），所以只在这里补一个最小的 window；要在建好应用之后补，应用初始化时看到 window 会走另一条路。
  vi.stubGlobal('window', { innerWidth: 1440, innerHeight: 900 })
  f.app.browserRuntime.store.setState({ tabs: new Map([['tab', tab]]), active: new Map([['a', 'tab']]), panels: new Set(['a']) })
  const read = deferred<Awaited<ReturnType<typeof f.services.content.files.read>>>()
  f.services.content.files.read.mockReturnValueOnce(read.promise)
  const preview = f.app.content.previewFile('/tmp/proof.txt', 'a')
  expect(await f.replace('a', 'b')).toBe(true)
  expect(f.app.browserRuntime.store.getState().tabs.get('tab')).toMatchObject({ sessionId: 'b', turnId: undefined, generation: 0 })
  expect(f.app.browserRuntime.store.getState().active.get('b')).toBe('tab')
  expect(f.app.browserRuntime.store.getState().panels.has('b')).toBe(true)
  read.resolve({ exists: true, isDirectory: false, isFile: true, text: 'proof', base64: null, mimeType: null, tooLarge: false, sizeBytes: 5 }); await preview
  expect(f.app.content.store.getState().preview).toMatchObject({ kind: 'file', sessionId: 'b' })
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

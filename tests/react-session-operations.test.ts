import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import type { ScheduleCatalogEntry } from '@/services/schedule.service'
import type { SessionWorktree } from '@/types'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => void)[] = []
afterEach(() => { disposers.splice(0).forEach(dispose => dispose()) })
const tree: SessionWorktree = { id: 'tree', path: '/repo/tree', projectPath: '/repo', branch: 'task', baseBranch: 'main', createdAt: 1 }
async function fixture() {
  const f = applicationFixture(), app = createApplication(f.services)
  await app.ready
  f.events.projects.emit({ ready: true, projects: [{ id: 'repo', name: 'Repo', folderPath: '/repo', createdAt: 1, updatedAt: 1 }] })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { title: 'A', projectId: 'repo', pinned: true }), hostSession('b', { title: 'B' })], sideChats: [] })
  app.workspace.selectSession('a')
  const worktree = f.services.sessionOperations.worktree
  worktree.snapshotState.mockResolvedValue({ status: 'available', snapshotRef: null, snapshotCommit: null, issue: null })
  worktree.snapshot.mockResolvedValue({ worktreeId: 'tree', snapshotRef: 'ref', snapshotCommit: 'snapshot', headCommit: 'head', hasChanges: true })
  disposers.push(() => app.dispose())
  return { ...f, app, ops: app.sessionOperations, worktree }
}

it('重命名和置顶按宿主确认生效，同会话同步防重，不阻塞 B；失败不改原值', async () => {
  const f = await fixture(), rename = deferred<void>()
  f.services.session.rename.mockReturnValueOnce(rename.promise)
  const one = f.ops.rename('a', ' New A ')
  expect(f.app.workspace.getSession('a')?.title).toBe('A')
  expect(await f.ops.setPinned('a', false)).toBe(false)
  expect(await f.ops.rename('b', 'New B')).toBe(true)
  rename.resolve(); expect(await one).toBe(true)
  expect(f.services.session.rename).toHaveBeenCalledWith('a', 'New A')
  expect(f.app.workspace.getSession('a')?.title).toBe('New A')
  f.services.session.unpin.mockRejectedValueOnce(new Error('denied'))
  expect(await f.ops.setPinned('a', false)).toBe(false)
  expect(f.app.workspace.getSession('a')?.pinned).toBe(true)
  expect(f.ops.store.getState().pending.size).toBe(0)
  expect(await f.ops.rename('a', ' ')).toBe(false)
})

it('新对话重命名仅改本机，归档和置顶拒绝草稿、侧聊、交接及运行中目标', async () => {
  const f = await fixture()
  f.app.workspace.newChat('repo'); const id = f.app.workspace.store.getState().currentSessionId!
  expect(await f.ops.rename(id, 'Draft')).toBe(true)
  expect(f.services.session.rename).not.toHaveBeenCalled()
  expect(await f.ops.archive(id)).toBe(false)
  expect(await f.ops.setPinned(id, true)).toBe(false)
  f.app.chat.store.setState(state => ({ sessions: new Map(state.sessions).set('a', { ...state.sessions.get('a')!, running: true }) }))
  expect(await f.ops.archive('a')).toBe(false)
  f.app.workspace.applyCatalog({ ready: true, sessions: [], sideChats: [hostSession('side')] })
  expect(await f.ops.rename('side', 'Side')).toBe(false)
  expect(f.services.session.archive).not.toHaveBeenCalled()
})

it('归档早推送进入同项目新对话，迟到回包不抢走后来选中的 B；失败留原会话', async () => {
  const f = await fixture(), archive = deferred<void>()
  f.services.session.archive.mockImplementationOnce(async () => {
    f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { archived: true, projectId: 'repo' }), hostSession('b')], sideChats: [] })
    await archive.promise
  })
  const op = f.ops.archive('a'); await vi.waitFor(() => expect(f.services.session.archive).toHaveBeenCalled())
  const draft = f.app.workspace.getSession(f.app.workspace.store.getState().currentSessionId)
  expect(draft).toMatchObject({ pending: true, projectId: 'repo' })
  f.app.workspace.selectSession('b'); archive.resolve(); expect(await op).toBe(true)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
  f.services.session.archive.mockRejectedValueOnce(new Error('failed'))
  expect(await f.ops.archive('b')).toBe(false)
  expect(f.app.workspace.getSession('b')?.archived).toBeUndefined()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
})

it('撤销窗口不清工作树或 Agent 标签；成功撤销恢复置顶，失败保留可恢复会话', async () => {
  const f = await fixture()
  f.app.workspace.bindWorktree('a', tree)
  expect(await f.ops.archive('a')).toBe(true)
  expect(f.worktree.snapshot).not.toHaveBeenCalled()
  expect(f.services.sessionOperations.releaseChromeGroup).not.toHaveBeenCalled()
  expect(await f.ops.restore('a', true)).toBe(true)
  expect(f.services.session.pin).toHaveBeenCalledExactlyOnceWith('a')
  f.app.foundation.notices.store.getState().notices[0]!.dismiss()
  await Promise.resolve()
  expect(f.worktree.remove).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('a')).toMatchObject({ pinned: true, worktree: tree })
  expect(await f.ops.archive('b')).toBe(true)
  f.services.session.unarchive.mockRejectedValueOnce(new Error('offline'))
  expect(await f.ops.restore('b', true)).toBe(false)
  expect(f.app.workspace.getSession('b')?.archived).toBe(true)
  expect(await f.ops.restore('b')).toBe(true)
  expect(f.services.session.pin).toHaveBeenCalledTimes(1)
})

it('归档必须先核验未结束任务并确认，目录失败不归档；确认时重新读取', async () => {
  const f = await fixture()
  f.services.sessionOperations.schedules.catalog.mockResolvedValue([{ sessionId: 'a', status: 'active' }, { sessionId: 'a', status: 'paused' }, { sessionId: 'a', status: 'inactive' }] as ScheduleCatalogEntry[])
  expect(await f.ops.archive('a')).toBe(false)
  expect(f.ops.store.getState().archivePrompt).toEqual({ sessionId: 'a', count: 2 })
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(await f.ops.archive('a', true)).toBe(true)
  expect(f.services.sessionOperations.schedules.catalog).toHaveBeenCalledTimes(2)
  f.services.sessionOperations.schedules.catalog.mockRejectedValueOnce(new Error('offline'))
  expect(await f.ops.archive('b')).toBe(false)
  expect(f.services.session.archive).toHaveBeenCalledTimes(1)
})

it('撤销到期才快照、先持久化恢复锚点再删除；普通恢复不恢复目录和置顶', async () => {
  const f = await fixture(), persisted = deferred<void>()
  f.app.workspace.bindWorktree('a', tree); await f.app.workspace.flushLocal()
  expect(await f.ops.archive('a')).toBe(true)
  const trace: string[] = []
  f.worktree.snapshot.mockImplementationOnce(async () => { trace.push('snapshot'); return { worktreeId: 'tree', snapshotRef: 'ref', headCommit: 'head', snapshotCommit: 'snapshot', hasChanges: true } })
  f.services.foundation.persistence.set.mockImplementation(async (key, data) => { if (key === 'session:local-state' && (data as Record<string, { worktree?: SessionWorktree }>).a?.worktree?.cleanupSnapshot) { trace.push('persist'); await persisted.promise } })
  f.worktree.remove.mockImplementationOnce(async () => { trace.push('remove') })
  f.app.foundation.notices.store.getState().notices[0]!.dismiss()
  await vi.waitFor(() => expect(trace).toContain('persist'))
  expect(trace).toEqual(['snapshot', 'persist'])
  expect(await f.ops.restore('a')).toBe(false)
  persisted.resolve()
  await vi.waitFor(() => expect(trace).toContain('remove'))
  await vi.waitFor(() => expect(f.ops.store.getState().pending.size).toBe(0))
  expect(await f.ops.restore('a')).toBe(true)
  expect(f.app.workspace.getSession('a')?.worktree?.cleanupSnapshot).toMatchObject({ headCommit: 'head' })
  expect(f.services.sending.worktree.restore).not.toHaveBeenCalled()
  expect(f.services.session.pin).not.toHaveBeenCalled()
})

it('恢复信息落盘失败禁止删除；删除失败撤回锚点，可重试；共享活跃绑定不删', async () => {
  const f = await fixture()
  f.app.workspace.bindWorktree('a', tree); await f.app.workspace.flushLocal(); await f.ops.archive('a')
  let fail = true
  f.services.foundation.persistence.set.mockImplementation(async (key, value) => {
    if (fail && key === 'session:local-state' && (value as Record<string, { worktree?: SessionWorktree }>).a?.worktree?.cleanupSnapshot) { fail = false; throw new Error('disk') }
  })
  expect(await f.ops.cleanup('a')).toBe(false)
  expect(f.worktree.remove).not.toHaveBeenCalled()
  f.worktree.remove.mockRejectedValueOnce(new Error('git'))
  expect(await f.ops.cleanup('a')).toBe(false)
  expect(f.app.workspace.getSession('a')?.worktree?.cleanupSnapshot).toBeUndefined()
  expect(await f.ops.cleanup('a')).toBe(true)
  expect(f.worktree.remove).toHaveBeenCalledTimes(2)
  await f.ops.archive('b'); f.app.workspace.bindWorktree('b', tree)
  await f.ops.restore('a')
  expect(await f.ops.cleanup('b')).toBe(true)
  expect(f.worktree.remove).toHaveBeenCalledTimes(2)
})

it('会话事务占用期间所有发送入口拒绝，B 可独立操作；销毁不启动窗口清理且拒绝迟到回写', async () => {
  const f = await fixture(), rename = deferred<void>()
  f.services.session.rename.mockReturnValueOnce(rename.promise)
  const op = f.ops.rename('a', 'late')
  expect(f.app.workspace.store.getState().operatingSessionIds.has('a')).toBe(true)
  expect(f.app.sending.canCompact('a')).toBe(false)
  expect(await f.app.sending.submit('a', { content: 'app' })).toBe(false)
  expect(await f.ops.setPinned('b', true)).toBe(true)
  f.app.dispose(); const state = f.app.workspace.store.getState()
  rename.resolve(); expect(await op).toBe(false)
  expect(f.app.workspace.store.getState()).toBe(state)
  expect(f.app.workspace.getSession('a')?.title).toBe('A')
  expect(f.ops.store.getState().pending.size).toBe(0)
  expect(f.services.sessionOperations.releaseChromeGroup).not.toHaveBeenCalled()
})

it('销毁时不消费撤销窗口，已在等待快照的清理也不再删除', async () => {
  const f = await fixture(), snapshot = deferred<Awaited<ReturnType<typeof f.worktree.snapshot>>>()
  f.app.workspace.bindWorktree('a', tree); await f.ops.archive('a')
  f.worktree.snapshot.mockReturnValueOnce(snapshot.promise)
  const cleanup = f.ops.cleanup('a'); await vi.waitFor(() => expect(f.worktree.snapshot).toHaveBeenCalled())
  f.app.dispose(); snapshot.resolve({ worktreeId: 'tree', snapshotRef: 'ref', headCommit: 'head', snapshotCommit: 'snapshot', hasChanges: true })
  await cleanup
  expect(f.worktree.remove).not.toHaveBeenCalled()
})

it('十轮挂载、归档窗口与销毁不累积资源，退出不消费窗口', async () => {
  for (let i = 0; i < 10; i++) {
    const f = await fixture(); await f.ops.archive('a'); f.app.dispose()
    expect(f.ops.store.getState().pending.size).toBe(0)
    expect(f.ops.store.getState().archivePrompt).toBeNull()
    expect(f.app.workspace.store.getState().operatingSessionIds.size).toBe(0)
    expect(f.services.sessionOperations.releaseChromeGroup).not.toHaveBeenCalled()
    expect(f.worktree.remove).not.toHaveBeenCalled()
  }
})

it('永久删除可作用于未归档与已归档会话：先确认、独享工作树直接删除不留快照、共享工作树保留', async () => {
  const f = await fixture()
  f.app.workspace.bindWorktree('a', tree)
  f.services.sessionOperations.schedules.catalog.mockResolvedValue([
    { sessionId: 'a', status: 'active' } as ScheduleCatalogEntry,
  ])

  expect(await f.ops.requestDelete('a')).toBe(true)
  expect(f.ops.store.getState().deletePrompt).toEqual({
    sessionId: 'a',
    running: false,
    taskCount: 1,
    hasUnsharedWorktree: true,
  })
  expect(f.services.session.delete).not.toHaveBeenCalled()

  expect(await f.ops.confirmDeletePrompt()).toBe(true)
  expect(f.services.session.delete).toHaveBeenCalledExactlyOnceWith('a')
  expect(f.app.workspace.getSession('a')).toBeNull()
  expect(f.ops.store.getState().deletePrompt).toBeNull()
  expect(f.worktree.snapshot).not.toHaveBeenCalled()
  expect(f.worktree.remove).toHaveBeenCalledTimes(1)
  expect(f.services.sessionOperations.releaseChromeGroup).toHaveBeenCalledWith('a')

  // 归档后的会话也允许永久删除，且与其他会话共享同一工作树时不删除工作树
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('b', { archived: true }), hostSession('c')],
    sideChats: [],
  })
  f.app.workspace.bindWorktree('b', tree)
  f.app.workspace.bindWorktree('c', tree)
  expect(await f.ops.requestDelete('b')).toBe(true)
  expect(f.ops.store.getState().deletePrompt?.hasUnsharedWorktree).toBe(false)
  expect(await f.ops.confirmDeletePrompt()).toBe(true)
  expect(f.app.workspace.getSession('b')).toBeNull()
  expect(f.worktree.remove).toHaveBeenCalledTimes(1)
})

it('宿主目录移除某会话时工作区同步清理该会话、消息、侧聊标签与外围资源（不重复发 archive）', async () => {
  const f = await fixture()
  f.services.chat.forkSideChat.mockImplementationOnce(async () => {
    f.events.sessions.emit({
      ready: true,
      sessions: [hostSession('a', { title: 'A', projectId: 'repo', pinned: true }), hostSession('b', { title: 'B' })],
      sideChats: [hostSession('side-b')],
    })
    return 'side-b'
  })
  expect(await f.app.sideChats.open('b')).toBe(true)
  expect(f.app.sideChats.tabsFor('b')).toHaveLength(1)
  f.app.workspace.updateMessages('b', () => [{ id: 'm1', sessionId: 'b', role: 'user', content: 'hi', status: 'done', createdAt: 1 }])
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { title: 'A', projectId: 'repo', pinned: true })], sideChats: [], removedSessionIds: ['b'] })
  expect(f.app.workspace.getSession('b')).toBeNull()
  expect(f.app.workspace.messages.get('b')).toEqual([])
  expect(f.app.sideChats.tabsFor('b')).toHaveLength(0)
  expect(f.services.sessionOperations.releaseChromeGroup).toHaveBeenCalledWith('b')
  expect(f.services.session.archive).not.toHaveBeenCalled()
})

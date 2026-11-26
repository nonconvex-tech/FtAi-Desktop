import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import type { ScheduleCatalogEntry } from '@/services/schedule.service'
import type { SessionWorktree } from '@/types'
import type { BrowserTab } from '@/stores/react/browser'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => void)[] = []
afterEach(() => { disposers.splice(0).forEach(dispose => dispose()); vi.useRealTimers(); vi.unstubAllGlobals() })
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
  f.app.foundation.notices.dismissNotice()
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

it('归档提示可撤销，也可去设置查看已归档对话', async () => {
  const f = await fixture()
  expect(await f.ops.archive('b')).toBe(true)
  const notice = f.app.foundation.notices.store.getState().notice!
  expect(notice.messageKey).toBe('sidebar.archiveToast.message')
  expect(notice.actions?.map(action => action.label)).toEqual([f.app.foundation.messages.t('sidebar.archiveToast.undo'), f.app.foundation.messages.t('sidebar.archiveToast.settings')])
  const revision = f.ops.store.getState().revealArchivedRevision
  notice.actions![1]!.onClick()
  expect(f.ops.store.getState().revealArchivedRevision).toBe(revision + 1)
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
  f.app.foundation.notices.dismissNotice()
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

it('确认前保留全部浏览器标签，确认后仅关闭 Agent 标签及 Chrome 分组', async () => {
  const f = await fixture()
  // 内置浏览器不再为「没有 window」的环境开分支，往它的 store 里放标签后它要按窗口大小算落点。
  // 这个文件的其余用例依赖 node 环境（整文件换 jsdom 时有失败，与本改动无关），所以只在这里补一个最小的 window；要在建好应用之后补，应用初始化时看到 window 会走另一条路。
  vi.stubGlobal('window', { innerWidth: 1440, innerHeight: 900 })
  const tab = (id: string, openedBy: BrowserTab['openedBy']): BrowserTab => ({ id, sessionId: 'a', url: 'about:blank', title: id, openedBy, generation: 0, timedOut: false })
  f.app.browserRuntime.store.setState({ tabs: new Map([['agent', tab('agent', 'agent')], ['user', tab('user', 'user')]]) })
  await f.ops.archive('a')
  expect([...f.app.browserRuntime.store.getState().tabs.keys()]).toEqual(['agent', 'user'])
  expect(await f.ops.cleanup('a')).toBe(true)
  expect([...f.app.browserRuntime.store.getState().tabs.keys()]).toEqual(['user'])
  expect(f.services.sessionOperations.releaseChromeGroup).toHaveBeenCalledExactlyOnceWith('a')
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

it('六秒到期仅清理一次；缺少可靠快照及清理中外部恢复均禁止删除', async () => {
  const f = await fixture(); vi.useFakeTimers()
  await f.ops.archive('a')
  await vi.advanceTimersByTimeAsync(5999)
  expect(f.services.sessionOperations.releaseChromeGroup).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(f.services.sessionOperations.releaseChromeGroup).toHaveBeenCalledExactlyOnceWith('a')
  vi.useRealTimers()
  f.app.workspace.bindWorktree('b', tree); await f.ops.archive('b')
  // 先交出宿主已归档的权威投影，之后另一窗口的恢复才构成一次真实字段变化。
  f.events.sessions.emit({ ready: true, sessions: [hostSession('b', { archived: true })], sideChats: [] })
  for (const status of ['gone', 'unavailable', 'restorable'] as const) {
    f.worktree.snapshotState.mockResolvedValueOnce({ status, snapshotRef: null, snapshotCommit: null, issue: null })
    expect(await f.ops.cleanup('b')).toBe(false)
  }
  expect(f.worktree.remove).not.toHaveBeenCalled()
  const snapshot = deferred<Awaited<ReturnType<typeof f.worktree.snapshot>>>()
  f.worktree.snapshot.mockReturnValueOnce(snapshot.promise)
  const cleanup = f.ops.cleanup('b'); await vi.waitFor(() => expect(f.worktree.snapshot).toHaveBeenCalled())
  f.events.sessions.emit({ ready: true, sessions: [hostSession('b', { archived: false })], sideChats: [] })
  snapshot.resolve({ worktreeId: 'tree', snapshotRef: 'ref', headCommit: 'head', snapshotCommit: 'snapshot', hasChanges: false })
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

import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createWorktreeLaunch } from '@/stores/react/worktree-launch'
import { GitCheckoutBlockedError } from '@/services/git.service'
import { applicationFixture, deferred } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => void)[] = []
afterEach(() => {
  disposers.splice(0).reverse().forEach((dispose) => dispose())
  vi.useRealTimers()
})
const project = (id: string, folderPath: string) => ({ id, name: id, folderPath, createdAt: 1, updatedAt: 1 })
const options = (currentBranch: string, localBranches = ['main', 'dev']) => ({ currentBranch, localBranches, commits: [] })

async function fixture() {
  const f = applicationFixture(),
    app = createApplication(f.services)
  await app.ready
  f.events.projects.emit({ ready: true, projects: [project('repo', '/repo'), project('other', '/other')] })
  f.events.sessions.emit({ ready: true, sessions: [], sideChats: [] })
  app.chatNavigation.newChat('repo')
  const draft = app.workspace.store.getState().currentSessionId!
  const git = {
    probe: vi.fn(async (cwd: string) => ({ available: cwd === '/repo', reason: null, reasonCode: null, repoRoot: cwd, watchPaths: [] })),
    status: vi.fn(async () => ({ branch: 'main', changes: [{ path: 'a.ts' }] })),
    comparisonOptions: vi.fn(async () => options('main')),
    checkout: vi.fn(async () => ({ message: '' })),
    createBranch: vi.fn(async () => ({ message: '' }))
  }
  const launch = createWorktreeLaunch(app, git as never)
  disposers.push(() => {
    launch.dispose()
    app.dispose()
  })
  const plan = () => app.workspace.store.getState().sessions.get(draft)?.worktreePlan
  return { f, app, draft, git, launch, plan }
}

it('git 项目才可用；模式与基准只写草稿意向，工作树模式选分支不切本地 checkout', async () => {
  const { draft, git, launch, plan } = await fixture()
  const release = launch.track(draft)
  await vi.waitFor(() => expect(launch.store.getState().available).toBe(true))
  expect(launch.store.getState()).toMatchObject({ options: options('main'), uncommitted: 1 })
  launch.setWorktree()
  expect(plan()).toEqual({ baseBranch: 'main', fromLocalState: true })
  await launch.selectBranch('dev')
  expect(plan()).toEqual({ baseBranch: 'dev', fromLocalState: false })
  expect(git.checkout).not.toHaveBeenCalled()
  launch.selectLocalState()
  expect(plan()).toEqual({ baseBranch: 'main', fromLocalState: true })
  // 外部切了分支：「本地文件状态」基准跟随新的当前分支。
  git.comparisonOptions.mockResolvedValueOnce(options('dev'))
  launch.refresh()
  await vi.waitFor(() => expect(plan()).toEqual({ baseBranch: 'dev', fromLocalState: true }))
  launch.setLocal()
  expect(plan()).toBeUndefined()
  release()
  expect(launch.store.getState().available).toBe(false)
})

it('本地模式即时切分支；被未提交改动阻塞时弹窗列文件，其他错误走主界面提示', async () => {
  const { app, draft, git, launch } = await fixture()
  launch.track(draft)
  await vi.waitFor(() => expect(launch.store.getState().available).toBe(true))
  await launch.selectBranch('main')
  expect(git.checkout).not.toHaveBeenCalled()
  git.comparisonOptions.mockResolvedValueOnce(options('dev'))
  await launch.selectBranch('dev')
  expect(git.checkout).toHaveBeenCalledWith('/repo', 'dev')
  expect(launch.store.getState().options?.currentBranch).toBe('dev')
  const files = [{ path: 'a.ts', additions: 2, deletions: 1 }]
  git.checkout.mockRejectedValueOnce(new GitCheckoutBlockedError(files))
  await launch.selectBranch('main')
  expect(launch.store.getState()).toMatchObject({ blockedOpen: true, blockedFiles: files, switching: false })
  launch.closeBlocked()
  expect(launch.store.getState().blockedOpen).toBe(false)
  git.checkout.mockRejectedValueOnce(new Error('already checked out'))
  await launch.selectBranch('main')
  expect(app.foundation.notices.store.getState().notice).toMatchObject({ type: 'error', message: 'already checked out' })
})

it('新建分支失败回填弹窗错误并保持打开，成功后关闭并刷新；没有提交的仓库不能选工作树', async () => {
  const { draft, git, launch, plan } = await fixture()
  git.comparisonOptions.mockResolvedValue(options('main', []))
  launch.track(draft)
  await vi.waitFor(() => expect(launch.store.getState().available).toBe(true))
  expect(launch.canUseWorktree()).toBe(false)
  launch.setWorktree()
  expect(plan()).toBeUndefined()
  launch.openCreate()
  const revision = launch.store.getState().createRevision
  git.createBranch.mockRejectedValueOnce(new Error('exists'))
  await launch.createBranch('dev')
  expect(launch.store.getState()).toMatchObject({ createOpen: true, createError: 'exists', createPending: false })
  const calls = git.comparisonOptions.mock.calls.length
  await launch.createBranch('feature')
  expect(git.createBranch).toHaveBeenLastCalledWith('/repo', 'feature')
  expect(launch.store.getState().createOpen).toBe(false)
  await vi.waitFor(() => expect(git.comparisonOptions.mock.calls.length).toBeGreaterThan(calls))
  launch.openCreate()
  expect(launch.store.getState()).toMatchObject({ createOpen: true, createError: '', createRevision: revision + 1 })
})

it('换项目时丢弃旧仓库的迟到结果；非 git 项目不显示，可用性按文件夹缓存', async () => {
  const { app, draft, git, launch } = await fixture()
  const slow = deferred<ReturnType<typeof options>>()
  git.comparisonOptions.mockReturnValueOnce(slow.promise)
  launch.track(draft)
  await vi.waitFor(() => expect(git.comparisonOptions).toHaveBeenCalledTimes(1))
  app.workspace.setPendingProject(draft, 'other')
  slow.resolve(options('stale'))
  await vi.waitFor(() => expect(git.probe).toHaveBeenCalledWith('/other'))
  expect(launch.store.getState()).toMatchObject({ available: false, options: null })
  app.workspace.setPendingProject(draft, 'repo')
  await vi.waitFor(() => expect(launch.store.getState().available).toBe(true))
  expect(launch.store.getState().options?.currentBranch).toBe('main')
  expect(git.probe.mock.calls.filter(([cwd]) => cwd === '/repo')).toHaveLength(1)
})

it('可用后每 5 秒轮询一次，释放后停止', async () => {
  vi.useFakeTimers()
  const { draft, git, launch } = await fixture()
  const release = launch.track(draft)
  await vi.waitFor(() => expect(launch.store.getState().available).toBe(true))
  const calls = git.comparisonOptions.mock.calls.length
  await vi.advanceTimersByTimeAsync(5000)
  expect(git.comparisonOptions.mock.calls.length).toBe(calls + 1)
  release()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(git.comparisonOptions.mock.calls.length).toBe(calls + 1)
})

import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import type { SidebarServices } from '@/stores/react/sidebar'
import { layoutPreferencesService } from '@/services/layout-preferences.service'
import { ProjectNameConflictError } from '@/services/project.service'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'
import { foundationBrowser, flushFoundation } from './helpers/foundation-browser'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => void)[] = []
afterEach(() => {
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose())
  vi.unstubAllGlobals()
})
const project = (id: string) => ({
  id,
  name: id,
  folderPath: `/tmp/${id}`,
  createdAt: 1,
  updatedAt: 1
})
async function fixture() {
  const browser = foundationBrowser(),
    f = applicationFixture(),
    app = createApplication(f.services)
  await app.ready
  f.events.projects.emit({ ready: true, projects: [project('repo')] })
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('a', { projectId: 'repo' }), hostSession('b')],
    sideChats: []
  })
  app.workspace.selectSession('a')
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app)
  features.start()
  const changed = new Set<() => void>()
  const ports = {
    project: {
      create: vi.fn(async () => project('new')),
      rename: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      reorder: vi.fn(async () => {})
    },
    files: { createProjectDir: vi.fn(async () => ({ name: 'new', path: '/tmp/new' })) },
    homeDirectory: vi.fn(async () => '/tmp'),
    chooseDirectory: vi.fn(async () => '/tmp/new'),
    reveal: vi.fn(async () => {}),
    schedules: {
      catalog: vi.fn(async () => []),
      onChanged: (fn: () => void) => {
        changed.add(fn)
        return () => changed.delete(fn)
      }
    },
    git: { status: vi.fn(), probe: vi.fn(), comparisonOptions: vi.fn(), checkout: vi.fn(), createBranch: vi.fn() }
  } satisfies SidebarServices
  const shell = createShell(app, features, async () => {}, {
    sidebar: ports,
    layoutPreferences: layoutPreferencesService
  })
  disposers.push(() => {
    shell.dispose()
    features.dispose()
    registry.dispose()
    app.dispose()
    expect(changed.size).toBe(0)
  })
  await flushFoundation()
  return { ...f, browser, app, registry, features, shell, ports, sidebar: shell.sidebar }
}

it('历史去重，返回后新导航丢前进分支；设置退出跨内部位置而保留前进入口', async () => {
  const f = await fixture(),
    h = f.shell.history
  expect(h.store.getState().entries).toEqual([{ kind: 'chat', sessionId: 'a' }])
  f.app.chatNavigation.openSession('b')
  h.flush()
  f.app.chatNavigation.openSession('b')
  h.flush()
  expect(h.store.getState().entries).toHaveLength(2)
  f.shell.openSettings()
  h.flush()
  f.shell.closeSettings()
  h.flush()
  expect(h.store.getState().index).toBe(1)
  expect(h.store.getState().canGoForward).toBe(true)
  h.forward()
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  h.back()
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  h.back()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  f.app.chatNavigation.newChat()
  h.flush()
  expect(h.store.getState().canGoForward).toBe(false)
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
})

it('归档、功能撤销后历史跳过失效目标；恢复只定位，不重发、不停止后台', async () => {
  const f = await fixture(),
    h = f.shell.history,
    Icon = () => null
  const remove = f.registry.register({
    id: 'proof',
    name: () => '',
    description: () => '',
    view: {
      component: Icon,
      rail: { label: () => '', icon: Icon, activeIcon: Icon, order: 1 },
      toolbar: { title: () => '' }
    }
  })
  f.shell.openView('proof')
  h.flush()
  f.app.chatNavigation.openSession('b')
  h.flush()
  remove()
  h.flush()
  h.back()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  f.app.workspace.applyMetadata('b', { archived: true })
  h.flush()
  expect(h.store.getState().canGoForward).toBe(false)
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.services.chat.stop).toBeUndefined()
})

it('快速切换后迟到项目创建只登记项目，不抢回 B；草稿项目选择不改已存在会话', async () => {
  const f = await fixture(),
    creation = deferred<ReturnType<typeof project>>()
  f.ports.project.create.mockReturnValueOnce(creation.promise)
  f.sidebar.openCreate()
  const operation = f.sidebar.confirmName('new')
  await vi.waitFor(() => expect(f.ports.project.create).toHaveBeenCalled())
  f.app.chatNavigation.openSession('b')
  creation.resolve(project('new'))
  expect(await operation).toBe(true)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.app.workspace.setPendingProject('a', 'new')).toBe(false)
  f.sidebar.newChat(null)
  const draft = f.app.workspace.store.getState().currentSessionId!
  expect(f.app.workspace.setPendingProject(draft, 'new')).toBe(true)
  expect(f.app.workspace.getSession('a')?.projectId).toBe('repo')
  expect(f.services.session.create).not.toHaveBeenCalled()
})

it('新建项目捕获原草稿，等待期间转正后不能更改宿主会话归属；销毁后迟到结果不写回', async () => {
  const f = await fixture(),
    creation = deferred<ReturnType<typeof project>>()
  f.sidebar.newChat(null)
  const draft = f.app.workspace.store.getState().currentSessionId!
  f.ports.project.create.mockReturnValueOnce(creation.promise)
  f.sidebar.openCreate(draft)
  const operation = f.sidebar.confirmName('new')
  await vi.waitFor(() => expect(f.ports.project.create).toHaveBeenCalled())
  f.events.sessions.emit({ ready: true, sessions: [hostSession(draft)], sideChats: [] })
  creation.resolve(project('new'))
  await operation
  expect(f.app.workspace.getSession(draft)?.projectId).toBeNull()
  f.ports.files.createProjectDir.mockResolvedValueOnce({ name: 'later', path: '/tmp/later' })
  const late = deferred<ReturnType<typeof project>>()
  f.ports.project.create.mockReturnValueOnce(late.promise)
  f.sidebar.openCreate()
  const pending = f.sidebar.confirmName('later')
  await vi.waitFor(() => expect(f.ports.project.create).toHaveBeenCalledTimes(2))
  f.shell.dispose()
  late.resolve(project('later'))
  await pending
  expect(f.app.workspace.store.getState().projects.some((p) => p.id === 'later')).toBe(false)
})

it('旧折叠键可往返，完整目录到齐才清已删项目；同名失败保留重命名弹窗', async () => {
  const f = await fixture()
  f.sidebar.toggle('project:repo')
  f.sidebar.toggle('section:chats')
  expect(JSON.parse(f.browser.storage.get('ftai.sidebar-collapsed-sections')!)).toEqual([
    'project:repo',
    'section:chats'
  ])
  f.ports.project.rename.mockRejectedValueOnce(new ProjectNameConflictError())
  f.sidebar.openRename('repo')
  expect(await f.sidebar.confirmName('b')).toBe(false)
  expect(f.sidebar.store.getState().dialog?.kind).toBe('rename')
  expect(f.sidebar.store.getState().error).toBe(
    f.app.foundation.messages.t('sidebar.renameProjectConflict')
  )
  f.events.projects.emit({ ready: false, projects: [] })
  expect(f.sidebar.isOpen('project:repo')).toBe(false)
  f.events.projects.emit({ ready: true, projects: [] })
  expect(f.sidebar.isOpen('project:repo')).toBe(true)
  expect(f.sidebar.isOpen('section:chats')).toBe(false)
})

it('批量归档阻断同项目新输入；失败保留登记与未处理会话，重试不重复归档成功项', async () => {
  const f = await fixture(),
    archive = deferred<void>()
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('a', { projectId: 'repo' }), hostSession('c', { projectId: 'repo' })],
    sideChats: []
  })
  await f.sidebar.requestArchive('repo', true)
  f.services.session.archive
    .mockReturnValueOnce(archive.promise)
    .mockRejectedValueOnce(new Error('offline'))
  const operation = f.sidebar.confirmArchive()
  await vi.waitFor(() => expect(f.services.session.archive).toHaveBeenCalledWith('a'))
  expect(f.app.workspace.store.getState().blockedProjects.has('repo')).toBe(true)
  expect(f.app.workspace.newChat('repo')).toBe(false)
  archive.resolve()
  expect(await operation).toBe(false)
  expect(f.ports.project.remove).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('a')?.archived).toBe(true)
  expect(f.app.workspace.getSession('c')?.archived).not.toBe(true)
  expect(
    f.app.workspace.getSession(f.app.workspace.store.getState().currentSessionId)
  ).toMatchObject({ pending: true, projectId: 'repo' })
  expect(f.app.workspace.store.getState().blockedProjects.size).toBe(0)
  // 确认即关闭弹窗，重试要重新打开确认。
  expect(f.sidebar.store.getState().dialog).toBeNull()
  await f.sidebar.requestArchive('repo', true)
  expect(await f.sidebar.confirmArchive()).toBe(true)
  expect(f.services.session.archive.mock.calls.filter(([id]) => id === 'a')).toHaveLength(1)
  expect(f.ports.project.remove).toHaveBeenCalledWith('repo')
  expect(f.app.workspace.getSession('c')?.projectId).toBeNull()
  expect(
    f.app.workspace.getSession(f.app.workspace.store.getState().currentSessionId)
  ).toMatchObject({ pending: true, projectId: null })
})

it('项目移除必须等待工作树快照清理，清理失败保留项目；恢复归档仍由 F2 操作处理', async () => {
  const f = await fixture()
  f.app.workspace.bindWorktree('a', {
    id: 'tree',
    projectPath: '/tmp/repo',
    path: '/tmp/tree',
    branch: 'task',
    baseBranch: 'main',
    createdAt: 1
  })
  f.services.sessionOperations.worktree.snapshotState.mockRejectedValueOnce(
    new Error('unavailable')
  )
  await f.sidebar.requestArchive('repo', true)
  expect(await f.sidebar.confirmArchive()).toBe(false)
  expect(f.ports.project.remove).not.toHaveBeenCalled()
  expect(f.services.sessionOperations.worktree.remove).not.toHaveBeenCalled()
  expect(await f.app.sessionOperations.restore('a')).toBe(true)
  expect(f.app.workspace.getSession('a')?.projectId).toBe('repo')
})

it('项目改名不得把本机置顶混入宿主目录，取消置顶后目录更新仍保持取消', async () => {
  const f = await fixture()
  expect(await f.sidebar.togglePin('repo')).toBe(true)
  expect(await f.sidebar.renameProject('repo', 'renamed')).toBe(true)
  expect(await f.sidebar.togglePin('repo')).toBe(true)
  expect(f.app.workspace.store.getState().projects.find((p) => p.id === 'repo')?.pinned).not.toBe(
    true
  )
})

it('在远程设备上添加项目失败时说具体原因：目录不对、设备没连上分开说，宿主的原文不露出来', async () => {
  const f = await fixture()
  const failWith = async (code: string) => {
    f.ports.project.create.mockRejectedValueOnce(Object.assign(new Error('cannot create a Workspace at "/nope": internal detail'), { code }))
    f.sidebar.openRemoteProject('d1')
    await f.sidebar.confirmName('/nope')
    return f.sidebar.store.getState().error
  }
  const t = f.app.foundation.messages.t, device = t('sidebar.remoteDevices.unnamed')
  expect(await failWith('workspace/invalid-path')).toBe(t('sidebar.remoteDevices.projectErrors.invalidPath', { device, path: '/nope' }))
  expect(await failWith('device-timeout')).toBe(t('sidebar.remoteDevices.projectErrors.notConnected', { device }))
  const other = await failWith('workspace/something-else')
  expect(other).toBe(t('sidebar.remoteDevices.projectErrors.failed', { device }))
  expect(other).not.toContain('internal detail')
})

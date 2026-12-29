import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { ProjectNameConflictError, type ProjectService, type RemoteDirectory } from '@/services/project.service'
import type { LayoutPreferencesService } from '@/services/layout-preferences.service'
import type { workspaceFilesService } from '@/services/workspace-files.service'
import type { NoticeOptions } from '@/types/notice'
import type { scheduleService, ScheduleCatalogEntry } from '@/services/schedule.service'
import type { gitService } from '@/services/git.service'
import type { ReactApplication } from './application'
import type { FeatureHost } from './feature-host'
import type { ReactNavigation } from './navigation'
import { createWorktreeLaunch, type WorktreeLaunchGit } from './worktree-launch'
import {
  IDLE_STATE,
  countsForAttention,
  endedInError,
  isSidebarOrganization,
  isUnread,
  rangeBetween,
  sessionRunning,
  sessionStatus,
  sideChatsBySource,
  stepIn,
  type SessionState,
  type SidebarOrganization
} from '@/lib/sidebar-sessions'
import { resolveProjectInsertBefore, type PinnedItemKey } from '@/lib/sidebar-order'
import { needsVerification } from '@/lib/remote-device-status'
import { isShowing } from '@/lib/shell-place'
import {
  INITIAL_EXPANSION,
  buildSidebarList,
  closedAncestors,
  sessionGroupSources,
  visibleSessionIds,
  type SidebarMore
} from '@/lib/sidebar-list'

export interface SidebarServices {
  project: Pick<ProjectService, 'create' | 'listDirectories' | 'rename' | 'remove' | 'reorder'>
  files: Pick<typeof workspaceFilesService, 'createProjectDir'>
  homeDirectory(): Promise<string | undefined>
  chooseDirectory(title: string): Promise<string | undefined>
  reveal(path: string): Promise<unknown>
  schedules: Pick<typeof scheduleService, 'catalog' | 'onChanged'>
  /** 项目行读当前分支；新对话页的工作树启动另需探测、分支列表、切换与新建。 */
  git: Pick<typeof gitService, 'status'> & WorktreeLaunchGit
}
type ProjectDialog =
  | { kind: 'create'; target?: string }
  | { kind: 'rename'; id: string; name: string }
  /** `notices` 是各功能加的说明（移除项目会连带删掉它们的数据）。 */
  | { kind: 'archive' | 'remove'; id: string; taskCount: number; worktreeCount: number; notices: readonly string[] }
  /** 在远程设备上登记项目：点选那台设备上的目录或填路径（本机的文件夹选择框选不到它）。 */
  | { kind: 'remoteProject'; device: string }
  /** 选一台同账号的设备加进侧栏。 */
  | { kind: 'addDevice' }
  /** 确认移除一台远程设备（{@link removeDevice}）。 */
  | { kind: 'removeDevice'; serverId: string; name: string }
  /** 引导在一台新的 Linux 服务器上装好命令行，替它确认登录，再把它加进侧栏（stores/react/server-setup.ts）。 */
  | { kind: 'addServer' }
  /** 多选后的批量归档：`ids` 是要归档的（已剔掉运行中的），`skipped` 是剔掉的条数。 */
  | { kind: 'batchArchive'; ids: readonly string[]; taskCount: number; skipped: number }
  /** 多选后的批量永久删除：`ids` 是要删除的（已剔掉运行中的），`skipped` 是剔掉的条数，`worktreeCount` 是将一并删除的托管工作树数。 */
  | { kind: 'batchDelete'; ids: readonly string[]; taskCount: number; worktreeCount: number; skipped: number }

/** 侧栏操作归窗口实例；请求完成只更新捕获的项目/草稿，不凭当前选中项猜目标。 */
export function createSidebar(
  app: ReactApplication,
  features: FeatureHost,
  navigation: ReactNavigation,
  preferences?: LayoutPreferencesService,
  services?: SidebarServices
) {
  const lifetime = createLifetime((error) => logger.warn('[react:sidebar] cleanup failed', error))
  const store = createStore(() => ({
    searchOpen: false,
    query: '',
    collapsed: new Set(safely('collapse preference', () => preferences?.readCollapsed?.()) ?? []),
    dialog: null as ProjectDialog | null,
    busy: false,
    error: '',
    tasks: [] as readonly ScheduleCatalogEntry[],
    homeDir: '',
    /** 配对验证码（或确认身份）对话框里的那台远程设备（serverId），没开时为 null；何时开关见 syncPairing。 */
    pairing: null as string | null,
    /** 组织方式只记在本机；存着认不出的值时按项目。 */
    organization: readOrganization(),
    /** 「需要处理」视图开着；不保存，重启后回到普通列表。 */
    attention: false,
    /**
     * 「需要处理」视图里出现过的会话：在视图里打开一条未读会话后它已读了，但留在分区里，直到「清除已读」或退出视图，
     * 免得刚点开列表就变了。
     */
    attentionKept: new Set<string>() as ReadonlySet<string>,
    /** 多选的会话与 Shift 范围的锚点（上次点击的行）。 */
    selection: new Set<string>() as ReadonlySet<string>,
    anchor: null as string | null,
    /** 「展开显示」、展开全部项目与功能分组的开合；重启后回到默认。 */
    expansion: INITIAL_EXPANSION,
    /**
     * 要滚到的远程设备组（revealDevice）：组件渲染出那一组后滚过去并清掉。滚动要真实 DOM，所以只在这里记下请求；
     * `revision` 让同一台设备的再次定位也能触发。
     */
    revealing: null as { serverId: string; revision: number } | null
  }))
  let revealRevision = 0
  /** 偏好读写失败只记警告：偏好不可用不能让侧栏创建失败或操作中断。 */
  function safely<T>(what: string, action: () => T): T | undefined {
    try {
      return action()
    } catch (error) {
      logger.warn(`[react:sidebar] ${what} failed`, error)
      return undefined
    }
  }
  function readOrganization(): SidebarOrganization {
    const saved = safely('organization preference', () => preferences?.readSidebarOrganization?.())
    return isSidebarOrganization(saved) ? saved : 'project'
  }
  const projectReleases = new Set<() => void>()
  let request = 0,
    scheduleRevision = 0
  /**
   * 记下用户此刻停的地方，返回「还停在这里」的判断。选目录、建项目要等一会儿，完成时用户去了别处就不把人拉回新对话。
   * 位置是不可变对象，去过别处再回来也算离开过。
   */
  function stayingHere() {
    const session = () => app.workspace.store.getState().currentSessionId
    const place = navigation.store.getState(), opened = session()
    return () => navigation.store.getState() === place && session() === opened
  }
  const active = () => !lifetime.disposed && app.store.getState().phase === 'ready'
  const t = app.foundation.messages.t
  // 新对话页项目栏的工作树启动与分支选择；挂载点是侧栏的 ProjectPicker，状态归侧栏所在窗口。
  const launch = services ? createWorktreeLaunch(app, services.git) : undefined
  if (launch) lifetime.add(() => launch.dispose())
  lifetime.add(
    app.workspace.store.subscribe((next, before) => {
      // 只有完整项目目录到齐后清理折叠键；未加载的空数组不能代表删除。
      if (next.projects === before.projects || !app.catalogs.getState().projects.ready) return
      const ids = new Set(next.projects.map((p) => `project:${p.id}`)),
        collapsed = new Set(store.getState().collapsed)
      for (const key of collapsed)
        if (key.startsWith('project:') && !ids.has(key)) collapsed.delete(key)
      if (collapsed.size !== store.getState().collapsed.size) saveCollapsed(collapsed)
    })
  )
  // 配对验证码对话框：远程设备一进入配对就弹出。加设备的对话框这时已经关了，侧栏里的验证码行又常在滚动区底部或收起的组里，
  // 不弹出来用户就不知道要去那台设备上确认，验证码过一会儿就过期。
  // - 框里的设备连上就关；没连上前一直留在框里，过期后的自动重连、失败原因与重试接着在框里显示。
  // - 用户关掉后这台设备不再自动弹，直到它连上或被移除：验证码过期后会自动重连、换一个新码，不能每换一次就打断一次。
  //   底部的「等待配对」行（openPairing）可以随时重新打开。
  // - 同时有几台等配对时一次只开一台，关掉一台再弹下一台。
  // - 「添加新的 Linux 服务器」开着、或正看着「设备」页时不弹：页面内会直接内联展示那台设备的 6 位配对码；离开或被设置盖住后还在等配对的照常提示。
  // - 对方身份没核对上时也用这个框，换成确认的内容；页面内没有内联展示它的地方，所以在哪儿都弹。
  const dismissedPairings = new Set<string>()
  // 关掉验证码与关掉身份确认分开记：关掉验证码去那台设备上输入的，回来仍要看到确认
  const dismissal = (d: { serverId: string; status: { kind: string; code?: string } }) => (needsVerification(d.status) ? `verify:${d.serverId}` : d.serverId)
  function syncPairing() {
    if (lifetime.disposed || !app.remoteDevices) return
    const inDevicesPage = isShowing(navigation.store.getState(), { kind: 'feature', id: 'remote-control' })
    const inline = store.getState().dialog?.kind === 'addServer' || inDevicesPage
    const devices = app.remoteDevices.store.getState().devices
    for (const key of dismissedPairings) {
      const device = devices.find((d) => key === d.serverId || key === `verify:${d.serverId}`)
      if (!device || device.status.kind === 'ready') dismissedPairings.delete(key)
    }
    const shown = devices.find((d) => d.serverId === store.getState().pairing)
    const next =
      shown && (inline ? needsVerification(shown.status) : shown.status.kind !== 'ready') && !dismissedPairings.has(dismissal(shown))
        ? shown
        : devices.find((d) => ((d.status.kind === 'pairing' && !inline) || needsVerification(d.status)) && !dismissedPairings.has(dismissal(d)))
    const pairing = next?.serverId ?? null
    if (pairing !== store.getState().pairing) store.setState({ pairing })
  }
  if (app.remoteDevices) {
    lifetime.add(
      app.remoteDevices.store.subscribe((next, before) => {
        if (next.devices !== before.devices) syncPairing()
      })
    )
    lifetime.add(navigation.store.subscribe(syncPairing))
    lifetime.add(
      store.subscribe((next, before) => {
        if ((next.dialog?.kind === 'addServer') !== (before.dialog?.kind === 'addServer')) syncPairing()
      })
    )
    syncPairing()
  }
  /**
   * `describe` 给能说清原因的失败换成具体说法（如远程项目的目录不对、设备没连上）；给不出时按 `key` 的通用说法。
   */
  function report(key: string, error: unknown, options?: NoticeOptions, describe?: (error: unknown) => string | undefined) {
    if (lifetime.disposed) return
    logger.warn('[react:sidebar] operation failed', { key, error })
    const described = describe?.(error)
    if (described !== undefined) {
      store.setState({ error: described })
      app.foundation.notices.showNotice('error', described, options)
      return
    }
    const detail = error instanceof Error ? error.message : String(error)
    const creationError: Record<string, string> = {
      project_name_empty: 'nameEmpty',
      project_name_invalid: 'nameInvalid',
      project_name_too_long: 'nameTooLong',
      project_documents_unavailable: 'documentsUnavailable',
      project_directory_exists: 'directoryExists',
      project_dir_create_failed: 'createFailed'
    }
    const message =
      error instanceof ProjectNameConflictError
        ? t('sidebar.renameProjectConflict')
        : creationError[detail]
          ? t(`sidebar.createProject.errors.${creationError[detail]}`)
          : t(key, { detail })
    store.setState({ error: message })
    app.foundation.notices.showNotice('error', message, options)
  }
  /**
   * 在远程设备上添加项目失败的说法：目录不对、设备没连上分开说，其余说没加上。宿主的原文（英文、带内部信息）只进日志；
   * 本机建项目那套 `project_*` 的说法对远程目录没有意义，不用。
   */
  function remoteProjectError(device: string, path: string) {
    return (error: unknown) => {
      const name = app.remoteDevices?.nameOf(device) || t('sidebar.remoteDevices.unnamed')
      const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
      if (code === 'workspace/invalid-path') return t('sidebar.remoteDevices.projectErrors.invalidPath', { device: name, path })
      if (code === 'disconnected' || code === 'device-timeout') return t('sidebar.remoteDevices.projectErrors.notConnected', { device: name })
      return t('sidebar.remoteDevices.projectErrors.failed', { device: name })
    }
  }
  function saveCollapsed(collapsed: Set<string>) {
    store.setState({ collapsed })
    safely('collapse preference', () => preferences?.writeCollapsed?.([...collapsed]))
  }
  /**
   * 一批会话在侧栏上的状态：会话行把它名下侧聊的请求、运行与未读一起算；
   * 没连上的远程设备上的会话标为 offline，不显示状态、不计数、不进「需要处理」。
   */
  function sessionStates(ids: readonly string[]) {
    const workspace = app.workspace.store.getState(),
      chat = app.chat.store.getState().sessions,
      requests = app.interactions.store.getState().requests
    const related = sideChatsBySource(app.sideChats.store.getState().tabs.values())
    const online = new Set(
      (app.remoteDevices?.store.getState().devices ?? []).filter((d) => d.status.kind === 'ready').map((d) => d.serverId)
    )
    const result = new Map<string, SessionState>()
    for (const id of ids) {
      const session = workspace.sessions.get(id)
      if (!session) continue
      const own = [id, ...(related.get(id) ?? [])]
      const asks = requests.filter((request) => own.includes(request.sessionId))
      const facts = {
        approval: asks.some((request) => request.type === 'approval'),
        question: asks.some((request) => request.type === 'question'),
        error: !!session.worktreeCreationFailure || endedInError(session.readState),
        running: own.some((sid) => sessionRunning(chat.get(sid))),
        unread: own.some((sid) => isUnread(workspace.sessions.get(sid)?.readState))
      }
      const status = sessionStatus(facts)
      result.set(id, {
        offline: session.device !== undefined && !online.has(session.device),
        status,
        fallbackStatus: status === 'question' ? sessionStatus({ ...facts, question: false }) : undefined
      })
    }
    return result
  }
  /** 侧栏此刻的列表结构，按各 store 的当前值现算。 */
  function list() {
    const { sessions, projects, pinnedOrder, currentSessionId } = app.workspace.store.getState(),
      { organization, attention, attentionKept, collapsed, expansion } = store.getState()
    const ids = app.workspace.visibleIds(),
      states = sessionStates(ids)
    return buildSidebarList({
      sessions: ids.map((id) => sessions.get(id)!),
      projects,
      pinnedOrder,
      devices: (app.remoteDevices?.store.getState().devices ?? []).map(({ serverId, status }) => ({ serverId, ready: status.kind === 'ready' })),
      organization,
      attention,
      attentionKept,
      currentId: currentSessionId,
      stateOf: (id) => states.get(id) ?? IDLE_STATE,
      collapsed,
      expansion,
      groupSources: sessionGroupSources(features.registry.store.getState().registrations)
    })
  }
  /** 快捷键与范围选择用的可见顺序；分区都收着、一条都看不见时按列表的排序。 */
  function visibleOrder() {
    const order = visibleSessionIds(list())
    return order.length ? order : app.workspace.visibleIds()
  }
  function open(id: string | null | undefined) {
    if (id && active()) app.chatNavigation.openSession(id)
  }
  function currentId() {
    return app.workspace.store.getState().currentSessionId
  }
  const BATCH = {
    archive: { dialog: 'batchArchive', nothing: 'sidebar.batch.nothingToArchive', failed: 'sidebar.archiveFailed' },
    delete: { dialog: 'batchDelete', nothing: 'sidebar.batch.nothingToDelete', failed: 'sidebar.deleteFailed' }
  } as const
  function requestBatch(kind: keyof typeof BATCH, ids: readonly string[]) {
    const operable = ids.filter((id) => app.sessionOperations.canOperate(id, kind))
    if (!operable.length) {
      app.foundation.notices.showNotice('error', t(BATCH[kind].nothing))
      return Promise.resolve(false)
    }
    // 删除要数出会连带删掉的独享工作树；同批会话共用的工作树不算。
    const worktreePaths = new Set<string>()
    if (kind === 'delete') {
      const selectedSet = new Set(operable)
      for (const id of operable) {
        const worktree = app.workspace.getSession(id)?.worktree
        if (worktree && app.sessionOperations.hasUnsharedWorktree(id, selectedSet)) worktreePaths.add(worktree.path)
      }
    }
    return run(async () => {
      const tasks = await services!.schedules.catalog()
      if (!active()) return
      const batch = {
        ids: operable,
        skipped: ids.length - operable.length,
        taskCount: tasks.filter((task) => operable.includes(task.sessionId) && task.status !== 'inactive').length
      }
      store.setState({
        dialog: kind === 'archive' ? { kind: 'batchArchive', ...batch } : { kind: 'batchDelete', ...batch, worktreeCount: worktreePaths.size },
        error: ''
      })
    }, BATCH[kind].failed)
  }
  async function confirmBatch(kind: keyof typeof BATCH) {
    const dialog = store.getState().dialog
    if (!dialog || (dialog.kind !== 'batchArchive' && dialog.kind !== 'batchDelete') || dialog.kind !== BATCH[kind].dialog || !active()) return false
    store.setState({ dialog: null, selection: new Set(), anchor: null })
    const result = kind === 'archive' ? await app.sessionOperations.archiveMany(dialog.ids) : await app.sessionOperations.deleteMany(dialog.ids)
    return result.failed === 0
  }
  function setGroupOpen(key: string, open: boolean) {
    const { expansion } = store.getState()
    if (lifetime.disposed || expansion.groups[key] === open) return
    store.setState({ expansion: { ...expansion, groups: { ...expansion.groups, [key]: open } } })
  }
  function setOrganization(organization: SidebarOrganization) {
    if (lifetime.disposed) return
    store.setState({ organization, selection: new Set(), anchor: null })
    safely('organization preference', () => preferences?.writeSidebarOrganization?.(organization))
  }
  function newChat(projectId?: string | null, device?: string) {
    if (!active()) return false
    return app.chatNavigation.newChat(projectId, device)
  }

  /** 本机项目的目录；远程设备上的项目不归本机的功能管。 */
  function localPath(id: string) {
    const project = app.workspace.store.getState().projects.find(item => item.id === id)
    return project && !project.device ? project.folderPath : null
  }
  /** 移除项目的确认框里各功能要加的说明；出错或 3 秒没答的不加，不能拦着用户移除。 */
  async function removalNotices(id: string): Promise<string[]> {
    const path = localPath(id)
    if (!path) return []
    const lines = await Promise.all(features.registry.store.getState().registrations.map(async ({ feature }) => {
      if (!feature.projectRemoval) return null
      try {
        return await Promise.race([feature.projectRemoval.notice(path), new Promise<null>(resolve => { setTimeout(() => resolve(null), 3000) })])
      } catch (error) {
        logger.warn('[react:sidebar] project removal notice failed', error)
        return null
      }
    }))
    return lines.filter((line): line is string => !!line)
  }
  /** 要用侧栏服务（项目、文件、日程）的操作：没有这些服务时不做。 */
  async function run(work: () => Promise<void>, errorKey: string, options?: NoticeOptions, describe?: (error: unknown) => string | undefined) {
    if (!services) return false
    return guarded(work, errorKey, options, describe)
  }
  /** 一次只做一件：占住 busy 直到做完，失败时报错（{@link report}）。加远程设备这类不用侧栏服务的操作直接用它。 */
  async function guarded(work: () => Promise<void>, errorKey: string, options?: NoticeOptions, describe?: (error: unknown) => string | undefined) {
    if (!active() || store.getState().busy) return false
    const token = ++request
    store.setState({ busy: true, error: '' })
    try {
      await work()
      return !lifetime.disposed && token === request
    } catch (error) {
      report(errorKey, error, options, describe)
      return false
    } finally {
      if (!lifetime.disposed && token === request) store.setState({ busy: false })
    }
  }
  async function finishFolder(path: string, target: string | undefined, staying: () => boolean) {
    if (!services || !active()) return
    const normalize = (value: string) => value.replace(/[/\\]+$/, '') || '/'
    let project = app.workspace.store
      .getState()
      .projects.find((p) => p.folderPath && normalize(p.folderPath) === normalize(path))
    if (!project) project = await services.project.create(path)
    if (!active()) return
    app.workspace.acceptProject(project)
    if (target) app.workspace.setPendingProject(target, project.id)
    else if (staying()) newChat(project.id)
    store.setState({ dialog: null })
  }
  async function chooseFolder(target?: string) {
    const staying = stayingHere()
    return run(async () => {
      const path = await services!.chooseDirectory(t('sidebar.chooseProjectFolder'))
      if (!path || !active()) return
      await finishFolder(path, target, staying)
    }, 'sidebar.createProjectFailed')
  }
  async function refreshTasks() {
    if (!services || lifetime.disposed) return
    if (app.automations) { store.setState({ tasks: app.automations.store.getState().tasks }); return }
    const token = ++scheduleRevision
    try {
      const tasks = await services.schedules.catalog()
      if (!lifetime.disposed && token === scheduleRevision) store.setState({ tasks })
    } catch (error) {
      if (!lifetime.disposed) logger.info('[react:sidebar] task badges unavailable', error)
    }
  }
  const loadedGroups = new WeakSet<object>()
  function loadGroups() {
    for (const registration of features.registry.store.getState().registrations) {
      const groups = registration.feature.sessionGroups
      if (!groups || loadedGroups.has(groups)) continue
      loadedGroups.add(groups)
      void groups
        .load()
        .then(() => {
          if (
            !lifetime.disposed &&
            features.registry.store.getState().registrations.includes(registration)
          )
            features.registry.invalidate()
        })
        .catch((error) =>
          logger.info('[react:sidebar] session groups unavailable', {
            feature: registration.feature.id,
            error
          })
        )
    }
  }
  lifetime.add(features.registry.store.subscribe(loadGroups))
  loadGroups()
  if (app.automations) lifetime.add(app.automations.store.subscribe(state => store.setState({ tasks: state.tasks })))
  if (services) {
    if (!app.automations) lifetime.add(
      services.schedules.onChanged(() => {
        void refreshTasks()
      })
    )
    void app.ready.then(() => {
      if (active()) {
        void refreshTasks()
        void services
          .homeDirectory()
          .then((homeDir) => {
            if (!lifetime.disposed) store.setState({ homeDir: homeDir ?? '' })
          })
          .catch((error) => logger.info('[react:sidebar] home directory unavailable', error))
      }
    })
  }
  return {
    store,
    available: !!services,
    launch,
    newChat,
    chooseFolder,
    isOpen: (key: string) => !store.getState().collapsed.has(key),
    toggle(key: string) {
      if (lifetime.disposed) return
      const collapsed = new Set(store.getState().collapsed)
      if (collapsed.has(key)) collapsed.delete(key)
      else collapsed.add(key)
      saveCollapsed(collapsed)
    },
    /** 展开会话所在的分区、项目与功能分组，让它的行露出来（切换当前会话时自动定位，对齐 Codex）；列表里没有它时返回 false。 */
    expandTo(sessionId: string) {
      const closed = lifetime.disposed ? null : closedAncestors(list(), sessionId)
      if (!closed) return false
      const collapsed = new Set(store.getState().collapsed)
      for (const fold of closed) {
        if (fold.kind === 'group') setGroupOpen(fold.key, true)
        else collapsed.delete(fold.key)
      }
      if (collapsed.size !== store.getState().collapsed.size) saveCollapsed(collapsed)
      return true
    },
    /** 「展开显示」：会话一次多列 10 条，项目一次全部列出。 */
    showMore(more: SidebarMore) {
      if (lifetime.disposed) return
      const { expansion } = store.getState()
      store.setState({
        expansion:
          more.kind === 'projects'
            ? { ...expansion, allProjects: true }
            : { ...expansion, limits: { ...expansion.limits, [more.key]: (expansion.limits[more.key] ?? more.size) + 10 } }
      })
    },
    setGroupOpen,
    openSearch() {
      if (active()) store.setState({ searchOpen: true, query: '' })
    },
    closeSearch() {
      if (!lifetime.disposed) store.setState({ searchOpen: false, query: '' })
    },
    setQuery(query: string) {
      if (!lifetime.disposed) store.setState({ query })
    },
    openCreate(target?: string) {
      if (active() && services && !store.getState().busy)
        store.setState({ dialog: { kind: 'create', target }, error: '' })
    },
    openRename(id: string) {
      const project = app.workspace.store.getState().projects.find((p) => p.id === id)
      if (active() && services && project)
        store.setState({ dialog: { kind: 'rename', id, name: project.name }, error: '' })
    },
    openRemoteProject(device: string) {
      if (active() && services && !store.getState().busy)
        store.setState({ dialog: { kind: 'remoteProject', device }, error: '' })
    },
    /** 列出远程设备上一个目录的子目录，给「添加远程项目」点选；失败时给出可以直接显示的说法。 */
    async listRemoteDirectories(device: string, path: string | undefined, showHidden: boolean): Promise<{ directory: RemoteDirectory } | { error: string }> {
      try {
        if (!services) throw new Error('sidebar services are unavailable')
        return { directory: await services.project.listDirectories(device, path, showHidden) }
      } catch (error) {
        logger.warn('[react:sidebar] listing remote directories failed', error)
        const name = app.remoteDevices?.nameOf(device) || t('sidebar.remoteDevices.unnamed')
        return { error: (error as { code?: unknown } | null)?.code === 'workspace/invalid-path'
          ? t('sidebar.remoteDevices.browse.openFailed', { path: path ?? '~' })
          : t('sidebar.remoteDevices.browse.failed', { device: name }) }
      }
    },
    /**
     * 移除一台远程设备，先确认：断开，它的项目与会话从侧栏消失（设备上的不动）。侧栏的设备菜单、状态行与设备中心都经这里，
     * 确认后由 {@link confirmRemoveDevice} 执行。
     */
    removeDevice(serverId: string) {
      const name = app.remoteDevices?.nameOf(serverId) || t('sidebar.remoteDevices.unnamed')
      if (active() && app.remoteDevices && !store.getState().busy)
        store.setState({ dialog: { kind: 'removeDevice', serverId, name }, error: '' })
    },
    /** 确认即关闭、后台执行；成功或失败都用主界面提示说一声，不静默。 */
    confirmRemoveDevice() {
      const dialog = store.getState().dialog, devices = app.remoteDevices
      if (!active() || dialog?.kind !== 'removeDevice' || !devices) return
      const device = dialog.name
      store.setState({ dialog: null })
      devices.remove(dialog.serverId).then(
        () => { if (active()) app.foundation.notices.showNotice('success', t('sidebar.remoteDevices.removed', { device })) },
        (error: unknown) => {
          logger.warn('[react:sidebar] removing a remote device failed', { serverId: dialog.serverId, error })
          if (active()) app.foundation.notices.showNotice('error', t('sidebar.remoteDevices.removeFailed', { device }))
        }
      )
    },
    openAddDevice() {
      if (active() && app.remoteDevices && !store.getState().busy)
        store.setState({ dialog: { kind: 'addDevice' }, error: '' })
    },
    /** 打开「添加新的 Linux 服务器」；从「添加远程设备」里进来时换掉那个对话框。 */
    openAddServer() {
      if (active() && app.startServerSetup && !store.getState().busy)
        store.setState({ dialog: { kind: 'addServer' }, error: '' })
    },
    /** 加一台设备并关掉对话框；加过的设备随即开始连接。 */
    addDevice(device: Parameters<NonNullable<ReactApplication['remoteDevices']>['add']>[0]) {
      const devices = app.remoteDevices
      if (!devices) return Promise.resolve(false)
      return guarded(async () => {
        await devices.add(device)
        if (active()) store.setState({ dialog: null })
      }, 'sidebar.remoteDevices.addFailed')
    },
    /** 关掉配对验证码对话框：这台设备不再自动弹，直到它连上或被移除。 */
    dismissPairing() {
      const id = store.getState().pairing, device = app.remoteDevices?.store.getState().devices.find((d) => d.serverId === id)
      if (device) dismissedPairings.add(dismissal(device))
      syncPairing()
    },
    /**
     * 定位到一台远程设备（设备中心的设备行、底部「等待配对」行）：设备组只在「按设备」里有，先退出「需要处理」视图、切到
     * 「按设备」（记进偏好）并展开那一组，再请组件滚过去。
     */
    revealDevice(serverId: string) {
      if (lifetime.disposed) return
      if (store.getState().attention) store.setState({ attention: false, attentionKept: new Set() })
      if (store.getState().organization !== 'device') setOrganization('device')
      const key = `section:device:${serverId}`
      if (store.getState().collapsed.has(key)) {
        const collapsed = new Set(store.getState().collapsed)
        collapsed.delete(key)
        saveCollapsed(collapsed)
      }
      store.setState({ revealing: { serverId, revision: ++revealRevision } })
    },
    /** 组件滚到了（或找不到）那一组后清掉请求；只清自己处理的那一次，不吞掉之后的新请求。 */
    revealed(revision: number) {
      if (!lifetime.disposed && store.getState().revealing?.revision === revision) store.setState({ revealing: null })
    },
    /** 重新打开一台设备的配对验证码对话框（底部「等待配对」行）。 */
    openPairing(serverId: string) {
      if (lifetime.disposed) return
      dismissedPairings.delete(serverId)
      dismissedPairings.delete(`verify:${serverId}`)
      store.setState({ pairing: serverId })
      syncPairing()
    },
    /** 用户在确认框里信任了这台设备；接着连的进展与失败仍在框里显示。 */
    async verifyDevice(serverId: string) {
      try {
        await app.remoteDevices?.verify(serverId)
      } catch (error) {
        logger.warn('[react:sidebar] trusting a remote device failed', { serverId, error })
        if (active()) app.foundation.notices.showNotice('error', t('sidebar.remoteDevices.verify.failed'))
      }
    },
    dismissDialog() {
      if (!lifetime.disposed && !store.getState().busy) store.setState({ dialog: null, error: '' })
    },
    confirmName(name: string) {
      const dialog = store.getState().dialog,
        staying = stayingHere(),
        text = name.trim()
      if (!dialog || !text || (dialog.kind !== 'create' && dialog.kind !== 'rename' && dialog.kind !== 'remoteProject'))
        return Promise.resolve(false)
      return run(
        async () => {
          if (dialog.kind === 'remoteProject') {
            const project = await services!.project.create(text, dialog.device)
            if (!active()) return
            app.workspace.acceptProject(project)
            if (staying()) newChat(project.id)
            store.setState({ dialog: null })
          } else if (dialog.kind === 'create') {
            const folder = await services!.files.createProjectDir(text)
            if (active()) await finishFolder(folder.path, dialog.target, staying)
          } else {
            await services!.project.rename(dialog.id, text)
            if (active()) {
              const project = app.workspace.store
                .getState()
                .projects.find((p) => p.id === dialog.id)
              if (project) app.workspace.acceptProject({ ...project, name: text })
              store.setState({ dialog: null })
            }
          }
        },
        dialog.kind === 'rename' ? 'sidebar.renameFailed' : 'sidebar.createProjectFailed',
        undefined,
        dialog.kind === 'remoteProject' ? remoteProjectError(dialog.device, text) : undefined
      )
    },
    renameProject(id: string, name: string) {
      if (!name.trim()) return Promise.resolve(false)
      return run(async () => {
        await services!.project.rename(id, name.trim())
        const project = app.workspace.store.getState().projects.find((p) => p.id === id)
        if (active() && project) app.workspace.acceptProject({ ...project, name: name.trim() })
      }, 'sidebar.renameFailed')
    },
    async togglePin(id: string) {
      const project = app.workspace.store.getState().projects.find((p) => p.id === id)
      if (!active() || !project) return false
      try {
        return await app.workspace.setProjectPinned(id, !project.pinned)
      } catch (error) {
        report('sidebar.pinFailed', error)
        return false
      }
    },
    /** 置顶区内部拖拽排序（支持置顶对话与置顶项目混排）。 */
    reorderPinned(visibleKeys: readonly PinnedItemKey[], activeKey: PinnedItemKey, overKey: PinnedItemKey) {
      if (!active()) return false
      return app.workspace.reorderPinned(visibleKeys, activeKey, overKey)
    },
    /**
     * 项目区内部拖拽排序，只在同一台设备内：先乐观更新界面，再落宿主 `workspace.insertBefore`，失败时回滚并提示。
     * 截断没列出来的项目也要算进去，才能落到看见的位置（见 resolveProjectInsertBefore）。
     */
    async reorderProject(visibleIds: readonly string[], activeId: string, overId: string) {
      if (!active() || !services) return false
      const { projects } = app.workspace.store.getState(),
        device = projects.find((project) => project.id === activeId)?.device
      const allIds = projects.filter((project) => !project.pinned && project.device === device).map((project) => project.id)
      const { changed, beforeProjectId } = resolveProjectInsertBefore(allIds, visibleIds, activeId, overId)
      const rollback = changed && app.workspace.moveProject(activeId, beforeProjectId)
      if (!rollback) return false
      try {
        await services.project.reorder(activeId, beforeProjectId)
        return !lifetime.disposed
      } catch (error) {
        rollback()
        report('sidebar.reorderProjectFailed', error)
        return false
      }
    },
    async reveal(id: string) {
      const path = app.workspace.store.getState().projects.find((p) => p.id === id)?.folderPath
      if (!active() || !services) return
      if (!path) {
        app.foundation.notices.showNotice('error', t('sidebar.revealProjectFolderUnavailable'))
        return
      }
      try {
        await services.reveal(path)
      } catch (error) {
        report('sidebar.revealProjectFailed', error)
      }
    },
    async branch(path: string) {
      if (!services || !active()) return ''
      try {
        return (await services.git.status(path)).branch
      } catch {
        return ''
      }
    },
    async requestArchive(id: string, remove = false) {
      const projectSessions = () =>
        [...app.workspace.store.getState().sessions.values()].filter(
          (s) => s.projectId === id && !s.pending && !s.ephemeralKind
        )
      // 有对话仍在运行时直接提示原因，不套「归档失败 / 移除失败」前缀，也不打开确认。
      if (
        active() &&
        services &&
        projectSessions().some(
          (s) => !s.archived && !app.sessionOperations.canOperate(s.id, 'archive')
        )
      ) {
        app.foundation.notices.showNotice('error', t('sidebar.archiveBusy'))
        return false
      }
      return run(
        async () => {
          const sessions = projectSessions()
          const [tasks, notices] = await Promise.all([services!.schedules.catalog(), remove ? removalNotices(id) : []])
          if (active())
            store.setState({
              dialog: {
                notices,
                kind: remove ? 'remove' : 'archive',
                id,
                taskCount: tasks.filter(
                  (task) =>
                    sessions.some((s) => s.id === task.sessionId) && task.status !== 'inactive'
                ).length,
                worktreeCount: sessions.filter((s) => s.worktree && !s.worktree.cleanupSnapshot)
                  .length
              },
              error: ''
            })
        },
        remove ? 'sidebar.removeProjectFailed' : 'sidebar.archiveFailed'
      )
    },
    confirmArchive() {
      const dialog = store.getState().dialog
      if (!dialog || (dialog.kind !== 'archive' && dialog.kind !== 'remove'))
        return Promise.resolve(false)
      return run(
        async () => {
          // 确认即关闭弹窗、后台执行；失败经 report 走主界面提示，重试需重新打开确认。
          store.setState({ dialog: null })
          const release = app.workspace.blockProject(dialog.id)
          if (!release) return
          projectReleases.add(release)
          try {
            const sessions = [...app.workspace.store.getState().sessions.values()].filter(
              (s) => s.projectId === dialog.id && !s.pending && !s.ephemeralKind
            )
            // 每条成功后即落盘；中途失败保留项目登记，下次仅处理剩余部分，不冒充跨宿主原子事务。
            for (const session of sessions) {
              if (!active()) return
              const ok = session.archived
                ? dialog.kind !== 'remove' ||
                  (await app.sessionOperations.cleanup(session.id, true))
                : await app.sessionOperations.archive(session.id, true, { immediateCleanup: true })
              if (!ok) {
                const error = app.sessionOperations.store.getState().errors.get(session.id)?.error
                throw new Error(
                  t('worktree.archiveProjectSessionFailed', {
                    title: session.title,
                    detail:
                      error instanceof Error
                        ? error.message
                        : error
                          ? String(error)
                          : t('sidebar.archiveBusy')
                  })
                )
              }
            }
            if (dialog.kind === 'remove' && active()) {
              if (
                [...app.workspace.store.getState().sessions.values()].some(
                  (s) => s.projectId === dialog.id && !s.pending && !s.archived
                )
              )
                throw new Error(t('sidebar.archiveBusy'))
              const path = localPath(dialog.id)
              await services!.project.remove(dialog.id)
              if (path) for (const { feature } of features.registry.store.getState().registrations) {
                try { feature.projectRemoval?.removed(path) } catch (error) { logger.warn('[react:sidebar] project removal hook failed', error) }
              }
              if (active()) app.workspace.forgetProject(dialog.id)
            }
          } finally {
            projectReleases.delete(release)
            release()
          }
        },
        dialog.kind === 'remove' ? 'sidebar.removeProjectFailed' : 'sidebar.archiveFailed'
      )
    },
    sessionStates,
    list,
    setOrganization,
    /** 打开或退出「需要处理」视图；退出时忘掉视图里读过的会话。 */
    toggleAttention() {
      if (lifetime.disposed) return
      store.setState((state) => ({ attention: !state.attention, attentionKept: new Set(), selection: new Set(), anchor: null }))
    },
    /** 记下「需要处理」分区里此刻显示的会话，读过后仍留在分区里。 */
    keepAttention(ids: readonly string[]) {
      const kept = store.getState().attentionKept
      if (lifetime.disposed || ids.every((id) => kept.has(id))) return
      store.setState({ attentionKept: new Set([...kept, ...ids]) })
    },
    clearRead() {
      if (!lifetime.disposed) store.setState({ attentionKept: new Set() })
    },
    /**
     * 多选：`range` 选中锚点到这一行之间的可见行（替换原来的选择），`toggle` 增减这一行；锚点移到这一行。
     * 没连上的设备上的会话不能被选。还没点过时，Shift 以当前打开的会话为锚点。
     */
    select(id: string, mode: 'range' | 'toggle') {
      if (lifetime.disposed) return
      const selectable = (sid: string) => sessionStates([sid]).get(sid)?.offline === false
      const state = store.getState()
      if (mode === 'range') {
        const anchor = state.anchor ?? currentId()
        store.setState({ selection: new Set(rangeBetween(visibleOrder(), anchor, id, selectable)), anchor: anchor ?? id })
        return
      }
      if (!selectable(id)) return
      const selection = new Set(state.selection)
      if (selection.has(id)) selection.delete(id)
      else selection.add(id)
      store.setState({ selection, anchor: id })
    },
    clearSelection() {
      const state = store.getState()
      if (!lifetime.disposed && (state.selection.size || state.anchor)) store.setState({ selection: new Set(), anchor: null })
    },
    /** 标为未读或已读，由宿主记。 */
    markUnread(id: string, unread: boolean) {
      if (!active()) return
      if (unread) app.workspace.markUnread(id)
      else app.workspace.markRead(id)
    },
    /** 批量置顶：选中的全是已置顶时取消置顶，否则全部置顶。逐条执行，失败的由会话操作各自提示。 */
    async batchPin(ids: readonly string[]) {
      const sessions = ids.map((id) => app.workspace.getSession(id)).filter((s) => !!s)
      const pinned = !sessions.every((s) => s.pinned)
      store.setState({ selection: new Set(), anchor: null })
      for (const session of sessions)
        if (!!session.pinned !== pinned && app.sessionOperations.canOperate(session.id, 'pin'))
          await app.sessionOperations.setPinned(session.id, pinned)
    },
    batchRead(ids: readonly string[]) {
      if (!active()) return
      for (const id of ids) app.workspace.markRead(id)
      store.setState({ selection: new Set(), anchor: null })
    },
    /** 批量归档先确认一次：写明条数、其中带定时任务的会一并删除任务、正在运行的不归档。 */
    requestBatchArchive: (ids: readonly string[]) => requestBatch('archive', ids),
    /** 确认即关闭对话框、清空选择，逐条归档；确认之后又跑起来的会话在会话操作里被拒绝，计为失败。 */
    confirmBatchArchive: () => confirmBatch('archive'),
    /** 批量永久删除先弹破坏性确认框：写明条数、连带删除的已安排任务与独享工作树、以及跳过的运行中会话。 */
    requestBatchDelete: (ids: readonly string[]) => requestBatch('delete', ids),
    /** 确认即关闭对话框、清空选择，逐条永久删除；不可撤销。 */
    confirmBatchDelete: () => confirmBatch('delete'),
    /** 快捷键：按侧栏可见顺序切到上一条或下一条，首尾相接。 */
    openRelative(delta: 1 | -1) {
      open(stepIn(visibleOrder(), currentId(), delta))
    },
    /** 快捷键：侧栏第 n 条（从 1 数，按未折叠分区里可见的行）。 */
    openNth(n: number) {
      open(visibleOrder()[n - 1])
    },
    /** 快捷键：当前会话之后的下一条需要处理的会话（待处理或未读），折叠起来的也算；首尾相接。 */
    openNextAttention() {
      const order = visibleOrder(),
        position = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length)
      const current = currentId(),
        here = current ? position(current) : -1
      const candidates = [...sessionStates(app.workspace.visibleIds())]
        .filter(([id, state]) => id !== current && !state.offline && countsForAttention(state.status))
        .map(([id]) => id)
        .sort((a, b) => position(a) - position(b))
      open(candidates.find((id) => position(id) > here) ?? candidates[0])
    },
    togglePinCurrent() {
      const session = app.workspace.getSession(currentId())
      if (session && app.sessionOperations.canOperate(session.id, 'pin')) void app.sessionOperations.setPinned(session.id, !session.pinned)
    },
    archiveCurrent() {
      const id = currentId()
      if (id && app.sessionOperations.canRequestArchive(id)) void app.sessionOperations.requestArchive(id)
    },
    markCurrentUnread() {
      const session = app.workspace.getSession(currentId())
      if (session && active()) app.workspace.markUnread(session.id)
    },
    dispose() {
      lifetime.dispose()
      for (const release of projectReleases) release()
      projectReleases.clear()
      request++
      scheduleRevision++
      store.setState({ searchOpen: false, dialog: null, busy: false })
    }
  }
}
export type ReactSidebar = ReturnType<typeof createSidebar>

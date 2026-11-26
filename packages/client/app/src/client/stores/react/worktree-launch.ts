import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { canCreateWorktree } from '@/lib/worktree-handoff-entry'
import {
  GitCheckoutBlockedError,
  type gitService,
  type BlockedFileStat,
  type GitComparisonOptions,
  type GitWorkspaceAvailability
} from '@/services/git.service'
import type { ReactApplication } from './application'

export type WorktreeLaunchGit = Pick<
  typeof gitService,
  'probe' | 'status' | 'comparisonOptions' | 'checkout' | 'createBranch'
>

// 外部（终端等）改动没有推送通道，轮询兜底让分支 chip 最终收敛。
const POLL_INTERVAL_MS = 5000

/**
 * 新对话页的启动选择：启动模式写入草稿会话的 worktreePlan，
 * 由发送时延迟创建工作树；分支在本地模式下直接切换项目当前分支，工作树模式下只选基准。
 *
 * 一个窗口只有一个新对话页项目栏，状态跟随最后一次 `track` 的草稿会话；
 * git 可用性按文件夹缓存，分支与未提交数随操作、菜单打开与轮询刷新。
 * 应用内切分支后不另发信号：审阅面板监听仓库与 .git 目录，会自行刷新。
 */
export function createWorktreeLaunch(app: ReactApplication, git: WorktreeLaunchGit) {
  const lifetime = createLifetime((error) => logger.warn('[react:worktree-launch] cleanup failed', error))
  const idle = {
    available: false,
    options: null as GitComparisonOptions | null,
    uncommitted: 0,
    switching: false,
    blockedOpen: false,
    blockedFiles: [] as BlockedFileStat[],
    createOpen: false,
    createPending: false,
    createError: '',
    /** 每次打开新建分支弹窗换一代，表单草稿随之重置。 */
    createRevision: 0
  }
  const store = createStore(() => idle)
  const probes = new Map<string, GitWorkspaceAvailability>()
  let sessionId: string | null = null,
    folder = '',
    ticket = 0,
    owner: object | undefined,
    timer: ReturnType<typeof setInterval> | undefined,
    unsubscribe: (() => void) | undefined
  lifetime.add(() => {
    clearInterval(timer)
    unsubscribe?.()
  })

  const session = () => (sessionId ? app.workspace.store.getState().sessions.get(sessionId) : undefined)
  function folderOf(id: string) {
    const state = app.workspace.store.getState(),
      projectId = state.sessions.get(id)?.projectId
    return projectId ? (state.projects.find((p) => p.id === projectId)?.folderPath ?? '') : ''
  }
  /** 读分支与未提交数；返回时已切走文件夹就丢弃，不把旧仓库的状态写给新项目。 */
  async function reload(target: string) {
    const [options, status] = await Promise.all([git.comparisonOptions(target), git.status(target)])
    if (lifetime.disposed || target !== folder) return
    store.setState({ options, uncommitted: status.changes.length })
    // 「本地文件状态」基准跟随当前分支：外部切分支后同步意向里的基准。
    const current = session(),
      plan = current?.worktreePlan
    if (current && plan?.fromLocalState && plan.baseBranch !== options.currentBranch)
      app.workspace.setWorktreePlan(current.id, { ...plan, baseBranch: options.currentBranch })
  }
  function refresh() {
    const target = folder
    if (!target || !store.getState().available) return
    void reload(target).catch((error) => logger.info('[react:worktree-launch] branch state unavailable', error))
  }
  async function follow(next: string) {
    if (lifetime.disposed || next === folder) return
    folder = next
    const token = ++ticket
    clearInterval(timer)
    timer = undefined
    store.setState({ ...idle, createRevision: store.getState().createRevision })
    if (!next) return
    try {
      let probe = probes.get(next)
      if (!probe) {
        probe = await git.probe(next)
        probes.set(next, probe)
      }
      if (lifetime.disposed || token !== ticket || !probe.available) return
      await reload(next)
      if (lifetime.disposed || token !== ticket) return
      store.setState({ available: true })
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        refresh()
      }, POLL_INTERVAL_MS)
    } catch (error) {
      // 探测或读分支失败（如空仓库）：不显示选择器，回退纯本地体验。
      if (!lifetime.disposed && token === ticket) logger.info('[react:worktree-launch] git unavailable', error)
    }
  }

  return {
    store,
    /** 新对话页项目栏挂载时开始跟随该草稿会话的项目文件夹；返回的释放只撤销自己这一次。 */
    track(id: string) {
      if (lifetime.disposed) return () => {}
      const token = {}
      owner = token
      sessionId = id
      unsubscribe?.()
      unsubscribe = app.workspace.store.subscribe(() => {
        void follow(folderOf(id))
      })
      void follow(folderOf(id))
      return () => {
        if (owner !== token) return
        owner = undefined
        sessionId = null
        unsubscribe?.()
        unsubscribe = undefined
        void follow('')
      }
    },
    refresh,
    canUseWorktree: () => canCreateWorktree(store.getState().options),
    setLocal() {
      const current = session()
      if (current) app.workspace.setWorktreePlan(current.id, undefined)
    },
    setWorktree() {
      const current = session(),
        options = store.getState().options
      if (!current || !options || !canCreateWorktree(options) || current.worktreePlan) return
      // 默认基准是「本地文件状态」（当前分支）；目录与分支名由宿主创建时生成。
      app.workspace.setWorktreePlan(current.id, { baseBranch: options.currentBranch, fromLocalState: true })
    },
    selectLocalState() {
      const current = session(),
        options = store.getState().options,
        plan = current?.worktreePlan
      if (!current || !options || !plan) return
      app.workspace.setWorktreePlan(current.id, { ...plan, baseBranch: options.currentBranch, fromLocalState: true })
    },
    async selectBranch(branch: string) {
      const current = session()
      if (!current) return
      const plan = current.worktreePlan
      if (plan) {
        // 工作树模式只改基准分支（明确指定，脱离「本地文件状态」跟随），不动本地 checkout。
        app.workspace.setWorktreePlan(current.id, { ...plan, baseBranch: branch, fromLocalState: false })
        return
      }
      const target = folder,
        state = store.getState()
      if (!target || state.switching || branch === state.options?.currentBranch) return
      store.setState({ switching: true })
      try {
        await git.checkout(target, branch)
        await reload(target)
      } catch (error) {
        if (lifetime.disposed || target !== folder) return
        if (error instanceof GitCheckoutBlockedError) {
          store.setState({ blockedOpen: true, blockedFiles: error.files })
          return
        }
        // 其余 git 报错（如分支已被别的工作树检出）走 page 模式的错误提示，不静默。
        app.foundation.notices.showNotice('error', error instanceof Error ? error.message : String(error), { page: true })
      } finally {
        if (!lifetime.disposed && target === folder) store.setState({ switching: false })
      }
    },
    closeBlocked() {
      if (!lifetime.disposed) store.setState({ blockedOpen: false })
    },
    openCreate() {
      if (lifetime.disposed || !folder) return
      store.setState((state) => ({ createOpen: true, createError: '', createRevision: state.createRevision + 1 }))
    },
    closeCreate() {
      if (!lifetime.disposed && !store.getState().createPending) store.setState({ createOpen: false, createError: '' })
    },
    /** 创建并检出新分支；失败（重名等）回填弹窗错误并保持打开。 */
    async createBranch(name: string) {
      const target = folder
      if (!target || store.getState().createPending) return
      store.setState({ createPending: true, createError: '' })
      try {
        await git.createBranch(target, name)
        if (lifetime.disposed || target !== folder) return
        store.setState({ createOpen: false })
        refresh()
      } catch (error) {
        if (!lifetime.disposed && target === folder)
          store.setState({ createError: error instanceof Error ? error.message : String(error) })
      } finally {
        if (!lifetime.disposed && target === folder) store.setState({ createPending: false })
      }
    },
    dispose() {
      lifetime.dispose()
      ticket++
      owner = undefined
      sessionId = null
      store.setState({ ...idle })
    }
  }
}
export type ReactWorktreeLaunch = ReturnType<typeof createWorktreeLaunch>

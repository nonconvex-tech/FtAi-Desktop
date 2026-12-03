import { createStore } from 'zustand/vanilla'
import type { SessionService } from '@/services/session.service'
import type { scheduleService } from '@/services/schedule.service'
import type { worktreeService } from '@/services/worktree.service'
import type { NoticeController } from './notices'
import type { ReactWorkspace } from './workspace'
import { logger } from '@/lib/logger'

export interface SessionOperationServices {
  schedules: Pick<typeof scheduleService, 'catalog' | 'transfer'>
  worktree: Pick<typeof worktreeService, 'snapshotState' | 'snapshot' | 'remove'>
  releaseChromeGroup(sessionId: string): void
}
type Action = 'rename' | 'pin' | 'archive' | 'restore' | 'cleanup' | 'delete'
interface ArchiveWindow { pinned: boolean; undo: boolean; resourcesReleased?: boolean }
export interface DeletePromptState {
  sessionId: string
  running: boolean
  taskCount: number
  hasUnsharedWorktree: boolean
}

/** 元数据由宿主确认，操作与撤销窗口归应用实例；行卸载不丢提示或提前清理资源。 */
export function createSessionOperations(workspace: ReactWorkspace,
  service: Pick<SessionService, 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete'>,
  services: SessionOperationServices, notices: NoticeController,
  host: {
    ready(): boolean
    busy(id: string): boolean
    stop?(id: string): boolean
    waitUntilIdle?(id: string): Promise<boolean>
    closeAgentTabs(id: string): void
    t(key: string, params?: Record<string, unknown>): string
  }) {
  const store = createStore<{
    pending: ReadonlyMap<string, Action>; errors: ReadonlyMap<string, { action: Action; error: unknown }>
    archivePrompt: { sessionId: string; count: number; running?: boolean } | null
    deletePrompt: DeletePromptState | null
    /** 归档提示或侧栏选项里点「已归档对话」时递增，由外壳订阅后打开「已归档对话」设置页（同数据源设置的 revealRevision）。 */
    revealArchivedRevision: number
  }>(() => ({ pending: new Map(), errors: new Map(), archivePrompt: null, deletePrompt: null, revealArchivedRevision: 0 }))
  const windows = new Map<string, ArchiveWindow>()
  const releases = new Set<() => void>()
  const requestingArchive = new Set<string>()
  const requestingDelete = new Set<string>()
  let disposed = false
  const unsubscribe = workspace.store.subscribe(state => {
    if (disposed) return
    for (const id of windows.keys()) if (!state.sessions.get(id)?.archived) windows.delete(id)
    const prompt = store.getState().archivePrompt
    if (prompt && (!state.sessions.has(prompt.sessionId) || state.sessions.get(prompt.sessionId)?.archived)) store.setState({ archivePrompt: null })
    const delPrompt = store.getState().deletePrompt
    if (delPrompt && !state.sessions.has(delPrompt.sessionId)) store.setState({ deletePrompt: null })
  })
  const active = () => !disposed && host.ready()
  /** 检查会话绑定的托管工作树是否只归它（排除 `excludeIds`）所有，用于决定永久删除时是否连带删除工作树。 */
  function hasUnsharedWorktree(id: string, excludeIds?: ReadonlySet<string>): boolean {
    const worktree = workspace.getSession(id)?.worktree
    if (!worktree || worktree.cleanupSnapshot || worktree.handoff) return false
    return ![...workspace.store.getState().sessions.values()].some(
      s => s.id !== id && !excludeIds?.has(s.id) && s.worktree?.path === worktree.path
    )
  }
  function canOperate(id: string, action: Action) {
    const session = workspace.getSession(id)
    const archiveAllowed = action === 'delete' ? true : action === 'restore' || action === 'cleanup' ? !!session?.archived : !session?.archived
    return active() && !!session && !session.ephemeralKind && !session.worktree?.handoff && ((action === 'rename' || action === 'pin') || !host.busy(id))
      && !workspace.store.getState().operatingSessionIds.has(id)
      && archiveAllowed
      && (action === 'rename' || !session.pending)
  }
  /** 侧栏用户发起归档：运行中会话也允许点击，经「停止并归档」确认后再停掉并归档（对齐 Codex）。 */
  function canRequestArchive(id: string) {
    if (canOperate(id, 'archive')) return true
    if (!host.stop) return false
    const session = workspace.getSession(id)
    return active() && !!session && !session.ephemeralKind && !session.worktree?.handoff && !session.archived && !session.pending
      && !workspace.store.getState().operatingSessionIds.has(id)
  }
  /** 发起单条永久删除：未归档与已归档会话均可删除；运行中会话经「停止并删除」确认后先停再删。 */
  function canRequestDelete(id: string) {
    if (canOperate(id, 'delete')) return true
    if (!host.stop) return false
    const session = workspace.getSession(id)
    return active() && !!session && !session.ephemeralKind && !session.worktree?.handoff && !session.pending
      && !workspace.store.getState().operatingSessionIds.has(id)
  }
  /** `quiet`：用户没有发起的操作（自动归档）失败时只记日志，不弹提示。 */
  function report(id: string, action: Action, key: string, error: unknown, quiet = false) {
    if (disposed) return
    store.setState(state => ({ errors: new Map(state.errors).set(id, { action, error }) }))
    logger.warn('[react:session-operations] operation failed', { sessionId: id, key, error })
    if (!quiet) notices.showNotice('error', host.t(key, { detail: error instanceof Error ? error.message : String(error) }))
  }
  async function run(id: string, action: Action, key: string, work: () => Promise<void | boolean>, quiet = false) {
    if (!canOperate(id, action)) return false
    const release = workspace.acquireOperation(id)
    if (!release) return false
    releases.add(release)
    store.setState(state => { const errors = new Map(state.errors); errors.delete(id); return { pending: new Map(state.pending).set(id, action), errors } })
    try { const result = await work(); return result !== false && !disposed }
    catch (error) { report(id, action, key, error, quiet); return false }
    finally {
      release()
      releases.delete(release)
      if (!disposed) store.setState(state => { const pending = new Map(state.pending); pending.delete(id); return { pending } })
    }
  }
  async function cleanup(id: string, includeExisting = false, quiet = false) {
    // 项目移除还需清理先前已归档的工作树；同样沿用快照、共享绑定和交接复核。
    if (includeExisting && !windows.has(id) && workspace.getSession(id)?.archived) windows.set(id, { pinned: false, undo: false })
    const window = windows.get(id)
    if (!window || !workspace.getSession(id)?.archived || disposed) return false
    window.undo = false
    return run(id, 'cleanup', 'sidebar.archiveToast.cleanupFailed', async () => {
      if (!window.resourcesReleased) {
        window.resourcesReleased = true
        services.releaseChromeGroup(id)
        host.closeAgentTabs(id)
      }
      const worktree = workspace.getSession(id)?.worktree
      if (!worktree) { windows.delete(id); return }
      // 共享绑定仍有活跃拥有者时不删目录；后续会话替换也必须先迁走绑定。
      if ([...workspace.store.getState().sessions.values()].some(s => s.id !== id && !s.archived && s.worktree?.path === worktree.path)) { windows.delete(id); return }
      const ref = { projectPath: worktree.projectPath, worktreePath: worktree.path, branch: worktree.branch, baseBranch: worktree.baseBranch, worktreeId: worktree.id }
      const stillArchived = () => {
        const current = workspace.getSession(id)
        return active() && current?.archived && current.worktree?.path === worktree.path && current.worktree.id === worktree.id && !current.worktree.handoff
          && ![...workspace.store.getState().sessions.values()].some(s => s.id !== id && !s.archived && s.worktree?.path === worktree.path)
      }
      const state = await services.worktree.snapshotState(ref)
      if (!stillArchived()) return
      if (state.status === 'restorable' && worktree.cleanupSnapshot) { windows.delete(id); return }
      if (state.status !== 'available') throw new Error(host.t(state.status === 'restorable' ? 'worktree.archiveSnapshotMetadataMissing' : state.status === 'gone' ? 'worktree.archiveSnapshotMissing' : 'worktree.archiveStateUnavailable'))
      const snapshot = await services.worktree.snapshot(ref, 'archiveCleanup')
      if (!stillArchived()) return
      workspace.bindWorktree(id, { ...worktree, cleanupSnapshot: { headCommit: snapshot.headCommit, snapshotCommit: snapshot.snapshotCommit, createdAt: Date.now(), reason: 'archive' } })
      // 恢复锚点必须先落盘。落盘失败不删除；卸载或外部恢复后不再开始删除。
      await workspace.flushLocal()
      if (!stillArchived()) return
      try { await services.worktree.remove(ref, true) }
      catch (error) {
        if (!disposed) {
          workspace.bindWorktree(id, { ...worktree, cleanupSnapshot: undefined })
          await workspace.flushLocal().catch(persistError => logger.warn('[react:session-operations] cleanup rollback persistence failed', { sessionId: id, persistError }))
        }
        throw error
      }
      if (!disposed) { windows.delete(id); logger.info('[react:session-operations] archived worktree cleaned', { sessionId: id, path: worktree.path }) }
    }, quiet)
  }
  async function restore(id: string, undo = false) {
    return run(id, 'restore', undo ? 'sidebar.archiveToast.undoFailed' : 'settings.archivedProjects.restoreFailed', async () => {
      const window = windows.get(id)
      await service.unarchive(id)
      if (disposed) return
      workspace.applyMetadata(id, { archived: undefined })
      windows.delete(id)
      // 取消归档只恢复可见性；物理目录留到下一次发送按真实 cwd 决定是否重建。
      if (undo && window?.undo && window.pinned) { await service.pin(id); if (!disposed) workspace.applyMetadata(id, { pinned: true }) }
    })
  }
  function showArchived(id: string) {
    let undoSelected = false
    notices.showNotice('success', '', {
      messageKey: 'sidebar.archiveToast.message',
      actions: [
        { get label() { return host.t('sidebar.archiveToast.undo') }, onClick: () => { undoSelected = true; void restore(id, true) } },
        { get label() { return host.t('sidebar.archiveToast.settings') }, onClick: () => store.setState(state => ({ revealArchivedRevision: state.revealArchivedRevision + 1 })) },
      ],
      onDismiss: reason => { if (!disposed && !undoSelected && reason !== 'scopeDisposed') void cleanup(id) },
    })
  }
  return {
    store, canOperate, canRequestArchive, canRequestDelete, hasUnsharedWorktree, restore, cleanup,
    revealArchived() { if (!disposed) store.setState(state => ({ revealArchivedRevision: state.revealArchivedRevision + 1 })) },
    protectedForQuota(id: string) { return windows.has(id) || store.getState().pending.has(id) },
    rename(id: string, title: string) {
      const text = title.trim()
      if (!text) return Promise.resolve(false)
      return run(id, 'rename', 'sidebar.renameFailed', async () => {
        if (!workspace.getSession(id)?.pending) await service.rename(id, text)
        if (!disposed) workspace.applyMetadata(id, { title: text })
      })
    },
    setPinned(id: string, pinned: boolean) {
      return run(id, 'pin', 'sidebar.pinFailed', async () => {
        await service[pinned ? 'pin' : 'unpin'](id)
        if (!disposed) workspace.applyMetadata(id, { pinned: pinned || undefined })
      })
    },
    /**
     * 批量归档（侧栏多选）：逐条执行，任务已在批量确认里说明过，不再逐条询问；结束后只出一条提示。
     * 全部成功时提示带撤销（与单条同样 6 秒），撤销恢复整批及原来的置顶；有失败时写成功与失败的条数，不给撤销。
     * 提示消失后照单条的规则清理工作树。调用方先剔掉运行中的会话（不替用户停止）。
     */
    async archiveMany(ids: readonly string[]) {
      const archived: string[] = []
      let failed = 0
      for (const id of ids) {
        if (disposed) break
        if (await this.archive(id, true, { silent: true })) archived.push(id)
        else failed++
      }
      if (disposed) return { archived, failed }
      if (!failed && archived.length) {
        let undoSelected = false
        notices.showNotice('success', host.t('sidebar.batch.archived', { count: archived.length }), {
          actions: [{ get label() { return host.t('sidebar.archiveToast.undo') }, onClick: () => { undoSelected = true; void (async () => { for (const id of archived) await restore(id, true) })() } }],
          onDismiss: reason => { if (!disposed && !undoSelected && reason !== 'scopeDisposed') void (async () => { for (const id of archived) await cleanup(id) })() },
        })
      } else if (failed) {
        notices.showNotice('error', host.t('sidebar.batch.archivePartial', { archived: archived.length, failed }), {
          onDismiss: reason => { if (!disposed && reason !== 'scopeDisposed') void (async () => { for (const id of archived) await cleanup(id) })() },
        })
      }
      return { archived, failed }
    },
    /**
     * `unattended`：用户没有发起的归档（自动归档，项目规格文档「自动归档」）。绑着未结束任务的不归档、
     * 也不弹确认；不出提示、没有撤销窗口，归档后立即按规则清理工作树；失败只记日志。
     */
    async archive(id: string, confirmedTasks = false, options?: { immediateCleanup?: boolean; silent?: boolean; unattended?: boolean }) {
      const unattended = !!options?.unattended
      const archived = await run(id, 'archive', 'sidebar.archiveFailed', async () => {
        const session = workspace.getSession(id)!, wasPinned = !!session.pinned
        // 未结束任务会被宿主永久删除；目录读取失败时保留会话，不能按“没有任务”处理。
        const tasks = await services.schedules.catalog()
        if (!active() || host.busy(id) || workspace.getSession(id)?.archived) return false
        const count = tasks.filter(task => task.sessionId === id && task.status !== 'inactive').length
        if (count && unattended) return false
        if (count && !confirmedTasks) { store.setState({ archivePrompt: { sessionId: id, count } }); return false }
        await workspace.hostWritesSettled(id)
        if (!active() || host.busy(id)) return false
        await service.archive(id)
        if (disposed) return
        windows.set(id, { pinned: wasPinned, undo: !unattended })
        if (!unattended) store.setState({ archivePrompt: null })
        workspace.applyMetadata(id, { archived: true, pinned: undefined })
        if (!options?.immediateCleanup && !options?.silent && !unattended) showArchived(id)
      }, unattended)
      return archived && (!(options?.immediateCleanup || unattended) || await cleanup(id, false, unattended))
    },
    /**
     * 用户主动发起单条归档（对齐 Codex）：空闲会话直接走 `archive`；运行中会话先检查定时任务并弹「停止并归档」确认框。
     */
    async requestArchive(id: string) {
      if (!canRequestArchive(id) || requestingArchive.has(id)) return false
      if (!host.busy(id)) return this.archive(id)
      requestingArchive.add(id)
      try {
        const tasks = await services.schedules.catalog()
        if (!active() || workspace.getSession(id)?.archived) return false
        const count = tasks.filter(task => task.sessionId === id && task.status !== 'inactive').length
        if (!host.busy(id)) {
          if (count) { store.setState({ archivePrompt: { sessionId: id, count } }); return false }
          return this.archive(id, true)
        }
        store.setState({ archivePrompt: { sessionId: id, count, running: true } })
        return false
      } catch (error) {
        report(id, 'archive', 'sidebar.archiveFailed', error)
        return false
      } finally {
        requestingArchive.delete(id)
      }
    },
    /** 确认归档弹窗：若会话正在运行（含弹窗打开期间由闲转忙），先停止并等待空闲后再执行归档。 */
    async confirmArchivePrompt() {
      const prompt = store.getState().archivePrompt
      if (!prompt || !active()) return false
      const { sessionId } = prompt
      if (store.getState().pending.has(sessionId)) return false
      if (host.busy(sessionId)) {
        store.setState(state => ({ pending: new Map(state.pending).set(sessionId, 'archive') }))
        try {
          host.stop?.(sessionId)
          const idle = host.waitUntilIdle ? await host.waitUntilIdle(sessionId) : !host.busy(sessionId)
          if (!active()) return false
          if (!idle) {
            report(sessionId, 'archive', 'sidebar.archiveFailed', new Error(host.t('sidebar.stopAndArchiveTimeout')))
            return false
          }
        } finally {
          if (!disposed) store.setState(state => { const pending = new Map(state.pending); pending.delete(sessionId); return { pending } })
        }
      }
      return this.archive(sessionId, true)
    },
    dismissArchivePrompt() { if (!disposed) store.setState({ archivePrompt: null }) },
    /**
     * 永久删除单条会话（须在确认弹窗后调用）：不可撤销，无定时恢复窗口。
     * 先让宿主永久删除磁盘日志与附属记录，再清理前端状态；若绑定了未被其他会话共享的托管工作树，直接删除目录与分支而不留快照。
     */
    async deleteSession(id: string, options?: { silent?: boolean }) {
      type DeleteWorktreeRef = { projectPath: string; worktreePath: string; branch: string; baseBranch: string; worktreeId: string }
      const pendingWorktree: { ref: DeleteWorktreeRef | null } = { ref: null }
      const deleted = await run(id, 'delete', 'sidebar.deleteFailed', async () => {
        const session = workspace.getSession(id)
        if (!session) return false
        const worktree = session.worktree
        const shouldRemove = hasUnsharedWorktree(id)
        await workspace.hostWritesSettled(id)
        if (!active() || host.busy(id)) return false
        await service.delete(id)
        if (disposed) return
        windows.delete(id)
        store.setState(state => ({
          deletePrompt: state.deletePrompt?.sessionId === id ? null : state.deletePrompt,
          archivePrompt: state.archivePrompt?.sessionId === id ? null : state.archivePrompt,
        }))
        workspace.removeSession(id)
        if (shouldRemove && worktree) {
          pendingWorktree.ref = { projectPath: worktree.projectPath, worktreePath: worktree.path, branch: worktree.branch, baseBranch: worktree.baseBranch, worktreeId: worktree.id }
        }
        if (!options?.silent) notices.showNotice('success', host.t('sidebar.deleteToast.message'))
      })
      const ref = pendingWorktree.ref
      if (deleted && !disposed && ref) {
        // 会话本身已永久删除，后续清理工作树失败只提示不回滚会话删除结果。
        try {
          const state = await services.worktree.snapshotState(ref)
          if (!disposed && state.status === 'available') {
            await services.worktree.remove(ref, true)
            logger.info('[react:session-operations] deleted session worktree removed', { sessionId: id, path: ref.worktreePath })
          }
        } catch (error) {
          if (!disposed) {
            logger.warn('[react:session-operations] worktree removal after session delete failed', { sessionId: id, path: ref.worktreePath, error })
            notices.showNotice('error', host.t('sidebar.deleteToast.worktreeCleanupFailed', { detail: error instanceof Error ? error.message : String(error) }))
          }
        }
      }
      return deleted
    },
    /** 批量永久删除（侧栏多选）：不可撤销，逐条执行并在结束后统一出一条提示。 */
    async deleteMany(ids: readonly string[]) {
      const deleted: string[] = []
      let failed = 0
      for (const id of ids) {
        if (disposed) break
        if (await this.deleteSession(id, { silent: true })) deleted.push(id)
        else failed++
      }
      if (disposed) return { deleted, failed }
      if (!failed && deleted.length) {
        notices.showNotice('success', host.t('sidebar.batch.deleted', { count: deleted.length }))
      } else if (failed) {
        notices.showNotice('error', host.t('sidebar.batch.deletePartial', { deleted: deleted.length, failed }))
      }
      return { deleted, failed }
    },
    /** 发起单条永久删除：始终弹破坏性确认框，提前核对运行状态、未结束定时任务与独享工作树。 */
    async requestDelete(id: string) {
      if (!canRequestDelete(id) || requestingDelete.has(id)) return false
      requestingDelete.add(id)
      try {
        const session = workspace.getSession(id)
        if (!session) return false
        const tasks = session.device === undefined ? await services.schedules.catalog() : []
        if (!active() || !workspace.getSession(id)) return false
        const taskCount = tasks.filter(task => task.sessionId === id && task.status !== 'inactive').length
        store.setState({
          deletePrompt: {
            sessionId: id,
            running: host.busy(id),
            taskCount,
            hasUnsharedWorktree: hasUnsharedWorktree(id),
          },
        })
        return true
      } catch (error) {
        report(id, 'delete', 'sidebar.deleteFailed', error)
        return false
      } finally {
        requestingDelete.delete(id)
      }
    },
    /** 确认删除弹窗：若会话正在运行（含弹窗打开期间由闲转忙），先停止并等待空闲后再执行永久删除。 */
    async confirmDeletePrompt() {
      const prompt = store.getState().deletePrompt
      if (!prompt || !active()) return false
      const { sessionId } = prompt
      if (store.getState().pending.has(sessionId)) return false
      if (host.busy(sessionId)) {
        store.setState(state => ({ pending: new Map(state.pending).set(sessionId, 'delete') }))
        try {
          host.stop?.(sessionId)
          const idle = host.waitUntilIdle ? await host.waitUntilIdle(sessionId) : !host.busy(sessionId)
          if (!active()) return false
          if (!idle) {
            report(sessionId, 'delete', 'sidebar.deleteFailed', new Error(host.t('sidebar.stopAndDeleteTimeout')))
            return false
          }
        } finally {
          if (!disposed) store.setState(state => { const pending = new Map(state.pending); pending.delete(sessionId); return { pending } })
        }
      }
      return this.deleteSession(sessionId)
    },
    dismissDeletePrompt() { if (!disposed) store.setState({ deletePrompt: null }) },
    dispose() { if (disposed) return; disposed = true; unsubscribe(); for (const release of releases) release(); releases.clear(); windows.clear(); requestingArchive.clear(); requestingDelete.clear(); store.setState({ pending: new Map(), errors: new Map(), archivePrompt: null, deletePrompt: null }) },
  }
}

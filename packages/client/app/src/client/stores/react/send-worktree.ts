import type { SessionWorktree, WorktreeCreationFailure, WorktreeCreationRequest, WorktreePlan } from '@/types'
import { WorktreeError, type worktreeService, type WorktreeCreateResult } from '@/services/worktree.service'
import { resolveWorktreeSessionCwd } from '@/lib/workspace'
import { genId } from '@/lib/utils'
import { restoreWorktreeFailureMessages } from '@/lib/worktree-failure'
import { logger } from '@/lib/logger'
import type { ReactWorkspace } from './workspace'

export type SendWorktreeService = Pick<typeof worktreeService, 'create' | 'retryCopy' | 'conversationCwdState' | 'snapshotState' | 'ensureConversationCwd' | 'restore'>

/**
 * 发送直接依赖的工作树生命周期。交接只阻断，完整交接控制留在会话操作中迁移。
 * `onCreated` 在工作树绑定并落盘、里程碑卡写好之后调用（埋点用），复制失败后重试成功也算一次。
 */
export function createSendWorktree(workspace: ReactWorkspace, service: SendWorktreeService, t: (key: string, params?: Record<string, unknown>) => string, onCreated?: () => void) {
  function restoreMessages(id: string) {
    const session = workspace.getSession(id)
    if (!session?.worktreeCreationFailure) return
    const copy = structuredClone(session), messages = [...workspace.messages.get(id)]
    if (!restoreWorktreeFailureMessages(copy, messages)) return
    workspace.updateLocal(id, { worktreeCreationFailure: copy.worktreeCreationFailure })
    workspace.updateMessages(id, () => messages)
  }
  async function create(id: string, plan: WorktreePlan, request?: WorktreeCreationRequest, failure?: WorktreeCreationFailure, active: () => boolean = () => true) {
    const session = workspace.getSession(id)
    if (!session) return false
    const projectPath = workspace.store.getState().projects.find(project => project.id === session.projectId)?.folderPath ?? failure?.projectPath
    let phase = failure?.phase ?? 'create', created: WorktreeCreateResult | undefined
    let copiedPaths = failure?.copiedPaths ?? []
    const setupDone = workspace.beginWorktreeSetup(id)
    try {
      await workspace.promote(id)
      if (!active()) return false
      if (!projectPath) throw new Error(t('worktree.projectFolderMissing'))
      const binding = workspace.getSession(id)?.worktree
      created = phase === 'copy' && binding
        ? await service.retryCopy({ projectPath: binding.projectPath, worktreePath: binding.path, branch: binding.branch, baseBranch: binding.baseBranch })
        : await service.create(projectPath, plan.baseBranch, plan.fromLocalState === true, failure?.worktreeName, plan.branchName)
      if (!active()) return false
      phase = 'copy'
      copiedPaths = [...new Set([...copiedPaths, ...created.copiedPaths])].sort()
      workspace.bindWorktree(id, { id: created.worktreeId, path: created.worktreePath, branch: created.branch, baseBranch: created.baseBranch,
        projectPath: created.projectPath, activeWorkspace: { kind: 'managed' }, createdAt: Date.now() })
      if (created.status === 'copyFailed') throw new Error(created.copyFailures.map(item => item.kind === 'file'
        ? t('worktree.copyFileFailed', { path: item.path ?? t('worktree.unknownCopyPath'), detail: item.detail })
        : t('worktree.copyScanFailed', { detail: item.detail })).join('\n'))
      workspace.updateLocal(id, { worktreeCreationFailure: undefined })
      await workspace.flushLocal()
      if (!active()) return false
      // 先持久化成功绑定才显示里程碑、续发；复制失败重试复用原有卡和用户消息。
      const content = [t('worktree.createdCardTitle'), t('worktree.cardCwd', { path: created.worktreePath }),
        t('worktree.cardBranch', { branch: created.branch, base: created.baseBranch }),
        ...(copiedPaths.length ? [t('worktree.copiedIncludeFiles', { count: copiedPaths.length })] : [])].join('\n')
      workspace.updateMessages(id, messages => {
        const noteId = failure?.noteMessageId ?? genId('m-')
        const note = { id: noteId, sessionId: id, role: 'system' as const, content, status: 'done' as const, createdAt: Date.now() }
        return messages.some(message => message.id === noteId) ? messages.map(message => message.id === noteId ? note : message) : [...messages, note]
      })
      onCreated?.()
      return true
    } catch (error) {
      if (!active()) return false
      const detail = error instanceof WorktreeError ? error.detail : error instanceof Error ? error.message : String(error)
      workspace.setWorktreePlan(id, undefined)
      workspace.updateLocal(id, { worktreeCreationFailure: { phase, plan: { ...plan }, projectPath,
        worktreeName: created?.branch ?? (error instanceof WorktreeError ? error.worktreeName : undefined) ?? failure?.worktreeName,
        copiedPaths, noteMessageId: failure?.noteMessageId ?? genId('m-'), detail, request } })
      restoreMessages(id)
      // 只有首条消息触发的创建失败才把新对话标题换成失败标题，从标题栏绑定失败保留原名。
      if (request) workspace.applyMetadata(id, { title: t('worktree.creationFailedSessionTitle') })
      await workspace.flushLocal()
      logger.warn('[react:send] worktree creation failed', { sessionId: id, phase, error })
      return false
    } finally {
      setupDone()
    }
  }
  /** 自动清理后会话真实 cwd 的状态；cwd 可以是工作树根目录下的任意子目录。没有清理快照时不必检查，返回 null。 */
  async function cwdState(id: string) {
    const session = workspace.getSession(id), worktree = session?.worktree
    if (!session || !worktree?.cleanupSnapshot) return null
    return service.conversationCwdState(worktree.path, resolveWorktreeSessionCwd(session) ?? worktree.path)
  }
  /** 真实 cwd 已在：放行；只有快照也确认原工作树完整可用才清掉恢复锚点，不把外部重建的普通目录当作完整 worktree。 */
  async function acknowledge(id: string) {
    const worktree = workspace.getSession(id)?.worktree
    if (!worktree?.cleanupSnapshot) return
    try {
      const snapshot = await service.snapshotState(snapshotRef(worktree))
      if (snapshot.status === 'available') { workspace.bindWorktree(id, { ...worktree, cleanupSnapshot: undefined }); await workspace.flushLocal() }
    } catch (error) { logger.warn('[react:send] worktree snapshot check failed', { sessionId: id, error }) }
  }
  async function ready(id: string) {
    const state = await cwdState(id)
    if (!state) return true
    if (state.status !== 'available') return false
    await acknowledge(id)
    return true
  }
  /**
   * 还原卡的检查：cwd 已被外部重建就放行；
   * 缺失时看快照能否还原，其余情况（cwd 不可用、快照消失、仓库不可达等）一律收敛为 unavailable，原因只进日志。
   */
  async function inspect(id: string): Promise<'available' | 'restorable' | 'unavailable'> {
    const state = await cwdState(id)
    if (!state || state.status === 'available') { await acknowledge(id); return 'available' }
    if (state.status === 'unavailable') { logger.warn('[react:send] conversation cwd unavailable', { sessionId: id, issue: state.issue }); return 'unavailable' }
    const worktree = workspace.getSession(id)?.worktree
    if (!worktree) return 'unavailable'
    const snapshot = await service.snapshotState(snapshotRef(worktree))
    // 根工作树还在、只缺嵌套 cwd 时同样可还原，还原时只补目录。
    if (snapshot.status === 'available' || snapshot.status === 'restorable') return 'restorable'
    logger.warn('[react:send] worktree is not restorable', { sessionId: id, snapshotStatus: snapshot.status, issue: snapshot.issue })
    return 'unavailable'
  }
  async function restore(id: string, active: () => boolean) {
    const session = workspace.getSession(id), worktree = session?.worktree, snapshot = worktree?.cleanupSnapshot
    if (!session || !worktree || !snapshot) return false
    const ref = snapshotRef(worktree)
    const cwd = resolveWorktreeSessionCwd(session) ?? worktree.path, state = await service.snapshotState(ref)
    if (!active()) return false
    const result = state.status === 'available'
      ? { worktreePath: worktree.path, branch: worktree.branch, conversationCwd: await service.ensureConversationCwd(ref, cwd) }
      : await service.restore(ref, snapshot.headCommit, cwd)
    if (!active()) return false
    workspace.bindWorktree(id, { ...worktree, path: result.worktreePath, branch: result.branch, cwd: result.conversationCwd, cleanupSnapshot: undefined })
    await workspace.flushLocal()
    return true
  }
  return { create, ready, inspect, restore, restoreMessages }
}

function snapshotRef(worktree: SessionWorktree) {
  return { projectPath: worktree.projectPath, worktreePath: worktree.path, branch: worktree.branch, baseBranch: worktree.baseBranch, worktreeId: worktree.id }
}

import { createStore } from 'zustand/vanilla'
import type { SessionService } from '@/services/session.service'
import type { scheduleService } from '@/services/schedule.service'
import type { ReactWorkspace } from './workspace'
import type { NoticeController } from './notices'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'

type Stage = 'waiting' | 'history' | 'pin' | 'tasks' | 'local' | 'panels' | 'archive' | 'done'
interface Replacement { newId: string; stage: Stage; error: unknown; running: boolean }
interface Progress { newId: string; pinned: boolean; local: boolean; panels: boolean }

/** 接替事务只接收宿主已分配的目标，不分叉、不发送；同一对失败重试从已确认的步骤续做。 */
export function createSessionReplacements(workspace: ReactWorkspace,
  services: {
    session: Pick<SessionService, 'pin' | 'archive'>
    schedules: Pick<typeof scheduleService, 'transfer'>
    transferSubAgents?: (oldId: string, newId: string) => Promise<number>
  },
  notices: NoticeController, host: {
    ready(): boolean
    occupancy(id: string): Record<string, boolean>
    history(id: string): Promise<boolean>
    canMovePanels(oldId: string, newId: string): boolean
    movePanels(oldId: string, newId: string): void
    archived(id: string): void
    t(key: string, params?: Record<string, unknown>): string
  }) {
  const lifetime = createLifetime(error => logger.warn('[react:session-replacements] cleanup failed', error))
  const store = createStore<{ sessions: ReadonlyMap<string, Replacement> }>(() => ({ sessions: new Map() }))
  const progress = new Map<string, Progress>(), runs = new Map<string, Promise<boolean>>(), releases = new Set<() => void>()
  const active = () => !lifetime.disposed && host.ready()
  const unavailable = () => new Error(host.t('chatWorkspace.replacementUnavailable'))
  const anyTrue = (values: Record<string, boolean>) => Object.values(values).some(Boolean)
  const busy = (id: string) => anyTrue(host.occupancy(id))
  /** 接替前提的每一项，为真表示不满足；判定与失败日志共用这一份，日志才分得清是哪个会话的哪一项。 */
  function blockers(oldId: string, newId: string, localMoved: boolean) {
    const from = workspace.getSession(oldId), to = workspace.getSession(newId)
    return {
      inactive: !active(), sourceMissing: !from, sourcePending: !!from?.pending, targetMissing: !to, targetArchived: !!to?.archived,
      projectMismatch: to?.projectId !== from?.projectId, kindMismatch: to?.ephemeralKind !== from?.ephemeralKind,
      sourceHandoff: !!from?.worktree?.handoff, targetHandoff: !!to?.worktree?.handoff, sourceArchived: !!from?.archived && !localMoved,
      sourceBusy: host.occupancy(oldId), targetBusy: host.occupancy(newId),
    }
  }
  /** 入口拒绝也要让用户知道，否则点发送或重试像没反应；编辑内容还在，旧会话结束后能再提交。应用退出途中不提示。 */
  function refuse(oldId: string, newId: string, blocked: ReturnType<typeof blockers>) {
    logger.warn('[react:session-replacements] replacement refused', { oldId, newId, blockers: blocked })
    if (!blocked.inactive) notices.showNotice('error', host.t(anyTrue(blocked.sourceBusy) ? 'chatWorkspace.replacementSourceBusy' : 'chatWorkspace.replacementUnavailable'))
    return Promise.resolve(false)
  }
  function patch(id: string, value: Partial<Replacement>) {
    if (!lifetime.disposed) store.setState(state => ({ sessions: new Map(state.sessions).set(id, { ...state.sessions.get(id)!, ...value }) }))
  }
  function waitForTarget(id: string): Promise<boolean> {
    return workspace.waitForSession(id, lifetime.signal)
  }
  function replace(oldId: string, newId: string, sourceLease?: () => void): Promise<boolean> {
    const previous = progress.get(oldId), result = store.getState().sessions.get(oldId)
    if (result?.stage === 'done') return Promise.resolve(active() && result.newId === newId)
    if (previous && previous.newId !== newId) return Promise.resolve(false)
    if (runs.has(oldId)) return previous?.newId === newId ? runs.get(oldId)! : Promise.resolve(false)
    const source = workspace.getSession(oldId), blocked = blockers(oldId, newId, !!previous?.local)
    // 入口只看旧会话：目标此时可能还没进目录，由后面的等待和核对负责。
    if (oldId === newId || !source || blocked.inactive || blocked.sourcePending || blocked.sourceHandoff || blocked.sourceArchived || anyTrue(blocked.sourceBusy)) return refuse(oldId, newId, blocked)
    // 编辑重发把分叉前取得的占用直接交进来，不能先释放再抢占而留下发送窗口。
    let releaseSource: (() => void) | null
    if (!sourceLease) releaseSource = workspace.acquireOperation(oldId)
    else releaseSource = workspace.ownsOperation(oldId, sourceLease) ? sourceLease : null
    if (!releaseSource) return refuse(oldId, newId, blocked)
    releases.add(releaseSource)
    const step = previous ?? { newId, pinned: false, local: false, panels: false }
    progress.set(oldId, step)
    patch(oldId, { newId, stage: 'waiting', error: null, running: true })
    let releaseTarget: (() => void) | undefined
    const operation = (async () => {
      try {
        if (!await waitForTarget(newId)) { if (active()) throw unavailable(); return false }
        if (!active()) return false
        const target = workspace.getSession(newId)!
        if (target.pending || target.archived || target.projectId !== source.projectId || target.ephemeralKind !== source.ephemeralKind || target.worktree?.handoff || busy(newId)) throw unavailable()
        releaseTarget = workspace.acquireOperation(newId) ?? undefined
        if (!releaseTarget) throw unavailable()
        releases.add(releaseTarget)
        const check = () => {
          const { sourceBusy, targetBusy, ...flags } = blockers(oldId, newId, step.local)
          if (anyTrue(flags) || anyTrue(sourceBusy) || anyTrue(targetBusy)) throw unavailable()
        }
        await workspace.hostWritesSettled(oldId); await workspace.hostWritesSettled(newId); check()
        patch(oldId, { stage: 'history' })
        if (!await host.history(newId)) throw unavailable()
        check()
        if (!step.local && !workspace.canTransferLocalState(oldId, newId)) throw unavailable()
        if (!step.panels && !host.canMovePanels(oldId, newId)) throw unavailable()
        if (!step.pinned && source.pinned && !source.ephemeralKind) {
          patch(oldId, { stage: 'pin' }); await services.session.pin(newId); check()
          workspace.applyMetadata(newId, { pinned: true }); step.pinned = true
        }
        patch(oldId, { stage: 'tasks' })
        // 迁移只处理仍挂在旧会话上的行；重试必须再核对失败期间新增的任务。
        // 不反向补偿：那可能把接手方自己新建的任务也搬走。宿主确认后才允许归档。
        await services.schedules.transfer(oldId, newId); check()
        // 仅当分叉出的新会话确实继承了子 Agent 时才交接归属；普通无子 Agent 对话零额外 RPC。
        if (services.transferSubAgents && workspace.messages.get(newId).some(message => message.blocks?.some(block => block.type === 'subagent'))) {
          await services.transferSubAgents(oldId, newId); check()
        }
        patch(oldId, { stage: 'local' })
        if (!step.local) {
          if (!workspace.transferLocalState(oldId, newId)) throw unavailable()
          step.local = true
        }
        await workspace.flushLocal(); check()
        if (!step.panels) {
          if (!host.canMovePanels(oldId, newId)) throw unavailable()
          patch(oldId, { stage: 'panels' }); host.movePanels(oldId, newId); step.panels = true
        }
        // 侧聊不夺主会话选择；主会话只在用户仍停留来源时接替，不抢回后来切到的 C。
        if (!source.ephemeralKind && workspace.store.getState().currentSessionId === oldId) workspace.selectSession(newId)
        patch(oldId, { stage: 'archive' }); check()
        if (!workspace.getSession(oldId)?.archived) {
          try { await services.session.archive(oldId) }
          catch (error) { if (!workspace.getSession(oldId)?.archived) throw error }
        }
        if (!active()) return false
        workspace.applyMetadata(oldId, { archived: true, pinned: undefined })
        host.archived(oldId)
        patch(oldId, { stage: 'done', error: null })
        logger.info('[react:session-replacements] replacement completed', { oldId, newId })
        return true
      } catch (error) {
        if (!lifetime.disposed) {
          patch(oldId, { error })
          logger.warn('[react:session-replacements] replacement failed', { oldId, newId, stage: store.getState().sessions.get(oldId)?.stage, blockers: blockers(oldId, newId, step.local), error })
          notices.showNotice('error', host.t('chatWorkspace.replacementFailed', { detail: error instanceof Error ? error.message : String(error) }), {
            actions: [{ get label() { return host.t('common.retry') }, onClick: () => { void replace(oldId, newId) } }],
          })
        }
        return false
      } finally {
        releaseSource(); releases.delete(releaseSource)
        releaseTarget?.(); if (releaseTarget) releases.delete(releaseTarget)
        runs.delete(oldId); patch(oldId, { running: false })
      }
    })()
    runs.set(oldId, operation)
    return operation
  }
  return { store, replace,
    dispose() { if (lifetime.disposed) return; lifetime.dispose(); for (const release of releases) release(); releases.clear(); progress.clear(); runs.clear(); store.setState({ sessions: new Map() }) },
  }
}

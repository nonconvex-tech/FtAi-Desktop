import { createStore } from 'zustand/vanilla'
import { logger } from '@/lib/logger'
import type { Session } from '@/types'
import { endedInError, isUnread } from '@/lib/sidebar-sessions'
import type { ReactWorkspace } from './workspace'
import type { createSessionOperations } from './session-operations'

type ReactSessionOperations = ReturnType<typeof createSessionOperations>

/** 可选的天数，0 是关闭（默认）。 */
export const AUTO_ARCHIVE_DAYS = [0, 7, 14, 30, 90] as const
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_DAYS)[number]

const DAY = 24 * 60 * 60 * 1000
/** 之后每隔多久检查一次。 */
const EVERY = 6 * 60 * 60 * 1000
/**
 * 启动后等多久做第一次检查：目录到了以后，运行状态、待审批与已读状态还在陆续到，立刻检查可能把正在等用户的会话当成空闲。
 */
const FIRST_DELAY = 60 * 1000
/** 一次最多归档的条数。 */
const PER_RUN = 50

export interface AutoArchivePreferences {
  read(): string | null
  write(days: AutoArchiveDays): void
}

/**
 * 自动归档不活跃的对话。界面执行，归档沿用 session-operations 的无人值守归档
 * （不出提示、立即清理工作树、绑着未结束任务的不归档）。
 *
 * - 不活跃按最近发送时间（`updatedAt`）算。
 * - 跳过：置顶的、当前打开的、远程设备上的、运行中的、有待审批或待输入的、出错或未读的。
 * - 应用就绪、目录到齐后等 {@link FIRST_DELAY} 检查一次，之后每 {@link EVERY} 一次；用户打开或改了天数时立即检查一次。
 *   每次最多 {@link PER_RUN} 条，最久没动的先归档。同一时间只跑一次。
 */
export function createAutoArchive(
  workspace: ReactWorkspace,
  operations: ReactSessionOperations,
  host: {
    ready(): boolean
    busy(id: string): boolean
    /** 有待审批或待输入的请求挂着。 */
    asking(id: string): boolean
  },
  preferences: AutoArchivePreferences
) {
  const store = createStore(() => ({ days: readDays() }))
  let disposed = false,
    sweeping = false,
    started = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function readDays(): AutoArchiveDays {
    try {
      const value = Number(preferences.read())
      return (AUTO_ARCHIVE_DAYS as readonly number[]).includes(value) ? (value as AutoArchiveDays) : 0
    } catch {
      return 0
    }
  }
  /** 单个会话此刻是否该归档；开关关闭时一律不该。 */
  function eligible(s: Session, now: number) {
    const days = store.getState().days
    return (
      !!days &&
      s.updatedAt < now - days * DAY &&
      !s.pinned &&
      s.id !== workspace.store.getState().currentSessionId &&
      s.device === undefined &&
      !s.worktreeCreationFailure &&
      !isUnread(s.readState) &&
      !endedInError(s.readState) &&
      !host.busy(s.id) &&
      !host.asking(s.id) &&
      operations.canOperate(s.id, 'archive')
    )
  }
  /** 这一刻该归档的会话，最久没动的在前。 */
  function candidates(now: number) {
    const sessions = workspace.store.getState().sessions
    return workspace
      .visibleIds()
      .map((id) => sessions.get(id)!)
      .filter((s) => eligible(s, now))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, PER_RUN)
  }
  async function sweep(now = Date.now()) {
    if (disposed || sweeping || !host.ready() || !workspace.store.getState().ready) return 0
    sweeping = true
    let archived = 0
    try {
      for (const session of candidates(now)) {
        if (disposed || !store.getState().days) break
        // 排队期间状态可能变了（用户打开了它、它开始运行），归档前再按同样的条件核对一次
        if (!eligible(session, now)) continue
        if (await operations.archive(session.id, false, { unattended: true })) archived++
      }
      if (archived) logger.info('[react:auto-archive] archived inactive chats', { archived })
    } finally {
      sweeping = false
    }
    return archived
  }
  function schedule(delay: number) {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (disposed) return
      void sweep().catch((error) => logger.warn('[react:auto-archive] sweep failed', error))
      schedule(EVERY)
    }, delay)
  }
  let unsubscribe = () => {}
  return {
    store,
    sweep,
    /** 应用就绪后调用一次：目录到齐才开始计时，之前不检查。 */
    start() {
      if (started || disposed) return
      const begin = () => {
        if (started || disposed || !workspace.store.getState().ready) return
        started = true
        unsubscribe()
        schedule(FIRST_DELAY)
      }
      unsubscribe = workspace.store.subscribe(begin)
      begin()
    },
    /** 改天数：只记在本机；打开或改了天数且已经开始计时时立即检查一次。 */
    setDays(days: AutoArchiveDays) {
      if (disposed || days === store.getState().days) return
      store.setState({ days })
      try {
        preferences.write(days)
      } catch (error) {
        logger.warn('[react:auto-archive] preference failed', error)
      }
      if (days && started) schedule(0)
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      if (timer) clearTimeout(timer)
    }
  }
}

export type ReactAutoArchive = ReturnType<typeof createAutoArchive>

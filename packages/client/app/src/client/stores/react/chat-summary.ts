import { createStore } from 'zustand/vanilla'
import type { gitService } from '@/services/git.service'
import type { LayoutPreferencesService } from '@/services/layout-preferences.service'
import { displayFileName } from '@/lib/path-display'
import type { Session } from '@/types'

const CARD_WIDTH = 272
const CARD_GUTTER = 24
const CHAT_COLUMN_MIN_WIDTH = 560
/** 卡片宽度、卡片一侧留白与聊天列最小宽度之和；窄于这个宽度时卡片不常驻，只在点开时盖在聊天上。 */
export const CHAT_SUMMARY_MIN_PANE_WIDTH = CARD_WIDTH + CARD_GUTTER + CHAT_COLUMN_MIN_WIDTH
/** git 状态每个范围取一页的条数，超出时按范围的总数估算。 */
const STATUS_PAGE = 200

export type ChatSummaryGit = Pick<typeof gitService, 'probe' | 'statusPage'>

/**
 * 聊天区摘要卡片的开合。宽屏时 `open` 是用户的偏好，跨重启保留，卡片常驻并让出聊天列的位置；
 * 窄屏时偏好不生效，点开是一次性的 `peek`，点到卡片外、按 Esc 或宽度变化时收起，不改偏好。
 */
export function createChatSummary(preferences?: LayoutPreferencesService, git?: ChatSummaryGit) {
  const store = createStore(() => ({ open: preferences?.readChatSummaryOpen?.() ?? true, wide: true, peek: false }))
  return {
    store,
    setWide(wide: boolean) { if (wide !== store.getState().wide) store.setState({ wide, peek: false }) },
    toggle() {
      const { wide, open, peek } = store.getState()
      if (!wide) { store.setState({ peek: !peek }); return }
      store.setState({ open: !open })
      preferences?.writeChatSummaryOpen?.(!open)
    },
    closePeek() { if (store.getState().peek) store.setState({ peek: false }) },
    /** 工作目录里有改动的文件数；不是 git 仓库或读不到时为 null，界面不显示「变更」。暂存区和工作区都有改动的文件只算一次。 */
    async changedFiles(cwd: string): Promise<number | null> {
      if (!git || !(await git.probe(cwd)).available) return null
      const [staged, unstaged] = await Promise.all([git.statusPage(cwd, 'staged', 0, STATUS_PAGE), git.statusPage(cwd, 'unstaged', 0, STATUS_PAGE)])
      return Math.max(new Set([...staged.changes, ...unstaged.changes].map(change => change.path)).size, staged.total, unstaged.total)
    },
  }
}
export type ChatSummary = ReturnType<typeof createChatSummary>
export const chatSummaryVisible = (state: ReturnType<ChatSummary['store']['getState']>) => state.wide ? state.open : state.peek

/**
 * 工作区这一块的标题，不显示时为 null。不在项目内时工作目录多半是用户没选过的默认目录，名字没有信息量，
 * 只有能统计「变更」（目录是 git 仓库）时才用目录名说明改动在哪。
 */
export function chatSummaryWorkspaceTitle(session: Pick<Session, 'projectId' | 'cwd'>, projectName: string | undefined, hasChanges: boolean): string | null {
  if (!session.projectId && !hasChanges) return null
  return projectName ?? (session.cwd ? displayFileName(session.cwd) : '')
}

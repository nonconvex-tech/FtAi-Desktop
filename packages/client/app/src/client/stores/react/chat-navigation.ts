import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { normalizeSessionProjectId } from '@/lib/session-project'
import { logger } from '@/lib/logger'
import type { ReactWorkspace } from './workspace'
import type { ReactSideChats } from './side-chats'
import type { createNotifications } from './notifications'

/** 聊天的显式定位入口；不等待历史再切页，避免旧读取完成时夺回用户后来选择的会话。 */
export function createChatNavigation(workspace: ReactWorkspace, sides: ReactSideChats, notifications: ReturnType<typeof createNotifications>, ready: () => boolean, visible?: (id: string) => boolean) {
  const lifetime = createLifetime(error => logger.warn('[react:chat-navigation] cleanup failed', error))
  const store = createStore(() => ({ revealRevision: 0, focusedSessionId: null as string | null }))
  let routing = false
  function reveal(id: string) { store.setState(state => ({ revealRevision: state.revealRevision + 1, focusedSessionId: id })) }
  function openSession(id: string, options?: { readOnlyArchived?: boolean }) {
    const session = workspace.getSession(id)
    if (lifetime.disposed || !ready() || !session || (session.archived && (!options?.readOnlyArchived || !!session.ephemeralKind))) return false
    if (session.ephemeralKind === 'sideChat') {
      const tab = [...sides.store.getState().tabs.values()].find(tab => tab.sessionId === id)
      if (!tab || !workspace.selectSession(tab.sourceId)) return false
      sides.show(tab.id)
    } else {
      if (!(session.archived ? workspace.previewArchivedSession(id) : workspace.selectSession(id))) return false
      sides.markRead(id)
      // 同一会话再次定位也应清未读，selectSession 的同 id 快路不会更新它。
      workspace.markRead(id)
    }
    reveal(id)
    return true
  }
  function routeNotification() {
    if (routing || lifetime.disposed || !ready()) return
    const id = notifications.store.getState().targetSessionId
    if (!id) return
    routing = true
    try {
      // 有效目录到齐后只消费一次；已删除、归档或不归本窗口的侧聊不强行恢复。
      notifications.consumeTarget(id)
      openSession(id)
    } finally { routing = false }
  }
  lifetime.add(notifications.store.subscribe(routeNotification))
  return {
    store, openSession, routeNotification,
    /** `device` 只在不进项目时用：在那台远程设备上开无项目对话；进项目时跟着项目的设备。 */
    newChat(projectId?: string | null, device?: string) {
      const current = workspace.getSession(workspace.store.getState().currentSessionId)
      const target = projectId === undefined ? normalizeSessionProjectId(current?.projectId) : normalizeSessionProjectId(projectId, normalizeSessionProjectId(current?.projectId))
      if (lifetime.disposed || !ready() || !workspace.newChat(target, target === null ? device : undefined)) return false
      reveal(workspace.store.getState().currentSessionId!)
      return true
    },
    focus(id: string) {
      const main = workspace.store.getState().currentSessionId
      if (!lifetime.disposed && (visible ? visible(id) : id === main || id === sides.visibleSession(main)) && store.getState().focusedSessionId !== id) store.setState({ focusedSessionId: id })
    },
    dispose() { lifetime.dispose(); store.setState({ focusedSessionId: null }) },
  }
}

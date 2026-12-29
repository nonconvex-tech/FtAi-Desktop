import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { normalizeSessionProjectId } from '@/lib/session-project'
import { logger } from '@/lib/logger'
import type { MessageTarget } from '@/lib/session-search'
import type { ReactWorkspace } from './workspace'
import type { ReactSideChats } from './side-chats'
import type { createNotifications } from './notifications'

/** 打开会话后要滚到的消息；由那个会话的消息列表在历史读完后执行，执行过就清掉。 */
export type SessionMessageTarget = MessageTarget & { sessionId: string }

/** 聊天的显式定位入口；不等待历史再切页，避免旧读取完成时夺回用户后来选择的会话。 */
export function createChatNavigation(workspace: ReactWorkspace, sides: ReactSideChats, notifications: ReturnType<typeof createNotifications>, ready: () => boolean, visible?: (id: string) => boolean) {
  const lifetime = createLifetime(error => logger.warn('[react:chat-navigation] cleanup failed', error))
  const store = createStore(() => ({ focusedSessionId: null as string | null, target: null as SessionMessageTarget | null }))
  let routing = false
  /** 选中一个会话并露出主对话。外壳接上后，选会话与回到首页是同一次导航（attachOpener）；没有外壳时只选会话。 */
  const selectOnly = (select: () => boolean) => select()
  let open = selectOnly
  // 每次显式打开都换掉上一次的定位：没等到历史就又打开别的会话时，旧的不能在之后切回来时突然生效。
  function focusOpened(id: string | null, target?: MessageTarget) {
    store.setState({ focusedSessionId: id, target: id && target ? { sessionId: id, ...target } : null })
  }
  function openSession(id: string, options?: { readOnlyArchived?: boolean; target?: MessageTarget }) {
    const session = workspace.getSession(id)
    if (lifetime.disposed || !ready() || !session || (session.archived && (!options?.readOnlyArchived || !!session.ephemeralKind))) return false
    return open(() => {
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
      focusOpened(id, options?.target)
      return true
    })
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
    /** 只定位、不切页：会话由托管它的页面（定时任务）自己显示。 */
    locate(target: SessionMessageTarget) { store.setState({ target }) },
    finishTarget(target: SessionMessageTarget) { if (store.getState().target === target) store.setState({ target: null }) },
    attachOpener(opener: typeof open) { open = opener; return () => { if (open === opener) open = selectOnly } },
    /**
     * 两项都不给时（全局的「新对话」）接着当前会话的项目；它没有项目时留在它所在的设备上，在哪台机器上干活就继续在哪台。
     * `projectId` 为 null 是不进项目，这时 `device` 是远程设备，不给就在本机；进项目时跟着项目的设备。
     */
    newChat(projectId?: string | null, device?: string) {
      const current = workspace.getSession(workspace.store.getState().currentSessionId)
      const fallback = normalizeSessionProjectId(current?.projectId)
      const target = projectId === undefined ? fallback : normalizeSessionProjectId(projectId, fallback)
      const place = projectId === undefined && device === undefined ? current?.device : device
      if (lifetime.disposed || !ready()) return false
      return open(() => {
        if (!workspace.newChat(target, target === null ? place : undefined)) return false
        focusOpened(workspace.store.getState().currentSessionId)
        return true
      })
    },
    focus(id: string) {
      const main = workspace.store.getState().currentSessionId
      if (!lifetime.disposed && (visible ? visible(id) : id === main || id === sides.visibleSession(main)) && store.getState().focusedSessionId !== id) store.setState({ focusedSessionId: id })
    },
    dispose() { lifetime.dispose(); store.setState({ focusedSessionId: null, target: null }) },
  }
}

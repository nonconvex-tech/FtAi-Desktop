import { logger } from '@/lib/logger'
import { createStore } from 'zustand/vanilla'
import type { NotificationService } from '@/services/notification.service'

const AUTOMATIONS = {}

/** 系统通知继续经原服务执行防打扰和可用性检查；应用实例只拥有点击订阅与待定位会话。 */
export function createNotifications(service: NotificationService) {
  const store = createStore<{ targetSessionId: string | null }>(() => ({ targetSessionId: null }))
  const callbacks = new Map<string, { owner: object; active(): boolean; onClick(): void }>()
  let unlisten: (() => void) | undefined
  let disposed = false
  /** 销毁后的通知请求一律视为未展示。 */
  const guard = <Args extends unknown[]>(send: (...args: Args) => Promise<boolean>) =>
    (...args: Args) => (disposed ? Promise.resolve(false) : send(...args))
  return {
    store,
    target(sessionId: string) { if (!disposed && sessionId) store.setState({ targetSessionId: sessionId }) },
    connect() {
      if (unlisten || disposed) return
      unlisten = service.onClicked(payload => {
        if (disposed) return
        if ('tag' in payload) {
          const target = callbacks.get(payload.tag); callbacks.delete(payload.tag)
          if (target?.active()) { try { target.onClick() } catch (error) { logger.warn('[react:notification] feature click failed', error) } }
          return
        }
        if (typeof payload.sessionId === 'string' && payload.sessionId) store.setState({ targetSessionId: payload.sessionId })
      })
    },
    clearFeature(owner: object) { for (const [tag, target] of callbacks) if (target.owner === owner) callbacks.delete(tag) },
    async notifyFeature(owner: object, notification: { title: string; body: string; onClick?(): void }, active: () => boolean) {
      if (disposed || !active()) return false
      const tag = notification.onClick ? crypto.randomUUID() : undefined
      if (tag && notification.onClick) callbacks.set(tag, { owner, active, onClick: notification.onClick })
      try {
        const shown = await service.show({ title: notification.title, body: notification.body, urgency: 'normal', onlyWhenBackground: true, tag })
        if ((!shown || !active()) && tag) callbacks.delete(tag)
        return shown && active()
      } catch (error) { if (tag) callbacks.delete(tag); throw error }
    },
    show: guard((options: Parameters<NotificationService['show']>[0]) => service.show(options)),
    notifyTurnCompleted: guard((params: Parameters<NotificationService['notifyTurnCompleted']>[0]) => service.notifyTurnCompleted(params)),
    notifyApprovalRequired: guard((params: Parameters<NotificationService['notifyApprovalRequired']>[0]) => service.notifyApprovalRequired(params)),
    /** 给了 onClick 时点击走它（如回到已安排页），不再按会话在首页打开。 */
    async notifyAutomationCompleted(params: Parameters<NotificationService['notifyAutomationCompleted']>[0], onClick?: () => void) {
      if (disposed) return false
      if (!onClick) return service.notifyAutomationCompleted(params)
      const tag = crypto.randomUUID()
      callbacks.set(tag, { owner: AUTOMATIONS, active: () => !disposed, onClick })
      try {
        const shown = await service.notifyAutomationCompleted({ ...params, tag })
        if (!shown) callbacks.delete(tag)
        return shown
      } catch (error) { callbacks.delete(tag); throw error }
    },
    consumeTarget(sessionId: string) {
      if (!disposed && store.getState().targetSessionId === sessionId) store.setState({ targetSessionId: null })
    },
    dispose() {
      if (disposed) return
      disposed = true; callbacks.clear()
      try { unlisten?.() } finally { store.setState({ targetSessionId: null }) }
    },
  }
}

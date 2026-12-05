import { Fragment, useMemo, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import { Button, Toaster, type ToastItem } from '@ftai/design-system'
import type { ReactApplication } from '@/stores/react/application'
import type { NoticeDismissReason } from '@/types/notice'
import { logger } from '@/lib/logger'

/**
 * 把提示控制器的列表交给设计系统的 Toaster：叠放、倒数、悬停暂停与退场归 Toaster，到点或用户关闭时回调控制器移出。
 * 账号页整体、以及带 `page` 的提示（部分设置子页与弹窗）把提示区下移到顶栏下方。
 */
export function NoticeToast({ application, page = false }: { application: ReactApplication; page?: boolean }) {
  const controller = application.foundation.notices
  const notices = useStore(controller.store, state => state.notices)
  const messages = application.foundation.messages
  // 切换语言时重算：操作的文字与句子都随语言变
  const locale = useSyncExternalStore(messages.subscribe, messages.getSnapshot, messages.getSnapshot)
  const toasts = useMemo<ToastItem[]>(() => {
    // 操作抛错时不让异常冒到事件处理之外，换成一条失败提示
    const guarded = (run: () => void) => () => {
      try { run() } catch (error) {
        logger.error('[react:notice] action failed', error)
        controller.showNotice('error', messages.t('shell.noticeActionFailed'))
      }
    }
    return notices.map((notice) => {
      const base = { id: notice.id, type: notice.type, duration: notice.durationMs, closeButton: !!notice.actions }
      if (notice.messageKey) {
        // 操作是句子里的可点击词（action1 / action2 插槽），点击后由控制器执行并关闭这一条
        const inline = notice.actions?.map((action, index) => (
          <Button key={index} variant="link" size="sm" onClick={guarded(() => controller.runAction(notice.id, index))}>{action.label}</Button>
        )) ?? []
        const parts = messages.renderParts(notice.messageKey, { action1: inline[0] ?? null, action2: inline[1] ?? null })
        return { ...base, message: parts.map((part, index) => <Fragment key={index}>{part}</Fragment>) }
      }
      const action = notice.actions?.[0]
      // Toaster 先回调关闭（控制器以 action 移出）再执行这里的 onClick，所以直接调用操作本身
      return { ...base, message: notice.message, action: action && { label: action.label, onClick: guarded(action.onClick) } }
    })
  }, [notices, controller, messages, locale])
  return (
    <Toaster
      toasts={toasts}
      onDismiss={(id, reason: NoticeDismissReason) => controller.dismissNotice(id as number, reason)}
      className={page || notices.some(notice => notice.page) ? 'top-12' : undefined}
    />
  )
}

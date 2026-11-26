import { createStore } from 'zustand/vanilla'
import type { Notice, NoticeDismissReason, NoticeOptions, NoticeType } from '@/types/notice'

/** 提示只由其所有者持有：普通提示 2.4 秒、带操作 6 秒，旧卡片的回调不能关闭新卡片。 */
export function createNotices() {
  const store = createStore<{ notice: Notice | null }>(() => ({ notice: null }))
  let timer: ReturnType<typeof setTimeout> | undefined
  let nextId = 0
  let disposed = false
  function dismissNotice(id?: number, reason: NoticeDismissReason = 'close') {
    if (disposed && store.getState().notice === null) return
    if (id !== undefined && store.getState().notice?.id !== id) return
    clearTimeout(timer)
    timer = undefined
    const current = store.getState().notice
    store.setState({ notice: null })
    current?.onDismiss?.(reason)
  }
  return {
    store, dismissNotice,
    showNotice(type: NoticeType, message: string, options: NoticeOptions = {}) {
      if (disposed) return
      const previous = store.getState().notice
      clearTimeout(timer)
      const id = ++nextId
      const actions = options.actions?.filter(action => action.label.length > 0)
      store.setState({ notice: {
        id, type, message, messageKey: options.messageKey,
        actions: actions?.length ? actions : undefined, page: options.page,
        dismiss: (reason = 'close') => dismissNotice(id, reason), onDismiss: options.onDismiss,
      } })
      timer = setTimeout(() => { dismissNotice(id, 'timeout') }, options.durationMs ?? (actions?.length ? 6_000 : 2_400))
      // 先发布新提示再通知旧所有者，回调里再发提示时也能正确替换、清计时器。
      previous?.onDismiss?.('replaced')
    },
    runAction(id: number, index: number) {
      const current = store.getState().notice
      if (disposed || current?.id !== id) return
      const action = current.actions?.[index]
      if (!action) return
      try { action.onClick() } finally { current.dismiss('action') }
    },
    dispose() {
      if (disposed) return
      disposed = true
      dismissNotice(undefined, 'scopeDisposed')
    },
  }
}
export type NoticeController = ReturnType<typeof createNotices>

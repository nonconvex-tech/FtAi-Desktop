import { createStore } from 'zustand/vanilla'
import type { Notice, NoticeDismissReason, NoticeOptions, NoticeType } from '@/types/notice'

/** 同时最多 3 条，与设计系统 Toaster 的叠放上限一致。 */
const MAX_NOTICES = 3

/**
 * 提示列表只由控制器持有，最新的在前：第 4 条进来时最旧的一条以 `replaced` 移出，旧卡片的回调不能关闭别的卡片。
 * 显示时长在这里定（普通 2.4 秒、带操作 6 秒），倒数、悬停暂停与退场归展示层（NoticeToast → Toaster），到点由它回调 dismissNotice。
 */
export function createNotices() {
  const store = createStore<{ notices: readonly Notice[] }>(() => ({ notices: [] }))
  let nextId = 0
  let disposed = false
  function dismissNotice(id: number, reason: NoticeDismissReason = 'close') {
    const current = store.getState().notices
    const notice = current.find(item => item.id === id)
    if (!notice) return
    store.setState({ notices: current.filter(item => item !== notice) })
    notice.onDismiss?.(reason)
  }
  return {
    store, dismissNotice,
    showNotice(type: NoticeType, message: string, options: NoticeOptions = {}) {
      if (disposed) return
      const id = ++nextId
      const actions = options.actions?.filter(action => action.label.length > 0)
      const notice: Notice = {
        id, type, message, messageKey: options.messageKey,
        actions: actions?.length ? actions : undefined, page: options.page,
        durationMs: options.durationMs ?? (actions?.length ? 6_000 : 2_400),
        dismiss: (reason = 'close') => dismissNotice(id, reason), onDismiss: options.onDismiss,
      }
      const current = store.getState().notices
      store.setState({ notices: [notice, ...current.slice(0, MAX_NOTICES - 1)] })
      // 先发布新列表再通知被挤出的所有者，回调里再发提示时也能正确排进列表。
      for (const dropped of current.slice(MAX_NOTICES - 1)) dropped.onDismiss?.('replaced')
    },
    /** 执行第 index 个操作后关闭这一条；提示已不在列表里（到点、被挤出）时不执行。 */
    runAction(id: number, index: number) {
      const notice = store.getState().notices.find(item => item.id === id)
      if (disposed || !notice) return
      const action = notice.actions?.[index]
      if (!action) return
      try { action.onClick() } finally { notice.dismiss('action') }
    },
    dispose() {
      if (disposed) return
      disposed = true
      const current = store.getState().notices
      store.setState({ notices: [] })
      for (const notice of current) notice.onDismiss?.('scopeDisposed')
    },
  }
}
export type NoticeController = ReturnType<typeof createNotices>

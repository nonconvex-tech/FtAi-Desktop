import { expect, it, vi } from 'vitest'
import { createNotices } from '@/stores/react/notices'

it('卸载使用 scopeDisposed，回调不能在已销毁的作用域里重建提示', () => {
  const notices = createNotices()
  const dismissed = vi.fn(() => { notices.showNotice('success', 'late') })
  notices.showNotice('success', 'first', { onDismiss: dismissed })
  notices.dispose()
  notices.dispose()
  expect(dismissed).toHaveBeenCalledExactlyOnceWith('scopeDisposed')
  expect(notices.store.getState().notices).toHaveLength(0)
})


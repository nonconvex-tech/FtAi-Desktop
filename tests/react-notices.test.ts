import { afterEach, expect, it, vi } from 'vitest'
import { createNotices } from '@/stores/react/notices'
import { createNotifications } from '@/stores/react/notifications'
import { applicationFixture } from './helpers/react-application'

afterEach(() => { vi.useRealTimers() })

it('普通提示 2.4 秒、操作提示 6 秒；替换和过期引用只关闭自己的提示', async () => {
  vi.useFakeTimers()
  const notices = createNotices()
  const oldDismissed = vi.fn()
  notices.showNotice('success', 'first', { onDismiss: oldDismissed })
  const old = notices.store.getState().notice!
  await vi.advanceTimersByTimeAsync(2_399)
  expect(notices.store.getState().notice).toBe(old)
  await vi.advanceTimersByTimeAsync(1)
  expect(oldDismissed).toHaveBeenCalledWith('timeout')
  notices.showNotice('success', 'second', { actions: [{ label: 'Action', onClick: vi.fn() }] })
  const interactive = notices.store.getState().notice!
  old.dismiss()
  expect(notices.store.getState().notice).toBe(interactive)
  await vi.advanceTimersByTimeAsync(5_999)
  expect(notices.store.getState().notice).toBe(interactive)
  notices.showNotice('error', 'third')
  interactive.dismiss()
  expect(notices.store.getState().notice?.message).toBe('third')
  notices.dispose()
  expect(vi.getTimerCount()).toBe(0)
})

it('操作先更新业务再关提示；回调发新提示时不误关、不遗留计时器', () => {
  vi.useFakeTimers()
  const notices = createNotices()
  notices.showNotice('success', 'first', { actions: [{ label: 'Continue', onClick: () => { notices.showNotice('success', 'new') } }] })
  notices.runAction(notices.store.getState().notice!.id, 0)
  expect(notices.store.getState().notice?.message).toBe('new')
  expect(vi.getTimerCount()).toBe(1)
  notices.showNotice('success', 'reentrant', { onDismiss: reason => {
    if (reason === 'replaced') notices.showNotice('success', 'from-dismiss')
  } })
  notices.showNotice('success', 'replacement')
  expect(notices.store.getState().notice?.message).toBe('from-dismiss')
  expect(vi.getTimerCount()).toBe(1)
  notices.dispose()
  expect(vi.getTimerCount()).toBe(0)
})

it('卸载使用 scopeDisposed，回调不能在已销毁的作用域里重建提示', () => {
  const notices = createNotices()
  const dismissed = vi.fn(() => { notices.showNotice('success', 'late') })
  notices.showNotice('success', 'first', { onDismiss: dismissed })
  notices.dispose()
  notices.dispose()
  expect(dismissed).toHaveBeenCalledExactlyOnceWith('scopeDisposed')
  expect(notices.store.getState().notice).toBeNull()
})

it('系统通知复用服务防打扰，只持有一份点击监听，卸载后不再推送或定位', async () => {
  const f = applicationFixture()
  const notifications = createNotifications(f.services.foundation.notifications)
  notifications.connect()
  notifications.connect()
  f.events.notificationClick.emit({ sessionId: 's1' })
  expect(notifications.store.getState().targetSessionId).toBe('s1')
  notifications.consumeTarget('other')
  expect(notifications.store.getState().targetSessionId).toBe('s1')
  await notifications.notifyApprovalRequired({ sessionId: 's1' })
  expect(f.services.foundation.notifications.notifyApprovalRequired).toHaveBeenCalledTimes(1)
  notifications.dispose()
  f.events.notificationClick.stale[0]?.({ sessionId: 'late' })
  expect(notifications.store.getState().targetSessionId).toBeNull()
  expect(await notifications.show({ title: 'late' })).toBe(false)
  expect(f.services.foundation.notifications.show).not.toHaveBeenCalled()
  expect(f.events.notificationClick.handlers.size).toBe(0)
})

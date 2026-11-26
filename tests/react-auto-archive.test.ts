import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { applicationFixture, approval, hostSession } from './helpers/react-application'

/**
 * 自动归档不活跃的对话（docs/features/sidebar-session-list.md「自动归档」）：按最近发送时间挑，跳过置顶、当前、远程设备、运行中、
 * 待处理、未读与出错、带未结束任务的；不出提示，每次最多 50 条，最久没动的先归档。
 */
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.useRealTimers()
})

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date(2026, 10, 19, 12).getTime()
const read = { lastTurnEnd: { at: 1, reason: 'completed' }, readAt: 1, markedUnread: false }

async function fixture(saved: string | null) {
  const f = applicationFixture()
  const preferences = { read: vi.fn(() => saved), write: vi.fn() }
  const app = createApplication({ ...f.services, autoArchive: preferences })
  cleanups.push(() => app.dispose())
  await app.ready
  return { ...f, app, preferences }
}

it('archives only idle local chats older than the chosen days, oldest first and quietly; tasks keep a chat', async () => {
  const f = await fixture('7')
  const old = NOW - 10 * DAY
  f.events.sessions.emit({
    ready: true,
    sessions: [
      hostSession('current', { updatedAt: old - 5, readState: read }),
      hostSession('oldest', { updatedAt: old - 3, readState: read }),
      hostSession('older', { updatedAt: old - 2, readState: read }),
      hostSession('recent', { updatedAt: NOW - DAY, readState: read }),
      hostSession('pinned', { updatedAt: old, pinned: true, readState: read }),
      hostSession('unread', { updatedAt: old, readState: { ...read, markedUnread: true } }),
      hostSession('failed', { updatedAt: old, readState: { lastTurnEnd: { at: 5, reason: 'error' }, readAt: 1, markedUnread: false } }),
      hostSession('remote', { updatedAt: old, device: 'd1', readState: read }),
      hostSession('asking', { updatedAt: old, readState: read }),
      hostSession('tasked', { updatedAt: old, readState: read }),
    ],
    sideChats: [],
  })
  f.app.chatNavigation.openSession('current')
  f.events.interaction.emit(approval('a1', 'asking'))
  f.services.sessionOperations.schedules.catalog.mockResolvedValue([{ sessionId: 'tasked', status: 'active' }] as never)
  const archived = await f.app.autoArchive!.sweep(NOW)
  expect(f.services.session.archive.mock.calls.map(([id]) => id)).toEqual(['oldest', 'older'])
  expect(archived).toBe(2)
  const sessions = f.app.workspace.store.getState().sessions
  expect(sessions.get('oldest')?.archived).toBe(true)
  expect(sessions.get('tasked')?.archived).toBeFalsy()
  // 没弹任务确认，也没出归档提示
  expect(f.app.sessionOperations.store.getState().archivePrompt).toBeNull()
  expect(f.app.foundation.notices.store.getState().notice).toBeNull()
})

it('is off by default; turning it on remembers the days and checks right away once started', async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const f = await fixture(null)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { updatedAt: NOW - 100 * DAY, readState: read }), hostSession('b', { updatedAt: NOW, readState: read })], sideChats: [] })
  f.app.chatNavigation.openSession('b')
  expect(f.app.autoArchive!.store.getState().days).toBe(0)
  await vi.advanceTimersByTimeAsync(61_000)
  expect(f.services.session.archive).not.toHaveBeenCalled()
  f.app.autoArchive!.setDays(90)
  expect(f.preferences.write).toHaveBeenCalledWith(90)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.services.session.archive.mock.calls.map(([id]) => id)).toEqual(['a'])
})

it('an unknown saved value counts as off', async () => {
  const f = await fixture('3')
  expect(f.app.autoArchive!.store.getState().days).toBe(0)
})

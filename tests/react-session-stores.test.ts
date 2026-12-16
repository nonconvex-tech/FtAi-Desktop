import { expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { SESSION_LOCAL_STATE_KEY } from '@/stores/session-local-state'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

async function workspaceFixture(savedLocal?: Record<string, unknown>) {
  const f = applicationFixture()
  if (savedLocal) {
    f.services.foundation.persistence.get.mockImplementation(async <T>(key: string, fallback: T) =>
      (key === SESSION_LOCAL_STATE_KEY ? savedLocal : fallback) as T)
  }
  const app = createApplication(f.services)
  await app.ready
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  app.workspace.selectSession('a')
  return { ...f, app }
}

it('会话被移除时它的消息、草稿与滚动位置一并丢掉', async () => {
  const f = await workspaceFixture(), { workspace } = f.app
  try {
    workspace.updateMessages('b', () => [{ id: 'm', sessionId: 'b', role: 'user', content: 'x', status: 'done', createdAt: 1 }])
    workspace.updateLocal('b', { draft: '草稿' })
    workspace.setScrollPosition('b', { top: 10, contentKey: '1:m', savedAt: 1000 })
    // 会话所在的远程设备被移除：目录里没有这台设备，它上面的会话连同本机状态一起删掉。
    workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b', { device: 'gone' })], sideChats: [], devices: [] })
    expect(workspace.getSession('b')).toBeNull()
    expect(workspace.messages.get('b')).toEqual([])
    expect(workspace.drafts.get('b')).toEqual({})
    expect(workspace.scrollPosition('b')).toBeUndefined()
  } finally { f.app.dispose() }
})

it('阅读位置仅存内存且可清回贴底，忽略并清理旧版落盘的裸 scrollTop', async () => {
  const f = await workspaceFixture({
    a: { draft: '未发草稿', scrollTop: 880 },
    b: { scrollTop: 420 },
  })
  const { workspace } = f.app
  try {
    // 升级后忽略旧版偏好里落盘的裸 scrollTop，避免老会话首次切回停在旧位置。
    expect(workspace.scrollPosition('a')).toBeUndefined()
    expect(workspace.scrollPosition('b')).toBeUndefined()
    expect(workspace.drafts.get('a')).toEqual({ draft: '未发草稿' })

    const savedPosition = { top: 320, contentKey: '2:m2', savedAt: 5000 }
    workspace.setScrollPosition('a', savedPosition)
    expect(workspace.scrollPosition('a')).toEqual(savedPosition)

    workspace.setScrollPosition('a', undefined)
    expect(workspace.scrollPosition('a')).toBeUndefined()

    // 触发本机状态写盘后，旧版裸 scrollTop 被清理，新的内存阅读位置也不写盘。
    workspace.setScrollPosition('a', savedPosition)
    workspace.updateLocal('a', { draft: '更新草稿' })
    await workspace.flushLocal()
    const persisted = f.services.foundation.persistence.set.mock.calls
      .filter(([key]) => key === SESSION_LOCAL_STATE_KEY)
      .at(-1)?.[1]
    expect(persisted).toEqual({ a: { draft: '更新草稿' } })
  } finally { f.app.dispose() }
})

import { expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

async function workspaceFixture() {
  const f = applicationFixture(), app = createApplication(f.services)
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
    workspace.setScrollTop('b', 10)
    // 会话所在的远程设备被移除：目录里没有这台设备，它上面的会话连同本机状态一起删掉。
    workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b', { device: 'gone' })], sideChats: [], devices: [] })
    expect(workspace.getSession('b')).toBeNull()
    expect(workspace.messages.get('b')).toEqual([])
    expect(workspace.drafts.get('b')).toEqual({})
    expect(workspace.scrollTop('b')).toBeUndefined()
  } finally { f.app.dispose() }
})

import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.useRealTimers() })

async function workspaceFixture() {
  const f = applicationFixture(), app = createApplication(f.services)
  await app.ready
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  app.workspace.selectSession('a')
  return { ...f, app }
}

it('流式增量、按键与滚动不改动会话对象：只看会话元数据的订阅者不被唤醒', async () => {
  const f = await workspaceFixture(), { workspace } = f.app
  vi.useFakeTimers()
  try {
    const sessions = vi.fn(), messages = vi.fn(), drafts = vi.fn()
    const off = [
      workspace.store.subscribe(sessions), workspace.messages.store.subscribe(messages), workspace.drafts.store.subscribe(drafts),
    ]
    // 同一帧里的多个正文增量：写入立即生效，界面只收到一次发布。
    for (const delta of ['一', '二', '三']) workspace.updateMessages('a', list => [...list, { id: delta, sessionId: 'a', role: 'assistant', content: delta, status: 'streaming', createdAt: 1 }], true)
    expect(workspace.messages.get('a').map(message => message.id)).toEqual(['一', '二', '三'])
    expect(messages).not.toHaveBeenCalled()
    vi.advanceTimersByTime(200)
    expect(messages).toHaveBeenCalledTimes(1)
    // 不合帧的写入立即发布。
    workspace.updateMessages('a', list => list.slice(1))
    expect(messages).toHaveBeenCalledTimes(2)

    workspace.updateLocal('a', { draft: '在输入' })
    expect(drafts).toHaveBeenCalledTimes(1)
    expect(workspace.drafts.get('a').draft).toBe('在输入')
    workspace.setScrollTop('a', 300)
    expect(workspace.scrollTop('a')).toBe(300)
    expect(sessions).not.toHaveBeenCalled()

    // worktree 等本机字段仍在会话对象上。
    workspace.updateLocal('a', { worktreeCreationFailure: undefined, draftGoal: true })
    expect(workspace.drafts.get('a').draftGoal).toBe(true)
    off.forEach(stop => stop())
  } finally { f.app.dispose(); vi.useRealTimers() }
})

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

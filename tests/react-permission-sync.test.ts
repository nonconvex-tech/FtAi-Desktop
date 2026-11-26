import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { applicationFixture, approval, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.clearAllMocks() })

/** 插件切预设时宿主只推目录：工具栏要跟着三档变；目录给 null（`workspace-write` 与自定义组合）时工具栏不动。 */
it('工具栏随宿主目录同步三档权限，显示不了的档不动', async () => {
  const f = applicationFixture()
  const hosts = [hostSession('a', { permissionMode: 'request' })]
  f.events.sessions.subscribe.mockImplementationOnce(handler => { f.events.sessions.handlers.add(handler); handler({ ready: true, sessions: hosts, sideChats: [] }); return () => { f.events.sessions.handlers.delete(handler) } })
  const app = createApplication(f.services)
  await app.ready
  f.events.projects.emit({ ready: true, projects: [] })
  f.events.sessions.emit({ ready: true, sessions: hosts, sideChats: [] })
  const mode = () => app.workspace.getSession('a')?.permissionMode
  expect(mode()).toBe('request')
  const push = (permissionMode: 'request' | 'autoReview' | 'full' | null) => f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { permissionMode })], sideChats: [] })
  for (const next of ['full', 'autoReview', 'request'] as const) {
    push(next)
    expect(mode()).toBe(next)
  }
  push('full')
  push(null)
  expect(mode()).toBe('full')
  app.dispose()
})

it('宿主权限为 null（workspace-write 或自定义组合）时，即使工具栏或默认偏好为 full 也不自动放行审批', async () => {
  const f = applicationFixture()
  f.services.foundation.persistence.get.mockImplementation(async <T>(key: string, fallback: T): Promise<T> => (
    key === 'session:permission-mode' ? ('full' as unknown as T) : fallback
  ))
  const app = createApplication(f.services)
  await app.ready
  f.events.projects.emit({ ready: true, projects: [] })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('im', { permissionMode: null }), hostSession('a', { permissionMode: 'full' })], sideChats: [] })

  // 新建外部会话（如 IM 插件创建的 workspace-write 会话）：工具栏沿用默认 full，但不能自动批准审批
  expect(app.workspace.getSession('im')?.permissionMode).toBe('full')
  expect(app.workspace.effectivePermissionMode('im')).toBeUndefined()
  f.events.interaction.emit(approval('ap-im', 'im'))
  expect(f.services.chat.respondApproval).not.toHaveBeenCalled()
  expect(app.interactions.store.getState().requests.map(item => item.id)).toEqual(['ap-im'])

  // 真正处于 full 的宿主会话仍自动放行
  expect(app.workspace.effectivePermissionMode('a')).toBe('full')
  f.events.interaction.emit(approval('ap-full', 'a'))
  expect(f.services.chat.respondApproval).toHaveBeenCalledWith('ap-full', 'accept', undefined)

  // 从 full 切回宿主 null 后，工具栏保留 full，但审批不再自动放行
  f.services.chat.respondApproval.mockClear()
  f.events.sessions.emit({ ready: true, sessions: [hostSession('im', { permissionMode: null }), hostSession('a', { permissionMode: null })], sideChats: [] })
  expect(app.workspace.getSession('a')?.permissionMode).toBe('full')
  expect(app.workspace.effectivePermissionMode('a')).toBeUndefined()
  f.events.interaction.emit(approval('ap-after-null', 'a'))
  expect(f.services.chat.respondApproval).not.toHaveBeenCalled()
  expect(app.interactions.store.getState().requests.map(item => item.id)).toEqual(['ap-im', 'ap-after-null'])
  app.dispose()
})

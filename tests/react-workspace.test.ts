import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import type { ModelCatalogView } from '@/services/provider.service'
import type { HostSession } from '@/services/session.service'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'
import { isAutomationChatCandidate } from '@/lib/session-chat-picker'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })
const models: ModelCatalogView = {
  providers: [{ name: 'p', displayName: 'Provider', models: [{ id: 'm', name: 'M', reasoningEfforts: ['high'] }, { id: 'plain', name: 'Plain', reasoningEfforts: [] }] }],
  defaultSelection: { providerName: 'p', model: 'm' },
}
const project = (id: string) => ({ id, name: id, folderPath: '/' + id, createdAt: 1, updatedAt: 1 })
async function fixture(saved: Record<string, unknown> = {}, hosts: HostSession[] = [hostSession('a'), hostSession('b')]) {
  const f = applicationFixture()
  f.services.foundation.persistence.get.mockImplementation(async (key, fallback) => Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] as typeof fallback : fallback)
  f.events.models.subscribe.mockImplementationOnce(handler => { f.events.models.handlers.add(handler); handler(models); return () => { f.events.models.handlers.delete(handler) } })
  f.events.sessions.subscribe.mockImplementationOnce(handler => { f.events.sessions.handlers.add(handler); handler({ ready: true, sessions: hosts, sideChats: [] }); return () => { f.events.sessions.handlers.delete(handler) } })
  const app = createApplication(f.services)
  await app.ready
  f.events.models.emit(models)
  f.events.projects.emit({ ready: true, projects: [project('w1'), project('w2')] })
  f.events.sessions.emit({ ready: true, sessions: hosts, sideChats: [] })
  return { ...f, app, workspace: app.workspace }
}

it('本机状态水合前不接会话目录或接受编辑，空目录占位不会创建草稿', async () => {
  const f = applicationFixture(), load = deferred<unknown>()
  f.services.foundation.persistence.get.mockImplementation((key, fallback) => key === 'session:local-state' ? load.promise as Promise<typeof fallback> : Promise.resolve(fallback))
  const app = createApplication(f.services)
  await Promise.resolve(); await Promise.resolve()
  expect(f.events.sessions.subscribe).not.toHaveBeenCalled()
  expect(app.workspace.newChat()).toBe(false)
  expect(app.workspace.updateLocal('a', { draft: 'late' })).toBe(false)
  expect(app.workspace.store.getState().sessionIds).toEqual([])
  load.resolve({})
  await app.ready
  expect(app.workspace.store.getState()).toMatchObject({ ready: true, hydrated: true })
  expect(app.workspace.getSession(app.workspace.store.getState().currentSessionId)?.pending).toBe(true)
  expect(f.events.sessions.subscribe).toHaveBeenCalledTimes(1)
  expect(f.events.models.subscribe).toHaveBeenCalledTimes(1)
  expect(f.events.projects.subscribe).toHaveBeenCalledTimes(1)
  app.dispose()
})

it('有效首帧前保持未就绪，读取失败会释放全部订阅且不写空偏好', async () => {
  const f = applicationFixture()
  f.services.foundation.persistence.get.mockImplementation((key, fallback) => key === 'session:local-state' ? Promise.reject(new Error('read failed')) : Promise.resolve(fallback))
  const app = createApplication(f.services)
  await app.ready
  expect(app.store.getState().phase).toBe('failed')
  expect(f.events.sessions.subscribe).not.toHaveBeenCalled()
  expect(f.services.foundation.persistence.set).not.toHaveBeenCalled()
  expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
  app.dispose()
})

it('按原键恢复本机字段和默认值，过滤未知字段，启动遗留侧聊单独清理归档', async () => {
  const f = applicationFixture()
  const saved: Record<string, unknown> = {
    'session:local-state': { a: { draft: 'saved', draftGoal: true, promptHistory: ['old'], scrollTop: 42, unknown: 'skip' }, absent: { draft: 'keep' } },
    'session:current-id': 'a', 'project:pinned-ids': ['w2'], 'session:reasoning-effort': 'high',
    'session:permission-mode': 'full', 'session:data-source-selections': [{ source: 'sample' }],
    'chat:show-reasoning': true, 'chat:message-queues': { version: 6, queueModeEnabled: false, queues: { a: ['never replay'] } },
  }
  f.services.foundation.persistence.get.mockImplementation(async (key, fallback) => Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] as typeof fallback : fallback)
  f.events.sessions.subscribe.mockImplementationOnce(handler => { handler({ ready: false, sessions: [], sideChats: [] }); f.events.sessions.handlers.add(handler); return () => { f.events.sessions.handlers.delete(handler) } })
  const app = createApplication(f.services)
  await vi.waitFor(() => expect(f.events.sessions.subscribe).toHaveBeenCalled())
  expect(app.workspace.store.getState().ready).toBe(false)
  f.events.projects.emit({ ready: true, projects: [project('w1'), project('w2')] })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { projectId: 'w1', model: { providerName: 'p', model: 'm' }, permissionMode: 'request' })], sideChats: [hostSession('side')] })
  await app.ready
  expect(app.workspace.store.getState()).toMatchObject({ currentSessionId: 'a', defaultEffort: 'high', defaultPermission: 'full', queueModeEnabled: false, showReasoning: true, sideChatIds: [] })
  expect(app.workspace.store.getState().projects.map(p => p.id)).toEqual(['w2', 'w1'])
  expect(app.workspace.getSession('a')).toMatchObject({ permissionMode: 'request' })
  expect(app.workspace.drafts.get('a')).toMatchObject({ draft: 'saved', draftGoal: true })
  expect(app.workspace.scrollTop('a')).toBe(42)
  expect(app.workspace.messages.get('a')).toEqual([])
  expect(app.workspace.getSession('a')).not.toHaveProperty('unknown')
  expect(app.workspace.getSession('side')).toBeNull()
  expect(f.services.session.archive).toHaveBeenCalledExactlyOnceWith('side')
  expect(app.workspace.visibleIds()).toEqual(['a'])
  app.dispose()
})

it('只更新发生变化的会话，目录暂时缺少记录仍保留草稿和未出现的本机状态', async () => {
  const f = await fixture({ 'session:local-state': { absent: { draft: 'keep' } } })
  const a = f.workspace.getSession('a')!, before = f.workspace.store.getState()
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b', { title: 'B changed' })], sideChats: [] })
  expect(f.workspace.getSession('a')).toBe(a)
  expect(f.workspace.getSession('b')).not.toBe(before.sessions.get('b'))
  const snapshot = f.workspace.store.getState()
  f.events.sessions.emit({ ready: false, sessions: [], sideChats: [] })
  expect(f.workspace.store.getState()).toBe(snapshot)
  f.workspace.updateLocal('a', { draft: 'new' })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('b')], sideChats: [] })
  await f.workspace.flushLocal()
  const writes = f.services.foundation.persistence.set.mock.calls.filter(([key]) => key === 'session:local-state')
  expect(writes.at(-1)?.[1]).toMatchObject({ a: { draft: 'new' }, absent: { draft: 'keep' } })
  f.app.dispose()
})

it('初始归档选择回退到置顶/最近会话，后续归档当前会话进入新对话', async () => {
  const f = applicationFixture()
  f.services.foundation.persistence.get.mockImplementation(async (key, fallback) => key === 'session:current-id' ? 'archived' as typeof fallback : fallback)
  f.events.sessions.subscribe.mockImplementationOnce(handler => {
    f.events.sessions.handlers.add(handler)
    handler({ ready: true, sessions: [hostSession('archived', { archived: true }), hostSession('recent', { updatedAt: 10 }), hostSession('pin', { pinned: true })], sideChats: [] })
    return () => { f.events.sessions.handlers.delete(handler) }
  })
  const app = createApplication(f.services)
  await app.ready
  expect(app.workspace.store.getState().currentSessionId).toBe('pin')
  expect(app.workspace.selectSession('archived')).toBe(false)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('pin', { archived: true }), hostSession('recent', { updatedAt: 10 })], sideChats: [] })
  expect(app.workspace.getSession(app.workspace.store.getState().currentSessionId)).toMatchObject({ pending: true, projectId: null })
  app.dispose()
})

it('新对话只创建一个本机草稿，项目选择不移动已有会话，草稿及侧聊不落盘', async () => {
  const f = await fixture()
  expect(f.workspace.selectProject('w2')).toBe(true)
  expect(f.workspace.getSession('a')?.projectId).toBeNull()
  f.workspace.newChat('w2')
  const first = f.workspace.store.getState().currentSessionId!
  f.workspace.updateLocal(first, { draft: 'pending draft' })
  f.workspace.newChat('w1')
  expect(f.workspace.store.getState().currentSessionId).toBe(first)
  expect(f.workspace.getSession(first)).toMatchObject({ pending: true, projectId: 'w1', webSearchEnabled: true, permissionMode: 'autoReview', selectedModel: 'm' })
  expect(f.workspace.drafts.get(first)).toMatchObject({ draft: 'pending draft' })
  expect(f.workspace.visibleIds()).not.toContain(first)
  await f.workspace.flushLocal()
  const saved = f.services.foundation.persistence.set.mock.calls.filter(([key]) => key === 'session:local-state').at(-1)?.[1]
  expect(saved).not.toHaveProperty(first)
  expect(f.services.session.selectModel).not.toHaveBeenCalled()
  expect(f.workspace.newChat('missing')).toBe(false)
  f.app.dispose()
})

it('模型临时回退不覆盖会话快照或写宿主，目录恢复后仍可找回原选择', async () => {
  const f = await fixture({}, [hostSession('a', { model: { providerName: 'p', model: 'plain' } })])
  f.workspace.selectSession('a')
  expect(f.workspace.store.getState().selection.model).toBe('plain')
  f.events.models.emit({ providers: [], defaultSelection: { providerName: '', model: '' } })
  expect(f.workspace.store.getState().selection).toEqual({ providerName: '', model: '' })
  expect(f.workspace.getSession('a')?.selectedModel).toBe('plain')
  f.events.models.emit(models)
  expect(f.workspace.store.getState().selection.model).toBe('plain')
  expect(f.services.session.selectModel).not.toHaveBeenCalled()
  f.app.dispose()
})

it('选 Orchestrator 项时撤掉还没发出的目标草稿，照普通模型写给宿主、不带强度', async () => {
  const f = await fixture({}, [hostSession('a', { model: { providerName: 'p', model: 'm', reasoningEffort: 'high' } })])
  f.events.models.emit({ ...models, providers: [{ ...models.providers[0]!, models: [...models.providers[0]!.models, { id: 'orchestrator:default', name: 'Orchestrator', reasoningEfforts: [], orchestrator: { planner: 'm', executor: 'plain' } }] }] })
  f.workspace.selectSession('a')
  f.app.composer.setGoal('a', true)
  expect(f.workspace.drafts.get('a').draftGoal).toBe(true)
  await f.workspace.selectModel('a', { providerName: 'p', model: 'orchestrator:default' })
  expect(f.workspace.getSession('a')).toMatchObject({ selectedModel: 'orchestrator:default' })
  expect(f.workspace.drafts.get('a').draftGoal).toBeUndefined()
  expect(f.services.session.selectModel).toHaveBeenLastCalledWith('a', { providerName: 'p', model: 'orchestrator:default' })
  f.app.dispose()
})

it('模型写入按会话串行，旧目录不覆盖最新选择，不支持的强度不会传给宿主', async () => {
  const f = await fixture({}, [hostSession('a', { model: { providerName: 'p', model: 'm', reasoningEffort: 'high' } }), hostSession('b')])
  const first = deferred<void>()
  f.services.session.selectModel.mockImplementationOnce(() => first.promise)
  const one = f.workspace.selectModel('a', { providerName: 'p', model: 'plain' })
  const two = f.workspace.selectModel('a', { providerName: 'p', model: 'm' })
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
  expect(f.services.session.selectModel).toHaveBeenCalledTimes(1)
  expect(f.services.session.selectModel.mock.calls[0]).toEqual(['a', { providerName: 'p', model: 'plain' }])
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { model: { providerName: 'p', model: 'plain' } }), hostSession('b')], sideChats: [] })
  expect(f.workspace.getSession('a')?.selectedModel).toBe('m')
  f.workspace.selectSession('b')
  first.resolve()
  await Promise.all([one, two])
  expect(f.services.session.selectModel.mock.calls[1]).toEqual(['a', { providerName: 'p', model: 'm', reasoningEffort: 'high' }])
  expect(f.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.workspace.getSession('b')?.selectedModel).toBeUndefined()
  f.app.dispose()
})

it('本机快照按顺序落盘，快切选择最终保存最新会话，外部数组不能改已发布草稿', async () => {
  const f = await fixture(), first = deferred<void>()
  f.services.foundation.persistence.set.mockImplementationOnce(() => first.promise)
  const refs: NonNullable<ReturnType<typeof f.workspace.getSession>>['draftSkills'] = [{ id: 's', name: 's', displayName: 'S', path: '/s' }]
  f.workspace.updateLocal('a', { draft: 'one', draftSkills: refs })
  refs[0]!.name = 'mutated'
  expect(f.workspace.drafts.get('a').draftSkills?.[0]?.name).toBe('s')
  const one = f.workspace.flushLocal()
  f.workspace.updateLocal('a', { draft: 'two' })
  f.workspace.selectSession('a'); f.workspace.selectSession('b')
  const two = f.workspace.flushLocal()
  first.resolve()
  await Promise.all([one, two])
  const calls = f.services.foundation.persistence.set.mock.calls
  expect(calls.filter(([key]) => key === 'session:local-state').at(-1)?.[1]).toMatchObject({ a: { draft: 'two' } })
  expect(calls.filter(([key]) => key === 'session:current-id').at(-1)?.[1]).toBe('b')
  f.app.dispose()
})

it('卸载会清计时器、拒绝迟到读取和回调，尚未开始的宿主配置写入不再执行', async () => {
  vi.useFakeTimers()
  const f = await fixture(), write = deferred<void>()
  f.services.session.selectModel.mockImplementationOnce(() => write.promise)
  const one = f.workspace.selectModel('a', { providerName: 'p', model: 'plain' })
  const two = f.workspace.selectModel('a', { providerName: 'p', model: 'm' })
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
  f.workspace.updateLocal('a', { draft: 'unsaved' })
  const state = f.workspace.store.getState()
  f.app.dispose()
  write.resolve()
  await Promise.all([one, two])
  await vi.runAllTimersAsync()
  f.events.sessions.stale[0]?.({ ready: true, sessions: [hostSession('late')], sideChats: [] })
  expect(f.services.session.selectModel).toHaveBeenCalledTimes(1)
  expect(f.workspace.store.getState()).toBe(state)
  expect(f.workspace.updateLocal('a', { draft: 'late' })).toBe(false)
  expect(f.workspace.selectSession('b')).toBe(false)
})

it('外部应用声明不列出的会话不进侧栏与搜索、不作启动时的默认会话，仍能打开；分叉、侧聊与已安排都不接它', async () => {
  const f = applicationFixture()
  f.services.foundation.persistence.get.mockImplementation(async (key, fallback) => key === 'session:current-id' ? 'hidden' as typeof fallback : fallback)
  const hosts = [
    hostSession('hidden', { updatedAt: 30, app: { profile: 'demo', listed: false, editable: false } }),
    hostSession('shown', { updatedAt: 20, app: { profile: 'demo', listed: true, editable: false } }),
    // 一方插件建的不列出的会话同样不进侧栏
    hostSession('plugin', { updatedAt: 25, app: { profile: '@ftai/plugin-example', listed: false, editable: true } }),
    hostSession('mine', { updatedAt: 10 }),
  ]
  f.events.sessions.subscribe.mockImplementationOnce(handler => {
    f.events.sessions.handlers.add(handler)
    handler({ ready: true, sessions: hosts, sideChats: [] })
    return () => { f.events.sessions.handlers.delete(handler) }
  })
  const app = createApplication(f.services)
  await app.ready
  expect(app.workspace.visibleIds()).toEqual(['shown', 'mine'])
  // 上次停在它上面也不恢复到它：默认会话取列出的里最近的
  expect(app.workspace.store.getState().currentSessionId).toBe('shown')
  expect(app.workspace.getSession('hidden')?.app).toEqual({ profile: 'demo', listed: false, editable: false })
  expect(app.chatNavigation.openSession('hidden')).toBe(true)
  expect(app.workspace.store.getState().currentSessionId).toBe('hidden')
  expect(app.sideChats.parentAvailable('hidden')).toBe(false)
  expect(app.sideChats.parentAvailable('shown')).toBe(true)
  expect(isAutomationChatCandidate(app.workspace.getSession('hidden')!)).toBe(false)
  expect(isAutomationChatCandidate(app.workspace.getSession('shown')!)).toBe(true)
  app.dispose()
})

// 已读状态归宿主（docs/features/sidebar-session-list.md「状态优先级与宿主已读算法」）
const ended = (at: number, reason = 'completed', readAt = 0, markedUnread = false) => ({ readState: { lastTurnEnd: { at, reason }, readAt, markedUnread } })

it('打开未读会话交给宿主标已读；读过的、宿主不记已读的不再写宿主', async () => {
  // 启动时先打开记下的那条（读过的 b），a 留着未读
  const f = await fixture({ 'session:current-id': 'b' }, [hostSession('a', ended(5, 'completed', 1)), hostSession('b', ended(5, 'completed', 9)), hostSession('old')])
  expect(f.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.workspace.selectSession('b')).toBe(true)
  expect(f.workspace.selectSession('old')).toBe(true)
  expect(f.services.session.markRead).not.toHaveBeenCalled()
  expect(f.workspace.selectSession('a')).toBe(true)
  expect(f.services.session.markRead).toHaveBeenCalledWith('a')
  expect(f.workspace.getSession('a')!.readState).toEqual({ lastTurnEnd: { at: 5, reason: 'completed' }, readAt: 5, markedUnread: false })
  f.app.dispose()
})

it('正看着的会话一轮结束时标已读，手动标的未读留着；宿主拒绝时退回宿主的值', async () => {
  const f = await fixture({}, [hostSession('a', ended(5, 'completed', 5)), hostSession('b', ended(5, 'completed', 5))])
  f.workspace.selectSession('a')
  f.services.session.markRead.mockClear()
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', ended(8, 'completed', 5)), hostSession('b', ended(8, 'completed', 5))], sideChats: [] })
  expect(f.services.session.markRead).toHaveBeenCalledWith('a')
  expect(f.services.session.markRead).not.toHaveBeenCalledWith('b')
  f.services.session.markUnread.mockRejectedValueOnce(new Error('offline'))
  f.workspace.markUnread('b')
  await vi.waitFor(() => expect(f.workspace.getSession('b')!.readState!.markedUnread).toBe(false))
  f.services.session.markRead.mockClear()
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', ended(8, 'completed', 8, true)), hostSession('b', ended(8, 'completed', 5))], sideChats: [] })
  expect(f.services.session.markRead).not.toHaveBeenCalledWith('a')
  f.app.dispose()
})

it('旧版记在本机的未读交给宿主一次，偏好里随后去掉这个字段', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const f = await fixture({ 'session:local-state': { a: { unreadAfterStream: true, draft: 'keep' }, b: { unreadAfterStream: true }, gone: { unreadAfterStream: true } }, 'session:current-id': 'b' },
    [hostSession('a', ended(1, 'completed', 2)), hostSession('b', ended(1, 'completed', 2)), hostSession('remote', { ...ended(1), device: 'd1' })])
  // 当前打开的那条已经看着了，不标；不在目录里的直接丢掉
  expect(f.services.session.markUnread.mock.calls.map(([id]) => id)).toEqual(['a'])
  expect(f.workspace.drafts.get('a').draft).toBe('keep')
  await vi.advanceTimersByTimeAsync(1000)
  const saved = f.services.foundation.persistence.set.mock.calls.filter(([key]) => key === 'session:local-state').at(-1)![1] as Record<string, Record<string, unknown>>
  expect(JSON.stringify(saved)).not.toContain('unreadAfterStream')
  expect(saved.a).toEqual({ draft: 'keep' })
  // 再来一份目录不重复标
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', ended(1, 'completed', 2, true)), hostSession('b', ended(1, 'completed', 2))], sideChats: [] })
  expect(f.services.session.markUnread).toHaveBeenCalledTimes(1)
  f.app.dispose()
})

it('远程会话用那台设备的模型目录：选择、默认与新对话都按它，不混用本机的目录', async () => {
  const f = applicationFixture()
  let push: ((device: string, catalog: ModelCatalogView | null) => void) | undefined
  f.services.provider.onDeviceCatalogs = handler => { push = handler; return () => { push = undefined } }
  f.events.models.subscribe.mockImplementationOnce(handler => { f.events.models.handlers.add(handler); handler(models); return () => { f.events.models.handlers.delete(handler) } })
  const hosts = [hostSession('a'), hostSession('r', { device: 'd1', model: { providerName: 'p', model: 'm' } })]
  f.events.sessions.subscribe.mockImplementationOnce(handler => { f.events.sessions.handlers.add(handler); handler({ ready: true, sessions: hosts, sideChats: [] }); return () => { f.events.sessions.handlers.delete(handler) } })
  const app = createApplication(f.services)
  await app.ready
  f.events.sessions.emit({ ready: true, sessions: hosts, sideChats: [] })
  const workspace = app.workspace
  // 那台的目录还没到：远程会话没有可选的模型，本机的模型选不上
  expect(await workspace.selectModel('r', { providerName: 'p', model: 'm' })).toBe(false)
  push!('d1', { providers: [{ name: 'q', displayName: 'Remote', models: [{ id: 'rm', name: 'RM', reasoningEfforts: [] }, { id: 'rn', name: 'RN', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'q', model: 'rm' } })
  expect(await workspace.selectModel('r', { providerName: 'p', model: 'm' })).toBe(false)
  expect(await workspace.selectModel('r', { providerName: 'q', model: 'rn' })).toBe(true)
  expect(f.services.session.selectModel).toHaveBeenLastCalledWith('r', { providerName: 'q', model: 'rn' })
  // 本机的默认不受影响；在那台设备上新建的对话沿用那台最近选的
  expect(workspace.store.getState().selection).toEqual({ providerName: 'p', model: 'm' })
  workspace.selectSession('r')
  workspace.newChat(null, 'd1')
  const draft = workspace.getSession(workspace.store.getState().currentSessionId)!
  expect(draft).toMatchObject({ device: 'd1', selectedProviderName: 'q', selectedModel: 'rn' })
  // 草稿换回本机时换成本机的默认
  workspace.newChat(null)
  expect(workspace.getSession(draft.id)).toMatchObject({ selectedProviderName: 'p', selectedModel: 'm' })
  // 设备撤掉：它的目录随之没有
  push!('d1', null)
  expect(workspace.store.getState().deviceModels.has('d1')).toBe(false)
  app.dispose()
})

it('从已有会话切到新对话后重启仍停在新对话页，并保留仍存在的项目归属', async () => {
  const persisted = new Map<string, unknown>()
  const hosts = [hostSession('a', { updatedAt: 10 }), hostSession('b', { updatedAt: 20 })]
  async function boot(projects = [project('w1'), project('w2')]) {
    const f = applicationFixture()
    f.services.foundation.persistence.get.mockImplementation(async (key, fallback) => persisted.has(key) ? structuredClone(persisted.get(key)) as typeof fallback : fallback)
    f.services.foundation.persistence.set.mockImplementation(async (key, value) => { persisted.set(key, structuredClone(value)) })
    f.services.foundation.persistence.remove.mockImplementation(async (key) => { persisted.delete(key) })
    f.events.models.subscribe.mockImplementationOnce(handler => { f.events.models.handlers.add(handler); handler(models); return () => { f.events.models.handlers.delete(handler) } })
    f.events.projects.subscribe.mockImplementationOnce(handler => { f.events.projects.handlers.add(handler); handler({ ready: true, projects }); return () => { f.events.projects.handlers.delete(handler) } })
    f.events.sessions.subscribe.mockImplementationOnce(handler => { f.events.sessions.handlers.add(handler); handler({ ready: true, sessions: hosts, sideChats: [] }); return () => { f.events.sessions.handlers.delete(handler) } })
    const app = createApplication(f.services)
    await app.ready
    return { ...f, app, workspace: app.workspace }
  }

  // 1. 先停在已有会话 b，再切到无项目新对话并退出
  const first = await boot()
  expect(first.workspace.store.getState().currentSessionId).toBe('b')
  expect(first.workspace.newChat(null)).toBe(true)
  await vi.waitFor(() => expect(persisted.get('session:current-id')).toEqual({ kind: 'new', projectId: null }))
  first.app.dispose()

  // 重启后应停在新对话页，而不是回到最近的已有会话 b
  const second = await boot()
  const secondCurrent = second.workspace.getSession(second.workspace.store.getState().currentSessionId)
  expect(secondCurrent).toMatchObject({ pending: true, projectId: null })

  // 2. 在新对话页切换项目（含 setPendingProject 与再次调用 newChat）后退出，重启保留该项目的新对话
  expect(second.workspace.setPendingProject(secondCurrent!.id, 'w1')).toBe(true)
  await vi.waitFor(() => expect(persisted.get('session:current-id')).toEqual({ kind: 'new', projectId: 'w1' }))
  expect(second.workspace.newChat('w2')).toBe(true)
  await vi.waitFor(() => expect(persisted.get('session:current-id')).toEqual({ kind: 'new', projectId: 'w2' }))
  expect(second.workspace.setPendingProject(secondCurrent!.id, 'w1')).toBe(true)
  await vi.waitFor(() => expect(persisted.get('session:current-id')).toEqual({ kind: 'new', projectId: 'w1' }))
  second.app.dispose()

  const third = await boot()
  const thirdCurrent = third.workspace.getSession(third.workspace.store.getState().currentSessionId)
  expect(thirdCurrent).toMatchObject({ pending: true, projectId: 'w1' })
  third.app.dispose()

  // 3. 若重启时该项目已删除，安全降级为无项目的新对话页
  const fourth = await boot([project('w2')])
  const fourthCurrent = fourth.workspace.getSession(fourth.workspace.store.getState().currentSessionId)
  expect(fourthCurrent).toMatchObject({ pending: true, projectId: null })

  // 4. 新对话提升为正式会话后，偏好更新为会话 id
  expect(await fourth.workspace.promote(fourthCurrent!.id)).toBe(true)
  expect(persisted.get('session:current-id')).toBe(fourthCurrent!.id)

  // 5. 切回普通会话后退出，重启恢复到该会话
  expect(fourth.workspace.selectSession('a')).toBe(true)
  await vi.waitFor(() => expect(persisted.get('session:current-id')).toBe('a'))
  fourth.app.dispose()

  const fifth = await boot()
  expect(fifth.workspace.store.getState().currentSessionId).toBe('a')
  fifth.app.dispose()
})

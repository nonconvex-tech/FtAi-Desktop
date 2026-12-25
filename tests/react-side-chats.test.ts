// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { chatTurnId, type ChatMessageRequest } from '@/services/chat.service'
import type { ChatTodo } from '@/types'
import { createMessageReference } from '@/lib/chat-reference'
import type { HostSession } from '@/services/session.service'
import { applicationFixture, approval, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => void)[] = []
afterEach(() => { disposers.splice(0).forEach(dispose => dispose()); vi.useRealTimers(); vi.unstubAllGlobals() })
async function fixture() {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = applicationFixture(), app = createApplication(f.services); disposers.push(() => app.dispose()); await app.ready
  app.browserRuntime.setLayer(document.createElement('div'))
  await vi.waitFor(() => expect(app.browserTools.store.getState().executorReady).toBe(true))
  const main = new Map<string, HostSession>([['a', hostSession('a', { model: { providerName: 'p', model: 'm' } })], ['c', hostSession('c')]]), side = new Map<string, HostSession>(), releases = new Map<string, ReturnType<typeof vi.fn>>()
  const emit = () => f.events.sessions.emit({ ready: true, sessions: [...main.values()], sideChats: [...side.values()] })
  f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
  f.services.chat.watchQueue.mockImplementation(id => { const release = vi.fn(); releases.set(id, release); return release })
  emit(); app.workspace.selectSession('a'); await app.chat.ensureHistory('a')
  let sequence = 0
  f.services.chat.forkSideChat.mockImplementation(async source => { const id = 'side-'+(++sequence); side.set(id, hostSession(id, { projectId: main.get(source)?.projectId ?? null, model: { providerName: 'p', model: 'm' }, permissionMode: 'request' })); emit(); return id })
  f.services.session.archive.mockImplementation(async id => { if (side.has(id)) side.delete(id); else if (main.has(id)) main.set(id, { ...main.get(id)!, archived: true }); emit() })
  f.services.chat.streamMessage.mockImplementation(async function* (request) {
    await request.onAccepted?.({ turnId: chatTurnId(request.sessionId, 1) })
    yield { type: 'turn-started', turnId: chatTurnId(request.sessionId, 1), operation: 'turn' }
    yield { type: 'user-message', itemId: 'sent-user', clientUserMessageId: request.clientUserMessageId, turnId: chatTurnId(request.sessionId, 1), input: { content: request.content, attachments: request.attachments ?? [], references: request.references ?? [], reviewComments: request.reviewComments ?? [], skills: request.skills ?? [] } }
    yield { type: 'text-delta', delta: 'side reply' }; yield { type: 'done', messageId: 'side-answer' }
  })
  return { ...f, app, chats: app.sideChats, main, side, emit, releases }
}

it('每次新建独立标签，侧聊不进主目录，切主会话或收起保留各自草稿', async () => {
  const f = await fixture(); expect(await f.chats.open('a')).toBe(true)
  const first = f.chats.selected('a')!; expect(first.sessionId).toBe('side-1')
  expect(await f.chats.open('a')).toBe(true); const second = f.chats.selected('a')!
  expect(second.id).not.toBe(first.id); expect(second.sessionId).toBe('side-2')
  expect(f.app.workspace.visibleIds()).toEqual(['a', 'c'])
  expect(f.app.workspace.store.getState().sessionIds).not.toContain('side-1')
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  f.app.composer.setText('side-1', 'one'); f.app.composer.setText('side-2', 'two')
  f.chats.hide('a'); f.app.workspace.selectSession('c')
  expect(f.app.isSessionVisible('side-2')).toBe(false)
  f.app.workspace.selectSession('a'); f.chats.show(first.id)
  expect(f.app.isSessionVisible('side-1')).toBe(true)
  expect(f.app.workspace.drafts.get('side-1').draft).toBe('one')
  expect(f.app.workspace.drafts.get('side-2').draft).toBe('two')
  expect(f.services.session.archive).not.toHaveBeenCalled()
})

it('创建中加入引用不发送，迟到结果不抢回 C；收起时加入最后实际可见侧聊', async () => {
  const f = await fixture(), fork = deferred<string>(), ref = createMessageReference({ messageId: 'm', role: 'assistant', content: 'quote' })
  f.services.chat.forkSideChat.mockReturnValueOnce(fork.promise)
  const opening = f.chats.addReferences('a', [ref]); f.app.workspace.selectSession('c')
  f.side.set('slow', hostSession('slow', { model: { providerName: 'p', model: 'm' } })); f.emit(); fork.resolve('slow')
  expect(await opening).toBe(true); expect(f.app.workspace.store.getState().currentSessionId).toBe('c')
  expect(f.app.workspace.drafts.get('slow').draftReferences?.[0]?.id).toBe(ref.id)
  f.app.workspace.selectSession('a'); await f.chats.open('a'); const latest = f.chats.selected('a')!
  f.chats.hide('a'); f.chats.store.setState(state => ({ scopes: new Map(state.scopes).set('a', { ...state.scopes.get('a')!, activeId: [...state.tabs.keys()][0] }) }))
  expect(await f.chats.addReferences('a', [ref])).toBe(true)
  expect(f.chats.selected('a')?.id).toBe(latest.id)
  expect(f.app.workspace.drafts.get(latest.sessionId).draftReferences?.length).toBe(1)
  expect(f.app.workspace.drafts.get('a').draftReferences).toBeUndefined()
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
})

it('创建时关闭，迟到侧聊直接归档，旧目录不会把它复活', async () => {
  const f = await fixture(), fork = deferred<string>()
  f.services.chat.forkSideChat.mockReturnValueOnce(fork.promise)
  const opening = f.chats.open('a'), tab = f.chats.selected('a')!
  expect(await f.chats.close(tab.id)).toBe(true); expect(await opening).toBe(false)
  f.side.set('late', hostSession('late')); f.emit(); fork.resolve('late')
  await vi.waitFor(() => expect(f.services.session.archive).toHaveBeenCalledWith('late'))
  f.side.set('late', hostSession('late')); f.emit()
  expect(f.chats.store.getState().tabs.size).toBe(0)
  expect(f.app.workspace.getSession('late')).toBeNull()
  expect(f.app.workspace.store.getState().sideChatIds).not.toContain('late')
})

it('历史读取失败重试复用已知侧聊，失败前追加的引用保留', async () => {
  const f = await fixture(); let failed = false
  f.services.chat.loadHistory.mockImplementation(async session => { if (session.ephemeralKind === 'sideChat' && !failed) { failed = true; throw new Error('history') }; return [] })
  const ref = createMessageReference({ messageId: 'm', role: 'user', content: 'keep reference' })
  expect(await f.chats.addReferences('a', [ref])).toBe(false)
  const tab = f.chats.selected('a')!; expect(tab.status).toBe('error')
  expect(await f.chats.retry(tab.id)).toBe(true)
  expect(f.services.chat.forkSideChat).toHaveBeenCalledTimes(1)
  expect(f.app.workspace.drafts.get(tab.sessionId).draftReferences?.[0]?.content).toBe('keep reference')
})

it('关闭运行中的侧聊立即解绑并释放监听，迟到文本/运行/审批不回写，不影响主会话', async () => {
  const f = await fixture(); await f.chats.open('a'); const tab = f.chats.selected('a')!, id = tab.sessionId!, gate = deferred<void>()
  const run = f.app.chat.consume(id, async function* () { await gate.promise; yield { type: 'text-delta', delta: 'late' } })
  f.app.composer.setText(id, 'side draft')
  await f.chats.close(tab.id); expect(await run).toBe(false)
  gate.resolve(); await Promise.resolve()
  f.events.running.emit(id); f.events.interaction.emit(approval('late-approval', id))
  expect(f.app.workspace.getSession(id)).toBeNull()
  expect(f.app.chat.store.getState().sessions.has(id)).toBe(false)
  expect(f.app.sending.store.getState().sessions.has(id)).toBe(false)
  expect(f.app.composer.store.getState().skills.has(id)).toBe(false)
  expect(f.app.interactions.store.getState().requests).toEqual([])
  expect(f.services.chat.respondApproval).not.toHaveBeenCalled()
  expect(f.releases.get(id)).toHaveBeenCalledTimes(1)
  expect(f.releases.get('a')).not.toHaveBeenCalled()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
})

it('侧聊编辑重发改绑同一标签，主会话接替后来源作用域再整体迁入', async () => {
  const f = await fixture(); await f.chats.open('a'); const tab = f.chats.selected('a')!, id = tab.sessionId!
  f.app.workspace.updateMessages(id, () => [{ id: 'side-user', sessionId: id, role: 'user', content: 'old side', createdAt: 1, status: 'done', turnId: chatTurnId(id, 1) }])
  f.app.composer.setText(id, 'preserve side draft')
  f.services.chat.forkSession.mockImplementationOnce(async () => { f.side.set('side-new', hostSession('side-new', { model: { providerName: 'p', model: 'm' } })); f.emit(); return 'side-new' })
  expect(f.app.threads.beginEdit(id, 'side-user')).toBe(true); f.app.threads.setText(id, 'edited side')
  expect(await f.app.threads.submitEditing(id)).toBe(true)
  expect(f.chats.selected('a')).toMatchObject({ id: tab.id, sessionId: 'side-new', sourceId: 'a' })
  expect(f.app.workspace.drafts.get('side-new').draft).toBe('preserve side draft')
  expect(f.services.chat.streamMessage.mock.calls[0]![0].sessionId).toBe('side-new')
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  f.main.set('main-new', hostSession('main-new', { model: { providerName: 'p', model: 'm' } })); f.emit()
  expect(await f.app.replacements.replace('a', 'main-new')).toBe(true)
  expect(f.chats.selected('main-new')).toMatchObject({ id: tab.id, sessionId: 'side-new', sourceId: 'main-new' })
  expect(f.chats.visibleSession('main-new')).toBe('side-new')
  expect(f.app.workspace.store.getState().currentSessionId).toBe('main-new')
})

it('侧聊归档失败保留显式清理重试，标签不复活，也不重发原内容', async () => {
  const f = await fixture(); await f.chats.open('a'); const tab = f.chats.selected('a')!, id = tab.sessionId!
  f.services.session.archive.mockRejectedValueOnce(new Error('archive failed'))
  expect(await f.chats.close(tab.id)).toBe(false)
  expect(f.chats.store.getState().tabs.size).toBe(0)
  expect(f.chats.store.getState().cleanupErrors.has(id)).toBe(true)
  const notice = f.app.foundation.notices.store.getState().notice!
  f.app.foundation.notices.runAction(notice.id, 0)
  await vi.waitFor(() => expect(f.chats.store.getState().cleanupErrors.size).toBe(0))
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
})

it('分叉错误返回普通主会话时拒绝接管，关闭错误标签不归档主会话', async () => {
  const f = await fixture(); f.services.chat.forkSideChat.mockResolvedValueOnce('a')
  expect(await f.chats.open('a')).toBe(false)
  const tab = f.chats.selected('a')!; expect(tab.status).toBe('error')
  expect(await f.chats.close(tab.id)).toBe(false)
  expect(f.services.session.archive).not.toHaveBeenCalledWith('a')
  expect(f.app.workspace.getSession('a')?.archived).toBeUndefined()
})

it('侧聊已有资源保持归属，MCP/浏览器打开时用显式会话替换右栏位置', async () => {
  const f = await fixture(); await f.chats.open('a'); const tab = f.chats.selected('a')!, id = tab.sessionId!
  f.app.mcpApps.ensure(id, { type: 'mcpToolCall', id: 'tool', server: 'proof', tool: 'view', arguments: {}, result: { content: [] }, durationMs: 1, status: 'completed', resourceUri: 'ui://proof' })
  const entry = [...f.app.mcpApps.store.getState().entries.values()][0]!
  f.app.mcpApps.setMode(entry.key, 'fullscreen')
  expect(f.chats.visibleSession('a')).toBeNull()
  expect(f.app.mcpPanelSession()).toBe(id)
  f.chats.show(tab.id)
  expect(f.chats.visibleSession('a')).toBe(id)
  expect(f.app.mcpApps.store.getState().entries.get(entry.key)?.instanceId).toBe(entry.instanceId)
  expect(f.app.relatedSessionIds()).toContain(id)
  await f.chats.close(tab.id)
  expect(f.app.mcpApps.store.getState().entries.size).toBe(0)
})

it('主工作区接替保留来自侧聊的子 Agent内容面板，不重新订阅 child', async () => {
  const f = await fixture(); await f.chats.open('a'); const id = f.chats.selected('a')!.sessionId!, released = vi.fn()
  f.app.workspace.updateMessages(id, () => [{ id: 'side-child', sessionId: id, role: 'assistant', content: '', status: 'done', createdAt: 1, blocks: [{ type: 'subagent', sessionId: 'child', label: 'side child' }] }])
  f.services.subAgent.watchSession.mockReturnValueOnce(released)
  expect(f.app.subAgents.open({ parentId: 'a', sessionId: 'child', cwd: '/tmp', label: 'side child' })).toBe(true)
  f.main.set('new-main', hostSession('new-main')); f.emit()
  expect(await f.app.replacements.replace('a', 'new-main')).toBe(true)
  expect(f.app.subAgents.store.getState().panel?.parentId).toBe('new-main')
  expect(released).not.toHaveBeenCalled()
  expect(f.services.subAgent.watchSession).toHaveBeenCalledTimes(1)
})

it('启动只清理首份目录里的遗留侧聊，失败不阻塞主界面，后来的未知侧聊不消费', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = applicationFixture(), archive = deferred<void>()
  f.events.sessions.subscribe.mockImplementationOnce(handler => { f.events.sessions.handlers.add(handler); handler({ ready: true, sessions: [hostSession('a')], sideChats: [hostSession('orphan')] }); return () => { f.events.sessions.handlers.delete(handler) } })
  f.services.session.archive.mockReturnValueOnce(archive.promise)
  const app = createApplication(f.services); disposers.push(() => app.dispose())
  await vi.waitFor(() => expect(f.services.session.archive).toHaveBeenCalledWith('orphan'))
  f.events.running.emit('orphan'); f.events.interaction.emit(approval('late', 'orphan'))
  expect(f.services.chat.followSession).not.toHaveBeenCalled()
  expect(app.interactions.store.getState().requests).toEqual([])
  archive.reject(new Error('offline')); await app.ready
  expect(app.store.getState().phase).toBe('ready')
  expect(app.workspace.getSession('orphan')).toBeNull()
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [hostSession('foreign')] }); f.events.running.emit('foreign')
  expect(f.services.session.archive).not.toHaveBeenCalledWith('foreign')
  expect(f.services.chat.followSession).not.toHaveBeenCalled()
})

it('销毁不归档已就绪侧聊，待创建的迟到侧聊归档；十轮不累积监听或状态', async () => {
  for (let i = 0; i < 10; i++) {
    const f = await fixture(); await f.chats.open('a'); const id = f.chats.selected('a')!.sessionId!
    const fork = deferred<string>(); f.services.chat.forkSideChat.mockReturnValueOnce(fork.promise)
    const opening = f.chats.open('a'); f.app.dispose(); expect(await opening).toBe(false)
    expect(f.services.session.archive).not.toHaveBeenCalledWith(id)
    fork.resolve('late-'+i); await vi.waitFor(() => expect(f.services.session.archive).toHaveBeenCalledWith('late-'+i))
    expect(f.chats.store.getState().tabs.size).toBe(0)
    expect(f.app.workspace.store.getState().operatingSessionIds.size).toBe(0)
    expect(f.events.sessions.handlers.size).toBe(0)
  }
})

it('还没有自己的消息时，收到的待办是从主对话带来的，不算它的；宿主清空后照常跟随', async () => {
  const f = await fixture(), handlers = new Map<string, (todos: ChatTodo[]) => void>(), todos: ChatTodo[] = [{ content: '主对话的待办', status: 'inProgress' }]
  f.services.chat.watchTodos.mockImplementation((id, handler) => { handlers.set(id, handler); handler(todos); return () => {} })
  await f.chats.open('a')
  const id = f.chats.selected('a')!.sessionId!, own = () => f.app.chat.store.getState().sessions.get(id)?.todos
  expect(handlers.has(id)).toBe(true); expect(own()).toEqual([])
  f.app.workspace.updateMessages(id, () => [{ id: 'u', sessionId: id, role: 'user', content: '问', status: 'done', createdAt: 1 }])
  handlers.get(id)!([]); expect(own()).toEqual([])
  handlers.get(id)!([{ content: '侧聊自己的', status: 'pending' }]); expect(own()).toHaveLength(1)
})

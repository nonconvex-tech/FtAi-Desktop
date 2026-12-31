import { createFeatureRegistry } from '@/stores/react/features'
import { afterEach, expect, it, vi } from 'vitest'
import { createWorkspace } from '@/stores/react/workspace'
import { createComposer } from '@/stores/react/composer'
import { remoteSupportsAttachments } from '@/lib/session-location'
import { createChat } from '@/stores/react/chat'
import { createSending } from '@/stores/react/sending'
import { chatTurnId, type ChatStreamEvent, type SessionQueue } from '@/services/chat.service'
import { messageBlocked } from '@/lib/chat-error'
import { createMessageReference } from '@/lib/chat-reference'
import { applicationFixture, channel, deferred, hostSession } from './helpers/react-application'
import { mergeHistory } from '@/stores/react/chat-messages'
import type { ChatGoal, SessionWorktree } from '@/types'
import type { AppLocale } from '@/i18n/locale'
import { subscriptionFixture } from './helpers/subscription-provider'
import { managedExtensionFixture } from './helpers/managed-extension'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => void)[] = []
afterEach(() => { disposers.splice(0).forEach(dispose => dispose()); vi.restoreAllMocks() })
const models = { providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: ['high' as const] }, { id: 'next', name: 'Next', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } }
const created = { status: 'created' as const, worktreeId: 'tree', worktreePath: '/repo/tree', branch: 'task', baseBranch: 'main', projectPath: '/repo', copiedPaths: [], copyFailures: [] }
const chatGoal = (id: string): ChatGoal => ({ id, revision: 1, objective: 'objective', phase: 'active', roundsStarted: 0, maxRounds: 1, armed: true })
const tree: SessionWorktree = { id: 'tree', path: '/repo/tree', branch: 'task', baseBranch: 'main', projectPath: '/repo', createdAt: 1 }
async function fixture() {
  const f = applicationFixture(), queues = new Map<string, ReturnType<typeof channel<[SessionQueue]>>>()
  f.services.chat.watchQueue.mockImplementation((id, handler) => {
    const event = channel<[SessionQueue]>(id, [], [{ running: false, items: [] }]); queues.set(id, event); return event.subscribe(handler)
  })
  const workspace = createWorkspace(f.services.foundation.persistence, f.services.session, key => key)
  await workspace.hydrate(); workspace.applyModels(models)
  workspace.applyProjects({ ready: true, projects: [{ id: 'repo', name: 'Repo', folderPath: '/repo', createdAt: 1, updatedAt: 1 }] })
  workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  const chat = createChat(workspace, f.services.chat); chat.connect(); await chat.ensureHistory('a'); await chat.ensureHistory('b')
  let ready = true, locale: AppLocale = 'zh-CN', deviceReady = true
  const clearCancelled = vi.fn(), composer = createComposer(workspace, f.services.composer, f.services.foundation.persistence, key => key, (id, message) => sending.submit(id, message))
  const sending = createSending(workspace, chat, composer, { ...f.services.sending, chat: f.services.chat, goal: f.services.goal }, { ready: () => ready, clearCancelled, locale: () => locale, t: key => key, deviceReady: () => deviceReady })
  f.services.chat.streamMessage.mockImplementation(async function* (request) {
    await request.onAccepted?.({ turnId: chatTurnId(request.sessionId, 1) })
    yield { type: 'turn-started', turnId: chatTurnId(request.sessionId, 1), operation: 'turn' }
    yield { type: 'user-message', itemId: 'host-' + request.clientUserMessageId, clientUserMessageId: request.clientUserMessageId, turnId: chatTurnId(request.sessionId, 1), input: { content: request.content, attachments: request.attachments ?? [], references: request.references ?? [], reviewComments: request.reviewComments ?? [], skills: request.skills ?? [] } }
    yield { type: 'text-delta', delta: 'answer' }
    yield { type: 'done', messageId: 'end' }
  })
  disposers.push(() => { sending.dispose(); composer.dispose(); chat.dispose(); workspace.dispose() })
  return { ...f, workspace, composer, sending, chat, queues, clearCancelled, ready: (value: boolean) => { ready = value }, deviceReady: (value: boolean) => { deviceReady = value } }
}

it('订阅只允许本机手动发送，拒绝代发和 Goal，自动审批收紧为手动且不改全局偏好', async () => {
  const f = await fixture(), sub = subscriptionFixture()
  disposers.push(sub.unregister)
  const paid = { ...models.providers[0]!, name: 'personal', subscription: true }
  f.workspace.applyModels({ ...models, providers: [paid, ...models.providers] })
  await f.workspace.selectModel('a', { providerName: 'personal', model: 'm' })
  f.composer.setText('a', 'draft')
  expect(f.sending.canSubmit('a')).toBe(true)
  expect(await f.sending.submit('a', { content: 'auto' })).toBe(false)
  f.composer.setGoal('a', true)
  expect(f.sending.canSubmit('a')).toBe(false)
  expect(await f.sending.submit('a')).toBe(false)
  f.composer.setGoal('a', false)
  expect(f.composer.capture('a')?.config).toMatchObject({ providerName: 'personal', model: 'm', permissionMode: 'request' })
  expect(f.workspace.store.getState().defaultPermission).toBe('autoReview')
  expect(await f.sending.submit('a')).toBe(true)
  f.workspace.applyModels(models)
  f.composer.setText('a', 'keep')
  expect(f.sending.canSubmit('a')).toBe(false)
  expect(await f.sending.submit('a')).toBe(false)
  expect(f.workspace.drafts.get('a').draft).toBe('keep')
})

it('普通模型的代发和运行中的追加均向宿主标明来源，用户草稿不携带代发标记', async () => {
  const f = await fixture()
  f.composer.setText('a', 'draft')
  expect(f.composer.capture('a')?.config.delegated).toBeUndefined()
  expect(await f.sending.submit('a', { content: 'plugin' })).toBe(true)
  expect(f.services.chat.streamMessage.mock.calls[0]?.[0].delegated).toBe(true)
  f.queues.get('a')!.emit({ running: true, items: [] })
  expect(await f.sending.submit('a', { content: 'follow-up' })).toBe(true)
  expect(f.services.chat.submitFollowUp.mock.calls[0]?.[0].delegated).toBe(true)
  expect(f.workspace.drafts.get('a').draft).toBe('draft')
})

it('会话操作同步占用发送门禁，普通输入、App 代发与压缩均拒绝，释放后可发送', async () => {
  const f = await fixture(); f.composer.setText('a', 'keep')
  expect(f.sending.canSubmit('a')).toBe(true)
  const release = f.workspace.acquireOperation('a')!
  expect(f.sending.canSubmit('a')).toBe(false)
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(await f.sending.submit('a', { content: 'app' })).toBe(false)
  expect(await f.sending.compact('a')).toBe(false)
  expect(f.workspace.drafts.get('a').draft).toBe('keep')
  release(); expect(f.sending.canSubmit('a')).toBe(true)
  expect(await f.composer.requestSubmit('a')).toBe(true)
})

it('远程会话的设备没连上时不能发送，草稿留着；连上后照常', async () => {
  const f = await fixture(); f.composer.setText('a', 'keep')
  f.deviceReady(false)
  expect(f.sending.canSubmit('a')).toBe(false)
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(f.workspace.drafts.get('a').draft).toBe('keep')
  f.deviceReady(true)
  expect(f.sending.canSubmit('a')).toBe(true)
})

it('统一门禁拒绝未就绪、未读历史、归档、无效模型与交接；所有入口保留草稿', async () => {
  const f = await fixture(); f.composer.setText('a', 'hello'); f.ready(false)
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(await f.composer.requestSubmit('a', { content: 'app' })).toBe(false)
  f.ready(true)
  f.workspace.applyCatalog({ ready: true, sessions: [hostSession('a', { archived: true }), hostSession('b'), hostSession('unread')], sideChats: [] })
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(await f.composer.requestSubmit('unread', { content: 'unread app input' })).toBe(false)
  f.workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  f.workspace.updateLocal('a', { draftGoal: true })
  expect(f.sending.canSubmit('a')).toBe(true)
  f.workspace.updateLocal('a', { draftGoal: false }); f.workspace.bindWorktree('a', { ...tree, handoff: {} as SessionWorktree['handoff'] })
  expect(await f.composer.requestSubmit('a')).toBe(false)
  f.workspace.bindWorktree('a', undefined); f.workspace.applyModels({ providers: [], defaultSelection: { providerName: '', model: '' } })
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(f.workspace.drafts.get('a').draft).toBe('hello'); expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
})

it('同步防重但允许 A/B 并发，设置等待前冻结模型，切会话后不清新草稿', async () => {
  const f = await fixture(), write = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(write.promise)
  const writing = f.workspace.setWebSearch('a', false)
  f.composer.setText('a', 'A'); const a = f.composer.requestSubmit('a')
  expect(await f.composer.requestSubmit('a')).toBe(false)
  await vi.waitFor(() => expect(f.services.session.setWebSearchEnabled).toHaveBeenCalledTimes(1))
  const selecting = f.workspace.selectModel('a', { providerName: 'p', model: 'next' })
  f.workspace.selectSession('b'); await f.workspace.selectModel('b', { providerName: 'p', model: 'm' }); f.composer.setText('b', 'B'); expect(await f.composer.requestSubmit('b')).toBe(true)
  f.composer.setText('a', 'new A'); write.resolve(); await writing; await selecting; expect(await a).toBe(true)
  expect(f.services.chat.streamMessage.mock.calls.map(([input]) => [input.sessionId, input.content, input.model])).toEqual([['b', 'B', 'm'], ['a', 'A', 'm']])
  expect(f.workspace.drafts.get('a').draft).toBe('new A'); expect(f.workspace.drafts.get('b').draft).toBe('')
  expect(f.workspace.messages.get('a').map(message => message.content)).toEqual(['A', 'answer'])
})

it('首发才转正并等待创建、模型、权限、联网与数据写入；创建失败不提交且可重试', async () => {
  const f = await fixture(), create = deferred<void>()
  f.workspace.newChat('repo'); const id = f.workspace.store.getState().currentSessionId!
  await f.chat.ensureHistory(id); f.composer.setText(id, 'first')
  expect(f.services.session.create).not.toHaveBeenCalled()
  f.services.session.create.mockReturnValueOnce(create.promise)
  const sending = f.composer.requestSubmit(id)
  // 新对话没选预设：不带预设，宿主按默认的定
  await vi.waitFor(() => expect(f.services.session.create).toHaveBeenCalledWith(id, 'repo', undefined, undefined))
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  create.reject(new Error('offline')); expect(await sending).toBe(false)
  expect(f.workspace.drafts.get(id).draft).toBe('first')
  expect(await f.composer.requestSubmit(id)).toBe(true)
  expect(f.services.session.create).toHaveBeenCalledTimes(2)
  expect(f.services.session.setPermissionMode).toHaveBeenCalledWith(id, 'autoReview')
  expect(f.services.session.setWebSearchEnabled).toHaveBeenCalledWith(id, true)
  expect(f.services.session.setDataSourceSelections).toHaveBeenCalledWith(id, [])
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
})

it('等待设置队尾，包括等待中后来加入的写入；不抢在宿主设置之前发出输入', async () => {
  const f = await fixture(), web = deferred<void>(), data = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(web.promise); f.services.session.setDataSourceSelections.mockReturnValueOnce(data.promise)
  const writing = f.workspace.setWebSearch('a', false)
  f.composer.setText('a', 'wait'); const send = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.services.session.setWebSearchEnabled).toHaveBeenCalled())
  const later = f.workspace.setDataSelections('a', [{ source: 'x' }]); web.resolve(); await writing
  await vi.waitFor(() => expect(f.services.session.setDataSourceSelections).toHaveBeenCalled())
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled(); data.resolve(); await later
  expect(await send).toBe(true)
})

it('运行中按模式排队/插话，传输失败保留草稿，成功也不清传输期间新编辑的内容', async () => {
  const f = await fixture(), transfer = deferred<void>()
  f.queues.get('a')!.emit({ running: true, items: [] }); f.composer.setText('a', 'queued')
  f.services.chat.submitFollowUp.mockReturnValueOnce(transfer.promise)
  const sending = f.composer.requestSubmit('a'); expect(await f.composer.requestSubmit('a')).toBe(false)
  await vi.waitFor(() => expect(f.services.chat.submitFollowUp).toHaveBeenCalledTimes(1))
  f.composer.setText('a', 'new'); transfer.resolve(); expect(await sending).toBe(true)
  expect(f.workspace.drafts.get('a').draft).toBe('new'); expect(f.services.chat.submitFollowUp.mock.calls[0]?.[1]).toBe('queue')
  f.workspace.setQueueMode(false); f.services.chat.submitFollowUp.mockRejectedValueOnce(new Error('reject'))
  expect(await f.composer.requestSubmit('a')).toBe(false); expect(f.workspace.drafts.get('a').draft).toBe('new')
  expect(f.services.chat.submitFollowUp.mock.calls[1]?.[1]).toBe('steer')
  expect(await f.composer.requestSubmit('a')).toBe(true); expect(f.workspace.drafts.get('a').draft).toBe('')
})

it('接受后即可排队；停止真正发 stop，流跟到空闲；队列停放不自动重发', async () => {
  const f = await fixture(), stopped = deferred<void>()
  f.services.chat.streamMessage.mockImplementationOnce(async function* (request, options) {
    await request.onAccepted?.({ turnId: chatTurnId('a', 1) })
    yield { type: 'turn-started', turnId: chatTurnId('a', 1), operation: 'turn' }
    options?.stop?.addEventListener('abort', () => stopped.resolve(), { once: true })
    await stopped.promise
    yield { type: 'interrupted', cause: 'user' }
  })
  f.composer.setText('a', 'start'); const first = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.sending.store.getState().sessions.get('a')?.preparing).toBe(false))
  f.queues.get('a')!.emit({ running: true, items: [] }); f.composer.setText('a', 'next')
  expect(await f.composer.requestSubmit('a')).toBe(true)
  expect(f.sending.stop('a')).toBe(true); await first
  expect(f.chat.store.getState().sessions.get('a')).toMatchObject({ running: false, stopping: false })
  f.queues.get('a')!.emit({ running: false, items: [{ id: 'parked', steering: false, input: { content: 'old', attachments: [], references: [], reviewComments: [], skills: [] } }] })
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
  f.composer.setText('a', 'after stop'); expect(await f.composer.requestSubmit('a')).toBe(true)
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(2)
})

it('队列按宿主顺序显示，删除/转插话同条同步防重，停着时也能转插话（宿主直接发出）', async () => {
  const f = await fixture(), update = deferred<boolean>(), input = { content: 'queued', attachments: [], references: [], reviewComments: [], skills: [] }
  f.queues.get('a')!.emit({ running: true, items: [{ id: '2', steering: false, input }, { id: '1', steering: false, input }] })
  expect(f.chat.store.getState().sessions.get('a')?.queue.items.map(item => item.id)).toEqual(['2', '1'])
  f.services.chat.updateQueuedPrompt.mockReturnValueOnce(update.promise)
  const removing = f.sending.updateQueue('a', '2', 'remove')
  expect(await f.sending.updateQueue('a', '2', 'steer')).toBe(false)
  update.resolve(true); expect(await removing).toBe(true)
  f.queues.get('a')!.emit({ running: false, items: [{ id: '1', steering: false, input }] })
  expect(await f.sending.updateQueue('a', '1', 'steer')).toBe(true)
  expect(await f.sending.updateQueue('a', '1', 'remove')).toBe(true)
})

it('排队转插话后，宿主一取走就结束未读，正式气泡到达前保留正文', async () => {
  const f = await fixture(), queue = f.queues.get('a')!
  const input = { content: 'follow up', attachments: [], references: [], reviewComments: [], skills: [] }
  const item = { id: 'host', clientUserMessageId: 'client', steering: true, input }
  const state = () => f.chat.store.getState().sessions.get('a')!
  f.chat.rememberPayload('a', 'client', { ...input, editorContent: input.content })
  queue.emit({ running: true, items: [{ ...item, steering: false }] })
  expect(await f.sending.updateQueue('a', item.id, 'steer')).toBe(true)
  queue.emit({ running: true, items: [item] })
  expect(state().unread.map(entry => entry.id)).toEqual([item.id])

  // 取走后可能先收到其他队列更新，用户消息还在等待后续事件合并。
  const other = { ...item, id: 'other', clientUserMessageId: 'other-client' }
  queue.emit({ running: true, items: [] })
  queue.emit({ running: true, items: [other] })
  expect(state().unread.map(entry => entry.id)).toEqual([other.id])
  expect(state().claimed.map(entry => entry.payload.content)).toEqual([input.content])
  expect(await f.sending.updateQueue('a', item.id, 'remove')).toBe(false)
  const turnId = chatTurnId('a', 1)
  await f.chat.consume('a', async function* () {
    yield { type: 'turn-started', turnId, operation: 'turn' }
    yield { type: 'user-message', turnId, itemId: 'user:1', clientUserMessageId: 'client', input }
  })
  expect(state().claimed).toEqual([])
  expect(state().unread.map(entry => entry.id)).toEqual([other.id])
  expect(f.workspace.messages.get('a').filter(message => message.role === 'user').map(message => message.content)).toEqual([input.content])
})

it('转插话的回包晚于队列推送时，新气泡可以立即撤回，重复点击仍被拦截', async () => {
  const f = await fixture(), queue = f.queues.get('a')!, steering = deferred<boolean>(), removing = deferred<boolean>()
  const input = { content: 'pending', attachments: [], references: [], reviewComments: [], skills: [] }
  const item = { id: 'host', clientUserMessageId: 'client', steering: true, input }
  f.chat.rememberPayload('a', 'client', { ...input, editorContent: input.content })
  queue.emit({ running: true, items: [{ ...item, steering: false }] })
  f.services.chat.updateQueuedPrompt.mockImplementation(async (_id, _item, action) => action === 'steer' ? steering.promise : removing.promise)
  const steer = f.sending.updateQueue('a', item.id, 'steer')
  queue.emit({ running: true, items: [item] })
  const withdraw = f.sending.updateQueue('a', item.id, 'remove')
  expect(await f.sending.updateQueue('a', item.id, 'remove')).toBe(false)
  queue.emit({ running: true, items: [] })
  removing.resolve(true)
  expect(await withdraw).toBe(true)
  steering.resolve(true)
  expect(await steer).toBe(true)
  expect(f.chat.store.getState().sessions.get('a')).toMatchObject({ unread: [], claimed: [] })
})

it('撤回时宿主先取走的消息不报对话失败，退回队列后仍可撤回', async () => {
  const f = await fixture(), queue = f.queues.get('a')!
  const input = { content: 'pending', attachments: [], references: [], reviewComments: [], skills: [] }
  const item = { id: 'host', clientUserMessageId: 'client', steering: true, input }
  f.chat.rememberPayload('a', 'client', { ...input, editorContent: 'original' })
  queue.emit({ running: true, items: [item] })
  f.services.chat.updateQueuedPrompt.mockResolvedValueOnce(false)
  expect(await f.sending.updateQueue('a', item.id, 'remove')).toBe(false)
  expect(f.sending.errorInfo('a')).toBeNull()
  queue.emit({ running: true, items: [] })
  expect(f.chat.store.getState().sessions.get('a')?.claimed[0]?.payload.editorContent).toBe('original')
  queue.emit({ running: true, items: [item] })
  expect(f.chat.store.getState().sessions.get('a')).toMatchObject({ unread: [{ id: item.id }], claimed: [] })
  expect(await f.sending.updateQueue('a', item.id, 'remove')).toBe(true)
  expect(f.chat.store.getState().sessions.get('a')).toMatchObject({ unread: [], claimed: [] })
})

it('MCP App 代发共用门禁但不带用户附件、不清草稿、不解除人工取消', async () => {
  const f = await fixture(); f.composer.setText('a', 'user draft')
  f.workspace.updateLocal('a', { draftAttachments: [{ id: 'file', name: 'file', path: '/secret', kind: 'file', createdAt: 1 }] })
  expect(await f.composer.requestSubmit('a', { content: 'app text' })).toBe(true)
  expect(f.services.chat.streamMessage.mock.calls[0]?.[0]).toMatchObject({ content: 'app text', attachments: [] })
  expect(f.workspace.drafts.get('a')).toMatchObject({ draft: 'user draft', draftAttachments: [{ path: '/secret' }] })
  expect(f.clearCancelled).not.toHaveBeenCalled()
})

it('准备中停止或销毁，迟到配置不启动；流异常收口并允许下一轮', async () => {
  const f = await fixture(), write = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(write.promise)
  const writing = f.workspace.setWebSearch('a', false)
  f.composer.setText('a', 'cancel'); const first = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.services.session.setWebSearchEnabled).toHaveBeenCalled())
  f.sending.stop('a'); write.resolve(); await writing; expect(await first).toBe(false)
  expect(f.workspace.drafts.get('a').draft).toBe('cancel')
  f.services.chat.streamMessage.mockImplementationOnce(async function* (): AsyncGenerator<ChatStreamEvent> { throw new Error('lost') })
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(f.chat.store.getState().sessions.get('a')?.running).toBe(false)
  expect(f.workspace.messages.get('a').some(message => message.status === 'streaming')).toBe(false)
  f.composer.setText('a', 'retry'); expect(await f.composer.requestSubmit('a')).toBe(true)
})

it('模型等待期间失效时不发送、不清草稿', async () => {
  const f = await fixture(), write = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(write.promise)
  const writing = f.workspace.setWebSearch('a', false)
  f.composer.setText('a', 'valid'); const sending = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.services.session.setWebSearchEnabled).toHaveBeenCalled())
  f.workspace.applyModels({ providers: [], defaultSelection: models.defaultSelection }); write.resolve(); await writing
  expect(await sending).toBe(false); expect(f.workspace.drafts.get('a').draft).toBe('valid')
})

/** 会话 a 用企业席位的托管路由聊过，随后切到个人账号：目录里只剩个人的托管路由与它的默认模型。 */
async function switchedOrganization() {
  const f = await fixture()
  disposers.push(managedExtensionFixture())
  const route = (name: string) => ({ name, displayName: name, models: [{ id: 'm', name: 'M', reasoningEfforts: ['high' as const] }] })
  const company = { providers: [route('managed-ext')], defaultSelection: null, routeDefaultSelection: { providerName: 'managed-ext', model: 'm' } }
  f.workspace.applyModels(company)
  f.workspace.applyCatalog({ ready: true, sessions: [hostSession('a', { model: { providerName: 'managed-ext', model: 'm' } }), hostSession('b')], sideChats: [] })
  const personal = { providers: [route('ftai')], defaultSelection: { providerName: 'managed-ext', model: 'm' }, routeDefaultSelection: { providerName: 'ftai', model: 'm' } }
  f.workspace.applyModels(personal)
  return { ...f, company, personal, recorded: () => f.workspace.getSession('a')?.selectedProviderName, written: () => f.services.session.selectModel.mock.calls.at(-1) }
}

it('切换组织后已有会话直接能发，请求带的是新主体的默认模型；没发之前不改会话的记录', async () => {
  const f = await switchedOrganization()
  f.composer.setText('a', 'hi')
  expect(f.sending.status('a')).toBe('send')
  expect(f.recorded()).toBe('managed-ext')
  expect(await f.composer.requestSubmit('a')).toBe(true)
  expect(f.services.chat.streamMessage.mock.calls[0]?.[0]).toMatchObject({ providerName: 'ftai', model: 'm', effort: undefined })
  f.workspace.applyModels(f.company)
  expect(f.composer.capture('a', { content: 'x' })?.config).toMatchObject({ providerName: 'managed-ext', model: 'm' })
})

it('待发草稿切换组织后首发，建会话与请求都用新主体的默认模型', async () => {
  const f = await switchedOrganization()
  f.workspace.applyModels(f.company); f.workspace.newChat()
  const id = f.workspace.store.getState().currentSessionId!
  await f.chat.ensureHistory(id)
  f.workspace.applyModels(f.personal); f.composer.setText(id, 'first')
  expect(await f.composer.requestSubmit(id)).toBe(true)
  expect(f.written()).toMatchObject([id, { providerName: 'ftai', model: 'm' }])
  expect(f.services.chat.streamMessage.mock.calls[0]?.[0]).toMatchObject({ providerName: 'ftai', model: 'm' })
})

it('压缩、恢复目标、运行中追加、排队转插话不带模型：交给宿主之前先把会话换到显示的那个', async () => {
  const goal = chatGoal('g'), input = { content: 'queued', attachments: [], references: [], reviewComments: [], skills: [] }
  type Switched = Awaited<ReturnType<typeof switchedOrganization>>
  const requests: [string, (f: Switched, reached: () => void) => Promise<unknown>][] = [
    ['compact', (f, reached) => {
      f.services.chat.streamCompact.mockImplementation(async function* () { reached(); yield { type: 'done', messageId: 'c' } })
      return f.sending.compact('a')
    }],
    ['resume', (f, reached) => { f.services.goal.resume.mockImplementation(async () => reached()); return f.sending.changeGoal('a', goal, 'resume') }],
    ['followUp', (f, reached) => {
      f.services.chat.submitFollowUp.mockImplementation(async () => reached())
      f.queues.get('a')!.emit({ running: true, items: [] }); f.composer.setText('a', 'more')
      return f.composer.requestSubmit('a')
    }],
    ['steer', (f, reached) => {
      f.services.chat.updateQueuedPrompt.mockImplementation(async () => { reached(); return true })
      f.queues.get('a')!.emit({ running: false, items: [{ id: '1', steering: false, input }] })
      return f.sending.updateQueue('a', '1', 'steer')
    }],
  ]
  for (const [name, request] of requests) {
    const f = await switchedOrganization()
    let hostModel: unknown
    expect(await request(f, () => { hostModel = f.written()?.[1] }), name).toBe(true)
    expect(hostModel, name).toMatchObject({ providerName: 'ftai', model: 'm' })
    expect(f.recorded(), name).toBe('ftai')
  }
})

it('建工作树失败后切换了组织，重试按新主体的默认模型发出', async () => {
  const f = await switchedOrganization()
  f.workspace.applyModels(f.company); f.workspace.newChat('repo')
  const id = f.workspace.store.getState().currentSessionId!
  await f.chat.ensureHistory(id); f.workspace.setWorktreePlan(id, { baseBranch: 'main' }); f.composer.setText(id, 'task')
  f.services.sending.worktree.create.mockResolvedValueOnce({ ...created, status: 'copyFailed', copyFailures: [{ kind: 'file', path: '.env', detail: 'denied' }] })
  expect(await f.composer.requestSubmit(id)).toBe(false)
  f.workspace.applyModels(f.personal)
  f.services.sending.worktree.retryCopy.mockResolvedValueOnce(created)
  expect(await f.sending.retryWorktree(id)).toBe(true)
  expect(f.services.chat.streamMessage.mock.calls[0]?.[0]).toMatchObject({ providerName: 'ftai', model: 'm' })
})

it('会话记着的模型还可用时，压缩不另写会话的选择', async () => {
  const f = await switchedOrganization()
  f.workspace.applyModels(f.company)
  f.services.chat.streamCompact.mockImplementation(async function* () { yield { type: 'done', messageId: 'c' } })
  expect(await f.sending.compact('a')).toBe(true)
  expect(f.services.session.selectModel).not.toHaveBeenCalled()
})

it('会话换不到可用的模型时不恢复目标，编辑照样保存', async () => {
  const f = await switchedOrganization(), goal = chatGoal('g')
  vi.spyOn(f.workspace, 'commitModel').mockResolvedValue(false)
  expect(await f.sending.changeGoal('a', goal, 'resume')).toBe(false)
  expect(f.services.goal.resume).not.toHaveBeenCalled()
  expect(await f.sending.changeGoal('a', goal, 'edit', 'next')).toBe(true)
  expect(f.services.goal.edit).toHaveBeenCalledWith('a', goal, 'next')
})

it('宿主没收下换过去的模型时不压缩', async () => {
  const f = await switchedOrganization()
  f.services.session.selectModel.mockRejectedValueOnce(new Error('unavailable'))
  expect(await f.sending.compact('a')).toBe(false)
  expect(f.services.chat.streamCompact).not.toHaveBeenCalled()
  expect(f.recorded()).toBe('managed-ext')
})

it('worktree 只在首发创建，复制失败认领目录；重试只复制并复用原用户消息续发', async () => {
  const f = await fixture()
  f.workspace.newChat('repo'); const id = f.workspace.store.getState().currentSessionId!
  await f.chat.ensureHistory(id); f.workspace.setWorktreePlan(id, { baseBranch: 'main' }); f.composer.setText(id, 'task')
  expect(f.services.sending.worktree.create).not.toHaveBeenCalled()
  const creating = deferred<typeof created & { status: 'copyFailed' }>()
  f.services.sending.worktree.create.mockReturnValueOnce(creating.promise)
  const first = f.composer.requestSubmit(id)
  // 设置工作树期间正文只在用户气泡里，输入框已清空，并标记为设置中。
  await vi.waitFor(() => expect(f.services.sending.worktree.create).toHaveBeenCalled())
  expect(f.workspace.drafts.get(id).draft).toBe('')
  expect(f.workspace.messages.get(id).map(message => message.content)).toEqual(['task'])
  expect(f.workspace.store.getState().settingUpWorktreeIds.has(id)).toBe(true)
  creating.resolve({ ...created, status: 'copyFailed', copyFailures: [{ kind: 'file', path: '.env', detail: 'denied' }] })
  expect(await first).toBe(false)
  expect(f.workspace.store.getState().settingUpWorktreeIds.has(id)).toBe(false)
  const session = f.workspace.getSession(id)!, messageId = session.worktreeCreationFailure?.request?.userMessageId
  // 首发触发的创建失败把新对话标题换成失败标题。
  expect(session.title).toBe('worktree.creationFailedSessionTitle')
  expect(session.worktree?.path).toBe('/repo/tree'); expect(session.worktreeCreationFailure?.phase).toBe('copy')
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(await f.composer.requestSubmit(id)).toBe(false)
  f.services.sending.worktree.retryCopy.mockResolvedValueOnce(created)
  expect(await f.sending.retryWorktree(id)).toBe(true)
  expect(f.services.sending.worktree.create).toHaveBeenCalledTimes(1); expect(f.services.sending.worktree.retryCopy).toHaveBeenCalledTimes(1)
  expect(f.services.chat.streamMessage.mock.calls[0]?.[0]).toMatchObject({ clientUserMessageId: messageId, cwd: '/repo/tree', content: 'task' })
  expect(f.workspace.messages.get(id).filter(message => message.role === 'user')).toHaveLength(1)
  expect(f.workspace.getSession(id)?.worktreeCreationFailure).toBeUndefined()
  // 建工作树之前就记进了输入历史，续发时不再记一遍。
  expect(f.workspace.drafts.get(id).promptHistory).toEqual(['task'])
})

it('真实 cwd 缺失时保留草稿并显式恢复；现有 worktree 仅补子目录，不覆盖旧快照', async () => {
  const f = await fixture(), binding = { ...tree, cwd: '/repo/tree/nested', cleanupSnapshot: { headCommit: 'head', snapshotCommit: 'snap', createdAt: 1, reason: 'quota' as const } }
  f.workspace.bindWorktree('a', binding); f.composer.setText('a', 'keep')
  f.services.sending.worktree.conversationCwdState.mockResolvedValueOnce({ status: 'missing', conversationCwd: binding.cwd })
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(f.workspace.drafts.get('a').draft).toBe('keep')
  f.services.sending.worktree.snapshotState.mockResolvedValueOnce({ status: 'available' })
  f.services.sending.worktree.ensureConversationCwd.mockResolvedValueOnce(binding.cwd)
  expect(await f.sending.restore('a')).toBe(true)
  expect(f.services.sending.worktree.restore).not.toHaveBeenCalled()
  expect(f.workspace.getSession('a')?.worktree?.cleanupSnapshot).toBeUndefined()
  expect(await f.composer.requestSubmit('a')).toBe(true)
})

it('还原卡出现即检查：缺失 cwd 可还原；还原失败回到无法检查且不弹错误卡；重试时目录已被外部重建就收起放行', async () => {
  const f = await fixture(), cleanupSnapshot = { headCommit: 'head', snapshotCommit: 'snap', createdAt: 1, reason: 'quota' as const }
  f.workspace.bindWorktree('a', { ...tree, cleanupSnapshot }); f.composer.setText('a', 'keep')
  const state = () => f.sending.store.getState().sessions.get('a'), worktree = f.services.sending.worktree
  worktree.conversationCwdState.mockResolvedValueOnce({ status: 'missing', issue: null }).mockResolvedValueOnce({ status: 'missing', issue: null })
  worktree.snapshotState.mockResolvedValueOnce({ status: 'restorable', snapshotRef: 'ref', snapshotCommit: 'snap', issue: null })
  expect(await f.composer.requestSubmit('a')).toBe(false)
  await vi.waitFor(() => expect(state()).toMatchObject({ restorePrompted: true, restoreStatus: 'restorable' }))
  // 还原卡揭示后发送按钮禁用，回车也不再重新检查。
  expect(f.sending.canSubmit('a')).toBe(false)
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(worktree.conversationCwdState).toHaveBeenCalledTimes(2)
  worktree.snapshotState.mockResolvedValueOnce({ status: 'restorable', snapshotRef: 'ref', snapshotCommit: 'snap', issue: null })
  worktree.restore.mockRejectedValueOnce(new Error('occupied'))
  expect(await f.sending.restore('a')).toBe(false)
  expect(state()).toMatchObject({ restorePrompted: true, restoreStatus: 'unavailable', restoring: false, error: null })
  worktree.conversationCwdState.mockResolvedValueOnce({ status: 'available', issue: null })
  worktree.snapshotState.mockRejectedValueOnce(new Error('offline'))
  await f.sending.inspectRestore('a')
  // 目录可用即放行；快照核验失败只是暂不清掉恢复锚点。
  expect(state()?.restorePrompted).toBe(false)
  expect(f.sending.canSubmit('a')).toBe(true)
  expect(f.workspace.getSession('a')?.worktree?.cleanupSnapshot).toEqual(cleanupSnapshot)
})

it('cwd 不可用、快照已消失或检查失败都收敛为无法检查；旧检查迟到的结果不写回', async () => {
  const f = await fixture(), cleanupSnapshot = { headCommit: 'head', snapshotCommit: 'snap', createdAt: 1, reason: 'quota' as const }
  f.workspace.bindWorktree('a', { ...tree, cleanupSnapshot }); f.composer.setText('a', 'keep')
  const state = () => f.sending.store.getState().sessions.get('a'), worktree = f.services.sending.worktree
  worktree.conversationCwdState.mockResolvedValueOnce({ status: 'missing', issue: null }).mockResolvedValueOnce({ status: 'unavailable', issue: null })
  expect(await f.composer.requestSubmit('a')).toBe(false)
  await vi.waitFor(() => expect(state()?.restoreStatus).toBe('unavailable'))
  const late = deferred<{ status: 'restorable'; snapshotRef: string; snapshotCommit: string; issue: null }>()
  worktree.conversationCwdState.mockResolvedValueOnce({ status: 'missing', issue: null }).mockResolvedValueOnce({ status: 'missing', issue: null })
  worktree.snapshotState.mockReturnValueOnce(late.promise).mockResolvedValueOnce({ status: 'gone', snapshotRef: null, snapshotCommit: null, issue: null })
  const first = f.sending.inspectRestore('a')
  expect(state()?.restoreStatus).toBe('checking')
  await vi.waitFor(() => expect(worktree.snapshotState).toHaveBeenCalledTimes(1))
  await f.sending.inspectRestore('a')
  expect(state()?.restoreStatus).toBe('unavailable')
  late.resolve({ status: 'restorable', snapshotRef: 'ref', snapshotCommit: 'snap', issue: null }); await first
  expect(state()?.restoreStatus).toBe('unavailable')
  worktree.conversationCwdState.mockRejectedValueOnce(new Error('ipc'))
  await f.sending.inspectRestore('a')
  expect(state()).toMatchObject({ restorePrompted: true, restoreStatus: 'unavailable' })
})

it('外部已重建真实 cwd 时继续发送；快照核验失败保留锚点', async () => {
  const f = await fixture(); f.workspace.bindWorktree('a', { ...tree, cleanupSnapshot: { headCommit: 'head', snapshotCommit: 'snap', createdAt: 1, reason: 'quota' } }); f.composer.setText('a', 'resume')
  f.services.sending.worktree.conversationCwdState.mockResolvedValueOnce({ status: 'available', conversationCwd: tree.path })
  f.services.sending.worktree.snapshotState.mockRejectedValueOnce(new Error('unavailable'))
  expect(await f.composer.requestSubmit('a')).toBe(true)
  expect(f.workspace.getSession('a')?.worktree?.cleanupSnapshot).toBeDefined()
})

it('停在压缩流时可入队；准备中的非流式占用不接收追加输入', async () => {
  const f = await fixture(), end = deferred<void>()
  const compacting = f.chat.consume('a', async function* () {
    yield { type: 'turn-started', turnId: 'compact-a', operation: 'compaction' }
    await end.promise; yield { type: 'done', messageId: 'compacted' }
  }, { operation: 'compaction' })
  f.composer.setText('a', 'after compact')
  expect(await f.composer.requestSubmit('a')).toBe(true)
  expect(f.services.chat.submitFollowUp).toHaveBeenCalledWith(expect.objectContaining({ content: 'after compact' }), 'queue')
  end.resolve(); await compacting
})

it('迟到配置遇到应用销毁时不发送、不清草稿；原运行销毁只 detach 而不 stop', async () => {
  const f = await fixture(), write = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(write.promise)
  const writing = f.workspace.setWebSearch('a', false)
  f.composer.setText('a', 'keep on close'); const first = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.services.session.setWebSearchEnabled).toHaveBeenCalled())
  f.sending.dispose(); write.resolve(); await writing; expect(await first).toBe(false)
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled(); expect(f.workspace.drafts.get('a').draft).toBe('keep on close')
})

it('慢交接时附件已随这一条拿走，等待期间新增的属于下一条', async () => {
  const f = await fixture(), transfer = deferred<void>()
  f.queues.get('a')!.emit({ running: true, items: [] })
  const file = (id: string) => ({ id, name: id, path: '/tmp/' + id, kind: 'file' as const, createdAt: 1 })
  f.workspace.updateLocal('a', { draftAttachments: [file('old')] })
  f.services.chat.submitFollowUp.mockReturnValueOnce(transfer.promise)
  const send = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.services.chat.submitFollowUp).toHaveBeenCalled())
  expect(f.workspace.drafts.get('a').draftAttachments).toEqual([])
  f.workspace.updateLocal('a', { draftAttachments: [file('new')] })
  transfer.resolve(); expect(await send).toBe(true)
  expect(f.workspace.drafts.get('a').draftAttachments?.map(item => item.id)).toEqual(['new'])
})

it.each([true, false])('审阅评论随正文一起离开输入框；宿主没收下（%s 为收下）时放回来，之后加的评论不受影响', async taken => {
  const f = await fixture(), accepted = deferred<void>()
  f.composer.setText('a', 'with review')
  const review = { id: 'one', path: '/file', comment: 'old', origin: 'file' as const, side: 'right' as const, startLine: 1, endLine: 1, snapshot: 'line', sourceIdentity: 's', scopeId: 'f', contextIdentity: 'c', createdAt: 1 }
  f.workspace.updateLocal('a', { draftReviewComments: [review] })
  f.services.chat.streamMessage.mockImplementationOnce(async function* (request) {
    await accepted.promise
    if (!taken) { yield { type: 'error', error: { kind: 'unknown', message: 'offline' } }; return }
    await request.onAccepted?.({ turnId: 'a:1' }); yield { type: 'done', messageId: 'done' }
  })
  const send = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.services.chat.streamMessage).toHaveBeenCalled())
  expect(f.workspace.drafts.get('a').draftReviewComments).toEqual([])
  f.composer.setText('a', 'new draft'); f.workspace.updateLocal('a', { draftReviewComments: [{ ...review, id: 'two', comment: 'new' }] })
  accepted.resolve(); await send
  expect(f.workspace.drafts.get('a').draftReviewComments?.map(item => item.id)).toEqual(taken ? ['two'] : ['two', 'one'])
  expect(f.workspace.messages.get('a')[0]).toMatchObject({ role: 'user', content: 'with review' })
  expect(f.workspace.drafts.get('a').draft).toBe('new draft')
})

it('停放队列先运行旧轮次，再确认当前占位；前后输入与助手不重复、不串内容', async () => {
  const f = await fixture(), input = (content: string) => ({ content, attachments: [], references: [], reviewComments: [], skills: [] })
  f.queues.get('a')!.emit({ running: false, items: [{ id: 'old', steering: false, input: input('old queue') }] })
  f.services.chat.streamMessage.mockImplementationOnce(async function* (request) {
    yield { type: 'turn-started', turnId: 'a:1', operation: 'turn' }
    yield { type: 'user-message', turnId: 'a:1', itemId: 'old-user', input: input('old queue') }
    yield { type: 'text-delta', delta: 'old answer' }; yield { type: 'done', messageId: 'old-answer' }
    await request.onAccepted?.({ turnId: 'a:2' })
    yield { type: 'turn-started', turnId: 'a:2', operation: 'turn' }
    yield { type: 'user-message', turnId: 'a:2', itemId: 'new-user', clientUserMessageId: request.clientUserMessageId, input: input(request.content) }
    yield { type: 'text-delta', delta: 'new answer' }; yield { type: 'done', messageId: 'new-answer' }
  })
  f.composer.setText('a', 'new input'); expect(await f.composer.requestSubmit('a')).toBe(true)
  expect(f.workspace.messages.get('a').map(message => message.content)).toEqual(['old queue', 'old answer', 'new input', 'new answer'])
  expect(f.workspace.messages.get('a').filter(message => message.status === 'streaming')).toEqual([])
})

it('队列先报告宿主运行、running 通知尚未到达时，停止先接手跟随再发送 stop', async () => {
  const f = await fixture(), stopped = deferred<void>()
  f.chat.setFollowingEnabled(true)
  f.services.chat.followSession.mockImplementationOnce(async function* (_id, options) {
    if (options?.stop?.aborted) stopped.resolve()
    else options?.stop?.addEventListener('abort', () => stopped.resolve(), { once: true })
    await stopped.promise; yield { type: 'interrupted', cause: 'user' }
  })
  f.queues.get('a')!.emit({ running: true, items: [] })
  expect(f.sending.stop('a')).toBe(true)
  await vi.waitFor(() => expect(f.chat.store.getState().sessions.get('a')?.running).toBe(false))
  expect(f.services.chat.followSession).toHaveBeenCalledTimes(1)
  const options = f.services.chat.followSession.mock.calls[0]?.[1]
  expect(options?.stop?.aborted).toBe(true); expect(options?.detach?.aborted).toBe(false)
})


it('Goal 创建期间防重、冻结配置；正文随 Goal 拿走、附件留下，等待期间写的不受影响', async () => {
  const f = await fixture(), create = deferred<ChatGoal>(), write = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(write.promise)
  const writing = f.workspace.setWebSearch('a', false)
  f.composer.setText('a', 'objective'); f.composer.setGoal('a', true)
  f.workspace.updateLocal('a', { draftAttachments: [{ id: 'file', kind: 'file', name: 'file', path: '/file', createdAt: 1 }] })
  f.services.goal.create.mockReturnValueOnce(create.promise)
  const started = f.composer.requestSubmit('a'); expect(await f.composer.requestSubmit('a')).toBe(false)
  await vi.waitFor(() => expect(f.services.session.setWebSearchEnabled).toHaveBeenCalled())
  const selecting = f.workspace.selectModel('a', { providerName: 'p', model: 'next' }); write.resolve(); await writing; await selecting
  await vi.waitFor(() => expect(f.services.goal.create).toHaveBeenCalledTimes(1))
  expect(f.workspace.messages.get('a')).toEqual([expect.objectContaining({ role: 'system', systemNote: { kind: 'goalPrompt' }, content: 'objective' })])
  expect(f.workspace.drafts.get('a')).toMatchObject({ draft: '', draftAttachments: [{ id: 'file' }] })
  f.composer.setText('a', 'later'); f.workspace.selectSession('b'); create.resolve(chatGoal('goal-a')); expect(await started).toBe(true)
  expect(f.services.goal.create).toHaveBeenCalledWith(expect.objectContaining({ objective: 'objective', model: 'm', sessionId: 'a' }))
  expect(f.workspace.drafts.get('a').draft).toBe('later'); expect(f.workspace.drafts.get('a').draftGoal).toBeUndefined()
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled(); expect(f.clearCancelled).toHaveBeenCalledWith('a')
})

it('Goal 提示记下宿主的 Goal id，重读历史认得出是同一条；创建期间已读到历史时只留一条', async () => {
  const f = await fixture(), prompt = { sessionId: 'a', role: 'system' as const, content: 'objective', systemNote: { kind: 'goalPrompt' as const }, createdAt: 1, status: 'done' as const, id: 'goal:1', backendItemId: 'goal-a' }
  f.composer.setText('a', 'objective'); f.composer.setGoal('a', true)
  f.services.goal.create.mockResolvedValueOnce(chatGoal('goal-a'))
  expect(await f.composer.requestSubmit('a')).toBe(true)
  const live = f.workspace.messages.get('a')
  expect(live).toEqual([expect.objectContaining({ systemNote: { kind: 'goalPrompt' }, backendItemId: 'goal-a' })])
  expect(mergeHistory([prompt], live)).toEqual(live)

  const create = deferred<ChatGoal>()
  f.workspace.updateMessages('a', () => [])
  f.composer.setText('a', 'objective'); f.composer.setGoal('a', true)
  f.services.goal.create.mockReturnValueOnce(create.promise)
  const started = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.services.goal.create).toHaveBeenCalledTimes(2))
  f.workspace.updateMessages('a', current => mergeHistory([prompt], current))
  create.resolve(chatGoal('goal-a')); expect(await started).toBe(true)
  expect(f.workspace.messages.get('a')).toEqual([prompt])
})

it('Goal 创建失败撤下目标记录保留草稿，不重试；运行中拒绝 Goal 但 App 仍按普通跟进提交', async () => {
  const f = await fixture(); f.composer.setText('a', 'objective'); f.composer.setGoal('a', true)
  f.services.goal.create.mockRejectedValueOnce(new Error('rejected'))
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(f.workspace.messages.get('a')).toHaveLength(0); expect(f.workspace.drafts.get('a').draftGoal).toBe(true)
  f.queues.get('a')!.emit({ running: true, items: [] })
  expect(f.sending.canSubmit('a')).toBe(false); expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(await f.composer.requestSubmit('a', { content: 'app text' })).toBe(true)
  expect(f.services.goal.create).toHaveBeenCalledTimes(1); expect(f.workspace.drafts.get('a').draft).toBe('objective')
})

it('Goal 变更用捕获的修订并同步防重，过期拒绝不偷偷重试；clear 不停止本轮', async () => {
  const f = await fixture(), pause = deferred<void>()
  const goal = { id: 'g', revision: 4, objective: 'old', phase: 'active' as const, roundsStarted: 1, maxRounds: 256, armed: true }
  f.services.goal.pause.mockReturnValueOnce(pause.promise)
  const changing = f.sending.changeGoal('a', goal, 'pause')
  expect(await f.sending.changeGoal('a', goal, 'clear')).toBe(false)
  pause.reject(new Error('stale revision')); expect(await changing).toBe(false)
  expect(f.services.goal.pause).toHaveBeenCalledExactlyOnceWith('a', goal)
  expect(await f.sending.changeGoal('a', goal, 'edit', ' next ')).toBe(true)
  expect(f.services.goal.edit).toHaveBeenCalledWith('a', goal, 'next')
  expect(await f.sending.changeGoal('a', goal, 'resume')).toBe(true); expect(f.clearCancelled).toHaveBeenCalledTimes(1)
  expect(await f.sending.changeGoal('a', goal, 'clear')).toBe(true); expect(f.services.chat.followSession).not.toHaveBeenCalled()
})

it('手动压缩同步占位，期间可排队，结束后跟随宿主已开始的下一轮，输入只提交一次', async () => {
  const f = await fixture(), end = deferred<void>()
  f.chat.setFollowingEnabled(true)
  let unseen = false
  f.services.chat.hasUnseenRun.mockImplementation(() => unseen)
  f.services.chat.streamCompact.mockImplementation(async function* () {
    yield { type: 'turn-started', turnId: 'a:compact', operation: 'compaction' }
    await end.promise; unseen = true; yield { type: 'done', messageId: 'compact' }
  })
  f.services.chat.followSession.mockImplementation(async function* () {
    unseen = false; yield { type: 'turn-started', turnId: 'a:after', operation: 'turn' }
    yield { type: 'user-message', itemId: 'queued', turnId: 'a:after', input: { content: 'after', attachments: [], references: [], reviewComments: [], skills: [] } }
    yield { type: 'text-delta', delta: 'after answer' }; yield { type: 'done', messageId: 'after' }
  })
  const compacting = f.sending.compact('a'); expect(await f.sending.compact('a')).toBe(false)
  await vi.waitFor(() => expect(f.chat.store.getState().sessions.get('a')?.operation).toBe('compaction'))
  f.composer.setText('a', 'after'); expect(await f.composer.requestSubmit('a')).toBe(true)
  end.resolve(); expect(await compacting).toBe(true)
  await vi.waitFor(() => expect(f.workspace.messages.get('a').at(-1)?.content).toBe('after answer'))
  expect(f.services.chat.submitFollowUp).toHaveBeenCalledTimes(1); expect(f.services.chat.followSession).toHaveBeenCalledTimes(1)
  expect(f.workspace.messages.get('a').filter(m => m.operation === 'compaction')).toHaveLength(1)
  expect(f.workspace.messages.get('a')[0].blocks).toEqual([expect.objectContaining({ item: expect.objectContaining({ type: 'contextCompaction', status: 'completed' }) })])
})

it('压缩失败保留错误状态；stop 跟到空闲，dispose 仅解绑，B 不受影响', async () => {
  const f = await fixture(); let stopped: AbortSignal | undefined, detached: AbortSignal | undefined
  f.services.chat.streamCompact.mockImplementation(async function* (_session, options) {
    stopped = options?.stop; detached = options?.detach
    yield { type: 'turn-started', turnId: 'a:compact', operation: 'compaction' }
    await new Promise<void>(resolve => options?.stop?.addEventListener('abort', () => resolve(), { once: true }))
    yield { type: 'interrupted', cause: 'user' }
  })
  const compacting = f.sending.compact('a')
  await vi.waitFor(() => expect(stopped).toBeDefined())
  f.composer.setText('b', 'B'); expect(await f.composer.requestSubmit('b')).toBe(true)
  expect(f.sending.stop('a')).toBe(true); expect(stopped!.aborted).toBe(true); expect(detached!.aborted).toBe(false)
  expect(await compacting).toBe(false); expect(f.chat.store.getState().sessions.get('a')!.running).toBe(false)
  f.services.chat.streamCompact.mockImplementation(async function* () { yield { type: 'error', error: { kind: 'unknown', message: 'compact failed' } } })
  expect(await f.sending.compact('a')).toBe(false)
  expect(f.workspace.messages.get('a').at(-1)?.status).toBe('error')
})


it('Goal 仅有附件、空目标或侧聊时不创建，准备期间停止/销毁不清草稿', async () => {
  const f = await fixture(), write = deferred<void>()
  f.composer.setGoal('a', true); f.workspace.updateLocal('a', { draftAttachments: [{ id: 'file', kind: 'file', name: 'file', path: '/file' }] })
  expect(f.sending.canSubmit('a')).toBe(false); expect(await f.composer.requestSubmit('a')).toBe(false)
  f.workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [hostSession('side')] })
  await f.chat.ensureHistory('side'); f.composer.setText('side', 'side goal'); f.composer.setGoal('side', true)
  expect(await f.composer.requestSubmit('side')).toBe(false)
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(write.promise)
  const writing = f.workspace.setWebSearch('a', false)
  f.composer.setText('a', 'objective')
  const creating = f.composer.requestSubmit('a'); await vi.waitFor(() => expect(f.services.session.setWebSearchEnabled).toHaveBeenCalled())
  f.sending.stop('a'); write.resolve(); await writing; expect(await creating).toBe(false)
  expect(f.services.goal.create).not.toHaveBeenCalled(); expect(f.workspace.drafts.get('a').draftGoal).toBe(true)
  expect(f.workspace.drafts.get('a').draft).toBe('objective')
})

it.each(['send', 'followUp', 'goal', 'mcp'] as const)('%s 输入都经过插件钩子，取消时不提交、不丢草稿与附件', async kind => {
 const f = await fixture(), registry = createFeatureRegistry(), hook = vi.fn(async () => 'cancel' as const)
 const detach = f.sending.gate.attach(registry)
 registry.register({ id: 'gate', name: () => '', description: () => '', composer: { beforeSend: hook } })
 f.composer.setText('a', 'retained')
 if (kind === 'goal') f.workspace.updateLocal('a', { draftGoal: true })
 if (kind === 'followUp') f.queues.get('a')!.emit({ running: true, items: [] })
 expect(await f.sending.submit('a', kind === 'mcp' ? { content: 'MCP independent input' } : undefined)).toBe(false)
 expect(hook.mock.calls[0]?.[0]).toMatchObject({ session: { sessionId: 'a' }, kind: kind === 'mcp' ? 'send' : kind })
 expect(f.services.chat.streamMessage).not.toHaveBeenCalled(); expect(f.services.chat.submitFollowUp).not.toHaveBeenCalled(); expect(f.services.goal.create).not.toHaveBeenCalled()
 expect(f.workspace.drafts.get('a').draft).toBe('retained')
 detach(); registry.dispose()
})

/** 挂一个由用例控制放行时机的插件检查。 */
function heldGate(f: Awaited<ReturnType<typeof fixture>>) {
  const registry = createFeatureRegistry(), detach = f.sending.gate.attach(registry), asked: { kind: string; settle: ReturnType<typeof deferred<'proceed' | 'cancel'>> }[] = []
  registry.register({ id: 'gate', name: () => '', description: () => '', composer: { beforeSend: ({ kind }) => { const settle = deferred<'proceed' | 'cancel'>(); asked.push({ kind, settle }); return settle.promise } } })
  disposers.push(() => { detach(); registry.dispose() })
  return asked
}

it.each(['proceed', 'cancel', 'throw'] as const)('插件检查期间继续打字（%s）：发出的是按下发送时的那份，新打的字既不混进去也不丢', async decision => {
  const f = await fixture(), asked = heldGate(f), file = { id: 'x', kind: 'file' as const, name: 'a.xlsx', path: '/a.xlsx', createdAt: 1 }
  f.composer.setText('a', '第一句'); f.workspace.updateLocal('a', { draftAttachments: [file] })
  const sending = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(asked).toHaveLength(1))
  expect(f.workspace.drafts.get('a')).toMatchObject({ draft: '', draftAttachments: [] })
  expect(f.sending.status('a')).toBe('preparing')
  f.composer.setText('a', '接着'); f.composer.setText('a', '接着写')
  // 上一份还没放行，这时再按发送不会把两份搅在一起，写的内容原样留着
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(f.workspace.drafts.get('a').draft).toBe('接着写')
  if (decision === 'throw') asked[0]!.settle.reject(new Error('plugin')); else asked[0]!.settle.resolve(decision)
  expect(await sending).toBe(decision === 'proceed')
  const sent = f.services.chat.streamMessage.mock.calls.map(([input]) => [input.content, input.attachments?.map(item => item.id)])
  if (decision === 'proceed') {
    expect(sent).toEqual([['第一句', ['x']]])
    expect(f.workspace.drafts.get('a')).toMatchObject({ draft: '接着写', draftAttachments: [] })
  } else {
    expect(sent).toEqual([])
    expect(f.workspace.drafts.get('a')).toMatchObject({ draft: '接着写\n第一句', draftAttachments: [{ id: 'x' }] })
    expect(!!f.sending.errorInfo('a')).toBe(decision === 'throw')
  }
  expect(f.sending.status('a')).toBe('send')
})

it('插件检查期间这一轮跑完了：按新一轮再问一次插件后发出，不会没有下文', async () => {
  const f = await fixture(), asked = heldGate(f)
  f.queues.get('a')!.emit({ running: true, items: [] }); f.composer.setText('a', '追问')
  const sending = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(asked).toHaveLength(1))
  f.queues.get('a')!.emit({ running: false, items: [] }); asked[0]!.settle.resolve('proceed')
  await vi.waitFor(() => expect(asked.map(item => item.kind)).toEqual(['followUp', 'send']))
  asked[1]!.settle.resolve('proceed')
  expect(await sending).toBe(true)
  expect(f.services.chat.submitFollowUp).not.toHaveBeenCalled()
  expect(f.services.chat.streamMessage.mock.calls.map(([input]) => input.content)).toEqual(['追问'])
})

it('等待期间停止或退出立即放回；正交给宿主时停止不放回，宿主拒收才放回', async () => {
  const f = await fixture(), asked = heldGate(f), draft = (id = 'a') => f.workspace.drafts.get(id).draft
  f.composer.setText('a', '停下'); const stopped = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(asked).toHaveLength(1))
  f.sending.stop('a'); expect(await stopped).toBe(false); expect(draft()).toBe('停下')

  const transfer = deferred<void>()
  f.queues.get('a')!.emit({ running: true, items: [] })
  f.services.chat.submitFollowUp.mockReturnValueOnce(transfer.promise)
  const queued = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(asked).toHaveLength(2)); asked[1]!.settle.resolve('proceed')
  await vi.waitFor(() => expect(f.services.chat.submitFollowUp).toHaveBeenCalled())
  f.sending.stop('a'); expect(draft()).toBe('')
  transfer.reject(new Error('refused')); expect(await queued).toBe(false); expect(draft()).toBe('停下')

  f.composer.setText('b', '退出'); void f.composer.requestSubmit('b')
  await vi.waitFor(() => expect(asked).toHaveLength(3)); expect(draft('b')).toBe('')
  f.sending.dispose(); expect(draft('b')).toBe('退出')
})

it('发送状态说清按下会怎样，或先说哪个原因', async () => {
  const f = await fixture(), status = () => f.sending.status('a'), changes = vi.fn()
  const stop = f.sending.onStatusChange(changes)
  expect(status()).toBe('empty')
  f.composer.setText('a', 'hi'); expect(status()).toBe('send')
  f.composer.setGoal('a', true); expect(status()).toBe('goal')
  f.composer.setGoal('a', false)
  f.queues.get('a')!.emit({ running: true, items: [] }); expect(status()).toBe('queue')
  f.workspace.setQueueMode(false); expect(status()).toBe('steer')
  f.composer.setText('a', ''); expect(status()).toBe('running')
  f.queues.get('a')!.emit({ running: false, items: [] }); expect(status()).toBe('empty')
  f.workspace.updateLocal('a', { worktreeCreationFailure: { phase: 'create', plan: { baseBranch: 'main' }, copiedPaths: [], noteMessageId: 'n', detail: '' } })
  expect(status()).toBe('worktreeFailed')
  f.deviceReady(false); expect(status()).toBe('offline')
  f.deviceReady(true); f.workspace.updateLocal('a', { worktreeCreationFailure: undefined })
  f.composer.setText('a', 'hi'); f.workspace.applyModels({ providers: [], defaultSelection: null as never }); expect(status()).toBe('noModel')
  expect(changes).toHaveBeenCalled(); stop()
})

it('远程设备在宿主收下前没连上：撤下气泡、内容放回输入框、错误留在输入框上方；收下之后的失败照常留在对话里', async () => {
  const f = await fixture(); f.composer.setText('a', 'hello device')
  const gone = { type: 'known' as const, key: 'chat.error.message.deviceNotConnected', code: 'device-not-connected', title: 'chat.error.title.deviceNotConnected' }
  f.services.chat.streamMessage.mockImplementationOnce(async function* () { yield { type: 'error', error: gone } satisfies ChatStreamEvent })
  await f.composer.requestSubmit('a')
  expect(f.workspace.drafts.get('a').draft).toBe('hello device')
  expect(f.workspace.messages.get('a').some(message => message.content === 'hello device')).toBe(false)
  expect(f.sending.errorInfo('a')).toEqual(gone)

  // 宿主已经收下：不是「没发出去」，内容不放回
  f.services.chat.streamMessage.mockImplementationOnce(async function* (request) {
    await request.onAccepted?.({ turnId: chatTurnId(request.sessionId, 2) })
    yield { type: 'error', error: gone } satisfies ChatStreamEvent
  })
  await f.composer.requestSubmit('a')
  expect(f.workspace.drafts.get('a').draft).toBe('')
  expect(f.workspace.messages.get('a').some(message => message.role === 'user' && message.content === 'hello device')).toBe(true)
})

it('消息被插件拦下：撤下气泡、内容与附件放回输入框、不再是运行中；输入框里已有新内容时接在后面', async () => {
  const f = await fixture(), error = messageBlocked(), attachment = { id: 'x', kind: 'file' as const, name: 'a.xlsx', path: '/data/a.xlsx' }
  f.services.chat.streamMessage.mockImplementation(async function* (request) {
    yield { type: 'turn-started', turnId: chatTurnId(request.sessionId, 1), operation: 'turn' }
    yield { type: 'error', error }
  })
  f.composer.setText('a', 'hello plugin'); f.workspace.updateLocal('a', { draftAttachments: [attachment] })
  await f.composer.requestSubmit('a')
  expect(f.workspace.drafts.get('a')).toMatchObject({ draft: 'hello plugin', draftAttachments: [{ path: '/data/a.xlsx' }] })
  expect(f.workspace.messages.get('a')).toEqual([])
  expect(f.sending.errorInfo('a')).toEqual(error)
  expect(f.chat.store.getState().sessions.get('a')).toMatchObject({ running: false, stopping: false })

  const later = deferred<void>()
  f.services.chat.streamMessage.mockImplementation(async function* (request) {
    yield { type: 'turn-started', turnId: chatTurnId(request.sessionId, 2), operation: 'turn' }
    await later.promise
    yield { type: 'error', error }
  })
  const sending = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.workspace.drafts.get('a').draft).toBe(''))
  f.composer.setText('a', 'next thought'); later.resolve(); await sending
  expect(f.workspace.drafts.get('a')).toMatchObject({ draft: 'next thought\nhello plugin', draftAttachments: [{ path: '/data/a.xlsx' }] })
  expect(f.workspace.messages.get('a')).toEqual([])
  expect(f.sending.errorInfo('a')).toEqual(error)
  expect(f.chat.store.getState().sessions.get('a')!.running).toBe(false)
})

it('远程设备没连上而输入框里已经写了新内容：文字、附件和引用都接回来，不会跟着气泡一起消失', async () => {
  const f = await fixture(), later = deferred<void>(), attachment = { id: 'x', kind: 'file' as const, name: 'a.xlsx', path: '/data/a.xlsx' }
  const gone = { type: 'known' as const, key: 'chat.error.message.deviceNotConnected', code: 'device-not-connected', title: 'chat.error.title.deviceNotConnected' }
  const quote = createMessageReference({ messageId: 'm', role: 'assistant', content: 'quoted' })
  f.services.chat.streamMessage.mockImplementationOnce(async function* () { await later.promise; yield { type: 'error', error: gone } satisfies ChatStreamEvent })
  f.composer.setText('a', 'sent'); f.workspace.updateLocal('a', { draftAttachments: [attachment], draftReferences: [quote] })
  const sending = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.workspace.drafts.get('a').draft).toBe(''))
  f.composer.setText('a', 'typing'); later.resolve(); await sending
  expect(f.workspace.drafts.get('a')).toMatchObject({ draft: 'typing\nsent', draftAttachments: [{ id: 'x' }], draftReferences: [{ id: quote.id }] })
  expect(f.workspace.messages.get('a')).toEqual([])
  expect(f.sending.errorInfo('a')).toEqual(gone)
})

it.each([false, true])('排队的消息轮到时被插件拦下：放回输入框，已有新内容（%s）时接在后面', async typing => {
  const f = await fixture(), error = messageBlocked(), first = deferred<void>(), blocked = deferred<void>(), turn = (n: number) => chatTurnId('a', n)
  let queued = ''
  f.services.chat.submitFollowUp.mockImplementation(async request => { queued = request.clientUserMessageId })
  f.services.chat.streamMessage.mockImplementationOnce(async function* (request) {
    const input = { content: request.content, attachments: [], references: [], reviewComments: [], skills: [] }
    await request.onAccepted?.({ turnId: turn(1) })
    yield { type: 'turn-started', turnId: turn(1), operation: 'turn' }
    yield { type: 'user-message', itemId: 'host-1', clientUserMessageId: request.clientUserMessageId, turnId: turn(1), input }
    yield { type: 'text-delta', delta: 'answer' }
    await first.promise
    yield { type: 'done', messageId: turn(1) }
    yield { type: 'turn-started', turnId: turn(2), operation: 'turn' }
    await blocked.promise
    yield { type: 'error', error, dropped: [{ clientUserMessageId: queued, input: { ...input, content: 'as the host saw it' } }] }
  })
  f.composer.setText('a', 'first'); const sending = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.workspace.messages.get('a').at(-1)?.content).toBe('answer'))
  f.composer.setText('a', 'queued one'); expect(await f.composer.requestSubmit('a')).toBe(true)
  expect(f.workspace.drafts.get('a').draft).toBe('')
  if (typing) f.composer.setText('a', 'next thought')
  first.resolve(); blocked.resolve(); await sending
  const messages = f.workspace.messages.get('a').map(message => [message.role, message.content])
  expect(f.workspace.drafts.get('a').draft).toBe(typing ? 'next thought\nqueued one' : 'queued one')
  expect(messages).toEqual([['user', 'first'], ['assistant', 'answer']])
  expect(f.sending.errorInfo('a')).toEqual(error)
  expect(f.chat.store.getState().sessions.get('a')!.running).toBe(false)
})

it('空闲时新发的消息进了宿主的插话列表也不算未读，气泡只有对话里那一个', async () => {
  const f = await fixture(), written = deferred<void>(), input = (content: string) => ({ content, attachments: [], references: [], reviewComments: [], skills: [] })
  let sent = ''
  f.services.chat.streamMessage.mockImplementationOnce(async function* (request) {
    sent = request.clientUserMessageId!
    await request.onAccepted?.({ turnId: chatTurnId(request.sessionId, 1) })
    yield { type: 'turn-started', turnId: chatTurnId(request.sessionId, 1), operation: 'turn' }
    // 宿主取走输入到写进对话之间（插件钩子）
    await written.promise
    yield { type: 'user-message', itemId: 'host-' + sent, clientUserMessageId: sent, turnId: chatTurnId(request.sessionId, 1), input: { content: request.content, attachments: [], references: [], reviewComments: [], skills: [] } }
    yield { type: 'done', messageId: 'end' }
  })
  f.composer.setText('a', 'idle'); const sending = f.composer.requestSubmit('a')
  await vi.waitFor(() => expect(sent).not.toBe(''))
  f.queues.get('a')!.emit({ running: true, items: [{ id: 'host-idle', clientUserMessageId: sent, steering: true, input: input('idle') }] })
  expect(f.chat.store.getState().sessions.get('a')!.unread).toEqual([])
  // 别处插进来的、对话里还没有气泡的才是未读
  f.queues.get('a')!.emit({ running: true, items: [{ id: 'host-idle', clientUserMessageId: sent, steering: true, input: input('idle') }, { id: 'host-other', clientUserMessageId: 'other', steering: true, input: input('other') }] })
  expect(f.chat.store.getState().sessions.get('a')!.unread.map(item => item.id)).toEqual(['host-other'])
  written.resolve(); expect(await sending).toBe(true)
})

it('输入框直接回车提交 /compact 与 /compact <自定义重点> 走手动压缩并透传 instructions', async () => {
  const f = await fixture()
  f.services.chat.streamCompact.mockImplementation(async function* () {
    yield { type: 'turn-started', turnId: 'a:compact:1', operation: 'compaction' }
    yield { type: 'done', messageId: 'a:compact:1' }
  })
  f.composer.setText('a', '/compact 保留数据库设计与报错')
  expect(await f.composer.requestSubmit('a')).toBe(true)
  expect(f.workspace.drafts.get('a').draft).toBe('')
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.services.chat.streamCompact).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'a' }),
    expect.objectContaining({ instructions: '保留数据库设计与报错' }),
  )
  // 忙碌中提交 /compact 不应把斜杠命令当普通消息发给模型
  f.queues.get('a')!.emit({ running: true, items: [] })
  f.composer.setText('a', '/compact 保留错误')
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
})

it('远程会话的附件收集按宿主是否开放 session.importRemoteAttachment 门控，放行新版被控端并拒绝旧版', async () => {
  expect(remoteSupportsAttachments(undefined)).toBe(true)
  expect(remoteSupportsAttachments({ status: { kind: 'connecting' } })).toBe(true)
  expect(remoteSupportsAttachments({ status: { kind: 'ready', methods: ['session.sendMessage'] } })).toBe(false)
  expect(remoteSupportsAttachments({ status: { kind: 'ready', methods: ['session.sendMessage', 'session.importRemoteAttachment'] } })).toBe(true)

  const f = applicationFixture()
  const workspace = createWorkspace(f.services.foundation.persistence, f.services.session, key => key)
  await workspace.hydrate()
  workspace.applyCatalog({
    ready: true,
    sessions: [
      { ...hostSession('remote-new'), device: 'srv-new' },
      { ...hostSession('remote-old'), device: 'srv-old' },
    ],
    sideChats: [],
  })
  const supported = new Map<string, boolean>([['srv-new', true], ['srv-old', false]])
  f.services.composer.attachments.inspectPaths.mockResolvedValue({
    attachments: [{ id: 'att-1', kind: 'file', name: 'note.txt', path: '/tmp/note.txt', size: 12, mimeType: 'text/plain' }],
    directoryCount: 0,
    unavailableCount: 0,
  })
  f.services.composer.attachments.readClipboardFiles.mockResolvedValue(['/tmp/note.txt'])
  const composer = createComposer(
    workspace,
    f.services.composer,
    f.services.foundation.persistence,
    key => key,
    undefined,
    session => (session?.device === undefined ? true : supported.get(session.device) ?? true),
  )
  disposers.push(() => { composer.dispose(); workspace.dispose() })

  // 旧版被控端拒绝拖入和剪贴板附件
  expect(await composer.addPaths('remote-old', ['/tmp/note.txt'])).toBeNull()
  expect(await composer.clipboardAttachments('remote-old', null)).toEqual({ handled: false, notice: null })
  expect(f.services.composer.attachments.inspectPaths).not.toHaveBeenCalled()
  expect(workspace.drafts.get('remote-old').draftAttachments ?? []).toHaveLength(0)

  // 新版被控端允许拖入和剪贴板附件
  expect(await composer.addPaths('remote-new', ['/tmp/note.txt'])).toBeNull()
  expect(workspace.drafts.get('remote-new').draftAttachments).toHaveLength(1)
  const clip = await composer.clipboardAttachments('remote-new', null)
  expect(clip.handled).toBe(true)
})

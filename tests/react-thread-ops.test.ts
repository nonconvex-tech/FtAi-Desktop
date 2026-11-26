import { createFeatureRegistry } from '@/stores/react/features'
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { chatTurnId } from '@/services/chat.service'
import { createMessageReference } from '@/lib/chat-reference'
import { logger } from '@/lib/logger'
import type { ChatAttachment, Message } from '@/types'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()); vi.useRealTimers(); vi.unstubAllGlobals(); vi.mocked(logger.warn).mockClear() })
const models = { providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }, { id: 'next', name: 'Next', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } }
const msg = (id: string, role: Message['role'], turn: number): Message => ({ id, role, sessionId: 'a', turnId: chatTurnId('a', turn), content: id, createdAt: turn, status: 'done' })
async function fixture() {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = applicationFixture(), app = createApplication(f.services); cleanup.push(() => app.dispose()); await app.ready
  expect(app.store.getState().phase).toBe('ready')
  app.browserRuntime.setLayer(document.createElement('div'))
  await vi.waitFor(() => expect(app.browserTools.store.getState().executorReady).toBe(true))
  f.events.models.emit(models)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { title: 'Thread', model: { providerName: 'p', model: 'm' } }), hostSession('c')], sideChats: [] })
  app.workspace.selectSession('a'); await app.chat.ensureHistory('a')
  app.workspace.updateMessages('a', () => [msg('u1', 'user', 1), msg('a1', 'assistant', 1), msg('u2', 'user', 2), msg('a2', 'assistant', 2)])
  let count = 0
  f.services.chat.forkSession.mockImplementation(async request => {
    const id = 'new-'+(++count)
    f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { title: 'Thread', model: { providerName: 'p', model: 'm' } }), hostSession('c'), hostSession(id, { title: request.title ?? 'Thread', model: { providerName: 'p', model: 'm' } })], sideChats: [] })
    return id
  })
  f.services.chat.loadHistory.mockImplementation(async session => [msg('u1', 'user', 1), msg('a1', 'assistant', 1)].map(m => ({ ...m, sessionId: session.id, turnId: chatTurnId(session.id, 1) })))
  f.services.chat.streamMessage.mockImplementation(async function* (request) {
    await request.onAccepted?.({ turnId: chatTurnId(request.sessionId, 2) })
    yield { type: 'turn-started', turnId: chatTurnId(request.sessionId, 2), operation: 'turn' }
    yield { type: 'user-message', itemId: 'edited-user', clientUserMessageId: request.clientUserMessageId, turnId: chatTurnId(request.sessionId, 2), input: { content: request.content, attachments: request.attachments ?? [], references: request.references ?? [], reviewComments: request.reviewComments ?? [], skills: request.skills ?? [] } }
    yield { type: 'text-delta', delta: 'edited answer' }; yield { type: 'done', messageId: 'edited-answer' }
  })
  return { ...f, app, threads: app.threads }
}

it('只有最后一条用户消息可编辑；独立正文/引用草稿取消后不改原消息或主草稿', async () => {
  const f = await fixture(), ref = createMessageReference({ messageId: 'a1', role: 'assistant', content: 'quote' })
  f.app.workspace.updateLocal('a', { draft: 'main', draftGoal: true, draftReferences: [ref] })
  expect(f.threads.beginEdit('a', 'u1')).toBe(false)
  expect(f.threads.beginEdit('a', 'u2')).toBe(true)
  f.threads.update('a', { content: 'edited' })
  expect(f.threads.quoteReference('a', ref)).toBe(true)
  f.threads.commentReference('a', ref.id, 'edit comment')
  expect(f.threads.quoteReference('a', createMessageReference({ messageId: 'a2', role: 'assistant', content: 'later' }))).toBe(false)
  expect(f.threads.quoteReference('a', createMessageReference({ messageId: 'u2', role: 'user', content: 'self' }))).toBe(false)
  expect(f.app.workspace.drafts.get('a').draftReferences?.[0]?.comment).toBeUndefined()
  f.threads.cancel('a')
  expect(f.threads.editFor('a')).toBeUndefined()
  expect(f.app.workspace.drafts.get('a')).toMatchObject({ draft: 'main', draftGoal: true })
  expect(f.app.workspace.messages.get('a').find(m => m.id === 'u2')?.content).toBe('u2')
})

it('编辑重发只在目标轮次前分叉一次，接替后经统一发送，不携带/清理主草稿或 Goal', async () => {
  const f = await fixture()
  f.app.workspace.updateLocal('a', { draft: 'main untouched', draftGoal: true })
  f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: 'edited text' })
  const run = f.threads.submitEditing('a')
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(await run).toBe(true)
  expect(f.services.chat.forkSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 'a', turnId: chatTurnId('a', 2), at: 'before' })
  expect(f.services.session.archive).toHaveBeenCalledExactlyOnceWith('a')
  const sent = f.services.chat.streamMessage.mock.calls[0]![0]
  expect(sent).toMatchObject({ sessionId: 'new-1', content: 'edited text', providerName: 'p', model: 'm', attachments: [], references: [] })
  expect(f.app.workspace.drafts.get('new-1')).toMatchObject({ draft: 'main untouched', draftGoal: true })
  expect(f.services.goal.create).not.toHaveBeenCalled()
  expect(f.threads.editFor('new-1')).toBeUndefined()
  expect(f.app.workspace.drafts.get('new-1').promptHistory?.[0]).toBe('edited text')
})

it('分叉前的占用直接交给接替事务，释放前始终阻断其他发送；伪造句柄无效', async () => {
  const f = await fixture(), wait = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(wait.promise)
  const writing = f.app.workspace.setWebSearch('a', false)
  f.threads.beginEdit('a', 'u2'); const run = f.threads.submitEditing('a')
  expect(f.app.sending.canStart('a')).toBe(false)
  expect(await f.app.sending.submit('a', { content: 'concurrent app' })).toBe(false)
  expect(await f.app.replacements.replace('a', 'c', () => {})).toBe(false)
  expect(f.services.chat.forkSession).not.toHaveBeenCalled()
  wait.resolve(); await writing; expect(await run).toBe(true)
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
})

it('模型失效明确失败，等待期间切换不改变冻结的选择', async () => {
  const f = await fixture(), wait = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(wait.promise)
  const writing = f.app.workspace.setWebSearch('a', false)
  f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: 'frozen' })
  const run = f.threads.submitEditing('a')
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { model: { providerName: 'p', model: 'next' } })], sideChats: [] })
  wait.resolve(); await writing; expect(await run).toBe(true)
  expect(f.services.chat.streamMessage.mock.calls[0]![0].model).toBe('m')
  f.app.workspace.selectSession('new-1'); await f.app.chat.ensureHistory('new-1')
  f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'next', name: 'Next', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'next' } })
  // 接手方记录的 m 不可用，不能按目录默认 next 继续发送。
  const latest = f.app.workspace.messages.get('new-1').filter(message => message.role === 'user').at(-1)!
  expect(f.threads.beginEdit('new-1', latest.id)).toBe(true)
  expect(await f.threads.submitEditing('new-1')).toBe(false)
  expect(f.services.chat.forkSession).toHaveBeenCalledTimes(1)
  expect(f.app.foundation.notices.store.getState().notice?.message).toBe(f.app.foundation.messages.t('chat.errors.modelUnavailable'))
})

it('历史文件取宿主副本路径，附件只能来自权威原消息，附件-only 也可发送', async () => {
  const f = await fixture(), file: ChatAttachment = { id: 'file', kind: 'file', name: 'proof.txt', path: '', mimeType: 'text/plain', size: 4, createdAt: 1, hostAttachment: { sessionId: 'a', attachmentId: 'saved-file' } }
  f.app.workspace.updateMessages('a', messages => messages.map(m => m.id === 'u2' ? { ...m, attachments: [file] } : m))
  f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: '' })
  expect(await f.threads.submitEditing('a')).toBe(true)
  expect(f.services.chat.fileAttachmentPath).toHaveBeenCalledExactlyOnceWith('saved-file', 'proof.txt')
  expect(f.services.chat.streamMessage.mock.calls[0]![0].attachments).toMatchObject([{ path: '/tmp/retained-file.txt', name: 'proof.txt' }])
})

it('宿主保存且无本机路径的图片、丢失的本机图片均在分叉前拒绝', async () => {
  const f = await fixture(), image: ChatAttachment = { id: 'img', kind: 'image', name: 'image.png', path: '', mimeType: 'image/png', size: 4, createdAt: 1, hostAttachment: { sessionId: 'a', attachmentId: 'saved-image' } }
  f.app.workspace.updateMessages('a', messages => messages.map(m => m.id === 'u2' ? { ...m, attachments: [image] } : m))
  f.threads.beginEdit('a', 'u2'); expect(await f.threads.submitEditing('a')).toBe(false)
  expect(f.services.chat.forkSession).not.toHaveBeenCalled()
  f.app.workspace.updateMessages('a', messages => messages.map(m => m.id === 'u2' ? { ...m, attachments: [{ ...image, hostAttachment: undefined, path: '/tmp/missing.png' }] } : m))
  f.threads.beginEdit('a', 'u2'); expect(await f.threads.submitEditing('a')).toBe(false)
  expect(f.services.chat.forkSession).not.toHaveBeenCalled()
})

it('接替失败重试复用目标，新会话发送前被阻断时保留恢复编辑卡和主草稿', async () => {
  const f = await fixture()
  f.services.sessionOperations.schedules.transfer.mockRejectedValueOnce(new Error('task transfer'))
  f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: 'retry text' })
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(f.threads.editFor('new-1')?.draft.content).toBe('retry text')
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(await f.threads.submitEditing('a')).toBe(true)
  expect(f.services.chat.forkSession).toHaveBeenCalledTimes(1)
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
})

it('输入尝试已成为新气泡后即使运行失败也不恢复原编辑器或自动重发', async () => {
  const f = await fixture()
  f.services.chat.streamMessage.mockImplementationOnce(async function* () { yield { type: 'error', error: { kind: 'unknown', message: 'host failure' } }; })
  f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: 'attempt once' })
  expect(await f.threads.submitEditing('a')).toBe(true)
  expect(f.threads.editFor('new-1')).toBeUndefined()
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
  expect(f.app.workspace.messages.get('new-1').some(m => m.role === 'user' && m.content === 'attempt once')).toBe(true)
})

it('从任意完成回答之后分叉，标题递增、空输入、原会话与草稿保留，不发模型输入', async () => {
  const f = await fixture()
  f.app.workspace.updateLocal('a', { draft: 'keep original' })
  expect(await f.threads.forkFromMessage('a', 'a1')).toBe(true)
  expect(f.services.chat.forkSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 'a', turnId: chatTurnId('a', 1), at: 'after', title: 'Thread（1）' })
  expect(f.app.workspace.drafts.get('a')).toMatchObject({ draft: 'keep original' })
  expect(f.app.workspace.getSession('a')?.archived).toBeUndefined()
  expect(f.app.workspace.drafts.get('new-1').draft).toBeUndefined()
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.threads.store.getState().focusRequest?.sessionId).toBe('new-1')
  f.app.workspace.selectSession('a')
  expect(await f.threads.forkFromMessage('a', 'a1')).toBe(true)
  expect(f.services.chat.forkSession.mock.calls[1]![0].title).toBe('Thread（2）')
})

it('编辑期间到达新的用户消息会结束旧编辑，主草稿保留，其他会话草稿仍隔离', async () => {
  const f = await fixture()
  f.app.composer.setText('a', 'keep main'); f.threads.beginEdit('a', 'u2')
  f.threads.update('a', { content: 'do not send stale edit' })
  f.app.workspace.updateMessages('a', messages => [...messages, msg('u3', 'user', 3)])
  expect(f.threads.editFor('a')).toBeUndefined()
  expect(f.app.workspace.drafts.get('a').draft).toBe('keep main')
  expect(f.services.chat.forkSession).not.toHaveBeenCalled()
})

it('十轮创建和销毁编辑实例释放所有权、编辑状态和迟到工作', async () => {
  for (let i = 0; i < 10; i++) {
    const f = await fixture(); f.threads.beginEdit('a', 'u2'); f.threads.editAnnotation('a', 'absent'); f.app.dispose()
    expect(f.threads.store.getState().edits.size).toBe(0)
    expect(f.threads.store.getState().annotationRequest).toBeNull()
    expect(f.threads.store.getState().focusRequest).toBeNull()
    expect(f.app.workspace.store.getState().operatingSessionIds.size).toBe(0)
  }
})

it('回答分叉期间切到 C 不抢回，历史读取失败重试不再分叉', async () => {
  const f = await fixture(), wait = deferred<string>(), original = f.services.chat.forkSession.getMockImplementation()!
  f.services.chat.forkSession.mockImplementationOnce(async request => { const id = await original(request); await wait.promise; return id })
  const load = f.services.chat.loadHistory.getMockImplementation()!; let failed = false
  f.services.chat.loadHistory.mockImplementation(async session => { if (session.id === 'new-1' && !failed) { failed = true; throw new Error('history') }; return load(session) })
  const run = f.threads.forkFromMessage('a', 'a2'); f.app.workspace.selectSession('c')
  wait.resolve('ready'); expect(await run).toBe(false)
  expect(await f.threads.forkFromMessage('a', 'a2')).toBe(true)
  expect(f.services.chat.forkSession).toHaveBeenCalledTimes(1)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('c')
})

it('销毁拒绝迟到分叉回包，不接替、发送、改选择或保留编辑监听', async () => {
  const f = await fixture(), wait = deferred<string>()
  f.services.chat.forkSession.mockReturnValueOnce(wait.promise)
  f.threads.beginEdit('a', 'u2'); const run = f.threads.submitEditing('a')
  await vi.waitFor(() => expect(f.services.chat.forkSession).toHaveBeenCalled())
  f.app.dispose(); const state = f.app.workspace.store.getState(); wait.resolve('late')
  expect(await run).toBe(false)
  expect(f.app.workspace.store.getState()).toBe(state)
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.threads.store.getState().edits.size).toBe(0)
})

it('编辑重发在分叉之前过插件钩子，取消不归档源会话且编辑内容完整保留', async () => {
 const f = await fixture(), registry = createFeatureRegistry(), hook = vi.fn(async () => 'cancel' as const), detach = f.app.sending.gate.attach(registry)
 registry.register({ id: 'gate', name: () => '', description: () => '', composer: { beforeSend: hook } })
 f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: 'keep edited input' })
 expect(await f.threads.submitEditing('a')).toBe(false)
 expect(hook).toHaveBeenCalledOnce(); expect(f.services.chat.forkSession).not.toHaveBeenCalled(); expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
 expect(f.threads.editFor('a')?.draft.content).toBe('keep edited input'); expect(f.app.workspace.getSession('a')?.archived).not.toBe(true)
 detach(); registry.dispose()
})

type Fixture = Awaited<ReturnType<typeof fixture>>
const catalog = (...extra: string[]) => ({ ready: true, sessions: [hostSession('a', { title: 'Thread', model: { providerName: 'p', model: 'm' } }), hostSession('c'), ...extra.map(id => hostSession(id, { title: 'Thread', model: { providerName: 'p', model: 'm' } }))], sideChats: [] })
const failureLog = () => vi.mocked(logger.warn).mock.calls.filter(([message]) => message === '[react:session-replacements] replacement failed').at(-1)?.[1] as { stage: string; blockers: Record<string, unknown> } | undefined
const idle = { sending: false, running: false, queueRunning: false, stopping: false }

/** 走真实的发送与停止：宿主在流打开期间报告运行，停止时这一轮还没出字。返回停下那一轮的用户消息。 */
async function sendThenStopBeforeFirstToken(f: Fixture) {
  f.services.chat.streamMessage.mockImplementationOnce(async function* (request, options) {
    await request.onAccepted?.({ turnId: chatTurnId('a', 3) })
    yield { type: 'turn-started', turnId: chatTurnId('a', 3), operation: 'turn' }
    yield { type: 'user-message', itemId: 'stopped-user', clientUserMessageId: request.clientUserMessageId, turnId: chatTurnId('a', 3), input: { content: request.content, attachments: [], references: [], reviewComments: [], skills: [] } }
    f.events.running.emit('a')
    await new Promise(resolve => options?.stop?.addEventListener('abort', resolve, { once: true }))
    yield { type: 'interrupted', cause: 'user', endedAt: Date.now() }
  })
  f.app.composer.setText('a', 'stop me')
  const sent = f.app.composer.requestSubmit('a')
  await vi.waitFor(() => expect(f.app.workspace.messages.get('a').at(-2)).toMatchObject({ role: 'user', turnId: chatTurnId('a', 3) }))
  await vi.waitFor(() => expect(f.app.sending.stop('a')).toBe(true))
  await sent
  await vi.waitFor(() => expect(f.app.chat.store.getState().sessions.get('a')?.running).toBe(false))
  f.services.chat.streamMessage.mockClear()
  return f.app.workspace.messages.get('a').filter(m => m.role === 'user').at(-1)!
}
/** 点失败提示里的重试完成接替，再提交编辑卡（目标的历史要接替读过才能发送）。 */
async function retryFromNotice(f: Fixture) {
  f.app.foundation.notices.runAction(f.app.foundation.notices.store.getState().notice!.id, 0)
  await vi.waitFor(() => expect(f.app.replacements.store.getState().sessions.get('a')?.stage).toBe('done'))
  expect(await f.threads.submitEditing('new-1')).toBe(true)
  expect(f.services.chat.forkSession).toHaveBeenCalledTimes(1)
  expect(f.services.session.archive).toHaveBeenCalledExactlyOnceWith('a')
  expect(f.services.chat.streamMessage.mock.calls[0]![0]).toMatchObject({ sessionId: 'new-1', content: 'keep me' })
}
/** 分叉回包先到、目录推送后到：接替已经开始等目标时，新会话才出现在目录里（用户日志里的顺序）。 */
function catalogAfterForkReply(f: Fixture, onCatalog: () => void = () => {}) {
  f.services.chat.forkSession.mockImplementationOnce(async () => {
    setTimeout(() => { f.events.sessions.emit(catalog('new-1')); onCatalog() }, 0)
    return 'new-1'
  })
}

it.each([['目录晚于分叉回包', true], ['目录早于分叉回包', false]])('出字前停止再编辑重发（%s）：不起空跟随，接替完成，只留新会话', async (_name, late) => {
  const f = await fixture(), stopped = await sendThenStopBeforeFirstToken(f)
  // 宿主空闲时的跟随要等一个来回才结束：真起了它，接替核对时就会看到旧会话在运行。
  f.services.chat.followSession.mockImplementation(async function* () { await new Promise(resolve => setTimeout(resolve, 0)) })
  if (late) catalogAfterForkReply(f)
  expect(f.threads.beginEdit('a', stopped.id)).toBe(true)
  f.threads.update('a', { content: 'edited after stop' })
  expect(await f.threads.submitEditing('a')).toBe(true)
  expect(f.services.chat.followSession).not.toHaveBeenCalled()
  expect(failureLog()).toBeUndefined()
  expect(f.app.foundation.notices.store.getState().notice).toBeNull()
  expect(f.services.session.archive).toHaveBeenCalledExactlyOnceWith('a')
  expect(f.services.chat.streamMessage.mock.calls[0]![0]).toMatchObject({ sessionId: 'new-1', content: 'edited after stop' })
  expect(f.app.workspace.store.getState().currentSessionId).toBe('new-1')
})

it('旧会话确实有一轮在跑：接替失败、两条会话都留下，日志标出是旧会话运行中；跑完后重试复用目标', async () => {
  const f = await fixture(), hostRun = deferred<void>(), stopped = await sendThenStopBeforeFirstToken(f)
  f.services.chat.followSession.mockImplementationOnce(async function* () { await hostRun.promise })
  catalogAfterForkReply(f, () => f.events.running.emit('a'))
  f.threads.beginEdit('a', stopped.id); f.threads.update('a', { content: 'keep me' })
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(failureLog()).toMatchObject({ stage: 'waiting', blockers: { sourceBusy: { ...idle, running: true }, targetBusy: idle, targetMissing: false } })
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('a')?.archived).toBeUndefined()
  expect(f.app.workspace.getSession('new-1')?.archived).toBeUndefined()
  expect(f.threads.editFor('new-1')?.draft.content).toBe('keep me')
  hostRun.resolve()
  await vi.waitFor(() => expect(f.app.chat.store.getState().sessions.get('a')?.running).toBe(false))
  await retryFromNotice(f)
})

it('目标确实有一轮在跑：接替失败、两条会话都留下，日志标出是新会话运行中', async () => {
  const f = await fixture(), hostRun = deferred<void>(), stopped = await sendThenStopBeforeFirstToken(f)
  f.services.chat.followSession.mockImplementationOnce(async function* () { await hostRun.promise })
  catalogAfterForkReply(f, () => f.events.running.emit('new-1'))
  f.threads.beginEdit('a', stopped.id)
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(failureLog()).toMatchObject({ stage: 'waiting', blockers: { sourceBusy: idle, targetBusy: { ...idle, running: true } } })
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('new-1')?.archived).toBeUndefined()
  hostRun.resolve()
})

it('等目标超时：接替失败、旧会话留着，日志标出目标缺席；目录迟到后重试复用同一目标', async () => {
  const f = await fixture(), stopped = await sendThenStopBeforeFirstToken(f)
  f.services.chat.forkSession.mockImplementationOnce(async () => 'new-1')
  vi.useFakeTimers()
  f.threads.beginEdit('a', stopped.id); f.threads.update('a', { content: 'keep me' })
  const run = f.threads.submitEditing('a')
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await run).toBe(false)
  expect(failureLog()).toMatchObject({ stage: 'waiting', blockers: { targetMissing: true, sourceBusy: idle } })
  expect(f.app.foundation.notices.store.getState().notice?.message).toContain(f.app.foundation.messages.t('chatWorkspace.replacementUnavailable'))
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('a')?.archived).toBeUndefined()
  expect(f.threads.editFor('a')?.draft.content).toBe('keep me')
  vi.useRealTimers()
  f.events.sessions.emit(catalog('new-1'))
  await retryFromNotice(f)
})

/** 编辑卡再次提交：并发的第二次被挡住，发出去的是原来的输入，只分叉、归档、发送各一次。 */
async function resubmitOnce(f: Fixture) {
  expect(f.threads.canSubmit('a')).toBe(true)
  const again = f.threads.submitEditing('a')
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(await again).toBe(true)
  expect(f.services.chat.forkSession).toHaveBeenCalledTimes(1)
  expect(f.services.session.archive).toHaveBeenCalledExactlyOnceWith('a')
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
  expect(f.services.chat.streamMessage.mock.calls[0]![0]).toMatchObject({ sessionId: 'new-1', content: 'keep me' })
  expect(f.threads.editFor('new-1')).toBeUndefined()
}

it('等目标超时后再次提交编辑卡：目录到了就接替并发出，只发一次，输入不丢', async () => {
  const f = await fixture(), stopped = await sendThenStopBeforeFirstToken(f)
  f.services.chat.forkSession.mockImplementationOnce(async () => 'new-1')
  vi.useFakeTimers()
  f.threads.beginEdit('a', stopped.id); f.threads.update('a', { content: 'keep me' })
  const run = f.threads.submitEditing('a')
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await run).toBe(false)
  vi.useRealTimers()
  expect(f.threads.editFor('a')?.draft.content).toBe('keep me')
  // 目录还没到也能再提交：接替重新等目标，这一次等到了。
  expect(f.threads.canSubmit('a')).toBe(true)
  f.events.sessions.emit(catalog('new-1'))
  await resubmitOnce(f)
})

it('waiting 阶段因旧会话在跑而失败：跑完后再次提交编辑卡能发出，只发一次，输入不丢', async () => {
  const f = await fixture(), hostRun = deferred<void>(), stopped = await sendThenStopBeforeFirstToken(f)
  f.services.chat.followSession.mockImplementationOnce(async function* () { await hostRun.promise })
  catalogAfterForkReply(f, () => f.events.running.emit('a'))
  f.threads.beginEdit('a', stopped.id); f.threads.update('a', { content: 'keep me' })
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(failureLog()?.stage).toBe('waiting')
  // 旧会话还在跑时不能提交；目标此时还没读历史，不能拿它判断。
  expect(f.threads.canSubmit('a')).toBe(false)
  expect(f.app.chat.store.getState().sessions.get('new-1')?.history).not.toBe('loaded')
  hostRun.resolve()
  await vi.waitFor(() => expect(f.app.chat.store.getState().sessions.get('a')?.running).toBe(false))
  await resubmitOnce(f)
})

it('读目标历史失败后再次提交编辑卡：重读后发出，只发一次', async () => {
  const f = await fixture(), load = f.services.chat.loadHistory.getMockImplementation()!
  f.services.chat.loadHistory.mockImplementationOnce(async () => { throw new Error('history') })
  f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: 'keep me' })
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(failureLog()?.stage).toBe('history')
  f.services.chat.loadHistory.mockImplementation(load)
  await resubmitOnce(f)
})

it('接替完成但发送没发出：之后看目标能否发送，旧会话已归档不挡再次提交', async () => {
  const f = await fixture()
  f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: 'keep me' })
  // 接替归档收尾时目录推送撤下该模型：接替已完成，输入还没发出。
  f.services.session.archive.mockImplementationOnce(async () => { f.events.models.emit({ providers: [], defaultSelection: { providerName: '', model: '' } }) })
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(f.app.workspace.getSession('a')?.archived).toBe(true)
  f.events.models.emit(models)
  await resubmitOnce(f)
})

const refusedLog = () => vi.mocked(logger.warn).mock.calls.filter(([message]) => message === '[react:session-replacements] replacement refused').at(-1)?.[1] as { blockers: Record<string, unknown> } | undefined

it('旧会话在分叉期间跑了起来：接替被拒并提示，编辑内容还在；跑完后再次提交只发一次', async () => {
  const f = await fixture(), hostRun = deferred<void>(), original = f.services.chat.forkSession.getMockImplementation()!
  f.services.chat.followSession.mockImplementationOnce(async function* () { await hostRun.promise })
  f.services.chat.forkSession.mockImplementationOnce(async request => { const id = await original(request); f.events.running.emit('a'); return id })
  f.threads.beginEdit('a', 'u2'); f.threads.update('a', { content: 'keep me' })
  expect(await f.threads.submitEditing('a')).toBe(false)
  expect(refusedLog()).toMatchObject({ blockers: { sourceBusy: { ...idle, running: true } } })
  expect(failureLog()).toBeUndefined()
  // 只说要等它结束；这时点重试只会再被拒一次，提示不带操作。
  const notice = f.app.foundation.notices.store.getState().notice!
  expect(notice).toMatchObject({ type: 'error', message: f.app.foundation.messages.t('chatWorkspace.replacementSourceBusy') })
  expect(notice.actions).toBeUndefined()
  expect(f.services.session.archive).not.toHaveBeenCalled()
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.app.workspace.getSession('a')?.archived).toBeUndefined()
  expect(f.threads.editFor('a')).toMatchObject({ targetId: 'new-1', busy: false, draft: { content: 'keep me' } })
  expect(f.threads.canSubmit('a')).toBe(false)
  hostRun.resolve()
  await vi.waitFor(() => expect(f.app.chat.store.getState().sessions.get('a')?.running).toBe(false))
  await resubmitOnce(f)
})

it('失败提示的重试遇到旧会话还在跑：换成等它结束的提示，不归档不发送，跑完后还能提交', async () => {
  const f = await fixture(), hostRun = deferred<void>(), stopped = await sendThenStopBeforeFirstToken(f)
  f.services.chat.followSession.mockImplementationOnce(async function* () { await hostRun.promise })
  catalogAfterForkReply(f, () => f.events.running.emit('a'))
  f.threads.beginEdit('a', stopped.id); f.threads.update('a', { content: 'keep me' })
  expect(await f.threads.submitEditing('a')).toBe(false)
  f.app.foundation.notices.runAction(f.app.foundation.notices.store.getState().notice!.id, 0)
  expect(f.app.foundation.notices.store.getState().notice?.message).toBe(f.app.foundation.messages.t('chatWorkspace.replacementSourceBusy'))
  expect(f.services.session.archive).not.toHaveBeenCalled()
  hostRun.resolve()
  await vi.waitFor(() => expect(f.app.chat.store.getState().sessions.get('a')?.running).toBe(false))
  await resubmitOnce(f)
})

it('再次提交用卡片所在会话的模型：卡片还在旧会话用旧会话的，已跟着选择到目标用目标的', async () => {
  const f = await fixture()
  f.services.chat.loadHistory.mockImplementationOnce(async () => { throw new Error('history') })
  f.threads.beginEdit('a', 'u2'); expect(await f.threads.submitEditing('a')).toBe(false)
  await f.app.workspace.selectModel('a', { providerName: 'p', model: 'next' })
  expect(await f.threads.submitEditing('a')).toBe(true)
  expect(f.services.chat.streamMessage.mock.calls[0]![0]).toMatchObject({ sessionId: 'new-1', model: 'next' })
  const g = await fixture()
  g.services.session.archive.mockRejectedValueOnce(new Error('archive'))
  g.threads.beginEdit('a', 'u2'); expect(await g.threads.submitEditing('a')).toBe(false)
  expect(g.app.workspace.store.getState().currentSessionId).toBe('new-1')
  await g.app.workspace.selectModel('new-1', { providerName: 'p', model: 'next' })
  expect(await g.threads.submitEditing('new-1')).toBe(true)
  expect(g.services.chat.streamMessage.mock.calls[0]![0]).toMatchObject({ sessionId: 'new-1', model: 'next' })
})

it('没有轮次的用户消息不显示编辑按钮：宿主还没记下它，编辑打不开', async () => {
  const f = await fixture()
  expect(f.threads.showsEdit('a', 'u1')).toBe(false)
  expect(f.threads.showsEdit('a', 'u2')).toBe(true)
  f.app.workspace.updateMessages('a', messages => [...messages, { id: 'local', clientUserMessageId: 'local', sessionId: 'a', role: 'user', content: 'local', createdAt: 9, status: 'done' }])
  expect(f.threads.showsEdit('a', 'local')).toBe(false)
  expect(f.threads.showsEdit('a', 'u2')).toBe(false)
  expect(f.threads.beginEdit('a', 'local')).toBe(false)
})

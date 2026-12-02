import { expect, it, vi } from 'vitest'
import { createInteractions } from '@/stores/react/interactions'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import {
  approvalOptions,
  browserPermissionOptions,
} from '@/lib/chat-approval-options'
import { createMessages } from '@/i18n/react'
import type { ChatBlock, PermissionMode, UserInputQuestion } from '@/types'
import type { ChatInteractionRequest } from '@/services/chat.service'
import {
  addCustomAnswer,
  advanceQuestion,
  chooseQuestionOption,
  confirmQuestion,
  createQuestionForm,
  editQuestionAnswer,
  questionAnswers,
} from '@/stores/react/question-form'
import {
  applicationFixture,
  approval,
  deferred,
  hostSession,
} from './helpers/react-application'

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
const questions: UserInputQuestion[] = [
  {
    id: 'single',
    header: 'One',
    question: 'One?',
    options: [{ label: 'A' }, { label: 'B' }],
  },
  {
    id: 'multi',
    header: 'Two',
    question: 'Two?',
    isMultiSelect: true,
    options: [{ label: 'C' }, { label: 'D' }],
  },
]
const question = (
  id = 'question',
  sessionId = 'a',
): ChatInteractionRequest => ({ type: 'question', id, sessionId, questions })
function host() {
  return {
    permissionMode: vi.fn<(_id: string) => PermissionMode>(() => 'request'),
    attachQuestion: vi.fn(() => true),
    resolveQuestion: vi.fn(),
    notifyApproval: vi.fn(async () => {}),
  }
}

it('同 id 的新请求在旧答复未完成时仍可答复，旧 finally 不释放新请求标记', async () => {
  const f = applicationFixture(),
    first = deferred<void>(),
    second = deferred<void>()
  f.services.chat.respondApproval
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
  const queue = createInteractions(f.services.chat)
  queue.connect()
  f.events.interaction.emit(approval('same', 'a'))
  const one = queue.approve('same', 'accept')
  f.events.interaction.emit(approval('same', 'b'))
  const two = queue.approve('same', 'decline')
  first.resolve()
  await one
  expect(queue.store.getState().responding.has('same')).toBe(true)
  second.resolve()
  await two
  expect(queue.store.getState().responding.size).toBe(0)
  queue.dispose()
})

it('完全访问自动允许，其他模式走队列与通知；变更为完全访问仅放行该会话', async () => {
  const f = applicationFixture(),
    target = host(),
    queue = createInteractions(f.services.chat, target)
  queue.connect()
  target.permissionMode.mockReturnValueOnce('full')
  f.events.interaction.emit(approval('full', 'a'))
  expect(queue.store.getState().requests).toEqual([])
  expect(f.services.chat.respondApproval).toHaveBeenCalledWith(
    'full',
    'accept',
    undefined,
  )
  expect(target.notifyApproval).not.toHaveBeenCalled()
  f.events.interaction.emit(approval('a', 'a'))
  f.events.interaction.emit(approval('b', 'b'))
  queue.acceptSessionApprovals('a')
  expect(queue.store.getState().requests.map((request) => request.id)).toEqual([
    'b',
  ])
  expect(target.notifyApproval).toHaveBeenCalledTimes(2)
  queue.dispose()
})

it('没有本地运行的提问只保留给实际驱动的会话；撤销驱动后不再截留', async () => {
  const f = applicationFixture(),
    target = host(),
    queue = createInteractions(f.services.chat, target)
  target.attachQuestion.mockReturnValue(false)
  queue.connect()
  const remove = queue.addDriver((id) => id === 'phone')
  f.events.interaction.emit(question('foreign', 'other'))
  f.events.interaction.emit(question('driven', 'phone'))
  expect(f.services.chat.answerQuestion).toHaveBeenCalledWith('foreign', null)
  expect(queue.store.getState().requests.map((request) => request.id)).toEqual([
    'driven',
  ])
  remove()
  f.events.interaction.emit(question('after-remove', 'phone'))
  expect(f.services.chat.answerQuestion).toHaveBeenCalledWith(
    'after-remove',
    null,
  )
  queue.dispose()
})

it('多题可跳题，最后确认回到未答题；多选草稿去重纳入载荷，复核修改需重新确认', () => {
  let form = createQuestionForm(questions)
  form = advanceQuestion(form, questions)
  expect(form.step).toBe(1)
  form = chooseQuestionOption(form, questions[1], 'C')
  form = editQuestionAnswer(form, questions[1], { draft: ' custom ' })
  form = advanceQuestion(form, questions, true)
  expect(form.step).toBe(0)
  expect(questionAnswers(questions[1], form.answers.multi)).toEqual([
    'C',
    'custom',
  ])
  form = chooseQuestionOption(form, questions[0], 'A')
  form = advanceQuestion(form, questions, true)
  form = advanceQuestion(form, questions, true)
  expect(form.step).toBe(2)
  form = { ...form, step: 0, returnToReview: true }
  form = editQuestionAnswer(form, questions[0], { draft: 'free', manual: true })
  expect(form.answers.single.confirmed).toBe(false)
  form = advanceQuestion(form, questions, true)
  expect(form.step).toBe(2)
  expect(questionAnswers(questions[0], form.answers.single)).toEqual(['free'])
  form = chooseQuestionOption(form, questions[0], 'B')
  expect(questionAnswers(questions[0], form.answers.single)).toEqual(['B'])
  form = editQuestionAnswer(form, questions[1], { draft: 'C' })
  form = addCustomAnswer(form, questions[1])
  expect(questionAnswers(questions[1], form.answers.multi)).toEqual([
    'C',
    'custom',
  ])
  const empty = createQuestionForm(questions)
  expect(confirmQuestion(empty, questions[0])).toBe(empty)
})

it('命令/MCP/访问/上传授权选项保持既有范围，双语切换重新生成文案', () => {
  const messages = createMessages('zh-CN')
  const command = approvalOptions(messages.t, ['echo', 'a b'])
  expect(command.map((item) => item.id)).toEqual(['once', 'prefix', 'decline'])
  expect(command[1].commandPrefixGrant).toEqual(['echo', 'a b'])
  const chinese = command[0].label
  expect(
    approvalOptions(messages.t, undefined, true)
      .map((item) => item.mcpApprovalGrant)
      .filter(Boolean),
  ).toEqual(['session', 'always'])
  expect(
    browserPermissionOptions(messages.t, 'access').map((item) => item.id),
  ).toEqual(['session', 'always', 'decline'])
  expect(
    browserPermissionOptions(messages.t, 'upload').map((item) => item.id),
  ).toEqual(['once', 'session', 'always', 'decline'])
  messages.apply('en-US')
  expect(approvalOptions(messages.t)[0].label).not.toBe(chinese)
  messages.dispose()
})

async function runningApplication() {
  const f = applicationFixture()
  f.events.sessions.subscribe.mockImplementation((handler) => {
    handler({
      ready: true,
      sessions: [hostSession('a'), hostSession('b')],
      sideChats: [],
    })
    return () => {}
  })
  const app = createApplication(f.services)
  await app.ready
  const wait = deferred<void>(),
    entered = deferred<void>()
  const run = app.chat.consume('a', async function* ({ stop: signal }) {
    yield { type: 'turn-started', turnId: 'a:1', operation: 'turn' }
    yield { type: 'text-delta', delta: 'stream' }
    entered.resolve()
    await wait.promise
    if (!signal.aborted) yield { type: 'done', messageId: 'end' }
  })
  await entered.promise
  return { ...f, app, wait, run }
}
const blocks = (app: Awaited<ReturnType<typeof runningApplication>>['app']) =>
  app.workspace.messages
    .get('a')
    .flatMap((message) => message.blocks ?? [])
    .filter(
      (block): block is Extract<ChatBlock, { type: 'userInput' }> =>
        block.type === 'userInput',
    )

it('提问摘要写入原运行，切 B 后的答复只更新 A，已发布快照保持不变', async () => {
  const f = await runningApplication(),
    request = question()
  f.events.interaction.emit(request)
  const previous = f.app.workspace.messages.get('a'),
    oldBlock = blocks(f.app)[0]
  f.app.workspace.selectSession('b')
  await f.app.chat.ensureHistory('b')
  const b = f.app.workspace.getSession('b')
  await f.app.interactions.answer(request, { single: ['A'], multi: ['C'] })
  expect(blocks(f.app)[0]).toMatchObject({
    decided: true,
    answers: { single: ['A'], multi: ['C'] },
  })
  expect(f.app.workspace.getSession('b')).toBe(b)
  expect(oldBlock.decided).toBeUndefined()
  expect(previous).not.toBe(f.app.workspace.messages.get('a'))
  f.wait.resolve()
  await f.run
  f.app.dispose()
})

it.each(['stop', 'error', 'archive', 'dispose'] as const)(
  '%s 只在实际中断/关闭时应答，卸载只撤本地资源',
  async (kind) => {
    const f = await runningApplication()
    f.events.interaction.emit(question())
    f.events.interaction.emit(approval('approve', 'a'))
    if (kind === 'stop') f.app.chat.stop('a')
    if (kind === 'error') f.wait.reject(Error('failed stream'))
    if (kind === 'archive')
      f.app.workspace.applyCatalog({
        ready: true,
        sessions: [hostSession('a', { archived: true }), hostSession('b')],
        sideChats: [],
      })
    if (kind === 'dispose') f.app.dispose()
    if (kind !== 'error') f.wait.resolve()
    await f.run
    expect(f.services.chat.answerQuestion).toHaveBeenCalledTimes(
      kind === 'dispose' ? 0 : 1,
    )
    expect(f.services.chat.respondApproval).toHaveBeenCalledTimes(
      kind === 'dispose' ? 0 : 1,
    )
    if (kind !== 'dispose') expect(blocks(f.app)[0].interrupted).toBe(true)
    f.app.dispose()
  },
)

it('插件驱动路由随注册撤销生效，应用不从插件实现读取状态', async () => {
  const f = applicationFixture(),
    app = createApplication(f.services)
  await app.ready
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app)
  const remove = registry.register({
    id: 'phone',
    name: () => 'Phone',
    description: () => '',
    sessionDriver: { drives: (id) => id === 'phone' },
  })
  features.start()
  f.events.interaction.emit(question('phone', 'phone'))
  expect(app.interactions.store.getState().requests).toHaveLength(1)
  remove()
  f.events.interaction.emit(question('removed', 'phone'))
  expect(f.services.chat.answerQuestion).toHaveBeenCalledWith('removed', null)
  features.dispose()
  registry.dispose()
  app.dispose()
})

it('水合结束前的提问暂存，目录和驱动到齐后才按原会话路由', async () => {
  const f = applicationFixture(),
    target = host(),
    ready = { value: false }
  target.attachQuestion.mockReturnValue(false)
  const queue = createInteractions(f.services.chat, {
    ...target,
    routingReady: () => ready.value,
  })
  queue.connect()
  f.events.interaction.emit(question('early', 'phone'))
  expect(queue.store.getState().requests).toHaveLength(1)
  expect(f.services.chat.answerQuestion).not.toHaveBeenCalled()
  const remove = queue.addDriver((id) => id === 'phone')
  ready.value = true
  queue.routeQuestions()
  queue.routeQuestions()
  expect(target.attachQuestion).toHaveBeenCalledTimes(1)
  expect(queue.store.getState().requests).toHaveLength(1)
  remove()
  queue.dispose()
})

it('前一轮 done 后的流异常仍取消尚未撤回的审批，不沿用上一轮成功态', async () => {
  const f = applicationFixture()
  f.events.sessions.subscribe.mockImplementation((handler) => {
    handler({ ready: true, sessions: [hostSession('a')], sideChats: [] })
    return () => {}
  })
  const app = createApplication(f.services)
  await app.ready
  await app.chat.consume('a', async function* () {
    yield { type: 'turn-started', turnId: 'a:1', operation: 'turn' }
    yield { type: 'text-delta', delta: 'done' }
    yield { type: 'done', messageId: 'done' }
    f.events.interaction.emit(approval('late', 'a'))
    throw Error('connection failed after done')
  })
  expect(f.services.chat.respondApproval).toHaveBeenCalledWith(
    'late',
    'cancel',
    undefined,
  )
  app.dispose()
})

it('同 id 提问内容换代保留旧中断摘要，并给新问题建立独立待答摘要', async () => {
  const f = await runningApplication(),
    first = question('same')
  f.events.interaction.emit(first)
  const next = {
    ...question('same'),
    questions: [{ id: 'new', header: 'New', question: 'New?' }],
  }
  f.events.interaction.emit(next)
  expect(blocks(f.app)).toHaveLength(2)
  expect(blocks(f.app)[0]).toMatchObject({ decided: true, interrupted: true })
  await f.app.interactions.answer(first, { single: ['old'] })
  expect(f.services.chat.answerQuestion).not.toHaveBeenCalled()
  await f.app.interactions.answer(next, { new: ['new answer'] })
  expect(blocks(f.app)[1]).toMatchObject({
    decided: true,
    answers: { new: ['new answer'] },
  })
  f.wait.resolve()
  await f.run
  f.app.dispose()
})

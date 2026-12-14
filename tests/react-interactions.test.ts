import { expect, it, vi } from 'vitest'
import { createInteractions } from '@/stores/react/interactions'
import { applicationFixture, approval, deferred, question } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

it('跨会话排队、宿主撤回和自身答复都正确撤卡，不依赖 resolved 回声', async () => {
  const f = applicationFixture()
  const interactions = createInteractions(f.services.chat)
  interactions.connect()
  interactions.connect()
  f.events.interaction.emit(approval('a', 's1'))
  f.events.interaction.emit(question('q', 's2'))
  f.events.interaction.emit(approval('b', 's1'))
  await interactions.answer('a', null)
  expect(f.services.chat.answerQuestion).not.toHaveBeenCalled()
  await interactions.approve('a', 'accept', { commandPrefix: ['pwd'] })
  expect(f.services.chat.respondApproval).toHaveBeenCalledWith('a', 'accept', { commandPrefix: ['pwd'] })
  expect(interactions.store.getState().requests.map(item => item.id)).toEqual(['q', 'b'])
  f.events.resolved.emit('b')
  await interactions.answer('q', { question: ['answer'] })
  expect(interactions.store.getState().requests).toEqual([])
  expect(f.events.interaction.subscribe).toHaveBeenCalledTimes(1)
  interactions.dispose()
})

it('提问与审批卡片没有默认墙钟超时，不自动答复', async () => {
  vi.useFakeTimers()
  try {
    const f = applicationFixture()
    const interactions = createInteractions(f.services.chat, {
      permissionMode: () => 'request',
      attachQuestion: () => true,
      resolveQuestion: vi.fn(),
      notifyApproval: async () => {},
    })
    interactions.connect()
    f.events.interaction.emit(question('q'))
    f.events.interaction.emit(approval('a'))
    f.events.interaction.emit({ ...question('p'), standalone: true })
    await vi.advanceTimersByTimeAsync(240_000)
    expect(f.services.chat.answerQuestion).not.toHaveBeenCalled()
    expect(f.services.chat.respondApproval).not.toHaveBeenCalled()
    expect(interactions.store.getState().requests.map(item => item.id)).toEqual(['q', 'a', 'p'])
    interactions.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('同一请求不重复答复，旧答复完成不清掉后来替换的请求', async () => {
  const f = applicationFixture()
  const pending = deferred<void>()
  f.services.chat.respondApproval.mockReturnValueOnce(pending.promise)
  const interactions = createInteractions(f.services.chat)
  interactions.connect()
  f.events.interaction.emit(approval('a'))
  const first = interactions.approve('a', 'accept')
  await interactions.approve('a', 'decline')
  f.events.interaction.emit(approval('a', 's2'))
  pending.resolve()
  await first
  expect(f.services.chat.respondApproval).toHaveBeenCalledTimes(1)
  expect(interactions.store.getState().requests.map(item => item.sessionId)).toEqual(['s2'])
  interactions.dispose()
})

it('答复在卸载后完成不改快照，服务答复失败也不重新挂卡', async () => {
  const f = applicationFixture()
  const pending = deferred<void>()
  f.services.chat.respondApproval.mockReturnValueOnce(pending.promise)
  const interactions = createInteractions(f.services.chat)
  interactions.connect()
  f.events.interaction.emit(approval('a'))
  const response = interactions.approve('a', 'accept')
  interactions.dispose()
  const snapshot = interactions.store.getState()
  pending.reject(new Error('offline'))
  await response
  expect(interactions.store.getState()).toBe(snapshot)
  expect(snapshot.requests).toEqual([])
})

it('答复没送到：卡片放回队首并标上失败，提问的草稿留着、提问卡回到待答；答复期间宿主撤回的不放回', async () => {
  const f = applicationFixture()
  const reopenQuestion = vi.fn()
  const interactions = createInteractions(f.services.chat, { permissionMode: () => 'request', attachQuestion: () => true, resolveQuestion: vi.fn(), reopenQuestion, notifyApproval: async () => {} })
  interactions.connect()
  f.events.interaction.emit(question('q'))
  f.events.interaction.emit(approval('a'))
  const request = interactions.store.getState().requests[0]!
  interactions.updateForm(request as never, form => ({ ...form, step: 0, marker: 'draft' } as never))
  const form = interactions.store.getState().forms.get(request as never)
  f.services.chat.answerQuestion.mockRejectedValueOnce(new Error('disconnected'))
  await interactions.answer('q', { q: ['x'] })
  expect(interactions.store.getState().requests.map(item => item.id)).toEqual(['q', 'a'])
  expect(interactions.store.getState().failed.has('q')).toBe(true)
  expect(interactions.store.getState().forms.get(interactions.store.getState().requests[0] as never)).toBe(form)
  expect(reopenQuestion).toHaveBeenCalledWith(request)
  // 再答成功：失败标记随卡片一起撤掉
  await interactions.answer('q', { q: ['x'] })
  expect(interactions.store.getState().failed.has('q')).toBe(false)
  expect(interactions.store.getState().requests.map(item => item.id)).toEqual(['a'])

  const pending = deferred<void>()
  f.services.chat.respondApproval.mockReturnValueOnce(pending.promise)
  const answering = interactions.approve('a', 'accept')
  f.events.resolved.emit('a')
  pending.reject(new Error('disconnected'))
  await answering
  expect(interactions.store.getState().requests).toEqual([])
  interactions.dispose()
})

it('需要用户明确确认的审批在完全访问模式下也不自动放行', async () => {
  const f = applicationFixture()
  const interactions = createInteractions(f.services.chat, {
    permissionMode: () => 'full',
    attachQuestion: () => true,
    resolveQuestion: vi.fn(),
    notifyApproval: async () => {},
  })
  interactions.connect()
  f.events.interaction.emit({ ...approval('explicit', 's1'), explicitUserConsent: true })
  f.events.interaction.emit(approval('regular', 's1'))
  await Promise.resolve()
  expect(f.services.chat.respondApproval).toHaveBeenCalledTimes(1)
  expect(f.services.chat.respondApproval).toHaveBeenCalledWith('regular', 'accept', undefined)
  expect(interactions.store.getState().requests.map(item => item.id)).toEqual(['explicit'])
  // 切换至完全访问触发批量放行时，同样跳过 explicitUserConsent
  interactions.acceptSessionApprovals('s1')
  await Promise.resolve()
  expect(f.services.chat.respondApproval).toHaveBeenCalledTimes(1)
  expect(interactions.store.getState().requests.map(item => item.id)).toEqual(['explicit'])
  interactions.dispose()
})

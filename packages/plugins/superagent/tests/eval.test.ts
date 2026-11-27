import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { Evaluator, RETRY_MS } from '../src/eval.ts'
import { admit, applyRoute } from '../src/routing.ts'
import { DEFAULT_SETTINGS } from '../src/settings.ts'
import { state, type Store } from '../src/store.ts'
import type { Ticket, Trigger } from '../src/types.ts'
import { memoryStore } from './memory-store.ts'

const trigger = (id: string, extra: Partial<Trigger> = {}): Trigger => ({
  id, source: 'chat', thread: 'chat:c1', at: 1, author: 'a', title: 't', text: 'x', url: null, kind: 'mention', priority: 'high', threadIsTask: false,
  status: 'pending', ticketId: null, rejectedBy: [], timeouts: 0, ...extra,
})
const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({
  id, title: 'T', status: 'running', createdAt: 0, updatedAt: 0, endedAt: null, triggerIds: [], threads: [], judgment: '',
  repo: null, sessionId: null, worktree: null, reportedAt: null, inbox: [], ...extra,
})
async function seed(store: Store, triggers: Trigger[], tickets: Ticket[] = []) {
  for (const item of triggers) await store.table('triggers').put(item.id, item)
  for (const item of tickets) await store.table('tickets').put(item.id, item)
}

describe('本地准入', () => {
  it('同一 Issue 或 MR 上的 GitLab 事件直接转给工单；退回过的与聊天来源的不转', async () => {
    const store = memoryStore()
    await seed(store, [
      trigger('g1', { source: 'git', threadIsTask: true, thread: 'git:h:p#1', at: 1 }),
      trigger('g2', { source: 'git', threadIsTask: true, thread: 'git:h:p#1', at: 2, rejectedBy: ['t1'] }),
      trigger('w1', { thread: 'chat:c1', at: 3 }),
    ], [ticket('t1', { threads: ['git:h:p#1', 'chat:c1'] }), ticket('t0', { status: 'done', threads: ['git:h:p#1'] })])
    const out = await admit(store, 0)
    // 一批一个线程：聊天 c1 留到下一批
    expect(out.map(item => item.id)).toEqual(['g2'])
    expect(store.table('triggers').get('g1')).toMatchObject({ status: 'routed', ticketId: 't1' })
    expect(store.table('tickets').get('t1')!.inbox).toEqual(['g1'])
  })

  it('建议的 Issue / MR 关闭或合并时记为无需处理；开着会话的工单只转进去，重新打开不结束建议', async () => {
    const store = memoryStore()
    const state = (id: string, thread: string, text: string) => trigger(id, { source: 'git', threadIsTask: true, thread, kind: 'state', text, ...text === 'reopened' ? {} : { ends: true } })
    await seed(store, [
      state('s1', 'git:h:p#1', 'closed via merge request !3'),
      state('s2', 'git:h:p#2', 'merged'),
      state('s3', 'git:h:p#3', 'reopened'),
      trigger('n1', { source: 'git', threadIsTask: true, thread: 'git:h:p#4', kind: 'note', text: 'closed it?' }),
    ], [
      ticket('t1', { status: 'suggested', threads: ['git:h:p#1'] }),
      ticket('t2', { status: 'ready', sessionId: 'a', threads: ['git:h:p#2'] }),
      ticket('t3', { status: 'suggested', threads: ['git:h:p#3'] }),
      ticket('t4', { status: 'suggested', threads: ['git:h:p#4'] }),
    ])
    await admit(store, 5)
    const tickets = store.table('tickets')
    expect(tickets.get('t1')).toMatchObject({ status: 'dropped', endedAt: 5, inbox: ['s1'] })
    expect(tickets.get('t2')).toMatchObject({ status: 'ready', endedAt: null, inbox: ['s2'] })
    expect(tickets.get('t3')!.status).toBe('suggested')
    expect(tickets.get('t4')!.status).toBe('suggested')
  })

  it('一批只取一个线程：有高优先级的线程先，同一线程的进同一批，其他线程留到下一批', async () => {
    const store = memoryStore()
    await seed(store, [
      trigger('g1', { thread: 'chat:group', priority: 'low', at: 1 }),
      trigger('g2', { thread: 'chat:group', priority: 'low', at: 2 }),
      trigger('p1', { thread: 'chat:dm', at: 3 }),
      trigger('p2', { thread: 'chat:dm', priority: 'low', at: 4 }),
      trigger('m1', { thread: 'chat:group2', at: 5 }),
    ])
    expect((await admit(store, 0)).map(item => item.id)).toEqual(['p1', 'p2'])
    expect(store.table('triggers').get('g1')!.status).toBe('pending')
    for (const id of ['p1', 'p2']) await store.table('triggers').put(id, { ...store.table('triggers').get(id)!, status: 'ignored' })
    expect((await admit(store, 0)).map(item => item.id)).toEqual(['m1'])
    await store.table('triggers').put('m1', { ...store.table('triggers').get('m1')!, status: 'ignored' })
    expect((await admit(store, 0)).map(item => item.id)).toEqual(['g1', 'g2'])
  })
})

describe('记录去向', () => {
  const batch = (...ids: string[]) => new Set(ids)
  it('开工单没给仓库时按 Git 事件的远程补上；给了的以它为准，聊天消息不补', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'superagent-route-'))
    mkdirSync(join(repo, '.git'))
    writeFileSync(join(repo, '.git/config'), '[remote "origin"]\n\turl = git@github.com:ft/app.git\n')
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating', thread: 'git:github.com:ft/app!7' }), trigger('b', { status: 'evaluating', thread: 'git:github.com:ft/app:ci:n3' }),
      trigger('c', { status: 'evaluating', thread: 'git:github.com:ft/other#1' }), trigger('d', { status: 'evaluating' })])
    const results = await applyRoute(store, { ...DEFAULT_SETTINGS, repos: [{ path: '/r' }, { path: repo }] }, batch('a', 'b', 'c', 'd'), ['a', 'b', 'c', 'd'].map(id => ({ trigger_id: id, kind: 'accept' as const, reason: '', title: id })), 5)
    expect(results.map(result => store.table('tickets').get(result.ticket_id!)!.repo)).toEqual([repo, repo, null, null])
  })
  it('只观察时开的是建议，同一件事的候选并进一个工单；一条消息只给一个去向', async () => {
    const store = memoryStore()
    await seed(store, ['a', 'b', 'c'].map(id => trigger(id, { status: 'evaluating', thread: `chat:${id}` })))
    const results = await applyRoute(store, { ...DEFAULT_SETTINGS, repos: [{ path: '/r' }] }, batch('a', 'b', 'c'), [
      { trigger_id: 'a', kind: 'accept', reason: '要修', title: '修复登录', repo: '/r', also_trigger_ids: ['b'] },
      { trigger_id: 'b', kind: 'ignore', reason: '' },
      { trigger_id: 'c', kind: 'accept', reason: '', title: 'x', repo: '/elsewhere' },
      { trigger_id: 'zz', kind: 'ignore', reason: '' },
    ], 5)
    expect(results.map(result => result.refused ?? 'ok')).toEqual(['ok', 'not a candidate of this batch, or already decided', 'repo is not one of the listed repositories', 'not a candidate of this batch, or already decided'])
    const created = store.table('tickets').get(results[0]!.ticket_id!)!
    expect(created).toMatchObject({ status: 'suggested', title: '修复登录', repo: '/r', triggerIds: ['a', 'b'], threads: ['chat:a', 'chat:b'] })
    expect(store.table('triggers').get('b')).toMatchObject({ status: 'routed', ticketId: created.id })
    expect(store.table('triggers').get('c')!.status).toBe('evaluating')
  })

  it('自动模式开新工单即排队', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' })])
    const results = await applyRoute(store, { ...DEFAULT_SETTINGS, mode: 'auto' }, batch('a'), [{ trigger_id: 'a', kind: 'accept', reason: '', title: 'A' }], 5)
    expect(store.table('tickets').get(results[0]!.ticket_id!)).toMatchObject({ status: 'queued' })
  })

  it('转给已有工单：工单要开着，退回过它的不能再转回去', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating', rejectedBy: ['t1'] }), trigger('b', { status: 'evaluating' })], [ticket('t1'), ticket('t2', { status: 'done' })])
    const results = await applyRoute(store, DEFAULT_SETTINGS, batch('a', 'b'), [
      { trigger_id: 'a', kind: 'attach', reason: '', ticket_id: 't1' },
      { trigger_id: 'b', kind: 'attach', reason: '', ticket_id: 't2' },
      { trigger_id: 'b', kind: 'attach', reason: '', ticket_id: 't1' },
    ], 5)
    expect(results.map(result => result.refused ?? result.ticket_id)).toEqual(['that ticket handed this message back; accept it or ignore it', 'ticket_id is not an open ticket', 't1'])
    expect(store.table('tickets').get('t1')!.inbox).toEqual(['b'])
  })
})

/** 假的 agents 服务：记下 setup 里注册的工具与收起；`answer` 决定每批怎么答。 */
function fakeAgents(answer: (tools: Map<string, { execute(args: unknown): Promise<unknown> }>, text: string) => Promise<void> | 'hang') {
  const tools = new Map<string, { execute(args: unknown): Promise<unknown> }>()
  const restrict = vi.fn(), cancel = vi.fn(async () => {}), sections: (() => Promise<string>)[] = []
  let idle: Promise<void> = Promise.resolve()
  const agent = {
    id: 'main-1',
    followup: vi.fn(async (message: { content: { text: string }[] }) => {
      const result = answer(tools, message.content[0]!.text)
      idle = result === 'hang' ? new Promise(() => {}) : result
    }),
    whenIdle: () => idle,
    cancel,
  }
  const agentCtx = { tools: { register: (tool: { name: string; execute(args: unknown): Promise<unknown> }) => { tools.set(tool.name, tool); return () => {} }, restrict, get: async () => undefined }, systemPrompt: { section: (item: { text: () => Promise<string> }) => { sections.push(item.text); return () => {} } } }
  const create = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void }) => { options.setup(agentCtx, agent); return { agent, dispose: async () => {} } })
  const ctx = { logger: { warn: vi.fn(), info: vi.fn() }, agents: { create, resume: vi.fn() }, permissionPresets: { set: vi.fn(async () => {}) }, ftaiConfiguredModels: { get: vi.fn(async (key: string) => key === 'desktop:superagent:assess-model' ? { provider: 'gateway', model: 'flash' } : null) } } as unknown as Context
  return { ctx, create, restrict, cancel, sections, agent }
}

const waitFor = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)) }

describe('主会话', () => {
  it('建一个不列出、只读的主会话，只给只读工具与记录去向，候选由 superagent_route 记下', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { text: '帮我看下登录报错' })])
    const fake = fakeAgents(async (tools, text) => {
      expect(text).toContain('trigger_id: a')
      expect(text).not.toContain('Rules')
      await tools.get('superagent_route')!.execute({ decisions: [{ trigger_id: 'a', kind: 'ignore', reason: '只是闲聊' }] })
    })
    const evaluator = new Evaluator(fake.ctx, store, { git: async () => null, feedTools: () => ['chat_read'], hints: () => [{ id: 'chat', hint: 'Use chat_read.' }], repoNames: async () => new Map(), changed: () => {} })
    evaluator.kick()
    await waitFor(() => store.table('triggers').get('a')!.status === 'ignored')
    expect(store.table('triggers').get('a')).toMatchObject({ status: 'ignored' })
    // 没选评估模型：用配置中心给主动助理的默认，不跟用户在对话里换的模型
    expect(fake.create).toHaveBeenCalledWith(expect.objectContaining({ listed: false, agentOptions: { provider: 'gateway', model: 'flash' } }))
    expect(fake.restrict).toHaveBeenCalledWith({ allow: ['superagent_git_read', 'superagent_route', 'chat_read'] })
    expect(state(store).mainSessionId).toBe('main-1')
    expect(fake.ctx.permissionPresets.set).toHaveBeenCalledWith('main-1', 'read-only')
    // 开着的来源声明的读法写进提示词
    const prompt = await fake.sections[0]!()
    expect(prompt).toContain('- chat events: Use chat_read.')
  })

  it('每批超时就取消、重新排队，连续 3 次记为未完成并记日志', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a')])
    const fake = fakeAgents(() => 'hang')
    const evaluator = new Evaluator(fake.ctx, store, { git: async () => null, feedTools: () => ['chat_read'], hints: () => [{ id: 'chat', hint: 'Use chat_read.' }], repoNames: async () => new Map(), changed: () => {} }, 10)
    evaluator.kick()
    await waitFor(() => store.table('triggers').get('a')!.status === 'unfinished')
    expect(store.table('triggers').get('a')).toMatchObject({ status: 'unfinished', timeouts: 3 })
    expect(fake.cancel).toHaveBeenCalledTimes(3)
    expect(fake.agent.followup).toHaveBeenCalledTimes(3)
    expect(fake.ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('trigger a'))
  })

  it('主会话起不来时不计次、不空转：事件重新排队，一分钟后再试', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] , shouldAdvanceTime: true })
    try {
      const store = memoryStore()
      await seed(store, [trigger('a')])
      const fake = fakeAgents(async () => {})
      fake.create.mockRejectedValueOnce(new Error('host refused'))
      const evaluator = new Evaluator(fake.ctx, store, { git: async () => null, feedTools: () => ['chat_read'], hints: () => [{ id: 'chat', hint: 'Use chat_read.' }], repoNames: async () => new Map(), changed: () => {} }, 10)
      evaluator.kick()
      await waitFor(() => fake.create.mock.calls.length === 1 && store.table('triggers').get('a')!.status === 'pending')
      expect(store.table('triggers').get('a')).toMatchObject({ status: 'pending', timeouts: 0 })
      expect(fake.create).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(RETRY_MS)
      await waitFor(() => fake.create.mock.calls.length === 2)
      expect(fake.create).toHaveBeenCalledTimes(2)
      await evaluator.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('来源工具或评估模型变化时，等旧主会话完全放手后再续上', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a')])
    let toolsList = ['chat_read']
    const events: string[] = []
    let releaseDispose!: () => void
    const disposeGate = new Promise<void>(resolve => { releaseDispose = resolve })
    const fake = fakeAgents(async tools => {
      const id = store.table('triggers').get('a')!.status === 'evaluating' ? 'a' : 'b'
      await tools.get('superagent_route')!.execute({ decisions: [{ trigger_id: id, kind: 'ignore', reason: 'ok' }] })
    })
    const origCreate = fake.create.getMockImplementation()!
    fake.create.mockImplementation(async options => {
      const owned = await origCreate(options)
      return {
        ...owned,
        dispose: async () => {
          events.push('dispose:start')
          await disposeGate
          events.push('dispose:end')
        },
      }
    })
    fake.ctx.agents.resume = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void }) => {
      events.push('resume')
      return origCreate(options)
    }) as never
    const evaluator = new Evaluator(fake.ctx, store, { git: async () => null, feedTools: () => toolsList, hints: () => [], repoNames: async () => new Map(), changed: () => {} })
    evaluator.kick()
    await waitFor(() => store.table('triggers').get('a')!.status === 'ignored')
    toolsList = ['chat_read', 'mail_read']
    await seed(store, [trigger('b', { at: 2 })])
    evaluator.kick()
    await waitFor(() => events.includes('dispose:start'))
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(events).toEqual(['dispose:start'])
    releaseDispose()
    await waitFor(() => store.table('triggers').get('b')!.status === 'ignored')
    expect(events).toEqual(['dispose:start', 'dispose:end', 'resume'])
    await evaluator.dispose()
  })
})

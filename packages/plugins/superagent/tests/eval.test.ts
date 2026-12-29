import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GIVE_UP_MS, unrouted } from '../src/eval.ts'
import { batchInput } from '../src/prompts.ts'
import { ACTIVE_MS, admit, applyRoute, byPriority, deleteTicket, dropClosed, handedBack, pruneRecords, siblingTickets, type RouteDecision, RELATED_MAX, RECORD_KEEP_MS, relatedTickets, ticketsOnlyFrom } from '../src/routing.ts'
import { DEFAULT_SETTINGS } from '../src/settings.ts'
import { patchState, state, type Store } from '../src/store.ts'
import type { Ticket, Trigger } from '../src/types.ts'
import { memoryStore } from './memory-store.ts'

const trigger = (id: string, extra: Partial<Trigger> = {}): Trigger => ({
  id, source: 'chat', thread: 'chat:c1', at: 1, author: 'a', title: 't', text: 'x', url: null, kind: 'mention', priority: 'high', threadIsTask: false,
  status: 'pending', ticketIds: [], rejectedBy: [], ...extra,
})
const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({
  id, title: 'T', status: 'running', createdAt: 0, updatedAt: 0, endedAt: null, triggerIds: [], threads: [], judgment: '',
  repo: null, sessionId: null, worktree: null, reportedAt: null, inbox: [], ...extra,
})
async function seed(store: Store, triggers: Trigger[], tickets: Ticket[] = []) {
  // 事件的来源都打开：关掉的来源的事件准入时作废
  await patchState(store, current => ({
    settings: { ...current.settings, feeds: Object.fromEntries(triggers.map(item => [item.source, true])) },
    // 事件的来源当作插件注册过的来源，开着才算在干活
    knownFeeds: { ...current.knownFeeds, ...Object.fromEntries(triggers.map(item => [item.source, { name: item.source, provider: null }])) },
  }))
  for (const item of triggers) await store.table('triggers').put(item.id, item)
  for (const item of tickets) await store.table('tickets').put(item.id, item)
}

describe('重新评估退回的消息', () => {
  it('输入里带上退回它的工单与理由', () => {
    const input = batchInput([trigger('b1', { rejectedBy: ['t9'], handedBack: '催的是\n另一件事' })], [], new Map())
    expect(input).toContain('t9')
    expect(input).toContain('催的是 另一件事')
  })
})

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
    expect(store.table('triggers').get('g1')).toMatchObject({ status: 'routed', ticketIds: ['t1'] })
    expect(store.table('tickets').get('t1')!.inbox).toEqual(['g1'])
  })

  it('提议的 Issue / MR 关闭或合并时直接收起；开着会话的工单只转进去，重新打开不收起提议', async () => {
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
    expect(tickets.get('t1')).toMatchObject({ status: 'dropped', endedAt: 5, done: ['closed via merge request !3'], news: null })
    expect(tickets.get('t2')).toMatchObject({ status: 'ready', endedAt: null, inbox: ['s2'] })
    expect(tickets.get('t3')!.status).toBe('suggested')
    expect(tickets.get('t4')!.status).toBe('suggested')
  })

  it('建议上的后续讨论交评估重写，不直接转进建议', async () => {
    const store = memoryStore()
    await seed(store, [trigger('n1', { source: 'git', threadIsTask: true, thread: 'git:h:p#4', kind: 'note', text: 'also fix the docs' })],
      [ticket('t4', { status: 'suggested', threads: ['git:h:p#4'] })])
    expect((await admit(store, 5)).map(item => item.id)).toEqual(['n1'])
    expect(store.table('tickets').get('t4')!.inbox).toEqual([])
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

  it('不再跟进的线程上来的消息直接忽略；收起了的 7 天内接着做，再早的交给评估', async () => {
    const store = memoryStore(), now = ACTIVE_MS * 2
    const git = (id: string, thread: string) => trigger(id, { source: 'git', threadIsTask: true, thread })
    await seed(store, [git('m', 'git:h:p#1'), git('r', 'git:h:p#2'), git('o', 'git:h:p#3')], [
      ticket('muted', { status: 'dismissed', activeAt: now, threads: ['git:h:p#1'] }),
      ticket('recent', { status: 'done', sessionId: 's', activeAt: now - ACTIVE_MS, threads: ['git:h:p#2'] }),
      ticket('old', { status: 'ready', sessionId: 's', activeAt: now - ACTIVE_MS - 1, threads: ['git:h:p#3'] }),
    ])
    expect((await admit(store, now)).map(item => item.id)).toEqual(['o'])
    expect(store.table('triggers').get('m')!.status).toBe('ignored')
    expect(store.table('tickets').get('recent')).toMatchObject({ inbox: ['r'], activeAt: now })
  })

  it('不再跟进的按线程认时不限件数，超过 90 天的不算', async () => {
    const store = memoryStore(), day = 24 * 3600_000, now = 200 * day
    const git = (id: string, thread: string) => trigger(id, { source: 'git', threadIsTask: true, thread })
    await seed(store, [git('early', 'git:h:p#0'), git('expired', 'git:h:p#99')], [
      ...Array.from({ length: 30 }, (_, index) => ticket(`m${String(index)}`, { status: 'dismissed', activeAt: now - day + index, threads: [`git:h:p#${String(index)}`] })),
      ticket('x', { status: 'dismissed', activeAt: now - 91 * day, threads: ['git:h:p#99'] }),
    ])
    expect((await admit(store, now)).map(item => item.id)).toEqual(['expired'])
    expect(store.table('triggers').get('early')!.status).toBe('ignored')
  })

  it('来源关掉后，之前读进来的待评估事件作废，不交评估也不转进工单', async () => {
    const store = memoryStore()
    await seed(store, [trigger('w1', { at: 1 }), trigger('g1', { source: 'git', threadIsTask: true, thread: 'git:h:p#1', at: 2 })], [ticket('t1', { threads: ['git:h:p#1'] })])
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { chat: false, git: true } } }))
    expect((await admit(store, 0)).map(item => item.id)).toEqual([])
    expect(store.table('triggers').get('w1')!.status).toBe('discarded')
    expect(store.table('triggers').get('g1')).toMatchObject({ status: 'routed', ticketIds: ['t1'] })
  })
})

describe('同一线程有几个工单', () => {
  it('后续讨论交给评估判断归哪个；线程结束时转进开了工的，提议直接收起', async () => {
    const store = memoryStore()
    const git = (id: string, extra: Partial<Trigger> = {}) => trigger(id, { source: 'git', threadIsTask: true, thread: 'git:h:p#1', ...extra })
    await seed(store, [git('n1')], [ticket('t1', { threads: ['git:h:p#1'] }), ticket('t2', { status: 'suggested', threads: ['git:h:p#1'] })])
    expect((await admit(store, 5)).map(item => item.id)).toEqual(['n1'])
    await store.table('triggers').put('s1', git('s1', { ends: true, at: 2 }))
    await admit(store, 6)
    expect(store.table('triggers').get('s1')).toMatchObject({ status: 'routed', ticketIds: ['t1', 't2'] })
    expect(store.table('tickets').get('t1')).toMatchObject({ status: 'running', inbox: ['s1'] })
    expect(store.table('tickets').get('t2')!.status).toBe('dropped')
  })
})

describe('没拿到去向的事件', () => {
  it('没跑成的隔一会儿再试、排在没失败过的后面，连着 24 小时都不行才作废', async () => {
    const store = memoryStore()
    const failed = unrouted(trigger('a', { status: 'evaluating' }), 'error', 1000)
    expect(failed).toMatchObject({ status: 'pending', failures: 1, failedAt: 1000 })
    await seed(store, [failed, trigger('b', { thread: 'chat:c2', at: 9 })])
    expect((await admit(store, failed.retryAt! - 1)).map(item => item.id)).toEqual(['b'])
    expect((await admit(store, failed.retryAt!)).map(item => item.id)).toEqual(['b'])
    await store.table('triggers').delete('b')
    expect((await admit(store, failed.retryAt!)).map(item => item.id)).toEqual(['a'])
    const day = 1000 + GIVE_UP_MS
    expect(unrouted({ ...failed, retryAt: day }, 'error', day).status).toBe('discarded')
    // 中间睡着了：醒来的第一次不作数
    expect(unrouted(failed, 'error', day).status).toBe('pending')
  })

  it('被工单退回的重新计时：昨天失败过的，今天再失败几次仍会重试', () => {
    const old = { ...unrouted(unrouted(trigger('a'), 'answered', 1), 'error', 1000), status: 'routed' as const, ticketIds: ['t1'] }
    let item = handedBack(old, 't1', '无关')
    expect(item).toMatchObject({ status: 'pending', ticketIds: [], rejectedBy: ['t1'], handedBack: '无关' })
    expect(item).not.toHaveProperty('misses')
    for (const later of [1, 2, 3]) {
      item = unrouted(item, 'error', item.retryAt ?? 1000 + GIVE_UP_MS)
      expect(item).toMatchObject({ status: 'pending', failures: later })
    }
    // 还归别的工单的不重新评估
    expect(handedBack({ ...old, ticketIds: ['t1', 't2'] }, 't1', '')).toMatchObject({ status: 'routed', ticketIds: ['t2'] })
  })

  it('模型看过却漏掉的最多问 3 次，之后当无需处理；断网不算这个次数', () => {
    let item = unrouted(trigger('a'), 'error', 1)
    for (const status of ['pending', 'pending', 'ignored']) { item = unrouted(item, 'answered', 2); expect(item.status).toBe(status) }
  })
})

describe('删掉工单的会话', () => {
  it('工单删掉，消息留着并记为无需处理（来源重读时不会再开）；还归别的工单的不动', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'routed', ticketIds: ['t1'] }), trigger('b', { status: 'routed', ticketIds: ['t1', 't2'] })], [ticket('t1', { status: 'dismissed', endedAt: 1, triggerIds: ['a'] }), ticket('t2')])
    await deleteTicket(store, 't1', true)
    expect(store.table('tickets').get('t1')).toBeUndefined()
    expect(store.table('triggers').get('a')).toMatchObject({ status: 'ignored', ticketIds: [] })
    expect(store.table('triggers').get('b')).toMatchObject({ status: 'routed', ticketIds: ['t2'] })
    expect(state(store).endedRecords.map(record => record.id)).toEqual(['t1'])
  })
})

describe('记录去向', () => {
  const batch = (...ids: string[]) => new Set(ids)
  /** 用例里事件的来源（默认 chat）都开着。 */
  const ON = { ...DEFAULT_SETTINGS, feeds: { chat: true } }
  it('开工单没给仓库时按 Git 事件的远程补上；给了的以它为准，聊天消息不补', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'superagent-route-'))
    mkdirSync(join(repo, '.git'))
    writeFileSync(join(repo, '.git/config'), '[remote "origin"]\n\turl = git@github.com:ft/app.git\n')
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating', thread: 'git:github.com:ft/app!7' }), trigger('b', { status: 'evaluating', thread: 'git:github.com:ft/app:ci:n3' }),
      trigger('c', { status: 'evaluating', thread: 'git:github.com:ft/other#1' }), trigger('d', { status: 'evaluating' })])
    const results = await applyRoute(store, { ...ON, repos: [{ path: '/r' }, { path: repo }] }, batch('a', 'b', 'c', 'd'), ['a', 'b', 'c', 'd'].map(id => ({ trigger_id: id, kind: 'accept' as const, reason: '', title: id, uses: 'repo' })), 5)
    expect(results.map(result => store.table('tickets').get(result.ticket_id!)!.repo)).toEqual([repo, repo, null, null])
  })
  it('列给模型的本地仓库不必勾选也能落工单', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating', thread: 'chat:c1' })])
    const results = await applyRoute(store, { ...ON, repos: [{ path: '/r' }] }, batch('a'), [{ trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: 'repo', repo: '/unchecked' }], 5, [{ path: '/r' }, { path: '/unchecked' }])
    expect(store.table('tickets').get(results[0]!.ticket_id!)).toMatchObject({ repo: '/unchecked' })
  })

  it('关掉最后一个来源：在途评估不再开单与跟进，排队的消息作废，再打开也不补评', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' }), trigger('b', { status: 'evaluating' }), trigger('c'), trigger('h', { status: 'held' })], [ticket('t1')])
    await patchState(store, { settings: { ...ON, feeds: {} } })
    const results = await applyRoute(store, { ...ON, mode: 'auto' }, batch('a', 'b'), [
      { trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: 'repo' },
      { trigger_id: 'b', kind: 'attach', reason: '', ticket_id: 't1' },
    ], 5)
    expect(results.every(result => result.refused && !result.ticket_id)).toBe(true)
    expect(store.table('tickets').get('t1')!.inbox).toEqual([])
    await dropClosed(store)
    await patchState(store, { settings: ON })
    expect(await admit(store, 6)).toEqual([])
    expect(['a', 'b', 'c', 'h'].map(id => store.table('triggers').get(id)!.status)).toEqual(Array(4).fill('discarded'))
  })

  it('执行先后：没给或认不出按普通；挂消息时给了才改；排队时先看它、同级先来后到', async () => {
    const store = memoryStore()
    await seed(store, ['a', 'b', 'c'].map(id => trigger(id, { status: 'evaluating' })), [ticket('t1', { status: 'queued' })])
    const accept = (id: string, priority?: string) => ({ trigger_id: id, kind: 'accept' as const, reason: '', title: id, uses: 'x', ...priority ? { priority } : {} })
    await applyRoute(store, { ...ON, mode: 'auto' }, batch('a', 'b', 'c'), [accept('a', 'high'), accept('b', 'urgent!!'), { trigger_id: 'c', kind: 'attach', reason: '', ticket_id: 't1', priority: 'low' }], 5)
    const by = (title: string) => [...store.table('tickets').entries()].map(([, item]) => item).find(item => item.title === title)!
    expect([by('a').priority, by('b').priority, store.table('tickets').get('t1')!.priority]).toEqual(['high', 'normal', 'low'])
    const queue = [ticket('old', { createdAt: 1 }), ticket('low', { createdAt: 0, priority: 'low' }), ticket('late', { createdAt: 3, priority: 'high' }), ticket('new', { createdAt: 2, priority: 'normal' })]
    expect(queue.sort(byPriority).map(item => item.id)).toEqual(['late', 'old', 'new', 'low'])
  })

  it('一条消息可以拆成几个工单，也可以一部分并入已有工单；合计最多 3 个', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' })], [ticket('t1')])
    const accept = (title: string) => ({ trigger_id: 'a', kind: 'accept' as const, reason: '', title, uses: 'repo' })
    const results = await applyRoute(store, ON, batch('a'), [accept('A'), { trigger_id: 'a', kind: 'attach', reason: '', ticket_id: 't1' }, accept('B'), accept('C')], 5)
    expect(results.map(result => !result.refused)).toEqual([true, true, true, false])
    const ids = store.table('triggers').get('a')!.ticketIds
    expect(ids).toEqual(results.slice(0, 3).map(result => result.ticket_id))
    expect(siblingTickets(store, ids[0]!, ['a']).map(item => item.id)).toEqual(ids.slice(1))
  })

  it('漏填 trigger_id：批里只有一条消息时当成它，多条时拒绝并说明', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' }), trigger('b', { status: 'evaluating' })], [ticket('t1')])
    const attach = { kind: 'attach', reason: '', ticket_id: 't1' } as unknown as RouteDecision
    const [refused] = await applyRoute(store, ON, batch('a', 'b'), [attach], 5)
    expect(refused).toMatchObject({ trigger_id: '', refused: expect.any(String) })
    expect((await applyRoute(store, ON, batch('a'), [attach], 6))[0]).toEqual({ trigger_id: 'a', kind: 'attach', ticket_id: 't1' })
  })

  it('被拒的那项可以重发；整份重发不会开出同名的第二个；忽略不能和别的去向并存', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' }), trigger('b', { status: 'evaluating' })])
    const accept = (title: string, uses = 'repo') => ({ trigger_id: 'a', kind: 'accept' as const, reason: '', title, uses })
    const ignore = { trigger_id: 'a', kind: 'ignore' as const, reason: '' }
    const first = await applyRoute(store, ON, batch('a'), [ignore, accept('A'), accept('B', '')], 5)
    expect(first.map(result => !result.refused)).toEqual([false, true, false])
    const again = await applyRoute(store, ON, batch('a'), [accept('A'), accept('B'), ignore], 6)
    expect(again.map(result => !result.refused)).toEqual([false, true, false])
    expect(store.table('tickets').size).toBe(2)
    // 忽略了的不能再开
    const [, late] = await applyRoute(store, ON, batch('b'), [{ ...ignore, trigger_id: 'b' }], 7).then(async done => [...done, ...await applyRoute(store, ON, batch('b'), [{ ...accept('X'), trigger_id: 'b' }], 8)])
    expect(late!.refused).toBeTruthy()
  })

  it('自动模式开新工单即排队', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' })])
    const results = await applyRoute(store, { ...ON, mode: 'auto' }, batch('a'), [{ trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: 'repo' }], 5)
    expect(store.table('tickets').get(results[0]!.ticket_id!)).toMatchObject({ status: 'queued' })
  })

  it('开工单要写明在本机靠什么做，没写的拒绝、事件留给下一次决定', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' })])
    const [result] = await applyRoute(store, ON, batch('a'), [{ trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: ' ' }], 5)
    expect(result!.refused).toBeTruthy()
    expect(store.table('triggers').get('a')!.status).toBe('evaluating')
  })

  it('评估这一批时来源被关掉：不开工单、不转进工单，直接作废', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' }), trigger('b', { status: 'evaluating', thread: 'chat:c2' })], [ticket('t1')])
    // 还开着别的来源：只是单独关掉 chat，不是全关
    const results = await applyRoute(store, { ...ON, feeds: { chat: false, git: true } }, batch('a', 'b'), [
      { trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: 'repo' },
      { trigger_id: 'b', kind: 'attach', reason: '', ticket_id: 't1' },
    ], 5)
    expect(results.every(result => result.refused && !result.ticket_id)).toBe(true)
    expect(['a', 'b'].map(id => store.table('triggers').get(id)!.status)).toEqual(['discarded', 'discarded'])
    expect(store.table('tickets').get('t1')!.inbox).toEqual([])
  })

  it('不用做了的提议直接收起；开了工的不由评估收起，消息照常转进去', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' }), trigger('b', { status: 'evaluating' })], [ticket('s1', { status: 'suggested' }), ticket('t1', { status: 'ready' })])
    await applyRoute(store, ON, batch('a', 'b'), [
      { trigger_id: 'a', kind: 'attach', reason: 'r', ticket_id: 's1', summary: '用户已自己回复', close: true },
      { trigger_id: 'b', kind: 'attach', reason: 'r', ticket_id: 't1', summary: 'x', close: true },
    ], 6)
    expect(store.table('tickets').get('s1')).toMatchObject({ status: 'dropped', endedAt: 6, done: ['用户已自己回复'] })
    expect(store.table('tickets').get('t1')).toMatchObject({ status: 'ready', endedAt: null, inbox: ['b'] })
  })

  it('一条消息收起一条提议、又新开一件：新开的照常记下', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' })], [ticket('s1', { status: 'suggested' })])
    await applyRoute(store, ON, batch('a'), [
      { trigger_id: 'a', kind: 'attach', reason: 'r', ticket_id: 's1', summary: '不做了', close: true },
      { trigger_id: 'a', kind: 'accept', reason: 'r', title: '改做 B', uses: 'message' },
    ], 6)
    const opened = [...store.table('tickets').entries()].map(([, item]) => item).find(item => item.title === '改做 B')!
    expect(opened.status).toBe('suggested')
    expect(store.table('triggers').get('a')!.ticketIds).toContain(opened.id)
  })

  it('转进建议要连同重写的说明与步骤一起给，否则拒绝；开工单记下说明与 1–3 步', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' }), trigger('b', { status: 'evaluating', thread: 'chat:c2' })], [ticket('s1', { status: 'suggested', judgment: 'old', steps: ['old'] })])
    const [refused] = await applyRoute(store, ON, batch('a'), [{ trigger_id: 'a', kind: 'attach', reason: 'r', ticket_id: 's1' }], 5)
    expect(refused!.refused).toBeTruthy()
    expect(store.table('triggers').get('a')!.status).toBe('evaluating')
    await applyRoute(store, ON, batch('a', 'b'), [
      { trigger_id: 'a', kind: 'attach', reason: 'r', ticket_id: 's1', summary: 'new', steps: ['one', 'two'] },
      { trigger_id: 'b', kind: 'accept', reason: 'why', title: 'B', uses: 'repo', summary: 'opening', steps: ['1', '2', '3', '4', ' '] },
    ], 6)
    expect(store.table('tickets').get('s1')).toMatchObject({ status: 'suggested', judgment: 'new', steps: ['one', 'two'] })
    const opened = [...store.table('tickets').entries()].map(([, item]) => item).find(item => item.title === 'B')!
    expect(opened).toMatchObject({ judgment: 'opening', steps: ['1', '2', '3'] })
  })
})

describe('前情', () => {
  it('收起的、放下的与没了的合在一起，按时间取最近几件；超过 90 天的不给', async () => {
    const store = memoryStore(), now = RECORD_KEEP_MS * 2, threads = ['chat:c1']
    await seed(store, [], [
      ticket('done', { status: 'done', activeAt: now - 1, threads }), ticket('idle', { status: 'ready', activeAt: now - ACTIVE_MS - 1, threads }),
      ticket('live', { status: 'ready', activeAt: now, threads }), ticket('other', { status: 'done', activeAt: now, threads: [] }),
    ])
    const record = (id: string, endedAt: number) => ({ id, title: id, repo: null, threads, source: 'chat', status: 'done' as const, endedAt, done: null })
    await patchState(store, { endedRecords: [record('gone', now - 2), record('ancient', now - RECORD_KEEP_MS - 1), ...Array.from({ length: RELATED_MAX }, (_, i) => record(`r${i}`, now - ACTIVE_MS - 10 - i))] })
    const related = () => relatedTickets(store, now, item => item.threads.includes('chat:c1'), new Set()).map(item => item.id)
    expect(related()).toEqual(['done', 'gone', 'idle', 'r0', 'r1'])
    await pruneRecords(store, now)
    expect(state(store).endedRecords.map(item => item.id)).not.toContain('ancient')
  })
})

describe('移除来源', () => {
  it('消息全部来自移除了的来源才删；还剩一个来源的、用户交代的留着', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { source: 'x', ticketIds: ['one', 'both', 'mine'] }), trigger('b', { source: 'git', ticketIds: ['both'] })], [ticket('one'), ticket('both'), ticket('mine', { byUser: true })])
    expect(ticketsOnlyFrom(store, 'x', new Set(['git'])).map(item => item.id)).toEqual(['one'])
    // 另一个来源也已经移除了
    expect(ticketsOnlyFrom(store, 'x', new Set()).map(item => item.id)).toEqual(['one', 'both'])
    expect(ticketsOnlyFrom(store, 'git', new Set(['x']))).toEqual([])
  })
})

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { admit, applyRoute, ENDED_KEEP_MS, purgeEnded } from '../src/routing.ts'
import { DEFAULT_SETTINGS } from '../src/settings.ts'
import { patchState, type Store } from '../src/store.ts'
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
  // 事件的来源都打开：关掉的来源的事件准入时记为无需处理
  await patchState(store, current => ({ settings: { ...current.settings, active: true, feeds: Object.fromEntries(triggers.map(item => [item.source, true])) } }))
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

  it('来源关掉后，之前读进来的待评估事件记为无需处理，不交评估也不转进工单', async () => {
    const store = memoryStore()
    await seed(store, [trigger('w1', { at: 1 }), trigger('g1', { source: 'git', threadIsTask: true, thread: 'git:h:p#1', at: 2 })], [ticket('t1', { threads: ['git:h:p#1'] })])
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { chat: false, git: true } } }))
    expect((await admit(store, 0)).map(item => item.id)).toEqual([])
    expect(store.table('triggers').get('w1')!.status).toBe('ignored')
    expect(store.table('triggers').get('g1')).toMatchObject({ status: 'routed', ticketId: 't1' })
  })
})

describe('记录去向', () => {
  const batch = (...ids: string[]) => new Set(ids)
  /** 用例里事件的来源（默认 chat）都开着。 */
  const ON = { ...DEFAULT_SETTINGS, active: true, feeds: { chat: true } }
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

  it('暂停后不接收在途评估的开单与跟进，待评估消息保留到重新开启', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' }), trigger('b', { status: 'evaluating' }), trigger('c')], [ticket('t1')])
    await patchState(store, { settings: { ...ON, active: false } })
    const results = await applyRoute(store, { ...ON, mode: 'auto' }, batch('a', 'b'), [
      { trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: 'repo' },
      { trigger_id: 'b', kind: 'attach', reason: '', ticket_id: 't1' },
    ], 5)
    expect(results.every(result => result.refused && !result.ticket_id)).toBe(true)
    expect(store.table('tickets').get('t1')!.inbox).toEqual([])
    expect(await admit(store, 5)).toEqual([])
    await patchState(store, { settings: ON })
    expect((await admit(store, 6)).map(item => item.id)).toEqual(['c'])
  })

  it('自动模式开新工单即排队', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' })])
    const results = await applyRoute(store, { ...ON, mode: 'auto' }, batch('a'), [{ trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: 'repo' }], 5)
    expect(store.table('tickets').get(results[0]!.ticket_id!)).toMatchObject({ status: 'queued' })
  })

  it('结束超过 7 天的工单连同事件（含后来转进来的）删掉，没到期的和进行中的留着', async () => {
    const store = memoryStore()
    const now = ENDED_KEEP_MS * 2
    await seed(store, [trigger('a', { status: 'routed', ticketId: 'old' }), trigger('c', { status: 'routed', ticketId: 'old' }), trigger('b', { status: 'routed', ticketId: 'recent' })], [
      ticket('old', { status: 'done', endedAt: now - ENDED_KEEP_MS - 1, triggerIds: ['a'] }),
      ticket('recent', { status: 'dismissed', endedAt: now - ENDED_KEEP_MS + 1, triggerIds: ['b'] }),
      ticket('live', { status: 'waiting', updatedAt: 0 }),
    ])
    expect(await purgeEnded(store, now)).toBe(1)
    expect([...store.table('tickets').entries()].map(([id]) => id).sort()).toEqual(['live', 'recent'])
    expect(store.table('triggers').get('a')).toBeUndefined()
    expect(store.table('triggers').get('c')).toBeUndefined()
    expect(store.table('triggers').get('b')).toBeDefined()
  })

  it('开工单要写明在本机靠什么做，没写的拒绝、事件留给下一次决定', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' })])
    const [result] = await applyRoute(store, ON, batch('a'), [{ trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: ' ' }], 5)
    expect(result!.refused).toBeTruthy()
    expect(store.table('triggers').get('a')!.status).toBe('evaluating')
  })

  it('评估这一批时来源被关掉：不开工单、不转进工单，记为忽略', async () => {
    const store = memoryStore()
    await seed(store, [trigger('a', { status: 'evaluating' }), trigger('b', { status: 'evaluating', thread: 'chat:c2' })], [ticket('t1')])
    const results = await applyRoute(store, { ...ON, feeds: { chat: false } }, batch('a', 'b'), [
      { trigger_id: 'a', kind: 'accept', reason: '', title: 'A', uses: 'repo' },
      { trigger_id: 'b', kind: 'attach', reason: '', ticket_id: 't1' },
    ], 5)
    expect(results.every(result => result.refused && !result.ticket_id)).toBe(true)
    expect(['a', 'b'].map(id => store.table('triggers').get(id)!.status)).toEqual(['ignored', 'ignored'])
    expect(store.table('tickets').get('t1')!.inbox).toEqual([])
  })
})

import type { Context } from 'cordis'
import type { FeedEvent } from '@ftai/plugin-sdk/host'
import { describe, expect, it } from 'vitest'
import { answerLookback, CLOSED_ASK_MS, holdClosed, switched } from '../src/lookback.ts'
import { Feeds, toTrigger } from '../src/feeds.ts'
import { snapshot } from '../src/snapshot.ts'
import { DEFAULT_SETTINGS } from '../src/settings.ts'
import { patchState, state, type Store } from '../src/store.ts'
import { memoryStore } from './memory-store.ts'

const NOW = 1_800_000_000_000
const HOUR = 3600_000
const on = (...ids: string[]) => ({ ...DEFAULT_SETTINGS, feeds: Object.fromEntries(ids.map(id => [id, true])) })
const kind = (store: Store) => snapshot(store, [], [], NOW).setup.lookback
/** 两个来源各读一轮：Git 与收件箱子来源，规则应当一样。 */
async function read(store: Store, events: FeedEvent[]) {
  const home = { logger: { warn: (line: string) => { throw new Error(line) } } } as unknown as Context
  const feeds = new Feeds(home, Promise.resolve(store), () => {}, () => {}, () => NOW)
  for (const id of ['git', 'inbox-a']) {
    feeds.add({ id, name: id, threadIsTask: false, poll: async () => ({ events, cursor: 1 }) }, true)
    await feeds.poll(id)
  }
  feeds.dispose()
}
const statuses = (store: Store) => Object.fromEntries([...store.table('triggers').entries()].map(([id, item]) => [id, item.status]))

describe('应用关闭期间的消息', () => {
  it('关了 1 小时以上才问，不到的、没开来源的、从没读过的不问；24 小时以上写最近 24 小时', async () => {
    for (const [gap, feeds, expected] of [[CLOSED_ASK_MS, ['git'], 'closed'], [CLOSED_ASK_MS - 1, ['git'], null], [25 * HOUR, ['git'], 'day'], [5 * HOUR, [], null], [null, ['git'], null]] as const) {
      const store = memoryStore()
      await patchState(store, { settings: on(...feeds), lastPollAt: gap === null ? null : NOW - gap })
      await holdClosed(store, NOW)
      expect(kind(store)).toBe(expected)
    }
  })

  it('关闭期间的先存着，打开后的照常评估；回看交给评估，跳过作废且之后读到的也不收', async () => {
    for (const go of [true, false]) {
      const store = memoryStore()
      await patchState(store, { settings: on('git', 'inbox-a'), lastPollAt: NOW - 3 * HOUR })
      await holdClosed(store, NOW)
      await read(store, [{ id: 'old', text: 'x', at: NOW - HOUR }, { id: 'new', text: 'x', at: NOW + 1 }])
      expect(statuses(store)).toEqual({ 'git:old': 'held', 'git:new': 'pending', 'inbox-a:old': 'held', 'inbox-a:new': 'pending' })
      expect((await answerLookback(store, go, NOW + 5)).ids).toEqual([])
      expect(kind(store)).toBeNull()
      expect(statuses(store)).toMatchObject({ 'git:old': go ? 'pending' : 'discarded', 'inbox-a:old': go ? 'pending' : 'discarded' })
      await read(store, [{ id: 'late', text: 'x', at: NOW - 1 }])
      expect(statuses(store)['git:late']).toBe(go ? 'pending' : undefined)
    }
  })
})

describe('来源关掉再打开', () => {
  it('从打开时读起，关着期间的不收；关掉的不再等回看', async () => {
    const store = memoryStore()
    await patchState(store, { settings: on('git', 'inbox-a'), cursors: { git: 7, 'inbox-a': 8 }, lookback: { since: 0, feeds: ['git'] } })
    await patchState(store, current => switched(current, on('inbox-a'), new Map()))
    expect(state(store)).toMatchObject({ lookback: null, cursors: { git: 7, 'inbox-a': 8 } })
    await patchState(store, current => switched(current, on('git', 'inbox-a'), new Map()))
    expect(state(store).cursors).toEqual({ 'inbox-a': 8 })
    const opened = state(store).readFrom.git!
    expect(state(store).readFrom['inbox-a']).toBeUndefined()
    await read(store, [{ id: 'closed', text: 'x', at: opened - 1 }, { id: 'open', text: 'x', at: opened }])
    expect(statuses(store)).toEqual({ 'git:open': 'pending', 'inbox-a:closed': 'pending', 'inbox-a:open': 'pending' })
  })
})

describe('首页的已读取', () => {
  it('只算评估过的', async () => {
    const store = memoryStore()
    await patchState(store, { settings: on('git', 'inbox-a') })
    await read(store, ['a', 'b', 'c', 'd'].map(id => ({ id, text: 'x', at: NOW })))
    for (const [id, status] of [['git:a', 'ignored'], ['git:b', 'routed'], ['git:c', 'held'], ['git:d', 'discarded']] as const) {
      await store.table('triggers').put(id, { ...store.table('triggers').get(id)!, status })
    }
    expect(snapshot(store, [], [], NOW).setup.today.read).toBe(2)
  })
  it('打开来源后回看读到的更早的消息算在打开那一刻；没回看的按自己的时间', async () => {
    const store = memoryStore()
    const opened = new Date(NOW).setHours(10, 0, 0, 0)
    await patchState(store, { settings: on('git'), feedsOnAt: { git: opened }, readFrom: { git: opened - 24 * HOUR } })
    await store.table('triggers').put('git:a', { ...toTrigger({ id: 'git', threadIsTask: true }, { id: 'a', text: 'x', at: opened - 20 * HOUR }, NOW)!, status: 'ignored' })
    expect(snapshot(store, [], [], opened + HOUR).setup.today).toMatchObject({ read: 1, lastAt: opened })
    await patchState(store, { readFrom: { git: opened } })
    expect(snapshot(store, [], [], opened + HOUR).setup.today).toMatchObject({ read: 0, lastAt: null })
  })
})

describe('暂时没有需要处理的事项', () => {
  const idle = (store: Store, caughtUp = true) => snapshot(store, [], [], NOW, [], caughtUp).setup.idle
  it('来源读过、没有消息在等、没有没结束的事项、没在问回看，才这么说', async () => {
    const store = memoryStore()
    expect(idle(store)).toBe(false)
    await patchState(store, { settings: on('git') })
    expect(idle(store)).toBe(true)
    expect(idle(store, false)).toBe(false)
    await patchState(store, { lookback: { since: NOW } })
    expect(idle(store)).toBe(false)
    await patchState(store, { lookback: null })
    const trigger = toTrigger({ id: 'git', threadIsTask: true }, { id: 'a', text: 'x', at: NOW }, NOW)!
    for (const [status, expected] of [['pending', false], ['evaluating', false], ['ignored', true]] as const) {
      await store.table('triggers').put('git:a', { ...trigger, status })
      expect(idle(store), status).toBe(expected)
    }
  })

  it('开着的来源都读成一轮才算读过；回看后重新算，读不到的不算', async () => {
    const store = memoryStore()
    await patchState(store, { settings: on('git', 'inbox-a') })
    const feeds = new Feeds({ logger: { warn: () => {} } } as unknown as Context, Promise.resolve(store), () => {}, () => {}, () => NOW)
    let open = () => {}
    const gate = new Promise<void>(resolve => { open = resolve })
    feeds.add({ id: 'git', name: 'g', threadIsTask: true, since: at => at, poll: async () => ({ events: [], cursor: 1 }) }, true)
    feeds.add({ id: 'inbox-a', name: 'a', threadIsTask: false, poll: async () => { await gate; return { events: [], cursor: 1 } } }, true)
    const caughtUp = (unreadable: string[] = []) => feeds.caughtUp(state(store).settings, unreadable)
    await feeds.poll('git')
    expect(caughtUp()).toBe(false)
    open(); await feeds.poll('inbox-a')
    expect(caughtUp()).toBe(true)
    expect(caughtUp(['git', 'inbox-a'])).toBe(false)
    const rewound = feeds.rewind(NOW - HOUR, ['git'])
    expect(caughtUp()).toBe(false)
    await rewound; await feeds.poll('git')
    expect(caughtUp()).toBe(true)
  })
})

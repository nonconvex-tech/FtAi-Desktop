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
const chat = { sessionId: null, used: false, unread: false, damaged: null, options: null, memory: '' }
const kind = (store: Store) => snapshot(store, [], [], chat, () => null).setup.lookback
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

describe('回看的反馈', () => {
  const review = (store: Store, used = false) => snapshot(store, [], [], { ...chat, used }, () => null).setup.review
  const start = async (used = false) => {
    const store = memoryStore()
    await patchState(store, { settings: on('git', 'inbox-a'), lastPollAt: NOW - 3 * HOUR })
    await holdClosed(store, NOW)
    await read(store, [{ id: 'old', text: 'x', at: NOW - HOUR }])
    expect(review(store)).toBeNull()
    await answerLookback(store, true, NOW + 5, used)
    return store
  }
  const settle = async (store: Store, status: 'ignored' | 'routed' | 'discarded') => {
    for (const [id, trigger] of store.table('triggers').entries()) await store.table('triggers').put(id, { ...trigger, status })
  }

  it('来源读过一轮、消息都评估完才算看完；没有事项的写出来，有事项或没评估成的不写', async () => {
    for (const status of ['ignored', 'routed', 'discarded'] as const) {
      const store = await start()
      await settle(store, status)
      // 来源还没再读过一轮
      expect(review(store)).toEqual({ kind: 'closed', state: 'running' })
      await read(store, [{ id: 'late', text: 'x', at: NOW - 1 }])
      expect(state(store).review?.waiting).toEqual([])
      expect(review(store)).toEqual({ kind: 'closed', state: 'running' })
      await settle(store, status)
      expect(review(store)).toEqual(status === 'ignored' ? { kind: 'closed', state: 'empty' } : null)
    }
  })

  it('没用过的主对话开始用了就不再写；用过的由用户收起', async () => {
    expect(review(await start(), true)).toBeNull()
    const store = await start(true)
    expect(review(store, true)).toEqual({ kind: 'closed', state: 'running' })
    await answerLookback(store, false, NOW + 9)
    expect(review(store, true)).toBeNull()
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

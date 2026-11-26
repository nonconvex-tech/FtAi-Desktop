import { Context, Service } from 'cordis'
import type { SessionPersistence, SessionQuery } from '@ftai/plugin-host-api'
import { describe, expect, it } from 'vitest'
import { sessionPersistenceService } from '../src/session-history.ts'
import type { HostPort } from '../src/services.ts'

interface Services {
  sessionPersistence: SessionPersistence
  sessionQuery: SessionQuery
}

const header = (id: string, createdAt: number) => ({ type: 'session', version: 4, id, createdAt, isSeeded: false, delegationDepth: 0 })
const event = (seq: number, type: string, data: unknown = {}) => ({ type, seq, time: 1000 + seq, data })

/** 假宿主：磁盘上有 a（三个事件）、b；内存里有 b 与还没落盘的 fresh。`sessionPersistence.read` 按 offset、length 切片。 */
function fakeHost() {
  const calls: { method: string; args: unknown[]; plugin: string | undefined }[] = []
  const logs: Record<string, unknown[]> = {
    a: [event(0, 'turn/start'), event(1, 'session/title', { title: 'first', source: { kind: 'user' } }), event(2, 'session/title', { title: 'second', source: { kind: 'user' } })],
    b: [event(0, 'turn/start')],
  }
  const stored = (id: string) => ({ header: header(id, id === 'a' ? 1 : 2), revision: `rev-${id}`, sizeBytes: 10 })
  const replies: Record<string, (...args: never[]) => unknown> = {
    'sessionPersistence.list': () => [stored('a'), stored('b')],
    'sessionPersistence.stat': (id: string) => (id in logs ? stored(id) : null),
    'sessionPersistence.read': (id: string, offset: number | null, length: number | null) => {
      const log = logs[id]
      if (log === undefined) return null
      const start = offset ?? 0
      return { session: stored(id), inheritedEventCount: 0, nextSeq: log.length, events: log.slice(start, length === null ? undefined : start + length) }
    },
    'agents.list': () => [{ id: 'b' }, { id: 'fresh' }],
    'sessions.header': (id: string) => (id === 'fresh' ? header('fresh', 3) : null),
    'sessions.events': () => [],
    'sessions.lifecycle': () => ({ inheritedEventCount: 0, firstLiveSeq: 0, firstLifecycleSeq: 0 }),
  }
  const host: HostPort = {
    async call(service, method, args, plugin) {
      calls.push({ method: `${service}.${method}`, args, plugin })
      const reply = replies[`${service}.${method}`]
      if (reply === undefined) throw new Error(`unexpected ${service}.${method}`)
      return (reply as (...args: unknown[]) => unknown)(...args)
    },
    register: () => () => {},
    stream: () => (async function* () {})(),
    pluginOf: (ctx: Context) => ctx.fiber.name,
  }
  return { host, calls }
}

/** 在真的 cordis 上下文里提供宿主的 `sessionPersistence`（连带 `sessionQuery`），交给名为 consumer 的插件用。 */
async function consume(host: HostPort, use: (services: Services) => Promise<void>): Promise<void> {
  const root = new Context()
  await root.plugin(sessionPersistenceService(host, class extends Service { constructor(ctx: Context) { super(ctx, 'sessionProjectionCache') } }))
  let failure: unknown
  await root.plugin({
    name: 'consumer',
    inject: ['sessionPersistence', 'sessionQuery'],
    async apply(ctx: Context) {
      await use(ctx as unknown as Services).catch((error: unknown) => { failure = error })
    },
  })
  if (failure !== undefined) throw failure
}

describe('ctx.sessionPersistence', () => {
  it('lists, stats and reads stored sessions through a read-only handle, as the calling plugin', async () => {
    const { host, calls } = fakeHost()
    await consume(host, async ({ sessionPersistence }) => {
      expect((await sessionPersistence.list()).map((session) => [session.header.id, session.revision])).toEqual([['a', 'rev-a'], ['b', 'rev-b']])
      expect(await sessionPersistence.stat('missing')).toBeUndefined()
      const handle = await sessionPersistence.open('a', 'read')
      expect([handle.id, handle.header.id, handle.inheritedEventCount, handle.access]).toEqual(['a', 'a', 0, 'read'])
      expect((await handle.read(1, 1)).events.map((item) => item.seq)).toEqual([1])
      expect((await handle.read(5)).events).toEqual([])
      expect((await handle.read()).eventState).toBe('owned')
      await expect(handle.append([])).rejects.toMatchObject({ code: 'session/read-only' })
      await handle.close()
      await expect(handle.read()).rejects.toMatchObject({ code: 'session/handle-closed' })
      await expect(sessionPersistence.open('a', 'write')).rejects.toMatchObject({ code: 'session/read-only' })
      await expect(sessionPersistence.open('missing', 'read')).rejects.toMatchObject({ code: 'session/not-found' })
    })
    // 打开只取会话头，正文等 read 再读；调用都记在调用方插件名下
    expect(calls.filter((call) => call.method === 'sessionPersistence.read').map((call) => call.args)).toEqual([
      ['a', 0, 0], ['a', 1, 1], ['a', 5, null], ['a', null, null], ['missing', 0, 0],
    ])
    expect(new Set(calls.map((call) => call.plugin))).toEqual(new Set(['consumer']))
  })
})

describe('ctx.sessionQuery', () => {
  it('lists stored and unsaved sessions newest first, marking what is in memory', async () => {
    const { host } = fakeHost()
    await consume(host, async ({ sessionQuery }) => {
      expect((await sessionQuery.listSessions()).map((record) => [record.header.id, record.live, record.persisted])).toEqual([
        ['fresh', true, false], ['b', true, true], ['a', false, true],
      ])
    })
  })

  it('reads a whole session, its latest title and an observation, falling back to memory for unsaved sessions', async () => {
    const { host } = fakeHost()
    await consume(host, async ({ sessionQuery }) => {
      const log = await sessionQuery.readSession('a')
      expect([log.session.id, log.events.length]).toEqual(['a', 3])
      expect(await sessionQuery.readTitle('a')).toEqual({ title: 'second', source: { kind: 'user' }, eventSeq: 2, updatedAt: 1002 })
      expect(await sessionQuery.readTitle('b')).toBeUndefined()
      const fresh = await sessionQuery.readSession('fresh')
      expect([fresh.session.id, fresh.events]).toEqual(['fresh', []])
      await expect(sessionQuery.readSession('missing')).rejects.toMatchObject({ code: 'session/not-found' })

      const cold = await sessionQuery.observeSession('a', { projectionMode: 'none' })
      expect([cold.source, cold.cursor, cold.revision]).toEqual(['prepared', 2, 'rev-a'])
      const live = await sessionQuery.observeSession('b')
      expect([live.source, live.cursor]).toEqual(['live', 0])
      expect(live.retain()).toBe(live)
      await expect(sessionQuery.observeSession('a', { projectionMode: 'all' } as never)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
    })
  })
})

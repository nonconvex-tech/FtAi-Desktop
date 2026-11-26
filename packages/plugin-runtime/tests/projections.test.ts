/**
 * 会话投影在插件进程里的部分：同一个游标、视图变了才通知、检查点与恢复。跨进程的全流程在 plugin-host 的 conformance.rs。
 */
import type { SessionEvent, SessionHandle } from '@ftai/plugin-host-api'
import { describe, expect, it } from 'vitest'
import { ProjectionRuntime } from '../src/projections.ts'
import { foldToolHistory } from '../src/sessions.ts'

const note = (seq: number): SessionEvent => ({ type: 'plugin:probe/note', seq, time: 0, data: {}, ignorable: true })
const other = (seq: number): SessionEvent => ({ type: 'turn/start', seq, time: 0, data: { turn: seq } })

function harness(initial: SessionEvent[]) {
  const log = [...initial]
  let follow: ((session: SessionHandle, event: SessionEvent) => void) | undefined
  const runtime = new ProjectionRuntime({
    events: async (_id, fromSeq, toSeq) => log.filter((event) => event.seq >= (fromSeq ?? 0) && event.seq <= (toSeq ?? Infinity)),
    follow: (listener) => { follow = listener },
  })
  const session = { id: 's', header: {}, inheritedEventCount: Promise.resolve(0) } as unknown as SessionHandle
  const push = async (event: SessionEvent): Promise<void> => {
    log.push(event)
    follow?.(session, event)
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { log, runtime, session, push }
}

const counting = {
  key: 'count',
  stateVersion: 1,
  stateSchema: { parse: (value: unknown) => { if (typeof (value as { notes?: unknown }).notes !== 'number') throw new Error('bad state'); return value } },
  init: (_header: unknown, inherited: number) => ({ notes: 0, inherited }),
  apply: (state: unknown, event: SessionEvent) => event.type === 'plugin:probe/note' ? { ...(state as object), notes: (state as { notes: number }).notes + 1 } : state,
  wire: { viewSchema: { parse: (value: unknown) => value }, view: (state: unknown) => (state as { notes: number }).notes },
}

describe('ProjectionRuntime', () => {
  it('reads every unit from one cursor and passes the inherited count to init', async () => {
    const { runtime, session } = harness([note(0), { type: 'session/end-seed', seq: 1, time: 0, data: { inherited: true } }, note(2)])
    runtime.register(counting)
    runtime.register({ key: 'private', stateVersion: 1, init: () => 0, apply: (state) => (state as number) + 1 })
    expect(runtime.cachedSnapshot(session)).toBeUndefined()
    expect(await runtime.snapshot(session)).toEqual({ asOfSeq: 2, values: { count: 2 } })
    expect(runtime.cachedSnapshot(session)).toEqual({ asOfSeq: 2, values: { count: 2 } })
    expect(await runtime.stateOf(session, 'count')).toEqual({ notes: 2, inherited: 1 })
    expect(await runtime.stateOf(session, 'private')).toBe(3)
  })

  it('notifies live view changes only, deduplicated by Object.is, and follows new sessions', async () => {
    const { runtime, session, push } = harness([note(0)])
    runtime.register(counting)
    const changes: unknown[] = []
    const stop = runtime.onChanged((_session, key, value, seq) => { changes.push([key, value, seq]) })
    // 没读过这个会话也跟：折到这个事件之前，这个事件走实时的路
    await push(note(1))
    await push(other(2))
    await push(note(3))
    expect(changes).toEqual([['count', 2, 1], ['count', 3, 3]])
    stop()
    await push(note(4))
    expect(changes).toHaveLength(2)
    expect((await runtime.snapshot(session)).asOfSeq).toBe(4)
  })

  it('counts registrations of one key and refuses another state version', () => {
    const { runtime } = harness([])
    const first = runtime.register(counting)
    const second = runtime.register(counting)
    expect(() => runtime.register({ ...counting, stateVersion: 2 })).toThrow(/stateVersion/)
    first()
    expect(() => runtime.register({ ...counting, stateVersion: 2 })).toThrow(/stateVersion/)
    second()
    runtime.register({ ...counting, stateVersion: 2 })
  })

  it('reads what the host has written even when session/event has not arrived; the late notification changes nothing', async () => {
    const { log, runtime, session, push } = harness([note(0)])
    runtime.register(counting)
    expect(await runtime.stateOf(session, 'count')).toEqual({ notes: 1, inherited: 0 })
    // 记下了，通知还在路上
    log.push(note(1))
    expect(await runtime.stateOf(session, 'count')).toEqual({ notes: 2, inherited: 0 })
    expect((await runtime.snapshot(session)).asOfSeq).toBe(1)
    log.pop()
    await push(note(1))
    expect(await runtime.stateOf(session, 'count')).toEqual({ notes: 2, inherited: 0 })
  })

  it('provides turnBoundary without a registration and starts following only when it is read', async () => {
    const turn = (seq: number, type: 'turn/start' | 'turn/end' | 'step/start' | 'step/end'): SessionEvent => ({ type, seq, time: 0, data: { turn: 3, step: 1 } } as unknown as SessionEvent)
    const events: SessionEvent[] = [turn(0, 'turn/start'), turn(1, 'step/start')]
    let follow: ((session: SessionHandle, event: SessionEvent) => void) | undefined
    const runtime = new ProjectionRuntime({ events: async () => events, follow: (listener) => { follow = listener } })
    const session = { id: 's', header: {}, inheritedEventCount: Promise.resolve(0) } as unknown as SessionHandle
    expect(follow).toBeUndefined()
    expect(await runtime.stateOf(session, 'turnBoundary')).toEqual({ openTurnStartSeq: 0, lastStepStartSeq: 1, lastStepBoundary: { kind: 'start', seq: 1 }, lastTurn: 3 })
    follow?.(session, turn(2, 'step/end'))
    follow?.(session, turn(3, 'turn/end'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(await runtime.stateOf(session, 'turnBoundary')).toEqual({ openTurnStartSeq: null, lastStepStartSeq: 1, lastStepBoundary: { kind: 'end', seq: 2 }, lastTurn: 3 })
  })

  it('restores from checkpoints and detects a log shorter than a row', async () => {
    const { log, runtime, session, push } = harness([note(0), note(1)])
    runtime.register(counting)
    const checkpoint = await runtime.checkpoint(session)
    expect(checkpoint.count).toEqual({ ver: 1, seq: 1, val: { notes: 2, inherited: 0 } })
    // 比水位低一个：尾部证明日志还有那么长
    expect(runtime.restoreFloor(checkpoint)).toBe(1)
    expect(runtime.restoreFloor({})).toBe(0)
    expect(runtime.viewCheckpoint(checkpoint)).toEqual({ count: 2 })
    expect(runtime.viewCheckpoint({ count: { ver: 1, seq: 1, val: {} } })).toEqual({})
    await push(note(2))
    const restored = runtime.restore(checkpoint, log.slice(1), 1, {}, 0)
    expect(restored.snapshot).toEqual({ asOfSeq: 2, values: { count: 3 } })
    expect(restored.checkpoint.count?.seq).toBe(2)
    // 行声称的比给的日志长（日志被截短）：丢掉，只有从 0 读才能重来
    expect(() => runtime.restore({ count: { ver: 1, seq: 9, val: { notes: 9 } } }, log.slice(1), 1, {}, 0)).toThrow(/re-read from seq 0/)
    expect(runtime.restore({ count: { ver: 1, seq: 9, val: { notes: 9 } } }, log, 0, {}, 0).snapshot.values).toEqual({ count: 3 })
  })

  it('hydrates from a checkpoint and catches up what the supplied events missed', async () => {
    const { log, runtime, session, push } = harness([note(0), note(1)])
    runtime.register(counting)
    const checkpoint = { count: { ver: 1, seq: 0, val: { notes: 100, inherited: 0 } } }
    // 只给到 seq 1，日志已经到 2：之后的 session/event 不会再来，要补上
    const events = log.slice(0, 2)
    log.push(note(2))
    expect((await runtime.hydrate(session, checkpoint, events, 0)).values).toEqual({ count: 101 })
    expect(await runtime.stateOf(session, 'count')).toEqual({ notes: 102, inherited: 0 })
    await push(note(3))
    expect((await runtime.snapshot(session)).asOfSeq).toBe(3)
  })

  it('releases writers waiting on a fold that goes away', async () => {
    const { runtime, session } = harness([])
    runtime.register(counting)
    await runtime.snapshot(session)
    const settled = runtime.settled('s', 5)
    runtime.forget('s')
    await settled
  })
})

describe('foldToolHistory', () => {
  const tool = (name: string) => ({ name, description: name, parameters: {} })
  const header = (seq: number, tools: ReturnType<typeof tool>[], reason = 'initial') => ({ type: 'request/header', seq, time: 0, data: { header: { config: {}, tools }, reason } }) as unknown as SessionEvent
  const developer = (seq: number, headerSeq: number, content: unknown[]) => ({ type: 'developer/message', seq, time: 0, data: { headerSeq, message: { id: `m${seq}`, content } } }) as unknown as SessionEvent

  it('keeps the baseline and resolves additions against their header', () => {
    const history = foldToolHistory([
      header(0, [tool('a')]),
      header(1, [tool('a'), tool('b')], 'change'),
      developer(2, 1, [{ type: 'tool-addition', toolName: 'b' }]),
    ])
    expect(history).toEqual({ tools: [tool('a')], updates: [{ messageId: 'm2', additions: [tool('b')] }] })
  })

  it('falls back to the current list when headers have no matching updates', () => {
    expect(foldToolHistory([header(0, [tool('a')]), header(1, [tool('a'), tool('b')], 'change')])).toEqual({ tools: [tool('a'), tool('b')], updates: [] })
    expect(foldToolHistory([])).toEqual({ tools: [], updates: [] })
  })

  describe('a throwing reducer', () => {
    const counter = (key: string, bad?: string) => ({
      key, stateVersion: 1, init: () => 0,
      apply: (state: unknown, event: SessionEvent) => { if (event.type === bad) throw new Error('boom'); return (state as number) + 1 },
      wire: { viewSchema: { parse: (value: unknown) => value }, view: (state: unknown) => state },
    })

    it('does not hang settled(): the cursor advances and waiters are released', async () => {
      const { runtime, session, push } = harness([note(0)])
      runtime.register(counter('a', 'plugin:probe/bad'))
      await runtime.snapshot(session)
      await push({ ...note(1), type: 'plugin:probe/bad' })
      let done = false
      void runtime.settled('s', 1).then(() => { done = true })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(done).toBe(true)
    })

    it('breaks only the failing unit; the others keep one consistent count and reads of the bad one throw every time', async () => {
      const { runtime, session, push } = harness([note(0)])
      runtime.register(counter('a'))
      runtime.register(counter('b', 'plugin:probe/bad'))
      await runtime.snapshot(session).catch(() => {})
      await push({ ...note(1), type: 'plugin:probe/bad' })
      for (let i = 0; i < 3; i++) {
        expect(await runtime.stateOf(session, 'a')).toBe(2)
        await expect(runtime.stateOf(session, 'b')).rejects.toThrow('boom')
      }
      expect(await runtime.snapshot(session, ['a'])).toEqual({ asOfSeq: 1, values: { a: 2 } })
      await expect(runtime.snapshot(session)).rejects.toThrow('boom')
    })
  })
})

import { describe, expect, it } from 'vitest'
import { LlmError } from '@ftai/plugin-host-api'
import { downstream, freezeDeep, Iterations, type PullPort } from '../src/llm-stream.ts'

const finish = { type: 'finish', reason: { kind: 'stop' } }
const delta = (text: string) => ({ type: 'text-delta', index: 0, text })
const never = new AbortController().signal

describe('Iterations', () => {
  it('turns a thrown LlmError into a finish that keeps its failure; other errors still reject', async () => {
    const iterations = new Iterations()
    iterations.start(1, (async function* () {
      yield delta('a')
      throw new LlmError('slow down', 'RATE_LIMIT', { status: 429, providerRetryAfterMs: 1000 })
    })())
    const failed = { type: 'finish', reason: { kind: 'error', failure: { status: 429, providerRetryAfterMs: 1000, message: 'slow down', code: 'RATE_LIMIT' } } }
    const items: unknown[] = []
    for (let batch = await iterations.next(1); ; batch = await iterations.next(1)) {
      items.push(...batch.items)
      if (batch.done || items.length >= 2) break
    }
    expect(items).toEqual([delta('a'), failed])
    iterations.start(2, (async function* () {
      yield* []
      throw new Error('boom')
    })())
    await expect(iterations.next(2)).rejects.toThrow('boom')
  })

  it('advances only when asked: the slow side holds the fast side back', async () => {
    const iterations = new Iterations()
    let produced = 0
    // 一个等 IO 的来源：每条之间让出事件循环，一批只带一条
    iterations.start(1, (async function* () {
      for (;;) {
        produced += 1
        yield delta(String(produced))
        await new Promise((resolve) => { setTimeout(resolve, 5) })
      }
    })())
    expect(produced).toBe(0)
    expect(await iterations.next(1)).toEqual({ items: [delta('1')], done: false })
    expect(produced).toBe(1)
    await new Promise((resolve) => { setTimeout(resolve, 30) })
    // 没有人问，它就不往下走（这时只可能在给下一条的路上）
    expect(produced).toBeLessThanOrEqual(2)
    iterations.cancel(1)
  })

  it('batches what is ready in this turn of the event loop, in order, up to the limit', async () => {
    const iterations = new Iterations()
    iterations.start(1, (async function* () {
      for (let index = 0; index < 100; index += 1) yield delta(String(index))
    })())
    const first = await iterations.next(1)
    expect(first.done).toBe(false)
    expect(first.items).toHaveLength(64)
    expect(first.items[63]).toEqual(delta('63'))
    const second = await iterations.next(1)
    expect(second).toEqual({ items: Array.from({ length: 36 }, (_, index) => delta(String(index + 64))), done: true })
    await expect(iterations.next(1)).rejects.toMatchObject({ code: 'gone' })
  })

  it('hands over the batch before an error and reports the error next', async () => {
    const iterations = new Iterations()
    iterations.start(1, (async function* () {
      yield delta('kept')
      throw new Error('late')
    })())
    expect(await iterations.next(1)).toEqual({ items: [delta('kept')], done: false })
    await expect(iterations.next(1)).rejects.toThrow('late')
    await expect(iterations.next(1)).rejects.toMatchObject({ code: 'gone' })
  })

  it('ends at the finish chunk and lets the rest of the listener run', async () => {
    const iterations = new Iterations()
    let after = false
    iterations.start(1, (async function* () {
      yield delta('a')
      yield finish
      yield delta('after finish')
      after = true
    })())
    expect(await iterations.next(1)).toEqual({ items: [delta('a'), finish], done: true })
    await new Promise((resolve) => { setImmediate(resolve) })
    expect(after).toBe(true)
  })

  it('closes the iterator when the host cancels', async () => {
    const iterations = new Iterations()
    let closed = false
    iterations.start(1, (async function* () {
      try {
        yield delta('a')
        yield delta('b')
      } finally {
        closed = true
      }
    })())
    await iterations.next(1)
    iterations.cancel(1)
    await new Promise((resolve) => { setImmediate(resolve) })
    expect(closed).toBe(true)
    await expect(iterations.next(1)).rejects.toMatchObject({ code: 'gone' })
  })

  it('refuses a listener that does not return an AsyncIterable', () => {
    expect(() => { new Iterations().start(1, 42) }).toThrow('AsyncIterable')
    expect(() => { new Iterations().start(2, [delta('a')]) }).toThrow('AsyncIterable')
  })

  it('runs every step in the given context', async () => {
    const iterations = new Iterations()
    let steps = 0
    iterations.start(1, (async function* () { yield finish })(), (step) => {
      steps += 1
      return step()
    })
    await iterations.next(1)
    expect(steps).toBeGreaterThanOrEqual(2)
  })
})

/** 假宿主：`next.pull` 按顺序给出批，记下请求与通知。 */
function fakePort(batches: unknown[]) {
  const requests: unknown[][] = []
  const notices: unknown[][] = []
  const port: PullPort = {
    request: async (method, params) => {
      requests.push([method, params])
      return batches.shift()
    },
    notify: (method, params) => { notices.push([method, params]) },
  }
  return { port, requests, notices }
}

describe('downstream', () => {
  it('starts on the first iteration and pulls batch by batch', async () => {
    const { port, requests, notices } = fakePort([{ items: [1, 2], done: false }, { items: [3], done: true }])
    const stream = downstream(port, 7, 9, never)
    expect(requests).toEqual([])
    const seen: unknown[] = []
    for await (const item of stream) seen.push(item)
    expect(seen).toEqual([1, 2, 3])
    expect(requests).toEqual([['next.pull', { chain: 7, downstream: 9 }], ['next.pull', { chain: 7, downstream: 9 }]])
    expect(notices).toEqual([])
  })

  it('tells the host to drop it when the listener stops reading', async () => {
    const { port, notices } = fakePort([{ items: [1, 2], done: false }])
    for await (const _ of downstream(port, 7, 9, never)) break
    expect(notices).toEqual([['next.close', { chain: 7, downstream: 9 }]])
  })

  it('stops waiting when the call is cancelled', async () => {
    const notices: unknown[][] = []
    const port: PullPort = { request: () => new Promise(() => {}), notify: (method, params) => { notices.push([method, params]) } }
    const controller = new AbortController()
    const reading = downstream(port, 7, 9, controller.signal).next()
    controller.abort(new Error('stopped'))
    await expect(reading).rejects.toThrow('stopped')
    expect(notices).toEqual([['next.close', { chain: 7, downstream: 9 }]])
  })
})

describe('freezeDeep', () => {
  it('freezes the request but keeps the signal usable', () => {
    const controller = new AbortController()
    const options = freezeDeep({ provider: 'p', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, controller.signal)
    expect(() => { (options as { provider: string }).provider = 'x' }).toThrow(TypeError)
    expect(() => { (options.messages[0] as { role: string }).role = 'x' }).toThrow(TypeError)
    expect(options.signal).toBe(controller.signal)
    expect(Object.isFrozen(controller.signal)).toBe(false)
  })
})

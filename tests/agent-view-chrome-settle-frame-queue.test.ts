/**
 * 画中画 Chrome 这一路的「稍后补一帧」，直接测补截排队 `createChromePreviewQueue`。
 *
 * 约定：`request(sessionId, tabId)` 立刻排一张，同时重新开始计时，`CHROME_PREVIEW_SETTLE_MS` 毫秒后再排一张；
 * 同一标签上的新请求让旧的计时作废。到点的那张就是一次普通请求，照样受现有规则约束：同一标签串行、
 * 只留最新一个请求、动作在途时不补截。`cancel(tabId)` 作废这个标签排着的补截，以及还在计时的那一张。
 *
 * 时间用假定时器（只替换 setTimeout / clearTimeout），补截与动作的完成时机由测试手动控制。
 * 「到点之前没有补」推进到 CHROME_PREVIEW_SETTLE_MS - 1 再断言，「到点补了」推进到 CHROME_PREVIEW_SETTLE_MS 再断言。
 * 断言前先做一次屏障：给一个新标签请求补截、等它开始。推进假定时器时已经让出过宏任务，到点触发的补截若会开始也已经开始；
 * 屏障在这之后才发出，而不同标签互不阻塞，等它开始时，被测标签该开始的补截都已开始，不该开始的也早该露出来了。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHROME_PREVIEW_SETTLE_MS, createChromePreviewQueue } from '@/lib/agent-view/chrome-preview-queue'

/** 等待期间的某一刻（早于到点）：用来在计时途中插入别的事。 */
const MIDWAY = Math.floor(CHROME_PREVIEW_SETTLE_MS / 2)

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void }
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 推进假定时器，期间让出宏任务，到点触发的补截链条随之跑完。 */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** 一个排队实例和它的观测：capture 被调用就记一条 `capture:<标签>:<会话>`，完成时机由测试决定。 */
function harness() {
  const events: string[] = []
  const waiters = new Set<() => void>()
  const open = new Map<string, Deferred<void>[]>()
  const record = (event: string) => { events.push(event); for (const wake of [...waiters]) wake() }
  const queue = createChromePreviewQueue((job) => {
    const done = deferred()
    const list = open.get(job.tabId) ?? []
    list.push(done)
    open.set(job.tabId, list)
    record(`capture:${job.tabId}:${job.sessionId}`)
    return done.promise
  })
  /** 等到记录满足条件（事件驱动，不轮询）。 */
  const until = (predicate: (events: readonly string[]) => boolean) => new Promise<void>((resolve) => {
    const check = () => { if (predicate(events)) { waiters.delete(check); resolve() } }
    waiters.add(check)
    check()
  })
  /** 这个标签开始过的补截，按开始先后，取各自请求带的会话编号。 */
  const captures = (tabId: string) => events.filter(event => event.startsWith(`capture:${tabId}:`)).map(event => event.slice(`capture:${tabId}:`.length))
  /** 让这个标签最早一个还没完成的补截完成。 */
  const settleCapture = (tabId: string) => {
    const next = open.get(tabId)?.shift()
    if (!next) throw new Error(`标签 ${tabId} 没有在途的补截`)
    next.resolve()
  }
  let barriers = 0
  /** 屏障：给一个新标签请求补截，等它开始。 */
  const barrier = async () => {
    const tabId = `barrier-${++barriers}`
    queue.request('barrier', tabId)
    await until(list => list.includes(`capture:${tabId}:barrier`))
  }
  return { queue, until, captures, settleCapture, barrier }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('场景 1：会改页面的动作之后，立刻补一张，过 CHROME_PREVIEW_SETTLE_MS 再补一张', () => {
  it('动作做完请求补截：立刻补一张；到点之前不再补；到点再补一张、带的还是这个会话；之后不再接着补', async () => {
    const q = harness()
    await q.queue.run('t1', async () => '点击的结果')
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)
    expect(q.captures('t1'), '请求后立刻补一张').toEqual(['s1'])
    q.settleCapture('t1')

    await advance(CHROME_PREVIEW_SETTLE_MS - 1)
    await q.barrier()
    expect(q.captures('t1'), '到点之前不补').toEqual(['s1'])

    await advance(1)
    await q.barrier()
    expect(q.captures('t1'), '到点补一张，带发出请求的那个会话').toEqual(['s1', 's1'])

    // 到点的那张只是一次普通补截，不再开始新的计时
    q.settleCapture('t1')
    await advance(CHROME_PREVIEW_SETTLE_MS)
    await q.barrier()
    expect(q.captures('t1'), '稍后那张补完之后不再接着补').toEqual(['s1', 's1'])
  })
})

describe('场景 2：等待期间同一标签又做了会改页面的动作 → 以新动作为准', () => {
  it('前一个动作的稍后补帧作废；新动作立刻补一张，再过 CHROME_PREVIEW_SETTLE_MS 补一张，带新动作的会话', async () => {
    const q = harness()
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)
    q.settleCapture('t1')

    await advance(MIDWAY)
    await q.queue.run('t1', async () => '第二个动作的结果')
    q.queue.request('s2', 't1')
    await q.until(() => q.captures('t1').length > 1)
    expect(q.captures('t1'), '新动作立刻补一张').toEqual(['s1', 's2'])
    q.settleCapture('t1')

    // 到了前一个动作的点
    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY)
    await q.barrier()
    expect(q.captures('t1'), '前一个动作的稍后补帧已作废').toEqual(['s1', 's2'])

    // 新动作之后 CHROME_PREVIEW_SETTLE_MS - 1
    await advance(MIDWAY - 1)
    await q.barrier()
    expect(q.captures('t1'), '新动作的点还没到').toEqual(['s1', 's2'])

    await advance(1)
    await q.barrier()
    expect(q.captures('t1'), '到新动作的点补一张，带新动作的会话').toEqual(['s1', 's2', 's2'])
  })
})

describe('场景 4：到点的那张照常受同一标签串行的约束', () => {
  it('到点时这个标签上正有模型动作在跑：到点不补；动作做完后才补，动作照样拿到自己的结果', async () => {
    const q = harness()
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)
    q.settleCapture('t1')

    await advance(MIDWAY)
    const action = deferred<string>()
    const ran = q.queue.run('t1', () => action.promise)
    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY)
    await q.barrier()
    expect(q.captures('t1'), '动作还在跑，到点也不补').toEqual(['s1'])

    action.resolve('动作的结果')
    await expect(ran).resolves.toBe('动作的结果')
    await q.barrier()
    expect(q.captures('t1'), '动作做完后补上到点的那一张').toEqual(['s1', 's1'])
  })

  it('到点时上一张补截还在途：不同时补两张，等它做完再补', async () => {
    const q = harness()
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)

    await advance(CHROME_PREVIEW_SETTLE_MS)
    await q.barrier()
    expect(q.captures('t1'), '上一张还在途，到点的那张先排着').toEqual(['s1'])

    q.settleCapture('t1')
    // 「补上了」是正向事件，等它出现；屏障只用来判断「没发生」（上一张收尾后要多走几步微任务才开始下一张）
    await q.until(() => q.captures('t1').length >= 2)
    expect(q.captures('t1'), '上一张做完后补上到点的那一张').toEqual(['s1', 's1'])
  })
})

describe('场景 6：两个标签各自做了动作 → 各自的稍后补帧互不影响', () => {
  it('两个标签先后请求：各在自己的请求之后到点补，带各自的会话；后请求的标签不让先请求的重新计时', async () => {
    const q = harness()
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)
    q.settleCapture('t1')

    await advance(MIDWAY)
    q.queue.request('s2', 't2')
    await q.until(() => q.captures('t2').length > 0)
    q.settleCapture('t2')

    // t1 的点前一刻
    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY - 1)
    await q.barrier()
    expect([q.captures('t1'), q.captures('t2')]).toEqual([['s1'], ['s2']])

    // t1 的点
    await advance(1)
    await q.barrier()
    expect([q.captures('t1'), q.captures('t2')], 't1 到点补，t2 还没到').toEqual([['s1', 's1'], ['s2']])
    q.settleCapture('t1')

    // t2 的点前一刻
    await advance(MIDWAY - 1)
    await q.barrier()
    expect(q.captures('t2')).toEqual(['s2'])

    // t2 的点
    await advance(1)
    await q.barrier()
    expect([q.captures('t1'), q.captures('t2')], 't2 到点补，t1 不再多补').toEqual([['s1', 's1'], ['s2', 's2']])
  })
})

describe('cancel：作废这个标签排着的补截和还在计时的那一张', () => {
  it('补截在途、计时未到时作废：在途的那张做完后不再补，到点也不补；别的标签照常到点补', async () => {
    const q = harness()
    q.queue.request('s1', 't1')
    q.queue.request('s2', 't2')
    await q.until(() => q.captures('t1').length > 0 && q.captures('t2').length > 0)
    q.settleCapture('t2')

    q.queue.cancel('t1')
    q.settleCapture('t1')
    await advance(CHROME_PREVIEW_SETTLE_MS)
    await q.barrier()

    expect(q.captures('t1'), '作废的标签到点不补').toEqual(['s1'])
    expect(q.captures('t2'), '别的标签照常到点补').toEqual(['s2', 's2'])
  })

  it('模型动作在途时排着的补截与计时一并作废：动作做完不补，到点也不补，动作照样拿到自己的结果', async () => {
    const q = harness()
    const action = deferred<string>()
    const ran = q.queue.run('t1', () => action.promise)
    q.queue.request('s1', 't1')

    q.queue.cancel('t1')
    action.resolve('动作的结果')
    await expect(ran).resolves.toBe('动作的结果')
    await q.barrier()
    expect(q.captures('t1'), '排着的补截已作废').toEqual([])

    await advance(CHROME_PREVIEW_SETTLE_MS)
    await q.barrier()
    expect(q.captures('t1'), '计时已作废，到点也不补').toEqual([])
  })

  it('作废之后同一标签的新请求照常：立刻补一张，到点再补一张', async () => {
    const q = harness()
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)
    q.settleCapture('t1')
    q.queue.cancel('t1')

    q.queue.request('s2', 't1')
    await q.until(() => q.captures('t1').length > 1)
    expect(q.captures('t1')).toEqual(['s1', 's2'])
    q.settleCapture('t1')

    await advance(CHROME_PREVIEW_SETTLE_MS - 1)
    await q.barrier()
    expect(q.captures('t1'), '到点之前不补').toEqual(['s1', 's2'])

    await advance(1)
    await q.barrier()
    expect(q.captures('t1'), '新请求到点补一张').toEqual(['s1', 's2', 's2'])
  })
})

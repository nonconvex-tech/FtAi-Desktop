/**
 * 画中画的补截与模型动作撞在同一个 Chrome 标签上。
 *
 * 直接测补截排队 `createChromePreviewQueue`：按标签串行——动作在途时不补截，补截在途时同一标签的动作等它做完，
 * 同一标签多次请求只补最新的一张，有动作在等时排着的补截让给动作；不同标签互不阻塞。
 *
 * 完成时机全部手动控制（动作与补截都返回测试手里的 Promise），不 sleep。
 * 「某件事没有发生」要有一个时刻作比较：用另一个标签的补截开始作屏障——它在被测请求之后才发出，
 * 而不同标签互不阻塞，等它开始时，排队若会错误地开始被测标签的补截，也早该开始了。
 */
import { describe, expect, it } from 'vitest'
import { createChromePreviewQueue } from '@/lib/agent-view/chrome-preview-queue'

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void }
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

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
  /** 让这个标签最早一个还没完成的补截完成（或失败）。 */
  const settleCapture = (tabId: string, error?: Error) => {
    const next = open.get(tabId)?.shift()
    if (!next) throw new Error(`标签 ${tabId} 没有在途的补截`)
    if (error) next.reject(error)
    else next.resolve()
  }
  let barriers = 0
  /** 屏障：给一个新标签请求补截，等它开始。 */
  const barrier = async () => {
    const tabId = `barrier-${++barriers}`
    queue.request('barrier', tabId)
    await until(list => list.includes(`capture:${tabId}:barrier`))
  }
  return { queue, events, record, until, captures, settleCapture, barrier }
}

describe('补截排队：同一标签上补截与模型动作不同时进行', () => {
  it('模型动作在途时请求的补截，要等动作做完才开始', async () => {
    const q = harness()
    const action = deferred<string>()
    const ran = q.queue.run('t1', () => action.promise)
    q.queue.request('s1', 't1')

    await q.barrier()
    expect(q.captures('t1'), '动作还在途，不能补截').toEqual([])

    action.resolve('动作的结果')
    await expect(ran).resolves.toBe('动作的结果')
    await q.until(() => q.captures('t1').length > 0)
    expect(q.captures('t1')).toEqual(['s1'])
  })

  it('补截在途时，同一标签的模型动作要等补截做完才开始', async () => {
    const q = harness()
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)

    const ran = q.queue.run('t1', async () => { q.record('action:t1'); return 1 })
    await q.barrier()
    expect(q.events, '补截还在途，动作不能开始').not.toContain('action:t1')

    q.settleCapture('t1')
    await expect(ran).resolves.toBe(1)
    expect(q.events).toContain('action:t1')
  })

  it('动作在途期间连续请求三次，只补一次，补的是最新那次', async () => {
    const q = harness()
    const action = deferred()
    const ran = q.queue.run('t1', () => action.promise)
    q.queue.request('s-1', 't1')
    q.queue.request('s-2', 't1')
    q.queue.request('s-3', 't1')

    action.resolve()
    await ran
    await q.until(() => q.captures('t1').length > 0)
    expect(q.captures('t1'), '第一张补截就该是最新的请求').toEqual(['s-3'])

    q.settleCapture('t1')
    await q.barrier()
    expect(q.captures('t1'), '旧请求不再补').toEqual(['s-3'])
  })

  it('有动作在等时，排着的补截让给动作；动作做完再按最新请求补', async () => {
    const q = harness()
    q.queue.request('s-1', 't1')
    await q.until(() => q.captures('t1').length > 0)
    // 第一张补截在途时：又来一个补截请求（排着），又来一个模型动作（等着）
    q.queue.request('s-2', 't1')
    const action = deferred<string>()
    const ran = q.queue.run('t1', async () => { q.record('action:t1'); return await action.promise })

    q.settleCapture('t1')
    await q.until(events => events.includes('action:t1') || q.captures('t1').length > 1)
    expect(q.captures('t1'), '排着的补截要让给等着的动作').toEqual(['s-1'])
    expect(q.events).toContain('action:t1')

    await q.barrier()
    expect(q.captures('t1'), '动作在途，排着的补截不能开始').toEqual(['s-1'])

    action.resolve('ok')
    await expect(ran).resolves.toBe('ok')
    await q.until(() => q.captures('t1').length > 1)
    expect(q.captures('t1')).toEqual(['s-1', 's-2'])
  })
})

describe('补截排队：不同标签互不阻塞', () => {
  it('一个标签的动作在途时，另一个标签照常补截；一个标签的补截在途时，另一个标签的动作照常执行', async () => {
    const q = harness()
    const stuck = deferred()
    void q.queue.run('t1', () => stuck.promise)
    q.queue.request('s1', 't2')
    await q.until(() => q.captures('t2').length > 0)

    // t2 的补截一直在途
    await expect(q.queue.run('t3', async () => 't3 的结果')).resolves.toBe('t3 的结果')
    q.queue.request('s1', 't4')
    await q.until(() => q.captures('t4').length > 0)
    await expect(q.queue.run('t5', async () => 't5 的结果')).resolves.toBe('t5 的结果')
  })
})

describe('补截排队：run 原样交回动作的结果与异常', () => {
  it('交回动作自己的结果（同一个对象）与异常（同一个错误）；动作失败后这个标签不被锁住', async () => {
    const q = harness()
    const value = { selected: '北京' }
    await expect(q.queue.run('t1', async () => value)).resolves.toBe(value)

    const failure = new Error('动作失败')
    await expect(q.queue.run('t1', async () => { throw failure })).rejects.toBe(failure)

    await expect(q.queue.run('t1', async () => '下一个动作')).resolves.toBe('下一个动作')
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)
    expect(q.captures('t1')).toEqual(['s1'])
  })

  it('补截失败后，同一标签之后的动作照常执行', async () => {
    const q = harness()
    q.queue.request('s1', 't1')
    await q.until(() => q.captures('t1').length > 0)

    q.settleCapture('t1', new Error('补截失败'))
    await expect(q.queue.run('t1', async () => '动作的结果')).resolves.toBe('动作的结果')
  })
})

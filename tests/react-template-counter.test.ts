import { expect, it, vi } from 'vitest'
import { createCounter } from '../packages/plugin-sdk/template/src/client/counter'

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

it('模板状态快照稳定，迟到水合不覆盖用户编辑，退订与撤销后不再通知', async () => {
  const read = deferred<unknown>(), saved = { get: vi.fn(() => read.promise), set: vi.fn(async () => {}) }
  const invalidate = vi.fn(), counter = createCounter(saved, invalidate), changed = vi.fn()
  expect(counter.getSnapshot()).toBe(counter.getSnapshot())
  const stop = counter.start(), unsubscribe = counter.subscribe(changed)
  counter.increment(); read.resolve(50); await flush()
  expect(counter.getSnapshot()).toEqual({ count: 1, failed: false })
  expect(saved.set).toHaveBeenCalledWith('count', 1)
  expect(changed).toHaveBeenCalledTimes(1)
  unsubscribe(); counter.increment(); await flush(); expect(changed).toHaveBeenCalledTimes(1)
  stop(); counter.dispose(); const final = counter.getSnapshot(); counter.increment()
  counter.subscribe(changed); expect(counter.getSnapshot()).toBe(final)
  expect(invalidate).toHaveBeenCalledTimes(2)
})

it('保存串行，旧失败不覆盖较新操作，当前失败显示后仍可显式重试', async () => {
  const first = deferred<void>(), second = deferred<void>()
  const saved = { get: vi.fn(async () => 0), set: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue(undefined) }
  const counter = createCounter(saved, vi.fn())
  counter.increment(); counter.increment(); await flush(); expect(saved.set).toHaveBeenCalledTimes(1)
  first.reject(new Error('old')); await flush()
  expect(counter.getSnapshot()).toEqual({ count: 2, failed: false })
  expect(saved.set).toHaveBeenCalledTimes(2)
  second.reject(new Error('current')); await flush(); expect(counter.getSnapshot().failed).toBe(true)
  counter.increment(); await flush(); expect(counter.getSnapshot()).toEqual({ count: 3, failed: false })
  counter.dispose()
})

it('撤销不取消已发出的保存，跳过排队写入，不影响新一代实例', async () => {
  const write = deferred<void>(), read = deferred<unknown>()
  const saved = { get: vi.fn(() => read.promise), set: vi.fn(() => write.promise) }, invalidate = vi.fn()
  const old = createCounter(saved, invalidate); old.start(); old.increment(); old.increment(); await flush()
  old.dispose(); const final = old.getSnapshot(); const calls = invalidate.mock.calls.length
  const current = createCounter({ get: async () => 7, set: async () => {} }, vi.fn()); current.start()
  write.reject(new Error('late')); read.resolve(200); await flush()
  expect(saved.set).toHaveBeenCalledTimes(1)
  expect(old.getSnapshot()).toBe(final); expect(invalidate).toHaveBeenCalledTimes(calls)
  expect(current.getSnapshot()).toEqual({ count: 7, failed: false }); current.dispose()
})

it('启动钩子清理后丢弃未完成读取，快照不被迟到结果替换', async () => {
  const read = deferred<unknown>(), counter = createCounter({ get: () => read.promise, set: async () => {} }, vi.fn())
  const initial = counter.getSnapshot(), stop = counter.start(); stop(); read.resolve(80); await flush()
  expect(counter.getSnapshot()).toBe(initial); counter.dispose()
})

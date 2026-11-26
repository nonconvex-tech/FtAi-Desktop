import { expect, it, vi } from 'vitest'
import { createGreeting } from '../packages/plugin-sdk/template/src/client/remote'

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

it('正式模板 remote 单次提交、稳定快照，失败可由用户显式重试', async () => {
  const state = createGreeting(), request = deferred<{ name: string; count: number }>()
  const call = vi.fn().mockReturnValueOnce(request.promise).mockResolvedValue({ name: 'second', count: 2 })
  const unbind = state.bind(call), changed = vi.fn(), unsubscribe = state.subscribe(changed)
  const initial = state.getSnapshot(); expect(initial).toBe(state.getSnapshot())
  const first = state.greet('first')
  expect(state.getSnapshot().pending).toBe(true)
  expect(await state.greet('duplicate')).toBe(false); expect(call).toHaveBeenCalledTimes(1)
  request.reject(new Error('offline')); expect(await first).toBe(false)
  expect(state.getSnapshot()).toMatchObject({ pending: false, failed: true })
  expect(await state.greet('second')).toBe(true)
  expect(state.getSnapshot().result).toEqual({ name: 'second', count: 2 })
  expect(changed).toHaveBeenCalledTimes(4)
  unsubscribe(); unbind(); expect(changed).toHaveBeenCalledTimes(4)
  expect(await state.greet('detached')).toBe(false); state.dispose()
})

it('旧端口的迟到结果与清理均不能覆盖接手方，撤销后拒绝新调用', async () => {
  const state = createGreeting(), old = deferred<{ name: string; count: number }>()
  const detachOld = state.bind(() => old.promise), first = state.greet('old')
  const next = vi.fn(async () => ({ name: 'new', count: 3 })), detachNew = state.bind(next)
  detachOld(); expect(state.getSnapshot().ready).toBe(true)
  expect(await state.greet('new')).toBe(true)
  const snapshot = state.getSnapshot(); old.resolve({ name: 'old', count: 1 }); expect(await first).toBe(false)
  expect(state.getSnapshot()).toBe(snapshot)
  const changed = vi.fn(); state.subscribe(changed); state.dispose(); detachNew()
  expect(await state.greet('after')).toBe(false)
  expect(state.getSnapshot()).toBe(snapshot); expect(changed).not.toHaveBeenCalled()
})

import { expect, it, vi } from 'vitest'
import { createGreeting } from '../packages/plugin-sdk/template/src/client/remote'

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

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

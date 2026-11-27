import { expect, it, vi } from 'vitest'
import { createBrowserTools, type BrowserToolExecutor } from '@/stores/react/browser-tools'
import { applicationFixture, browserCall, deferred } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const flush = async () => { await Promise.resolve(); await Promise.resolve() }
const outcome = { kind: 'tabs' as const, tabs: [] }

it('没有执行器时明确交回失败，不把桥已订阅伪装成浏览器可执行', async () => {
  const f = applicationFixture()
  const bridge = createBrowserTools(f.services.browser)
  bridge.connect()
  f.events.call.emit(browserCall('missing'))
  await flush()
  expect(bridge.store.getState()).toEqual({ executorReady: false, running: 0 })
  expect(f.services.browser.complete).toHaveBeenCalledWith('missing', { kind: 'error', source: 'tool', code: 'unavailable' })
  bridge.dispose()
})

it.each(['cancel', 'reset', 'turnEnd', 'dispose'] as const)('%s 取消执行中的调用，迟到结果不再回传', async reason => {
  const f = applicationFixture()
  const bridge = createBrowserTools(f.services.browser)
  const pending = deferred<typeof outcome>()
  let signal: AbortSignal | undefined
  const executor = {
    execute: vi.fn((_frame, nextSignal) => { signal = nextSignal; return pending.promise }),
    finishTurn: vi.fn(), reset: vi.fn(),
  } satisfies BrowserToolExecutor
  bridge.attach(executor)
  bridge.connect()
  f.events.call.emit(browserCall('a'))
  expect(bridge.store.getState().running).toBe(1)
  if (reason === 'cancel') f.events.cancel.emit('a')
  else if (reason === 'reset') f.events.reset.emit()
  else if (reason === 'turnEnd') f.events.turnEnd.emit('s1', 1, true)
  else bridge.dispose()
  expect(signal?.aborted).toBe(true)
  pending.resolve(outcome)
  await flush()
  expect(f.services.browser.complete).not.toHaveBeenCalled()
  expect(bridge.store.getState().running).toBe(0)
  if (reason === 'turnEnd') expect(executor.finishTurn).toHaveBeenCalledWith('s1', 's1:1', true)
  bridge.dispose()
  expect([f.events.call, f.events.cancel, f.events.reset, f.events.turnEnd].every(event => event.handlers.size === 0)).toBe(true)
})

it('一个会话的轮末不取消其他会话；同 id 的重复推送不重复执行', async () => {
  const f = applicationFixture()
  const bridge = createBrowserTools(f.services.browser)
  const pending = deferred<typeof outcome>()
  const execute = vi.fn(async () => pending.promise)
  bridge.attach({ execute, finishTurn: vi.fn(), reset: vi.fn() })
  bridge.connect()
  f.events.call.emit(browserCall('a', 's1'))
  f.events.call.emit(browserCall('b', 's2'))
  f.events.call.emit(browserCall('b', 's2'))
  expect(execute).toHaveBeenCalledTimes(2)
  f.events.turnEnd.emit('s1', 1, true)
  pending.resolve(outcome)
  await flush()
  await flush()
  expect(f.services.browser.complete).toHaveBeenCalledExactlyOnceWith('b', outcome)
  bridge.dispose()
})

it('执行器换代先取消旧调用；同一对象重挂时旧撤销不能释放新一代', async () => {
  const f = applicationFixture()
  const bridge = createBrowserTools(f.services.browser)
  const pending = deferred<typeof outcome>()
  const executor = { execute: vi.fn(() => pending.promise), finishTurn: vi.fn(), reset: vi.fn() }
  const detachOld = bridge.attach(executor)
  bridge.connect()
  f.events.call.emit(browserCall('a'))
  const detachNew = bridge.attach(executor)
  detachOld()
  expect(bridge.store.getState().executorReady).toBe(true)
  pending.resolve(outcome)
  await flush()
  expect(f.services.browser.complete).not.toHaveBeenCalled()
  detachNew()
  expect(bridge.store.getState().executorReady).toBe(false)
  bridge.dispose()
})

it('卸载后才准备好的执行器立即清理，不重新开放桥', () => {
  const f = applicationFixture()
  const bridge = createBrowserTools(f.services.browser)
  bridge.dispose()
  const executor = { execute: vi.fn(async () => outcome), finishTurn: vi.fn(), reset: vi.fn() }
  bridge.attach(executor)()
  expect(executor.reset).toHaveBeenCalledTimes(1)
  expect(bridge.store.getState()).toEqual({ executorReady: false, running: 0 })
})

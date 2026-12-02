import { expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createLifetime } from '@/lib/lifetime'
import { applicationFixture, approval, deferred } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

it('启动中卸载立即结束等待，迟到请求结果与服务回调不能改状态或继续订阅', async () => {
  const f = applicationFixture()
  const custom = deferred<never[]>()
  f.services.provider.listCustomProviders.mockReturnValue(custom.promise)
  const app = createApplication(f.services)
  app.dispose()
  await app.ready
  const identity = app.identity.getState()
  const catalogs = app.catalogs.getState()
  custom.resolve([])
  f.events.account.stale[0]?.({ user: null, internal: true, signIn: null, modelsFailure: null })
  f.events.interaction.stale[0]?.(approval('late'))
  await Promise.resolve()
  await Promise.resolve()
  expect(app.store.getState().phase).toBe('disposed')
  expect(app.identity.getState()).toBe(identity)
  expect(app.catalogs.getState()).toBe(catalogs)
  expect(app.interactions.store.getState().requests).toEqual([])
  expect(f.events.sessions.subscribe).not.toHaveBeenCalled()
  expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
})

it('非关键自建 Provider 读取失败保留诊断，基础模型目录仍可就绪', async () => {
  const f = applicationFixture()
  const error = new Error('custom unavailable')
  f.services.provider.listCustomProviders.mockRejectedValueOnce(error)
  const app = createApplication(f.services)
  await app.ready
  expect(app.store.getState().phase).toBe('ready')
  expect(app.identity.getState().customProvidersError).toBe(error)
  app.dispose()
})

it('就绪后的渲染故障也通过应用入口完整清理，不等待手动卸载', async () => {
  const f = applicationFixture()
  const app = createApplication(f.services)
  await app.ready
  const error = new Error('component failed')
  app.fail(error)
  expect(app.store.getState()).toEqual({ phase: 'failed', error })
  expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
  app.dispose()
})

it('清理反序执行，单项失败不阻断其余资源，销毁后获得的异步资源立即清理', () => {
  const error = new Error('cleanup')
  const errors = vi.fn()
  const trace: number[] = []
  const lifetime = createLifetime(errors)
  lifetime.add(() => { trace.push(1) })
  lifetime.add(() => { trace.push(2); throw error })
  lifetime.add(() => { trace.push(3) })
  lifetime.dispose()
  lifetime.dispose()
  lifetime.add(() => { trace.push(4) })
  expect(trace).toEqual([3, 2, 1, 4])
  expect(errors).toHaveBeenCalledExactlyOnceWith(error)
  expect(lifetime.signal.aborted).toBe(true)
})

import { expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createLifetime } from '@/lib/lifetime'
import { applicationFixture, approval, deferred } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

it('同步安装交互和浏览器桥，身份/项目首帧到齐之后才跟随会话', async () => {
  const f = applicationFixture()
  const projects = f.events.projects
  projects.subscribe.mockImplementationOnce(handler => { projects.handlers.add(handler); return () => projects.handlers.delete(handler) })
  const app = createApplication(f.services)
  expect(f.trace.slice(0, 6)).toEqual(['+interaction', '+resolved', '+call', '+cancel', '+turnEnd', '+reset'])
  expect(f.services.provider.listCustomProviders).toHaveBeenCalledTimes(1)
  f.events.interaction.emit(approval('before-ready'))
  expect(app.interactions.store.getState().requests).toHaveLength(1)
  await Promise.resolve()
  expect(app.store.getState().phase).toBe('starting')
  expect(f.events.sessions.subscribe).not.toHaveBeenCalled()
  projects.emit({ ready: false, projects: [] })
  await Promise.resolve()
  expect(f.events.sessions.subscribe).not.toHaveBeenCalled()
  projects.emit({ ready: true, projects: [] })
  await app.ready
  expect(app.store.getState().phase).toBe('ready')
  expect(app.browserTools.store.getState().executorReady).toBe(false)
  const catalogs = app.catalogs.getState()
  f.events.models.emit({ providers: [], defaultSelection: { providerName: 'new', model: 'new' } })
  expect(app.catalogs.getState()).toBe(catalogs)
  app.dispose()
  app.dispose()
  expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
  expect(Object.values(f.events).flatMap(event => event.stops).every(stop => stop.mock.calls.length === 1)).toBe(true)
})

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

it.each(['interaction', 'resolved', 'call', 'cancel', 'turnEnd', 'reset', 'running', 'theme', 'notificationClick', 'settings', 'newChat', 'folder', 'command', 'zoomIn', 'zoomOut', 'zoomReset', 'models', 'account', 'projects', 'sessions'] as const)(
  '%s 注册失败后撤销已获得的全部资源', async name => {
    const f = applicationFixture()
    const error = new Error(name)
    f.events[name].subscribe.mockImplementationOnce(() => { throw error })
    const app = createApplication(f.services)
    await app.ready
    expect(app.store.getState()).toEqual({ phase: 'failed', error })
    expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
    expect(Object.values(f.events).flatMap(event => event.stops).every(stop => stop.mock.calls.length === 1)).toBe(true)
    app.dispose()
  },
)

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

it('十次重挂各自只请求一次，实例之间没有状态和订阅残留', async () => {
  const f = applicationFixture()
  for (let i = 0; i < 10; i++) {
    const app = createApplication(f.services)
    await app.ready
    expect(Object.values(f.events).every(event => event.handlers.size === 1)).toBe(true)
    expect(app.interactions.store.getState().requests).toEqual([])
    f.events.interaction.emit(approval(String(i)))
    app.dispose()
    expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
  }
  expect(f.services.provider.listCustomProviders).toHaveBeenCalledTimes(10)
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

// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import type { ChatStreamOptions } from '@/services/chat.service'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
beforeEach(() => { vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))) })
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); document.body.innerHTML = ''; vi.unstubAllGlobals() })
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }

function fixture() {
  const f = applicationFixture()
  f.events.sessions.subscribe.mockImplementation(handler => {
    f.events.sessions.handlers.add(handler)
    handler({ ready: true, sessions: [hostSession('a')], sideChats: [] })
    return () => { f.events.sessions.handlers.delete(handler) }
  })
  const streams: ChatStreamOptions[] = []
  f.services.chat.followSession.mockImplementation(async function* (_id, options = {}) {
    streams.push(options)
    yield { type: 'turn-started', turnId: 'a:1', operation: 'turn' }
    // 模拟宿主仍在运行、next 挂起；只能用独立 detach 退出，不能把清理变成停止宿主。
    await new Promise<void>(resolve => options.detach?.addEventListener('abort', () => resolve(), { once: true }))
  })
  const layer = document.createElement('div')
  document.body.append(layer)
  return { ...f, layer, streams }
}

it('执行器先就绪时等待基础目录，补跟早到的运行通知且撤执行器只解绑', async () => {
  const f = fixture(), providers = deferred<never[]>()
  f.services.provider.listCustomProviders.mockReturnValue(providers.promise)
  const app = createApplication(f.services)
  cleanup.push(() => app.dispose())
  app.browserRuntime.setLayer(f.layer)
  f.events.running.emit('a')
  await flush()
  expect(app.store.getState().phase).toBe('starting')
  expect(app.browserTools.store.getState().executorReady).toBe(true)
  expect(app.chat.store.getState().followingEnabled).toBe(false)
  expect(f.services.chat.followSession).not.toHaveBeenCalled()
  providers.resolve([])
  await app.ready
  await flush()
  expect(app.chat.store.getState().followingEnabled).toBe(true)
  expect(f.services.chat.followSession).toHaveBeenCalledTimes(1)
  expect(f.streams[0].stop?.aborted).toBe(false)
  f.events.running.emit('a')
  await flush()
  expect(f.services.chat.followSession).toHaveBeenCalledTimes(1)
  app.browserRuntime.dispose()
  await flush()
  expect(app.chat.store.getState().followingEnabled).toBe(false)
  expect(f.streams[0].detach?.aborted).toBe(true)
  expect(f.streams[0].stop?.aborted).toBe(false)
})

it('基础目录先就绪仍等待 Guest 配置与常驻层，销毁后迟到配置不能重新放行', async () => {
  const f = fixture(), config = deferred<{ partition: string }>()
  f.services.browserRuntime.guest.getGuestConfig.mockReturnValue(config.promise)
  const app = createApplication(f.services)
  cleanup.push(() => app.dispose())
  f.events.running.emit('a')
  await app.ready
  app.browserRuntime.setLayer(f.layer)
  await flush()
  expect(app.chat.store.getState().followingEnabled).toBe(false)
  expect(f.services.chat.followSession).not.toHaveBeenCalled()
  app.dispose()
  config.resolve({ partition: 'persist:ftai-browser-following-test' })
  await flush()
  expect(app.chat.store.getState().followingEnabled).toBe(false)
  expect(f.services.chat.followSession).not.toHaveBeenCalled()
})

it('基础目录与配置先到时仍等待常驻层，层挂上后才跟随', async () => {
  const f = fixture()
  const app = createApplication(f.services)
  cleanup.push(() => app.dispose())
  f.events.running.emit('a')
  await app.ready
  await flush()
  expect(app.store.getState().phase).toBe('ready')
  expect(app.chat.store.getState().followingEnabled).toBe(false)
  expect(f.services.chat.followSession).not.toHaveBeenCalled()
  app.browserRuntime.setLayer(f.layer)
  await flush()
  expect(app.chat.store.getState().followingEnabled).toBe(true)
  expect(f.services.chat.followSession).toHaveBeenCalledTimes(1)
})

import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFoundation } from '@/stores/react/foundation'
import { bindServiceMessages } from '@/i18n'
import { DefaultNotificationService } from '@/services/notification.service'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'
import { foundationBrowser, flushFoundation } from './helpers/foundation-browser'

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals() })

it('初始偏好就绪后才同步菜单，语言切换同步服务翻译，录制期间去掉原生设置键', async () => {
  foundationBrowser()
  const f = applicationFixture()
  const saved = deferred<unknown>()
  f.services.foundation.persistence.get.mockImplementation((key, fallback) => key === 'settings:locale' ? saved.promise : Promise.resolve(fallback))
  const runtime = createFoundation(f.services.foundation)
  const unbind = bindServiceMessages(runtime.messages)
  const ready = runtime.connect()
  expect(f.services.foundation.menu.sync).not.toHaveBeenCalled()
  saved.resolve('en-US')
  await ready
  await flushFoundation()
  expect(f.services.foundation.menu.sync).toHaveBeenCalledTimes(1)
  expect(f.services.foundation.menu.syncSettingsAccelerator).toHaveBeenLastCalledWith('mod+,')
  runtime.keybindings.setRecording(true)
  await flushFoundation()
  expect(f.services.foundation.menu.syncSettingsAccelerator).toHaveBeenLastCalledWith(null)
  await runtime.keybindings.setBinding('toggleSettings', 'mod+shift+,')
  runtime.keybindings.setRecording(false)
  await flushFoundation()
  expect(f.services.foundation.menu.syncSettingsAccelerator).toHaveBeenLastCalledWith('mod+shift+,')
  const service = new DefaultNotificationService()
  const show = vi.spyOn(service, 'show').mockResolvedValue(true)
  await service.notifyApprovalRequired({ sessionTitle: 'test' })
  expect(show.mock.calls.at(-1)?.[0].title).toMatch(/approval|action required/i)
  await runtime.preferences.setLocale('zh-CN')
  await flushFoundation()
  await service.notifyApprovalRequired({ sessionTitle: 'test' })
  expect(show.mock.calls.at(-1)?.[0].title).toContain('待审批')
  expect(f.services.foundation.menu.sync).toHaveBeenCalledTimes(2)
  runtime.dispose()
  unbind()
  expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
})

it('缩放与原生菜单共用动作，卸载后迟到菜单事件无效', async () => {
  foundationBrowser()
  const f = applicationFixture()
  const runtime = createFoundation(f.services.foundation)
  await runtime.connect()
  f.events.zoomIn.emit()
  f.events.zoomIn.emit()
  expect(runtime.preferences.store.getState().zoomFactor).toBe(1.2)
  f.events.zoomReset.emit()
  expect(runtime.preferences.store.getState().zoomFactor).toBe(1)
  const settings = vi.fn()
  const remove = runtime.keybindings.registerAction('toggleSettings', settings)
  f.events.settings.emit()
  expect(settings).toHaveBeenCalledTimes(1)
  remove()
  runtime.dispose()
  const calls = f.services.foundation.appearance.setZoom.mock.calls.length
  f.events.zoomIn.stale[0]?.()
  f.events.settings.stale[0]?.()
  expect(f.services.foundation.appearance.setZoom).toHaveBeenCalledTimes(calls)
  expect(settings).toHaveBeenCalledTimes(1)
})

it('quitApp 经注入的退出端口真正退出，卸载后动作随之撤销', async () => {
  foundationBrowser()
  const f = applicationFixture()
  const quit = vi.fn(async () => {})
  const runtime = createFoundation({ ...f.services.foundation, quit })
  await runtime.connect()
  runtime.keybindings.run('quitApp')
  expect(quit).toHaveBeenCalledTimes(1)
  runtime.dispose()
  runtime.keybindings.run('quitApp')
  expect(quit).toHaveBeenCalledTimes(1)
})

it('托盘等宿主目录到齐后更新，归档过滤、占位文案和更新去重随语言生效', async () => {
  const f = applicationFixture()
  const app = createApplication(f.services)
  await app.ready
  const session = hostSession('s1', { title: '' })
  f.events.sessions.emit({ ready: true, sessions: [session, { ...session, id: 'archived', archived: true }], sideChats: [] })
  await flushFoundation()
  expect(f.services.foundation.menu.syncTray.mock.calls.at(-1)?.[0]).toEqual([{ id: 's1', title: 'Untitled chat', project: 'No project' }])
  const count = f.services.foundation.menu.syncTray.mock.calls.length
  f.events.sessions.emit({ ready: true, sessions: [{ ...session, updatedAt: 2 }], sideChats: [] })
  await flushFoundation()
  expect(f.services.foundation.menu.syncTray).toHaveBeenCalledTimes(count)
  await app.foundation.preferences.setLocale('zh-CN')
  await flushFoundation()
  const tray = f.services.foundation.menu.syncTray.mock.calls.at(-1)?.[0]
  expect(tray?.[0].title).toBe(app.foundation.messages.t('tray.untitledSession'))
  expect(tray?.[0].project).toBe(app.foundation.messages.t('tray.noProject'))
  app.dispose()
})

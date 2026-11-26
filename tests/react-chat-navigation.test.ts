import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'
import { foundationBrowser } from './helpers/foundation-browser'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(fn => fn()); vi.unstubAllGlobals() })
function fixture(configure?: (f: ReturnType<typeof applicationFixture>) => void) {
  const browser = foundationBrowser(), f = applicationFixture()
  configure?.(f)
  const app = createApplication(f.services)
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), closeWindow = vi.fn(async () => {}), shell = createShell(app, features, closeWindow)
  features.start()
  cleanups.push(() => { shell.dispose(); features.dispose(); registry.dispose(); app.dispose() })
  const emit = (ready = true) => f.events.sessions.emit({ ready, sessions: [hostSession('a'), hostSession('b'), hostSession('archived', { archived: true })], sideChats: [] })
  return { ...f, app, shell, features, registry, browser, closeWindow, emit }
}

it('首份目录尚未 ready 时通知不被空占位吞掉，真实首帧接纳后才定位最新目标', async () => {
  const f = fixture(io => {
    const subscribe = io.events.sessions.subscribe.getMockImplementation()!
    io.services.session.onCatalogChanged.mockImplementation(handler => subscribe(catalog => {
      handler(catalog.ready && !catalog.sessions.length ? { ...catalog, ready: false } : catalog)
    }))
  })
  f.events.notificationClick.emit({ sessionId: 'a' }); f.events.notificationClick.emit({ sessionId: 'b' })
  await vi.waitFor(() => expect(f.events.sessions.handlers.size).toBe(1))
  expect(f.app.store.getState().phase).toBe('starting')
  expect(f.app.foundation.notifications.store.getState().targetSessionId).toBe('b')
  f.shell.openSettings(); f.emit(); await f.app.ready
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.app.foundation.notifications.store.getState().targetSessionId).toBeNull()
  expect(f.shell.store.getState().settingsOpen).toBe(false)
})

it('启动目录未到齐保留最后一次通知，投影完成后退出设置定位一次；慢历史不夺回后选会话', async () => {
  const f = fixture()
  f.events.notificationClick.emit({ sessionId: 'a' }); f.events.notificationClick.emit({ sessionId: 'b' })
  expect(f.app.foundation.notifications.store.getState().targetSessionId).toBe('b')
  f.shell.openSettings()
  await f.app.ready
  // 首份有效目录为空，旧目标已被确认不存在；随后到达的有效目录不能重放旧通知。
  expect(f.app.foundation.notifications.store.getState().targetSessionId).toBeNull()
  f.emit(false); f.events.notificationClick.emit({ sessionId: 'b' })
  expect(f.app.foundation.notifications.store.getState().targetSessionId).toBe('b')
  const history = deferred<never[]>(); f.services.chat.loadHistory.mockImplementation(id => id === 'b' ? history.promise : Promise.resolve([]))
  f.emit()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  const revision = f.app.chatNavigation.store.getState().revealRevision
  f.app.workspace.selectSession('a'); history.resolve([]); await Promise.resolve(); f.emit()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  expect(f.app.chatNavigation.store.getState().revealRevision).toBe(revision)
})

it('托盘定位与通知共用导航，缺失/归档目标不切页、不恢复归档；草稿与后台消费保持', async () => {
  const f = fixture(); await f.app.ready; f.emit(); f.app.workspace.selectSession('a')
  f.app.composer.setText('a', 'keep a'); f.app.composer.setText('b', 'keep b')
  const view = () => null
  f.registry.register({ id: 'sample', name: () => '', description: () => '', view: { component: view, rail: { label: () => '', icon: view, activeIcon: view, order: 1 }, toolbar: { title: () => '' } } })
  f.shell.openView('sample'); f.shell.openSettings()
  const stop = vi.spyOn(f.app.chat, 'stop'), revision = f.app.chatNavigation.store.getState().revealRevision
  f.events.traySession.emit('missing'); f.events.notificationClick.emit({ sessionId: 'archived' })
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  expect(f.app.chatNavigation.store.getState().revealRevision).toBe(revision)
  f.events.traySession.emit('b')
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b')
  expect(f.features.store.getState().view).toBeNull()
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  expect(f.app.workspace.drafts.get('a').draft).toBe('keep a'); expect(f.app.workspace.drafts.get('b').draft).toBe('keep b')
  expect(stop).not.toHaveBeenCalled(); expect(f.services.session.unarchive).not.toHaveBeenCalled()
})

it('键位在设置/录制/IME/模态中不新建，原生新建明确退出设置且保留旧草稿', async () => {
  const f = fixture(); await f.app.ready; f.emit(); f.app.workspace.selectSession('a'); f.app.composer.setText('a', 'keep')
  f.shell.openSettings(); expect(f.browser.key().preventDefault).not.toHaveBeenCalled()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  f.events.newChat.emit()
  const pending = f.app.workspace.store.getState().currentSessionId!
  expect(pending).not.toBe('a'); expect(f.app.workspace.getSession(pending)?.pending).toBe(true)
  expect(f.app.workspace.drafts.get('a').draft).toBe('keep'); expect(f.shell.store.getState().settingsOpen).toBe(false)
  f.app.workspace.selectSession('a')
  for (const value of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { defaultPrevented: true }, { target: { closest: () => ({}) } }]) expect(f.browser.key(value as Partial<KeyboardEvent>).preventDefault).not.toHaveBeenCalled()
  f.app.foundation.keybindings.setRecording(true); f.browser.key(); f.app.foundation.keybindings.setRecording(false)
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  expect(f.browser.key().preventDefault).toHaveBeenCalledOnce()
  expect(f.app.workspace.store.getState().currentSessionId).toBe(pending)
  expect(f.services.session.create).not.toHaveBeenCalled()
})

it('通知定位侧聊回来源并打开原标签，主会话接替后从新来源定位，关闭后不复活', async () => {
  const f = fixture(); await f.app.ready; f.emit(); f.app.workspace.selectSession('a')
  f.services.chat.forkSideChat.mockImplementation(async () => { f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [hostSession('side')] }); return 'side' })
  await f.app.sideChats.open('a'); const tab = f.app.sideChats.selected('a')!
  f.app.sideChats.hide('a'); f.app.workspace.selectSession('b'); f.shell.openSettings()
  f.events.notificationClick.emit({ sessionId: 'side' })
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a'); expect(f.app.sideChats.selected('a')?.id).toBe(tab.id)
  expect(f.app.sideChats.visibleSession('a')).toBe('side'); expect(f.shell.store.getState().settingsOpen).toBe(false)
  f.app.sideChats.moveSession('a', 'b'); f.app.workspace.selectSession('a'); f.events.notificationClick.emit({ sessionId: 'side' })
  expect(f.app.workspace.store.getState().currentSessionId).toBe('b'); expect(f.app.sideChats.selected('b')?.id).toBe(tab.id)
  await f.app.sideChats.close(tab.id); f.app.workspace.selectSession('a'); f.events.notificationClick.emit({ sessionId: 'side' })
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a'); expect(f.app.sideChats.store.getState().tabs.size).toBe(0)
})

it('侧聊快捷键与原生关闭沿用同一标签确认；取消不归档，无标签再关闭窗口', async () => {
  const f = fixture(); await f.app.ready; f.emit(); f.app.workspace.selectSession('a')
  f.services.chat.forkSideChat.mockImplementation(async () => { f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [hostSession('side')] }); return 'side' })
  expect(f.browser.key({ code: 'KeyS', key: 's', altKey: true }).preventDefault).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(f.app.sideChats.selected('a')?.status).toBe('ready'))
  const tab = f.app.sideChats.selected('a')!
  f.events.closeTab.emit(); expect(f.shell.panels.store.getState().closePrompt).toEqual([tab.id])
  expect(f.services.session.archive).not.toHaveBeenCalled(); expect(f.closeWindow).not.toHaveBeenCalled()
  f.shell.panels.cancelClose(); expect(f.app.sideChats.visibleSession('a')).toBe('side')
  await f.app.sideChats.close(tab.id); f.events.closeTab.emit(); expect(f.closeWindow).toHaveBeenCalledOnce()
  f.shell.dispose(); f.events.newChat.stale[0](); f.events.closeTab.stale[0]();
  expect(f.closeWindow).toHaveBeenCalledOnce(); expect(f.app.foundation.keybindings.run('newChat')).toBe(false)
})

it('十轮重建与卸载清掉通知/托盘/键盘路由，迟到目标不写已销毁实例', async () => {
  for (let n = 0; n < 10; n++) {
    const f = fixture(); await f.app.ready; f.emit()
    f.shell.dispose(); f.features.dispose(); f.registry.dispose(); f.app.dispose()
    f.events.notificationClick.stale[0]({ sessionId: 'b' }); f.events.traySession.stale[0]('b'); f.events.newChat.stale[0]()
    expect(f.app.foundation.notifications.store.getState().targetSessionId).toBeNull()
    expect([...f.browser.listeners.values()].every(listeners => listeners.size === 0)).toBe(true)
    expect(Object.values(f.events).every(channel => channel.handlers.size === 0)).toBe(true)
  }
})

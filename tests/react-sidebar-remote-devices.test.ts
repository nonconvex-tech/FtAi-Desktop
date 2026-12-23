// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Sidebar } from '@/components/react/sidebar/Sidebar'
import { SidebarDialogs } from '@/components/react/sidebar/SidebarDialogs'
import { ShellProvider } from '@/composables/react/useShell'
import { usePluginAddableDevices, usePluginConnectedDevices } from '@/composables/react/usePluginConnectedDevices'
import type { AddableDevices, ConnectedDevices } from '@ftai/plugin-sdk-internal/app'
import type { FeatureAvailability } from '@/services/feature-availability.service'
import type { DeviceJoin, RemoteDevice, RemoteDeviceState, RemoteJoinEvent, SavedDevice } from '@/services/remote-devices.service'
import { applicationFixture, hostSession } from './helpers/react-application'
import { viewFeature } from './helpers/view-feature'

/**
 * 侧栏里的远程设备：每台设备一组，组内是它的项目与无项目会话，本机的分区
 * 不混进远程的；等配对时显示验证码，失败停下时给重试；设备组的新对话建在那台设备上。远程设备的服务换成桩。
 */
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

async function fixture(options: { availability?: boolean } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  let publish: (devices: readonly RemoteDeviceState[], loadFailed?: boolean) => void = () => {}
  let pushJoin: (event: RemoteJoinEvent) => void = () => {}
  const remoteDevices = {
    supported: vi.fn(async () => true),
    available: vi.fn(async (): Promise<RemoteDevice[]> => []),
    deleteServer: vi.fn(async () => {}),
    onChanged: vi.fn((handler: (devices: readonly RemoteDeviceState[], loadFailed?: boolean) => void) => { publish = handler; handler([]); return () => {} }),
    reload: vi.fn(),
    add: vi.fn(async (_device: SavedDevice, _join?: DeviceJoin) => {}),
    startJoin: vi.fn(async () => ({ joinId: 'j1', code: 'JOINCODE', expiresIn: 600 })),
    // 「添加新的 Linux 服务器」的事件流：用例经 pushJoin 往里推
    onJoinEvent: vi.fn((_joinId: string, handler: (event: RemoteJoinEvent) => void, _signal: AbortSignal) => { pushJoin = handler; return new Promise<void>(() => {}) }),
    remove: vi.fn(async () => {}),
    retry: vi.fn(),
    resume: vi.fn(),
    setAvailable: vi.fn(),
  }
  // 管理端的远程开关：给了 availability 时由用例推快照
  let pushAvailability: (features: Record<string, FeatureAvailability>) => void = () => {}
  const featureAvailability = options.availability ? { watch: (handler: typeof pushAvailability) => { pushAvailability = handler; return () => {} } } : undefined
  // 服务器的登录确认页在系统浏览器里打开
  const openServerVerification = vi.fn(async (_url: string) => {})
  const f = applicationFixture(),
    app = createApplication({ ...f.services, remoteDevices, openServerVerification, ...(featureAvailability ? { featureAvailability } : {}) })
  await app.ready
  // 同账号可添加设备列表依赖已登录账号；未登录时会静默降级为空列表。
  f.events.account.emit({
    user: { id: 'u1', name: 'Test User', email: 'test@example.com', activeCompanyId: null },
    internal: false,
    signIn: null,
    modelsFailure: null,
  })
  await app.foundation.preferences.setLocale('en-US')
  f.events.projects.emit({
    ready: true,
    projects: [
      { id: 'local-p', name: 'Local project', folderPath: '/l', createdAt: 1, updatedAt: 1 },
      { id: 'remote-p', name: 'Remote project', folderPath: '/srv/p', createdAt: 1, updatedAt: 1, device: 'd1' },
    ],
  })
  f.events.sessions.emit({
    ready: true,
    sessions: [
      hostSession('local-loose', { title: 'Local chat' }),
      hostSession('remote-loose', { title: 'Remote chat', device: 'd1' }),
      hostSession('remote-pinned', { title: 'Remote pinned', device: 'd1', pinned: true }),
      hostSession('remote-in-project', { title: 'Remote in project', device: 'd1', projectId: 'remote-p' }),
    ],
    sideChats: [],
  })
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app),
    shell = createShell(app, features)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  // 设备中心经内部接口读到的：每次渲染记下最新的一份
  const center = { current: undefined as ConnectedDevices | undefined },
    addable = { current: undefined as AddableDevices | undefined }
  function CenterProbe() {
    center.current = usePluginConnectedDevices()
    addable.current = usePluginAddableDevices()
    return null
  }
  await act(async () =>
    root.render(h(StrictMode, null, h(ApplicationProvider, { application: app }, h(ShellProvider, { shell },
      h(CoreMessagesProvider, { messages: app.foundation.messages }, h(TooltipProvider, null, h(Sidebar, { application: app, shell }), h(SidebarDialogs, { app, shell }), h(CenterProbe))))))),
  )
  cleanups.push(async () => {
    await act(async () => root.unmount())
    shell.dispose(); features.dispose(); registry.dispose(); app.dispose(); element.remove()
  })
  const setDevices = (devices: readonly RemoteDeviceState[], loadFailed = false) => act(async () => publish(devices, loadFailed))
  const setAvailability = (features: Record<string, FeatureAvailability>) => act(async () => pushAvailability(features))
  const joinEvent = (event: RemoteJoinEvent) => act(async () => pushJoin(event))
  return { ...f, app, shell, element, remoteDevices, openServerVerification, joinEvent, setDevices, setAvailability, center, addable }
}

const device = (status: RemoteDeviceState['status']): RemoteDeviceState => ({ serverId: 'd1', name: 'server', os: 'linux', status })

it('by project, remote projects and chats sit with the local ones and carry a device tag; pinned ones go to Pinned', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'ready', methods: [] })])
  const projects = f.element.querySelector('[data-sidebar-section="projects"]')!
  expect(projects.querySelector('[data-project-group="local-p"]')).not.toBeNull()
  // 本机项目在前，远程设备的在后，带设备标
  const order = [...projects.querySelectorAll<HTMLElement>('[data-project-group]')].map((group) => group.dataset.projectGroup)
  expect(order).toEqual(['local-p', 'remote-p'])
  expect(projects.querySelector('[data-project-row="remote-p"] [data-device-tag]')?.textContent).toBe('server')
  expect(projects.querySelector('[data-project-row="local-p"] [data-device-tag]')).toBeNull()
  const chats = f.element.querySelector('[data-sidebar-section="chats"]')!
  expect(chats.querySelector('[data-session-row="local-loose"]')).not.toBeNull()
  expect(chats.querySelector('[data-session-row="remote-loose"] [data-device-tag]')?.textContent).toBe('server')
  // 置顶跨设备
  expect(f.element.querySelector('[data-sidebar-section="pinned"] [data-session-row="remote-pinned"]')).not.toBeNull()
  // 按项目时没有设备组
  expect(f.element.querySelector('[data-sidebar-section="device:d1"]')).toBeNull()
})

it('by device, this computer and each remote device get a group; pinned stay in Pinned', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'ready', methods: [] })])
  await act(async () => f.shell.sidebar.setOrganization('device'))
  const group = f.element.querySelector('[data-sidebar-section="device:d1"]')!
  expect(group.textContent).toContain('server')
  expect(group.querySelector('[data-project-group="remote-p"]')).not.toBeNull()
  expect(group.querySelector('[data-session-row="remote-in-project"]')).not.toBeNull()
  expect(group.querySelector('[data-session-row="remote-loose"]')).not.toBeNull()
  // 设备组里不再带设备标
  expect(group.querySelector('[data-device-tag]')).toBeNull()
  expect(group.querySelector('[data-session-row="remote-pinned"]')).toBeNull()
  expect(f.element.querySelector('[data-sidebar-section="pinned"] [data-session-row="remote-pinned"]')).not.toBeNull()
  const local = f.element.querySelector('[data-sidebar-section="device:local"]')!
  expect(local.querySelector('[data-project-group="local-p"]')).not.toBeNull()
  expect(local.querySelector('[data-session-row="local-loose"]')).not.toBeNull()
  expect(local.querySelector('[data-session-row^="remote-"]')).toBeNull()
  // 添加与设备清单在设备中心，侧栏底部没有等配对的设备时不占一行
  expect(f.element.querySelector('[data-sidebar-footer]')).toBeNull()
  // 设备都移除了：存着的「按设备」按项目显示，偏好不改
  await f.setDevices([])
  expect(f.element.querySelector('[data-sidebar-section="projects"]')).not.toBeNull()
  expect(f.shell.sidebar.store.getState().organization).toBe('device')
})

it('removing a device drops its chats from the list and the search, and leaves an open one', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'ready', methods: [] })])
  act(() => { f.app.chatNavigation.openSession('remote-loose') })
  expect(f.app.workspace.store.getState().currentSessionId).toBe('remote-loose')
  // 设备撤掉后目录不再覆盖它
  await act(async () => f.events.sessions.emit({ ready: true, sessions: [hostSession('local-loose', { title: 'Local chat' })], sideChats: [], devices: [] }))
  const state = f.app.workspace.store.getState()
  expect([...state.sessions.keys()].filter((id) => id.startsWith('remote-'))).toEqual([])
  expect(f.app.workspace.visibleIds()).toEqual(['local-loose'])
  expect(state.currentSessionId).toBe('local-loose')
  // 只是断开、仍被覆盖的设备不受影响
  await act(async () => f.events.sessions.emit({ ready: true, sessions: [hostSession('local-loose', { title: 'Local chat' }), hostSession('remote-loose', { title: 'Remote chat', device: 'd1' })], sideChats: [], devices: ['d1'] }))
  await act(async () => f.events.sessions.emit({ ready: true, sessions: [hostSession('local-loose', { title: 'Local chat' })], sideChats: [], devices: ['d1'] }))
  expect(f.app.workspace.store.getState().sessions.has('remote-loose')).toBe(true)
})

it('when the account may not use remote control, devices stay disconnected and the device center hides', async () => {
  const f = await fixture({ availability: true })
  // 第一份快照到之前不连、不探测
  expect(f.remoteDevices.setAvailable).not.toHaveBeenCalled()
  expect(f.remoteDevices.supported).not.toHaveBeenCalled()
  await f.setAvailability({ '@ftai/plugin-remote-control': { available: false, internalOnly: false } })
  expect(f.remoteDevices.setAvailable).toHaveBeenLastCalledWith(false)
  expect(f.center.current!.supported).toBe(false)
  // 恢复可用：连回加过的设备并重新探测
  await f.setAvailability({ '@ftai/plugin-remote-control': { available: true, internalOnly: false } })
  expect(f.remoteDevices.setAvailable).toHaveBeenLastCalledWith(true)
  await act(async () => {})
  expect(f.center.current!.supported).toBe(true)
})

it('closing the Linux server dialog lets a device still waiting to pair open the pairing dialog', async () => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.openAddServer())
  await f.setDevices([{ serverId: 'srv', name: 'build-01', os: 'linux', status: { kind: 'pairing', code: '482913' } }])
  expect(f.shell.sidebar.store.getState().pairing).toBeNull()
  await act(async () => f.shell.sidebar.dismissDialog())
  expect(f.shell.sidebar.store.getState().pairing).toBe('srv')
})

const t = (f: Awaited<ReturnType<typeof fixture>>, key: string, values?: Record<string, unknown>) => f.app.foundation.messages.t(key, values)
const buttonNamed = (name: string) => [...document.body.querySelectorAll('button')].find((button) => button.textContent === name)

it('removing a device asks first, says what happens, and reports the result either way', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'ready', methods: [] })])
  act(() => f.shell.sidebar.removeDevice('d1'))
  const dialog = document.body.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain(t(f, 'sidebar.remoteDevices.removeTitle', { device: 'server' }))
  expect(dialog.textContent).toContain(t(f, 'sidebar.remoteDevices.removeDescription'))
  // 取消什么也不做
  await act(async () => buttonNamed(t(f, 'common.cancel'))!.click())
  expect(f.remoteDevices.remove).not.toHaveBeenCalled()

  act(() => f.shell.sidebar.removeDevice('d1'))
  await act(async () => buttonNamed(t(f, 'sidebar.remoteDevices.removeConfirm'))!.click())
  expect(f.remoteDevices.remove).toHaveBeenCalledWith('d1')
  expect(f.app.foundation.notices.store.getState().notice).toMatchObject({ type: 'success', message: t(f, 'sidebar.remoteDevices.removed', { device: 'server' }) })

  f.remoteDevices.remove.mockRejectedValueOnce(new Error('persistence_write_failed'))
  act(() => f.shell.sidebar.removeDevice('d1'))
  await act(async () => buttonNamed(t(f, 'sidebar.remoteDevices.removeConfirm'))!.click())
  expect(f.app.foundation.notices.store.getState().notice).toMatchObject({ type: 'error', message: t(f, 'sidebar.remoteDevices.removeFailed', { device: 'server' }) })
})

it('an unreadable device list says so at the bottom of the sidebar and in the device center, with a retry', async () => {
  const f = await fixture()
  await f.setDevices([], true)
  const row = f.element.querySelector('[data-remote-devices-unreadable]')!
  expect(row.textContent).toContain(t(f, 'sidebar.remoteDevices.savedUnreadable'))
  await act(async () => [...row.querySelectorAll('button')][0]!.click())
  expect(f.remoteDevices.reload).toHaveBeenCalled()
  expect(f.center.current!.loadFailed).toBe(true)
  act(() => f.center.current!.reload())
  expect(f.remoteDevices.reload).toHaveBeenCalledTimes(2)

  await f.setDevices([device({ kind: 'ready', methods: [] })])
  expect(f.element.querySelector('[data-remote-devices-unreadable]')).toBeNull()
  expect(f.center.current!.loadFailed).toBe(false)
})

it('devices you can add say when they cannot be read, can be read again, and mark the one being added', async () => {
  const f = await fixture()
  f.remoteDevices.available.mockRejectedValue(new Error('offline'))
  await f.setDevices([{ serverId: 'x', name: 'other', os: 'macos', status: { kind: 'connecting' } }])
  await act(async () => {})
  expect(f.addable.current).toMatchObject({ devices: null, failed: true })
  f.remoteDevices.available.mockResolvedValue([{ serverId: 'd1', name: 'server', os: 'linux', online: true, current: false }])
  await act(async () => f.addable.current!.reload())
  expect(f.addable.current).toMatchObject({ devices: [{ id: 'd1', name: 'server', os: 'linux' }], failed: false })
  let finish!: (value: boolean) => void
  vi.spyOn(f.shell.sidebar, 'addDevice').mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve }))
  await act(async () => f.addable.current!.add('d1'))
  expect(f.addable.current!.adding).toBe('d1')
  await act(async () => finish(false))
  expect(f.addable.current!.adding).toBeNull()
})

it('deleting an offline addable device unregisters it and removes it from the list; online devices are rejected', async () => {
  const f = await fixture()
  f.remoteDevices.available.mockResolvedValue([
    { serverId: 'd-on', name: 'prod-box', os: 'linux', arch: 'x86_64', appVersion: '0.16.2', online: true, lastOnlineAt: null, current: false },
    { serverId: 'd-off', name: 'old-container', os: 'linux', arch: 'x86_64', appVersion: '0.16.1', online: false, lastOnlineAt: 1_700_000_000_000, current: false },
  ])
  await act(async () => f.addable.current!.reload())
  expect(f.addable.current!.devices?.map(d => d.id)).toEqual(['d-on', 'd-off'])

  // 在线设备不允许删除
  expect(await act(async () => f.addable.current!.deleteDevice('d-on'))).toBe(false)
  expect(f.remoteDevices.deleteServer).not.toHaveBeenCalled()

  // 删除失败保留原条目
  f.remoteDevices.deleteServer.mockRejectedValueOnce(new Error('network'))
  expect(await act(async () => f.addable.current!.deleteDevice('d-off'))).toBe(false)
  expect(f.addable.current!.devices?.map(d => d.id)).toEqual(['d-on', 'd-off'])

  // 删除成功后立即从列表移除
  expect(await act(async () => f.addable.current!.deleteDevice('d-off'))).toBe(true)
  expect(f.remoteDevices.deleteServer).toHaveBeenLastCalledWith('d-off')
  expect(f.addable.current!.devices?.map(d => d.id)).toEqual(['d-on'])
  expect(f.addable.current!.deleting).toBeNull()
})

it('the pairing dialog stays closed while the Devices page is visible and opens once Settings covers it', async () => {
  const f = await fixture()
  f.shell.features.registry.register(viewFeature('remote-control'))
  await act(async () => { f.shell.openView('remote-control') })
  await f.setDevices([device({ kind: 'pairing', code: '123456', expiresAt: Date.now() + 60_000 })])
  expect(f.shell.sidebar.store.getState().pairing).toBeNull()
  await act(async () => { f.shell.openSettings('general') })
  expect(f.shell.sidebar.store.getState().pairing).toBe('d1')
  await act(async () => { f.shell.closeSettings() })
  expect(f.shell.sidebar.store.getState().pairing).toBeNull()
})

// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import type { SidebarServices } from '@/stores/react/sidebar'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Sidebar } from '@/components/react/sidebar/Sidebar'
import { SidebarDialogs } from '@/components/react/sidebar/SidebarDialogs'
import { ShellProvider } from '@/composables/react/useShell'
import { usePluginAddableDevices, usePluginConnectedDevices } from '@/composables/react/usePluginConnectedDevices'
import { usePluginStartChat } from '@/composables/react/usePluginChat'
import type { AddableDevices, ConnectedDevices } from '@ftai/plugin-sdk-internal/app'
import type { FeatureAvailability } from '@/services/feature-availability.service'
import type { DeviceJoin, RemoteDevice, RemoteDeviceState, RemoteJoinEvent, SavedDevice } from '@/services/remote-devices.service'
import type { RemoteDirectory } from '@/services/project.service'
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

async function fixture(options: { availability?: boolean; project?: Partial<SidebarServices['project']> } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  // jsdom 没有排版，元素上缺滚动接口；侧栏定位设备组时用到
  Element.prototype.scrollTo ??= () => {}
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
    verify: vi.fn(async () => {}),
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
    shell = createShell(app, features, undefined, options.project && { sidebar: sidebarServices(options.project) })
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  // 设备中心经内部接口读到的：每次渲染记下最新的一份
  const center = { current: undefined as ConnectedDevices | undefined },
    addable = { current: undefined as AddableDevices | undefined },
    startChat = { current: undefined as ReturnType<typeof usePluginStartChat> | undefined }
  function CenterProbe() {
    center.current = usePluginConnectedDevices()
    addable.current = usePluginAddableDevices()
    startChat.current = usePluginStartChat()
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
  return { ...f, app, shell, element, remoteDevices, openServerVerification, joinEvent, setDevices, setAvailability, center, addable, startChat }
}

/** 侧栏的服务：只有项目的几个方法由用例给，其余不该被用到。 */
const sidebarServices = (project: Partial<SidebarServices['project']>) => ({
  project,
  homeDirectory: async () => '/Users/me',
  schedules: { catalog: async () => [], onChanged: () => () => {} },
  git: { status: async () => ({ isRepo: false }) },
}) as unknown as SidebarServices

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
  await f.setDevices([{ serverId: 'srv', name: 'build-01', os: 'linux', status: { kind: 'pairing', code: '482913', expiresAt: Date.now() + 120_000 } }])
  expect(f.shell.sidebar.store.getState().pairing).toBeNull()
  await act(async () => f.shell.sidebar.dismissDialog())
  expect(f.shell.sidebar.store.getState().pairing).toBe('srv')
})

const t = (f: Awaited<ReturnType<typeof fixture>>, key: string, values?: Record<string, unknown>) => f.app.foundation.messages.t(key, values)
const buttonNamed = (name: string) => [...document.body.querySelectorAll('button')].find((button) => button.textContent === name)

it('pairing a device without a screen gives a terminal command to copy, never an “Allow” to click; a desktop keeps asking for “Allow”', async () => {
  const f = await fixture()
  const copy = vi.spyOn(f.app.content, 'copy').mockResolvedValue(undefined)
  await act(async () => f.shell.sidebar.setOrganization('device'))
  const status = { kind: 'pairing', code: '836587', expiresAt: Date.now() + 120_000 } as const
  const hostInfo = { appVersion: '0.17.0', os: 'macos', arch: 'aarch64', localIp: null, unattended: true }
  for (const target of [
    { ...device(status) },
    // 系统不是 Linux、但以后台服务运行的同样没有界面
    { ...device(status), os: 'macos', hostInfo },
  ]) {
    await f.setDevices([target])
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('836 587')
    expect(dialog.textContent).toContain(t(f, 'sidebar.remoteDevices.pairingTerminal', { device: 'server' }))
    expect(dialog.querySelector('code')?.textContent).toBe('ftai pair 836587')
    expect(dialog.querySelector('[data-pairing-expires]')).not.toBeNull()
    expect(document.body.textContent).not.toContain(t(f, 'sidebar.remoteDevices.pairingDescription', { device: 'server' }))
    copy.mockClear()
    await act(async () => dialog.querySelector('code')!.parentElement!.querySelector('button')!.click())
    expect(copy).toHaveBeenCalledExactlyOnceWith('ftai pair 836587')
    // 侧栏的设备组里是同一条命令
    expect(f.element.querySelector('code')?.textContent).toBe('ftai pair 836587')
  }

  await f.setDevices([{ ...device(status), os: 'windows' }])
  const dialog = document.body.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('836 587')
  expect(dialog.textContent).toContain(t(f, 'sidebar.remoteDevices.pairingDescription', { device: 'server' }))
  expect(document.body.querySelector('code')).toBeNull()
})

it('a server with an older ftai gets the command it knows, the code to type and how to upgrade', async () => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.setOrganization('device'))
  await f.setDevices([{ ...device({ kind: 'pairing', code: '836587', expiresAt: Date.now() + 120_000 }), appVersion: '0.16.10' }])
  // 设备中心拿到同一个版本
  expect(f.center.current!.devices[0]!.appVersion).toBe('0.16.10')
  for (const place of [document.body.querySelector('[role="dialog"]')!, f.element]) {
    expect(place.querySelector('code')?.textContent).toBe('ftai remote pair')
    expect(place.textContent).toContain('836 587')
    expect(place.textContent).toContain(t(f, 'sidebar.remoteDevices.pairingTerminalLegacy', { device: 'server' }))
    expect(place.textContent).toContain(t(f, 'sidebar.remoteDevices.pairingUpgrade'))
  }
})

it('a new code does not keep saying the previous command was copied', async () => {
  const f = await fixture()
  let finish = () => {}
  const copy = vi.spyOn(f.app.content, 'copy').mockResolvedValue(undefined)
  const pairing = (code: string) => f.setDevices([device({ kind: 'pairing', code, expiresAt: Date.now() + 120_000 })])
  const button = () => document.body.querySelector('[role="dialog"] code')!.parentElement!.querySelector('button')!
  const copied = t(f, 'common.copied')
  await pairing('111111')
  await act(async () => button().click())
  expect(button().textContent).toBe(copied)
  await pairing('222222')
  expect(button().textContent).toBe(t(f, 'common.copy'))

  // 复制还没完成就换了验证码：迟到的结果不算在新命令上
  copy.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
  await act(async () => button().click())
  await pairing('333333')
  await act(async () => finish())
  expect(button().textContent).toBe(t(f, 'common.copy'))
})

it('the server guide offers a command for servers that already have ftai, and falls back to the pairing command', async () => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.openAddServer())
  await act(async () => {})
  const command = () => document.body.querySelector('[role="dialog"] code')?.textContent
  expect(command()).toContain('install.sh | sh -s -- --join JOINCODE')
  await act(async () => document.body.querySelector<HTMLElement>('[data-segmented-value="installed"]')!.click())
  expect(command()).toBe('ftai setup --join=JOINCODE')

  f.remoteDevices.available.mockResolvedValue([{ serverId: 'srv', name: 'build-01', os: 'linux', online: true, current: false }])
  await f.joinEvent({ type: 'pending', deviceName: 'build-01', ip: null, verificationUri: 'https://account.example/verify' })
  await f.joinEvent({ type: 'online', serverId: 'srv' })
  await f.setDevices([{ serverId: 'srv', name: 'build-01', os: 'linux', status: { kind: 'pairing', code: '482913', expiresAt: Date.now() + 120_000 } }])
  expect(command()).toBe('ftai pair 482913')
})

/** 当前会话落在哪：草稿看设备与项目，已有会话看 id。 */
const current = (f: Awaited<ReturnType<typeof fixture>>) => f.app.workspace.getSession(f.app.workspace.store.getState().currentSessionId)!

it('opening a device from the device center lands on its latest chat, or on a new one there', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'ready', methods: [] }), { ...device({ kind: 'ready', methods: [] }), serverId: 'd2', name: 'empty' }])
  f.events.sessions.emit({
    ready: true,
    sessions: [
      hostSession('local', { updatedAt: 99 }),
      hostSession('old-pinned', { device: 'd1', updatedAt: 1, pinned: true }),
      hostSession('latest', { device: 'd1', updatedAt: 5 }),
      hostSession('older', { device: 'd1', updatedAt: 3 }),
      hostSession('archived', { device: 'd1', updatedAt: 9, archived: true }),
    ],
    sideChats: [],
  })
  f.shell.features.registry.register(viewFeature('remote-control'))
  await act(async () => { f.shell.openView('remote-control'); f.shell.layout.setOpen(false) })
  await act(async () => f.center.current!.openChat('d1'))
  // 置顶、归档的不抢在最近更新的前面
  expect(current(f).id).toBe('latest')
  expect(f.shell.store.getState().page.kind).toBe('chat')
  expect(f.shell.layout.store.getState().open).toBe(true)
  expect(f.element.querySelector('[data-sidebar-section="device:d1"]')).not.toBeNull()

  await act(async () => f.center.current!.openChat('d2'))
  expect(current(f)).toMatchObject({ pending: true, device: 'd2', projectId: null })
})

it.each(['remote-loose', 'remote-in-project'])('a chat started from a feature page stays on this computer even while a remote chat is open (%s)', async (open) => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'ready', methods: [] })])
  await act(async () => { f.app.chatNavigation.openSession(open) })
  await act(async () => { f.startChat.current!('look at this') })
  expect(current(f)).toMatchObject({ pending: true, projectId: null })
  expect(current(f).device).toBeUndefined()
})

it('a chat started from a feature page keeps the project of the local chat that is open', async () => {
  const f = await fixture()
  await act(async () => f.events.sessions.emit({ ready: true, sessions: [hostSession('in-project', { projectId: 'local-p' })], sideChats: [] }))
  await act(async () => { f.app.chatNavigation.openSession('in-project') })
  await act(async () => { f.startChat.current!('look at this') })
  expect(current(f)).toMatchObject({ pending: true, projectId: 'local-p' })
})

it.each([
  // 「按项目」里看不见刚接入、还没有项目的服务器；已经有项目的看得见，不改用户的选择
  ['project', false, 'device'],
  ['project', true, 'project'],
  ['list', false, 'list'],
] as const)('finishing the server guide opens a new chat on that server (sidebar %s, has projects: %s)', async (organization, hasProjects, expected) => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.setOrganization(organization))
  if (hasProjects) await act(async () => f.events.projects.emit({ ready: true, projects: [{ id: 'srv-p', name: 'On server', folderPath: '/srv/p', createdAt: 1, updatedAt: 1, device: 'srv' }] }))
  await act(async () => f.shell.sidebar.openAddServer())
  await act(async () => {})
  f.remoteDevices.available.mockResolvedValue([{ serverId: 'srv', name: 'build-01', os: 'linux', online: true, current: false } as RemoteDevice])
  await f.joinEvent({ type: 'pending', deviceName: 'build-01', ip: null, verificationUri: 'https://account.example/verify' })
  await f.joinEvent({ type: 'online', serverId: 'srv' })
  await f.setDevices([{ serverId: 'srv', name: 'build-01', os: 'linux', status: { kind: 'ready', methods: [] } }])
  await act(async () => buttonNamed(t(f, 'sidebar.remoteDevices.server.startChat', { device: 'build-01' }))!.click())
  expect(f.shell.sidebar.store.getState().dialog).toBeNull()
  expect(current(f)).toMatchObject({ pending: true, device: 'srv', projectId: null })
  expect(f.shell.sidebar.store.getState().organization).toBe(expected)
})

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

it('an unverified identity asks the user everywhere, even after the code dialog was closed, and connects only on confirmation', async () => {
  const f = await fixture()
  f.shell.features.registry.register(viewFeature('remote-control'))
  const asking = () => f.shell.sidebar.store.getState().pairing
  await f.setDevices([device({ kind: 'pairing', code: '123456', expiresAt: Date.now() + 60_000 })])
  // 关掉验证码去那台设备上输入：回来仍要确认
  await act(async () => { f.shell.sidebar.dismissPairing() })
  expect(asking()).toBeNull()
  const unconfirmed = device({ kind: 'failed', code: 'identity-unconfirmed', retrying: false })
  await f.setDevices([unconfirmed])
  expect(asking()).toBe('d1')
  // 「设备」页没有内联展示它的地方，照样弹
  await act(async () => { f.shell.openView('remote-control') })
  expect(asking()).toBe('d1')
  // 关掉不等于同意；从设备中心或侧栏的设备菜单点重连是回到确认框，不是重试
  await act(async () => { f.shell.sidebar.setOrganization('device') })
  const reconnectInSidebar = async () => {
    const menu = f.element.querySelector(`[aria-label="${t(f, 'sidebar.remoteDevices.more', { device: 'server' })}"]`)!
    await act(async () => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === t(f, 'sidebar.remoteDevices.reconnect'))!
    await act(async () => { item.click() })
  }
  for (const reconnect of [() => act(async () => { f.center.current!.retry('d1') }), reconnectInSidebar]) {
    await act(async () => { f.shell.sidebar.dismissPairing() })
    await f.setDevices([{ ...unconfirmed }])
    expect(asking()).toBeNull()
    await reconnect()
    expect(asking()).toBe('d1')
  }
  expect(f.remoteDevices.retry).not.toHaveBeenCalled()
  expect(f.remoteDevices.verify).not.toHaveBeenCalled()
  const confirm = [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === t(f, 'sidebar.remoteDevices.verify.identityUnconfirmed.confirm'))!
  await act(async () => { (confirm as HTMLButtonElement).click() })
  expect(f.remoteDevices.verify).toHaveBeenCalledWith('d1')
})

/** 「添加远程项目」弹窗：一台主目录是 /home/me 的服务器；`tree` 是各目录的子目录。 */
async function remoteProjectFixture(methods: string[], tree: Record<string, string[]>) {
  const listDirectories = vi.fn(async (_device: string, path: string | undefined, _showHidden: boolean): Promise<RemoteDirectory> => {
    const at = path ?? '/home/me', names = tree[at]
    if (!names) throw Object.assign(new Error('no'), { code: 'workspace/invalid-path' })
    const parent = at === '/' ? null : at.slice(0, at.lastIndexOf('/')) || '/'
    return { path: at, parent, home: '/home/me', entries: names.map((name) => ({ name, path: `${at === '/' ? '' : at}/${name}` })), truncated: false }
  })
  const create = vi.fn(async (path: string, on?: string) => ({ id: 'added', name: 'added', folderPath: path, createdAt: 1, updatedAt: 1, ...(on === undefined ? {} : { device: on }) }))
  const f = await fixture({ project: { listDirectories, create } })
  await f.setDevices([device({ kind: 'ready', methods })])
  await act(async () => f.shell.sidebar.openRemoteProject('d1'))
  const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]')!
  const t = f.app.foundation.messages.t
  const press = (text: string) => act(async () => [...dialog().querySelectorAll('button')].find((button) => button.textContent === text)!.click())
  const names = () => [...dialog().querySelectorAll('[role="group"][tabindex] button')].map((button) => button.textContent)
  const type = (value: string) => act(async () => {
    const input = dialog().querySelector('input')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return { ...f, listDirectories, create, dialog, t, press, names, type, browse: (key: string) => t(`sidebar.remoteDevices.browse.${key}`) }
}

it('adding a remote project browses the directories of that device and adds the one you are in', async () => {
  const f = await remoteProjectFixture(['workspace.listDirs'], { '/home/me': ['code', 'docs'], '/home/me/code': ['app'], '/home': ['me'] })
  const up = f.browse('up')
  expect(f.names()).toEqual([up, 'code', 'docs'])
  await f.press('code')
  expect(f.names()).toEqual([up, 'app'])

  // 打不开的留在原处并说明
  await f.press('app')
  expect(f.dialog().querySelector('[role="alert"]')?.textContent).toContain('/home/me/code/app')
  expect(f.names()).toEqual([up, 'app'])

  // 面包屑与「上一级」都能往回走
  await f.press('~')
  expect(f.names()).toEqual([up, 'code', 'docs'])
  await f.press(up)
  expect(f.names()).toEqual([up, 'me'])
  await f.press('me')
  await f.press('code')
  await f.press(f.browse('addCurrent'))
  expect(f.create).toHaveBeenCalledWith('/home/me/code', 'd1')
  expect(f.shell.sidebar.store.getState().dialog).toBeNull()
})

it('showing hidden directories lists the same directory again', async () => {
  const f = await remoteProjectFixture(['workspace.listDirs'], { '/home/me': ['code'], '/home/me/code': [] })
  await f.press('code')
  await act(async () => f.dialog().querySelector<HTMLElement>('[role="checkbox"]')!.click())
  expect(f.listDirectories).toHaveBeenLastCalledWith('d1', '/home/me/code', true)
})

it('a path can be typed instead, starting with ~ or absolute; other forms never leave this computer', async () => {
  const f = await remoteProjectFixture(['workspace.listDirs'], { '/home/me': ['code'], '/home/me/code': [] })
  await f.press('code')
  await f.press(f.browse('modePath'))
  // 从浏览到的目录接着改
  expect(f.dialog().querySelector('input')!.value).toBe('~/code')
  const add = f.t('sidebar.remoteDevices.addAction')
  for (const wrong of ['code', '~me/code', './code']) {
    await f.type(wrong)
    await f.press(add)
    expect(f.dialog().querySelector('[role="alert"]'), wrong).not.toBeNull()
  }
  expect(f.create).not.toHaveBeenCalled()
  await f.type(' ~/code/app ')
  await f.press(add)
  expect(f.create).toHaveBeenCalledWith('~/code/app', 'd1')
})

it('an older host that cannot list directories only gets a path field, and only absolute paths', async () => {
  const f = await remoteProjectFixture(['workspace.create'], {})
  expect(f.listDirectories).not.toHaveBeenCalled()
  expect(f.dialog().querySelector('[role="radiogroup"]')).toBeNull()
  const add = f.t('sidebar.remoteDevices.addAction')
  await f.type('~/code')
  await f.press(add)
  expect(f.create).not.toHaveBeenCalled()
  expect(f.dialog().querySelector('[role="alert"]')?.textContent).toBe(f.t('sidebar.remoteDevices.projectErrors.notAbsolute'))
  await f.type('/srv/code')
  await f.press(add)
  expect(f.create).toHaveBeenCalledWith('/srv/code', 'd1')
})

it('health problems of a connected server reach the device center; while disconnected they are not claimed', async () => {
  const f = await fixture()
  const hostInfo = { appVersion: '1.0.0', os: 'linux', arch: 'x86_64', localIp: null, unattended: true, homeDir: '/home/me', defaultDir: '/home/me/FtAi', commandSandbox: 'missing', sandboxInstallCommand: 'install it', autostart: 'enabled', autostartFixCommand: null }
  await f.setDevices([{ ...device({ kind: 'ready', methods: [] }), hostInfo }])
  expect(f.center.current!.devices[0]!.issues).toEqual([{ kind: 'sandboxMissing', command: 'install it' }])
  await f.setDevices([{ ...device({ kind: 'failed', code: 'device-offline', retrying: true }), hostInfo }])
  expect(f.center.current!.devices[0]!.issues).toEqual([])
})

it('the server guide of the Devices page keeps its round while it runs, and starts a new one after it finished', async () => {
  const f = await fixture()
  const manager = f.app.serverSetup!
  const first = manager.ensure()
  await act(async () => {})
  expect(manager.ensure()).toBe(first)

  f.remoteDevices.available.mockResolvedValue([{ serverId: 'srv', name: 'build-01', os: 'linux', online: true, current: false }])
  await f.joinEvent({ type: 'pending', deviceName: 'build-01', ip: null, verificationUri: 'https://account.example/verify' })
  await f.joinEvent({ type: 'online', serverId: 'srv' })
  expect(manager.ensure()).toBe(first)
  await f.setDevices([{ serverId: 'srv', name: 'build-01', os: 'linux', status: { kind: 'ready', methods: [] } }])
  expect(first.store.getState().phase).toBe('done')

  const second = manager.ensure()
  expect(second).not.toBe(first)
  expect(second.store.getState().phase).not.toBe('done')
})

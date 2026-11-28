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
import { applicationFixture, approval, hostSession } from './helpers/react-application'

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

it('a disconnected device keeps its chats dimmed, without status, actions or selection', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'failed', code: 'disconnected', retrying: true })])
  const row = f.element.querySelector<HTMLElement>('[data-session-row="remote-loose"]')!
  expect(row.className).toContain('opacity-50')
  expect((row.querySelector('button[aria-label="Archive chat"]') as HTMLButtonElement).disabled).toBe(true)
  act(() => f.shell.sidebar.select('remote-loose', 'toggle'))
  expect(f.shell.sidebar.store.getState().selection.has('remote-loose')).toBe(false)
  await act(async () => f.shell.sidebar.setOrganization('device'))
  const section = f.element.querySelector('[data-sidebar-section="device:d1"]')!
  expect(section.textContent).toContain('Not connected. Showing conversations from the last sync.')
  // 组头的状态点收起时也在；自动重连中给「立即重试」
  expect(section.querySelector('[data-device-health="offline"]')).not.toBeNull()
  const now = [...section.querySelectorAll('button')].find((button) => button.textContent === 'Retry now')!
  act(() => now.click())
  expect(f.remoteDevices.retry).toHaveBeenCalledWith('d1')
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

it('revealing a device switches to by device, leaves the attention view and scrolls to its group', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'ready', methods: [] }), { ...device({ kind: 'connecting' }), serverId: 'd2', name: 'other' }])
  act(() => f.shell.sidebar.toggleAttention())
  act(() => f.shell.sidebar.toggle('section:device:d1'))
  const viewport = f.element.querySelector('[data-scroll-area-viewport]') as HTMLElement
  viewport.getBoundingClientRect = () => ({ top: 100 }) as DOMRect
  const scrollTo = vi.fn()
  viewport.scrollTo = scrollTo
  // 设备组只在「按设备」里有：先切过去、展开那一组，再滚到它的组头，离顶边留 8px
  const original = Element.prototype.getBoundingClientRect
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return ({ top: this.getAttribute('data-sidebar-section') === 'device:d1' ? 500 : 0 }) as DOMRect
  }
  cleanups.push(async () => { Element.prototype.getBoundingClientRect = original })
  await act(async () => f.shell.sidebar.revealDevice('d1'))
  const state = f.shell.sidebar.store.getState()
  expect([state.organization, state.attention, state.revealing]).toEqual(['device', false, null])
  expect(f.shell.sidebar.isOpen('section:device:d1')).toBe(true)
  expect(scrollTo).toHaveBeenCalledWith({ top: 392, behavior: 'smooth' })
})

it('the device center gets each device with its translated status and pending count, and its actions reach the app', async () => {
  const f = await fixture()
  await f.setDevices([
    device({ kind: 'ready', methods: [] }),
    { ...device({ kind: 'failed', code: 'pairing-rejected', retrying: false }), serverId: 'd2', name: '' },
  ])
  // d1 上一条会话等审批
  await act(async () => f.events.interaction.emit(approval('a1', 'remote-loose')))
  const center = f.center.current!
  expect(center.supported).toBe(true)
  expect(center.devices).toEqual([
    {
      id: 'd1',
      name: 'server',
      os: 'linux',
      arch: '',
      appVersion: null,
      localIp: null,
      unattended: false,
      connectedAt: null,
      projectCount: 1,
      sessionCount: 3,
      status: { kind: 'ready' },
      pending: 1,
    },
    {
      id: 'd2',
      name: 'Unnamed device',
      os: 'linux',
      arch: '',
      appVersion: null,
      localIp: null,
      unattended: false,
      connectedAt: null,
      projectCount: 0,
      sessionCount: 0,
      status: { kind: 'failed', reason: 'Pairing request was rejected', retrying: false },
      pending: 0,
    },
  ])
  act(() => center.retry('d2'))
  expect(f.remoteDevices.retry).toHaveBeenCalledWith('d2')
  // 移除与侧栏同一个确认框
  act(() => center.remove('d2'))
  expect(f.shell.sidebar.store.getState().dialog).toEqual({ kind: 'removeDevice', serverId: 'd2', name: 'Unnamed device' })
  expect(f.remoteDevices.remove).not.toHaveBeenCalled()
  await act(async () => f.shell.sidebar.dismissDialog())
  act(() => center.add())
  expect(f.shell.sidebar.store.getState().dialog).toEqual({ kind: 'addDevice' })
  await act(async () => f.shell.sidebar.dismissDialog())
  ;(f.element.querySelector('[data-scroll-area-viewport]') as HTMLElement).scrollTo = vi.fn()
  await act(async () => center.reveal('d1'))
  expect(f.shell.sidebar.store.getState().organization).toBe('device')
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

it('the group shows the pairing code, and a stopped connection offers a retry', async () => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.setOrganization('device'))
  await f.setDevices([device({ kind: 'pairing', code: '123456' })])
  const group = () => f.element.querySelector('[data-sidebar-section="device:d1"]')!
  expect(group().textContent).toContain('123 456')
  await f.setDevices([device({ kind: 'failed', code: 'pairing-rejected', retrying: false })])
  expect(group().textContent).toContain('Pairing request was rejected')
  const retry = [...group().querySelectorAll('button')].find(button => button.textContent === 'Retry')!
  await act(async () => retry.click())
  expect(f.remoteDevices.retry).toHaveBeenCalledWith('d1')
})

it('a new chat from the device group is a draft on that device', async () => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.setOrganization('device'))
  await f.setDevices([device({ kind: 'ready', methods: [] })])
  const button = f.element.querySelector('[data-sidebar-section="device:d1"] button[aria-label="New chat on “server”"]') as HTMLButtonElement
  await act(async () => button.click())
  const state = f.app.workspace.store.getState()
  const draft = state.sessions.get(state.currentSessionId!)!
  expect(draft).toMatchObject({ pending: true, projectId: null, device: 'd1' })
})

it('the add dialog lists online devices and folds offline ones into a group', async () => {
  const f = await fixture()
  const candidate = (serverId: string, online: boolean): RemoteDevice => ({ serverId, name: `box-${serverId}`, os: 'linux', arch: 'x86_64', appVersion: null, online, lastOnlineAt: null, current: false })
  const dialog = async (devices: RemoteDevice[]) => {
    f.remoteDevices.available.mockResolvedValue(devices)
    await act(async () => f.shell.sidebar.openAddDevice())
    return document.body.querySelector('[role="dialog"]')!
  }
  let shown = await dialog([candidate('a', true), candidate('b', false), candidate('c', false)])
  expect(shown.textContent).toContain('box-a')
  expect(shown.textContent).not.toContain('box-b')
  const toggle = [...shown.querySelectorAll('button')].find(button => button.textContent === 'Offline devices (2)')!
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  await act(async () => toggle.click())
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(shown.textContent).toContain('box-b')
  expect(shown.textContent).toContain('box-c')
  // 一台在线的都没有时直接列出离线的，不留折叠按钮
  await act(async () => f.shell.sidebar.dismissDialog())
  shown = await dialog([candidate('b', false)])
  expect(shown.textContent).toContain('box-b')
  expect(shown.querySelector('button[aria-expanded]')).toBeNull()
})

const pairingDialog = () =>
  [...document.body.querySelectorAll('[role="dialog"]')].find(dialog => dialog.textContent?.includes('Pair with “server”')) ?? null

it('entering pairing opens a dialog with the code, which closes once the device connects', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'pairing', code: '123456' })])
  expect(pairingDialog()?.textContent).toContain('123 456')
  // 过期后自动重连、换新码，框一直开着并跟着更新
  await f.setDevices([device({ kind: 'failed', code: 'pairing-expired', retrying: true })])
  expect(pairingDialog()?.textContent).toContain('Pairing request expired')
  await f.setDevices([device({ kind: 'pairing', code: '654321' })])
  expect(pairingDialog()?.textContent).toContain('654 321')
  await f.setDevices([device({ kind: 'ready', methods: [] })])
  expect(pairingDialog()).toBeNull()
})

it('a failure while the pairing dialog is open shows the reason and a retry', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'pairing', code: '123456' })])
  await f.setDevices([device({ kind: 'failed', code: 'pairing-rejected', retrying: false })])
  const dialog = pairingDialog()!
  expect(dialog.textContent).toContain('Pairing request was rejected')
  const retry = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Retry')!
  await act(async () => retry.click())
  expect(f.remoteDevices.retry).toHaveBeenCalledWith('d1')
})

it('a dismissed pairing stays closed through new codes; the footer row brings it back', async () => {
  const f = await fixture()
  await f.setDevices([device({ kind: 'pairing', code: '123456' })])
  const close = pairingDialog()!.querySelector('button[aria-label="Close"]') as HTMLButtonElement
  await act(async () => close.click())
  expect(pairingDialog()).toBeNull()
  // 换了新码也不再自动弹
  await f.setDevices([device({ kind: 'connecting' })])
  await f.setDevices([device({ kind: 'pairing', code: '654321' })])
  expect(pairingDialog()).toBeNull()
  // 底部出现等待配对：点它重新打开对话框，并切到「按设备」、展开、滚到那台设备的组
  act(() => f.shell.sidebar.toggle('section:device:d1'))
  const viewport = f.element.querySelector('[data-scroll-area-viewport]') as HTMLElement
  const scrollTo = vi.fn()
  viewport.scrollTo = scrollTo
  const waiting = [...f.element.querySelectorAll('[data-sidebar-footer] button')].find(button => button.textContent === '1 device awaiting pairing') as HTMLButtonElement
  await act(async () => waiting.click())
  expect(pairingDialog()?.textContent).toContain('654 321')
  expect(f.shell.sidebar.isOpen('section:device:d1')).toBe(true)
  expect(scrollTo).toHaveBeenCalled()
  // 连上后底部那一行消失
  await f.setDevices([device({ kind: 'ready', methods: [] })])
  expect(pairingDialog()).toBeNull()
  expect(f.element.querySelector('[data-sidebar-footer]')).toBeNull()
})

it('devices you can add exclude this machine and added ones while keeping online/offline metadata; adding one goes through the sidebar', async () => {
  const f = await fixture()
  f.remoteDevices.available.mockResolvedValue([
    { serverId: 'this', name: 'me', os: 'macos', arch: 'aarch64', appVersion: '0.15.0', online: true, lastOnlineAt: null, current: true },
    { serverId: 'd1', name: 'server', os: 'linux', arch: 'x86_64', appVersion: '0.15.0', online: true, lastOnlineAt: null, current: false },
    { serverId: 'old', name: 'server', os: 'linux', arch: 'x86_64', appVersion: null, online: false, lastOnlineAt: 1_700_000_000_000, current: false },
  ] as RemoteDevice[])
  // 加过的设备变化时重读（这里加了另一台）
  await f.setDevices([{ serverId: 'x', name: 'other', os: 'macos', status: { kind: 'connecting' } }])
  await act(async () => {})
  expect(f.addable.current!.devices).toEqual([
    { id: 'd1', name: 'server', os: 'linux', arch: 'x86_64', appVersion: '0.15.0', online: true, lastOnlineAt: null },
    { id: 'old', name: 'server', os: 'linux', arch: 'x86_64', appVersion: null, online: false, lastOnlineAt: 1_700_000_000_000 },
  ])
  const add = vi.spyOn(f.shell.sidebar, 'addDevice').mockResolvedValue(true)
  await act(async () => f.addable.current!.add('d1'))
  expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ serverId: 'd1', name: 'server' }))
})

const buttonByText = (text: string) => [...document.querySelectorAll('button')].find((el) => el.textContent === text)!
const joinPending: RemoteJoinEvent = { type: 'pending', deviceName: 'build-01', ip: '198.51.100.9', verificationUri: 'https://account.example/verify/device?request=r1' }

it('adding a Linux server: the command carries the join code, the sign-in is confirmed in the browser, then the server is added and connected in the same dialog', async () => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.openAddServer())
  const dialog = () => document.querySelector('[role=dialog]')!
  expect(dialog().textContent).toContain('curl -fsSL https://ftai.chat/desktop/install.sh | sh -s -- --join JOINCODE')
  expect(f.openServerVerification).not.toHaveBeenCalled()
  // 服务器发起了登录：确认页自动打开一次，对话框里给出它是谁，还能再打开
  await f.joinEvent(joinPending)
  expect(f.openServerVerification).toHaveBeenCalledExactlyOnceWith('https://account.example/verify/device?request=r1')
  expect(dialog().textContent).toContain('build-01')
  expect(dialog().textContent).toContain('From 198.51.100.9')
  await act(async () => buttonByText('Reopen confirmation page').dispatchEvent(new MouseEvent('click', { bubbles: true })))
  expect(f.openServerVerification).toHaveBeenCalledTimes(2)
  await f.joinEvent({ type: 'approved' })
  expect(dialog().textContent).toContain('Waiting for “build-01”')
  await f.joinEvent({ type: 'online', serverId: 'srv' })
  // 这个账号没有可共享的 Key
  expect(f.remoteDevices.add).toHaveBeenCalledWith({ serverId: 'srv', name: 'build-01', os: 'linux' }, { joinId: 'j1', shareCredential: false })
  // 没能自动配对时，配对码显示在这个对话框里，不另弹配对对话框
  await f.setDevices([{ serverId: 'srv', name: 'build-01', os: 'linux', status: { kind: 'pairing', code: '482913' } }])
  expect(document.querySelectorAll('[role=dialog]')).toHaveLength(1)
  expect(dialog().textContent).toContain('482 913')
  await f.setDevices([{ serverId: 'srv', name: 'build-01', os: 'linux', status: { kind: 'ready', methods: [] } }])
  expect(dialog().textContent).toContain('“build-01” added to sidebar')
})

it('a sign-in declined on the confirmation page says so and offers a new command', async () => {
  const f = await fixture()
  await act(async () => f.shell.sidebar.openAddServer())
  await f.joinEvent(joinPending)
  await f.joinEvent({ type: 'denied' })
  expect(document.querySelector('[role=dialog] [role=alert]')?.textContent).toContain('Sign-in authorization was declined')
  const started = f.remoteDevices.startJoin.mock.calls.length
  await act(async () => buttonByText('Generate new command').dispatchEvent(new MouseEvent('click', { bubbles: true })))
  expect(f.remoteDevices.startJoin.mock.calls.length).toBe(started + 1)
  expect(document.querySelector('[role=dialog]')!.textContent).toContain('--join JOINCODE')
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

it('adding from the dialog: only the clicked row spins, cancel waits, a failure stays in the dialog, and a failed list can be read again', async () => {
  const f = await fixture()
  f.remoteDevices.available.mockRejectedValue(new Error('offline'))
  await act(async () => f.shell.sidebar.openAddDevice())
  const dialog = () => document.body.querySelector('[role="dialog"]')!
  expect(dialog().textContent).toContain("Unable to load devices for this account.")
  f.remoteDevices.available.mockResolvedValue([
    { serverId: 'a', name: 'box-a', os: 'linux', online: true, current: false },
    { serverId: 'b', name: 'box-b', os: 'linux', online: true, current: false },
  ])
  await act(async () => [...dialog().querySelectorAll('button')].find(button => button.textContent === 'Retry')!.click())
  expect(dialog().textContent).toContain('box-b')

  let fail!: (error: unknown) => void
  f.remoteDevices.add.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject }))
  await act(async () => (dialog().querySelector('button[aria-label="Add “box-a”"]') as HTMLButtonElement).click())
  const rowButton = (name: string) => dialog().querySelector(`button[aria-label="Add “${name}”"]`) as HTMLButtonElement
  expect(rowButton('box-a').textContent).toBe('Adding…')
  expect(rowButton('box-b').textContent).toBe('Add')
  expect(rowButton('box-b').disabled).toBe(true)
  expect(([...dialog().querySelectorAll('button')].find(button => button.textContent === 'Cancel') as HTMLButtonElement).disabled).toBe(true)
  await act(async () => fail(new Error('write failed')))
  expect(dialog().querySelector('[data-add-device-error]')?.textContent).toBe("Failed to add device: unable to save the local device list. Please try again.")
  expect(rowButton('box-a').disabled).toBe(false)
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

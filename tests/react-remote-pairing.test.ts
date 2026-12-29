// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createRemoteControl, type ControlPort } from '../packages/plugins/remote-control/src/client/react/runtime'
import { createPairingDialog } from '../packages/plugins/remote-control/src/client/react/PairingDialog'
import { createPeerSharing } from '../packages/plugins/remote-control/src/client/react/peer-sharing'
import { createRailEntry } from '../packages/plugins/remote-control/src/client/react/RailEntry'
import { createDevicesPage } from '../packages/plugins/remote-control/src/client/react/DevicesPage'
import { createSettings } from '../packages/plugins/remote-control/src/client/react/Settings'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { createApplication } from '@/stores/react/application'
import { applicationFixture } from './helpers/react-application'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { useEscapeStop } from '@/composables/react/useEscapeStop'
import { ApplicationProvider } from '@/composables/react/useApplication'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { RemoteControlState, RemotePairingAnswer } from '../packages/plugins/remote-control/src/client/host-types'
import zh from '../packages/plugins/remote-control/src/client/i18n/zh-CN'

const account = vi.hoisted(() => ({ user: { id: 'a', activeCompanyId: 'c' } as { id: string, activeCompanyId: string } | null, signIn: vi.fn() }))
const openView = vi.hoisted(() => vi.fn(() => true))
const viewActive = vi.hoisted(() => ({ value: false }))
const serverSetupState = vi.hoisted(() => ({ active: false, cancel: vi.fn() }))
const noDevices = vi.hoisted(() => ({
  supported: false,
  canAddServer: false,
  devices: [] as unknown[],
  loadFailed: false,
  add() {},
  addServer() {},
  retry: vi.fn(),
  remove: vi.fn(),
  reload: vi.fn(),
  openChat: vi.fn(),
  openProject: vi.fn(),
  newChat: vi.fn(),
}))
const addableDevices = vi.hoisted(() => ({
  devices: [] as unknown[] | null,
  failed: false,
  adding: null as string | null,
  deleting: null as string | null,
  add: vi.fn(),
  deleteDevice: vi.fn(async () => true),
  reload: vi.fn(),
}))
const notice = vi.hoisted(() => ({ showNotice: vi.fn() }))

vi.mock('../packages/plugin-sdk-internal/lib/app.js', async () => ({
  ...await import('@/components/react/ui/IconButton'),
  ...await import('@/components/react/ui/RowFrame'),
  ...await import('@/components/react/remote/DevicePairing'),
  useAccount: () => account,
  usePermissionPreference: () => ({ mode: 'autoReview', ready: true, remember: async () => {} }),
  useOpenFeatureDetail: () => vi.fn(),
  useConnectedDevices: () => noDevices,
  useAddableDevices: () => addableDevices,
  useFeatureViewActive: () => viewActive.value,
  useServerSetupSession: () => serverSetupState,
  ServerSetupPanel: () => h('div', { 'data-server-setup-panel': true }, 'Server setup inline'),
}))

// SDK 是运行时由加载器提供的公开入口；组件仍用应用的真实 Radix 封装，不替换弹窗行为。
vi.mock('../packages/plugin-sdk/lib/app.js', async () => ({
  ...await import('@/components/react/ui/Dialog'),
  ...await import('@/components/react/ui/Button'),
  ...await import('@/components/react/ui/Input'),
  ...await import('@/components/react/ui/DropdownMenu'),
  ...await import('@/components/react/ui/HoverCard'),
  ...await import('@/components/react/ui/Tooltip'),
  ...await import('@/components/react/ui/Badge'),
  ...await import('@/components/react/ui/StatusDot'),
  ...await import('@/components/react/ui/Spinner'),
  ...await import('@/components/react/ui/Notice'),
  ...await import('@/components/react/ui/SurfaceCard'),
  ...await import('@/components/react/ui/Switch'),
  ...await import('@/components/react/ui/FeaturePage'),
  ...await import('@/components/react/ui/SegmentedControl'),
  ...await import('@/components/react/settings/SettingsPage'),
  ...await import('@/components/react/settings/SettingsGroup'),
  ...await import('@/components/react/settings/SettingsRow'),
  useFeatureActions: () => ({ openView }),
  useMessages: (scope: unknown) => scope,
  useShellNotice: () => notice,
}))

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  viewActive.value = false
  serverSetupState.active = false
  serverSetupState.cancel.mockClear()
  noDevices.retry.mockClear()
  noDevices.remove.mockClear()
  noDevices.openChat.mockClear()
  noDevices.newChat.mockClear()
  Object.assign(noDevices, { supported: false, canAddServer: false, devices: [], loadFailed: false })
  addableDevices.devices = []
  addableDevices.failed = false
  addableDevices.adding = null
  addableDevices.deleting = null
  addableDevices.add.mockClear()
  addableDevices.deleteDevice.mockReset()
  addableDevices.deleteDevice.mockResolvedValue(true)
  notice.showNotice.mockClear()
  for (const f of cleanups.splice(0).reverse()) await f()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
  account.user = { id: 'a', activeCompanyId: 'c' }
  account.signIn.mockClear()
})

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function makeScope() {
  return {
    t: (key: string, args: Record<string, unknown> = {}) => {
      let text: any = zh
      for (const k of key.split('.')) text = text[k]
      return String(text).replace(/\{(\w+)\}/g, (_, k) => String(args[k]))
    },
    n: String,
    d: () => '2024/10/28 12:30',
    locale: () => 'zh-CN',
  } as unknown as MessageScope
}

async function fixture({ page = false, settings = false } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  viewActive.value = page
  const a = createApplication(applicationFixture().services)
  await a.ready
  let emit!: (state: RemoteControlState) => void
  const runtime = createRemoteControl(vi.fn(), vi.fn())
  const port: ControlPort = {
    watch: handler => { emit = handler; return () => {} },
    turnOn: vi.fn(async () => {}),
    turnOff: vi.fn(async () => {}),
    setPairing: vi.fn(async () => {}),
    respondPairing: vi.fn(async (): Promise<RemotePairingAnswer> => 'approved'),
    revokeDevice: vi.fn(async () => {}),
    disconnectConnection: vi.fn(async () => true),
    setPermissionMode: vi.fn(async () => {}),
    entryCode: vi.fn(async () => 'data:image/png;base64,proof'),
  }
  runtime.bind(port)
  runtime.setIdentity(JSON.stringify(['a', 'c']))
  runtime.setPreference('autoReview', true, async () => {})
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const scope = makeScope()
  const Pairing = createPairingDialog(runtime, scope)
  const Rail = createRailEntry(runtime, scope)
  const Page = createDevicesPage(runtime, createPeerSharing(vi.fn()), scope)
  const Settings = createSettings(runtime, scope)
  function Probe() {
    const armed = useEscapeStop(a, 's', true)
    return h('output', null, String(armed))
  }
  const stop = vi.spyOn(a.sending, 'stop')
  vi.spyOn(a, 'isSessionVisible').mockReturnValue(true)
  a.chat.store.setState({ sessions: new Map([['s', { running: true } as never]]) })
  const render = () =>
    act(async () =>
      root.render(
        h(
          StrictMode,
          null,
          h(
            ApplicationProvider,
            { application: a },
            h(
              CoreMessagesProvider,
              { messages: a.foundation.messages },
              h(
                TooltipProvider,
                null,
                h(Probe),
                h(Rail),
                page && h(Page),
                h(Pairing),
                settings && h(Settings),
              ),
            ),
          ),
        ),
      ),
    )
  await render()
  const host: RemoteControlState = {
    enabled: true,
    pairing: 'required',
    connection: 'connected',
    connectedAt: 1_700_000_000_000,
    localDevice: {
      name: 'Work-MacBook.local',
      os: 'macos',
      arch: 'aarch64',
      appVersion: '0.15.0',
      localIp: '192.168.1.42',
      unattended: false,
    },
    serverId: 'server',
    permissionMode: 'autoReview',
    drivenSessionIds: [],
    activeConnections: [],
    pairingRequests: [],
    trustedDevices: [],
    join: null,
  }
  const push = (changes: Partial<RemoteControlState> = {}) => act(async () => emit({ ...host, ...changes }))
  cleanups.push(async () => {
    await act(async () => root.unmount())
    runtime.dispose()
    a.dispose()
  })
  return { runtime, port, render, push, stop, container, scope }
}

async function click(button: Element) {
  await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}
const button = (text: string) => [...document.querySelectorAll('button')].find(el => el.textContent?.trim() === text)!
/** 点「设备」页的一个标签。 */
const openTab = (tab: 'main' | 'access') => click(document.querySelector(`[role="tab"][data-segmented-value="${tab}"]`)!)
/** 一台加过的远程设备。 */
const remoteDevice = (id: string, status: unknown, extra: Record<string, unknown> = {}) => ({
  id, name: id, os: 'linux', arch: 'x86_64', appVersion: null, localIp: null, unattended: false, connectedAt: null, projectCount: 0, sessionCount: 0, status, pending: 0, issues: [], ...extra,
})

it('设备专属页：二维码默认收起，展开后失败可原地重试且被接管时隐藏并失去驱动权', async () => {
  const f = await fixture({ page: true })
  vi.mocked(f.port.entryCode).mockRejectedValueOnce(new Error('network'))
  await f.push({ drivenSessionIds: ['s'] })
  expect(document.querySelector('[data-qr-section]')?.getAttribute('data-expanded')).toBe('false')
  expect(f.port.entryCode).toHaveBeenCalledTimes(0)

  await click(button(zh.connect.showQr))
  expect(document.body.textContent).toContain(zh.qrFailed)
  await click(button(zh.retry))
  expect(f.port.entryCode).toHaveBeenCalledTimes(2)
  expect(document.querySelector(`img[alt="${zh.qrAlt}"]`)).not.toBeNull()
  expect(f.runtime.drives('s')).toBe(true)

  await f.push({ connection: 'replaced', drivenSessionIds: ['s'] })
  expect(document.querySelector(`img[alt="${zh.qrAlt}"]`)).toBeNull()
  expect(f.runtime.drives('s')).toBe(false)
  expect(document.body.textContent).toContain(zh.qrReplaced)
})

it('设备专属页：默认行精简展示，系统/版本/IP 与项目统计通过 HoverCard 呈现', async () => {
  vi.useFakeTimers()
  noDevices.supported = true
  noDevices.devices = [remoteDevice('remote-1', { kind: 'ready' }, { name: 'OFFICE-PC', os: 'windows', appVersion: '0.16.2', localIp: '10.0.0.8', connectedAt: 1_700_000_000_000, projectCount: 3, sessionCount: 9 })]
  const f = await fixture({ page: true })
  await f.push()
  const showDetails = (row: Element) => act(async () => {
    row.querySelector<HTMLElement>('[tabindex="0"]')!.focus()
    vi.advanceTimersByTime(300)
  })

  // 主行不常驻堆叠 IP、版本与项目统计，保持低密度扫描；聚焦设备区后展开
  const remoteRow = document.querySelector('[data-connected-device="remote-1"]')!
  expect(remoteRow.textContent).toContain('OFFICE-PC')
  expect(remoteRow.textContent).not.toContain('10.0.0.8')
  expect(remoteRow.textContent).not.toContain('3 个项目')
  await showDetails(remoteRow)
  expect(document.body.textContent).toContain('10.0.0.8')
  expect(document.body.textContent).toContain('3 个项目')
  expect(document.body.textContent).toContain('9 条对话')

  await openTab('access')
  const localRow = document.querySelector('[data-local-device]')!
  expect(localRow.textContent).toContain('Work-MacBook')
  expect(localRow.textContent).not.toContain('192.168.1.42')
  expect(localRow.textContent).not.toContain('v0.15.0')
  await showDetails(localRow)
  expect(document.body.textContent).toContain('192.168.1.42')
  expect(document.body.textContent).toContain('v0.15.0')
})

it('接入同账号设备：仅对离线设备提供删除入口，确认后注销并提示结果', async () => {
  noDevices.supported = true
  addableDevices.devices = [
    { id: 'srv-online', name: 'laptop', os: 'macos', arch: 'aarch64', appVersion: '0.16.2', online: true, lastOnlineAt: null },
    { id: 'srv-offline', name: 'b80ba1380f20', os: 'linux', arch: 'x86_64', appVersion: '0.16.1', online: false, lastOnlineAt: 1_700_000_000_000 },
  ]
  const f = await fixture({ page: true })
  await f.push()
  await act(async () => f.runtime.setPageView('add'))

  // 在线设备不展示删除按钮
  expect(document.querySelector('[data-delete-offline-device="srv-online"]')).toBeNull()

  // 展开离线设备分组后可见离线设备的删除按钮
  await click(button(zh.connected.offlineGroup.replace('{count}', '1')))
  const deleteBtn = document.querySelector('[data-delete-offline-device="srv-offline"]')!
  expect(deleteBtn).not.toBeNull()

  // 点击弹出二次确认框，取消时不调用删除
  await click(deleteBtn)
  expect(document.body.textContent).toContain(zh.connected.deleteOfflineConfirmTitle.replace('{device}', 'b80ba1380f20'))
  await click(button(zh.cancel))
  expect(addableDevices.deleteDevice).not.toHaveBeenCalled()

  // 再次打开并确认删除
  await click(deleteBtn)
  await click(button(zh.connected.deleteOfflineConfirm))
  expect(addableDevices.deleteDevice).toHaveBeenCalledWith('srv-offline')
  expect(notice.showNotice).toHaveBeenCalledWith('success', zh.connected.deletedOfflineNotice.replace('{device}', 'b80ba1380f20'))

  // 删除失败时提示错误
  addableDevices.deleteDevice.mockResolvedValueOnce(false)
  await click(deleteBtn)
  await click(button(zh.connected.deleteOfflineConfirm))
  expect(notice.showNotice).toHaveBeenLastCalledWith('error', zh.connected.deleteOfflineFailed.replace('{device}', 'b80ba1380f20'))

  // 接入后回到列表，看它连上
  await click(button(zh.connected.addOne))
  expect(addableDevices.add).toHaveBeenCalledWith('srv-online')
  expect(f.runtime.getSnapshot().pageView).toBe('main')
})

const deviceRow = (id: string) => document.querySelector(`[data-connected-device="${id}"]`)!
const rowButton = (id: string, text: string) => [...deviceRow(id).querySelectorAll('button')].find(el => el.textContent?.trim() === text)

it('我控制的设备：等配对的 Linux 设备给出终端命令与剩余时间，桌面设备只给验证码；主操作是重新连接，不给去对话', async () => {
  const pairing = { kind: 'pairing', code: '836587', expiresAt: Date.now() + 120_000 }
  noDevices.supported = true
  noDevices.devices = [remoteDevice('server', pairing), remoteDevice('laptop', pairing, { os: 'macos' }), remoteDevice('old-server', pairing, { appVersion: '0.16.10' })]
  const f = await fixture({ page: true })
  await f.push()
  const code = (id: string) => document.querySelector(`[data-device-pairing-code="${id}"]`)!
  for (const id of ['server', 'laptop', 'old-server']) {
    expect(code(id).textContent).toContain('836 587')
    expect(code(id).querySelector('[data-pairing-expires]')).not.toBeNull()
    expect(rowButton(id, zh.connected.reconnect)).toBeDefined()
    expect(rowButton(id, zh.connected.openChat)).toBeUndefined()
  }
  expect(code('server').querySelector('code')?.textContent).toBe('ftai pair 836587')
  expect(code('laptop').querySelector('code')).toBeNull()
  expect(code('old-server').querySelector('code')?.textContent).toBe('ftai remote pair')

  await click(rowButton('server', zh.connected.reconnect)!)
  expect(noDevices.retry).toHaveBeenCalledWith('server')
  expect(noDevices.openChat).not.toHaveBeenCalled()
})

it('我控制的设备：在线的可以去对话或新建对话，正在连接的等连上才能点，没连上的写明原因、主操作是重新连接', async () => {
  noDevices.supported = true
  noDevices.devices = [
    remoteDevice('online', { kind: 'ready' }),
    remoteDevice('joining', { kind: 'connecting' }),
    remoteDevice('offline', { kind: 'failed', reason: '设备离线', retrying: false }),
  ]
  const f = await fixture({ page: true })
  await f.push()
  const newChat = (id: string) => deviceRow(id).querySelector<HTMLButtonElement>(`button[aria-label="${zh.connected.newChatLabel.replace('{device}', id)}"]`)!
  expect(rowButton('joining', zh.connected.openChat)!.disabled).toBe(true)
  expect(newChat('joining').disabled).toBe(true)
  await click(rowButton('online', zh.connected.openChat)!)
  expect(noDevices.openChat).toHaveBeenCalledExactlyOnceWith('online')
  await click(newChat('online'))
  expect(noDevices.newChat).toHaveBeenCalledExactlyOnceWith('online')

  expect(deviceRow('offline').textContent).toContain('设备离线')
  expect(rowButton('offline', zh.connected.openChat)).toBeUndefined()
  expect(newChat('offline').disabled).toBe(true)
  await click(rowButton('offline', zh.connected.reconnect)!)
  expect(noDevices.retry).toHaveBeenCalledExactlyOnceWith('offline')
})

it('我控制的设备：服务器有要处理的问题时占一行，展开给出各项的修复命令；没有命令能修的只说明', async () => {
  noDevices.supported = true
  noDevices.devices = [
    remoteDevice('healthy', { kind: 'ready' }),
    remoteDevice('one', { kind: 'ready' }, { issues: [{ kind: 'sandboxUnusable', command: null }] }),
    remoteDevice('two', { kind: 'ready' }, { issues: [{ kind: 'sandboxMissing', command: 'install && restart' }, { kind: 'autostartNeedsLinger', command: 'enable-linger me' }] }),
  ]
  const f = await fixture({ page: true })
  await f.push()
  const issues = (id: string) => document.querySelector(`[data-connected-device="${id}"] [data-device-issues]`)
  expect(issues('healthy')).toBeNull()
  // 只有一项时直接说是什么
  const toggle = (id: string) => issues(id)!.querySelector('[aria-expanded]')!
  expect(toggle('one').textContent).toBe(zh.issues.sandboxUnusable.title)
  expect(toggle('two').textContent).toContain('2')
  expect(issues('two')!.querySelector('code')).toBeNull()

  await click(toggle('one'))
  expect(issues('one')!.querySelector('[data-device-issue="sandboxUnusable"]')).not.toBeNull()
  expect(issues('one')!.querySelector('code')).toBeNull()

  await click(toggle('two'))
  expect(toggle('two').getAttribute('aria-expanded')).toBe('true')
  expect([...issues('two')!.querySelectorAll('[data-device-issue]')].map((item) => [item.getAttribute('data-device-issue'), item.querySelector('code')?.textContent])).toEqual([
    ['sandboxMissing', 'install && restart'],
    ['autostartNeedsLinger', 'enable-linger me'],
  ])
  await click(toggle('two'))
  expect(issues('two')!.querySelector('code')).toBeNull()
})

it('两个标签各管一件事：默认是我控制的设备，访问本机的内容只在另一个标签里；切走时收起二维码', async () => {
  Object.assign(noDevices, { supported: true, canAddServer: true, devices: [remoteDevice('online', { kind: 'ready' })] })
  const f = await fixture({ page: true })
  await f.push()
  const selected = () => document.querySelector('[role="tab"][aria-selected="true"]')!
  const panel = () => document.querySelector('[role="tabpanel"]')!
  expect(selected().textContent).toBe(zh.center.tabs.controlled)
  expect(panel().getAttribute('aria-labelledby')).toBe(selected().id)
  expect(deviceRow('online')).not.toBeNull()
  expect(document.querySelector('[data-local-device]')).toBeNull()

  await openTab('access')
  expect(selected().textContent).toBe(zh.center.tabs.access)
  expect(panel().getAttribute('aria-labelledby')).toBe(selected().id)
  expect(deviceRow('online')).toBeNull()
  expect(document.querySelector('[data-local-device]')).not.toBeNull()
  // 接入设备的操作属于另一个标签
  expect(button(zh.connected.addServer)).toBeUndefined()
  await click(button(zh.connect.showQr))
  expect(f.runtime.getSnapshot().open).toBe(true)

  await openTab('main')
  expect(f.runtime.getSnapshot()).toMatchObject({ open: false, qr: null })
})

it('标签行右侧的接入操作：可接入的在线设备带数量，向导进行中时换成继续配置', async () => {
  Object.assign(noDevices, { supported: true, canAddServer: true, devices: [remoteDevice('online', { kind: 'ready' })] })
  const candidate = { id: 'a', name: 'a', os: 'linux', arch: '', appVersion: null, online: true, lastOnlineAt: null }
  addableDevices.devices = [candidate, { ...candidate, id: 'b' }, { ...candidate, id: 'c', online: false }]
  const f = await fixture({ page: true })
  await f.push()
  await click(button(zh.connected.addServer))
  expect(document.querySelector('[data-server-setup-panel]')).not.toBeNull()

  serverSetupState.active = true
  await act(async () => f.runtime.setPageView('main'))
  expect(button(zh.connected.addServer)).toBeUndefined()
  await click(button(zh.center.resumeServerSetup))
  expect(f.runtime.getSnapshot().pageView).toBe('addServer')

  await act(async () => f.runtime.setPageView('main'))
  const account = [...document.querySelectorAll('button')].find(el => el.textContent?.startsWith(zh.connected.addAccountDevice))!
  expect(account.textContent).toContain(zh.connected.addableOnline.replace('{count}', '2'))
  // 主页不再列出可接入的设备
  expect(document.querySelector('[data-addable-device]')).toBeNull()
  await click(account)
  expect(document.querySelectorAll('[data-addable-device]')).toHaveLength(2)
})

it('一台设备都没有时给两种接入方式，各只出现一次；没登录时先登录，读不出来时给重试而不当作没有', async () => {
  Object.assign(noDevices, { supported: true, canAddServer: true })
  const f = await fixture({ page: true })
  await f.push()
  expect(document.body.textContent).toContain(zh.connected.emptyTitle)
  // 引导里已经有入口，标签行右侧不再重复
  expect(button(zh.connected.addServer)).toBeUndefined()
  await click(button(zh.connected.addServerAction))
  expect(f.runtime.getSnapshot().pageView).toBe('addServer')
  await act(async () => f.runtime.setPageView('main'))
  await click(button(zh.connected.discoverAction))
  expect(f.runtime.getSnapshot().pageView).toBe('add')

  await act(async () => f.runtime.setPageView('main'))
  noDevices.loadFailed = true
  await f.render()
  expect(document.body.textContent).not.toContain(zh.connected.emptyTitle)
  await click(button(zh.retry))
  expect(noDevices.reload).toHaveBeenCalled()
  expect(button(zh.connected.addServer)).toBeDefined()

  noDevices.loadFailed = false
  account.user = null
  await f.render()
  expect(document.body.textContent).not.toContain(zh.connected.emptyTitle)
  await click(button(zh.signIn))
  expect(account.signIn).toHaveBeenCalled()
})

it('来访配对在每个标签与子页的顶部都能处理，「允许访问本机」标签带待处理数', async () => {
  Object.assign(noDevices, { supported: true, canAddServer: true })
  const f = await fixture({ page: true })
  const request = (requestId: string, deviceName: string) => ({ requestId, deviceName, expiresAt: Date.now() + 120_000 })
  const pairingRequests = [request('r1', 'phone'), request('r2', 'tablet')]
  await f.push({ pairingRequests })
  const waiting = () => document.querySelector('[role="tab"][data-segmented-value="access"]')!.textContent
  for (const view of ['main', 'access', 'add', 'addServer'] as const) {
    await act(async () => f.runtime.setPageView(view))
    expect(document.querySelector('[data-incoming-pairing] [data-inline-pairing="r1"]')).not.toBeNull()
    // 页内已经给了，不再弹窗
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  }
  await act(async () => f.runtime.setPageView('main'))
  expect(waiting()).toContain(zh.pairing.deferred.replace('{count}', '2'))

  // 停在「我控制的设备」就能答复，轮到下一台
  const input = document.querySelector<HTMLInputElement>('[data-inline-pairing="r1"] input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '123456')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(button(zh.pairing.approve))
  expect(f.port.respondPairing).toHaveBeenCalledExactlyOnceWith('r1', '123456')
  await f.push({ pairingRequests: pairingRequests.slice(1) })
  expect(f.runtime.getSnapshot().pageView).toBe('main')
  expect(document.querySelector('[data-inline-pairing="r2"]')).not.toBeNull()

  // 放到稍后处理的也留在顶部，可以找回
  await act(async () => f.runtime.deferPairing(f.runtime.getSnapshot().currentPairing!))
  expect(document.querySelector('[data-inline-pairing]')).toBeNull()
  expect(waiting()).toContain(zh.pairing.deferred.replace('{count}', '1'))
  await click(button(zh.pairing.resumeAction))
  expect(document.querySelector('[data-inline-pairing="r2"]')).not.toBeNull()

  await f.push({ pairingRequests: [] })
  await act(async () => f.runtime.dismissPairingResult())
  expect(document.querySelector('[data-incoming-pairing]')).toBeNull()
  expect(waiting()).toBe(zh.center.tabs.access)
})

it('打开设备页默认停在我控制的设备，进行中的服务器向导保留；从设置进来时停在允许访问本机', async () => {
  const f = await fixture({ settings: true })
  const at = () => f.runtime.getSnapshot().pageView
  for (const view of ['access', 'add'] as const) {
    f.runtime.setPageView(view)
    f.runtime.enterPage()
    expect(at()).toBe('main')
  }
  f.runtime.setPageView('addServer')
  f.runtime.enterPage()
  expect(at()).toBe('addServer')

  // 导航在打开视图时调用 onOpen
  openView.mockImplementationOnce(() => { f.runtime.enterPage(); return true })
  await click(button(zh.settings.openDevicesPage))
  expect(at()).toBe('access')
  f.runtime.enterPage()
  expect(at()).toBe('main')
})

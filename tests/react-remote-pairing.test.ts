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
  reveal: vi.fn(),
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
  noDevices.reveal.mockClear()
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
      name: 'ZhangYao-MacBook.local',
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
  noDevices.devices = [
    {
      id: 'remote-1',
      name: 'ZY_BUILD_WIN',
      os: 'windows',
      arch: 'x86_64',
      appVersion: '0.16.2',
      localIp: '10.0.0.8',
      unattended: false,
      connectedAt: 1_700_000_000_000,
      projectCount: 3,
      sessionCount: 9,
      status: { kind: 'ready' },
      pending: 0,
    },
  ]
  try {
    const f = await fixture({ page: true })
    await f.push()

    // 主行不常驻堆叠 IP、版本与项目统计，保持低密度扫描
    const localRow = document.querySelector('[data-local-device]')!
    expect(localRow.textContent).toContain('ZhangYao-MacBook')
    expect(localRow.textContent).not.toContain('192.168.1.42')
    expect(localRow.textContent).not.toContain('v0.15.0')

    const remoteRow = document.querySelector('[data-connected-device="remote-1"]')!
    expect(remoteRow.textContent).toContain('ZY_BUILD_WIN')
    expect(remoteRow.textContent).not.toContain('10.0.0.8')
    expect(remoteRow.textContent).not.toContain('3 个项目')

    // 聚焦本机设备区后 HoverCard 展开完整元信息
    const localTrigger = localRow.querySelector<HTMLElement>('[tabindex="0"]')!
    await act(async () => {
      localTrigger.focus()
      vi.advanceTimersByTime(300)
    })
    expect(document.body.textContent).toContain('192.168.1.42')
    expect(document.body.textContent).toContain('v0.15.0')

    // 切到远程设备区后 HoverCard 展开系统、IP 与项目/对话数
    const remoteTrigger = remoteRow.querySelector<HTMLElement>('[tabindex="0"]')!
    await act(async () => {
      localTrigger.blur()
      remoteTrigger.focus()
      vi.advanceTimersByTime(300)
    })
    expect(document.body.textContent).toContain('10.0.0.8')
    expect(document.body.textContent).toContain('3 个项目')
    expect(document.body.textContent).toContain('9 条对话')
  } finally {
    noDevices.supported = false
    noDevices.devices = []
  }
})

it('设备专属页：同账号设备列表仅对离线设备提供删除入口，确认后注销并提示结果', async () => {
  noDevices.supported = true
  noDevices.devices = []
  addableDevices.devices = [
    {
      id: 'srv-online',
      name: 'FtZhangJiaCheng',
      os: 'macos',
      arch: 'aarch64',
      appVersion: '0.16.2',
      online: true,
      lastOnlineAt: null,
    },
    {
      id: 'srv-offline',
      name: 'b80ba1380f20',
      os: 'linux',
      arch: 'x86_64',
      appVersion: '0.16.1',
      online: false,
      lastOnlineAt: 1_700_000_000_000,
    },
  ]
  try {
    const f = await fixture({ page: true })
    await f.push()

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
    expect(notice.showNotice).toHaveBeenCalledWith(
      'success',
      zh.connected.deletedOfflineNotice.replace('{device}', 'b80ba1380f20'),
    )

    // 删除失败时提示错误
    addableDevices.deleteDevice.mockResolvedValueOnce(false)
    await click(deleteBtn)
    await click(button(zh.connected.deleteOfflineConfirm))
    expect(notice.showNotice).toHaveBeenLastCalledWith(
      'error',
      zh.connected.deleteOfflineFailed.replace('{device}', 'b80ba1380f20'),
    )
  } finally {
    noDevices.supported = false
    noDevices.devices = []
    addableDevices.devices = []
  }
})

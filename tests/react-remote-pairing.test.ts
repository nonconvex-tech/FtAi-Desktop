// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createRemoteControl, type ControlPort } from '../packages/plugins/remote-control/src/client/react/runtime'
import { createPairingDialog } from '../packages/plugins/remote-control/src/client/react/PairingDialog'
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
  add: vi.fn(),
  reload: vi.fn(),
}))
const notice = vi.hoisted(() => ({ showNotice: vi.fn() }))

vi.mock('../packages/plugin-sdk-internal/lib/app.js', () => ({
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
  ...await import('@/components/react/ui/Tooltip'),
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
  notice.showNotice.mockClear()
  openView.mockClear()
  viewActive.value = false
  serverSetupState.active = false
  serverSetupState.cancel.mockClear()
  noDevices.supported = false
  noDevices.canAddServer = false
  noDevices.devices = []
  noDevices.retry.mockClear()
  noDevices.remove.mockClear()
  noDevices.reveal.mockClear()
  addableDevices.devices = []
  addableDevices.failed = false
  addableDevices.adding = null
  addableDevices.add.mockClear()
  for (const f of cleanups.splice(0).reverse()) await f()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
  account.user = { id: 'a', activeCompanyId: 'c' }
  account.signIn.mockClear()
})

const request = (id: string) => ({ requestId: id, deviceId: id, deviceName: id, expiresAt: Date.now() + 120000 })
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
  const Page = createDevicesPage(runtime, scope)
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
async function esc() {
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
}
async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const button = (text: string) => [...document.querySelectorAll('button')].find(el => el.textContent?.trim() === text)!

it('非设备页时弹出全局配对框，允许成功提示，Esc 为稍后处理且不武装停止', async () => {
  const f = await fixture({ page: false })
  await f.push({ pairingRequests: [request('first'), request('second')] })
  expect(document.querySelector('[role=dialog]')?.textContent).not.toMatch(/\d{3} \d{3}/)
  const input = () => document.querySelector<HTMLInputElement>('[role=dialog] input')!
  await typeInto(input(), '123 45')
  expect(button('允许').disabled).toBe(true)
  await typeInto(input(), '123 456')
  await click(button('允许'))
  expect(f.port.respondPairing).toHaveBeenCalledExactlyOnceWith('first', '123456')
  expect(notice.showNotice).toHaveBeenCalledExactlyOnceWith('success', '已授权「first」，后续连接免验证')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('second')
  expect(input().value).toBe('')
  await esc()
  expect(f.port.respondPairing).toHaveBeenCalledOnce()
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(f.container.querySelector('output')?.textContent).toBe('false')
  expect(f.stop).not.toHaveBeenCalled()
})

it('左下角入口点击直接打开设备专属页并展示状态徽章与读屏描述', async () => {
  const f = await fixture({ page: false })
  await f.push()
  const entry = document.querySelector<HTMLButtonElement>('button[aria-label="设备 · 已连接"]')!
  expect(entry).not.toBeNull()
  expect(document.getElementById(entry.getAttribute('aria-describedby')!)?.textContent).toBe(zh.entryHint)
  await click(entry)
  expect(openView).toHaveBeenCalledOnce()
})

it('设备专属页：未连接过手机时二维码默认展开，已连接过手机时默认收起并可原地展开', async () => {
  const f = await fixture({ page: true })
  // 未配对过任何手机：默认展开并自动取码
  await f.push({ trustedDevices: [] })
  expect(document.querySelector('[data-qr-section]')?.getAttribute('data-expanded')).toBe('true')
  expect(document.querySelector(`img[alt="${zh.qrAlt}"]`)).not.toBeNull()
  // 展示完整本机身份（去 .local 后缀、OS/架构、版本号、局域网 IP）
  expect(document.body.textContent).toContain('ZhangYao-MacBook')
  expect(document.body.textContent).toContain('macOS · ARM64')
  expect(document.body.textContent).toContain('v0.15.0')
  expect(document.body.textContent).toContain('IP 192.168.1.42')

  // 有已配对手机后：默认收起，不渲染二维码图片
  await f.push({
    trustedDevices: [{ deviceId: 'phone-1', deviceName: 'iPhone 16 Pro', pairedAt: 1, lastSeenAt: 1 }],
  })
  expect(document.querySelector('[data-qr-section]')?.getAttribute('data-expanded')).toBe('false')
  expect(document.querySelector(`img[alt="${zh.qrAlt}"]`)).toBeNull()

  // 手动点「展开二维码」原地展开
  await click(button(zh.connect.showQr))
  expect(document.querySelector('[data-qr-section]')?.getAttribute('data-expanded')).toBe('true')
  expect(document.querySelector(`img[alt="${zh.qrAlt}"]`)).not.toBeNull()
})

it('设备专属页：内联处理待确认配对、展示活跃连接并支持断开连接而不移除授权', async () => {
  const f = await fixture({ page: true })
  await f.push({
    pairingRequests: [request('incoming-phone')],
    activeConnections: [
      {
        connectionId: 42,
        deviceId: 'phone-1',
        deviceName: 'iPhone 16 Pro',
        clientName: 'WeChat Mini',
        clientVersion: '2.1.0',
        trusted: true,
        connectedAt: 1_700_000_000_000,
        lastActiveAt: 1_700_000_060_000,
        activeSessionCount: 2,
      },
    ],
    trustedDevices: [
      { deviceId: 'phone-1', deviceName: 'iPhone 16 Pro', pairedAt: 1, lastSeenAt: 1 },
    ],
  })
  // 设备页内不弹全局遮罩 Dialog，直接内联渲染配对输入卡
  expect(document.querySelector('[role=dialog]')).toBeNull()
  const inlineCard = document.querySelector('[data-inline-pairing="incoming-phone"]')!
  expect(inlineCard).not.toBeNull()
  await typeInto(inlineCard.querySelector('input')!, '654321')
  await click(button('允许'))
  expect(f.port.respondPairing).toHaveBeenCalledExactlyOnceWith('incoming-phone', '654321')

  // 活跃连接行与已授权设备「当前在线」标记
  expect(document.querySelector('[data-active-connection="42"]')?.textContent).toContain('WeChat Mini 2.1.0')
  expect(document.querySelector('[data-trusted-device="phone-1"]')?.textContent).toContain(zh.devices.onlineNow)
  expect(document.querySelector('[data-trusted-device="phone-1"]')?.textContent).toContain('配对于')
  await click(button(zh.activeConnections.disconnect))
  expect(f.port.disconnectConnection).toHaveBeenCalledExactlyOnceWith(42)

  // 移除授权仍需二次确认
  await click(document.querySelector('button[aria-label="移除「iPhone 16 Pro」"]')!)
  expect(f.port.revokeDevice).not.toHaveBeenCalled()
  const confirmBtn = [...document.querySelectorAll('[role=dialog] button')].find(el => el.textContent?.trim() === zh.devices.confirm)!
  await click(confirmBtn)
  expect(f.port.revokeDevice).toHaveBeenCalledExactlyOnceWith('phone-1')
})

it('设备专属页：被接管时隐藏二维码并失去驱动权；二维码失败可原地重试', async () => {
  const f = await fixture({ page: true })
  vi.mocked(f.port.entryCode).mockRejectedValueOnce(new Error('network'))
  await f.push({ drivenSessionIds: ['s'] })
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

it('设备专属页：展示远程设备完整信息与内联 6 位配对码，并支持页内切入添加设备与 Linux 服务器向导', async () => {
  noDevices.supported = true
  noDevices.canAddServer = true
  noDevices.devices = [
    {
      id: 'd1',
      name: 'gpu-node-01',
      os: 'linux',
      arch: 'x86_64',
      appVersion: '0.15.0',
      localIp: '10.0.8.15',
      unattended: true,
      connectedAt: 1_700_000_000_000,
      projectCount: 3,
      sessionCount: 8,
      status: { kind: 'ready' },
      pending: 2,
    },
    {
      id: 'd2',
      name: 'ZY_BUILD_WIN',
      os: 'windows',
      arch: 'x86_64',
      appVersion: null,
      localIp: null,
      unattended: false,
      connectedAt: null,
      projectCount: 0,
      sessionCount: 0,
      status: { kind: 'pairing', code: '482915' },
      pending: 0,
    },
  ]
  addableDevices.devices = [
    { id: 'd3', name: 'Office Mac', os: 'macos', arch: 'aarch64', appVersion: '0.15.0', online: true, lastOnlineAt: null },
  ]
  const f = await fixture({ page: true })
  await f.push({ enabled: false, connection: 'disabled', serverId: null })

  // 即使本机被控开关关闭，远程设备区域仍然完整展示
  const row1 = document.querySelector('[data-connected-device="d1"]')!
  expect(row1.textContent).toContain('gpu-node-01')
  expect(row1.textContent).toContain('Linux · x64')
  expect(row1.textContent).toContain('后台服务')
  expect(row1.textContent).toContain('v0.15.0')
  expect(row1.textContent).toContain('IP 10.0.8.15')
  expect(row1.textContent).toContain('3 个项目 · 8 条对话')
  expect(row1.textContent).toContain('2 条待处理')
  // 等待配对的设备直接在行内展示 6 位配对码
  expect(document.querySelector('[data-device-pairing-code="d2"]')?.textContent).toContain('482 915')

  // 点击页头「添加设备」进入页内子视图，再进入保活 Linux 服务器向导
  await click(button(zh.connected.add))
  expect(f.runtime.getSnapshot().pageView).toBe('add')
  await click(button(zh.connected.addServerAction))
  expect(f.runtime.getSnapshot().pageView).toBe('addServer')
  expect(document.querySelector('[data-server-setup-panel]')).not.toBeNull()
})

it('设置页只有配对方式一行：关着时也能改，只存配对方式、不开启', async () => {
  const f = await fixture({ page: false, settings: true })
  await f.push({ enabled: false, connection: 'disabled', serverId: null })
  const toggle = () => document.querySelector<HTMLButtonElement>(`[role=switch][aria-label="${zh.settings.pairing}"]`)
  expect(document.querySelectorAll('[role=switch]')).toHaveLength(1)
  expect(toggle()?.getAttribute('aria-checked')).toBe('true')
  await click(toggle()!)
  expect(f.port.setPairing).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(zh.pairingOff.description)
  await click(button(zh.pairingOff.confirm))
  expect(f.port.setPairing).toHaveBeenCalledExactlyOnceWith('none')
  expect(f.port.turnOn).not.toHaveBeenCalled()

  await f.push({ pairing: 'none' })
  expect(toggle()?.getAttribute('aria-checked')).toBe('false')
  await click(toggle()!)
  expect(f.port.setPairing).toHaveBeenLastCalledWith('required')
  expect(f.port.turnOn).not.toHaveBeenCalled()
})

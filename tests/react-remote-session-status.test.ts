// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatIntro } from '@/components/react/chat/ChatIntro'
import { Composer } from '@/components/react/chat/Composer'
import { SendControls } from '@/components/react/chat/SendControls'
import { SendStatus } from '@/components/react/chat/SendStatus'
import { ProjectPicker } from '@/components/react/sidebar/ProjectPicker'
import type { RemoteDevice, RemoteDeviceState } from '@/services/remote-devices.service'
import type { RemoteDevicesServices } from '@/stores/react/remote-devices'
import { deviceErrorKey, deviceIssues, pairingCommand, pairingMethod } from '@/lib/remote-device-status'
import { applicationFixture, hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'

/**
 * 远程会话里设备的连接状态：没连上时输入框上方的状态卡说明原因并给出路，
 * 发送按钮说明为什么发不了；连上后状态行消失。
 */
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

async function fixture() {
  const f = applicationFixture()
  let publish: (devices: readonly RemoteDeviceState[]) => void = () => {}
  const remoteDevices: RemoteDevicesServices = {
    supported: vi.fn(async () => true),
    available: vi.fn(async (): Promise<RemoteDevice[]> => []),
    deleteServer: vi.fn(async () => {}),
    onChanged: vi.fn((handler) => { publish = handler; handler([]); return () => {} }),
    add: vi.fn(async () => {}),
    startJoin: vi.fn(async () => ({ joinId: 'j', code: 'C', expiresIn: 600 })),
    onJoinEvent: vi.fn(() => new Promise<void>(() => {})),
    remove: vi.fn(async () => {}),
    retry: vi.fn(),
    resume: vi.fn(),
    reload: vi.fn(),
    setAvailable: vi.fn(),
  }
  Object.assign(f.services, { remoteDevices })
  const r = await renderFixture(f); cleanup.push(r.dispose)
  r.events.sessions.emit({ ready: true, sessions: [hostSession('r', { device: 'd1' })], sideChats: [] })
  r.app.workspace.selectSession('r')
  await r.app.chat.ensureHistory('r')
  const setDevice = (status: RemoteDeviceState['status'], os = 'linux', appVersion?: string) =>
    act(async () => publish([{ serverId: 'd1', name: 'build-01', os, status, ...(appVersion === undefined ? {} : { appVersion }) }]))
  const setDevices = (devices: readonly RemoteDeviceState[]) => act(async () => publish(devices))
  return { ...r, remoteDevices, setDevice, setDevices }
}

it('an unconnected device explains itself above the composer and on the send button, and the row goes once it connects', async () => {
  const f = await fixture()
  await f.setDevice({ kind: 'failed', code: 'pairing-expired', retrying: false })
  await f.render(h('div', null, h(SendStatus, { sessionId: 'r' }), h(SendControls, { sessionId: 'r' })))
  const row = f.el.querySelector('[data-remote-device-status]')!
  expect(row.textContent).toContain(f.app.foundation.messages.t('sidebar.remoteDevices.errors.pairingExpired'))
  // 配对类的停下等用户：给重试，不自动重连
  const retry = [...row.querySelectorAll('button')].find((button) => button.textContent === f.app.foundation.messages.t('sidebar.remoteDevices.retry'))!
  await act(async () => retry.click())
  expect(f.remoteDevices.retry).toHaveBeenCalledWith('d1')
  expect(f.el.querySelector('button[aria-label]:disabled')?.getAttribute('aria-label')).toBe(f.app.foundation.messages.t('sidebar.remoteDevices.notConnected', { device: 'build-01' }))

  // 被对方移除：出路是移除这台设备
  await f.setDevice({ kind: 'failed', code: 'device-revoked', retrying: false })
  expect(f.el.querySelector('[data-remote-device-status]')!.textContent).toContain(f.app.foundation.messages.t('sidebar.remoteDevices.remove'))

  await f.setDevice({ kind: 'ready', methods: [] })
  expect(f.el.querySelector('[data-remote-device-status]')).toBeNull()
})

it('while a Linux server waits to pair, the row gives the command to run there; a desktop only shows the code', async () => {
  const f = await fixture()
  const pairing = { kind: 'pairing', code: '836587', expiresAt: Date.now() + 120_000 } as const
  await f.setDevice(pairing)
  await f.render(h(SendStatus, { sessionId: 'r' }))
  const row = () => f.el.querySelector('[data-remote-device-status]')!
  expect(row().querySelector('code')?.textContent).toBe('ftai pair 836587')
  expect(row().querySelector('[data-pairing-expires]')).not.toBeNull()

  // 旧版的命令不收验证码：同一行里另外写出来
  await f.setDevice(pairing, 'linux', '0.16.10')
  expect(row().querySelector('code')?.textContent).toBe('ftai remote pair')
  expect(row().textContent).toContain('836 587')

  await f.setDevice(pairing, 'macos')
  expect(row().querySelector('code')).toBeNull()
  expect(row().textContent).toContain('836 587')
})

it('how to confirm a pairing follows the system and the version: older ftai has no command that takes the code', () => {
  const linux = (appVersion?: string | null) => pairingMethod({ os: 'linux', ...(appVersion === undefined ? {} : { appVersion }) })
  for (const old of ['0.15.11', '0.16.2', '0.16.10', '0.16.10-beta.1']) expect(linux(old), old).toBe('legacyCommand')
  for (const current of ['0.16.11', '0.16.11-beta.1', '0.17.0', '1.0.0']) expect(linux(current), current).toBe('command')
  // 不知道、认不出版本时按新版本
  for (const unknown of [undefined, null, '', 'dev']) expect(linux(unknown), String(unknown)).toBe('command')
  // 没有界面的后台服务同样在终端里确认；有桌面端的不看版本
  expect(pairingMethod({ os: 'macos', unattended: true, appVersion: '0.16.10' })).toBe('legacyCommand')
  expect(pairingMethod({ os: 'macos', unattended: false, appVersion: '0.16.10' })).toBe('screen')
  expect(pairingMethod({ os: 'windows' })).toBe('screen')

  expect(pairingCommand('command', '836587')).toBe('ftai pair 836587')
  expect(pairingCommand('legacyCommand', '836587')).toBe('ftai remote pair')
  expect(pairingCommand('screen', '836587')).toBeNull()
})

/** 新对话的输入区：一份草稿、本机与两台远程设备各一个项目。 */
async function draftFixture() {
  const f = await fixture(), message = f.app.foundation.messages.t
  const project = (id: string, device?: string) => ({ id, name: `${id}-name`, folderPath: `/${id}`, createdAt: 1, updatedAt: 1, ...(device ? { device } : {}) })
  f.events.projects.emit({ ready: true, projects: [project('local'), project('remote', 'd1'), project('other', 'd2')] })
  f.app.chatNavigation.newChat(null)
  const id = f.app.workspace.store.getState().currentSessionId!, draft = () => f.app.workspace.getSession(id)!
  const picker = () => f.el.querySelector<HTMLElement>('[data-device-picker]')
  const open = async (trigger: HTMLElement) => {
    await act(async () => { trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) })
    await settleRender()
  }
  const items = () => [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role^="menuitem"]')]
  const choose = async (text: string) => { await act(async () => items().find((item) => item.textContent!.includes(text))!.click()); await settleRender() }
  const projects = async () => {
    await open(f.el.querySelector<HTMLElement>(`button[aria-label="${message('sidebar.selectProject')}"]`)!)
    const labels = items().map((item) => item.textContent!)
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await settleRender()
    return labels
  }
  return { ...f, message, id, draft, picker, open, items, choose, projects }
}
const ready = { kind: 'ready', methods: [] } as const

it('the device picker appears only with a remote device, and never for a chat that must stay on this computer', async () => {
  const f = await draftFixture()
  await f.render(h(ProjectPicker, { sessionId: f.id }))
  expect(f.picker()).toBeNull()
  await f.setDevice(ready)
  expect(f.picker()!.textContent).toBe(f.message('sidebar.thisComputer'))

  await f.render(h(ProjectPicker, { sessionId: f.app.workspace.detachedChat()! }))
  expect(f.picker()).toBeNull()
})

it('picking a device moves the draft there, and the project list follows', async () => {
  const f = await draftFixture()
  await f.setDevice(ready)
  await f.render(h(ProjectPicker, { sessionId: f.id }))
  let labels = await f.projects()
  expect(labels.some((label) => label.includes('local-name'))).toBe(true)
  expect(labels.some((label) => /remote-name|other-name/.test(label))).toBe(false)
  f.app.workspace.setPendingProject(f.id, 'local')

  await f.open(f.picker()!)
  await f.choose('build-01')
  expect(f.draft()).toMatchObject({ device: 'd1', projectId: null })
  expect(f.picker()!.textContent).toBe('build-01')
  labels = await f.projects()
  expect(labels.some((label) => label.includes('remote-name'))).toBe(true)
  expect(labels.some((label) => /local-name|other-name/.test(label))).toBe(false)
  // 添加项目也是加在这台设备上
  expect(labels).toContain(f.message('sidebar.remoteDevices.newProjectTitle', { device: 'build-01' }))
  expect(labels).not.toContain(f.message('sidebar.newProject'))

  await f.open(f.picker()!)
  await f.choose(f.message('sidebar.thisComputer'))
  expect(f.draft().device).toBeUndefined()
})

it('a device that is not connected cannot be picked: choosing it goes to where it gets fixed', async () => {
  const f = await draftFixture()
  const device = (serverId: string, name: string, status: RemoteDeviceState['status']): RemoteDeviceState => ({ serverId, name, os: 'linux', status })
  await f.setDevices([
    device('d1', 'offline-box', { kind: 'failed', code: 'device-offline', retrying: false }),
    device('d2', 'pairing-box', { kind: 'pairing', code: '836587', expiresAt: Date.now() + 120_000 }),
    device('d3', 'connecting-box', { kind: 'connecting' }),
  ])
  f.shell.sidebar.dismissPairing()
  await f.render(h(ProjectPicker, { sessionId: f.id }))
  await f.open(f.picker()!)
  expect(f.items().find((item) => item.textContent!.includes('connecting-box'))!.getAttribute('aria-disabled')).toBe('true')
  await f.choose('pairing-box')
  expect(f.shell.sidebar.store.getState().pairing).toBe('d2')
  await f.open(f.picker()!)
  await f.choose('offline-box')
  expect(f.shell.sidebar.store.getState().revealing?.serverId).toBe('d1')
  expect(f.draft().device).toBeUndefined()
})

it('a draft on a remote device names it in the input and under the title; on this computer neither does', async () => {
  const f = await draftFixture()
  await f.setDevice(ready)
  const show = () => f.render(h('div', null, h(ChatIntro, { device: f.draft().device }), h(Composer, { session: f.draft() })))
  const hint = () => f.el.querySelector('.cm-placeholder')!.textContent
  await show()
  expect(hint()).toBe(f.message('chat.composer.inputPlaceholder'))
  expect(f.el.querySelector('[data-intro-device]')).toBeNull()

  f.app.workspace.setPendingDevice(f.id, 'd1')
  await show()
  expect(hint()).toContain('build-01')
  const intro = f.el.querySelector('[data-intro-device]')!
  expect(intro.textContent).toBe('build-01')
  expect(intro.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(f.message('sidebar.remoteDevices.health.ready'))
})

it('a server that drops off says what to run there; a desktop does not get terminal commands', async () => {
  const linux = { os: 'linux' }, mac = { os: 'macos' }, daemon = { os: 'macos', unattended: true }
  for (const code of ['device-offline', 'disconnected']) {
    expect(deviceErrorKey(code, linux), code).not.toBe(deviceErrorKey(code, mac))
    expect(deviceErrorKey(code, daemon), code).toBe(deviceErrorKey(code, linux))
  }
  // 与那台机器无关的原因不分说法
  expect(deviceErrorKey('signed-out', linux)).toBe(deviceErrorKey('signed-out', mac))

  const f = await fixture()
  const offline = { kind: 'failed', code: 'device-offline', retrying: true } as const
  await f.setDevice(offline)
  await f.render(h(SendStatus, { sessionId: 'r' }))
  const text = () => f.el.querySelector('[data-remote-device-status]')!.textContent
  expect(text()).toContain('ftai status')
  expect(text()).toContain('ftai start')
  await f.setDevice(offline, 'macos')
  expect(text()).not.toContain('ftai')
})

it('only problems the host reports are issues; older hosts, unsupported systems and unknown values are not', () => {
  expect(deviceIssues({})).toEqual([])
  expect(deviceIssues({ commandSandbox: null, autostart: null })).toEqual([])
  expect(deviceIssues({ commandSandbox: 'ready', autostart: 'enabled' })).toEqual([])
  expect(deviceIssues({ commandSandbox: 'someday', autostart: 'unsupported' })).toEqual([])
  expect(deviceIssues({ commandSandbox: 'missing', sandboxInstallCommand: 'install it', autostart: 'needsLinger', autostartFixCommand: 'linger' })).toEqual([
    { kind: 'sandboxMissing', command: 'install it' },
    { kind: 'autostartNeedsLinger', command: 'linger' },
  ])
  expect(deviceIssues({ commandSandbox: 'unusable', autostart: 'off', autostartFixCommand: 'turn on' })).toEqual([
    { kind: 'sandboxUnusable', command: null },
    { kind: 'autostartOff', command: 'turn on' },
  ])
})

it('a draft on a remote device outside any project says where it runs; a project or an older host says nothing', async () => {
  const f = await draftFixture()
  const hostInfo = { appVersion: '1.0.0', os: 'linux', arch: 'x86_64', localIp: null, unattended: true, homeDir: '/home/me', defaultDir: '/home/me/FtAi', commandSandbox: null, sandboxInstallCommand: null, autostart: null, autostartFixCommand: null }
  const connected = (info: Partial<typeof hostInfo>) => f.setDevices([{ serverId: 'd1', name: 'build-01', os: 'linux', status: ready, hostInfo: { ...hostInfo, ...info } }])
  const shown = () => f.el.querySelector('[data-default-directory]')?.textContent
  await connected({})
  await f.render(h(ProjectPicker, { sessionId: f.id }))
  expect(shown()).toBeUndefined()

  await act(async () => f.app.workspace.setPendingDevice(f.id, 'd1'))
  expect(shown()).toBe(f.message('sidebar.devicePicker.defaultDirectory', { path: '~/FtAi' }))
  await act(async () => f.app.workspace.setPendingProject(f.id, 'remote'))
  expect(shown()).toBeUndefined()

  await act(async () => f.app.workspace.setPendingProject(f.id, null))
  await f.setDevices([{ serverId: 'd1', name: 'build-01', os: 'linux', status: ready }])
  expect(shown()).toBeUndefined()
})

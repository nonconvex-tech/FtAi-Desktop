// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { SendControls, SendStatus } from '@/components/react/chat/SendControls'
import type { RemoteDevice, RemoteDeviceState } from '@/services/remote-devices.service'
import type { RemoteDevicesServices } from '@/stores/react/remote-devices'
import { applicationFixture, hostSession } from './helpers/react-application'
import { renderFixture } from './helpers/react-render'

/**
 * 远程会话里设备的连接状态（docs/rust-host/remote-control.md「桌面控制端路由与边界」）：没连上时输入框上方的状态卡说明原因并给出路，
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
  const setDevice = (status: RemoteDeviceState['status']) => act(async () => publish([{ serverId: 'd1', name: 'build-01', os: 'linux', status }]))
  return { ...r, remoteDevices, setDevice }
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

it('two added devices with the same name are told apart by the end of their id', async () => {
  const f = await fixture()
  await f.render(h(SendControls, { sessionId: 'r' }))
  await act(async () => (f.remoteDevices.onChanged as ReturnType<typeof vi.fn>).mock.calls[0]![0]([
    { serverId: 'd1', name: 'build-01', os: 'linux', status: { kind: 'connecting' } },
    { serverId: 'server-a3f9', name: 'build-01', os: 'linux', status: { kind: 'ready', methods: [] } },
  ]))
  expect(f.el.querySelector('button[aria-label]:disabled')?.getAttribute('aria-label'))
    .toBe(f.app.foundation.messages.t('sidebar.remoteDevices.notConnected', { device: 'build-01 · d1' }))
})

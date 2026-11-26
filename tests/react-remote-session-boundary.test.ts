// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Workspace } from '@/components/react/chat/Workspace'
import { Outputs } from '@/components/react/chat/Outputs'
import { InteractionOverlay } from '@/components/react/chat/InteractionOverlay'
import type { RemoteDevice, RemoteDeviceState } from '@/services/remote-devices.service'
import type { RemoteDevicesServices } from '@/stores/react/remote-devices'
import type { Message } from '@/types'
import { applicationFixture, approval, hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

/**
 * 远程会话的功能边界（lib/session-location.ts、docs/rust-host/remote-control.md「桌面控制端路由与边界」）：不支持的入口灰掉并说明，
 * 本机的 Skill 不列，产出只列文件名，审批卡只给被控端兑现得了的选项、写明设备、设备断开时不让答。
 */
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllGlobals() })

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
  r.app.browserRuntime.setLayer(document.createElement('div'))
  r.events.sessions.emit({ ready: true, sessions: [hostSession('r', { device: 'd1' })], sideChats: [] })
  r.app.workspace.selectSession('r')
  await r.app.chat.ensureHistory('r')
  const setDevice = (status: RemoteDeviceState['status']) => act(async () => publish([{ serverId: 'd1', name: 'build-01', os: 'linux', status }]))
  await setDevice({ kind: 'ready', methods: [] })
  const t = r.app.foundation.messages.t
  return { ...r, setDevice, t, unsupported: (feature: string) => t('chat.remote.unsupported', { device: 'build-01', feature: t(`chat.remote.features.${feature}`) }) }
}

it('添加附件的入口灰掉并说明；拖入文件时遮罩说明不支持、不能放下；粘贴文件时提示一声；不读本机的 Skill', async () => {
  const f = await fixture()
  await f.render(h(Workspace, { application: f.app, features: f.features, active: true }))
  await settleRender()
  const entry = f.el.querySelector('[data-remote-unsupported]')!
  expect(entry.getAttribute('aria-label')).toBe(f.unsupported('attachments'))
  expect(entry.querySelector('[inert]')).not.toBeNull()
  expect(f.services.composer.chat.listSkills).not.toHaveBeenCalled()

  const main = f.el.querySelector<HTMLElement>('[data-chat-main]')!
  const transfer = { types: ['Files'], files: [], dropEffect: 'none', effectAllowed: 'all', getData: () => '', setData() {} }
  const drag = (type: string) => { const event = new MouseEvent(type, { bubbles: true, cancelable: true }); Object.defineProperty(event, 'dataTransfer', { value: transfer }); main.dispatchEvent(event); return event }
  await act(async () => { drag('dragenter'); drag('dragover') })
  expect(f.el.querySelector('[data-drop-overlay]')?.textContent).toBe(f.unsupported('attachments'))
  expect(transfer.dropEffect).toBe('none')

  const showNotice = vi.spyOn(f.app.foundation.notices, 'showNotice')
  const editor = f.el.querySelector<HTMLElement>('[contenteditable="true"]')!
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'text', files: [new File(['x'], 'a.png', { type: 'image/png' })] } })
  await act(async () => { editor.dispatchEvent(paste) })
  expect(showNotice).toHaveBeenCalledWith('error', f.unsupported('attachments'))
  expect(f.services.composer.attachments.inspectPaths).not.toHaveBeenCalled()
})

it('产出只列文件名并写明在哪台设备上，不在本机读文件', async () => {
  const f = await fixture()
  const message = { id: 'm', sessionId: 'r', role: 'assistant', content: '', status: 'done', createdAt: 1,
    turnChanges: { sessionId: 'r', seq: 1, recordedAt: 1, turnId: 't', cwd: '/srv', files: [
      { path: 'src/a.ts', kind: 'update', added: 1, removed: 0 },
      { path: 'gone.ts', kind: 'delete', added: 0, removed: 3 },
    ] },
    presentedFiles: [{ seq: 2, path: '/srv/out/report.pdf' }],
  } as unknown as Message
  await f.render(h(Outputs, { message }))
  const card = f.el.querySelector('[data-remote-outputs]')!
  expect([...card.querySelectorAll('li > span.truncate')].map(item => item.textContent)).toEqual(['a.ts', 'report.pdf'])
  expect(card.textContent).toContain(f.t('chat.remote.outputsOnDevice', { device: 'build-01' }))
  expect(f.services.content.files.stat).not.toHaveBeenCalled()
})

it('远程会话的审批卡只有「允许这一次」与「拒绝」，写明设备；设备断开时说明并不让答', async () => {
  const f = await fixture()
  await act(async () => f.events.interaction.emit({ ...approval('a', 'r'), commandPrefix: ['git', 'status'] } as never))
  await f.render(h(InteractionOverlay, { sessionId: 'r' }))
  const footer = () => f.el.querySelector('.agent-interaction-footer')!
  expect([...footer().querySelectorAll('button')].map(button => button.textContent)).toEqual([f.t('chat.approval.decline'), f.t('chat.approval.allowOnce')])
  expect(f.el.querySelector('[data-interaction-location]')?.textContent).toBe(f.t('chat.remote.interactionOnDevice', { device: 'build-01' }))
  expect(f.el.querySelector('[data-interaction-problem]')).toBeNull()

  await f.setDevice({ kind: 'connecting' })
  expect(f.el.querySelector('[data-interaction-problem]')?.textContent).toBe(f.t('chat.remote.interactionDisconnected', { device: 'build-01' }))
  expect(footer().hasAttribute('inert')).toBe(true)
})

it('模型菜单：远程设备没连上、目录还没到时说明原因，刷新失败说设备没响应，不说成保存失败', async () => {
  const f = await fixture()
  await f.setDevice({ kind: 'connecting' })
  f.services.composer.provider.refreshManagedModels.mockRejectedValue(new Error('device-timeout'))
  const showNotice = vi.spyOn(f.app.foundation.notices, 'showNotice')
  await f.render(h(Workspace, { application: f.app, features: f.features, active: true }))
  await settleRender()
  const trigger = f.el.querySelector<HTMLButtonElement>(`[aria-label="${f.t('chat.composer.chooseModel')}"]`) ?? [...f.el.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes(f.t('chat.composer.noModels')))!
  await act(async () => trigger.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
  await settleRender()
  expect(document.querySelector('[data-models-empty]')?.textContent).toBe(f.t('chat.composer.deviceModelsOffline', { device: 'build-01' }))
  expect(showNotice).toHaveBeenCalledWith('error', f.t('chat.composer.deviceNotResponding', { device: 'build-01' }))
  expect(showNotice).not.toHaveBeenCalledWith('error', f.t('shell.preferenceSaveFailed'))
})

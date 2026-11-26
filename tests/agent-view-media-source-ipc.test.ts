// 契约测试：画中画取流通道 browserGuestIpc.mediaSourceId，同时加载契约与主进程处理器。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserGuestManager } from '../apps/electron/main/browser/browser-guest-manager'
import { browserGuestIpc } from '@shared/ipc/browser-guest'
import { IPC_CHANNEL_WHITELIST } from '@shared/ipc'
import { invokeHandler, invokeHandlerData } from './helpers/ipc-main'

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>() }))
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler) } }))
vi.mock('../apps/electron/main/browser/browser-runtime', () => ({ getBrowserGuestManager: vi.fn() }))
vi.mock('../apps/electron/main/ipc/preferences.ipc', () => ({ getPreferencesStore: () => ({ get: () => false }) }))
vi.mock('../apps/electron/main/browser/browser-online-suggestions', () => ({ BrowserOnlineSuggestions: class { query = vi.fn(); cancel = vi.fn(); clear = vi.fn(); cancelHost = vi.fn() } }))
import { registerBrowserGuestIpc } from '../apps/electron/main/ipc/browser-guest.ipc'

const MANAGED_GUEST = 7
/** hostWebContents：这个 Guest 嵌在哪个窗口里（Electron 的 webContents.hostWebContents）。通道要核对它就是发请求的窗口。 */
const guest: { getMediaSourceId: ReturnType<typeof vi.fn>; hostWebContents: unknown } = { getMediaSourceId: vi.fn((_host: unknown) => 'web-contents-media-stream://7:1'), hostWebContents: null }
const manager = { resolveManagedGuest: vi.fn((id: unknown) => id === MANAGED_GUEST ? guest : null) }

/** 发请求的一方：type 是 webContents 的类型，subframe 表示来自子框架。 */
function event(type = 'window', subframe = false) {
  const mainFrame = {}
  return { sender: { id: 1, mainFrame, getType: () => type, once: vi.fn() }, senderFrame: subframe ? {} : mainFrame }
}

describe('画中画取流通道 mediaSourceId', () => {
  beforeEach(() => { vi.clearAllMocks(); handlers.clear(); registerBrowserGuestIpc(manager as unknown as BrowserGuestManager) })

  it('主窗口主框架请求受管 Guest：返回 Guest 以宿主为对象取得的画面源 id（契约登记在总表里、preload 放行）', async () => {
    expect(IPC_CHANNEL_WHITELIST.invoke.has(browserGuestIpc.mediaSourceId.channel)).toBe(true)
    const host = event()
    guest.hostWebContents = host.sender
    expect(await invokeHandlerData(handlers, browserGuestIpc.mediaSourceId, { webContentsId: MANAGED_GUEST }, host)).toBe('web-contents-media-stream://7:1')
    expect(manager.resolveManagedGuest).toHaveBeenCalledWith(MANAGED_GUEST)
    expect(guest.getMediaSourceId).toHaveBeenCalledExactlyOnceWith(host.sender)
  })

  it.each([['webview', false], ['window', true], ['backgroundPage', false]] as const)('来自 %s（子框架=%s）的请求返回空字符串，不碰 Guest', async (type, subframe) => {
    expect(await invokeHandlerData(handlers, browserGuestIpc.mediaSourceId, { webContentsId: MANAGED_GUEST }, event(type, subframe))).toBe('')
    expect(guest.getMediaSourceId).not.toHaveBeenCalled()
  })

  it.each([
    ['不受管的 webContents', { webContentsId: 8 }],
    ['id 是字符串', { webContentsId: '7' }],
    ['没有 id', {}],
    ['没有载荷', undefined],
  ])('%s：返回空字符串', async (_label, payload) => {
    expect(await invokeHandlerData(handlers, browserGuestIpc.mediaSourceId, payload as never, event())).toBe('')
    expect(guest.getMediaSourceId).not.toHaveBeenCalled()
  })

  it('取画面源 id 时 Guest 抛错（刚好销毁）：返回空字符串，不报失败', async () => {
    guest.getMediaSourceId.mockImplementationOnce(() => { throw new Error('Object has been destroyed') })
    const host = event()
    guest.hostWebContents = host.sender
    expect(await invokeHandler(handlers, browserGuestIpc.mediaSourceId, { webContentsId: MANAGED_GUEST }, host)).toEqual({ ok: true, data: '' })
    expect(guest.getMediaSourceId, '前提：走到了取画面源 id 这一步').toHaveBeenCalled()
  })

  // 被取的 Guest 必须嵌在发请求的窗口里，否则拒绝。
  it.each([
    ['嵌在另一个窗口里', () => ({ id: 2, getType: () => 'window' })],
    ['没有宿主窗口（hostWebContents 为空）', () => null],
  ])('被取的 Guest %s：返回空字符串，不碰 Guest', async (_label, otherHost) => {
    guest.hostWebContents = otherHost()
    expect(await invokeHandlerData(handlers, browserGuestIpc.mediaSourceId, { webContentsId: MANAGED_GUEST }, event())).toBe('')
    expect(guest.getMediaSourceId).not.toHaveBeenCalled()
  })
})

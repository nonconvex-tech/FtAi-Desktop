// 画中画「画面不可用」的根因回归（安全边界）：取被控标签的视频流时，Chromium 把媒体授权请求发给被截取网页所在的
// Guest 会话。这里只放行一种：被控页面是受管 Guest、权限是 media、发起方是应用自己的页面（ftai-app://app）、
// 不要摄像头和麦克风（mediaTypes 为空）。其余一律拒绝，网页自己发起的媒体请求仍然拒绝。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserFoundationManager } from '../apps/electron/main/browser/browser-foundation'

const { permissionRequest, permissionCheck } = vi.hoisted(() => ({ permissionRequest: vi.fn(), permissionCheck: vi.fn() }))
vi.mock('electron', () => ({
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionRequestHandler: permissionRequest,
      setPermissionCheckHandler: permissionCheck,
      setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
      webRequest: { onHeadersReceived: vi.fn() },
      getUserAgent: () => 'Mozilla/5.0 Electron/43.4.0 FtAi Desktop/0.10.0',
      setUserAgent: vi.fn(),
    })),
  },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ id: 99 })) },
}))
import { BrowserGuestManager } from '../apps/electron/main/browser/browser-guest-manager'

const STORAGE_ID = '3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60'
const MANAGED = 42, STRANGER = 43
type Handler = (webContents: { id: number }, permission: string, callback: (granted: boolean) => void, details?: unknown) => void

/** 建管理器、装 Guest 会话策略、把 id 42 的 Guest 挂到宿主上（成为受管 Guest）；返回权限请求处理器。 */
function setup() {
  const manager = new BrowserGuestManager({
    isBrowserEnabled: () => true,
    getStorageManager: () => ({ prepareDefault: () => ({ descriptor: { browserStorageId: STORAGE_ID, sessionPartition: `persist:ftai-browser-${STORAGE_ID}` } }) }),
  } as unknown as BrowserFoundationManager)
  manager.getConfig()
  const listeners = new Map<string, (...args: any[]) => void>()
  manager.attachToHost({ on: vi.fn((name: string, listener: (...args: any[]) => void) => { listeners.set(name, listener) }), isDestroyed: () => false, send: vi.fn() } as never)
  listeners.get('did-attach-webview')?.({}, { id: MANAGED, setWindowOpenHandler: vi.fn(), on: vi.fn(), once: vi.fn() })
  const handler = permissionRequest.mock.calls.at(-1)![0] as Handler
  /** 问一次权限，返回回调拿到的结果。 */
  const ask = (target: number, permission: string, details?: unknown) => { const callback = vi.fn(); handler({ id: target }, permission, callback, details); expect(callback).toHaveBeenCalledOnce(); return callback.mock.calls[0]![0] as boolean }
  return { manager, ask }
}
const APP_CAPTURE = { securityOrigin: 'ftai-app://app/', mediaTypes: [] as string[] }

describe('Guest 会话的权限处理：只放行画中画取流', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('放行：受管 Guest、media、发起方 ftai-app://app（带或不带结尾斜杠）、mediaTypes 为空', () => {
    const { ask } = setup()
    expect(ask(MANAGED, 'media', APP_CAPTURE)).toBe(true)
    expect(ask(MANAGED, 'media', { ...APP_CAPTURE, securityOrigin: 'ftai-app://app' })).toBe(true)
  })

  it.each<[string, unknown]>([
    ['网页自己发起（https 来源）', { securityOrigin: 'https://example.com/', mediaTypes: [] }],
    ['网页自己发起（http 本地来源）', { securityOrigin: 'http://localhost:9375/', mediaTypes: [] }],
    ['来源只是前缀相同（ftai-app://application）', { securityOrigin: 'ftai-app://application/', mediaTypes: [] }],
    ['来源带路径（ftai-app://app/evil）', { securityOrigin: 'ftai-app://app/evil', mediaTypes: [] }],
    ['来源是空字符串', { securityOrigin: '', mediaTypes: [] }],
    ['来源不是字符串', { securityOrigin: 1, mediaTypes: [] }],
    ['要摄像头（mediaTypes 含 video）', { securityOrigin: 'ftai-app://app/', mediaTypes: ['video'] }],
    ['要麦克风（mediaTypes 含 audio）', { securityOrigin: 'ftai-app://app/', mediaTypes: ['audio'] }],
    ['摄像头加麦克风', { securityOrigin: 'ftai-app://app/', mediaTypes: ['audio', 'video'] }],
    ['没有 mediaTypes', { securityOrigin: 'ftai-app://app/' }],
    ['mediaTypes 不是数组', { securityOrigin: 'ftai-app://app/', mediaTypes: 'video' }],
    ['没有 details', undefined],
  ])('拒绝：%s', (_label, details) => {
    const { ask } = setup()
    expect(ask(MANAGED, 'media', details)).toBe(false)
  })

  it('拒绝：被截取的不是受管 Guest（没挂到宿主上的 webContents）', () => {
    const { ask } = setup()
    expect(ask(STRANGER, 'media', APP_CAPTURE)).toBe(false)
  })

  it.each(['notifications', 'geolocation', 'display-capture', 'clipboard-read', 'mediaKeySystem', 'openExternal'])('拒绝：不是 media 权限（%s）', permission => {
    const { ask } = setup()
    expect(ask(MANAGED, permission, APP_CAPTURE)).toBe(false)
  })

  it('权限检查（同步查询）照旧一律拒绝，包括画中画取流的组合', () => {
    setup()
    const check = permissionCheck.mock.calls.at(-1)![0] as (...args: unknown[]) => boolean
    expect(check({ id: MANAGED }, 'media', 'ftai-app://app', { mediaType: 'video' })).toBe(false)
    expect(check({ id: MANAGED }, 'media', 'https://example.com', {})).toBe(false)
  })
})

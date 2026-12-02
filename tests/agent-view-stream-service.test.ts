// 渲染进程的取流服务：经契约通道取画面源 id，再用 getUserMedia（chromeMediaSource: 'tab'）拿视频流；任何一步失败都返回 null、不抛错。
import { afterEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('@/lib/ipc', () => ({ call: ipc.call, subscribe: vi.fn(() => () => {}) }))
import { browserGuestService } from '@/services/browser-guest.service'

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })
const stream = { getTracks: () => [] } as unknown as MediaStream
function stubMedia(getUserMedia: (constraints: unknown) => Promise<MediaStream>) {
  const spy = vi.fn(getUserMedia)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: spy } })
  return spy
}

describe('openStream', () => {
  it('主进程校验不过返回空字符串：返回 null，不调 getUserMedia', async () => {
    ipc.call.mockResolvedValueOnce('')
    const getUserMedia = stubMedia(async () => stream)
    expect(await browserGuestService.openStream(7)).toBeNull()
    expect(getUserMedia).not.toHaveBeenCalled()
  })
  it('通道调用失败：返回 null，不抛错', async () => {
    ipc.call.mockRejectedValueOnce(new Error('ipc_unavailable'))
    stubMedia(async () => stream)
    await expect(browserGuestService.openStream(7)).resolves.toBeNull()
  })
  it('getUserMedia 失败：返回 null，不抛错', async () => {
    ipc.call.mockResolvedValueOnce('web-contents-media-stream://7:1')
    stubMedia(async () => { throw new DOMException('Could not start video source', 'NotReadableError') })
    await expect(browserGuestService.openStream(7)).resolves.toBeNull()
  })
  it('环境里没有 mediaDevices：返回 null，不抛错', async () => {
    ipc.call.mockResolvedValueOnce('web-contents-media-stream://7:1')
    vi.stubGlobal('navigator', {})
    await expect(browserGuestService.openStream(7)).resolves.toBeNull()
  })
})

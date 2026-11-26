// 渲染进程的取流服务：经契约通道取画面源 id，再用 getUserMedia（chromeMediaSource: 'tab'）拿视频流；任何一步失败都返回 null、不抛错。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserGuestIpc } from '@shared/ipc/browser-guest'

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

describe('mediaSourceId', () => {
  it('经契约通道按 webContentsId 取画面源 id', async () => {
    ipc.call.mockResolvedValueOnce('web-contents-media-stream://7:1')
    expect(await browserGuestService.mediaSourceId(7)).toBe('web-contents-media-stream://7:1')
    expect(ipc.call).toHaveBeenCalledExactlyOnceWith(browserGuestIpc.mediaSourceId, { webContentsId: 7 })
  })
})

describe('openStream', () => {
  it('用画面源 id 调 getUserMedia：只要视频，chromeMediaSource 为 tab', async () => {
    ipc.call.mockResolvedValueOnce('web-contents-media-stream://7:1')
    const getUserMedia = stubMedia(async () => stream)
    expect(await browserGuestService.openStream(7)).toBe(stream)
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      audio: false,
      video: expect.objectContaining({ mandatory: expect.objectContaining({ chromeMediaSource: 'tab', chromeMediaSourceId: 'web-contents-media-stream://7:1' }) }),
    }))
  })
  // 原来宽高上限都是 1280，每帧上下各补 280 行黑边；改成 16:9 的 1280×720，开始取流时就给。
  it('开始取流时 getUserMedia 的 video 约束是最大 1280×720（16:9）：maxWidth 1280、maxHeight 720', async () => {
    ipc.call.mockResolvedValueOnce('web-contents-media-stream://7:1')
    const getUserMedia = stubMedia(async () => stream)
    await browserGuestService.openStream(7)
    const constraints = getUserMedia.mock.calls[0]![0] as { video: { mandatory: Record<string, unknown> } }
    expect(constraints.video.mandatory).toMatchObject({ chromeMediaSource: 'tab', maxWidth: 1280, maxHeight: 720 })
    // 只调一次 getUserMedia：约束在开始取流时给，不靠事后对视频轨道再 applyConstraints（中途改约束会得到 720×720 带黑边）。
    expect(getUserMedia).toHaveBeenCalledTimes(1)
  })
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

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createUpdater } from '../src/client/react/runtime.ts'
const getPreference = vi.fn(), setPreference = vi.fn()
const cleanup: (() => void)[] = []
function model() {
  const runtime = createUpdater(null, { get: getPreference, set: setPreference }, 'test', {debug() {}, info() {}, warn() {}, error() {}})
  cleanup.push(runtime.dispose); return runtime
}
beforeEach(() => { vi.stubGlobal('window', new EventTarget()) })
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()); vi.unstubAllGlobals() })
describe('更新偏好', () => {
  beforeEach(() => {
    getPreference.mockReset()
    setPreference.mockReset()
  })

  it('默认开启自动下载、通道跟随身份，从本功能的偏好里读出', async () => {
    getPreference.mockImplementation(async (_key: string, fallback: unknown) => fallback)
    const store = model()
    expect(store.getSnapshot().autoDownload).toBe(true)
    await (store.start(), store.ready())
    expect(getPreference).toHaveBeenCalledWith('auto-download', true)
    expect(getPreference).toHaveBeenCalledWith('channel', 'unset')
    expect(store.getSnapshot().autoDownload).toBe(true)
    expect(store.getSnapshot().channel).toBe('unset')
  })

  it('读出已关闭的自动下载与 beta 通道；不认识的通道按跟随身份处理', async () => {
    getPreference.mockImplementation(async (key: string) => key === 'auto-download' ? false : 'beta')
    const store = model()
    await (store.start(), store.ready())
    expect(store.getSnapshot().autoDownload).toBe(false)
    expect(store.getSnapshot().channel).toBe('beta')

    getPreference.mockImplementation(async (key: string) => key === 'auto-download' ? 'yes' : 'nightly')
    const other = model()
    await (other.start(), other.ready())
    expect(other.getSnapshot().autoDownload).toBe(true)
    expect(other.getSnapshot().channel).toBe('unset')
  })

  it('改了就写回', async () => {
    getPreference.mockImplementation(async (_key: string, fallback: unknown) => fallback)
    const store = model()
    await store.setAutoDownload(false)
    await store.setChannel('stable')
    expect(store.getSnapshot().autoDownload).toBe(false)
    expect(setPreference.mock.calls).toEqual([['auto-download', false], ['channel', 'stable']])
  })
})

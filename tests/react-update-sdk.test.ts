import { afterEach, expect, it, vi } from 'vitest'
const service = vi.hoisted(() => ({ check: vi.fn(), setIdentity: vi.fn(async () => true), download: vi.fn(async () => ['local-package']), install: vi.fn(async () => true), getNetworkCostStatus: vi.fn(async () => ({ isMetered: true, source: 'proof' })), onDownloadProgress: vi.fn() }))
vi.mock('@/lib/ipc', async original => ({ ...await original<typeof import('@/lib/ipc')>(), hasDesktopBridge: () => true }))
vi.mock('@/services/updater.service', () => ({ updaterService: service }))
vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
import { appUpdater } from '@/internal-api'
afterEach(() => vi.clearAllMocks())
it('内部 React 更新契约只给出业务快照，不泄露下载路径与其他进度字段', async () => {
  const updater = appUpdater!
  service.check.mockResolvedValueOnce({ available: false }).mockResolvedValueOnce({ available: true, version: '2', currentVersion: '1', action: 'forced', rawJson: { notes: 'proof' }, internalField: 'hidden' })
  expect(await updater.check()).toBeNull()
  expect(await updater.check()).toEqual({ version: '2', currentVersion: '1', action: 'forced', releaseNotes: null, rawJson: { notes: 'proof' } })
  expect(await updater.download()).toBeUndefined(); expect(await updater.install()).toBeUndefined(); expect(await updater.isMeteredNetwork()).toBe(true)
})

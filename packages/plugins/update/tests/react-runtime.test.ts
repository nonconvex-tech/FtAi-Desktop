import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppUpdater, AppUpdateCheck } from '@ftai/plugin-sdk-internal/app'
import { resolvePostUpdateReleaseNotes } from '../src/client/release-notes.ts'
import {
  createUpdater,
  DEFAULT_BANNER_REVEAL_DELAY_MS,
  DEFAULT_IDLE_POLL_MS,
  DEFAULT_POST_UPDATE_TTL_MS,
  isNewerVersion,
  resolveCollapsedSidebarAttention,
  resolveSidebarStrip,
  updateProgress,
  type UpdaterOptions,
} from '../src/client/react/runtime.ts'

const deferred = <T>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const dto = (action: 'optional' | 'forced' = 'optional', version = '1.1.0'): AppUpdateCheck => ({ version, currentVersion: '1.0.0', action, releaseNotes: 'release' })
let cleanups: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('window', new EventTarget()) })
afterEach(() => { for (const cleanup of cleanups) cleanup(); cleanups = []; vi.useRealTimers(); vi.unstubAllGlobals() })
function setup(options: { updater?: Partial<AppUpdater>; version?: string; auto?: unknown; channel?: unknown; get?: (key: string, fallback: unknown) => Promise<unknown>; set?: (key: string, value: unknown) => Promise<void>; updaterOptions?: UpdaterOptions } = {}) {
  const handlers = new Set<(value: { total: number; transferred: number }) => void>(), unlisten = vi.fn()
  const port = {
    check: vi.fn(async (): Promise<AppUpdateCheck | null> => null), setIdentity: vi.fn(async () => {}), download: vi.fn(async () => {}), install: vi.fn(async () => {}), isMeteredNetwork: vi.fn(async () => false),
    onDownloadProgress: vi.fn((handler: (value: { total: number; transferred: number }) => void) => { handlers.add(handler); return () => { handlers.delete(handler); unlisten() } }), ...options.updater,
  }
  const storage = { get: vi.fn(options.get ?? (async (key: string, fallback: unknown) => key === 'auto-download' ? options.auto ?? fallback : options.channel ?? fallback)), set: vi.fn(options.set ?? (async () => {})) }
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, track = vi.fn(), runtime = createUpdater(port, storage, options.version ?? '1.0.0', logger, track, options.updaterOptions)
  cleanups.push(runtime.dispose)
  const begin = async () => { runtime.start(); await runtime.ready(); await vi.advanceTimersByTimeAsync(0) }
  return { runtime, port, storage, handlers, unlisten, logger, track, begin }
}
it('无桌面端只显示交互错误，不轮询；偏好仍能使用', async () => {
  const runtime = createUpdater(null, { get: async (_key, value) => value, set: async () => {} }, '1', { debug() {}, info() {}, warn() {}, error() {} }); cleanups.push(runtime.dispose)
  runtime.start(); await runtime.ready(); await runtime.checkForUpdates(true)
  expect(runtime.getSnapshot()).toMatchObject({ dialogOpen: true, errorKey: 'error.desktopOnly' }); expect(vi.getTimerCount()).toBe(0)
})
it('关闭自动下载保留 available，交互检查共用状态且不自动下载', async () => {
  const { runtime, port, begin } = setup({ auto: false, updater: { check: vi.fn(async () => dto()) } }); await begin(); expect(runtime.getSnapshot().status).toBe('available'); expect(port.download).not.toHaveBeenCalled()
  await runtime.checkForUpdates(true); expect(runtime.getSnapshot().dialogOpen).toBe(true); expect(port.download).not.toHaveBeenCalled()
})
it('普通更新静默下载完成，进度监听只建一份并及时释放', async () => {
  const gate = deferred<void>(), { runtime, port, begin, handlers, unlisten } = setup({ updater: { check: vi.fn(async () => dto()), download: vi.fn(() => gate.promise) } }); await begin()
  expect(runtime.getSnapshot()).toMatchObject({ status: 'downloading', dialogOpen: false }); expect(handlers.size).toBe(1)
  const next = runtime.startDownload(); for (const handler of handlers) handler({ total: 1000, transferred: 500 }); expect(updateProgress(runtime.getSnapshot())).toBe(50)
  for (const handler of handlers) handler({ total: 1000, transferred: 400 }); expect(runtime.getSnapshot().downloadedBytes).toBe(500)
  gate.resolve(); await next; expect(runtime.getSnapshot()).toMatchObject({ status: 'ready-to-install', downloadedBytes: 1000 }); expect(port.download).toHaveBeenCalledOnce(); expect(unlisten).toHaveBeenCalledOnce(); expect(handlers.size).toBe(0)
})
it('计费网络跳过普通静默下载，探测失败沿原规则继续', async () => {
  const first = setup({ updater: { check: vi.fn(async () => dto()), isMeteredNetwork: vi.fn(async () => true) } }); await first.begin(); expect(first.port.download).not.toHaveBeenCalled()
  const second = setup({ updater: { check: vi.fn(async () => dto()), isMeteredNetwork: vi.fn(async () => { throw new Error('cost unavailable') }) } }); await second.begin(); expect(second.port.download).toHaveBeenCalledOnce()
})
it('强制更新无视偏好与计费网络，仅就绪后锁定', async () => {
  const gate = deferred<void>(), { runtime, begin, port } = setup({ auto: false, updater: { check: vi.fn(async () => dto('forced')), isMeteredNetwork: vi.fn(async () => true), download: vi.fn(() => gate.promise) } }); await begin()
  runtime.openDialog(); runtime.setDialogOpen(false); expect(runtime.getSnapshot().dialogOpen).toBe(false); expect(runtime.isLocked()).toBe(false); expect(port.isMeteredNetwork).not.toHaveBeenCalled()
  gate.resolve(); await runtime.startDownload(); expect(runtime.isLocked()).toBe(true); runtime.setDialogOpen(false); expect(runtime.getSnapshot().dialogOpen).toBe(true)
})
it('静默下载失败降级但不弹窗，用户可显式重试', async () => {
  const { runtime, begin, port } = setup({ updater: { check: vi.fn(async () => dto()), download: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined) } }); await begin(); expect(runtime.getSnapshot()).toMatchObject({ status: 'available', dialogOpen: false })
  await runtime.downloadAndInstall(); expect(port.download).toHaveBeenCalledTimes(2); expect(port.install).toHaveBeenCalledOnce(); expect(runtime.getSnapshot().status).toBe('restarting')
})
it('交互下载失败显示错误，重试成功才安装', async () => {
  const { runtime, begin, port, track } = setup({ auto: false, updater: { check: vi.fn(async () => dto()), download: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined) } }); await begin(); await runtime.downloadAndInstall()
  expect(runtime.getSnapshot()).toMatchObject({ status: 'error', errorStage: 'download', errorKey: 'error.installFailed', errorDetail: 'offline' }); expect(port.install).not.toHaveBeenCalled()
  await runtime.retry(); expect(port.install).toHaveBeenCalledOnce()
  expect(track.mock.calls.slice(0, 2)).toEqual([['download.fail', { to_version: '1.1.0', action: 'optional', mode: 'interactive' }], ['download.success', { to_version: '1.1.0', action: 'optional', mode: 'interactive' }]])
})
it('安装失败和退出超时均保留下载包，只重试安装', async () => {
  const { runtime, begin, port, track } = setup({ updater: { check: vi.fn(async () => dto()), install: vi.fn().mockRejectedValueOnce(new Error('installer')).mockResolvedValue(undefined) } }); await begin(); await runtime.installAndRestart(); expect(runtime.getSnapshot().errorStage).toBe('install')
  await runtime.retry(); expect(runtime.getSnapshot().status).toBe('restarting'); await vi.advanceTimersByTimeAsync(90000); expect(runtime.getSnapshot().errorKey).toBe('error.installTimeout'); await runtime.retry(); expect(port.download).toHaveBeenCalledOnce(); expect(port.install).toHaveBeenCalledTimes(3)
  const update = { to_version: '1.1.0', action: 'optional' }
  expect(track.mock.calls).toEqual([
    ['download.success', { ...update, mode: 'silent' }], ['install.fail', { to_version: '1.1.0', reason: 'error' }],
    ['install.start', update], ['install.fail', { to_version: '1.1.0', reason: 'timeout' }], ['install.start', update],
  ])
})
it('未下载不安装，双击下载安装也只发一次安装', async () => {
  const gate = deferred<void>(), { runtime, begin, port } = setup({ auto: false, updater: { check: vi.fn(async () => dto()), download: vi.fn(() => gate.promise) } }); await begin(); await runtime.installAndRestart(); expect(port.install).not.toHaveBeenCalled()
  const first = runtime.downloadAndInstall(), second = runtime.downloadAndInstall(); gate.resolve(); await Promise.all([first, second]); expect(port.download).toHaveBeenCalledOnce(); expect(port.install).toHaveBeenCalledOnce()
})
it('同版本复查保留已下载状态、接受强制升级决策；检查失败仍保留包', async () => {
  const check = vi.fn().mockResolvedValueOnce(dto()).mockResolvedValueOnce(dto('forced')).mockRejectedValueOnce(new Error('offline')), { runtime, begin, port } = setup({ updater: { check } }); await begin(); await runtime.checkForUpdates(true)
  expect(runtime.isLocked()).toBe(true); await runtime.checkForUpdates(true); expect(runtime.getSnapshot().status).toBe('ready-to-install'); expect(port.download).toHaveBeenCalledOnce()
})
it('四小时定时与焦点复查节流，检查失败也算刚查过', async () => {
  const { runtime, begin, port } = setup({ updater: { check: vi.fn().mockResolvedValueOnce(null).mockRejectedValue(new Error('offline')) } }); await begin(); window.dispatchEvent(new Event('focus')); expect(port.check).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000); expect(port.check).toHaveBeenCalledTimes(2); window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(0); expect(port.check).toHaveBeenCalledTimes(2); expect(runtime.getSnapshot().errorStage).toBe('check')
})
it('并发检查只发一次，关闭弹窗不因迟到检查重新弹出', async () => {
  const check = vi.fn().mockResolvedValueOnce(null), { runtime, begin, port } = setup({ updater: { check } }); await begin(); const gate = deferred<AppUpdateCheck | null>(); check.mockImplementation(() => gate.promise)
  const first = runtime.checkForUpdates(true), second = runtime.checkForUpdates(true); await vi.advanceTimersByTimeAsync(0); runtime.setDialogOpen(false); gate.resolve(null); await Promise.all([first, second]); expect(port.check).toHaveBeenCalledTimes(2); expect(runtime.getSnapshot().dialogOpen).toBe(false)
})
it('身份/通道推送串行，旧身份检查不能下载；新通道随后补查', async () => {
  const old = deferred<AppUpdateCheck | null>(), check = vi.fn().mockResolvedValueOnce(null).mockImplementationOnce(() => old.promise).mockResolvedValue(null), { runtime, begin, port } = setup({ updater: { check } }); await begin(); const pending = runtime.checkForUpdates(); await vi.advanceTimersByTimeAsync(0)
  runtime.setInternal(true); await runtime.setChannel('beta'); await vi.advanceTimersByTimeAsync(0); old.resolve(dto()); await pending; await vi.advanceTimersByTimeAsync(0)
  expect(port.download).not.toHaveBeenCalled(); expect(check).toHaveBeenCalledTimes(3); expect(port.setIdentity).toHaveBeenLastCalledWith({ isInternal: true, channelPreference: 'beta', autoDownload: true })
})
it('计费网络探测期间关掉自动下载，不启动旧任务', async () => {
  const cost = deferred<boolean>(), { runtime, port } = setup({ updater: { check: vi.fn(async () => dto()), isMeteredNetwork: () => cost.promise } }); runtime.start(); await vi.advanceTimersByTimeAsync(0); await runtime.setAutoDownload(false); cost.resolve(false); await runtime.ready(); expect(port.download).not.toHaveBeenCalled()
})
it('身份推送失败不按旧通道检查，交互重试可恢复', async () => {
  const setIdentity = vi.fn().mockRejectedValueOnce(new Error('identity')).mockResolvedValue(undefined), { runtime, begin, port } = setup({ updater: { setIdentity } }); await begin(); expect(port.check).not.toHaveBeenCalled(); await runtime.checkForUpdates(true); expect(setIdentity).toHaveBeenCalledTimes(2); expect(runtime.getSnapshot().status).toBe('latest')
})
it('偏好读取迟到/失败与规范化，关闭 beta 明确保存 stable', async () => {
  const gate = deferred<unknown>(), first = setup({ get: () => gate.promise }); first.runtime.start(); expect(first.runtime.getSnapshot().loaded).toBe(false); gate.resolve('unknown'); await first.runtime.ready(); expect(first.runtime.getSnapshot()).toMatchObject({ autoDownload: true, channel: 'unset' }); await first.runtime.setChannel('stable'); expect(first.storage.set).toHaveBeenCalledWith('channel', 'stable')
  const second = setup({ get: async () => { throw new Error('storage') } }); await second.begin(); expect(second.runtime.getSnapshot().preferenceError).toBe('error.preferencesFailed')
})
it('偏好写入按顺序，旧失败不回滚新选择，最新失败回滚到已确认值', async () => {
  const gate = deferred<void>(), set = vi.fn().mockImplementationOnce(() => gate.promise).mockRejectedValueOnce(new Error('failed')), { runtime, begin } = setup({ set }); await begin()
  const first = runtime.setAutoDownload(false), second = runtime.setAutoDownload(true); await vi.advanceTimersByTimeAsync(0); gate.resolve(); await Promise.all([first, second]); expect(runtime.getSnapshot()).toMatchObject({ autoDownload: false, preferenceError: 'error.preferencesFailed' }); expect(set.mock.calls).toEqual([['auto-download', false], ['auto-download', true]])
})
it('页内检查不弹窗：已是最新记下时间，有新版本按自动下载偏好处理', async () => {
  vi.setSystemTime(1000)
  const check = vi.fn<AppUpdater['check']>().mockResolvedValueOnce(null), first = setup({ updater: { check } }); await first.begin(); expect(first.runtime.getSnapshot()).toMatchObject({ status: 'latest', checkedAt: 1000 })
  vi.setSystemTime(2000); check.mockResolvedValueOnce(null); await first.runtime.checkInPage(); expect(first.runtime.getSnapshot()).toMatchObject({ status: 'latest', checkedAt: 2000, dialogOpen: false })
  check.mockResolvedValueOnce(dto()); await first.runtime.checkInPage(); await vi.advanceTimersByTimeAsync(0); expect(first.port.download).toHaveBeenCalledOnce(); expect(first.runtime.getSnapshot().dialogOpen).toBe(false)
  const second = setup({ auto: false, updater: { check: vi.fn(async () => dto()) } }); await second.begin(); await second.runtime.checkInPage(); expect(second.runtime.getSnapshot()).toMatchObject({ status: 'available', dialogOpen: false }); expect(second.port.download).not.toHaveBeenCalled()
})
it('无桌面端的页内检查显示错误，不弹窗', async () => {
  const runtime = createUpdater(null, { get: async (_key, value) => value, set: async () => {} }, '1', { debug() {}, info() {}, warn() {}, error() {} }); cleanups.push(runtime.dispose)
  await runtime.checkInPage(); expect(runtime.getSnapshot()).toMatchObject({ status: 'error', errorKey: 'error.desktopOnly', dialogOpen: false })
})
it('后台检查失败留在状态里，报错只留第一行；页内重试不弹窗', async () => {
  const check = vi.fn<AppUpdater['check']>().mockRejectedValueOnce(new Error('404 Not Found\nHeaders: {"a":1}')).mockResolvedValue(null), { runtime, begin, logger } = setup({ updater: { check } }); await begin()
  expect(runtime.getSnapshot()).toMatchObject({ status: 'error', errorStage: 'check', errorKey: 'error.checkFailed', errorDetail: '404 Not Found', dialogOpen: false }); expect(logger.warn).toHaveBeenCalledOnce()
  await runtime.retry(); expect(runtime.getSnapshot()).toMatchObject({ status: 'latest', dialogOpen: false })
})
it('弹窗里的检查失败后重试仍留在弹窗，有新版本不自动下载', async () => {
  const check = vi.fn<AppUpdater['check']>().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(dto()), { runtime, begin, port } = setup({ updater: { check } }); await begin()
  await runtime.checkForUpdates(true); expect(runtime.getSnapshot()).toMatchObject({ status: 'error', dialogOpen: true })
  await runtime.retry(); expect(runtime.getSnapshot()).toMatchObject({ status: 'available', dialogOpen: true }); expect(port.download).not.toHaveBeenCalled()
})
it('检查失败时还记着上次查到的版本，重试也是重新检查，不去下载', async () => {
  const check = vi.fn<AppUpdater['check']>().mockResolvedValueOnce(dto()).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(null), { runtime, begin, port } = setup({ auto: false, updater: { check } }); await begin()
  await runtime.checkInPage(); expect(runtime.getSnapshot()).toMatchObject({ status: 'error', errorStage: 'check' }); expect(runtime.getSnapshot().update).not.toBeNull()
  await runtime.retry(); expect(check).toHaveBeenCalledTimes(3); expect(port.download).not.toHaveBeenCalled(); expect(runtime.getSnapshot().status).toBe('latest')
})
it('撤销时立即释放进度监听；迟到下载不安装、不发布、不复活定时器', async () => {
  const gate = deferred<void>(), { runtime, begin, handlers, unlisten, port } = setup({ auto: false, updater: { check: vi.fn(async () => dto()), download: () => gate.promise } }); await begin(); const listener = vi.fn(); runtime.subscribe(listener); const pending = runtime.downloadAndInstall(); await vi.advanceTimersByTimeAsync(0); expect(handlers.size).toBe(1)
  runtime.dispose(); const before = listener.mock.calls.length; expect(handlers.size).toBe(0); gate.resolve(); await pending; expect(port.install).not.toHaveBeenCalled(); expect(unlisten).toHaveBeenCalledOnce(); expect(listener).toHaveBeenCalledTimes(before); expect(vi.getTimerCount()).toBe(0)
})
it('撤销后偏好加载、身份与网络探测的晚返回都不继续新操作', async () => {
  const gate = deferred<unknown>(), first = setup({ get: () => gate.promise }); first.runtime.start(); first.runtime.dispose(); gate.resolve(true); await first.runtime.ready(); expect(first.port.setIdentity).not.toHaveBeenCalled()
  const cost = deferred<boolean>(), second = setup({ updater: { check: vi.fn(async () => dto()), isMeteredNetwork: () => cost.promise } }); second.runtime.start(); await vi.advanceTimersByTimeAsync(0); second.runtime.dispose(); cost.resolve(false); await second.runtime.ready(); expect(second.port.download).not.toHaveBeenCalled()
})
it('撤销后检查返回的新版本不发布、不下载，也不重开弹窗', async () => {
  const gate = deferred<AppUpdateCheck | null>(), { runtime, port } = setup({ updater: { check: () => gate.promise } }); const listener = vi.fn(); runtime.subscribe(listener); runtime.start(); await vi.advanceTimersByTimeAsync(0); runtime.dispose(); const before = listener.mock.calls.length; gate.resolve(dto('forced')); await runtime.ready(); expect(listener).toHaveBeenCalledTimes(before); expect(port.download).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0)
})
it('撤销后安装返回不进入重启态、不建立退出看门狗', async () => {
  const gate = deferred<void>(), { runtime, begin } = setup({ updater: { check: vi.fn(async () => dto()), install: () => gate.promise } }); await begin(); const pending = runtime.installAndRestart(); await vi.advanceTimersByTimeAsync(0); runtime.dispose(); gate.resolve(); await pending; expect(runtime.getSnapshot().status).toBe('installing'); expect(vi.getTimerCount()).toBe(0)
})

function memoryPrefs(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(initial))
  return {
    data,
    get: vi.fn(async (key: string, fallback: unknown) => (data.has(key) ? data.get(key) : fallback)),
    set: vi.fn(async (key: string, value: unknown) => { data.set(key, value) }),
  }
}

it('后台静默下载隐藏，就绪后延迟 3 小时露面；手动检查立即露面', async () => {
  vi.setSystemTime(10_000)
  const gate = deferred<void>()
  const uiStorage = memoryPrefs()
  const { runtime, begin } = setup({
    updater: { check: vi.fn(async () => dto()), download: vi.fn(() => gate.promise) },
    updaterOptions: { uiStorage },
  })
  await begin()
  // 后台静默下载期间侧栏完全安静
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBeNull()
  expect(resolveCollapsedSidebarAttention(runtime.getSnapshot())).toBeNull()

  // 下载完成后进入 3 小时延迟缓冲期，仍不露面
  gate.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(runtime.getSnapshot().status).toBe('ready-to-install')
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBeNull()
  expect(resolveCollapsedSidebarAttention(runtime.getSnapshot())).toBeNull()
  expect(uiStorage.data.get('pending-release-notes')).toMatchObject({ version: '1.1.0', releaseNotes: 'release' })

  // 满 3 小时后自动露面并挂收起圆点
  await vi.advanceTimersByTimeAsync(DEFAULT_BANNER_REVEAL_DELAY_MS)
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('ready')
  expect(resolveCollapsedSidebarAttention(runtime.getSnapshot())).toEqual({ kind: 'ready', tone: 'accent' })

  // 另一个实例：在缓冲期内手动触发检查应立刻露面
  const second = setup({ updater: { check: vi.fn(async () => dto()) }, updaterOptions: { uiStorage: memoryPrefs() } })
  await second.begin()
  expect(resolveSidebarStrip(second.runtime.getSnapshot())).toBeNull()
  await second.runtime.checkForUpdates(true)
  expect(resolveSidebarStrip(second.runtime.getSnapshot())).toBe('ready')
})

it('上次静默安装失败绕过延迟直接展示重试卡片，并挂警示圆点', async () => {
  const { runtime, begin } = setup({
    updater: {
      check: vi.fn(async () => dto('optional', '1.1.0')),
      getStealthStatus: vi.fn(async () => ({ lastInstallFailedVersion: '1.1.0', failedVersions: { '1.1.0': 1 } })),
    },
    updaterOptions: { uiStorage: memoryPrefs() },
  })
  await begin()
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('failed')
  expect(resolveCollapsedSidebarAttention(runtime.getSnapshot())).toEqual({ kind: 'failed', tone: 'warning' })
})

it('计费网络跳过自动下载后显示「更新已暂停」，确认后切为手动下载进度', async () => {
  const gate = deferred<void>()
  const { runtime, port, begin } = setup({
    updater: {
      check: vi.fn(async () => dto()),
      isMeteredNetwork: vi.fn(async () => true),
      download: vi.fn(() => gate.promise),
    },
  })
  await begin()
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('metered')
  expect(resolveCollapsedSidebarAttention(runtime.getSnapshot())).toBeNull()

  const dl = runtime.confirmMeteredDownload()
  await vi.advanceTimersByTimeAsync(0)
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('downloading')
  gate.resolve()
  await dl
  expect(port.download).toHaveBeenCalledOnce()
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('ready')
})

it('点击重启时执行活跃任务保护：空闲直接重启，忙碌弹确认并支持等待完成后重启与取消', async () => {
  // 空闲直接重启
  const idleCase = setup({
    updater: {
      check: vi.fn(async () => dto()),
      getHostWorkStatus: vi.fn(async () => ({ idle: true, activeSessions: 0, activeTerminals: 0, pendingInteractions: 0, remoteControlConnected: false })),
    },
  })
  await idleCase.begin()
  expect(await idleCase.runtime.requestInstallOrConfirm()).toBe('restarting')
  expect(idleCase.port.install).toHaveBeenCalledOnce()

  // 忙碌弹确认 → 等待完成 → 空闲后自动重启
  const getHostWorkStatus = vi.fn()
    .mockResolvedValueOnce({ idle: false, activeSessions: 1, activeTerminals: 1, pendingInteractions: 0, remoteControlConnected: false })
    .mockResolvedValueOnce({ idle: false, activeSessions: 1, activeTerminals: 0, pendingInteractions: 0, remoteControlConnected: false })
    .mockResolvedValueOnce({ idle: true, activeSessions: 0, activeTerminals: 0, pendingInteractions: 0, remoteControlConnected: false })
  const busyCase = setup({ updater: { check: vi.fn(async () => dto()), getHostWorkStatus } })
  await busyCase.begin()
  expect(await busyCase.runtime.requestInstallOrConfirm()).toBe('busy')
  expect(busyCase.runtime.getSnapshot().busyDialogOpen).toBe(true)
  expect(busyCase.port.install).not.toHaveBeenCalled()

  busyCase.runtime.startWaitForIdle()
  await vi.advanceTimersByTimeAsync(0)
  expect(resolveSidebarStrip(busyCase.runtime.getSnapshot())).toBe('waiting-idle')
  expect(resolveCollapsedSidebarAttention(busyCase.runtime.getSnapshot())).toEqual({ kind: 'waiting-idle', tone: 'accent' })

  await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_POLL_MS)
  expect(busyCase.port.install).toHaveBeenCalledOnce()

  // 取消等待后停止轮询并回到就绪态
  const cancelCase = setup({
    updater: {
      check: vi.fn(async () => dto()),
      getHostWorkStatus: vi.fn(async () => ({ idle: false, activeSessions: 1, activeTerminals: 0, pendingInteractions: 0, remoteControlConnected: false })),
    },
  })
  await cancelCase.begin()
  await cancelCase.runtime.checkForUpdates(true)
  cancelCase.runtime.startWaitForIdle()
  await vi.advanceTimersByTimeAsync(0)
  cancelCase.runtime.cancelWaitForIdle()
  expect(resolveSidebarStrip(cancelCase.runtime.getSnapshot())).toBe('ready')
})

it('版本升级后展示「已更新到 vX.Y.Z」卡片并附带离线说明；首次安装、关闭弹窗与超过 7 天不展示', async () => {
  vi.setSystemTime(100_000)
  // 首次安装（无 last-seen-version）：不弹更新后卡片
  const freshStorage = memoryPrefs()
  const fresh = setup({ version: '0.15.12', updaterOptions: { uiStorage: freshStorage } })
  await fresh.begin()
  expect(resolveSidebarStrip(fresh.runtime.getSnapshot())).toBeNull()
  expect(freshStorage.data.get('last-seen-version')).toBe('0.15.12')

  // 升级启动（0.15.11 -> 0.15.12）：读取离线说明并展示卡片，收起不挂圆点
  const upgradedStorage = memoryPrefs({
    'last-seen-version': '0.15.11',
    'pending-release-notes': { version: '0.15.12', releaseNotes: '### 新功能' },
  })
  const upgraded = setup({ version: '0.15.12', updaterOptions: { uiStorage: upgradedStorage } })
  await upgraded.begin()
  expect(resolveSidebarStrip(upgraded.runtime.getSnapshot())).toBe('updated')
  expect(resolveCollapsedSidebarAttention(upgraded.runtime.getSnapshot())).toBeNull()
  expect(upgraded.runtime.getSnapshot().postUpdateNotice).toMatchObject({
    version: '0.15.12',
    fromVersion: '0.15.11',
    releaseNotes: '### 新功能',
  })

  // 打开更新说明弹窗并关闭后自动收起卡片
  upgraded.runtime.openPostUpdateNotes()
  expect(upgraded.runtime.getSnapshot().postUpdateDialogOpen).toBe(true)
  upgraded.runtime.setPostUpdateDialogOpen(false)
  expect(resolveSidebarStrip(upgraded.runtime.getSnapshot())).toBeNull()
  expect(upgradedStorage.data.get('post-update-notice')).toBeNull()

  // 超过 7 天自动过期
  const expiredStorage = memoryPrefs({
    'last-seen-version': '0.15.12',
    'post-update-notice': { version: '0.15.12', fromVersion: '0.15.11', shownAt: 100_000 - DEFAULT_POST_UPDATE_TTL_MS - 1 },
  })
  const expired = setup({ version: '0.15.12', updaterOptions: { uiStorage: expiredStorage } })
  await expired.begin()
  expect(resolveSidebarStrip(expired.runtime.getSnapshot())).toBeNull()
})

it('构建期固化的 CHANGELOG 说明不依赖旧版 pending-release-notes，并按语言与内部身份实时选取', async () => {
  vi.setSystemTime(200_000)
  const bundled = {
    notesLocalized: { 'zh-CN': '- 对外更新', 'en-US': '- Public update' },
    notesLocalizedInternal: { 'zh-CN': '- 对外更新\n- 内部更新', 'en-US': '- Public update\n- Internal update' },
  }
  // 没有任何 pending-release-notes（模拟手动装包、开发版、跨版本或静默更新未写缓存）
  const storage = memoryPrefs({ 'last-seen-version': '0.16.0' })
  const { runtime, begin } = setup({
    version: '0.16.1',
    updaterOptions: { uiStorage: storage, bundledReleaseNotes: bundled },
  })
  await begin()

  const notice = runtime.getSnapshot().postUpdateNotice
  expect(notice).toMatchObject({ version: '0.16.1', fromVersion: '0.16.0' })
  expect(resolvePostUpdateReleaseNotes(notice, '0.16.1', runtime.getBundledReleaseNotes(), 'zh-CN', false)).toBe('- 对外更新')
  expect(resolvePostUpdateReleaseNotes(notice, '0.16.1', runtime.getBundledReleaseNotes(), 'zh-CN', true)).toBe('- 对外更新\n- 内部更新')
  expect(resolvePostUpdateReleaseNotes(notice, '0.16.1', runtime.getBundledReleaseNotes(), 'en-US', false)).toBe('- Public update')
  expect(resolvePostUpdateReleaseNotes(notice, '0.16.1', runtime.getBundledReleaseNotes(), 'en-US', true)).toBe('- Public update\n- Internal update')

  // 即使历史 preferences.json 里已存了一条说明为空的 post-update-notice，也会优先展示随当前包固化的说明
  const emptyNotice = { version: '0.16.1', fromVersion: '0.16.0', shownAt: 199_000, releaseNotes: null }
  expect(resolvePostUpdateReleaseNotes(emptyNotice, '0.16.1', bundled, 'zh-CN', false)).toBe('- 对外更新')
  // 若构建期未固化说明（开源构建），回退到离线缓存
  expect(resolvePostUpdateReleaseNotes({ version: '0.16.1', releaseNotes: '- 缓存说明' }, '0.16.1', null, 'zh-CN', false)).toBe('- 缓存说明')
})

it('后台静默下载被用户手动查看并点「后台继续」接管后：保持后台文案、左下角展示进度且完成后立即露面', async () => {
  vi.setSystemTime(10_000)
  const gate = deferred<void>()
  const storage = memoryPrefs()
  const { runtime, begin } = setup({
    updater: { check: vi.fn(async () => dto()), download: vi.fn(() => gate.promise) },
    updaterOptions: { uiStorage: storage, revealDelayMs: DEFAULT_BANNER_REVEAL_DELAY_MS },
  })
  await begin()
  // 1. 纯静默后台下载期间保持隐身
  expect(runtime.getSnapshot()).toMatchObject({ status: 'downloading', downloadMode: 'silent', downloadTracked: false })
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBeNull()

  // 2. 用户手动点击「检查更新」打开弹窗，随后点击「后台继续」关闭弹窗
  await runtime.checkForUpdates(true)
  expect(runtime.getSnapshot()).toMatchObject({ status: 'downloading', dialogOpen: true, downloadMode: 'silent', downloadTracked: true })
  runtime.setDialogOpen(false)
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('downloading')

  // 3. 下载完成后直接露面，不再延迟 3 小时
  gate.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(runtime.getSnapshot()).toMatchObject({ status: 'ready-to-install', bannerRevealed: true })
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('ready')
})

it('设置页手动点击「检查更新」触发自动下载后，侧栏展示进度并在完成后立即露面', async () => {
  vi.setSystemTime(20_000)
  const gate = deferred<void>()
  const check = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(dto())
  const { runtime, begin } = setup({
    updater: { check, download: vi.fn(() => gate.promise) },
    updaterOptions: { uiStorage: memoryPrefs(), revealDelayMs: DEFAULT_BANNER_REVEAL_DELAY_MS },
  })
  await begin()
  await runtime.checkInPage()
  await vi.advanceTimersByTimeAsync(0)
  expect(runtime.getSnapshot()).toMatchObject({ status: 'downloading', dialogOpen: false, downloadMode: 'silent', downloadTracked: true })
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('downloading')

  gate.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(resolveSidebarStrip(runtime.getSnapshot())).toBe('ready')
})

it('版本号比较正确识别正式版与预发布版升级', () => {
  expect(isNewerVersion('0.15.12', '0.15.11')).toBe(true)
  expect(isNewerVersion('0.15.12', '0.15.12-beta.1')).toBe(true)
  expect(isNewerVersion('0.15.12-beta.2', '0.15.12-beta.1')).toBe(true)
  expect(isNewerVersion('0.15.11', '0.15.12')).toBe(false)
  expect(isNewerVersion('0.15.12', '0.15.12')).toBe(false)
})

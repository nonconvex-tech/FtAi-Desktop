import type { AppPreferences, AppLogger } from '@ftai/plugin-sdk/app'
import type { AppUpdater, AppUpdateCheck, TrackingValue, UpdateChannelPreference } from '@ftai/plugin-sdk-internal/app'

export type UpdateStatus = 'idle' | 'checking' | 'available' | 'latest' | 'downloading' | 'ready-to-install' | 'installing' | 'restarting' | 'error'
export type ErrorStage = 'check' | 'download' | 'install'
const AUTO_CHECK_INTERVAL = 4 * 60 * 60 * 1000
const INSTALL_QUIT_TIMEOUT = 90_000
const busy = (status: UpdateStatus) => ['checking', 'downloading', 'installing', 'restarting'].includes(status)

/**
 * 本代插件拥有状态、轮询与订阅；主进程拥有安装包及系统安装序列，撤销不取消已发出的系统操作。
 * 埋点（`track`）只报下载与安装的结果；检查每 4 小时一次、离线也会失败，不报。装好以后新版本的 app_version 就是结果。
 */
export function createUpdater(updater: AppUpdater | null, saved: AppPreferences, version: string, logger: AppLogger, track: (name: string, properties?: Record<string, TrackingValue>) => void = () => {}) {
  let state = {
    status: 'idle' as UpdateStatus, dialogOpen: false, currentVersion: version,
    // 上次确认已是最新的时间，只在 latest 时显示；每次启动都会检查，不落盘。
    checkedAt: 0,
    update: null as AppUpdateCheck | null, downloadedVersion: null as string | null,
    downloadMode: 'silent' as 'silent' | 'interactive', downloadedBytes: 0, totalBytes: null as number | null,
    errorKey: '', errorDetail: '', errorStage: 'check' as ErrorStage,
    loaded: false, autoDownload: true, channel: 'unset' as UpdateChannelPreference,
    preferenceError: '', internal: false,
  }
  let disposed = false, started = false, load: Promise<void> | undefined, initialize: Promise<void> | undefined
  let checkInFlight: { revision: number; promise: Promise<void> } | undefined
  let downloadInFlight: Promise<void> | undefined, installInFlight: Promise<void> | undefined
  let identityRevision = 0, identityReady = -1, identityWrites = Promise.resolve()
  let preferenceWrites = Promise.resolve(), autoRevision = 0, channelRevision = 0
  let durableAuto = true, durableChannel: UpdateChannelPreference = 'unset'
  let lastCheckAt = 0, autoTimer: ReturnType<typeof setInterval> | undefined, quitTimer: ReturnType<typeof setTimeout> | undefined
  let unlistenProgress: (() => void) | undefined
  const listeners = new Set<() => void>()
  const patch = (next: Partial<typeof state>) => {
    if (disposed) return
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  function fail(stage: ErrorStage, key: string, error?: unknown) {
    const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    // 更新器的报错可能带多行响应头，界面只显示第一行，完整内容在日志里。
    patch({ status: 'error', errorStage: stage, errorKey: key, errorDetail: detail.split('\n', 1)[0]! })
  }
  function loadPreferences() {
    load ??= Promise.all([saved.get('auto-download', true), saved.get('channel', 'unset')]).then(([auto, channel]) => {
      if (disposed) return
      durableAuto = auto !== false
      durableChannel = channel === 'stable' || channel === 'beta' ? channel : 'unset'
      patch({ loaded: true, autoDownload: durableAuto, channel: durableChannel })
    }).catch(error => {
      if (disposed) return
      logger.warn('failed to load update preferences', error)
      patch({ loaded: true, preferenceError: 'error.preferencesFailed' })
    })
    return load
  }
  function isLocked() { return state.update?.action === 'forced' && state.status === 'ready-to-install' }
  function setDialogOpen(open: boolean) { if (!disposed && (open || !isLocked())) patch({ dialogOpen: open }) }

  /** 身份推送串行化，检查等最新推送落定；旧身份的检查与网络探测结果不能驱动新通道下载。 */
  function synchronizeIdentity(checkAfter = true) {
    if (!started || !state.loaded || !updater || disposed) return Promise.resolve()
    const revision = ++identityRevision
    const identity = { isInternal: state.internal, channelPreference: state.channel, autoDownload: state.autoDownload }
    identityWrites = identityWrites.then(async () => {
      if (disposed || revision !== identityRevision) return
      await updater.setIdentity(identity)
      if (!disposed && revision === identityRevision) identityReady = revision
    }).catch(error => {
      if (disposed || revision !== identityRevision) return
      logger.warn('failed to push the update identity', error)
      fail('check', 'error.checkFailed', error)
    })
    return identityWrites.then(async () => {
      if (!disposed && checkAfter && revision === identityRevision && identityReady === revision) await executeCheck(false)
    })
  }
  function executeCheck(interactive: boolean): Promise<void> {
    if (disposed || !updater || identityReady !== identityRevision) return Promise.resolve()
    if (['downloading', 'installing', 'restarting'].includes(state.status)) return Promise.resolve()
    if (checkInFlight) {
      const previous = checkInFlight
      return previous.promise.then(() => {
        if (!disposed && previous.revision !== identityRevision) return executeCheck(interactive)
      })
    }
    const revision = identityRevision
    // 先登记 Promise 再调用端口，同步抛错与组件同时点击也不会重复检查。
    const task = Promise.resolve().then(async () => {
      if (disposed) return
      patch({ status: 'checking', errorKey: '', errorDetail: '', errorStage: 'check' })
      logger.info('check started', { interactive })
      try {
        const update = await updater.check()
        if (disposed || revision !== identityRevision) return
        if (!update) {
          patch({ update: null, downloadedVersion: null, status: 'latest', checkedAt: Date.now() })
        } else if (state.downloadedVersion === update.version) {
          // 包由主进程保管，复查同一版本时保留已下载状态，但接收最新的强制更新决策。
          patch({ update, currentVersion: update.currentVersion, status: 'ready-to-install', ...(update.action === 'forced' ? { dialogOpen: true } : {}) })
        } else {
          patch({ update, currentVersion: update.currentVersion, downloadedVersion: null, status: 'available' })
          if (!interactive && update.action === 'forced') void startDownload(false)
          else if (!interactive && state.autoDownload) {
            let metered = false
            try { metered = await updater.isMeteredNetwork() }
            catch (error) { if (!disposed) logger.warn('network cost check failed, proceeding with download', error) }
            if (disposed || revision !== identityRevision || state.update !== update || !state.autoDownload) return
            if (!metered) void startDownload(false)
          }
        }
        logger.info('check completed', { updateAvailable: update !== null })
      } catch (error) {
        if (disposed || revision !== identityRevision) return
        if (state.update && state.downloadedVersion === state.update.version) patch({ status: 'ready-to-install' })
        else fail('check', 'error.checkFailed', error)
        logger.warn('check failed', error)
      } finally { if (!disposed) lastCheckAt = Date.now() }
    })
    const promise = task.finally(() => { if (checkInFlight?.promise === promise) checkInFlight = undefined })
    checkInFlight = { revision, promise }
    return promise
  }
  async function checkForUpdates(interactive = false) {
    if (disposed) return
    if (interactive) patch({ dialogOpen: true })
    if (!updater) { if (interactive) fail('check', 'error.desktopOnly'); return }
    await loadPreferences()
    await identityWrites
    if (!disposed && identityReady !== identityRevision) await synchronizeIdentity(false)
    if (!disposed) await executeCheck(interactive)
  }
  /** 设置页里的检查：结果只留在页内，不弹窗；有新版本时和后台检查一样按「自动下载更新」处理。 */
  async function checkInPage() {
    if (disposed) return
    if (!updater) { fail('check', 'error.desktopOnly'); return }
    await checkForUpdates()
  }
  function startDownload(interactive = false): Promise<void> {
    if (disposed || !updater || !state.update) return Promise.resolve()
    if (downloadInFlight) return downloadInFlight
    if (['ready-to-install', 'installing', 'restarting'].includes(state.status)) return Promise.resolve()
    const update = state.update
    const task = Promise.resolve().then(async () => {
      if (disposed) return
      patch({ status: 'downloading', downloadMode: interactive ? 'interactive' : 'silent', errorKey: '', errorDetail: '', downloadedBytes: 0, totalBytes: null, errorStage: 'download' })
      logger.info('download started', { version: update.version, interactive })
      let stop: (() => void) | undefined
      try {
        const unsubscribe = updater.onDownloadProgress(progress => {
          if (disposed || state.status !== 'downloading') return
          const total = Number.isFinite(progress.total) && progress.total > 0 ? progress.total : null
          const transferred = Number.isFinite(progress.transferred) ? Math.max(0, progress.transferred) : 0
          patch({ totalBytes: total, downloadedBytes: Math.max(state.downloadedBytes, transferred) })
        })
        // finally 与插件撤销可同时收尾，底层取消订阅只执行一次。
        let listening = true
        stop = () => { if (listening) { listening = false; unsubscribe() } }
        unlistenProgress = stop
        await updater.download()
        if (disposed) return
        patch({ status: 'ready-to-install', downloadedVersion: update.version,
          downloadedBytes: state.totalBytes ?? state.downloadedBytes,
          ...(update.action === 'forced' ? { dialogOpen: true } : {}) })
        logger.info('download completed, ready to install', { version: update.version })
        track('download.success', { to_version: update.version, action: update.action, mode: interactive ? 'interactive' : 'silent' })
      } catch (error) {
        if (disposed) return
        logger.warn('download failed', error)
        track('download.fail', { to_version: update.version, action: update.action, mode: interactive ? 'interactive' : 'silent' })
        if (interactive) fail('download', 'error.installFailed', error)
        else patch({ status: 'available' })
      } finally { stop?.(); if (unlistenProgress === stop) unlistenProgress = undefined }
    })
    const promise = task.finally(() => { if (downloadInFlight === promise) downloadInFlight = undefined })
    downloadInFlight = promise
    return promise
  }
  function installAndRestart(): Promise<void> {
    if (disposed || !updater || !state.update || state.downloadedVersion !== state.update.version) return Promise.resolve()
    if (installInFlight) return installInFlight
    if (state.status === 'restarting') return Promise.resolve()
    const update = state.update
    const task = Promise.resolve().then(async () => {
      if (disposed) return
      clearTimeout(quitTimer)
      patch({ status: 'installing', errorKey: '', errorDetail: '', errorStage: 'install' })
      try {
        // install 自己启动系统安装序列；不能额外退出/重启应用，否则会打断安装。
        await updater.install()
        if (disposed) return
        patch({ status: 'restarting' })
        logger.info('install requested, waiting for installer to quit app')
        track('install.start', { to_version: update.version, action: update.action })
        quitTimer = setTimeout(() => {
          quitTimer = undefined
          if (disposed || state.status !== 'restarting') return
          fail('install', 'error.installTimeout')
          logger.error('install timed out waiting for app quit')
          track('install.fail', { to_version: update.version, reason: 'timeout' })
        }, INSTALL_QUIT_TIMEOUT)
      } catch (error) {
        if (disposed) return
        fail('install', 'error.installFailed', error); logger.error('install failed', error)
        track('install.fail', { to_version: update.version, reason: 'error' })
      }
    })
    const promise = task.finally(() => { if (installInFlight === promise) installInFlight = undefined })
    installInFlight = promise
    return promise
  }
  async function downloadAndInstall() {
    if (disposed || busy(state.status)) return
    if (state.downloadedVersion !== state.update?.version) await startDownload(true)
    if (!disposed && state.status === 'ready-to-install') await installAndRestart()
  }
  async function retry() {
    if (disposed) return
    // 检查失败就重新检查，哪怕还记着上次查到的版本；弹窗开着时结果留在弹窗里，否则留在设置页。
    if (!state.update || state.errorStage === 'check') await (state.dialogOpen ? checkForUpdates(true) : checkInPage())
    else if (state.errorStage === 'install' && state.downloadedVersion === state.update.version) await installAndRestart()
    else await downloadAndInstall()
  }
  const focus = () => { if (!disposed && Date.now() - lastCheckAt >= AUTO_CHECK_INTERVAL) void checkForUpdates() }
  function dispose() {
    if (disposed) return
    disposed = true
    clearInterval(autoTimer); clearTimeout(quitTimer)
    window.removeEventListener('focus', focus)
    unlistenProgress?.(); unlistenProgress = undefined
    listeners.clear()
  }
  return {
    subscribe(listener: () => void) { if (disposed) return () => {}; listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => state,
    isLocked, checkForUpdates, checkInPage, startDownload, installAndRestart, downloadAndInstall, retry, setDialogOpen,
    openDialog() {
      if (disposed || !state.update) return
      if (state.status === 'error') patch({ status: state.errorStage === 'install' && state.downloadedVersion === state.update.version ? 'ready-to-install' : 'available', errorKey: '', errorDetail: '' })
      setDialogOpen(true)
    },
    setInternal(internal: boolean) {
      if (disposed || state.internal === internal) return
      patch({ internal }); void synchronizeIdentity()
    },
    async setAutoDownload(value: boolean) {
      await loadPreferences(); if (disposed) return
      // 写入串行化；失败只回滚仍属本次选择的值，回到最后确认落盘的值而非旧乐观状态。
      const revision = ++autoRevision
      patch({ autoDownload: value, preferenceError: '' }); void synchronizeIdentity(false)
      preferenceWrites = preferenceWrites.then(async () => {
        if (disposed) return
        await saved.set('auto-download', value); durableAuto = value
      }).catch(error => {
        if (disposed) return
        logger.warn('failed to save update preference', error)
        if (revision === autoRevision) { patch({ autoDownload: durableAuto, preferenceError: 'error.preferencesFailed' }); void synchronizeIdentity(false) }
      })
      await preferenceWrites
    },
    async setChannel(value: UpdateChannelPreference) {
      await loadPreferences(); if (disposed) return
      // 通道失败回滚后也同步主进程，避免界面与下一次更新检查使用不同偏好。
      const revision = ++channelRevision
      patch({ channel: value, preferenceError: '' }); void synchronizeIdentity()
      preferenceWrites = preferenceWrites.then(async () => {
        if (disposed) return
        await saved.set('channel', value); durableChannel = value
      }).catch(error => {
        if (disposed) return
        logger.warn('failed to save update channel', error)
        if (revision === channelRevision) { patch({ channel: durableChannel, preferenceError: 'error.preferencesFailed' }); void synchronizeIdentity() }
      })
      await preferenceWrites
    },
    start() {
      if (disposed || started) return () => {}
      started = true
      initialize = loadPreferences().then(async () => {
        if (disposed || !updater) return
        await synchronizeIdentity()
        if (disposed) return
        autoTimer = setInterval(() => { void checkForUpdates() }, AUTO_CHECK_INTERVAL)
        window.addEventListener('focus', focus)
      })
      return dispose
    },
    ready: () => initialize ?? Promise.resolve(),
    dispose,
  }
}
export type Updater = ReturnType<typeof createUpdater>
export function updateProgress(state: ReturnType<Updater['getSnapshot']>): number | null {
  return state.totalBytes ? Math.min(100, Math.round(state.downloadedBytes / state.totalBytes * 100)) : null
}

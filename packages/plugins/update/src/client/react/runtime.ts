import type { AppPreferences, AppLogger } from '@ftai/plugin-sdk/app'
import type {
  AppBundledReleaseNotes,
  AppUpdater,
  AppUpdateCheck,
  AppUpdateHostWorkStatus,
  TrackingValue,
  UpdateChannelPreference,
} from '@ftai/plugin-sdk-internal/app'

export type UpdateStatus = 'idle' | 'checking' | 'available' | 'latest' | 'downloading' | 'ready-to-install' | 'installing' | 'restarting' | 'error'
export type ErrorStage = 'check' | 'download' | 'install'
export type SidebarStripKind =
  | 'waiting-idle'
  | 'installing'
  | 'checking'
  | 'downloading'
  | 'failed'
  | 'ready'
  | 'metered'
  | 'available'
  | 'updated'
  | null

export interface PostUpdateNotice {
  version: string
  fromVersion: string
  shownAt: number
  releaseNotes?: string | null
  rawJson?: unknown
}

export interface UpdaterOptions {
  /** 仅用于持久化非设置类 UI 元数据（延迟露面时间戳、升级后日志提示），写入失败静默降级不影响设置页。 */
  uiStorage?: AppPreferences | null
  /** 当前版本构建期固化的双语更新说明（源自 CHANGELOG.md）；作为升级后弹窗的首选离线真源。 */
  bundledReleaseNotes?: AppBundledReleaseNotes | null
  /** 后台静默下载就绪后的延迟露面时长，默认 3 小时（优先留给空闲静默重启无感完成）。 */
  revealDelayMs?: number
  /** 「已更新到 vX.Y.Z」卡片的自动过期时长，默认 7 天。 */
  postUpdateTtlMs?: number
  /** 「等待完成后重启」轮询宿主空闲态的间隔，默认 3 秒。 */
  idlePollMs?: number
}

const AUTO_CHECK_INTERVAL = 4 * 60 * 60 * 1000
const INSTALL_QUIT_TIMEOUT = 90_000
export const DEFAULT_BANNER_REVEAL_DELAY_MS = 3 * 60 * 60 * 1000
export const DEFAULT_POST_UPDATE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_IDLE_POLL_MS = 3_000

const KEY_STAGED_BANNER = 'staged-banner'
const KEY_LAST_SEEN_VERSION = 'last-seen-version'
const KEY_PENDING_NOTES = 'pending-release-notes'
const KEY_POST_UPDATE_NOTICE = 'post-update-notice'

/** 正在检查、下载或安装的状态。 */
const isBusy = (status: UpdateStatus) => ['checking', 'downloading', 'installing', 'restarting'].includes(status)

/** 宿主不提供任务状态时视为空闲。 */
const IDLE_HOST_WORK: AppUpdateHostWorkStatus = { idle: true, activeSessions: 0, activeTerminals: 0, pendingInteractions: 0, remoteControlConnected: false }

interface StagedBannerRecord {
  version: string
  stagedAt: number
}

interface PendingReleaseNotesRecord {
  version: string
  releaseNotes?: string | null
  rawJson?: unknown
}

/**
 * 比较两个语义化版本号，判断 `next` 是否严格高于 `prev`。
 * 仅用于「升级后展示已更新卡片」：首次安装、同版本重启或回退均不触发。
 */
export function isNewerVersion(next: string, prev: string): boolean {
  const clean = (raw: string) => raw.trim().replace(/^v/i, '')
  const a = clean(next), b = clean(prev)
  if (!a || !b || a === b) return false
  const parse = (value: string) => {
    const [corePart = '', prePart = ''] = value.split('-', 2)
    const nums = corePart.split('.').map(part => Number.parseInt(part, 10))
    return { nums, pre: prePart }
  }
  const pa = parse(a), pb = parse(b)
  if (pa.nums.some(Number.isNaN) || pb.nums.some(Number.isNaN)) return false
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const na = pa.nums[i] ?? 0, nb = pb.nums[i] ?? 0
    if (na !== nb) return na > nb
  }
  // 同主次修订号时：正式版 > 预发布版；同为预发布版按字典序升序（如 beta.2 > beta.1）。
  if (!pa.pre && pb.pre) return true
  if (pa.pre && !pb.pre) return false
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true }) > 0
}

function parseStagedBanner(raw: unknown): StagedBannerRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.version !== 'string' || typeof record.stagedAt !== 'number' || !Number.isFinite(record.stagedAt)) return null
  return { version: record.version, stagedAt: record.stagedAt }
}

function parsePendingNotes(raw: unknown): PendingReleaseNotesRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.version !== 'string') return null
  return {
    version: record.version,
    releaseNotes: typeof record.releaseNotes === 'string' ? record.releaseNotes : null,
    rawJson: record.rawJson,
  }
}

function parsePostUpdateNotice(raw: unknown): PostUpdateNotice | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (
    typeof record.version !== 'string' ||
    typeof record.fromVersion !== 'string' ||
    typeof record.shownAt !== 'number' ||
    !Number.isFinite(record.shownAt)
  ) {
    return null
  }
  return {
    version: record.version,
    fromVersion: record.fromVersion,
    shownAt: record.shownAt,
    releaseNotes: typeof record.releaseNotes === 'string' ? record.releaseNotes : null,
    rawJson: record.rawJson,
  }
}

/**
 * 本代插件拥有状态、轮询与订阅；主进程拥有安装包及系统安装序列，撤销不取消已发出的系统操作。
 * 埋点（`track`）只报下载与安装的结果；检查每 4 小时一次、离线也会失败，不报。装好以后新版本的 app_version 就是结果。
 */
export function createUpdater(
  updater: AppUpdater | null,
  saved: AppPreferences,
  version: string,
  logger: AppLogger,
  track: (name: string, properties?: Record<string, TrackingValue>) => void = () => {},
  options: UpdaterOptions = {},
) {
  const uiStorage = options.uiStorage ?? null
  const bundledReleaseNotes = options.bundledReleaseNotes ?? null
  const revealDelayMs = options.revealDelayMs ?? DEFAULT_BANNER_REVEAL_DELAY_MS
  const postUpdateTtlMs = options.postUpdateTtlMs ?? DEFAULT_POST_UPDATE_TTL_MS
  const idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS

  let state = {
    status: 'idle' as UpdateStatus, dialogOpen: false, currentVersion: version,
    // 上次确认已是最新的时间，只在 latest 时显示；每次启动都会检查，不落盘。
    checkedAt: 0,
    update: null as AppUpdateCheck | null, downloadedVersion: null as string | null,
    checkMode: 'silent' as 'silent' | 'interactive',
    downloadMode: 'silent' as 'silent' | 'interactive',
    /** 本次下载是否已被用户显式查看或触发（如手动检查、点开弹窗后「后台继续」）；为 true 时在侧栏展示进度并在完成后立即露面。 */
    downloadTracked: false,
    downloadedBytes: 0, totalBytes: null as number | null,
    meteredPaused: false,
    bannerRevealed: false,
    installFailedVersion: null as string | null,
    busyDialogOpen: false,
    busyWork: null as AppUpdateHostWorkStatus | null,
    waitingForIdle: false,
    meteredDialogOpen: false,
    postUpdateNotice: null as PostUpdateNotice | null,
    postUpdateDialogOpen: false,
    errorKey: '', errorDetail: '', errorStage: 'check' as ErrorStage,
    loaded: false, autoDownload: true, channel: 'unset' as UpdateChannelPreference,
    preferenceError: '', internal: false,
  }
  let disposed = false, started = false, load: Promise<void> | undefined, initialize: Promise<void> | undefined
  let checkInFlight: { revision: number; promise: Promise<void>; userInitiated: boolean } | undefined
  let downloadInFlight: Promise<void> | undefined, installInFlight: Promise<void> | undefined
  let identityRevision = 0, identityReady = -1, identityWrites = Promise.resolve()
  let preferenceWrites = Promise.resolve(), autoRevision = 0, channelRevision = 0
  let durableAuto = true, durableChannel: UpdateChannelPreference = 'unset'
  let lastCheckAt = 0
  let autoTimer: ReturnType<typeof setInterval> | undefined
  let quitTimer: ReturnType<typeof setTimeout> | undefined
  let revealTimer: ReturnType<typeof setTimeout> | undefined
  let idlePollTimer: ReturnType<typeof setInterval> | undefined
  let idlePollInFlight = false
  let unlistenProgress: (() => void) | undefined
  let cachedStagedBanner: StagedBannerRecord | null = null
  let cachedFailedVersions: Record<string, number> = {}
  const listeners = new Set<() => void>()

  const patch = (next: Partial<typeof state>) => {
    if (disposed) return
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  function saveUiKey(key: string, value: unknown) {
    if (!uiStorage) return
    void uiStorage.set(key, value).catch(error => {
      if (!disposed) logger.warn(`failed to persist update ui state (${key})`, error)
    })
  }
  function fail(stage: ErrorStage, key: string, error?: unknown) {
    const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    // 更新器的报错可能带多行响应头，界面只显示第一行，完整内容在日志里。
    patch({ status: 'error', errorStage: stage, errorKey: key, errorDetail: detail.split('\n', 1)[0]! })
  }
  function clearRevealTimer() {
    if (revealTimer !== undefined) { clearTimeout(revealTimer); revealTimer = undefined }
  }
  function clearIdlePoll() {
    if (idlePollTimer !== undefined) { clearInterval(idlePollTimer); idlePollTimer = undefined }
    idlePollInFlight = false
  }
  function hasInstallFailed(targetVersion: string): boolean {
    if (state.installFailedVersion === targetVersion) return true
    return (cachedFailedVersions[targetVersion] ?? 0) > 0
  }
  /**
   * 维护下载就绪后的延迟露面计时：
   * - 手动检查/下载、强制更新、或该版本此前静默安装失败过 → 立刻露面（stagedAt = 0）；
   * - 后台静默下载 → 持久化首个就绪时间，满 revealDelayMs（默认 3 小时）后自动露面，优先把升级机会留给空闲静默重启。
   */
  function armBannerReveal(targetVersion: string, immediate: boolean) {
    clearRevealTimer()
    const forceReveal = immediate || hasInstallFailed(targetVersion) || revealDelayMs <= 0
    let stagedAt: number
    if (forceReveal) {
      stagedAt = 0
      cachedStagedBanner = { version: targetVersion, stagedAt: 0 }
      saveUiKey(KEY_STAGED_BANNER, cachedStagedBanner)
    } else if (cachedStagedBanner?.version === targetVersion && cachedStagedBanner.stagedAt <= Date.now()) {
      stagedAt = cachedStagedBanner.stagedAt
    } else {
      stagedAt = Date.now()
      cachedStagedBanner = { version: targetVersion, stagedAt }
      saveUiKey(KEY_STAGED_BANNER, cachedStagedBanner)
    }
    const remaining = stagedAt === 0 ? 0 : Math.max(0, stagedAt + revealDelayMs - Date.now())
    if (remaining <= 0) {
      patch({ bannerRevealed: true })
      return
    }
    patch({ bannerRevealed: false })
    revealTimer = setTimeout(() => {
      revealTimer = undefined
      if (!disposed && state.downloadedVersion === targetVersion) {
        patch({ bannerRevealed: true })
      }
    }, remaining)
  }
  /** 启动时读取 UI 元数据与静默安装失败记录，判断当前启动是否刚完成一次版本升级。 */
  async function loadUiMetadata() {
    const [stealthStatus, stagedRaw, lastSeenRaw, pendingNotesRaw, existingNoticeRaw] = await Promise.all([
      updater?.getStealthStatus?.().catch(() => null) ?? Promise.resolve(null),
      uiStorage ? uiStorage.get(KEY_STAGED_BANNER, null).catch(() => null) : Promise.resolve(null),
      uiStorage ? uiStorage.get(KEY_LAST_SEEN_VERSION, '').catch(() => '') : Promise.resolve(''),
      uiStorage ? uiStorage.get(KEY_PENDING_NOTES, null).catch(() => null) : Promise.resolve(null),
      uiStorage ? uiStorage.get(KEY_POST_UPDATE_NOTICE, null).catch(() => null) : Promise.resolve(null),
    ])
    if (disposed) return

    cachedStagedBanner = parseStagedBanner(stagedRaw)
    cachedFailedVersions = stealthStatus?.failedVersions ?? {}
    let installFailedVersion = stealthStatus?.lastInstallFailedVersion ?? null
    if (!installFailedVersion) {
      const firstFailed = Object.entries(cachedFailedVersions).find(([, count]) => count > 0)
      if (firstFailed) installFailedVersion = firstFailed[0]
    }

    let postUpdateNotice: PostUpdateNotice | null = null
    if (uiStorage && version) {
      const now = Date.now()
      const lastSeen = typeof lastSeenRaw === 'string' ? lastSeenRaw : ''
      const pendingNotes = parsePendingNotes(pendingNotesRaw)
      const existingNotice = parsePostUpdateNotice(existingNoticeRaw)

      if (lastSeen && isNewerVersion(version, lastSeen)) {
        // 版本号真实升高：生成新的「已更新到 vX.Y.Z」卡片。
        // 优先使用随当前版本包固化的 CHANGELOG（渲染时按语言与内部身份动态挑选，无需把大段说明重复写入偏好）；
        // 仅当当前构建未固化说明时，回退复用重启前落盘的 pending-release-notes。
        const matchedNotes = !bundledReleaseNotes && pendingNotes && pendingNotes.version === version ? pendingNotes : null
        postUpdateNotice = {
          version,
          fromVersion: lastSeen,
          shownAt: now,
          releaseNotes: matchedNotes?.releaseNotes ?? null,
          rawJson: matchedNotes?.rawJson,
        }
        saveUiKey(KEY_POST_UPDATE_NOTICE, postUpdateNotice)
        saveUiKey(KEY_PENDING_NOTES, null)
        saveUiKey(KEY_STAGED_BANNER, null)
        cachedStagedBanner = null
      } else if (
        existingNotice &&
        existingNotice.version === version &&
        now - existingNotice.shownAt >= 0 &&
        now - existingNotice.shownAt < postUpdateTtlMs
      ) {
        postUpdateNotice = existingNotice
      } else if (existingNotice) {
        saveUiKey(KEY_POST_UPDATE_NOTICE, null)
      }

      if (lastSeen !== version) {
        saveUiKey(KEY_LAST_SEEN_VERSION, version)
      }
    }

    if (installFailedVersion !== state.installFailedVersion || postUpdateNotice !== state.postUpdateNotice) {
      patch({ installFailedVersion, postUpdateNotice })
    }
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
  function executeCheck(interactive: boolean, trackAutoDownload = false): Promise<void> {
    if (disposed || !updater || identityReady !== identityRevision) return Promise.resolve()
    if (['downloading', 'installing', 'restarting'].includes(state.status)) {
      if ((interactive || trackAutoDownload) && state.status === 'downloading' && !state.downloadTracked) {
        patch({ downloadTracked: true })
      }
      return Promise.resolve()
    }
    if (checkInFlight) {
      const previous = checkInFlight
      if (interactive || trackAutoDownload) {
        previous.userInitiated = true
        if (interactive && state.checkMode !== 'interactive') patch({ checkMode: 'interactive' })
      }
      return previous.promise.then(() => {
        if (!disposed && previous.revision !== identityRevision) return executeCheck(interactive, trackAutoDownload)
      })
    }
    const revision = identityRevision
    const entry = { revision, promise: Promise.resolve(), userInitiated: interactive || trackAutoDownload }
    // 先登记 Promise 再调用端口，同步抛错与组件同时点击也不会重复检查。
    const task = Promise.resolve().then(async () => {
      if (disposed) return
      patch({ status: 'checking', checkMode: interactive ? 'interactive' : 'silent', errorKey: '', errorDetail: '', errorStage: 'check' })
      logger.info('check started', { interactive })
      try {
        const update = await updater.check()
        if (disposed || revision !== identityRevision) return
        const userInitiated = entry.userInitiated
        const isInteractiveCheck = interactive || state.checkMode === 'interactive'
        if (!update) {
          clearRevealTimer()
          patch({ update: null, downloadedVersion: null, downloadTracked: false, meteredPaused: false, bannerRevealed: false, status: 'latest', checkedAt: Date.now() })
        } else if (state.downloadedVersion === update.version) {
          // 包由主进程保管，复查同一版本时保留已下载状态，但接收最新的强制更新决策；手动复查立即揭开延迟提示。
          patch({ update, currentVersion: update.currentVersion, meteredPaused: false, status: 'ready-to-install', ...(update.action === 'forced' ? { dialogOpen: true } : {}) })
          if (userInitiated || update.action === 'forced') armBannerReveal(update.version, true)
        } else {
          patch({ update, currentVersion: update.currentVersion, downloadedVersion: null, downloadTracked: false, meteredPaused: false, bannerRevealed: false, status: 'available' })
          if (!isInteractiveCheck && update.action === 'forced') void startDownload(false, userInitiated)
          else if (!isInteractiveCheck && state.autoDownload) {
            let metered = false
            try { metered = await updater.isMeteredNetwork() }
            catch (error) { if (!disposed) logger.warn('network cost check failed, proceeding with download', error) }
            if (disposed || revision !== identityRevision || state.update !== update || !state.autoDownload) return
            if (metered) patch({ meteredPaused: true })
            else void startDownload(false, userInitiated)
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
    entry.promise = promise
    checkInFlight = entry
    return promise
  }
  async function checkForUpdates(interactive = false, trackAutoDownload = false) {
    if (disposed) return
    if (interactive) {
      patch({
        dialogOpen: true,
        ...(state.status === 'downloading' ? { downloadTracked: true } : {}),
        ...(state.status === 'checking' ? { checkMode: 'interactive' } : {}),
      })
      if (state.status === 'ready-to-install' && state.update && !state.bannerRevealed) {
        armBannerReveal(state.update.version, true)
      }
    } else if (trackAutoDownload) {
      if (state.status === 'downloading' && !state.downloadTracked) patch({ downloadTracked: true })
      if (state.status === 'ready-to-install' && state.update && !state.bannerRevealed) {
        armBannerReveal(state.update.version, true)
      }
    }
    if (!updater) { if (interactive) fail('check', 'error.desktopOnly'); return }
    await loadPreferences()
    await identityWrites
    if (!disposed && identityReady !== identityRevision) await synchronizeIdentity(false)
    if (!disposed) await executeCheck(interactive, trackAutoDownload)
  }
  /** 设置页里的检查：结果只留在页内，不弹窗；有新版本时和后台检查一样按「自动下载更新」处理，并显式接管侧栏进度与就绪露面。 */
  async function checkInPage() {
    if (disposed) return
    if (!updater) { fail('check', 'error.desktopOnly'); return }
    await checkForUpdates(false, true)
  }
  function startDownload(interactive = false, tracked = interactive): Promise<void> {
    if (disposed || !updater || !state.update) return Promise.resolve()
    if (downloadInFlight) {
      if ((interactive || tracked) && !state.downloadTracked) patch({ downloadTracked: true })
      return downloadInFlight
    }
    if (['ready-to-install', 'installing', 'restarting'].includes(state.status)) return Promise.resolve()
    const update = state.update
    const task = Promise.resolve().then(async () => {
      if (disposed) return
      patch({
        status: 'downloading',
        downloadMode: interactive ? 'interactive' : 'silent',
        downloadTracked: interactive || tracked,
        meteredPaused: false,
        errorKey: '',
        errorDetail: '',
        downloadedBytes: 0,
        totalBytes: null,
        errorStage: 'download',
      })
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
        // 下载完成即落盘离线更新说明：无论是手动重启还是主进程空闲静默重启，新版本启动都能直接读到。
        saveUiKey(KEY_PENDING_NOTES, {
          version: update.version,
          releaseNotes: update.releaseNotes ?? null,
          rawJson: update.rawJson,
        })
        const revealImmediately = interactive || state.downloadTracked || update.action === 'forced'
        patch({
          status: 'ready-to-install',
          downloadedVersion: update.version,
          downloadTracked: false,
          downloadedBytes: state.totalBytes ?? state.downloadedBytes,
          ...(update.action === 'forced' ? { dialogOpen: true } : {}),
        })
        armBannerReveal(update.version, revealImmediately)
        logger.info('download completed, ready to install', { version: update.version })
        track('download.success', { to_version: update.version, action: update.action, mode: interactive ? 'interactive' : 'silent' })
      } catch (error) {
        if (disposed) return
        logger.warn('download failed', error)
        track('download.fail', { to_version: update.version, action: update.action, mode: interactive ? 'interactive' : 'silent' })
        if (interactive || state.dialogOpen) fail('download', 'error.installFailed', error)
        else patch({ status: 'available', downloadTracked: false })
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
    clearIdlePoll()
    const task = Promise.resolve().then(async () => {
      if (disposed) return
      clearTimeout(quitTimer)
      patch({ status: 'installing', busyDialogOpen: false, waitingForIdle: false, errorKey: '', errorDetail: '', errorStage: 'install' })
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
  /**
   * 点击「重启以更新」时的任务保护入口（对齐 Claude）：
   * 先问 Rust 宿主当前是否有活跃会话/后台终端/待确认交互/远程控制；
   * 空闲则直接重启安装，有活跃任务则弹出小确认框供用户选择「等待完成后重启」或「仍然重启」。
   */
  async function requestInstallOrConfirm(): Promise<'restarting' | 'busy' | 'noop'> {
    if (disposed || !updater || !state.update || state.downloadedVersion !== state.update.version) return 'noop'
    if (state.status !== 'ready-to-install') return 'noop'
    if (updater.getHostWorkStatus) {
      let work: AppUpdateHostWorkStatus | null = null
      try {
        work = await updater.getHostWorkStatus()
      } catch (error) {
        // 用户显式点击了重启：若宿主探测异常（例如宿主已退出），不阻断用户手动更新。
        logger.warn('host work status check failed on manual restart, proceeding', error)
      }
      if (disposed || state.status !== 'ready-to-install') return 'noop'
      if (work && !work.idle) {
        patch({ busyDialogOpen: true, busyWork: work })
        return 'busy'
      }
    }
    await installAndRestart()
    return 'restarting'
  }
  function startWaitForIdle() {
    if (disposed || state.status !== 'ready-to-install' || !state.update) return
    clearIdlePoll()
    patch({ busyDialogOpen: false, waitingForIdle: true })
    const poll = async () => {
      if (disposed || !state.waitingForIdle || state.status !== 'ready-to-install' || idlePollInFlight) return
      idlePollInFlight = true
      try {
        const work = updater?.getHostWorkStatus ? await updater.getHostWorkStatus() : IDLE_HOST_WORK
        if (disposed || !state.waitingForIdle || state.status !== 'ready-to-install') return
        if (work.idle) {
          clearIdlePoll()
          await installAndRestart()
        } else {
          patch({ busyWork: work })
        }
      } catch (error) {
        if (!disposed) logger.warn('idle poll failed while waiting to restart', error)
      } finally {
        idlePollInFlight = false
      }
    }
    idlePollTimer = setInterval(() => { void poll() }, idlePollMs)
    void poll()
  }
  function cancelWaitForIdle() {
    if (disposed) return
    clearIdlePoll()
    if (state.waitingForIdle) patch({ waitingForIdle: false })
  }
  function setBusyDialogOpen(open: boolean) {
    if (!disposed) patch({ busyDialogOpen: open })
  }
  function setMeteredDialogOpen(open: boolean) {
    if (!disposed) patch({ meteredDialogOpen: open })
  }
  async function confirmMeteredDownload() {
    if (disposed) return
    patch({ meteredDialogOpen: false, meteredPaused: false })
    await startDownload(true)
  }
  function openPostUpdateNotes() {
    if (!disposed && state.postUpdateNotice) patch({ postUpdateDialogOpen: true })
  }
  function dismissPostUpdateNotice() {
    if (disposed) return
    if (state.postUpdateNotice || state.postUpdateDialogOpen) {
      patch({ postUpdateNotice: null, postUpdateDialogOpen: false })
      saveUiKey(KEY_POST_UPDATE_NOTICE, null)
    }
  }
  function setPostUpdateDialogOpen(open: boolean) {
    if (disposed) return
    if (open) {
      if (state.postUpdateNotice) patch({ postUpdateDialogOpen: true })
    } else {
      // 用户看完本版更新说明并关掉弹窗后，自动收起「已更新到 vX.Y.Z」卡片，不再占侧栏空间。
      dismissPostUpdateNotice()
    }
  }
  async function downloadAndInstall() {
    if (disposed || isBusy(state.status)) return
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
    clearInterval(autoTimer); clearTimeout(quitTimer); clearRevealTimer(); clearIdlePoll()
    window.removeEventListener('focus', focus)
    unlistenProgress?.(); unlistenProgress = undefined
    listeners.clear()
  }
  return {
    subscribe(listener: () => void) { if (disposed) return () => {}; listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => state,
    getBundledReleaseNotes: () => bundledReleaseNotes,
    isLocked, checkForUpdates, checkInPage, startDownload, installAndRestart, requestInstallOrConfirm,
    startWaitForIdle, cancelWaitForIdle, setBusyDialogOpen, setMeteredDialogOpen, confirmMeteredDownload,
    openPostUpdateNotes, dismissPostUpdateNotice, setPostUpdateDialogOpen,
    downloadAndInstall, retry, setDialogOpen,
    openDialog() {
      if (disposed || !state.update) return
      if (state.status === 'downloading' && !state.downloadTracked) patch({ downloadTracked: true })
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
      patch({ autoDownload: value, meteredPaused: value ? state.meteredPaused : false, preferenceError: '' }); void synchronizeIdentity(false)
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
      initialize = Promise.all([loadPreferences(), loadUiMetadata()]).then(async () => {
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
export type UpdateSnapshot = ReturnType<Updater['getSnapshot']>

export function updateProgress(state: UpdateSnapshot): number | null {
  return state.totalBytes ? Math.min(100, Math.round(state.downloadedBytes / state.totalBytes * 100)) : null
}

/**
 * 推导侧栏底槽当前应该展示哪一种一行卡片（返回 null 表示保持完全安静不占位）：
 * 1. 后台静默检查与后台静默下载完全隐身，只在用户主动触发检查/下载时展示进度；
 * 2. 下载就绪后默认延迟 3 小时露面（优先留给空闲静默重启），强制更新、手动检查或上次安装失败立即露面；
 * 3. 无更高优先级的待更新/进行中状态时，才展示升级后的「已更新到 vX.Y.Z」卡片。
 */
export function resolveSidebarStrip(state: UpdateSnapshot): SidebarStripKind {
  if (state.status === 'installing' || state.status === 'restarting') return 'installing'
  if (state.waitingForIdle && state.status === 'ready-to-install' && state.update) return 'waiting-idle'
  if (state.status === 'checking') return state.checkMode === 'interactive' ? 'checking' : null
  if (state.status === 'downloading') return state.downloadMode === 'interactive' || state.downloadTracked ? 'downloading' : null
  if (state.status === 'ready-to-install' && state.update) {
    if (state.installFailedVersion === state.update.version) return 'failed'
    if (state.update.action === 'forced' || state.bannerRevealed) return 'ready'
  } else if (state.status === 'available' && state.update) {
    if (state.meteredPaused) return 'metered'
    if (!state.autoDownload) return 'available'
  }
  if (state.postUpdateNotice) return 'updated'
  return null
}

/**
 * 侧栏收起时，「展开侧栏」按钮是否应挂起克制提示圆点：
 * 仅在需要用户重启或正在等待空闲重启时提示；「已更新到 vX.Y.Z」和计费暂停均不挂圆点，避免制造焦虑。
 */
export function resolveCollapsedSidebarAttention(state: UpdateSnapshot): { kind: 'ready' | 'failed' | 'waiting-idle'; tone: 'accent' | 'warning' } | null {
  const strip = resolveSidebarStrip(state)
  if (strip === 'ready') return { kind: 'ready', tone: 'accent' }
  if (strip === 'failed') return { kind: 'failed', tone: 'warning' }
  if (strip === 'waiting-idle') return { kind: 'waiting-idle', tone: 'accent' }
  return null
}

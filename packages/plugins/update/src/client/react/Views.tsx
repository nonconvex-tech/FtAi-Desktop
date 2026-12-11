import { useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import {
  IconAlertCircle,
  IconArrowRight,
  IconCircleArrowUp,
  IconCircleCheck,
  IconDownload,
  IconLoader2,
  IconRefresh,
  IconX,
} from '@tabler/icons-react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  MarkdownView,
  SettingsPage,
  SettingsGroup,
  SettingsRow,
  Switch,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  useMessages,
  useShellNotice,
} from '@ftai/plugin-sdk/app'
import { useInternalUser, type AppUpdateHostWorkStatus } from '@ftai/plugin-sdk-internal/app'
import type { FeatureIcon, MessageScope } from '@ftai/plugin-sdk/features'
import { pickReleaseNotes, resolvePostUpdateReleaseNotes } from '../release-notes.ts'
import { resolveSidebarStrip, updateProgress, type Updater, type UpdateSnapshot } from './runtime.ts'

const formatVersion = (version: string) => !version || version.startsWith('v') ? version : `v${version}`
const titleKeys = { idle: 'idle', checking: 'checking', available: 'available', latest: 'latest', downloading: 'downloading', 'ready-to-install': 'readyToInstall', installing: 'installing', restarting: 'restarting', error: 'checkFailed' } as const
const versionsOf = (state: UpdateSnapshot) => ({ current: formatVersion(state.currentVersion), next: formatVersion(state.update?.version ?? '') })
const statusTitle = (state: UpdateSnapshot, t: MessageScope['t']) => t(`title.${state.status === 'error' && state.errorStage !== 'check' ? 'installFailed' : titleKeys[state.status]}`)
/** 弹窗与设置页共用；设置页的未检查、检查中、已是最新要显示当前版本和检查时间，另外取。 */
function statusDescription(state: UpdateSnapshot, t: MessageScope['t']) {
  const versions = versionsOf(state)
  switch (state.status) {
    case 'available': return t(versions.current ? 'description.availableWithCurrent' : 'description.available', versions)
    case 'latest': return t(versions.current ? 'description.latestWithCurrent' : 'description.latest', versions)
    case 'downloading': return t(state.downloadMode === 'silent' ? 'description.downloadingBackground' : 'description.downloading')
    case 'ready-to-install':
      if (state.update?.action === 'forced') return t('description.readyToInstallForced', versions)
      return t(state.autoDownload ? 'description.readyToInstall' : 'description.readyToInstallManual', versions)
    case 'error': return state.errorDetail ? t('error.withDetail', { message: t(state.errorKey), detail: state.errorDetail }) : t(state.errorKey)
    default: return t(`description.${state.status}`)
  }
}
/** 只有等用户决定要不要更新的两个状态显示更新说明。 */
function visibleNotes(state: UpdateSnapshot, locale: ReturnType<MessageScope['locale']>) {
  if (!state.update || (state.status !== 'available' && state.status !== 'ready-to-install')) return ''
  return pickReleaseNotes(state.update.rawJson, state.update.releaseNotes ?? undefined, locale, state.internal)
}
/** 汇总宿主当前活跃任务，供任务保护弹窗展示清晰说明。 */
function formatBusyDescription(work: AppUpdateHostWorkStatus | null, t: MessageScope['t']): string {
  if (!work) return t('busy.descriptionGeneric')
  const parts: string[] = []
  if (work.activeSessions > 0) parts.push(t('busy.sessions', { count: work.activeSessions }))
  if (work.activeTerminals > 0) parts.push(t('busy.terminals', { count: work.activeTerminals }))
  if (work.pendingInteractions > 0) parts.push(t('busy.interactions', { count: work.pendingInteractions }))
  if (work.remoteControlConnected) parts.push(t('busy.remoteControl'))
  if (!parts.length) return t('busy.descriptionGeneric')
  return t('busy.description', { summary: parts.join(t('busy.listSeparator')) })
}
/** 状态行右侧的按钮：等用户动作的状态用主操作，其余用 outline。 */
function StatusButton({ label, icon: Icon, onClick, primary, pending }: { label: string; icon: FeatureIcon; onClick(): void; primary?: boolean; pending?: boolean }) {
  return <Button variant={primary ? 'default' : 'outline'} size="sm" className="h-8 shrink-0 gap-2 px-3" disabled={pending} onClick={onClick}>
    {pending ? <IconLoader2 className="size-4 animate-spin" /> : <Icon className="size-4" />}{label}
  </Button>
}

// 方案 B：侧栏底槽融入轻卡（无外描边、无底部分割线，复用侧栏行轻底色与圆角 token）。
const STRIP_BASE = 'flex min-h-8.5 w-full items-center gap-2 rounded-[var(--app-shell-context-row-radius)] bg-sidebar-row-fill px-2.5 py-1.5 text-left text-composer transition-colors'
const STRIP_CLICKABLE = `${STRIP_BASE} soft-ring cursor-pointer text-sidebar-foreground hover:bg-sidebar-row-fill-strong active:bg-sidebar-row-fill-strong focus-visible:soft-ring-active`
const STRIP_STATIC = `${STRIP_BASE} text-muted-foreground`

export function createViews(runtime: Updater, messages: MessageScope) {
  const useState = () => useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  return {
    Settings() {
      const scope = useMessages(messages), { t, n, d } = scope, state = useState(), { status } = state
      const progress = updateProgress(state), title = statusTitle(state, t), notes = visibleNotes(state, scope.locale())
      const description = status === 'latest' ? t('settings.status.latest', { current: versionsOf(state).current, time: d(state.checkedAt, { dateStyle: 'medium', timeStyle: 'short' }) })
        : status === 'idle' || status === 'checking' ? t('settings.status.current', versionsOf(state))
          : statusDescription(state, t)
      return <SettingsPage title={t('settings.title')} description={t('settings.description')}>
        <SettingsGroup>
          <SettingsRow title={title} description={description} className={status === 'error' ? 'settings-row-attention' : ''} action={
            status === 'available' ? <StatusButton primary label={t('downloadAndInstall')} icon={IconDownload} onClick={() => { void runtime.downloadAndInstall() }} />
              : status === 'ready-to-install' ? <StatusButton primary label={t('restartNow')} icon={IconRefresh} onClick={() => { void runtime.requestInstallOrConfirm() }} />
                : status === 'error' ? <StatusButton label={t('retry')} icon={IconRefresh} onClick={() => { void runtime.retry() }} />
                  : status === 'idle' || status === 'latest' || status === 'checking' ? <StatusButton label={t('checkForUpdates')} icon={IconRefresh} pending={status === 'checking'} onClick={() => { void runtime.checkInPage() }} />
                    : status === 'downloading' && progress !== null && <span className="text-sm font-medium tabular-nums">{n(progress / 100, { style: 'percent', maximumFractionDigits: 0 })}</span>
          } content={status === 'downloading' ? <div role="progressbar" aria-label={title} aria-valuenow={progress ?? undefined} aria-valuemin={0} aria-valuemax={100} className={progress === null ? 'settings-meter is-indeterminate' : 'settings-meter'} style={{ '--settings-meter-value': `${progress ?? 0}%`, '--settings-meter-color': 'var(--primary)' } as CSSProperties}>
            <span className="settings-meter-fill" />
          </div> : undefined} />
          {/* 覆写 --chat-font-size 而不是写 text-xs：Markdown 的标题与间距都由它推算，要一起缩小。 */}
          {notes && <SettingsRow title={t('releaseNotes')} content={<MarkdownView source={notes} allowRemoteImages className="[--chat-font-size:var(--text-xs)]" />} />}
        </SettingsGroup>
        <SettingsGroup>
          <SettingsRow title={t('settings.autoDownload.title')} description={t('settings.autoDownload.description')} action={
            <Switch checked={state.autoDownload} aria-label={t('settings.autoDownload.title')} onCheckedChange={value => { void runtime.setAutoDownload(value) }} />
          } />
          {/* 关闭 Beta 必须写 stable；unset 会让内部身份再次进入默认灰度池。 */}
          <SettingsRow title={t('settings.betaChannel.title')} description={t('settings.betaChannel.description')} action={
            <Switch checked={state.channel === 'beta'} aria-label={t('settings.betaChannel.title')} onCheckedChange={value => { void runtime.setChannel(value ? 'beta' : 'stable') }} />
          } />
        </SettingsGroup>
        {state.preferenceError && <SettingsGroup variant="plain"><p role="alert" className="text-sm text-destructive">{t(state.preferenceError)}</p></SettingsGroup>}
      </SettingsPage>
    },
    SidebarNotice() {
      const { t, n } = useMessages(messages), { showNotice } = useShellNotice(), state = useState()
      const kind = resolveSidebarStrip(state)
      if (!kind) return null

      const nextVersion = formatVersion(state.update?.version ?? '')
      const progress = updateProgress(state)
      const cancelWait = () => {
        runtime.cancelWaitForIdle()
        showNotice('success', t('busy.cancelledToast'))
      }

      if (kind === 'updated' && state.postUpdateNotice) {
        const updatedVersion = formatVersion(state.postUpdateNotice.version)
        return <div className="window-no-drag px-1 pt-1">
          <Tooltip>
            <div className="flex min-h-8.5 w-full items-center gap-1 rounded-[var(--app-shell-context-row-radius)] bg-sidebar-row-fill pr-1 text-composer text-sidebar-foreground transition-colors hover:bg-sidebar-row-fill-strong">
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="soft-ring flex min-h-8.5 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[var(--app-shell-context-row-radius)] py-1.5 pr-1 pl-2.5 text-left focus-visible:soft-ring-active"
                  onClick={runtime.openPostUpdateNotes}
                >
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
                  <span className="min-w-0 flex-1 truncate">{t('sidebar.updatedTo', { version: updatedVersion })}</span>
                </button>
              </TooltipTrigger>
              <button
                type="button"
                aria-label={t('sidebar.dismissUpdated')}
                className="soft-ring inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-row-fill-strong hover:text-sidebar-foreground focus-visible:soft-ring-active"
                onClick={runtime.dismissPostUpdateNotice}
              >
                <IconX className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            <TooltipContent side="right">{t('sidebar.updatedTooltip')}</TooltipContent>
          </Tooltip>
        </div>
      }

      if (kind === 'waiting-idle') {
        return <div className="window-no-drag px-1 pt-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <div role="status" className={`${STRIP_STATIC} pr-1.5`}>
                <IconLoader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{t('sidebar.waitingForIdle')}</span>
                <button
                  type="button"
                  className="soft-ring shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-row-fill-strong hover:text-sidebar-foreground focus-visible:soft-ring-active"
                  onClick={cancelWait}
                >
                  {t('cancel')}
                </button>
              </div>
            </TooltipTrigger>
            <TooltipContent side="right">{t('sidebar.waitingForIdleTooltip')}</TooltipContent>
          </Tooltip>
        </div>
      }

      if (kind === 'checking' || kind === 'downloading' || kind === 'installing') {
        const label = kind === 'checking' ? t('sidebar.checking') : kind === 'installing' ? t('sidebar.installing') : t('sidebar.downloading')
        const tip = kind === 'downloading'
          ? progress !== null
            ? t('sidebar.downloadingTooltip', { version: nextVersion, percent: n(progress) })
            : t('sidebar.downloadingVersionTooltip', { version: nextVersion })
          : label
        const inner = <>
          <IconLoader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {kind === 'downloading' && progress !== null && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {n(progress / 100, { style: 'percent', maximumFractionDigits: 0 })}
            </span>
          )}
        </>
        return <div className="window-no-drag px-1 pt-1">
          <Tooltip>
            <TooltipTrigger asChild>
              {kind === 'downloading' ? (
                <button type="button" className={STRIP_CLICKABLE} onClick={runtime.openDialog}>
                  {inner}
                </button>
              ) : (
                <div role="status" className={STRIP_STATIC}>
                  {inner}
                </div>
              )}
            </TooltipTrigger>
            <TooltipContent side="right">{tip}</TooltipContent>
          </Tooltip>
        </div>
      }

      const isFailed = kind === 'failed'
      const isMetered = kind === 'metered'
      const isAvailable = kind === 'available'
      const label = isFailed
        ? t('sidebar.relaunchToRetry')
        : isMetered
          ? t('sidebar.updatePaused')
          : isAvailable
            ? t('sidebar.updateAvailable')
            : t('sidebar.relaunchToUpdate')
      const tooltip = isFailed
        ? t('sidebar.relaunchFailedTooltip', { version: nextVersion })
        : isMetered
          ? t('sidebar.updatePausedTooltip', { version: nextVersion })
          : nextVersion
      const handleClick = () => {
        if (isMetered) runtime.setMeteredDialogOpen(true)
        else if (isAvailable) runtime.openDialog()
        else void runtime.requestInstallOrConfirm()
      }

      return <div className="window-no-drag px-1 pt-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className={STRIP_CLICKABLE} onClick={handleClick}>
              {isFailed && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />}
              <span className={`min-w-0 flex-1 truncate ${kind === 'ready' || isFailed ? 'font-medium' : ''}`}>{label}</span>
              <IconArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          {tooltip && <TooltipContent side="right">{tooltip}</TooltipContent>}
        </Tooltip>
      </div>
    },
    Overlay() {
      const scope = useMessages(messages), { t, n } = scope, { showNotice } = useShellNotice(), state = useState(), internal = useInternalUser()
      // 身份跟随只更新插件实例；监听与轮询由 feature.setup 拥有，不随组件 StrictMode 重建。
      useLayoutEffect(() => { runtime.setInternal(internal); return () => runtime.setInternal(false) }, [internal])
      const returnFocus = useRef<HTMLElement | null>(null), progress = updateProgress(state), locked = runtime.isLocked()
      const busy = ['checking', 'downloading', 'installing', 'restarting'].includes(state.status)
      const notes = visibleNotes(state, scope.locale()), title = statusTitle(state, t), description = statusDescription(state, t)
      const Icon = busy ? IconLoader2 : state.status === 'available' ? IconCircleArrowUp : state.status === 'latest' || state.status === 'ready-to-install' ? IconCircleCheck : state.status === 'error' ? IconAlertCircle : IconRefresh
      const iconColor = state.status === 'available' ? 'text-primary' : state.status === 'latest' || state.status === 'ready-to-install' ? 'text-success' : state.status === 'error' ? 'text-destructive' : 'text-muted-foreground'
      // KB/MB 固定一位小数（5.0 MB）；单位名交给 Intl，不手写。
      const bytes = (value: number) => {
        const divisor = value >= 1024 ** 2 ? 1024 ** 2 : value >= 1024 ? 1024 : 1, digits = divisor === 1 ? 0 : 1
        return n(value / divisor, { style: 'unit', unit: divisor === 1 ? 'byte' : divisor === 1024 ? 'kilobyte' : 'megabyte', unitDisplay: 'short', minimumFractionDigits: digits, maximumFractionDigits: digits })
      }
      const downloaded = state.totalBytes ? t('progressBytes', { downloaded: bytes(state.downloadedBytes), total: bytes(state.totalBytes) }) : state.downloadedBytes ? bytes(state.downloadedBytes) : t('preparingDownload')
      const postNotice = state.postUpdateNotice
      const postNotes = resolvePostUpdateReleaseNotes(
        postNotice,
        state.currentVersion,
        runtime.getBundledReleaseNotes(),
        scope.locale(),
        state.internal,
      )

      const handleWaitForIdle = () => {
        runtime.startWaitForIdle()
        showNotice('success', t('busy.waitingToast'), {
          durationMs: 8000,
          actions: [{
            label: t('busy.cancelRestart'),
            onClick: () => {
              runtime.cancelWaitForIdle()
              showNotice('success', t('busy.cancelledToast'))
            },
          }],
        })
      }

      return <>
        {/* 主更新弹窗：用于菜单手动检查、关闭自动下载时的更新说明预览，以及强制更新锁定。 */}
        <Dialog open={state.dialogOpen} onOpenChange={runtime.setDialogOpen}>
          <DialogContent className="max-w-xl" hideClose={locked} onOpenAutoFocus={() => {
            const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
            const menuId = active?.closest('[role="menu"]')?.id
            returnFocus.current = menuId ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menuId)}"]`) ?? active : active
          }} onCloseAutoFocus={event => { if (returnFocus.current?.isConnected) { event.preventDefault(); returnFocus.current.focus() } }}>
            <DialogHeader><div className="flex items-start gap-3 pr-7">
              <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-muted/70"><Icon className={`size-5 ${iconColor} ${busy ? 'animate-spin' : ''}`} /></div>
              <div className="min-w-0 text-left"><DialogTitle>{title}</DialogTitle><DialogDescription className="mt-1.5 leading-5">{description}</DialogDescription></div>
            </div></DialogHeader>
            {/* 50vh：窗口最矮（500px）时只滚说明本身，弹窗外层不再出第二条滚动条。 */}
            {notes && <div className="max-h-[min(24rem,50vh)] overflow-y-auto rounded-lg border border-border/70 bg-muted/35 px-3.5 py-3">
              <div className="mb-1.5 text-xs font-medium text-foreground">{t('releaseNotes')}</div><MarkdownView source={notes} allowRemoteImages />
            </div>}
            {(state.status === 'downloading' || state.status === 'installing') && <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground"><span>{state.status === 'installing' ? t('installingProgress') : downloaded}</span><span>{progress !== null && n(progress / 100, { style: 'percent', maximumFractionDigits: 0 })}</span></div>
              <div role="progressbar" aria-label={title} aria-valuenow={progress ?? undefined} aria-valuemin={0} aria-valuemax={100} className={progress === null && state.status !== 'installing' ? 'settings-meter is-indeterminate' : 'settings-meter'} style={{ '--settings-meter-value': `${state.status === 'installing' ? 100 : progress ?? 0}%`, '--settings-meter-color': 'var(--primary)' } as CSSProperties}>
                <span className="settings-meter-fill" />
              </div>
            </div>}
            <DialogFooter>
              {state.status === 'ready-to-install' ? <>
                {!locked && <Button variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('later')}</Button>}
                <Button onClick={() => { if (locked) void runtime.installAndRestart(); else { runtime.setDialogOpen(false); void runtime.requestInstallOrConfirm() } }}><IconRefresh className="size-4" />{t('restartNow')}</Button>
              </> : state.status === 'available' ? <>
                <Button variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('later')}</Button>
                <Button onClick={() => { void runtime.downloadAndInstall() }}><IconDownload className="size-4" />{t('downloadAndInstall')}</Button>
              </> : state.status === 'latest' ? <Button onClick={() => runtime.setDialogOpen(false)}>{t('gotIt')}</Button>
                : state.status === 'error' ? <><Button variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('close')}</Button><Button onClick={() => { void runtime.retry() }}>{t('retry')}</Button></>
                  : state.status === 'checking' ? <Button variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('close')}</Button>
                    : busy ? <Button variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('continueInBackground')}</Button>
                      : <Button onClick={() => { void runtime.checkForUpdates(true) }}>{t('checkForUpdates')}</Button>}
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 活跃任务保护确认框（对齐 Claude）：点重启时若宿主仍有会话/终端在跑，让用户选择等待完成或仍然重启。 */}
        <Dialog open={state.busyDialogOpen} onOpenChange={runtime.setBusyDialogOpen}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{t('busy.title')}</DialogTitle>
              <DialogDescription className="mt-1.5 leading-5">{formatBusyDescription(state.busyWork, t)}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => runtime.setBusyDialogOpen(false)}>{t('cancel')}</Button>
              <Button variant="outline" onClick={handleWaitForIdle}>{t('busy.waitForIdle')}</Button>
              <Button onClick={() => { void runtime.installAndRestart() }}>{t('busy.restartAnyway')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 计费网络暂停确认框：由用户显式决定是否使用当前流量下载更新包。 */}
        <Dialog open={state.meteredDialogOpen} onOpenChange={runtime.setMeteredDialogOpen}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{t('metered.title')}</DialogTitle>
              <DialogDescription className="mt-1.5 leading-5">{t('metered.description', { version: formatVersion(state.update?.version ?? '') })}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => runtime.setMeteredDialogOpen(false)}>{t('metered.keepPaused')}</Button>
              <Button onClick={() => { void runtime.confirmMeteredDownload() }}><IconDownload className="size-4" />{t('metered.downloadAnyway')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 更新完成后的本版更新说明弹窗：关闭时自动收起侧栏的「已更新到 vX.Y.Z」卡片。 */}
        <Dialog open={state.postUpdateDialogOpen && postNotice !== null} onOpenChange={runtime.setPostUpdateDialogOpen}>
          <DialogContent className="max-w-xl">
            <DialogHeader>
              <div className="flex items-start gap-3 pr-7">
                <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-success/10">
                  <IconCircleCheck className="size-5 text-success" />
                </div>
                <div className="min-w-0 text-left">
                  <DialogTitle>{t('postUpdate.title', { version: formatVersion(postNotice?.version ?? '') })}</DialogTitle>
                  <DialogDescription className="mt-1.5 leading-5">
                    {t('postUpdate.description', {
                      from: formatVersion(postNotice?.fromVersion ?? ''),
                      version: formatVersion(postNotice?.version ?? ''),
                    })}
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>
            {postNotes ? (
              <div className="max-h-[min(24rem,50vh)] overflow-y-auto rounded-lg border border-border/70 bg-muted/35 px-3.5 py-3">
                <div className="mb-1.5 text-xs font-medium text-foreground">{t('releaseNotes')}</div>
                <MarkdownView source={postNotes} allowRemoteImages />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t('postUpdate.noNotes')}</p>
            )}
            <DialogFooter>
              <Button onClick={() => runtime.setPostUpdateDialogOpen(false)}>{t('gotIt')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    },
  }
}

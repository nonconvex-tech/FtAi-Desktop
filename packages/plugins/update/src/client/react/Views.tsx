import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import {
  IconAlertCircle,
  IconArrowRight,
  IconCircleArrowUp,
  IconCircleCheck,
  IconDownload,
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
  Progress,
  Notice,
  SettingsPage,
  SettingsGroup,
  SettingsRow,
  Spinner,
  StatusDot,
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
import { resolveSidebarStrip, updateProgress, type Updater, type UpdateSnapshot, type UpdateStatus } from './runtime.ts'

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
  return <Button variant={primary ? 'default' : 'outline'} className="shrink-0" disabled={pending} onClick={onClick}>
    {pending ? <Spinner size="md" /> : <Icon />}{label}
  </Button>
}

/** 下载与安装进度条；progress 为 null 时是不确定进度。 */
function UpdateProgressBar({ label, progress }: { label: string; progress: number | null }) {
  return progress === null ? <Progress label={label} /> : <Progress label={label} value={progress / 100} />
}

const formatPercent = (n: MessageScope['n'], progress: number) => n(progress / 100, { style: 'percent', maximumFractionDigits: 0 })

/** 更新说明框：主弹窗与升级后弹窗共用；50vh 让窗口最矮（500px）时只滚说明本身，弹窗外层不再出第二条滚动条。 */
function ReleaseNotesBox({ title, source }: { title: string; source: string }) {
  return <div className="max-h-[min(24rem,50vh)] overflow-y-auto rounded-lg border border-border bg-muted px-3 py-3">
    <div className="mb-1.5 text-xs font-medium text-foreground">{title}</div>
    <MarkdownView source={source} allowRemoteImages />
  </div>
}

/** 带圆形图标的弹窗头。 */
function IconDialogHeader({ icon, iconBox, title, description }: { icon: ReactNode; iconBox: string; title: ReactNode; description: ReactNode }) {
  return <DialogHeader>
    <div className="flex items-start gap-3 pr-7">
      <div className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full ${iconBox}`}>{icon}</div>
      <div className="min-w-0 text-left"><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></div>
    </div>
  </DialogHeader>
}

/** 主弹窗头部的状态图标；检查、下载、安装中统一是转圈。 */
const STATUS_ICON = {
  idle: { icon: IconRefresh, color: 'text-muted-foreground' },
  checking: { icon: null, color: 'text-muted-foreground' },
  available: { icon: IconCircleArrowUp, color: 'text-primary' },
  latest: { icon: IconCircleCheck, color: 'text-success' },
  downloading: { icon: null, color: 'text-muted-foreground' },
  'ready-to-install': { icon: IconCircleCheck, color: 'text-success' },
  installing: { icon: null, color: 'text-muted-foreground' },
  restarting: { icon: null, color: 'text-muted-foreground' },
  error: { icon: IconAlertCircle, color: 'text-destructive' },
} satisfies Record<UpdateStatus, { icon: FeatureIcon | null; color: string }>

// 侧栏底槽的一行轻卡：复用侧栏行轻底色。
const STRIP = 'flex min-h-9 w-full items-center gap-2 rounded-lg bg-sidebar-row-fill px-2.5 py-1.5 text-left text-sm'
const STRIP_STATIC = `${STRIP} text-muted-foreground`
const STRIP_CLICKABLE = `${STRIP} focus-ring text-sidebar-foreground transition-colors hover:bg-sidebar-row-fill-strong active:bg-sidebar-row-fill-strong`

type ActionStripKind = 'failed' | 'metered' | 'available' | 'ready'

export function createViews(runtime: Updater, messages: MessageScope) {
  const useState = () => useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  /** 设置页状态行右侧：等用户动作的状态给按钮，下载中给百分比。 */
  function settingsAction(state: UpdateSnapshot, progress: number | null, { t, n }: MessageScope): ReactNode {
    switch (state.status) {
      case 'available': return <StatusButton primary label={t('downloadAndInstall')} icon={IconDownload} onClick={() => { void runtime.downloadAndInstall() }} />
      case 'ready-to-install': return <StatusButton primary label={t('restartNow')} icon={IconRefresh} onClick={() => { void runtime.requestInstallOrConfirm() }} />
      case 'error': return <StatusButton label={t('retry')} icon={IconRefresh} onClick={() => { void runtime.retry() }} />
      case 'idle':
      case 'latest':
      case 'checking': return <StatusButton label={t('checkForUpdates')} icon={IconRefresh} pending={state.status === 'checking'} onClick={() => { void runtime.checkInPage() }} />
      case 'downloading': return progress !== null && <span className="text-sm font-medium tabular-nums">{formatPercent(n, progress)}</span>
      case 'installing':
      case 'restarting': return null
    }
  }
  return {
    Settings() {
      const scope = useMessages(messages), { t, d } = scope, state = useState(), { status } = state
      const progress = updateProgress(state), title = statusTitle(state, t), notes = visibleNotes(state, scope.locale())
      const description = status === 'latest' ? t('settings.status.latest', { current: versionsOf(state).current, time: d(state.checkedAt, { dateStyle: 'medium', timeStyle: 'short' }) })
        : status === 'idle' || status === 'checking' ? t('settings.status.current', versionsOf(state))
          : statusDescription(state, t)
      return <SettingsPage title={t('settings.title')} description={t('settings.description')}>
        <SettingsGroup>
          <SettingsRow title={title} description={description} className={status === 'error' ? 'settings-row-attention' : ''} action={settingsAction(state, progress, scope)}
            content={status === 'downloading' ? <UpdateProgressBar label={title} progress={progress} /> : undefined} />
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
        {state.preferenceError && <SettingsGroup variant="plain"><Notice tone="danger" title={t(state.preferenceError)} /></SettingsGroup>}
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
      // 需要用户点一下的四种卡片，按类型逐一写明；漏写一种编译不通过。
      const actionStrips = {
        failed: { label: t('sidebar.relaunchToRetry'), tooltip: t('sidebar.relaunchFailedTooltip', { version: nextVersion }), emphasized: true, onClick: () => { void runtime.requestInstallOrConfirm() } },
        metered: { label: t('sidebar.updatePaused'), tooltip: t('sidebar.updatePausedTooltip', { version: nextVersion }), emphasized: false, onClick: () => runtime.setMeteredDialogOpen(true) },
        available: { label: t('sidebar.updateAvailable'), tooltip: nextVersion, emphasized: false, onClick: runtime.openDialog },
        ready: { label: t('sidebar.relaunchToUpdate'), tooltip: nextVersion, emphasized: true, onClick: () => { void runtime.requestInstallOrConfirm() } },
      } satisfies Record<ActionStripKind, { label: string; tooltip: string; emphasized: boolean; onClick(): void }>

      const strip = (): ReactNode => {
        if (kind === 'updated') {
          const notice = state.postUpdateNotice
          if (!notice) return null
          return <Tooltip>
            <div className={`${STRIP} gap-1 pr-1 text-sidebar-foreground`}>
              <TooltipTrigger asChild>
                <button type="button" className="focus-ring flex min-w-0 flex-1 items-center gap-2 rounded-md text-left" onClick={runtime.openPostUpdateNotes}>
                  <StatusDot tone="success" />
                  <span className="min-w-0 flex-1 truncate">{t('sidebar.updatedTo', { version: formatVersion(notice.version) })}</span>
                </button>
              </TooltipTrigger>
              <Button variant="ghost" size="icon-xs" aria-label={t('sidebar.dismissUpdated')} onClick={runtime.dismissPostUpdateNotice}>
                <IconX />
              </Button>
            </div>
            <TooltipContent side="right">{t('sidebar.updatedTooltip')}</TooltipContent>
          </Tooltip>
        }

        if (kind === 'waiting-idle') {
          return <Tooltip>
            <TooltipTrigger asChild>
              <div role="status" className={`${STRIP_STATIC} pr-1`}>
                <Spinner />
                <span className="min-w-0 flex-1 truncate">{t('sidebar.waitingForIdle')}</span>
                <Button variant="ghost" size="xs" className="shrink-0" onClick={cancelWait}>{t('cancel')}</Button>
              </div>
            </TooltipTrigger>
            <TooltipContent side="right">{t('sidebar.waitingForIdleTooltip')}</TooltipContent>
          </Tooltip>
        }

        if (kind === 'checking' || kind === 'downloading' || kind === 'installing') {
          const label = kind === 'checking' ? t('sidebar.checking') : kind === 'installing' ? t('sidebar.installing') : t('sidebar.downloading')
          const tip = kind === 'downloading'
            ? progress !== null
              ? t('sidebar.downloadingTooltip', { version: nextVersion, percent: n(progress) })
              : t('sidebar.downloadingVersionTooltip', { version: nextVersion })
            : label
          const inner = <>
            <Spinner />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            {kind === 'downloading' && progress !== null && (
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatPercent(n, progress)}</span>
            )}
          </>
          return <Tooltip>
            <TooltipTrigger asChild>
              {kind === 'downloading'
                ? <button type="button" className={STRIP_CLICKABLE} onClick={runtime.openDialog}>{inner}</button>
                : <div role="status" className={STRIP_STATIC}>{inner}</div>}
            </TooltipTrigger>
            <TooltipContent side="right">{tip}</TooltipContent>
          </Tooltip>
        }

        const action = actionStrips[kind]
        return <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className={STRIP_CLICKABLE} onClick={action.onClick}>
              {kind === 'failed' && <StatusDot tone="warning" />}
              <span className={`min-w-0 flex-1 truncate ${action.emphasized ? 'font-medium' : ''}`}>{action.label}</span>
              <IconArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          {action.tooltip && <TooltipContent side="right">{action.tooltip}</TooltipContent>}
        </Tooltip>
      }

      return <div className="window-no-drag px-1 pt-1">{strip()}</div>
    },
    Overlay() {
      const scope = useMessages(messages), { t, n } = scope, { showNotice } = useShellNotice(), state = useState(), internal = useInternalUser()
      // 身份跟随只更新插件实例；监听与轮询由 feature.setup 拥有，不随组件 StrictMode 重建。
      useLayoutEffect(() => { runtime.setInternal(internal); return () => runtime.setInternal(false) }, [internal])
      const returnFocus = useRef<HTMLElement | null>(null), progress = updateProgress(state), locked = runtime.isLocked()
      const notes = visibleNotes(state, scope.locale()), title = statusTitle(state, t), description = statusDescription(state, t)
      const { icon: StatusIcon, color: statusColor } = STATUS_ICON[state.status]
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
      const closeDialog = () => runtime.setDialogOpen(false)
      // 安装中进度条恒为满格；其余按下载进度，未知时是不确定进度。
      const dialogProgress = state.status === 'installing' ? 100 : progress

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
      const dialogFooter = (): ReactNode => {
        switch (state.status) {
          case 'ready-to-install': return <>
            {!locked && <Button variant="ghost" onClick={closeDialog}>{t('later')}</Button>}
            <Button onClick={() => { if (locked) void runtime.installAndRestart(); else { closeDialog(); void runtime.requestInstallOrConfirm() } }}><IconRefresh />{t('restartNow')}</Button>
          </>
          case 'available': return <>
            <Button variant="ghost" onClick={closeDialog}>{t('later')}</Button>
            <Button onClick={() => { void runtime.downloadAndInstall() }}><IconDownload />{t('downloadAndInstall')}</Button>
          </>
          case 'latest': return <Button onClick={closeDialog}>{t('gotIt')}</Button>
          case 'error': return <>
            <Button variant="ghost" onClick={closeDialog}>{t('close')}</Button>
            <Button onClick={() => { void runtime.retry() }}>{t('retry')}</Button>
          </>
          case 'checking': return <Button variant="ghost" onClick={closeDialog}>{t('close')}</Button>
          case 'downloading':
          case 'installing':
          case 'restarting': return <Button variant="ghost" onClick={closeDialog}>{t('continueInBackground')}</Button>
          case 'idle': return <Button onClick={() => { void runtime.checkForUpdates(true) }}>{t('checkForUpdates')}</Button>
        }
      }

      return <>
        {/* 主更新弹窗：用于菜单手动检查、关闭自动下载时的更新说明预览，以及强制更新锁定。 */}
        <Dialog open={state.dialogOpen} onOpenChange={runtime.setDialogOpen}>
          <DialogContent size="lg" hideClose={locked} onOpenAutoFocus={() => {
            const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
            const menuId = active?.closest('[role="menu"]')?.id
            returnFocus.current = menuId ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menuId)}"]`) ?? active : active
          }} onCloseAutoFocus={event => { if (returnFocus.current?.isConnected) { event.preventDefault(); returnFocus.current.focus() } }}>
            <IconDialogHeader iconBox="bg-muted" title={title} description={description}
              icon={StatusIcon ? <StatusIcon className={`size-5 ${statusColor}`} /> : <Spinner size="md" className={statusColor} />} />
            {notes && <ReleaseNotesBox title={t('releaseNotes')} source={notes} />}
            {(state.status === 'downloading' || state.status === 'installing') && <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground"><span>{state.status === 'installing' ? t('installingProgress') : downloaded}</span><span>{progress !== null && formatPercent(n, progress)}</span></div>
              <UpdateProgressBar label={title} progress={dialogProgress} />
            </div>}
            <DialogFooter>{dialogFooter()}</DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 活跃任务保护确认框（对齐 Claude）：点重启时若宿主仍有会话/终端在跑，让用户选择等待完成或仍然重启。 */}
        <Dialog open={state.busyDialogOpen} onOpenChange={runtime.setBusyDialogOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('busy.title')}</DialogTitle>
              <DialogDescription>{formatBusyDescription(state.busyWork, t)}</DialogDescription>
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
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('metered.title')}</DialogTitle>
              <DialogDescription>{t('metered.description', { version: formatVersion(state.update?.version ?? '') })}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => runtime.setMeteredDialogOpen(false)}>{t('metered.keepPaused')}</Button>
              <Button onClick={() => { void runtime.confirmMeteredDownload() }}><IconDownload />{t('metered.downloadAnyway')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 更新完成后的本版更新说明弹窗：关闭时自动收起侧栏的「已更新到 vX.Y.Z」卡片。 */}
        <Dialog open={state.postUpdateDialogOpen && postNotice !== null} onOpenChange={runtime.setPostUpdateDialogOpen}>
          <DialogContent size="lg">
            <IconDialogHeader iconBox="bg-success/10" icon={<IconCircleCheck className="size-5 text-success" />}
              title={t('postUpdate.title', { version: formatVersion(postNotice?.version ?? '') })}
              description={t('postUpdate.description', { from: formatVersion(postNotice?.fromVersion ?? ''), version: formatVersion(postNotice?.version ?? '') })} />
            {postNotes
              ? <ReleaseNotesBox title={t('releaseNotes')} source={postNotes} />
              : <p className="text-sm text-muted-foreground">{t('postUpdate.noNotes')}</p>}
            <DialogFooter>
              <Button onClick={() => runtime.setPostUpdateDialogOpen(false)}>{t('gotIt')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    },
  }
}

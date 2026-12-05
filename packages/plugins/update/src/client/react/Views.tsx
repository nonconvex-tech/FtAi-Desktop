import { useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import {
  IconAlertCircle,
  IconArrowUp,
  IconCircleArrowUp,
  IconCircleCheck,
  IconDownload,
  IconLoader2,
  IconRefresh,
} from '@tabler/icons-react'
import {
  Button,
  IconButton,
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
} from '@ftai/plugin-sdk/app'
import { useInternalUser } from '@ftai/plugin-sdk-internal/app'
import type { FeatureIcon, MessageScope } from '@ftai/plugin-sdk/features'
import { pickReleaseNotes } from '../release-notes.ts'
import { updateProgress, type Updater } from './runtime.ts'

const formatVersion = (version: string) => !version || version.startsWith('v') ? version : `v${version}`
const titleKeys = { idle: 'idle', checking: 'checking', available: 'available', latest: 'latest', downloading: 'downloading', 'ready-to-install': 'readyToInstall', installing: 'installing', restarting: 'restarting', error: 'checkFailed' } as const
type UpdateState = ReturnType<Updater['getSnapshot']>
const versionsOf = (state: UpdateState) => ({ current: formatVersion(state.currentVersion), next: formatVersion(state.update?.version ?? '') })
const statusTitle = (state: UpdateState, t: MessageScope['t']) => t(`title.${state.status === 'error' && state.errorStage !== 'check' ? 'installFailed' : titleKeys[state.status]}`)
/** 弹窗与设置页共用；设置页的未检查、检查中、已是最新要显示当前版本和检查时间，另外取。 */
function statusDescription(state: UpdateState, t: MessageScope['t']) {
  const versions = versionsOf(state)
  switch (state.status) {
    case 'available': return t(versions.current ? 'description.availableWithCurrent' : 'description.available', versions)
    case 'latest': return t(versions.current ? 'description.latestWithCurrent' : 'description.latest', versions)
    case 'downloading': return t(state.downloadMode === 'silent' ? 'description.downloadingBackground' : 'description.downloading')
    case 'ready-to-install': return t(state.update?.action === 'forced' ? 'description.readyToInstallForced' : 'description.readyToInstall', versions)
    case 'error': return state.errorDetail ? t('error.withDetail', { message: t(state.errorKey), detail: state.errorDetail }) : t(state.errorKey)
    default: return t(`description.${state.status}`)
  }
}
/** 只有等用户决定要不要更新的两个状态显示更新说明。 */
function visibleNotes(state: UpdateState, locale: ReturnType<MessageScope['locale']>) {
  if (!state.update || (state.status !== 'available' && state.status !== 'ready-to-install')) return ''
  return pickReleaseNotes(state.update.rawJson, state.update.releaseNotes ?? undefined, locale, state.internal)
}
/** 状态行右侧的按钮：等用户动作的状态用主操作，其余用 outline。 */
function StatusButton({ label, icon: Icon, onClick, primary, pending }: { label: string; icon: FeatureIcon; onClick(): void; primary?: boolean; pending?: boolean }) {
  return <Button variant={primary ? 'primary' : 'outline'} size="lg" className="h-8 shrink-0 gap-2 px-3" disabled={pending} onClick={onClick}>
    {pending ? <IconLoader2 className="size-4 animate-spin" /> : <Icon className="size-4" />}{label}
  </Button>
}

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
              : status === 'ready-to-install' ? <StatusButton primary label={t('restartNow')} icon={IconRefresh} onClick={() => { void runtime.installAndRestart() }} />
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
    RailButton() {
      const { t, n } = useMessages(messages), state = useState(), progress = updateProgress(state)
      if (!state.update) return null
      const downloading = state.status === 'downloading', installing = state.status === 'installing' || state.status === 'restarting'
      const label = downloading
        ? progress === null ? t('sidebar.downloadingVersion', { version: state.update.version }) : t('sidebar.downloadingProgress', { version: state.update.version, percent: n(progress) })
        : installing ? t('sidebar.installingVersion', { version: state.update.version })
          : t(state.status === 'ready-to-install' ? 'sidebar.readyVersion' : 'sidebar.newVersion', { version: state.update.version })
      return <Tooltip><TooltipTrigger asChild>
        <IconButton variant="ghost" size="xl" className="app-shell-rail-button relative" label={label} onClick={runtime.openDialog} icon={<span className="inline-flex size-6 items-center justify-center rounded-full bg-primary text-primary-foreground">
            {downloading && progress !== null ? <svg className="size-4 -rotate-90" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity="0.3" strokeWidth="2" />
              <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" pathLength="100" strokeDasharray="100" strokeDashoffset={100 - progress} className="transition-[stroke-dashoffset] motion-reduce:transition-none" />
            </svg> : downloading || installing ? <IconLoader2 className="size-4 animate-spin" /> : <IconArrowUp className="size-4" />}
          </span>} />
      </TooltipTrigger><TooltipContent side="right">{label}</TooltipContent></Tooltip>
    },
    Overlay() {
      const scope = useMessages(messages), { t, n } = scope, state = useState(), internal = useInternalUser()
      // 身份跟随只更新插件实例；监听与轮询由 feature.setup 拥有，不随组件 StrictMode 重建。
      useLayoutEffect(() => { runtime.setInternal(internal); return () => runtime.setInternal(false) }, [internal])
      const returnFocus = useRef<HTMLElement | null>(null), progress = updateProgress(state), locked = runtime.isLocked()
      const busy = ['checking', 'downloading', 'installing', 'restarting'].includes(state.status)
      const notes = visibleNotes(state, scope.locale()), title = statusTitle(state, t), description = statusDescription(state, t)
      const Icon = busy ? IconLoader2 : state.status === 'available' ? IconCircleArrowUp : state.status === 'latest' || state.status === 'ready-to-install' ? IconCircleCheck : state.status === 'error' ? IconAlertCircle : IconRefresh
      const iconColor = state.status === 'available' ? 'text-link' : state.status === 'latest' || state.status === 'ready-to-install' ? 'text-success' : state.status === 'error' ? 'text-destructive' : 'text-muted-foreground'
      // KB/MB 固定一位小数（5.0 MB）；单位名交给 Intl，不手写。
      const bytes = (value: number) => {
        const divisor = value >= 1024 ** 2 ? 1024 ** 2 : value >= 1024 ? 1024 : 1, digits = divisor === 1 ? 0 : 1
        return n(value / divisor, { style: 'unit', unit: divisor === 1 ? 'byte' : divisor === 1024 ? 'kilobyte' : 'megabyte', unitDisplay: 'short', minimumFractionDigits: digits, maximumFractionDigits: digits })
      }
      const downloaded = state.totalBytes ? t('progressBytes', { downloaded: bytes(state.downloadedBytes), total: bytes(state.totalBytes) }) : state.downloadedBytes ? bytes(state.downloadedBytes) : t('preparingDownload')
      return <Dialog open={state.dialogOpen} onOpenChange={runtime.setDialogOpen}>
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
              {!locked && <Button size="xl" variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('later')}</Button>}
              <Button size="xl" variant="primary" onClick={() => { void runtime.installAndRestart() }}><IconRefresh className="size-4" />{t('restartNow')}</Button>
            </> : state.status === 'available' ? <>
              <Button size="xl" variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('later')}</Button>
              <Button size="xl" variant="primary" onClick={() => { void runtime.downloadAndInstall() }}><IconDownload className="size-4" />{t('downloadAndInstall')}</Button>
            </> : state.status === 'latest' ? <Button size="xl" variant="primary" onClick={() => runtime.setDialogOpen(false)}>{t('gotIt')}</Button>
              : state.status === 'error' ? <><Button size="xl" variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('close')}</Button><Button size="xl" variant="primary" onClick={() => { void runtime.retry() }}>{t('retry')}</Button></>
                : state.status === 'checking' ? <Button size="xl" variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('close')}</Button>
                  : busy ? <Button size="xl" variant="ghost" onClick={() => runtime.setDialogOpen(false)}>{t('continueInBackground')}</Button>
                    : <Button size="xl" variant="primary" onClick={() => { void runtime.checkForUpdates(true) }}>{t('checkForUpdates')}</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    },
  }
}

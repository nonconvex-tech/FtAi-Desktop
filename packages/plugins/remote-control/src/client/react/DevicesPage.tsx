import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  FeaturePage,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  Input,
  SettingsGroup,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useMessages,
  useShellNotice,
} from '@ftai/plugin-sdk/app'
import {
  ServerSetupPanel,
  useAccount,
  useAddableDevices,
  useConnectedDevices,
  useServerSetupSession,
  type AddableDevice,
  type ConnectedDevice,
} from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconAlertTriangle,
  IconArrowLeft,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconDeviceLaptop,
  IconDeviceMobile,
  IconDots,
  IconFolderPlus,
  IconInfoCircle,
  IconLoader2,
  IconMessagePlus,
  IconPlugConnectedX,
  IconPlus,
  IconQrcode,
  IconRefresh,
  IconServer,
  IconShieldCheck,
  IconTrash,
} from '@tabler/icons-react'
import type { RemoteActiveConnection, RemotePairingRequest } from '../host-types.ts'
import { useRemoteControl } from './binding.ts'
import type { RemoteControlRuntime } from './runtime.ts'
import { sinceLabel } from './time.ts'

const CODE_LENGTH = 6

/** 去掉 macOS Bonjour 的 `.local` 后缀，呈现更易读的设备名。 */
function friendlyName(raw: string, fallback: string) {
  const cleaned = raw.trim().replace(/\.local$/i, '')
  return cleaned || fallback
}

/** 配对验证码三位一组显示，与侧栏、小程序保持一致。 */
function formatCode(code: string) {
  return code.replace(/^(\d{3})(\d{3})$/, '$1 $2')
}

function osLabel(t: MessageScope['t'], os: string) {
  if (os === 'macos') return t('center.os.macos')
  if (os === 'windows') return t('center.os.windows')
  if (os === 'linux') return t('center.os.linux')
  return os
}

function archLabel(t: MessageScope['t'], arch: string) {
  if (arch === 'aarch64' || arch === 'arm64') return t('center.arch.aarch64')
  if (arch === 'x86_64' || arch === 'amd64') return t('center.arch.x86_64')
  return arch
}

function isDesktopClient(conn: RemoteActiveConnection) {
  return conn.clientName?.toLowerCase().includes('desktop') ?? false
}

function DeviceGlyph({ os, unattended, mobile }: { os?: string | undefined; unattended?: boolean | undefined; mobile?: boolean | undefined }) {
  const Icon = mobile ? IconDeviceMobile : os === 'linux' || unattended ? IconServer : IconDeviceLaptop
  return (
    <span className="feature-device-glyph" aria-hidden="true">
      <Icon className="size-4.5" />
    </span>
  )
}

function MetaChip({ children, mono = false, tone = 'muted' }: { children: ReactNode; mono?: boolean; tone?: 'muted' | 'online' | 'warning' | 'primary' }) {
  const toneClass = tone === 'online'
    ? 'bg-status-online/12 text-success'
    : tone === 'warning'
      ? 'bg-warning/12 text-warning'
      : tone === 'primary'
        ? 'bg-primary/10 text-primary'
        : 'bg-muted text-muted-foreground'
  return (
    <span className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-2xs font-medium ${mono ? 'font-mono tabular-nums' : ''} ${toneClass}`}>
      {children}
    </span>
  )
}

interface DetailRow {
  label: string
  value: ReactNode
  mono?: boolean
}

/**
 * 轻量说明图标悬停卡：将分组说明、设置项解释与配对指引收入 HoverCard，降低常驻文字噪音。
 */
function InfoHoverHint({
  label,
  children,
  align = 'start',
}: {
  label: string
  children: ReactNode
  align?: 'start' | 'center' | 'end'
}) {
  return (
    <HoverCard openDelay={180} closeDelay={120}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="soft-ring inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 hover:bg-accent hover:text-foreground focus-visible:soft-ring-active"
        >
          <IconInfoCircle className="size-3.5" aria-hidden="true" />
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align={align}
        sideOffset={6}
        className="feature-hover-card text-selectable text-xs leading-5 text-muted-foreground"
      >
        {children}
      </HoverCardContent>
    </HoverCard>
  )
}

/**
 * 设备详情悬停卡：页面主行仅保留设备名与核心状态，系统/架构/版本/IP/连接时间/工作区统计等必要信息
 * 统一在悬停或键盘聚焦设备区域时以结构化键值对呈现，不与右侧操作按钮和下拉菜单冲突。
 */
function DeviceDetailHoverCard({
  title,
  badge,
  rows,
  footer,
  children,
}: {
  title: string
  badge?: ReactNode
  rows: readonly DetailRow[]
  footer?: ReactNode
  children: ReactNode
}) {
  return (
    <HoverCard openDelay={220} closeDelay={120}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align="start"
        sideOffset={8}
        className="feature-hover-card text-selectable"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="min-w-0 break-all text-xs font-semibold leading-5 text-foreground">{title}</span>
          {badge}
        </div>
        {rows.length > 0 && (
          <dl className="mt-2.5 grid grid-cols-[auto_1fr] items-baseline gap-x-3.5 gap-y-1.5 border-t border-border/60 pt-2.5 text-xs">
            {rows.map((row) => (
              <div key={row.label} className="contents">
                <dt className="shrink-0 text-2xs text-muted-foreground">{row.label}</dt>
                <dd className={`min-w-0 break-all text-right text-xs text-foreground ${row.mono ? 'font-mono tabular-nums' : 'tabular-nums'}`}>
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        )}
        {footer && (
          <div className="mt-2.5 border-t border-border/60 pt-2 text-2xs leading-4 text-muted-foreground">
            {footer}
          </div>
        )}
      </HoverCardContent>
    </HoverCard>
  )
}

/** 格式化相对时间与完整时间戳，供 HoverCard 展示完整时间上下文。 */
function TimeDetail({ time }: { time: { text: string; full: string } }) {
  return (
    <span className="inline-flex flex-col items-end">
      <span>{time.text}</span>
      <span className="text-2xs text-muted-foreground">{time.full}</span>
    </span>
  )
}

/** 自动重连的实时秒级倒计时，避免在静态文本上停滞。 */
function RetryCountdown({ at, reason, scope }: { at: number; reason: string; scope: MessageScope }) {
  const { t, n } = useMessages(scope)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.ceil((at - now) / 1000))
  return (
    <span className="tabular-nums">
      {seconds > 0
        ? t('connected.retryingIn', { reason, seconds: n(seconds) })
        : t('connected.retrying', { reason })}
    </span>
  )
}

/**
 * 页内内联配对确认卡片：在「设备」专属页内直接输入 6 位验证码批准或拒绝，避免弹出全局遮罩打断浏览。
 */
function InlinePairingCard({
  request,
  queued,
  runtime,
  scope,
}: {
  request: RemotePairingRequest
  queued: number
  runtime: RemoteControlRuntime
  scope: MessageScope
}) {
  const { t, n } = useMessages(scope)
  const notice = useShellNotice()
  const [entered, setEntered] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [remaining, setRemaining] = useState(() => Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000)))

  useEffect(() => {
    const update = () => setRemaining(Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000)))
    update()
    const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [request.expiresAt])

  const digits = entered.replace(/\D/g, '').slice(0, CODE_LENGTH)
  const device = request.deviceName || t('pairing.unnamedDevice')

  async function confirm() {
    if (digits.length !== CODE_LENGTH || submitting) return
    setSubmitting(true)
    try {
      if ((await runtime.respondPairing(request, digits)) === 'approved') {
        notice.showNotice('success', t('pairing.approved', { device }))
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="settings-row-attention px-5 py-4" data-inline-pairing={request.requestId}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-foreground">{t('pairing.inlineTitle', { device })}</p>
          <p className="text-xs text-muted-foreground">
            {t('pairing.inlineHint')}
            {' · '}
            <span className={`tabular-nums ${remaining <= 10 ? 'font-medium text-warning' : ''}`}>
              {t('pairing.secondsRemaining', { count: n(remaining) }, remaining)}
            </span>
            {queued > 0 && ` · ${t('pairing.queued', { count: n(queued) }, queued)}`}
          </p>
        </div>
        <form
          className="flex flex-wrap items-center gap-2"
          aria-busy={submitting}
          onSubmit={(event) => {
            event.preventDefault()
            void confirm()
          }}
        >
          <Input
            value={entered}
            onChange={(event) => setEntered(event.target.value)}
            className="h-8 w-32 text-center font-mono text-sm font-semibold tabular-nums tracking-widest"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={CODE_LENGTH + 1}
            placeholder={t('pairing.codePlaceholder')}
            aria-label={t('pairing.codeLabel')}
            disabled={submitting}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8"
            disabled={submitting}
            onClick={() => void runtime.respondPairing(request, null)}
          >
            {t('pairing.reject')}
          </Button>
          <Button
            type="submit"
            size="sm"
            className="h-8"
            disabled={digits.length !== CODE_LENGTH || submitting}
          >
            {submitting && <IconLoader2 className="size-3.5 animate-spin" aria-hidden="true" />}
            {t(submitting ? 'pairing.approving' : 'pairing.approve')}
          </Button>
        </form>
      </div>
      <p className="mt-2 text-2xs text-muted-foreground">{t('pairing.warning')}</p>
    </div>
  )
}

/**
 * 同账号下可添加设备列表（在「设备」主页底部与「添加设备」子视图共用）：
 * 主行仅保留设备名、在线状态与添加动作；系统/架构/版本与上次在线时间退入 HoverCard。
 */
function AccountDiscoverSection({
  scope,
  title,
  showEmptyText = true,
  onAdded,
}: {
  scope: MessageScope
  title: string
  showEmptyText?: boolean
  onAdded?: () => void
}) {
  const messages = useMessages(scope)
  const { t, n } = messages
  const addable = useAddableDevices()
  const [offlineOpen, setOfflineOpen] = useState(false)

  const online = useMemo(() => addable.devices?.filter((item) => item.online) ?? [], [addable.devices])
  const offline = useMemo(() => addable.devices?.filter((item) => !item.online) ?? [], [addable.devices])
  const showOffline = offlineOpen || online.length === 0

  if (!showEmptyText && !addable.failed && addable.devices !== null && addable.devices.length === 0) {
    return null
  }

  const renderDeviceRow = (device: AddableDevice) => {
    const pending = addable.adding === device.id
    const name = friendlyName(device.name, t('pairing.unnamedDevice'))
    const osText = osLabel(t, device.os)
    const archText = archLabel(t, device.arch)
    const lastSeen = device.lastOnlineAt ? sinceLabel(messages, device.lastOnlineAt) : null
    const systemText = osText ? (archText ? `${osText} · ${archText}` : osText) : archText

    const detailRows: DetailRow[] = []
    if (systemText) detailRows.push({ label: t('detail.system'), value: systemText })
    if (device.appVersion) detailRows.push({ label: t('detail.version'), value: t('center.version', { version: device.appVersion }), mono: true })
    if (!device.online && lastSeen) {
      detailRows.push({ label: t('detail.lastOnline'), value: <TimeDetail time={lastSeen} /> })
    }

    return (
      <div key={device.id} className="flex items-center gap-3 px-4.5 py-2.5" data-addable-device={device.id}>
        <div className="min-w-0 flex-1">
          <DeviceDetailHoverCard
            title={name}
            badge={
              <MetaChip tone={device.online ? 'online' : 'muted'}>
                {t(device.online ? 'connected.online' : 'connected.offline')}
              </MetaChip>
            }
            rows={detailRows}
          >
            <div
              tabIndex={0}
              aria-label={name}
              className="group/device feature-hover-trigger soft-ring -mx-2 -my-1 inline-flex max-w-full cursor-default items-center gap-3 px-2 py-1 focus-visible:soft-ring-active"
            >
              <DeviceGlyph os={device.os} />
              <span className="settings-row-title truncate font-medium text-foreground">{name}</span>
              <IconInfoCircle className="size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/device:opacity-100 group-focus-visible/device:opacity-100" aria-hidden="true" />
            </div>
          </DeviceDetailHoverCard>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className={`size-1.5 shrink-0 rounded-full ${device.online ? 'bg-status-online' : 'bg-status-idle'}`} aria-hidden="true" />
            <span>{t(device.online ? 'connected.online' : 'connected.offline')}</span>
          </span>
          <Button
            variant="outline"
            size="xs"
            className="shrink-0 gap-1.5"
            disabled={addable.adding !== null}
            aria-busy={pending || undefined}
            aria-label={t('connected.addOneLabel', { device: name })}
            onClick={() => {
              addable.add(device.id)
              onAdded?.()
            }}
          >
            {pending && <IconLoader2 className="size-3.5 animate-spin" aria-hidden="true" />}
            {t(pending ? 'connected.adding' : 'connected.addOne')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <SettingsGroup
      title={title}
      action={
        <Button
          variant="ghost"
          size="xs"
          className="gap-1 text-muted-foreground"
          disabled={addable.devices === null && !addable.failed}
          onClick={() => addable.reload()}
        >
          <IconRefresh className={`size-3.5 ${addable.devices === null && !addable.failed ? 'animate-spin' : ''}`} aria-hidden="true" />
          {t('refresh')}
        </Button>
      }
    >
      {addable.failed ? (
        <div role="alert" className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-destructive" data-addable-failed>
          <span>{t('connected.addableFailed')}</span>
          <Button variant="outline" size="xs" onClick={() => addable.reload()}>{t('retry')}</Button>
        </div>
      ) : addable.devices === null ? (
        <div role="status" className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground" data-addable-loading>
          <IconLoader2 className="size-4 animate-spin" aria-hidden="true" />
          <span>{t('connected.addableLoading')}</span>
        </div>
      ) : addable.devices.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">{t('connected.addableEmpty')}</p>
      ) : (
        <>
          {online.map(renderDeviceRow)}
          {offline.length > 0 && (
            <div>
              {online.length > 0 && (
                <button
                  type="button"
                  aria-expanded={showOffline}
                  className="soft-ring flex w-full items-center justify-between px-4.5 py-2.5 text-left text-xs font-medium text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:soft-ring-active"
                  onClick={() => setOfflineOpen((prev) => !prev)}
                >
                  <span>{t('connected.offlineGroup', { count: n(offline.length) })}</span>
                  {showOffline ? <IconChevronUp className="size-3.5" aria-hidden="true" /> : <IconChevronDown className="size-3.5" aria-hidden="true" />}
                </button>
              )}
              {showOffline && offline.map(renderDeviceRow)}
            </div>
          )}
        </>
      )}
    </SettingsGroup>
  )
}

/**
 * 设备二级子页外壳：把「← 返回设备」置于主标题上方左对齐（与设置二级页 .settings-page-back 同源），
 * 避免返回按钮挂在右上角抢占操作位，同时保持 Plugin SDK 的 FeaturePageProps 契约不变。
 */
function DeviceSubView({
  backLabel,
  onBack,
  title,
  description,
  actions,
  children,
}: {
  backLabel: string
  onBack: () => void
  title: string
  description?: ReactNode
  actions?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="feature-page text-selectable">
      <div className="settings-column feature-page-content">
        <div>
          <div className="settings-page-back">
            <Button variant="ghost" size="2xs" className="settings-page-back-button" onClick={onBack}>
              <IconArrowLeft className="size-3.5" aria-hidden="true" />
              <span>{backLabel}</span>
            </Button>
          </div>
          <header className="page-heading">
            <div className="page-heading-leading">
              <div className="page-heading-copy">
                <div className="page-heading-title-row">
                  <h1 className="page-heading-title text-2xl font-semibold tracking-tight">{title}</h1>
                </div>
                {description && (
                  <p className="page-heading-description text-sm leading-5 text-muted-foreground">{description}</p>
                )}
              </div>
            </div>
            {actions && <div className="page-heading-actions">{actions}</div>}
          </header>
        </div>
        {children}
      </div>
    </div>
  )
}

/**
 * 「设备」专属页：采用低信息密度单行对齐布局，常驻界面仅保留设备名、核心状态与操作入口，
 * 系统/架构/版本/局域网 IP/在线时长/项目对话数/配对说明等必要信息统一通过 HoverCard 按需呈现：
 * 1. 本机（被控端）：总开关、按需展开的微信小程序码、单行配对策略开关、活跃连接与已授权设备；
 * 2. 远程设备（控制端）：单行状态与主操作 + `···` 菜单，失败原因/待处理数/6 位配对码即时显露；
 * 3. 同账号可发现设备与页内保活的「添加设备 / 接入 Linux 服务器」子视图。
 */
export function createDevicesPage(runtime: RemoteControlRuntime, scope: MessageScope) {
  return function RemoteControlDevicesPage() {
    const messages = useMessages(scope)
    const { t, d, n } = messages
    const notice = useShellNotice()
    const account = useAccount()
    const connected = useConnectedDevices()
    const serverSetup = useServerSetupSession()
    const { state, identity, host } = useRemoteControl(runtime)

    // 二维码默认收起以降低页面垂直密度；仅在用户主动展开或首次开启且尚无已授权手机时展开
    const [qrOpen, setQrOpen] = useState(false)
    const [removing, setRemoving] = useState<{ deviceId: string; name: string } | null>(null)
    const [confirmingOff, setConfirmingOff] = useState(false)
    const [confirmingPairingOff, setConfirmingPairingOff] = useState(false)

    const live = host?.enabled ? host : null

    // 仅在主页且本机已开启且二维码处于展开态时拉取小程序码；离开页面或收起时立即取消请求
    useEffect(() => {
      const shouldFetchQr = Boolean(live && state.pageView === 'main' && qrOpen)
      runtime.setOpen(shouldFetchQr)
      return () => runtime.setOpen(false)
    }, [Boolean(live), state.pageView, qrOpen])

    // 账号变化时复位二维码展开态
    useEffect(() => {
      setQrOpen(false)
    }, [identity])

    const activeByDeviceId = useMemo(() => {
      const ids = new Set<string>()
      for (const item of live?.activeConnections ?? []) {
        if (item.deviceId) ids.add(item.deviceId)
      }
      return ids
    }, [live?.activeConnections])

    const confirmRemove = () => {
      const target = removing
      setRemoving(null)
      if (target) void runtime.revokeDevice(target.deviceId)
    }

    const handleDisconnect = async (conn: RemoteActiveConnection) => {
      const name = conn.deviceName || t('pairing.unnamedDevice')
      await runtime.disconnectConnection(conn.connectionId)
      if (!runtime.getSnapshot().error) {
        notice.showNotice('success', t('activeConnections.disconnectedNotice', { device: name }))
      }
    }

    const errorMessage = state.error?.kind === 'revoke'
      ? t('errors.revoke', { device: state.error.deviceName || t('pairing.unnamedDevice') })
      : state.error?.kind === 'disconnect'
        ? t('errors.disconnect', { device: state.error.deviceName || t('pairing.unnamedDevice') })
        : state.error?.kind === 'permissionSync'
          ? t('errors.permissionSync')
          : state.error?.kind === 'permissionSave'
            ? t('errors.permissionSave')
            : state.error?.kind === 'connection'
              ? t('errors.connection')
              : state.error?.kind === 'setting'
                ? t('errors.setting')
                : null

    const errorBanner = errorMessage && (
      <section role="alert" className="settings-card">
        <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-destructive">
          <span className="min-w-0 flex-1">{errorMessage}</span>
          <div className="flex shrink-0 items-center gap-2">
            {(state.error?.kind === 'setting' || state.error?.kind === 'disconnect') && (
              <Button variant="ghost" size="xs" className="text-destructive" onClick={() => runtime.dismissError()}>
                {t('dismiss')}
              </Button>
            )}
            {state.error?.kind !== 'connection' && state.error?.kind !== 'setting' && (
              <Button variant="outline" size="xs" disabled={state.busy} onClick={() => runtime.retry()}>
                {t('retry')}
              </Button>
            )}
          </div>
        </div>
      </section>
    )

    // ── 页内子视图 1：接入 Linux 服务器（保活向导） ─────────────────────────────
    if (state.pageView === 'addServer') {
      return (
        <DeviceSubView
          backLabel={t('center.backToDevices')}
          onBack={() => runtime.setPageView('main')}
          title={t('addServer.title')}
          description={t('addServer.description')}
          actions={
            serverSetup.active ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-8 px-3 text-muted-foreground hover:text-destructive"
                onClick={() => {
                  serverSetup.cancel()
                  runtime.setPageView('main')
                }}
              >
                {t('addServer.abandon')}
              </Button>
            ) : undefined
          }
        >
          <section className="settings-card">
            <div className="server-setup-keepalive">
              <span className="size-1.5 shrink-0 rounded-full bg-status-online" aria-hidden="true" />
              <span>{t('addServer.keepAliveHint')}</span>
            </div>
            <ServerSetupPanel
              onSwitchToAccountDevices={() => runtime.setPageView('add')}
              onDoneReveal={(serverId) => {
                runtime.setPageView('main')
                connected.reveal(serverId)
              }}
            />
          </section>
        </DeviceSubView>
      )
    }

    // ── 页内子视图 2：添加设备（同账号电脑 + 接入 Linux 服务器入口） ──────────────
    if (state.pageView === 'add') {
      return (
        <DeviceSubView
          backLabel={t('center.backToDevices')}
          onBack={() => runtime.setPageView('main')}
          title={t('addPage.title')}
          description={t('addPage.description')}
        >
          {identity && connected.supported ? (
            <>
              <AccountDiscoverSection
                scope={scope}
                title={t('addPage.accountDevicesTitle')}
                onAdded={() => runtime.setPageView('main')}
              />
              {connected.canAddServer && (
                <SettingsGroup title={t('addPage.serverCardTitle')}>
                  <div className="flex min-h-12 items-center justify-between gap-3 px-4.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="settings-row-title truncate text-sm font-medium text-foreground">{t('connected.addServer')}</span>
                      <InfoHoverHint label={t('connected.addServer')}>
                        {t('connected.addServerDescription')}
                      </InfoHoverHint>
                    </div>
                    <Button size="sm" className="h-8 shrink-0 gap-1.5 px-3" onClick={() => runtime.setPageView('addServer')}>
                      <IconServer className="size-4" aria-hidden="true" />
                      {t('connected.addServerAction')}
                    </Button>
                  </div>
                </SettingsGroup>
              )}
            </>
          ) : (
            <section className="settings-card">
              <div className="flex items-center justify-between gap-4 p-5">
                <p className="text-sm text-muted-foreground">{t('signInFirst')}</p>
                <Button size="sm" onClick={() => account.signIn()}>{t('signIn')}</Button>
              </div>
            </section>
          )}
        </DeviceSubView>
      )
    }

    // ── 主视图：设备总览（本机 + 远程设备 + 同账号可添加设备） ───────────────────
    const local = host?.localDevice
    const localName = local ? friendlyName(local.name, t('thisComputer')) : t('thisComputer')
    const localOs = local ? osLabel(t, local.os) : ''
    const localArch = local ? archLabel(t, local.arch) : ''
    const localSystem = localOs ? (localArch ? `${localOs} · ${localArch}` : localOs) : localArch
    const lastError = state.connectionErrorAt !== null
      ? t('connectionLastError', { time: d(state.connectionErrorAt, { hour: 'numeric', minute: '2-digit' }) })
      : null
    const onlineSince = live?.connectedAt ? sinceLabel(messages, live.connectedAt) : null
    const pairingMode = host?.pairing ?? 'required'
    const currentPairing = state.identity === identity ? state.currentPairing : null
    const queuedPairings = currentPairing
      ? (host?.pairingRequests.filter((other) => other.requestId !== currentPairing.requestId).length ?? 0)
      : 0

    const localStatusDot = !live
      ? 'bg-status-idle'
      : live.connection === 'connected'
        ? 'bg-status-online'
        : live.connection === 'connecting' || live.connection === 'replaced'
          ? 'bg-status-pending'
          : live.connection === 'errored'
            ? 'bg-status-error'
            : 'bg-status-idle'

    const localShortStatus = !identity
      ? t('connection.off')
      : live
        ? t(`connection.${live.connection}`)
        : t('connection.off')

    const localFullStatus = !identity
      ? t('signInFirst')
      : live
        ? t(`status.${live.connection}`)
        : t('promo.off')

    const localStatusTone: 'online' | 'warning' | 'muted' = live?.connection === 'connected'
      ? 'online'
      : live && (live.connection === 'errored' || live.connection === 'replaced')
        ? 'warning'
        : 'muted'

    const localDetailRows: DetailRow[] = [
      { label: t('detail.status'), value: localFullStatus },
    ]
    if (live?.connection === 'connected' && onlineSince) {
      localDetailRows.push({ label: t('detail.onlineSince'), value: <TimeDetail time={onlineSince} /> })
    }
    if (live?.connection === 'errored' && lastError) {
      localDetailRows.push({ label: t('detail.lastError'), value: lastError })
    }
    if (localSystem) localDetailRows.push({ label: t('detail.system'), value: localSystem })
    if (local?.unattended) localDetailRows.push({ label: t('detail.mode'), value: t('center.unattendedTag') })
    if (local?.appVersion) {
      localDetailRows.push({ label: t('detail.version'), value: t('center.version', { version: local.appVersion }), mono: true })
    }
    if (local?.localIp) {
      localDetailRows.push({ label: t('detail.localIp'), value: local.localIp, mono: true })
    }

    const pairingGuideContent = (
      <div className="space-y-2">
        <p className="font-medium text-foreground">{t('qrHint')}</p>
        {live?.pairing === 'required' ? (
          <ol className="list-decimal space-y-1 pl-4 text-xs text-muted-foreground marker:text-muted-foreground">
            <li>{t('onboarding.scan')}</li>
            <li>{t('onboarding.enter')}</li>
            <li>{t('onboarding.allow')}</li>
          </ol>
        ) : (
          <p className="text-xs leading-5 text-muted-foreground">{t('onboarding.direct')}</p>
        )}
        <p className="border-t border-border/60 pt-2 text-2xs leading-4 text-muted-foreground">
          {t('onboarding.trustHint')}
        </p>
      </div>
    )

    const turnOn = async () => {
      if (!host) return
      const ok = await runtime.turnOn(host.pairing)
      if (ok && host.trustedDevices.length === 0) setQrOpen(true)
    }

    return (
      <>
        <FeaturePage
          title={t('center.title')}
          titleSuffix={
            <InfoHoverHint label={t('detail.moreInfo')}>
              {t('center.description')}
            </InfoHoverHint>
          }
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {serverSetup.active && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 px-3"
                  onClick={() => runtime.setPageView('addServer')}
                >
                  <span className="size-2 rounded-full bg-primary" aria-hidden="true" />
                  {t('center.resumeServerSetup')}
                </Button>
              )}
              {identity && connected.supported && (
                <Button
                  size="sm"
                  className="h-8 gap-1.5 px-3"
                  onClick={() => runtime.setPageView('add')}
                >
                  <IconPlus className="size-4" aria-hidden="true" />
                  {t('connected.add')}
                </Button>
              )}
            </div>
          }
        >
          {errorBanner}

          {/* ── 区块一：允许远程访问本机（被控功能） ── */}
          <SettingsGroup
            title={t('center.localGroupTitle')}
            titleSuffix={
              <InfoHoverHint label={t('center.localGroupTitle')}>
                {t('center.localGroupDescription')}
              </InfoHoverHint>
            }
          >
            {/* 卡头：主行仅展示本机名称、精简状态与总开关，OS/版本/IP/在线时长退入 HoverCard */}
            <div className="flex items-center gap-3 px-4.5 py-3" data-local-device>
              <div className="min-w-0 flex-1">
                <DeviceDetailHoverCard
                  title={localName}
                  badge={<MetaChip tone={localStatusTone}>{localShortStatus}</MetaChip>}
                  rows={localDetailRows}
                >
                  <div
                    tabIndex={0}
                    aria-label={localName}
                    className="group/device feature-hover-trigger soft-ring -mx-2 -my-1 inline-flex max-w-full cursor-default items-center gap-3 px-2 py-1 focus-visible:soft-ring-active"
                  >
                    <DeviceGlyph os={local?.os} unattended={local?.unattended} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="settings-row-title truncate font-semibold text-foreground">{localName}</span>
                        <IconInfoCircle className="size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/device:opacity-100 group-focus-visible/device:opacity-100" aria-hidden="true" />
                      </div>
                      {!identity && (
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">{t('signInFirst')}</p>
                      )}
                    </div>
                  </div>
                </DeviceDetailHoverCard>
              </div>
              {identity ? (
                <div className="flex shrink-0 items-center gap-3">
                  <span
                    className={`inline-flex items-center gap-1.5 text-xs ${live?.connection === 'errored' || live?.connection === 'replaced' ? 'text-warning' : 'text-muted-foreground'}`}
                    data-panel-status
                  >
                    <span className={`size-1.5 shrink-0 rounded-full ${localStatusDot}`} aria-hidden="true" />
                    <span>{localShortStatus}</span>
                  </span>
                  {state.busy && (
                    <span role="status" className="inline-flex">
                      <IconLoader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
                      <span className="sr-only">{t('busy')}</span>
                    </span>
                  )}
                  <Switch
                    aria-label={t('toggle')}
                    checked={Boolean(live)}
                    disabled={!host || state.busy}
                    onCheckedChange={(checked) => {
                      if (checked) void turnOn()
                      else setConfirmingOff(true)
                    }}
                  />
                </div>
              ) : (
                <Button size="sm" className="h-8 shrink-0 px-3" onClick={() => account.signIn()}>
                  {t('signIn')}
                </Button>
              )}
            </div>

            {/* 未开启时：左文右操作并排，与上方开关右对齐，避免按钮孤立换行 */}
            {!live && (
              <div className="flex flex-col gap-4 px-4.5 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="settings-row-title font-medium text-foreground">{t('promo.title')}</p>
                  <ul className="space-y-1.5 text-xs text-muted-foreground">
                    {(['promo.pointAway', 'promo.pointLocal'] as const).map((key) => (
                      <li key={key} className="flex items-start gap-2">
                        <IconCheck className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <span>{t(key)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                {identity && (
                  <Button size="sm" className="h-8 shrink-0 gap-1.5 px-3.5" disabled={!host || state.busy} onClick={() => void turnOn()}>
                    {state.busy && <IconLoader2 className="size-3.5 animate-spin" aria-hidden="true" />}
                    {t('promo.action')}
                  </Button>
                )}
              </div>
            )}

            {/* 开启态：待确认配对内联处理 + 按需展开二维码 + 单行配对策略 + 活跃连接 + 已授权设备 */}
            {live && (
              <>
                {currentPairing ? (
                  <InlinePairingCard
                    key={currentPairing.requestId}
                    request={currentPairing}
                    queued={queuedPairings}
                    runtime={runtime}
                    scope={scope}
                  />
                ) : state.deferredPairings > 0 ? (
                  <div className="settings-row-attention flex items-center justify-between gap-3 px-4 py-3">
                    <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                      <span className="size-2 shrink-0 rounded-full bg-status-pending" aria-hidden="true" />
                      <span>{t('pairing.deferred', { count: n(state.deferredPairings) }, state.deferredPairings)}</span>
                    </div>
                    <Button size="xs" onClick={() => runtime.resumePairing()}>
                      {t('pairing.resumeAction')}
                    </Button>
                  </div>
                ) : null}

                {/* 手机扫码连接区：默认收起为单行，左右留白与上下条目严格对齐，配对步骤退入 HoverCard */}
                <div className="px-4.5 py-2.5" data-qr-section data-expanded={qrOpen}>
                  <div className="flex min-h-7 items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="settings-row-title truncate text-sm font-medium text-foreground">{t('connect.entry')}</span>
                      <InfoHoverHint label={t('detail.pairingSteps')}>
                        {pairingGuideContent}
                      </InfoHoverHint>
                    </div>
                    <Button
                      variant="outline"
                      size="xs"
                      className="shrink-0 gap-1"
                      onClick={() => setQrOpen((prev) => !prev)}
                    >
                      <IconQrcode className="size-3.5" aria-hidden="true" />
                      {qrOpen ? t('connect.hideQr') : t('connect.showQr')}
                      {qrOpen ? <IconChevronUp className="size-3.5" aria-hidden="true" /> : <IconChevronDown className="size-3.5" aria-hidden="true" />}
                    </Button>
                  </div>

                  {qrOpen && (
                    <div className="mt-3.5 flex flex-col gap-4 pb-1 pt-1 sm:flex-row sm:items-center">
                      <div className="shrink-0">
                        {state.qr ? (
                          <img src={state.qr} alt={t('qrAlt')} className="size-32 rounded-xl border border-border bg-white p-2" />
                        ) : (
                          <div className="flex size-32 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-background px-3 text-center text-xs text-muted-foreground">
                            <span>
                              {t(
                                live.connection === 'replaced'
                                  ? 'qrReplaced'
                                  : live.connection === 'errored'
                                    ? 'qrErrored'
                                    : live.connection !== 'connected'
                                      ? 'qrWaiting'
                                      : state.pairing === 'failed'
                                        ? 'qrFailed'
                                        : 'qrLoading',
                              )}
                            </span>
                            {state.pairing === 'failed' && live.connection === 'connected' && (
                              <Button variant="outline" size="3xs" onClick={() => runtime.retryQr()}>
                                {t('retry')}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <p className="text-sm font-medium text-foreground">{t('qrHint')}</p>
                        <p className="text-xs text-muted-foreground">
                          {t(live.pairing === 'required' ? 'connect.pairingRequired' : 'connect.pairingNone')}
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {/* 配对安全策略：与上下条目共用 px-4.5 / min-h-12 栅格，保证左右边缘与行高完全对齐 */}
                <div className="flex min-h-12 items-center justify-between gap-3 px-4.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="settings-row-title truncate text-sm font-medium text-foreground">{t('settings.pairing')}</span>
                    <InfoHoverHint label={t('settings.pairing')}>
                      {t(pairingMode === 'required' ? 'settings.pairingRequired' : 'settings.pairingNone')}
                    </InfoHoverHint>
                  </div>
                  <Switch
                    aria-label={t('settings.pairing')}
                    checked={pairingMode === 'required'}
                    disabled={!host || state.busy}
                    onCheckedChange={(required) => {
                      if (required) void runtime.setPairing('required')
                      else setConfirmingPairingOff(true)
                    }}
                  />
                </div>

                {/* 当前活跃连接列表：单行展示设备名与核心标识，客户端/连接时间/最近活跃退入 HoverCard */}
                {live.activeConnections.length > 0 && (
                  <div className="pb-1" data-active-connections>
                    <p className="feature-subhead">
                      {t('activeConnections.title', { count: n(live.activeConnections.length) })}
                    </p>
                    <ul>
                      {live.activeConnections.map((conn) => {
                        const name = friendlyName(conn.deviceName, t('pairing.unnamedDevice'))
                        const desktop = isDesktopClient(conn)
                        const connectedSince = sinceLabel(messages, conn.connectedAt)
                        const lastActive = sinceLabel(messages, conn.lastActiveAt)
                        const clientLabel = conn.clientName
                          ? conn.clientVersion
                            ? `${conn.clientName} ${conn.clientVersion}`
                            : conn.clientName
                          : t(desktop ? 'activeConnections.desktopClient' : 'activeConnections.miniProgram')
                        const connRows: DetailRow[] = [
                          { label: t('detail.client'), value: clientLabel },
                          { label: t('detail.trust'), value: t(conn.trusted ? 'activeConnections.trusted' : 'activeConnections.temporary') },
                          { label: t('detail.connectedAt'), value: <TimeDetail time={connectedSince} /> },
                          { label: t('detail.lastActive'), value: <TimeDetail time={lastActive} /> },
                        ]
                        if (conn.activeSessionCount > 0) {
                          connRows.push({
                            label: t('detail.sessions'),
                            value: t('activeConnections.sessions', { count: n(conn.activeSessionCount) }, conn.activeSessionCount),
                          })
                        }
                        return (
                          <li
                            key={conn.connectionId}
                            className="flex items-center gap-3 px-4.5 py-2"
                            data-active-connection={conn.connectionId}
                          >
                            <div className="min-w-0 flex-1">
                              <DeviceDetailHoverCard
                                title={name}
                                badge={
                                  <MetaChip tone={conn.trusted ? 'online' : 'warning'}>
                                    {t(conn.trusted ? 'activeConnections.trusted' : 'activeConnections.temporary')}
                                  </MetaChip>
                                }
                                rows={connRows}
                              >
                                <div
                                  tabIndex={0}
                                  aria-label={name}
                                  className="group/device feature-hover-trigger soft-ring -mx-2 -my-1 inline-flex max-w-full cursor-default items-center gap-3 px-2 py-1 focus-visible:soft-ring-active"
                                >
                                  <DeviceGlyph mobile={!desktop} />
                                  <span className="settings-row-title truncate font-medium text-foreground">{name}</span>
                                  <IconInfoCircle className="size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/device:opacity-100 group-focus-visible/device:opacity-100" aria-hidden="true" />
                                </div>
                              </DeviceDetailHoverCard>
                            </div>
                            <div className="flex shrink-0 items-center gap-2.5">
                              {!conn.trusted && (
                                <MetaChip tone="warning">{t('activeConnections.temporary')}</MetaChip>
                              )}
                              {conn.activeSessionCount > 0 && (
                                <span className="text-xs tabular-nums text-muted-foreground">
                                  {t('activeConnections.sessions', { count: n(conn.activeSessionCount) }, conn.activeSessionCount)}
                                </span>
                              )}
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    variant="outline"
                                    size="xs"
                                    className="shrink-0 gap-1"
                                    disabled={state.busy}
                                    onClick={() => void handleDisconnect(conn)}
                                  >
                                    <IconPlugConnectedX className="size-3.5" aria-hidden="true" />
                                    {t('activeConnections.disconnect')}
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent side="left" className="max-w-56">{t('activeConnections.disconnectHint')}</TooltipContent>
                              </Tooltip>
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}

                {/* 已授权设备列表：空态收束为单行摘要 + Hover 说明；非空态单行展示设备名，时间明细退入 HoverCard */}
                <div className={live.trustedDevices.length > 0 ? 'pb-1' : undefined} data-trusted-devices>
                  {live.trustedDevices.length === 0 ? (
                    <div className="flex min-h-12 items-center justify-between gap-3 px-4.5 py-2.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="settings-row-title truncate text-sm font-medium text-foreground">{t('devices.title')}</span>
                        <InfoHoverHint label={t('devices.title')}>
                          {t('devices.empty')}
                        </InfoHoverHint>
                      </div>
                      <span className="shrink-0 text-xs text-muted-foreground">{t('detail.emptyTrusted')}</span>
                    </div>
                  ) : (
                    <>
                      <p className="feature-subhead">
                        {t('devices.titleWithCount', { count: n(live.trustedDevices.length) })}
                      </p>
                      <ul aria-label={t('devices.title')}>
                        {live.trustedDevices.map((device) => {
                          const name = friendlyName(device.deviceName, t('pairing.unnamedDevice'))
                          const lastSeen = sinceLabel(messages, device.lastSeenAt)
                          const paired = sinceLabel(messages, device.pairedAt)
                          const onlineNow = activeByDeviceId.has(device.deviceId)
                          const trustedRows: DetailRow[] = [
                            { label: t('detail.lastSeen'), value: <TimeDetail time={lastSeen} /> },
                            { label: t('detail.pairedAt'), value: <TimeDetail time={paired} /> },
                          ]
                          return (
                            <li
                              key={device.deviceId}
                              className="flex items-center gap-3 px-4.5 py-2"
                              data-trusted-device={device.deviceId}
                            >
                              <div className="min-w-0 flex-1">
                                <DeviceDetailHoverCard
                                  title={name}
                                  badge={onlineNow ? <MetaChip tone="online">{t('devices.onlineNow')}</MetaChip> : undefined}
                                  rows={trustedRows}
                                >
                                  <div
                                    tabIndex={0}
                                    aria-label={name}
                                    className="group/device feature-hover-trigger soft-ring -mx-2 -my-1 inline-flex max-w-full cursor-default items-center gap-2.5 px-2 py-1 focus-visible:soft-ring-active"
                                  >
                                    <IconShieldCheck className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                    <span className="settings-row-title truncate font-medium text-foreground">{name}</span>
                                    <IconInfoCircle className="size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/device:opacity-100 group-focus-visible/device:opacity-100" aria-hidden="true" />
                                  </div>
                                </DeviceDetailHoverCard>
                              </div>
                              <div className="flex shrink-0 items-center gap-2.5">
                                {onlineNow && (
                                  <span className="inline-flex items-center gap-1.5 text-xs text-success">
                                    <span className="size-1.5 rounded-full bg-status-online" aria-hidden="true" />
                                    {t('devices.onlineNow')}
                                  </span>
                                )}
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      className="shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                                      disabled={state.busy}
                                      aria-label={t('devices.removeLabel', { device: name })}
                                      onClick={() => setRemoving({ deviceId: device.deviceId, name })}
                                    >
                                      {t('devices.remove')}
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent side="left" className="max-w-56">
                                    {t(state.busy ? 'busy' : 'devices.removeHint')}
                                  </TooltipContent>
                                </Tooltip>
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    </>
                  )}
                </div>
              </>
            )}
          </SettingsGroup>

          {/* ── 区块二：远程设备（本机作为控制端；不受本机被控开关影响） ── */}
          {connected.supported && (
            <>
              <SettingsGroup
                title={
                  connected.devices.length > 0
                    ? t('connected.titleWithCount', { count: n(connected.devices.length) })
                    : t('connected.title')
                }
                titleSuffix={
                  <InfoHoverHint label={t('connected.title')}>
                    {t('connected.sectionDescription')}
                  </InfoHoverHint>
                }
              >
                {connected.loadFailed ? (
                  <div role="status" className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-muted-foreground">
                    <span>{t('connected.loadFailed')}</span>
                    <Button variant="outline" size="xs" onClick={() => connected.reload()}>{t('retry')}</Button>
                  </div>
                ) : connected.devices.length === 0 ? (
                  <p className="px-4.5 py-3 text-xs text-muted-foreground">{t('connected.empty')}</p>
                ) : (
                  <div data-connected-devices>
                    {connected.devices.map((device) => (
                      <RemoteDeviceRow
                        key={device.id}
                        device={device}
                        scope={scope}
                        onReveal={() => connected.reveal(device.id)}
                        onNewChat={() => connected.newChat(device.id)}
                        onAddProject={() => connected.openProject(device.id)}
                        onRetry={() => connected.retry(device.id)}
                        onRemove={() => connected.remove(device.id)}
                      />
                    ))}
                  </div>
                )}
              </SettingsGroup>

              {/* ── 区块三：同账号下可添加的设备 + Linux 服务器引导 ── */}
              {identity && (
                <>
                  <AccountDiscoverSection
                    scope={scope}
                    title={t('connected.addable')}
                    showEmptyText={connected.devices.length === 0}
                  />
                  {connected.canAddServer && (
                    <SettingsGroup>
                      <div className="flex min-h-12 items-center justify-between gap-3 px-4.5 py-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="settings-row-title truncate text-sm font-medium text-foreground">{t('connected.addServer')}</span>
                          <InfoHoverHint label={t('connected.addServer')}>
                            {t('connected.addServerDescription')}
                          </InfoHoverHint>
                        </div>
                        <Button variant="outline" size="xs" className="shrink-0 gap-1.5" onClick={() => runtime.setPageView('addServer')}>
                          <IconServer className="size-3.5" aria-hidden="true" />
                          {t('connected.addServerAction')}
                        </Button>
                      </div>
                    </SettingsGroup>
                  )}
                </>
              )}
            </>
          )}
        </FeaturePage>

        {/* 高风险破坏性操作二次确认框 */}
        <Dialog open={removing !== null} onOpenChange={(open) => { if (!open) setRemoving(null) }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('devices.confirmTitle', { device: removing?.name ?? '' })}</DialogTitle>
              <DialogDescription>{t('devices.confirmDescription')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setRemoving(null)}>{t('devices.cancel')}</Button>
              <Button variant="destructive" onClick={confirmRemove}>{t('devices.confirm')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={confirmingOff} onOpenChange={setConfirmingOff}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('turnOff.title')}</DialogTitle>
              <DialogDescription>{t('turnOff.description')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmingOff(false)}>{t('cancel')}</Button>
              <Button
                variant="destructive"
                onClick={() => {
                  setConfirmingOff(false)
                  void runtime.turnOff()
                }}
              >
                {t('turnOff.confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={confirmingPairingOff} onOpenChange={setConfirmingPairingOff}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('pairingOff.title')}</DialogTitle>
              <DialogDescription>{t('pairingOff.description')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmingPairingOff(false)}>{t('cancel')}</Button>
              <Button
                variant="destructive"
                onClick={() => {
                  setConfirmingPairingOff(false)
                  void runtime.setPairing('none')
                }}
              >
                {t('pairingOff.confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    )
  }
}

function RemoteDeviceRow({
  device,
  scope,
  onReveal,
  onNewChat,
  onAddProject,
  onRetry,
  onRemove,
}: {
  device: ConnectedDevice
  scope: MessageScope
  onReveal(): void
  onNewChat(): void
  onAddProject(): void
  onRetry(): void
  onRemove(): void
}) {
  const messages = useMessages(scope)
  const { t, n } = messages
  const name = friendlyName(device.name, t('pairing.unnamedDevice'))
  const osText = osLabel(t, device.os)
  const archText = archLabel(t, device.arch)
  const systemText = osText ? (archText ? `${osText} · ${archText}` : osText) : archText
  const failed = device.status.kind === 'failed'
  const connectedSince = device.connectedAt ? sinceLabel(messages, device.connectedAt) : null

  const statusBadge = device.status.kind === 'ready'
    ? <MetaChip tone="online">{t('connected.online')}</MetaChip>
    : device.status.kind === 'connecting'
      ? <MetaChip>{t('connected.connecting')}</MetaChip>
      : device.status.kind === 'pairing'
        ? <MetaChip tone="warning">{t('connected.pairing')}</MetaChip>
        : <MetaChip tone="warning">{t('connection.errored')}</MetaChip>

  const detailRows: DetailRow[] = []
  if (systemText) detailRows.push({ label: t('detail.system'), value: systemText })
  if (device.unattended) detailRows.push({ label: t('detail.mode'), value: t('center.unattendedTag') })
  if (device.appVersion) {
    detailRows.push({ label: t('detail.version'), value: t('center.version', { version: device.appVersion }), mono: true })
  }
  if (device.localIp) {
    detailRows.push({ label: t('detail.localIp'), value: device.localIp, mono: true })
  }
  if (device.status.kind === 'ready' && connectedSince) {
    detailRows.push({ label: t('detail.connectedAt'), value: <TimeDetail time={connectedSince} /> })
  }
  if (device.status.kind === 'ready') {
    detailRows.push({
      label: t('detail.workspace'),
      value: t('detail.workspaceSummary', {
        projects: t('connected.projectCount', { count: n(device.projectCount) }, device.projectCount),
        sessions: t('connected.sessionCount', { count: n(device.sessionCount) }, device.sessionCount),
      }),
    })
  }
  if (device.pending > 0) {
    detailRows.push({
      label: t('detail.pending'),
      value: t('connected.pending', { count: n(device.pending) }, device.pending),
    })
  }
  if (device.status.kind === 'failed') {
    detailRows.push({ label: t('detail.status'), value: device.status.reason })
  }

  return (
    <div className="px-4.5 py-2.5" data-connected-device={device.id}>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <DeviceDetailHoverCard title={name} badge={statusBadge} rows={detailRows}>
            <div
              tabIndex={0}
              aria-label={name}
              className="group/device feature-hover-trigger soft-ring -mx-2 -my-1 inline-flex max-w-full cursor-default items-center gap-3 px-2 py-1 focus-visible:soft-ring-active"
            >
              <DeviceGlyph os={device.os} unattended={device.unattended} />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="settings-row-title truncate font-medium text-foreground">{name}</span>
                  <IconInfoCircle className="size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/device:opacity-100 group-focus-visible/device:opacity-100" aria-hidden="true" />
                </div>
                {/* 失败原因与自动重连倒计时直接露出，便于排障，不隐藏进 HoverCard */}
                {device.status.kind === 'failed' && (
                  <div className={`mt-0.5 flex items-center gap-1.5 text-xs ${!device.status.retrying ? 'text-warning' : 'text-muted-foreground'}`}>
                    <IconAlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 truncate">
                      {device.status.retrying && device.status.retryAt ? (
                        <RetryCountdown at={device.status.retryAt} reason={device.status.reason} scope={scope} />
                      ) : (
                        device.status.retrying ? t('connected.retrying', { reason: device.status.reason }) : device.status.reason
                      )}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </DeviceDetailHoverCard>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          {device.pending > 0 && (
            <MetaChip tone="warning">
              {t('connected.pending', { count: n(device.pending) }, device.pending)}
            </MetaChip>
          )}
          {device.status.kind === 'ready' && (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="size-1.5 shrink-0 rounded-full bg-status-online" aria-hidden="true" />
              <span>{t('connected.online')}</span>
            </span>
          )}
          {device.status.kind === 'connecting' && (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <IconLoader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
              <span>{t('connected.connecting')}</span>
            </span>
          )}
          {device.status.kind === 'pairing' && (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="size-1.5 shrink-0 rounded-full bg-status-pending" aria-hidden="true" />
              <span>{t('connected.pairing')}</span>
            </span>
          )}

          <div className="flex shrink-0 items-center gap-1.5">
            {failed ? (
              <Button variant="outline" size="xs" onClick={onRetry}>
                {t('connected.retryNow')}
              </Button>
            ) : (
              <Button variant="outline" size="xs" onClick={onReveal}>
                {t('connected.viewChats')}
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-xs" aria-label={t('connected.moreActions')}>
                  <IconDots className="size-4" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={device.status.kind !== 'ready'} onClick={onNewChat}>
                  <IconMessagePlus className="size-4" aria-hidden="true" />
                  {t('connected.newChat')}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={device.status.kind !== 'ready'} onClick={onAddProject}>
                  <IconFolderPlus className="size-4" aria-hidden="true" />
                  {t('connected.addProject')}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onRetry}>
                  <IconRefresh className="size-4" aria-hidden="true" />
                  {t('connected.reconnect')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={onRemove}>
                  <IconTrash className="size-4" aria-hidden="true" />
                  {t('connected.remove')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>

      {/* 等待被控端输入验证码时直接内联展示大号 6 位码，不再弹出全局遮罩 */}
      {device.status.kind === 'pairing' && (
        <div
          role="status"
          className="mt-3 flex flex-wrap items-center gap-4 rounded-lg bg-muted/60 px-4 py-3"
          data-device-pairing-code={device.id}
        >
          <span className="font-mono text-2xl font-semibold tabular-nums tracking-widest text-foreground">
            {formatCode(device.status.code)}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('connected.pairingCodeHint', { device: name })}
          </span>
        </div>
      )}
    </div>
  )
}

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  FeaturePage,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  Notice,
  SettingsGroup,
  SettingsRow,
  Spinner,
  StatusDot,
  SurfaceCard,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useMessages,
  useShellNotice,
  type StatusTone,
} from '@ftai/plugin-sdk/app'
import {
  RowFrame,
  ServerSetupPanel,
  useAccount,
  useAddableDevices,
  useConnectedDevices,
  useServerSetupSession,
  type AddableDevice,
  type ConnectedDevice,
} from '@ftai/plugin-sdk-internal/app'
import type { FeatureIcon, MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconDeviceLaptop,
  IconDeviceMobile,
  IconDots,
  IconFolderPlus,
  IconInfoCircle,
  IconMessagePlus,
  IconPlugConnectedX,
  IconPlus,
  IconQrcode,
  IconRefresh,
  IconServer,
  IconShare2,
  IconShieldCheck,
  IconTrash,
} from '@tabler/icons-react'
import type { RemoteActiveConnection, RemoteControlConnection, RemotePairingRequest } from '../host-types.ts'
import { CONNECTION_TONE, useRemoteControl } from './binding.ts'
import { ConfirmDialog, PairingSwitch } from './ConfirmDialog.tsx'
import { ApproveButton, PairingCodeInput, SecondsRemaining, usePairingForm } from './PairingDialog.tsx'
import { deviceOf, textOf, type PeerSharing } from './peer-sharing.ts'
import { usePeerSharing } from './PeerSharing.tsx'
import type { ControlError, RemoteControlRuntime } from './runtime.ts'
import { friendlyName } from './device-name.ts'
import { sinceLabel } from './time.ts'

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

/** 「系统 · 架构」，缺哪项就只写另一项。 */
function systemLabel(t: MessageScope['t'], os: string, arch: string) {
  return [osLabel(t, os), archLabel(t, arch)].filter(Boolean).join(' · ')
}

function systemIcon(os: string | undefined, unattended?: boolean): FeatureIcon {
  return os === 'linux' || unattended ? IconServer : IconDeviceLaptop
}

function isDesktopClient(conn: RemoteActiveConnection) {
  return conn.clientName?.toLowerCase().includes('desktop') ?? false
}

/** 二维码区的占位说明：按连接态与取码结果选一条。 */
function qrMessageKey(connection: RemoteControlConnection, pairing: 'idle' | 'loading' | 'failed') {
  switch (connection) {
    case 'replaced': return 'qrReplaced'
    case 'paused': return 'qrPaused'
    case 'errored': return 'qrErrored'
    case 'connected': return pairing === 'failed' ? 'qrFailed' : 'qrLoading'
    default: return 'qrWaiting'
  }
}

/** 每种错误的提示是否可收起、可重试；新增错误类型漏写这里编译不通过。 */
const ERROR_ACTIONS = {
  connection: { dismissable: false, retryable: false },
  setting: { dismissable: true, retryable: false },
  disconnect: { dismissable: true, retryable: true },
  revoke: { dismissable: false, retryable: true },
  permissionSync: { dismissable: false, retryable: true },
  permissionSave: { dismissable: false, retryable: true },
} satisfies Record<ControlError['kind'], { dismissable: boolean; retryable: boolean }>

function errorText(t: MessageScope['t'], error: ControlError) {
  if (error.kind === 'revoke' || error.kind === 'disconnect') {
    return t(`errors.${error.kind}`, { device: error.deviceName || t('pairing.unnamedDevice') })
  }
  return t(`errors.${error.kind}`)
}

/** 远程设备的状态：徽标与行尾状态点共用；failed 的原因直接写在设备名下面，行尾不再重复。 */
const REMOTE_STATUS = {
  ready: { tone: 'success', label: 'connected.online' },
  connecting: { tone: 'neutral', label: 'connected.connecting' },
  pairing: { tone: 'warning', label: 'connected.pairing' },
  failed: { tone: 'warning', label: 'connection.errored' },
} satisfies Record<ConnectedDevice['status']['kind'], { tone: StatusTone; label: string }>

interface DetailRow {
  label: string
  value: ReactNode
  mono?: boolean
}

/** 行尾的状态：状态点（加载中换成转圈）加一句话。 */
function StatusLabel({ tone, busy = false, children }: { tone: StatusTone; busy?: boolean; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      {busy ? <Spinner /> : <StatusDot tone={tone} />}
      {children}
    </span>
  )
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
        <Button variant="ghost" size="icon-xs" aria-label={label}>
          <IconInfoCircle className="text-muted-foreground" aria-hidden="true" />
        </Button>
      </HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align={align}
        sideOffset={6}
        solid
        className="w-74 px-4 text-xs leading-5 text-muted-foreground text-selectable"
      >
        {children}
      </HoverCardContent>
    </HoverCard>
  )
}

/**
 * 设备详情悬停卡：页面主行仅保留设备名与核心状态，系统/架构/版本/IP/连接时间/工作区统计等必要信息
 * 统一在悬停或键盘聚焦设备区域时以结构化键值对呈现，不与右侧操作按钮和下拉菜单冲突。
 * 触发区是「图标 + 设备名 + 悬停才显的提示图标」，`sub` 是设备名下方常驻的补充行。
 */
function DeviceDetailHoverCard({
  name,
  icon: Icon,
  sub,
  badge,
  rows,
}: {
  name: string
  icon: FeatureIcon
  sub?: ReactNode
  badge?: ReactNode
  rows: readonly DetailRow[]
}) {
  return (
    <HoverCard openDelay={220} closeDelay={120}>
      <HoverCardTrigger asChild>
        <div
          tabIndex={0}
          aria-label={name}
          className="group/device focus-ring -mx-2 -my-1 flex w-fit max-w-[calc(100%+1rem)] items-center gap-3 rounded-md px-2 py-1 hover:bg-(--settings-row-hover-surface)"
        >
          <span className="shrink-0 text-muted-foreground" aria-hidden="true">
            <Icon className="size-5" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{name}</span>
              <IconInfoCircle className="size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/device:opacity-100 group-focus-visible/device:opacity-100" aria-hidden="true" />
            </div>
            {sub}
          </div>
        </div>
      </HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align="start"
        sideOffset={8}
        solid
        className="w-74 px-4 text-selectable"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="min-w-0 break-all text-xs font-semibold leading-5 text-foreground">{name}</span>
          {badge}
        </div>
        {rows.length > 0 && (
          <dl className="mt-2.5 grid grid-cols-[auto_1fr] items-baseline gap-x-3.5 gap-y-1.5 border-t border-border/60 pt-2.5 text-xs">
            {rows.map((row) => (
              <div key={row.label} className="contents">
                <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
                <dd className={`min-w-0 break-all text-right text-foreground ${row.mono ? 'font-mono tabular-nums' : 'tabular-nums'}`}>
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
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
      <span className="text-xs text-muted-foreground">{time.full}</span>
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

/** 列表加载失败：一条带重试的错误提示。 */
function RetryNotice({ message, retryLabel, onRetry }: { message: string; retryLabel: string; onRetry(): void }) {
  return (
    <div className="p-3">
      <Notice
        tone="danger"
        title={message}
        action={<Button variant="outline" size="xs" onClick={onRetry}>{retryLabel}</Button>}
      />
    </div>
  )
}

/** 「接入 Linux 服务器」入口行（添加设备页与设备页底部共用）。 */
function AddServerRow({ scope, variant, onClick }: { scope: MessageScope; variant: 'default' | 'outline'; onClick(): void }) {
  const { t } = useMessages(scope)
  return (
    <SettingsRow
      title={t('connected.addServer')}
      titleSuffix={
        <InfoHoverHint label={t('connected.addServer')}>
          {t('connected.addServerDescription')}
        </InfoHoverHint>
      }
      action={
        <Button variant={variant} onClick={onClick}>
          <IconServer aria-hidden="true" />
          {t('connected.addServerAction')}
        </Button>
      }
    />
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
  const form = usePairingForm(runtime, scope, request)

  return (
    <div className="bg-warning/10 px-4 py-3" data-inline-pairing={request.requestId}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-foreground">{t('pairing.inlineTitle', { device: form.device })}</p>
          <p className="text-xs text-muted-foreground">
            {t('pairing.inlineHint')}
            {' · '}
            <SecondsRemaining form={form} scope={scope} />
            {queued > 0 && ` · ${t('pairing.queued', { count: n(queued) }, queued)}`}
          </p>
        </div>
        <form
          className="flex flex-wrap items-center gap-2"
          aria-busy={form.submitting}
          onSubmit={(event) => {
            event.preventDefault()
            void form.confirm()
          }}
        >
          <div className="w-32">
            <PairingCodeInput form={form} />
          </div>
          <Button type="button" variant="ghost" disabled={form.submitting} onClick={form.reject}>
            {t('pairing.reject')}
          </Button>
          <ApproveButton form={form} scope={scope} type="submit" />
        </form>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{t('pairing.warning')}</p>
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
  const notice = useShellNotice()
  const addable = useAddableDevices()
  const [offlineOpen, setOfflineOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; name: string } | null>(null)

  const online = useMemo(() => addable.devices?.filter((item) => item.online) ?? [], [addable.devices])
  const offline = useMemo(() => addable.devices?.filter((item) => !item.online) ?? [], [addable.devices])
  const showOffline = offlineOpen || online.length === 0
  const loading = addable.devices === null && !addable.failed
  const busy = addable.adding !== null || addable.deleting !== null

  if (!showEmptyText && !addable.failed && addable.devices !== null && addable.devices.length === 0) {
    return null
  }

  const handleConfirmDelete = async (target: { id: string; name: string }) => {
    const ok = await addable.deleteDevice(target.id)
    notice.showNotice(
      ok ? 'success' : 'error',
      t(ok ? 'connected.deletedOfflineNotice' : 'connected.deleteOfflineFailed', { device: target.name }),
    )
  }

  const renderDeviceRow = (device: AddableDevice) => {
    const pending = addable.adding === device.id
    const deleting = addable.deleting === device.id
    const name = friendlyName(device.name, t('pairing.unnamedDevice'))
    const lastSeen = device.lastOnlineAt ? sinceLabel(messages, device.lastOnlineAt) : null
    const system = systemLabel(t, device.os, device.arch)
    const presence = t(device.online ? 'connected.online' : 'connected.offline')

    const detailRows: DetailRow[] = []
    if (system) detailRows.push({ label: t('detail.system'), value: system })
    if (device.appVersion) detailRows.push({ label: t('detail.version'), value: t('center.version', { version: device.appVersion }), mono: true })
    if (!device.online && lastSeen) {
      detailRows.push({ label: t('detail.lastOnline'), value: <TimeDetail time={lastSeen} /> })
    }

    return (
      <RowFrame key={device.id} single data-addable-device={device.id}>
        <div className="min-w-0 flex-1">
          <DeviceDetailHoverCard
            name={name}
            icon={systemIcon(device.os)}
            badge={<Badge tone={device.online ? 'success' : 'neutral'}>{presence}</Badge>}
            rows={detailRows}
          />
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <StatusLabel tone={device.online ? 'success' : 'neutral'}>{presence}</StatusLabel>
          <div className="flex shrink-0 items-center gap-1.5">
            {!device.online && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground hover:text-destructive"
                    disabled={busy}
                    aria-busy={deleting || undefined}
                    aria-label={t('connected.deleteOfflineLabel', { device: name })}
                    data-delete-offline-device={device.id}
                    onClick={() => setConfirmDelete({ id: device.id, name })}
                  >
                    {deleting ? <Spinner /> : <IconTrash aria-hidden="true" />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{t('connected.deleteOfflineHint')}</TooltipContent>
              </Tooltip>
            )}
            <Button
              variant="outline"
              disabled={busy}
              aria-busy={pending || undefined}
              aria-label={t('connected.addOneLabel', { device: name })}
              onClick={() => {
                addable.add(device.id)
                onAdded?.()
              }}
            >
              {pending && <Spinner />}
              {t(pending ? 'connected.adding' : 'connected.addOne')}
            </Button>
          </div>
        </div>
      </RowFrame>
    )
  }

  return (
    <>
      <SettingsGroup
        title={title}
        action={
          <Button variant="ghost" disabled={loading || busy} onClick={() => addable.reload()}>
            {loading ? <Spinner /> : <IconRefresh aria-hidden="true" />}
            {t('refresh')}
          </Button>
        }
      >
        {addable.failed ? (
          <RetryNotice message={t('connected.addableFailed')} retryLabel={t('retry')} onRetry={() => addable.reload()} />
        ) : addable.devices === null ? (
          <div role="status" className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
            <Spinner size="md" />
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
                  <RowFrame
                    as="button"
                    single
                    aria-expanded={showOffline}
                    className="text-xs font-medium text-muted-foreground"
                    onClick={() => setOfflineOpen((prev) => !prev)}
                  >
                    <span>{t('connected.offlineGroup', { count: n(offline.length) })}</span>
                    {showOffline ? <IconChevronUp className="size-3.5" aria-hidden="true" /> : <IconChevronDown className="size-3.5" aria-hidden="true" />}
                  </RowFrame>
                )}
                {showOffline && offline.map(renderDeviceRow)}
              </div>
            )}
          </>
        )}
      </SettingsGroup>
      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => { if (!open) setConfirmDelete(null) }}
        title={t('connected.deleteOfflineConfirmTitle', { device: confirmDelete?.name ?? '' })}
        description={t('connected.deleteOfflineConfirmDescription')}
        cancelLabel={t('cancel')}
        confirmLabel={t('connected.deleteOfflineConfirm')}
        onConfirm={() => { if (confirmDelete) void handleConfirmDelete(confirmDelete) }}
      />
    </>
  )
}

/** 卡片里分段的小标题。 */
function Subhead({ children }: { children: ReactNode }) {
  return <p className="px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground">{children}</p>
}

/**
 * 「设备」专属页：采用低信息密度单行对齐布局，常驻界面仅保留设备名、核心状态与操作入口，
 * 系统/架构/版本/局域网 IP/在线时长/项目对话数/配对说明等必要信息统一通过 HoverCard 按需呈现：
 * 1. 本机（被控端）：总开关、按需展开的微信小程序码、单行配对策略开关、活跃连接与已授权设备；
 * 2. 远程设备（控制端）：单行状态与主操作 + `···` 菜单，失败原因/待处理数/6 位配对码即时显露；
 * 3. 同账号可发现设备与页内保活的「添加设备 / 接入 Linux 服务器」子视图。
 */
export function createDevicesPage(runtime: RemoteControlRuntime, sharing: PeerSharing, scope: MessageScope) {
  return function RemoteControlDevicesPage() {
    const messages = useMessages(scope)
    const { t, d, n } = messages
    const notice = useShellNotice()
    const account = useAccount()
    const connected = useConnectedDevices()
    const serverSetup = useServerSetupSession()
    const { state, identity, host } = useRemoteControl(runtime)

    const [removing, setRemoving] = useState<{ deviceId: string; name: string } | null>(null)
    const [confirmingOff, setConfirmingOff] = useState(false)

    const live = host?.enabled ? host : null
    // 二维码默认收起以降低页面垂直密度；展开态只记在运行时（展开才拉取小程序码，离开主页即收起）
    const qrOpen = state.open

    // 离开本页时取消小程序码请求
    useEffect(() => () => runtime.setOpen(false), [])

    const activeByDeviceId = useMemo(() => {
      const ids = new Set<string>()
      for (const item of live?.activeConnections ?? []) {
        if (item.deviceId) ids.add(item.deviceId)
      }
      return ids
    }, [live?.activeConnections])

    const handleDisconnect = async (conn: RemoteActiveConnection) => {
      const name = conn.deviceName || t('pairing.unnamedDevice')
      await runtime.disconnectConnection(conn.connectionId)
      if (!runtime.getSnapshot().error) {
        notice.showNotice('success', t('activeConnections.disconnectedNotice', { device: name }))
      }
    }

    const errorActions = state.error ? ERROR_ACTIONS[state.error.kind] : null
    const errorBanner = state.error && errorActions && (
      <Notice
        tone="danger"
        title={errorText(t, state.error)}
        action={
          <div className="flex items-center gap-2">
            {errorActions.dismissable && (
              <Button variant="ghost" size="xs" onClick={() => runtime.dismissError()}>
                {t('dismiss')}
              </Button>
            )}
            {errorActions.retryable && (
              <Button variant="outline" size="xs" disabled={state.busy} onClick={() => runtime.retry()}>
                {t('retry')}
              </Button>
            )}
          </div>
        }
      />
    )

    // ── 页内子视图 1：接入 Linux 服务器（保活向导） ─────────────────────────────
    if (state.pageView === 'addServer') {
      return (
        <FeaturePage
          onBack={() => runtime.setPageView('main')}
          title={t('addServer.title')}
          description={t('addServer.description')}
          actions={
            serverSetup.active ? (
              <Button
                variant="ghost"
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
          <SurfaceCard>
            <div className="flex items-center gap-2 px-5 py-2.75 text-xs text-muted-foreground">
              <StatusDot tone="success" />
              <span>{t('addServer.keepAliveHint')}</span>
            </div>
            <ServerSetupPanel
              onSwitchToAccountDevices={() => runtime.setPageView('add')}
              onDoneReveal={(serverId) => {
                runtime.setPageView('main')
                connected.reveal(serverId)
              }}
            />
          </SurfaceCard>
        </FeaturePage>
      )
    }

    // ── 页内子视图 2：添加设备（同账号电脑 + 接入 Linux 服务器入口） ──────────────
    if (state.pageView === 'add') {
      return (
        <FeaturePage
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
                  <AddServerRow scope={scope} variant="default" onClick={() => runtime.setPageView('addServer')} />
                </SettingsGroup>
              )}
            </>
          ) : (
            <SettingsGroup>
              <SettingsRow
                title={t('signInFirst')}
                action={<Button onClick={() => account.signIn()}>{t('signIn')}</Button>}
              />
            </SettingsGroup>
          )}
        </FeaturePage>
      )
    }

    // ── 主视图：设备总览（本机 + 远程设备 + 同账号可添加设备） ───────────────────
    const local = host?.localDevice
    const localName = local ? friendlyName(local.name, t('thisComputer')) : t('thisComputer')
    const localSystem = local ? systemLabel(t, local.os, local.arch) : ''
    const lastError = state.connectionErrorAt !== null
      ? t('connectionLastError', { time: d(state.connectionErrorAt, { hour: 'numeric', minute: '2-digit' }) })
      : null
    const onlineSince = live?.connectedAt ? sinceLabel(messages, live.connectedAt) : null
    const pairingMode = host?.pairing ?? 'required'
    const currentPairing = state.identity === identity ? state.currentPairing : null
    const queuedPairings = currentPairing
      ? (host?.pairingRequests.filter((other) => other.requestId !== currentPairing.requestId).length ?? 0)
      : 0

    const localTone: StatusTone = live ? CONNECTION_TONE[live.connection] : 'neutral'
    const localShortStatus = identity && live ? t(`connection.${live.connection}`) : t('connection.off')
    const localFullStatus = !identity
      ? t('signInFirst')
      : live
        ? t(`status.${live.connection}`)
        : t('promo.off')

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
        <p className="border-t border-border/60 pt-2 text-xs leading-4 text-muted-foreground">
          {t('onboarding.trustHint')}
        </p>
      </div>
    )

    const turnOn = async () => {
      if (!host) return
      const ok = await runtime.turnOn(host.pairing)
      if (ok && host.trustedDevices.length === 0) runtime.setOpen(true)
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
                <Button variant="outline" onClick={() => runtime.setPageView('addServer')}>
                  <StatusDot tone="info" />
                  {t('center.resumeServerSetup')}
                </Button>
              )}
              {identity && connected.supported && (
                <Button onClick={() => runtime.setPageView('add')}>
                  <IconPlus aria-hidden="true" />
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
            <RowFrame data-local-device>
              <div className="min-w-0 flex-1">
                <DeviceDetailHoverCard
                  name={localName}
                  icon={systemIcon(local?.os, local?.unattended)}
                  sub={!identity && <p className="mt-0.5 truncate text-xs text-muted-foreground">{t('signInFirst')}</p>}
                  badge={<Badge tone={localTone}>{localShortStatus}</Badge>}
                  rows={localDetailRows}
                />
              </div>
              {identity ? (
                <div className="flex shrink-0 items-center gap-3">
                  <StatusLabel tone={localTone}>{localShortStatus}</StatusLabel>
                  {state.busy && (
                    <span className="text-muted-foreground">
                      <Spinner size="md" label={t('busy')} />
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
                <Button onClick={() => account.signIn()}>{t('signIn')}</Button>
              )}
            </RowFrame>

            {/* 未开启时：左文右操作并排，与上方开关右对齐，避免按钮孤立换行 */}
            {!live && (
              <div className="flex flex-col gap-4 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="text-sm font-medium text-foreground">{t('promo.title')}</p>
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
                  <Button disabled={!host || state.busy} onClick={() => void turnOn()}>
                    {state.busy && <Spinner />}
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
                  <RowFrame attention>
                    <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                      <StatusDot tone="warning" />
                      <span>{t('pairing.deferred', { count: n(state.deferredPairings) }, state.deferredPairings)}</span>
                    </div>
                    <Button onClick={() => runtime.resumePairing()}>
                      {t('pairing.resumeAction')}
                    </Button>
                  </RowFrame>
                ) : null}

                {/* 手机扫码连接区：默认收起为单行，配对步骤退入 HoverCard */}
                <div data-qr-section data-expanded={qrOpen}>
                  <SettingsRow
                    title={t('connect.entry')}
                    titleSuffix={
                      <InfoHoverHint label={t('detail.pairingSteps')}>
                        {pairingGuideContent}
                      </InfoHoverHint>
                    }
                    action={
                      <Button variant="outline" onClick={() => runtime.setOpen(!qrOpen)}>
                        <IconQrcode aria-hidden="true" />
                        {qrOpen ? t('connect.hideQr') : t('connect.showQr')}
                        {qrOpen ? <IconChevronUp aria-hidden="true" /> : <IconChevronDown aria-hidden="true" />}
                      </Button>
                    }
                    content={qrOpen ? (
                      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
                        <div className="shrink-0">
                          {state.qr ? (
                            <img src={state.qr} alt={t('qrAlt')} className="size-32 rounded-xl border border-border bg-white p-2" />
                          ) : (
                            <div className="flex size-32 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-background px-3 text-center text-xs text-muted-foreground">
                              <span>{t(qrMessageKey(live.connection, state.pairing))}</span>
                              {state.pairing === 'failed' && live.connection === 'connected' && (
                                <Button variant="outline" size="xs" onClick={() => runtime.retryQr()}>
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
                    ) : undefined}
                  />
                </div>

                {/* 配对安全策略 */}
                <SettingsRow
                  title={t('settings.pairing')}
                  titleSuffix={
                    <InfoHoverHint label={t('settings.pairing')}>
                      {t(pairingMode === 'required' ? 'settings.pairingRequired' : 'settings.pairingNone')}
                    </InfoHoverHint>
                  }
                  action={<PairingSwitch runtime={runtime} scope={scope} host={host} busy={state.busy} />}
                />

                {/* 当前活跃连接列表：单行展示设备名与核心标识，客户端/连接时间/最近活跃退入 HoverCard */}
                {live.activeConnections.length > 0 && (
                  <div className="pb-1" data-active-connections>
                    <Subhead>
                      {t('activeConnections.title', { count: n(live.activeConnections.length) })}
                    </Subhead>
                    <ul>
                      {live.activeConnections.map((conn) => {
                        const name = friendlyName(conn.deviceName, t('pairing.unnamedDevice'))
                        const desktop = isDesktopClient(conn)
                        const connectedSince = sinceLabel(messages, conn.connectedAt)
                        const lastActive = sinceLabel(messages, conn.lastActiveAt)
                        const clientLabel = conn.clientName
                          ? [conn.clientName, conn.clientVersion].filter(Boolean).join(' ')
                          : t(desktop ? 'activeConnections.desktopClient' : 'activeConnections.miniProgram')
                        const trust = t(conn.trusted ? 'activeConnections.trusted' : 'activeConnections.temporary')
                        const sessions = conn.activeSessionCount > 0
                          ? t('activeConnections.sessions', { count: n(conn.activeSessionCount) }, conn.activeSessionCount)
                          : null
                        const connRows: DetailRow[] = [
                          { label: t('detail.client'), value: clientLabel },
                          { label: t('detail.trust'), value: trust },
                          { label: t('detail.connectedAt'), value: <TimeDetail time={connectedSince} /> },
                          { label: t('detail.lastActive'), value: <TimeDetail time={lastActive} /> },
                        ]
                        if (sessions) connRows.push({ label: t('detail.sessions'), value: sessions })
                        return (
                          <RowFrame as="li" key={conn.connectionId} single data-active-connection={conn.connectionId}>
                            <div className="min-w-0 flex-1">
                              <DeviceDetailHoverCard
                                name={name}
                                icon={desktop ? IconDeviceLaptop : IconDeviceMobile}
                                badge={<Badge tone={conn.trusted ? 'success' : 'warning'}>{trust}</Badge>}
                                rows={connRows}
                              />
                            </div>
                            <div className="flex shrink-0 items-center gap-3">
                              {!conn.trusted && <Badge tone="warning">{trust}</Badge>}
                              {sessions && <span className="text-xs tabular-nums text-muted-foreground">{sessions}</span>}
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    variant="outline"
                                    disabled={state.busy}
                                    onClick={() => void handleDisconnect(conn)}
                                  >
                                    <IconPlugConnectedX aria-hidden="true" />
                                    {t('activeConnections.disconnect')}
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent side="left">{t('activeConnections.disconnectHint')}</TooltipContent>
                              </Tooltip>
                            </div>
                          </RowFrame>
                        )
                      })}
                    </ul>
                  </div>
                )}

                {/* 已授权设备列表：空态收束为单行摘要 + Hover 说明；非空态单行展示设备名，时间明细退入 HoverCard */}
                <div className={live.trustedDevices.length > 0 ? 'pb-1' : undefined} data-trusted-devices>
                  {live.trustedDevices.length === 0 ? (
                    <SettingsRow
                      title={t('devices.title')}
                      titleSuffix={
                        <InfoHoverHint label={t('devices.title')}>
                          {t('devices.empty')}
                        </InfoHoverHint>
                      }
                      action={<span className="text-xs text-muted-foreground">{t('detail.emptyTrusted')}</span>}
                    />
                  ) : (
                    <>
                      <Subhead>
                        {t('devices.titleWithCount', { count: n(live.trustedDevices.length) })}
                      </Subhead>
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
                            <RowFrame as="li" key={device.deviceId} single data-trusted-device={device.deviceId}>
                              <div className="min-w-0 flex-1">
                                <DeviceDetailHoverCard
                                  name={name}
                                  icon={IconShieldCheck}
                                  badge={onlineNow ? <Badge tone="success">{t('devices.onlineNow')}</Badge> : undefined}
                                  rows={trustedRows}
                                />
                              </div>
                              <div className="flex shrink-0 items-center gap-3">
                                {onlineNow && <StatusLabel tone="success">{t('devices.onlineNow')}</StatusLabel>}
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      disabled={state.busy}
                                      aria-label={t('devices.removeLabel', { device: name })}
                                      onClick={() => setRemoving({ deviceId: device.deviceId, name })}
                                    >
                                      {t('devices.remove')}
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent side="left">{t('devices.removeHint')}</TooltipContent>
                                </Tooltip>
                              </div>
                            </RowFrame>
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
                  <RetryNotice message={t('connected.loadFailed')} retryLabel={t('retry')} onRetry={() => connected.reload()} />
                ) : connected.devices.length === 0 ? (
                  <p className="px-4 py-3 text-sm text-muted-foreground">{t('connected.empty')}</p>
                ) : (
                  <div data-connected-devices>
                    {connected.devices.map((device) => (
                      <RemoteDeviceRow
                        key={device.id}
                        device={device}
                        sharing={sharing}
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
                      <AddServerRow scope={scope} variant="outline" onClick={() => runtime.setPageView('addServer')} />
                    </SettingsGroup>
                  )}
                </>
              )}
            </>
          )}
        </FeaturePage>

        {/* 高风险破坏性操作二次确认框 */}
        <ConfirmDialog
          open={removing !== null}
          onOpenChange={(open) => { if (!open) setRemoving(null) }}
          title={t('devices.confirmTitle', { device: removing?.name ?? '' })}
          description={t('devices.confirmDescription')}
          cancelLabel={t('devices.cancel')}
          confirmLabel={t('devices.confirm')}
          onConfirm={() => { if (removing) void runtime.revokeDevice(removing.deviceId) }}
        />
        <ConfirmDialog
          open={confirmingOff}
          onOpenChange={setConfirmingOff}
          title={t('turnOff.title')}
          description={t('turnOff.description')}
          cancelLabel={t('cancel')}
          confirmLabel={t('turnOff.confirm')}
          onConfirm={() => void runtime.turnOff()}
        />
      </>
    )
  }
}

function RemoteDeviceRow({
  device,
  sharing,
  scope,
  onReveal,
  onNewChat,
  onAddProject,
  onRetry,
  onRemove,
}: {
  device: ConnectedDevice
  sharing: PeerSharing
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
  const system = systemLabel(t, device.os, device.arch)
  const { status } = device
  const connectedSince = device.connectedAt ? sinceLabel(messages, device.connectedAt) : null
  const statusText = t(REMOTE_STATUS[status.kind].label)
  const pendingText = device.pending > 0 ? t('connected.pending', { count: n(device.pending) }, device.pending) : null

  // 本机没有可共享的能力时（没装提供能力的插件）整项不出现
  const { tools } = usePeerSharing(sharing)
  const peer = tools?.capabilities.length ? deviceOf(tools, device.id) : null
  const sharedNames = peer && tools
    ? tools.capabilities.filter((capability) => peer.shared.includes(capability.id)).map((capability) => textOf(capability.label, messages.locale()))
    : []

  const detailRows: DetailRow[] = []
  if (system) detailRows.push({ label: t('detail.system'), value: system })
  if (device.unattended) detailRows.push({ label: t('detail.mode'), value: t('center.unattendedTag') })
  if (device.appVersion) {
    detailRows.push({ label: t('detail.version'), value: t('center.version', { version: device.appVersion }), mono: true })
  }
  if (device.localIp) {
    detailRows.push({ label: t('detail.localIp'), value: device.localIp, mono: true })
  }
  if (status.kind === 'ready' && connectedSince) {
    detailRows.push({ label: t('detail.connectedAt'), value: <TimeDetail time={connectedSince} /> })
  }
  if (status.kind === 'ready') {
    detailRows.push({
      label: t('detail.workspace'),
      value: t('detail.workspaceSummary', {
        projects: t('connected.projectCount', { count: n(device.projectCount) }, device.projectCount),
        sessions: t('connected.sessionCount', { count: n(device.sessionCount) }, device.sessionCount),
      }),
    })
  }
  if (sharedNames.length > 0) {
    detailRows.push({ label: t('detail.shared'), value: new Intl.ListFormat(messages.locale(), { type: 'conjunction' }).format(sharedNames) })
  }
  if (pendingText) detailRows.push({ label: t('detail.pending'), value: pendingText })
  if (status.kind === 'failed') detailRows.push({ label: t('detail.status'), value: status.reason })

  // 失败原因与自动重连倒计时直接露出，便于排障，不隐藏进 HoverCard
  const failure = status.kind === 'failed' && (
    <div className={`mt-0.5 flex items-center gap-1.5 text-xs ${status.retrying ? 'text-muted-foreground' : 'text-warning'}`}>
      <IconAlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">
        {status.retrying && status.retryAt ? (
          <RetryCountdown at={status.retryAt} reason={status.reason} scope={scope} />
        ) : status.retrying ? t('connected.retrying', { reason: status.reason }) : status.reason}
      </span>
    </div>
  )

  return (
    <div data-connected-device={device.id}>
      <RowFrame>
        <div className="min-w-0 flex-1">
          <DeviceDetailHoverCard
            name={name}
            icon={systemIcon(device.os, device.unattended)}
            sub={failure || (peer?.identityChanged && (
              <div className="mt-0.5 flex items-center gap-1.5 text-xs text-warning">
                <IconAlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 truncate">{t('sharing.identityChanged')}</span>
              </div>
            ))}
            badge={<Badge tone={REMOTE_STATUS[status.kind].tone}>{statusText}</Badge>}
            rows={detailRows}
          />
        </div>

        <div className="flex shrink-0 items-center gap-3">
          {pendingText && <Badge tone="warning">{pendingText}</Badge>}
          {status.kind !== 'failed' && (
            <StatusLabel tone={REMOTE_STATUS[status.kind].tone} busy={status.kind === 'connecting'}>{statusText}</StatusLabel>
          )}

          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="outline" onClick={status.kind === 'failed' ? onRetry : onReveal}>
              {t(status.kind === 'failed' ? 'connected.retryNow' : 'connected.viewChats')}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={t('connected.moreActions')}>
                  <IconDots aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={status.kind !== 'ready'} onClick={onNewChat}>
                  <IconMessagePlus aria-hidden="true" />
                  {t('connected.newChat')}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={status.kind !== 'ready'} onClick={onAddProject}>
                  <IconFolderPlus aria-hidden="true" />
                  {t('connected.addProject')}
                </DropdownMenuItem>
                {peer && (
                  <DropdownMenuItem onClick={() => sharing.open(device.id)}>
                    <IconShare2 aria-hidden="true" />
                    {t('sharing.action')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={onRetry}>
                  <IconRefresh aria-hidden="true" />
                  {t('connected.reconnect')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={onRemove}>
                  <IconTrash aria-hidden="true" />
                  {t('connected.remove')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </RowFrame>

      {/* 等待被控端输入验证码时直接内联展示大号 6 位码，不再弹出全局遮罩 */}
      {status.kind === 'pairing' && (
        <div
          role="status"
          className="mx-4 mb-3 flex flex-wrap items-center gap-4 rounded-lg bg-muted px-4 py-3"
          data-device-pairing-code={device.id}
        >
          <span className="font-mono text-2xl font-semibold tabular-nums tracking-widest text-foreground">
            {formatCode(status.code)}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('connected.pairingCodeHint', { device: name })}
          </span>
        </div>
      )}
    </div>
  )
}

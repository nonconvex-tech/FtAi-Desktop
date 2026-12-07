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
  Input,
  SettingsGroup,
  SettingsRow,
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
 * 在线设备直接展示一键添加，离线设备默认折叠并展示上次在线时间。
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
    const specs = [
      osText ? (archText ? `${osText} · ${archText}` : osText) : '',
      device.appVersion ? t('center.version', { version: device.appVersion }) : '',
    ].filter(Boolean)
    return (
      <div key={device.id} className="flex items-center gap-3 px-4.5 py-3" data-addable-device={device.id}>
        <DeviceGlyph os={device.os} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="settings-row-title truncate font-medium text-foreground" title={name}>{name}</span>
            {specs.length > 0 && (
              <span className="truncate text-2xs tabular-nums text-muted-foreground">{specs.join(' · ')}</span>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {device.online ? (
              <>
                <span className="size-1.5 shrink-0 rounded-full bg-status-online" aria-hidden="true" />
                <span>{t('connected.online')}</span>
              </>
            ) : (
              <>
                <span className="size-1.5 shrink-0 rounded-full bg-status-idle" aria-hidden="true" />
                <span>{t('connected.offline')}</span>
                {lastSeen && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums" title={lastSeen.full}>{t('connected.lastOnline', { time: lastSeen.text })}</span>
                  </>
                )}
              </>
            )}
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-8 shrink-0 gap-1.5 px-3"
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
                  className="soft-ring flex w-full items-center justify-between px-4 py-2.5 text-left text-xs font-medium text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:soft-ring-active"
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
 * 「设备」专属页：取代原先超载的 320px Popover 与多层弹窗，统一承载：
 * 1. 本机（被控端）：完整身份信息（名称/OS/架构/版本/局域网 IP）、连接状态与总开关、内联待确认配对、
 *    自适应展开/收起的微信小程序码（未配对过手机默认展开常显，已配对过默认收起）、内联配对安全开关、
 *    当前活跃连接列表（支持断开本次连接）与已授权设备清单；
 * 2. 远程设备（控制端）：完整设备信息、项目/会话数与待处理数、内联 6 位配对码、失败原因与倒计时、主动作 + `···` 菜单；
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

    // 用户手动切换二维码展开/收起时记住覆盖态；未手动切换时：未连接过手机默认展开，已连接过手机默认收起
    const [qrOverride, setQrOverride] = useState<boolean | null>(null)
    const [removing, setRemoving] = useState<{ deviceId: string; name: string } | null>(null)
    const [confirmingOff, setConfirmingOff] = useState(false)
    const [confirmingPairingOff, setConfirmingPairingOff] = useState(false)

    const live = host?.enabled ? host : null
    const hasPairedDevices = (live?.trustedDevices.length ?? 0) > 0
    const qrExpanded = qrOverride ?? !hasPairedDevices

    // 仅在主页且本机已开启且二维码处于展开态时拉取小程序码；离开页面或收起时立即取消请求
    useEffect(() => {
      const shouldFetchQr = Boolean(live && state.pageView === 'main' && qrExpanded)
      runtime.setOpen(shouldFetchQr)
      return () => runtime.setOpen(false)
    }, [Boolean(live), state.pageView, qrExpanded])

    // 账号变化时复位局部覆盖状态
    useEffect(() => {
      setQrOverride(null)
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
                  <SettingsRow
                    title={t('connected.addServer')}
                    description={t('connected.addServerDescription')}
                    action={
                      <Button size="sm" className="h-8 shrink-0 gap-1.5 px-3" onClick={() => runtime.setPageView('addServer')}>
                        <IconServer className="size-4" aria-hidden="true" />
                        {t('connected.addServerAction')}
                      </Button>
                    }
                  />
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

    const turnOn = async () => {
      if (!host) return
      const ok = await runtime.turnOn(host.pairing)
      if (ok && host.trustedDevices.length === 0) setQrOverride(true)
    }

    return (
      <>
        <FeaturePage
          title={t('center.title')}
          description={t('center.description')}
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

          {/* ── 区块一：本机（被远程控制） ── */}
          <SettingsGroup title={t('center.localGroupTitle')}>
            {/* 卡头：本机身份元信息 + 实时连接状态 + 总开关 */}
            <div className="flex flex-wrap items-center gap-3 px-4.5 py-3.5" data-local-device>
              <DeviceGlyph os={local?.os} unattended={local?.unattended} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="settings-row-title truncate font-semibold text-foreground" title={localName}>{localName}</span>
                  {[
                    localOs ? (localArch ? `${localOs} · ${localArch}` : localOs) : '',
                    local?.appVersion ? t('center.version', { version: local.appVersion }) : '',
                    local?.localIp ? t('center.localIp', { ip: local.localIp }) : '',
                  ].filter(Boolean).length > 0 && (
                    <span className="truncate text-2xs tabular-nums text-muted-foreground">
                      {[
                        localOs ? (localArch ? `${localOs} · ${localArch}` : localOs) : '',
                        local?.appVersion ? t('center.version', { version: local.appVersion }) : '',
                        local?.localIp ? t('center.localIp', { ip: local.localIp }) : '',
                      ].filter(Boolean).join(' · ')}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground" data-panel-status>
                  <span className={`size-1.5 shrink-0 rounded-full ${localStatusDot}`} aria-hidden="true" />
                  <span>{t(!identity ? 'signInFirst' : live ? `status.${live.connection}` : 'promo.off')}</span>
                  {live?.connection === 'connected' && onlineSince && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums" title={onlineSince.full}>
                        {t('onlineSince', { time: onlineSince.text })}
                      </span>
                    </>
                  )}
                  {live?.connection === 'errored' && lastError && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{lastError}</span>
                    </>
                  )}
                </div>
              </div>
              {identity ? (
                <div className="flex shrink-0 items-center gap-2">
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

            {/* 开启态：待确认配对内联处理 + 自适应二维码 + 配对安全策略 + 活跃连接 + 已授权设备 */}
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

                {/* 手机扫码连接区：未连接过手机默认展开常显，已连接过手机默认收起可原地展开 */}
                <div className="px-4.5 py-3.5" data-qr-section data-expanded={qrExpanded}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <IconQrcode className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <div className="min-w-0">
                        <p className="settings-row-title font-medium text-foreground">{t('connect.entry')}</p>
                        {!qrExpanded && (
                          <p className="text-xs text-muted-foreground">{t('connect.entryDescription')}</p>
                        )}
                      </div>
                    </div>
                    <Button
                      variant="outline"
                      size="xs"
                      className="shrink-0 gap-1"
                      onClick={() => setQrOverride(!qrExpanded)}
                    >
                      {qrExpanded ? t('connect.hideQr') : t('connect.showQr')}
                      {qrExpanded ? <IconChevronUp className="size-3.5" aria-hidden="true" /> : <IconChevronDown className="size-3.5" aria-hidden="true" />}
                    </Button>
                  </div>

                  {qrExpanded && (
                    <div className="mt-4 flex flex-col gap-4 pt-1 sm:flex-row sm:items-center">
                      <div className="shrink-0">
                        {state.qr ? (
                          <img src={state.qr} alt={t('qrAlt')} className="size-36 rounded-xl border border-border bg-white p-2" />
                        ) : (
                          <div className="flex size-36 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-background px-3 text-center text-xs text-muted-foreground">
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
                      <div className="min-w-0 flex-1 space-y-2">
                        <p className="text-sm font-medium text-foreground">{t('qrHint')}</p>
                        {live.pairing === 'required' ? (
                          <ol className="list-decimal space-y-1 pl-4 text-xs text-muted-foreground marker:text-muted-foreground">
                            <li>{t('onboarding.scan')}</li>
                            <li>{t('onboarding.enter')}</li>
                            <li>{t('onboarding.allow')}</li>
                          </ol>
                        ) : (
                          <p className="text-xs leading-5 text-muted-foreground">{t('onboarding.direct')}</p>
                        )}
                        <p className="text-2xs text-muted-foreground">{t('onboarding.trustHint')}</p>
                      </div>
                    </div>
                  )}
                </div>

                {/* 配对安全策略：就地切换，不再跳去设置页 */}
                <SettingsRow
                  title={t('settings.pairing')}
                  description={t(pairingMode === 'required' ? 'settings.pairingRequired' : 'settings.pairingNone')}
                  action={
                    <Switch
                      aria-label={t('settings.pairing')}
                      checked={pairingMode === 'required'}
                      disabled={!host || state.busy}
                      onCheckedChange={(required) => {
                        if (required) void runtime.setPairing('required')
                        else setConfirmingPairingOff(true)
                      }}
                    />
                  }
                />

                {/* 当前活跃连接列表：平层行展示（消除白卡套灰块），支持断开本次连接 */}
                {live.activeConnections.length > 0 && (
                  <div className="pb-1.5" data-active-connections>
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
                        return (
                          <li
                            key={conn.connectionId}
                            className="flex flex-wrap items-center gap-3 px-4.5 py-2.5"
                            data-active-connection={conn.connectionId}
                          >
                            <DeviceGlyph mobile={!desktop} />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                <span className="settings-row-title truncate font-medium text-foreground" title={name}>{name}</span>
                                <span className="text-2xs text-muted-foreground">
                                  {clientLabel}
                                  {' · '}
                                  <span className={conn.trusted ? undefined : 'text-warning'}>
                                    {t(conn.trusted ? 'activeConnections.trusted' : 'activeConnections.temporary')}
                                  </span>
                                </span>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs tabular-nums text-muted-foreground">
                                <span title={connectedSince.full}>{t('activeConnections.connectedAt', { time: connectedSince.text })}</span>
                                <span aria-hidden="true">·</span>
                                <span title={lastActive.full}>{t('activeConnections.lastActive', { time: lastActive.text })}</span>
                                {conn.activeSessionCount > 0 && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>{t('activeConnections.sessions', { count: n(conn.activeSessionCount) }, conn.activeSessionCount)}</span>
                                  </>
                                )}
                              </div>
                            </div>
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
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}

                {/* 已授权设备列表：平层行展示（消除白卡套灰块），完整展示最近连接时间 + 配对时间 + 当前在线标识 */}
                <div className="pb-1.5" data-trusted-devices>
                  <p className="feature-subhead">
                    {live.trustedDevices.length > 0
                      ? t('devices.titleWithCount', { count: n(live.trustedDevices.length) })
                      : t('devices.title')}
                  </p>
                  {live.trustedDevices.length === 0 ? (
                    <p className="px-4.5 pb-2.5 pt-1 text-xs text-muted-foreground">{t('devices.empty')}</p>
                  ) : (
                    <ul aria-label={t('devices.title')}>
                      {live.trustedDevices.map((device) => {
                        const name = friendlyName(device.deviceName, t('pairing.unnamedDevice'))
                        const lastSeen = sinceLabel(messages, device.lastSeenAt)
                        const paired = sinceLabel(messages, device.pairedAt)
                        const onlineNow = activeByDeviceId.has(device.deviceId)
                        return (
                          <li
                            key={device.deviceId}
                            className="flex flex-wrap items-center gap-3 px-4.5 py-2.5"
                            data-trusted-device={device.deviceId}
                          >
                            <IconShieldCheck className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="settings-row-title truncate font-medium text-foreground" title={name}>{name}</span>
                                {onlineNow && (
                                  <span className="inline-flex items-center gap-1 text-2xs font-medium text-success">
                                    <span className="size-1.5 rounded-full bg-status-online" aria-hidden="true" />
                                    {t('devices.onlineNow')}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs tabular-nums text-muted-foreground">
                                <span title={lastSeen.full}>{t('devices.lastSeen', { time: lastSeen.text })}</span>
                                <span aria-hidden="true">·</span>
                                <span title={paired.full}>{t('devices.pairedAt', { time: paired.text })}</span>
                              </div>
                            </div>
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
                          </li>
                        )
                      })}
                    </ul>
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
                description={t('connected.sectionDescription')}
              >
                {connected.loadFailed ? (
                  <div role="status" className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-muted-foreground">
                    <span>{t('connected.loadFailed')}</span>
                    <Button variant="outline" size="xs" onClick={() => connected.reload()}>{t('retry')}</Button>
                  </div>
                ) : connected.devices.length === 0 ? (
                  <p className="px-4 py-3.5 text-sm text-muted-foreground">{t('connected.empty')}</p>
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
                      <SettingsRow
                        title={t('connected.addServer')}
                        description={t('connected.addServerDescription')}
                        action={
                          <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1.5 px-3" onClick={() => runtime.setPageView('addServer')}>
                            <IconServer className="size-4" aria-hidden="true" />
                            {t('connected.addServerAction')}
                          </Button>
                        }
                      />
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
  const failed = device.status.kind === 'failed'
  const connectedSince = device.connectedAt ? sinceLabel(messages, device.connectedAt) : null

  const specs = [
    osText ? (archText ? `${osText} · ${archText}` : osText) : '',
    device.unattended ? t('center.unattendedTag') : '',
    device.appVersion ? t('center.version', { version: device.appVersion }) : '',
    device.localIp ? t('center.localIp', { ip: device.localIp }) : '',
  ].filter(Boolean)

  return (
    <div className="px-4.5 py-3.5" data-connected-device={device.id}>
      <div className="flex flex-wrap items-center gap-3">
        <DeviceGlyph os={device.os} unattended={device.unattended} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="settings-row-title truncate font-medium text-foreground" title={name}>{name}</span>
            {specs.length > 0 && (
              <span className="truncate text-2xs tabular-nums text-muted-foreground">{specs.join(' · ')}</span>
            )}
          </div>

          <div className={`mt-1 flex flex-wrap items-center gap-1.5 text-xs ${failed && !device.status.retrying ? 'text-warning' : 'text-muted-foreground'}`}>
            {device.status.kind === 'ready' && (
              <>
                <span className="size-1.5 shrink-0 rounded-full bg-status-online" aria-hidden="true" />
                <span>{t('connected.online')}</span>
                {connectedSince && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums" title={connectedSince.full}>
                      {t('connected.connectedSince', { time: connectedSince.text })}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">
                  {t('connected.projectCount', { count: n(device.projectCount) }, device.projectCount)}
                  {' · '}
                  {t('connected.sessionCount', { count: n(device.sessionCount) }, device.sessionCount)}
                </span>
              </>
            )}
            {device.status.kind === 'connecting' && (
              <>
                <IconLoader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                <span>{t('connected.connecting')}</span>
              </>
            )}
            {device.status.kind === 'pairing' && (
              <>
                <span className="size-1.5 shrink-0 rounded-full bg-status-pending" aria-hidden="true" />
                <span>{t('connected.pairing')}</span>
              </>
            )}
            {device.status.kind === 'failed' && (
              <>
                <IconAlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                {device.status.retrying && device.status.retryAt ? (
                  <RetryCountdown at={device.status.retryAt} reason={device.status.reason} scope={scope} />
                ) : (
                  <span>{device.status.retrying ? t('connected.retrying', { reason: device.status.reason }) : device.status.reason}</span>
                )}
              </>
            )}
            {device.pending > 0 && (
              <MetaChip tone="warning">
                {t('connected.pending', { count: n(device.pending) }, device.pending)}
              </MetaChip>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {device.status.kind === 'failed' ? (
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

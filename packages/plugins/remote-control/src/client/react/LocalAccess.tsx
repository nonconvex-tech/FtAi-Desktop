import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Badge,
  Button,
  SettingsGroup,
  SettingsRow,
  Spinner,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useMessages,
  useShellNotice,
  type StatusTone,
} from '@ftai/plugin-sdk/app'
import { RowFrame, useAccount } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconDeviceLaptop,
  IconDeviceMobile,
  IconPlugConnectedX,
  IconQrcode,
  IconShieldCheck,
} from '@tabler/icons-react'
import type { RemoteActiveConnection, RemoteControlConnection, RemoteControlState } from '../host-types.ts'
import { CONNECTION_TONE, useRemoteControl } from './binding.ts'
import { ConfirmDialog, PairingSwitch } from './ConfirmDialog.tsx'
import { DeviceDetailHoverCard, InfoHoverHint, StatusLabel, systemIcon, systemLabel, TimeDetail, type DetailRow } from './device-parts.tsx'
import { friendlyName } from './device-name.ts'
import type { ControlSnapshot, RemoteControlRuntime } from './runtime.ts'
import { sinceLabel } from './time.ts'

/**
 * 「允许访问本机」标签：手机小程序或其他电脑来控制这台电脑。第一张卡片是总开关、手机扫码与首次访问确认，
 * 往下依次是正在访问本机的连接、已授权的设备；关着时只剩总开关与说明。
 */
export function LocalAccess({ runtime, scope }: { runtime: RemoteControlRuntime; scope: MessageScope }) {
  const { t } = useMessages(scope)
  const account = useAccount()
  const { state, identity, host } = useRemoteControl(runtime)
  const live = host?.enabled ? host : null
  const [confirmingOff, setConfirmingOff] = useState(false)

  // 二维码只在这里显示：切走标签、进子页或离开页面都收起，不再拉取小程序码
  const shown = useRef(false)
  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
      runtime.setOpen(false)
    }
  }, [runtime])

  const turnOn = async () => {
    if (!host) return
    const ok = await runtime.turnOn(host.pairing)
    // 第一次用时接着展开二维码；开启期间已经切走的不展开
    if (ok && shown.current && host.trustedDevices.length === 0) runtime.setOpen(true)
  }

  return (
    <>
      <SettingsGroup>
        <RowFrame data-local-device>
          <div className="min-w-0 flex-1">
            <LocalDevice state={state} live={live} host={host} signedIn={identity !== null} scope={scope} />
          </div>
          {identity ? (
            <div className="flex shrink-0 items-center gap-3">
              <StatusLabel tone={live ? CONNECTION_TONE[live.connection] : 'neutral'}>{t(`connection.${live?.connection ?? 'off'}`)}</StatusLabel>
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
        {live ? (
          <>
            <QrRow live={live} state={state} runtime={runtime} scope={scope} />
            <SettingsRow
              title={t('settings.pairing')}
              titleSuffix={
                <InfoHoverHint label={t('settings.pairing')}>
                  {t(live.pairing === 'required' ? 'settings.pairingRequired' : 'settings.pairingNone')}
                </InfoHoverHint>
              }
              action={<PairingSwitch runtime={runtime} scope={scope} host={live} busy={state.busy} />}
            />
          </>
        ) : (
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
      </SettingsGroup>
      {live && live.activeConnections.length > 0 && <ActiveConnections live={live} busy={state.busy} runtime={runtime} scope={scope} />}
      {live && <TrustedDevices live={live} busy={state.busy} runtime={runtime} scope={scope} />}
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

/** 本机的名字，状态、在线时长、系统、版本与局域网 IP 在悬停详情里。 */
function LocalDevice({ state, live, host, signedIn, scope }: {
  state: ControlSnapshot
  live: RemoteControlState | null
  host: RemoteControlState | null
  signedIn: boolean
  scope: MessageScope
}) {
  const messages = useMessages(scope)
  const { t, d } = messages
  const local = host?.localDevice
  const system = local ? systemLabel(t, local.os, local.arch) : ''
  const tone: StatusTone = live ? CONNECTION_TONE[live.connection] : 'neutral'
  const rows: DetailRow[] = [
    { label: t('detail.status'), value: !signedIn ? t('signInFirst') : live ? t(`status.${live.connection}`) : t('promo.off') },
  ]
  if (live?.connection === 'connected' && live.connectedAt) {
    rows.push({ label: t('detail.onlineSince'), value: <TimeDetail time={sinceLabel(messages, live.connectedAt)} /> })
  }
  if (live?.connection === 'errored' && state.connectionErrorAt !== null) {
    rows.push({ label: t('detail.lastError'), value: t('connectionLastError', { time: d(state.connectionErrorAt, { hour: 'numeric', minute: '2-digit' }) }) })
  }
  if (system) rows.push({ label: t('detail.system'), value: system })
  if (local?.unattended) rows.push({ label: t('detail.mode'), value: t('center.unattendedTag') })
  if (local?.appVersion) rows.push({ label: t('detail.version'), value: t('center.version', { version: local.appVersion }), mono: true })
  if (local?.localIp) rows.push({ label: t('detail.localIp'), value: local.localIp, mono: true })
  return (
    <DeviceDetailHoverCard
      name={local ? friendlyName(local.name, t('thisComputer')) : t('thisComputer')}
      icon={systemIcon(local?.os, local?.unattended)}
      sub={!signedIn && <p className="mt-0.5 truncate text-xs text-muted-foreground">{t('signInFirst')}</p>}
      badge={<Badge tone={tone}>{t(`connection.${live?.connection ?? 'off'}`)}</Badge>}
      rows={rows}
    />
  )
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

/** 手机扫码：默认收成一行，展开才拉取小程序码；配对步骤在悬停说明里。 */
function QrRow({ live, state, runtime, scope }: {
  live: RemoteControlState
  state: ControlSnapshot
  runtime: RemoteControlRuntime
  scope: MessageScope
}) {
  const { t } = useMessages(scope)
  const steps = (
    <div className="space-y-2">
      <p className="font-medium text-foreground">{t('qrHint')}</p>
      {live.pairing === 'required' ? (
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
  return (
    <div data-qr-section data-expanded={state.open}>
      <SettingsRow
        title={t('connect.entry')}
        titleSuffix={<InfoHoverHint label={t('detail.pairingSteps')}>{steps}</InfoHoverHint>}
        action={
          <Button variant="outline" aria-expanded={state.open} onClick={() => runtime.setOpen(!state.open)}>
            <IconQrcode aria-hidden="true" />
            {t(state.open ? 'connect.hideQr' : 'connect.showQr')}
            {state.open ? <IconChevronUp aria-hidden="true" /> : <IconChevronDown aria-hidden="true" />}
          </Button>
        }
        content={state.open ? (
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
  )
}

function isDesktopClient(conn: RemoteActiveConnection) {
  return conn.clientName?.toLowerCase().includes('desktop') ?? false
}

interface ListProps {
  live: RemoteControlState
  busy: boolean
  runtime: RemoteControlRuntime
  scope: MessageScope
}

/** 正在访问本机的连接：断开只结束这一次，不撤销授权。客户端、连接时间与最近活跃在悬停详情里。 */
function ActiveConnections({ live, busy, runtime, scope }: ListProps) {
  const messages = useMessages(scope)
  const { t, n } = messages
  const notice = useShellNotice()
  const disconnect = async (conn: RemoteActiveConnection) => {
    await runtime.disconnectConnection(conn.connectionId)
    if (!runtime.getSnapshot().error) {
      notice.showNotice('success', t('activeConnections.disconnectedNotice', { device: conn.deviceName || t('pairing.unnamedDevice') }))
    }
  }
  return (
    <SettingsGroup title={t('activeConnections.title', { count: n(live.activeConnections.length) })}>
      {live.activeConnections.map((conn) => {
        const desktop = isDesktopClient(conn)
        const trust = t(conn.trusted ? 'activeConnections.trusted' : 'activeConnections.temporary')
        const sessions = conn.activeSessionCount > 0
          ? t('activeConnections.sessions', { count: n(conn.activeSessionCount) }, conn.activeSessionCount)
          : null
        const rows: DetailRow[] = [
          {
            label: t('detail.client'),
            value: conn.clientName
              ? [conn.clientName, conn.clientVersion].filter(Boolean).join(' ')
              : t(desktop ? 'activeConnections.desktopClient' : 'activeConnections.miniProgram'),
          },
          { label: t('detail.trust'), value: trust },
          { label: t('detail.connectedAt'), value: <TimeDetail time={sinceLabel(messages, conn.connectedAt)} /> },
          { label: t('detail.lastActive'), value: <TimeDetail time={sinceLabel(messages, conn.lastActiveAt)} /> },
        ]
        if (sessions) rows.push({ label: t('detail.sessions'), value: sessions })
        return (
          <RowFrame key={conn.connectionId} single data-active-connection={conn.connectionId}>
            <div className="min-w-0 flex-1">
              <DeviceDetailHoverCard
                name={friendlyName(conn.deviceName, t('pairing.unnamedDevice'))}
                icon={desktop ? IconDeviceLaptop : IconDeviceMobile}
                badge={<Badge tone={conn.trusted ? 'success' : 'warning'}>{trust}</Badge>}
                rows={rows}
              />
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {!conn.trusted && <Badge tone="warning">{trust}</Badge>}
              {sessions && <span className="text-xs tabular-nums text-muted-foreground">{sessions}</span>}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="outline" disabled={busy} onClick={() => void disconnect(conn)}>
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
    </SettingsGroup>
  )
}

/** 已授权的设备：以后连接免验证，撤销后要重新输入验证码。 */
function TrustedDevices({ live, busy, runtime, scope }: ListProps) {
  const messages = useMessages(scope)
  const { t, n } = messages
  const [removing, setRemoving] = useState<{ deviceId: string; name: string } | null>(null)
  const accessing = useMemo(() => new Set(live.activeConnections.map((conn) => conn.deviceId)), [live.activeConnections])
  return (
    <>
      <SettingsGroup title={live.trustedDevices.length > 0 ? t('devices.titleWithCount', { count: n(live.trustedDevices.length) }) : t('devices.title')}>
        {live.trustedDevices.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">{t('devices.empty')}</p>
        ) : live.trustedDevices.map((device) => {
          const name = friendlyName(device.deviceName, t('pairing.unnamedDevice'))
          const onlineNow = accessing.has(device.deviceId)
          return (
            <RowFrame key={device.deviceId} single data-trusted-device={device.deviceId}>
              <div className="min-w-0 flex-1">
                <DeviceDetailHoverCard
                  name={name}
                  icon={IconShieldCheck}
                  badge={onlineNow ? <Badge tone="success">{t('devices.onlineNow')}</Badge> : undefined}
                  rows={[
                    { label: t('detail.lastSeen'), value: <TimeDetail time={sinceLabel(messages, device.lastSeenAt)} /> },
                    { label: t('detail.pairedAt'), value: <TimeDetail time={sinceLabel(messages, device.pairedAt)} /> },
                  ]}
                />
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {onlineNow && <StatusLabel tone="success">{t('devices.onlineNow')}</StatusLabel>}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      disabled={busy}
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
      </SettingsGroup>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => { if (!open) setRemoving(null) }}
        title={t('devices.confirmTitle', { device: removing?.name ?? '' })}
        description={t('devices.confirmDescription')}
        cancelLabel={t('devices.cancel')}
        confirmLabel={t('devices.confirm')}
        onConfirm={() => { if (removing) void runtime.revokeDevice(removing.deviceId) }}
      />
    </>
  )
}

import { useEffect, useId, useState } from 'react'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SettingsGroup,
  SettingsRow,
  StatusDot,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useMessages,
  type StatusTone,
} from '@ftai/plugin-sdk/app'
import {
  CommandBox,
  DevicePairing,
  RowFrame,
  useAccount,
  useAddableDevices,
  useServerSetupSession,
  type ConnectedDevice,
  type ConnectedDeviceIssue,
  type ConnectedDevices,
} from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconAlertTriangle,
  IconChevronRight,
  IconDots,
  IconFolderPlus,
  IconMessagePlus,
  IconRefresh,
  IconServer,
  IconShare2,
  IconTrash,
} from '@tabler/icons-react'
import { DeviceDetailHoverCard, RetryNotice, StatusLabel, systemIcon, systemLabel, TimeDetail, type DetailRow } from './device-parts.tsx'
import { friendlyName } from './device-name.ts'
import { deviceOf, textOf, type PeerSharing } from './peer-sharing.ts'
import { usePeerSharing } from './PeerSharing.tsx'
import type { RemoteControlRuntime } from './runtime.ts'
import { sinceLabel } from './time.ts'

/**
 * 「我控制的设备」标签：由本机接入并操控的电脑与 Linux 服务器。有设备时是一张列表，接入新设备的两个按钮在标签行右侧
 * （{@link ConnectActions}）；一台都没有时换成两步引导（{@link ConnectGuide}），两处不同时出现。
 */

interface TabProps {
  runtime: RemoteControlRuntime
  scope: MessageScope
  connected: ConnectedDevices
}

/** 同账号下此刻在线、还没接入的设备有几台；没读到或读不出来时为 0，不提示。 */
function useOnlineAddable() {
  const { devices } = useAddableDevices()
  return devices?.filter((device) => device.online).length ?? 0
}

/** 标签行右侧的操作。向导进行中时「接入 Linux 服务器」就是回到那一轮，换成「继续配置服务器」。 */
export function ConnectActions(props: TabProps) {
  const { scope, connected } = props
  const { t } = useMessages(scope)
  const account = useAccount()
  // 空列表由引导卡给入口；读不出来时不当作没有，入口照常
  if (connected.devices.length === 0 && !connected.loadFailed) return null
  if (!account.user) return <Button onClick={() => account.signIn()}>{t('signIn')}</Button>
  return <ConnectButtons {...props} />
}

function ConnectButtons({ runtime, scope, connected }: TabProps) {
  const { t, n } = useMessages(scope)
  const serverSetup = useServerSetupSession()
  const online = useOnlineAddable()
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant={connected.canAddServer ? 'outline' : 'default'} onClick={() => runtime.setPageView('add')}>
        {t('connected.addAccountDevice')}
        {online > 0 && (
          <Badge>
            <span aria-hidden="true">{n(online)}</span>
            <span className="sr-only">{t('connected.addableOnline', { count: n(online) }, online)}</span>
          </Badge>
        )}
      </Button>
      {connected.canAddServer && (
        <Button onClick={() => runtime.setPageView('addServer')}>
          <IconServer aria-hidden="true" />
          {t(serverSetup.active ? 'center.resumeServerSetup' : 'connected.addServer')}
        </Button>
      )}
    </div>
  )
}

export function ControlledDevices(props: TabProps & { sharing: PeerSharing }) {
  const { scope, connected, sharing } = props
  const { t } = useMessages(scope)
  const account = useAccount()
  if (connected.loadFailed) {
    return (
      <SettingsGroup>
        <RetryNotice message={t('connected.loadFailed')} retryLabel={t('retry')} onRetry={() => connected.reload()} />
      </SettingsGroup>
    )
  }
  if (connected.devices.length > 0) {
    return (
      <SettingsGroup>
        {connected.devices.map((device) => (
          <RemoteDeviceRow
            key={device.id}
            device={device}
            sharing={sharing}
            scope={scope}
            onOpenChat={() => connected.openChat(device.id)}
            onNewChat={() => connected.newChat(device.id)}
            onAddProject={() => connected.openProject(device.id)}
            onRetry={() => connected.retry(device.id)}
            onRemove={() => connected.remove(device.id)}
          />
        ))}
      </SettingsGroup>
    )
  }
  if (!account.user) {
    return (
      <SettingsGroup>
        <SettingsRow title={t('signInFirst')} action={<Button onClick={() => account.signIn()}>{t('signIn')}</Button>} />
      </SettingsGroup>
    )
  }
  return <ConnectGuide {...props} />
}

/** 一台都没接入时的引导：两种接入方式各一行，写明各自适合什么情况。 */
function ConnectGuide({ runtime, scope, connected }: TabProps) {
  const { t, n } = useMessages(scope)
  const serverSetup = useServerSetupSession()
  const online = useOnlineAddable()
  return (
    <SettingsGroup title={t('connected.emptyTitle')} description={t('connected.emptyDescription')}>
      {connected.canAddServer && (
        <SettingsRow
          title={t('connected.addServer')}
          description={t('connected.addServerDescription')}
          action={
            <Button onClick={() => runtime.setPageView('addServer')}>
              {t(serverSetup.active ? 'center.resumeServerSetup' : 'connected.addServerAction')}
            </Button>
          }
        />
      )}
      <SettingsRow
        title={t('connected.discover')}
        titleSuffix={online > 0 ? <Badge tone="info">{t('connected.addableOnline', { count: n(online) }, online)}</Badge> : undefined}
        description={t('connected.discoverDescription')}
        action={
          <Button variant={connected.canAddServer ? 'outline' : 'default'} onClick={() => runtime.setPageView('add')}>
            {t('connected.discoverAction')}
          </Button>
        }
      />
    </SettingsGroup>
  )
}

/** 远程设备的状态：徽标与行尾状态点共用；failed 的原因直接写在设备名下面，行尾不再重复。 */
const REMOTE_STATUS = {
  ready: { tone: 'success', label: 'connected.online' },
  connecting: { tone: 'neutral', label: 'connected.connecting' },
  pairing: { tone: 'warning', label: 'connected.pairing' },
  failed: { tone: 'warning', label: 'connected.disconnected' },
} satisfies Record<ConnectedDevice['status']['kind'], { tone: StatusTone; label: string }>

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

function RemoteDeviceRow({
  device,
  sharing,
  scope,
  onOpenChat,
  onNewChat,
  onAddProject,
  onRetry,
  onRemove,
}: {
  device: ConnectedDevice
  sharing: PeerSharing
  scope: MessageScope
  onOpenChat(): void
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

  // 没连上时不能对话：失败的重连，等配对的重新发起、换一个验证码；正在连接的等它连上
  const primary = status.kind === 'failed' || status.kind === 'pairing'
    ? { label: 'connected.reconnect', run: onRetry }
    : { label: 'connected.openChat', run: onOpenChat }

  // 失败原因与自动重连倒计时直接露出，便于排障，不隐藏进 HoverCard
  const failure = status.kind === 'failed' && (
    <div className={`mt-0.5 flex items-start gap-1.5 text-xs ${status.retrying ? 'text-muted-foreground' : 'text-warning'}`}>
      <IconAlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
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
            <Button variant="outline" disabled={status.kind === 'connecting'} onClick={primary.run}>
              {t(primary.label)}
            </Button>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('connected.newChatLabel', { device: name })}
                  disabled={status.kind !== 'ready'}
                  onClick={onNewChat}
                >
                  <IconMessagePlus aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t('connected.newChat')}</TooltipContent>
            </Tooltip>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={t('connected.moreActions')}>
                  <IconDots aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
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

      {/* 等待被控端确认时直接内联展示验证码与确认办法，不再弹出全局遮罩 */}
      {status.kind === 'pairing' && (
        <div role="status" className="px-4 pb-3" data-device-pairing-code={device.id}>
          <DevicePairing
            device={{ name, os: device.os, unattended: device.unattended, appVersion: device.appVersion }}
            code={status.code}
            expiresAt={status.expiresAt}
          />
        </div>
      )}
      {device.issues.length > 0 && <DeviceIssues issues={device.issues} scope={scope} />}
    </div>
  )
}

/**
 * 服务器上要处理的问题：不影响对话，平时只占一行，展开才给说明与修复命令。只有一项时这一行就是它的标题；有几项时先说几项，
 * 展开后各写各的。
 */
function DeviceIssues({ issues, scope }: { issues: readonly ConnectedDeviceIssue[]; scope: MessageScope }) {
  const { t, n } = useMessages(scope)
  const [open, setOpen] = useState(false)
  const content = useId()
  const only = issues.length === 1 ? issues[0] : undefined
  return (
    <div className="pr-4 pb-3 pl-11 text-xs" data-device-issues>
      <button
        type="button"
        className="focus-ring flex max-w-full items-center gap-1.5 rounded-md text-left text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        aria-controls={content}
        onClick={() => setOpen(!open)}
      >
        <IconAlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
        <span className="min-w-0">{only ? t(`issues.${only.kind}.title`) : t('issues.summary', { count: n(issues.length) }, issues.length)}</span>
        <IconChevronRight className={`size-3.5 shrink-0 ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <ul id={content} className="mt-2 space-y-3">
          {issues.map(({ kind, command }) => (
            <li key={kind} className="space-y-2" data-device-issue={kind}>
              <div>
                {!only && <p className="font-medium text-foreground">{t(`issues.${kind}.title`)}</p>}
                <p className="text-muted-foreground">{t(`issues.${kind}.description`)}</p>
              </div>
              {command !== null && <CommandBox command={command} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

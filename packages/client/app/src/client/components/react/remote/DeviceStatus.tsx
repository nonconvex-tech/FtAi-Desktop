import { IconDeviceDesktop, IconServer } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSecondsLeft } from '@/composables/react/useSecondsLeft'
import { deviceError, deviceErrorKey, deviceHealth, formatPairingCode, pairingCommand, pairingMethod, type DeviceHealth } from '@/lib/remote-device-status'
import { cn } from '@/lib/utils'
import type { RemoteDeviceState } from '@/services/remote-devices.service'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import { Button } from '../ui/Button'
import { CopyButton } from '../ui/DetailList'
import { Spinner } from '../ui/Spinner'
import { StatusDot, type StatusDotTone } from '../ui/StatusDot'
import { PairingCountdown, pairingTarget } from './DevicePairing'

/**
 * 远程设备连接状态的共用小件。侧栏的设备组、会话行的设备标签、顶栏与
 * 远程会话输入框上方的状态行都用这里的写法，状态的说法与出路只在这里画一次。说法与是否自动重连来自
 * lib/remote-device-status.ts 的错误码表。
 */

const DOT_TONE: Record<DeviceHealth, StatusDotTone> = {
  ready: 'success',
  connecting: 'warning',
  pairing: 'warning',
  offline: 'neutral'
}

/** 状态的一句话（状态点的读屏文字与 tooltip）。 */
export function deviceHealthKey(health: DeviceHealth) {
  return `sidebar.remoteDevices.health.${health}`
}

/**
 * 状态点：颜色只是辅助，读屏读的是 label。外层已经用 aria-label 说了状态时传 `decorative`，免得读两遍。
 */
export function DeviceStatusDot({ status, className, decorative = false }: { status: RemoteDeviceState['status']; className?: string; decorative?: boolean }) {
  const { t } = useCoreMessages()
  const health = deviceHealth(status)
  return <StatusDot tone={DOT_TONE[health]} label={decorative ? undefined : t(deviceHealthKey(health))} className={className} />
}

/** 设备的图标：Linux 与以后台服务运行的没有界面，画成服务器；其余与本机一样是电脑。 */
export function DeviceIcon({ device, className }: { device?: RemoteDeviceState; className?: string }) {
  const Icon = device && (device.os === 'linux' || device.hostInfo?.unattended) ? IconServer : IconDeviceDesktop
  return <Icon className={className} aria-hidden />
}

/** 离下一次自动重连还有几秒，至少说 1 秒；没在退避时为 undefined。 */
function useRetryCountdown(status: RemoteDeviceState['status']) {
  const seconds = useSecondsLeft(status.kind === 'failed' && status.retrying ? status.retryAt : undefined)
  return seconds === undefined ? undefined : Math.max(1, seconds)
}

/** 侧栏设备组里的说明；有桌面端的比对话框里的短，不重复「允许」。 */
const STATUS_HINT = {
  screen: 'sidebar.remoteDevices.pairing',
  command: 'sidebar.remoteDevices.pairingTerminal',
  legacyCommand: 'sidebar.remoteDevices.pairingTerminalLegacy'
}

/** 等配对时的一行（`compact`）或几行：验证码、剩余时间与怎么确认，在终端里确认的给命令。大块的展示见 DevicePairing.tsx。 */
function PairingStatus({ device, name, code, expiresAt, compact }: { device: RemoteDeviceState; name: string; code: string; expiresAt: number; compact: boolean }) {
  const { t } = useCoreMessages()
  const method = pairingMethod(pairingTarget(device, name)),
    command = pairingCommand(method, code)
  const digits = <span className="shrink-0 font-mono tabular-nums tracking-wider text-foreground">{formatPairingCode(code)}</span>
  const line = command && (
    <span className="flex min-w-0 shrink-0 items-center gap-1">
      <code className="font-mono text-foreground text-selectable">{command}</code>
      {/* 换了命令就是另一条，「已复制」不沿用 */}
      <CopyButton key={command} text={command} />
    </span>
  )
  if (compact)
    return (
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate">{t(command ? 'sidebar.remoteDevices.pairingTerminalShort' : 'sidebar.remoteDevices.pairingShort', { device: name })}</span>
        {line || digits}
        {/* 旧命令里没有验证码，另外写出来 */}
        {method === 'legacyCommand' && (
          <span className="flex shrink-0 items-center gap-1">
            {t('sidebar.remoteDevices.pairingCode')}
            {digits}
          </span>
        )}
        <PairingCountdown expiresAt={expiresAt} />
      </span>
    )
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span>{t(STATUS_HINT[method], { device: name })}</span>
      <span className="flex flex-wrap items-baseline gap-x-3 text-base">
        {digits}
        <PairingCountdown expiresAt={expiresAt} />
      </span>
      {line}
      {method === 'legacyCommand' && <span>{t('sidebar.remoteDevices.pairingUpgrade')}</span>}
    </span>
  )
}

/**
 * 没连上时的说明与出路：连接中转圈；等配对给验证码；失败时说原因，再按错误码表给主操作。自动重连的显示倒计时与
 * 「立即重试」；停下的按原因给「重试」「移除这台设备」「去登录」「核对身份」。已连接时什么也不画。
 *
 * 外层的排版（行距、对齐、字号）由调用方给，这里只出内容，侧栏的说明行与输入框上方的状态行共用。
 */
export function DeviceProblem({
  app,
  shell,
  device,
  name,
  compact = false
}: {
  app: ReactApplication
  /** 没有外壳时（独立窗口）不给「移除这台设备」，只给重试。 */
  shell?: ReactShell
  device: RemoteDeviceState
  name: string
  /** 状态行只有一行高：配对码与说明放在同一行。 */
  compact?: boolean
}) {
  const { t, n } = useCoreMessages()
  const status = device.status
  const seconds = useRetryCountdown(status)
  if (status.kind === 'ready') return null
  if (status.kind === 'connecting')
    return (
      <span className="flex min-w-0 items-center gap-2">
        <Spinner />
        <span className="min-w-0 truncate">{t(status.after ? 'sidebar.remoteDevices.reconnecting' : 'sidebar.remoteDevices.connecting')}</span>
      </span>
    )
  if (status.kind === 'pairing') return <PairingStatus device={device} name={name} code={status.code} expiresAt={status.expiresAt} compact={compact} />
  const rule = deviceError(status.code),
    reason = t(deviceErrorKey(status.code, { os: device.os, unattended: device.hostInfo?.unattended }))
  const retry = () => app.remoteDevices?.retry(device.serverId)
  // 出路按错误码表决定；无法执行的出路（无外壳、未接个人设置）回落为「重试」
  const actions: Array<{ label: string; run: () => void }> = status.retrying
    ? [{ label: t('sidebar.remoteDevices.retryNow'), run: retry }]
    : rule.action === 'remove' && shell
      ? [
          { label: t('sidebar.remoteDevices.remove'), run: () => shell.sidebar.removeDevice(device.serverId) },
          { label: t('sidebar.remoteDevices.retry'), run: retry }
        ]
      : rule.action === 'verify' && shell
        ? [{ label: t('sidebar.remoteDevices.verify.open'), run: () => shell.sidebar.openPairing(device.serverId) }]
        : rule.action === 'signIn' && app.personalSettings
          ? [{ label: t('sidebar.remoteDevices.signIn'), run: () => void app.personalSettings?.startLogin() }]
          : [{ label: t('sidebar.remoteDevices.retry'), run: retry }]
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2">
      <span className={cn('min-w-0', compact && 'truncate')} title={compact ? reason : undefined}>{reason}</span>
      {status.retrying && seconds !== undefined && (
        <span className="shrink-0 text-tertiary">{t('sidebar.remoteDevices.retryIn', { seconds: n(seconds) }, seconds)}</span>
      )}
      {/* 出路是次级按钮，不是夹在说明里的小链接：一眼认得出能点 */}
      {actions.map(({ label, run }) => (
        <Button key={label} variant="outline" size="xs" className="shrink-0" onClick={run}>
          {label}
        </Button>
      ))}
    </span>
  )
}

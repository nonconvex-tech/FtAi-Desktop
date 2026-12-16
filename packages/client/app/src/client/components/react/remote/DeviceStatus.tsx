import { useEffect, useState } from 'react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { deviceError, deviceErrorKey, deviceHealth, formatPairingCode, type DeviceHealth } from '@/lib/remote-device-status'
import { cn } from '@/lib/utils'
import type { RemoteDeviceState } from '@/services/remote-devices.service'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import { Button } from '../ui/Button'
import { Spinner } from '../ui/Spinner'
import { StatusDot, type StatusDotTone } from '../ui/StatusDot'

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

/** 离下一次自动重连还有几秒；没在退避时为 undefined。每秒重渲染一次。 */
function useRetryCountdown(status: RemoteDeviceState['status']) {
  const retryAt = status.kind === 'failed' && status.retrying ? status.retryAt : undefined
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (retryAt === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [retryAt])
  return retryAt === undefined ? undefined : Math.max(1, Math.ceil((retryAt - now) / 1000))
}

/**
 * 没连上时的说明与出路：连接中转圈；等配对给验证码；失败时说原因，再按错误码表给主操作。自动重连的显示倒计时与
 * 「立即重试」；停下的按原因给「重试」「移除这台设备」「去登录」。已连接时什么也不画。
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
  if (status.kind === 'pairing')
    return compact ? (
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate">{t('sidebar.remoteDevices.pairingShort', { device: name })}</span>
        <span className="shrink-0 font-mono tabular-nums tracking-wider text-foreground">{formatPairingCode(status.code)}</span>
      </span>
    ) : (
      <span className="block">
        <span className="block">{t('sidebar.remoteDevices.pairing', { device: name })}</span>
        <span className="mt-1 block font-mono text-base tabular-nums tracking-wider text-foreground">{formatPairingCode(status.code)}</span>
      </span>
    )
  const rule = deviceError(status.code)
  const retry = () => app.remoteDevices?.retry(device.serverId)
  // 出路按错误码表决定；无法执行的出路（无外壳、未接个人设置）回落为「重试」
  const actions: Array<{ label: string; run: () => void }> = status.retrying
    ? [{ label: t('sidebar.remoteDevices.retryNow'), run: retry }]
    : rule.action === 'remove' && shell
      ? [
          { label: t('sidebar.remoteDevices.remove'), run: () => shell.sidebar.removeDevice(device.serverId) },
          { label: t('sidebar.remoteDevices.retry'), run: retry }
        ]
      : rule.action === 'signIn' && app.personalSettings
        ? [{ label: t('sidebar.remoteDevices.signIn'), run: () => void app.personalSettings?.startLogin() }]
        : [{ label: t('sidebar.remoteDevices.retry'), run: retry }]
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2">
      <span className={cn('min-w-0', compact && 'truncate')}>{t(deviceErrorKey(status.code))}</span>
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

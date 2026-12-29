import { useEffect, useRef, useState } from 'react'
import { IconCheck, IconCopy } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSecondsLeft } from '@/composables/react/useSecondsLeft'
import { formatPairingCode, pairingCommand, pairingMethod, type PairingMethod, type PairingTarget } from '@/lib/remote-device-status'
import { cn } from '@/lib/utils'
import type { RemoteDeviceState } from '@/services/remote-devices.service'
import { Button } from '../ui/Button'
import { Notice } from '../ui/Notice'

/**
 * 等对方确认配对时给用户看的内容。设备页、侧栏的配对对话框与接入服务器的向导用 {@link DevicePairing}，侧栏设备组与远程会话的
 * 状态行地方小，在 DeviceStatus.tsx 里另排。两处都按 `pairingMethod` 分流：Linux 与后台服务没有界面，给在终端里运行的命令；
 * 有桌面端的才说「允许」。
 */

/** 一台远程设备的显示名，与判断怎么确认配对要看的几项。 */
export function pairingTarget(device: RemoteDeviceState, name: string) {
  return { name, os: device.os, unattended: device.hostInfo?.unattended, appVersion: device.appVersion }
}

/** 剩余不足这么多秒时用警示色，与被控端的确认框一致。 */
const URGENT_SECONDS = 10

/** 要用户在服务器上运行的一条命令，带复制按钮；经内部 SDK 也给设备页用。复制失败要说出来：否则用户以为复制好了，粘过去的是剪贴板里原来的东西。 */
export function CommandBox({ command }: { command: string }) {
  const { content } = useApplication(),
    { t } = useCoreMessages()
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle'),
    timer = useRef<ReturnType<typeof setTimeout>>(),
    // 此刻显示的命令；卸载后为 null
    shown = useRef<string | null>(null)
  // 换了命令（新的验证码、另一种接入方式）：上一条的「已复制」不算数
  useEffect(() => {
    shown.current = command
    setCopied('idle')
    return () => {
      shown.current = null
      clearTimeout(timer.current)
    }
  }, [command])
  const copy = async () => {
    clearTimeout(timer.current)
    const result = await content.copy(command).then(() => 'copied' as const, () => 'failed' as const)
    // 复制完成前命令已经换了
    if (shown.current !== command) return
    setCopied(result)
    if (result === 'copied') timer.current = setTimeout(() => setCopied('idle'), 1500)
  }
  return (
    <>
      <div className="flex items-center gap-2.5 rounded-lg border bg-(--code-block-bg) py-2 pr-2 pl-4">
        <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground text-selectable">{command}</code>
        <Button variant="outline" size="sm" className="shrink-0" onClick={() => void copy()}>
          {copied === 'copied' ? <IconCheck /> : <IconCopy />}
          {t(copied === 'copied' ? 'common.copied' : 'common.copy')}
        </Button>
      </div>
      <span role="status" className="sr-only">{copied === 'copied' ? t('common.copied') : ''}</span>
      {copied === 'failed' && <Notice tone="danger" title={t('sidebar.remoteDevices.server.copyFailed')} />}
    </>
  )
}

/** 验证码还剩几秒。外层多半是读屏的播报区，这里关掉播报，免得每秒念一遍。 */
export function PairingCountdown({ expiresAt }: { expiresAt: number }) {
  const { t, n } = useCoreMessages(),
    seconds = useSecondsLeft(expiresAt)
  return (
    <span aria-live="off" className={cn('shrink-0 tabular-nums', seconds <= URGENT_SECONDS && 'font-medium text-warning')} data-pairing-expires>
      {t('sidebar.remoteDevices.pairingExpiresIn', { seconds: n(seconds) }, seconds)}
    </span>
  )
}

const HINT: Record<PairingMethod, string> = {
  screen: 'sidebar.remoteDevices.pairingDescription',
  command: 'sidebar.remoteDevices.pairingTerminal',
  legacyCommand: 'sidebar.remoteDevices.pairingTerminalLegacy'
}

/** 怎么确认这台设备的配对；放进 {@link DevicePairing} 之外的标题或说明里时用。 */
export function usePairingHint(device: PairingTarget & { name: string }) {
  const { t } = useCoreMessages()
  return t(HINT[pairingMethod(device)], { device: device.name })
}

export function DevicePairing({
  device,
  code,
  expiresAt,
  hint = true
}: {
  device: PairingTarget & { name: string }
  code: string
  expiresAt: number
  /** 说明已经写在别处（对话框的描述）时传 false。 */
  hint?: boolean
}) {
  const { t } = useCoreMessages()
  const text = usePairingHint(device),
    method = pairingMethod(device),
    command = pairingCommand(method, code)
  return (
    <div className="flex min-w-0 flex-col gap-2 text-xs text-muted-foreground">
      {hint && <p>{text}</p>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="font-mono text-2xl font-semibold whitespace-nowrap tabular-nums tracking-widest text-foreground text-selectable">
          {formatPairingCode(code)}
        </span>
        <PairingCountdown expiresAt={expiresAt} />
      </div>
      {command && <CommandBox command={command} />}
      {method === 'legacyCommand' && <p>{t('sidebar.remoteDevices.pairingUpgrade')}</p>}
    </div>
  )
}

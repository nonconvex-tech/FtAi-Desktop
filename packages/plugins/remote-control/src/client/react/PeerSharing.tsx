import { useEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Notice,
  SettingsRow,
  Spinner,
  SurfaceCard,
  Switch,
  cn,
  useMessages,
} from '@ftai/plugin-sdk/app'
import { RowFrame, useConnectedDevices } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { IconShare2 } from '@tabler/icons-react'
import type { RemotePeerCall, RemotePeerCallStatus, RemotePeerDevice, RemotePeerTools } from '../host-types.ts'
import { friendlyName } from './device-name.ts'
import { deviceOf, textOf, type PeerSharing, type PeerSharingSnapshot } from './peer-sharing.ts'
import { sinceLabel } from './time.ts'

export function usePeerSharing(sharing: PeerSharing) {
  return useSyncExternalStore(sharing.subscribe, sharing.getSnapshot)
}

const CALL_STATUS = {
  running: 'sharing.status.running',
  succeeded: 'sharing.status.succeeded',
  failed: 'sharing.status.failed',
  cancelled: 'sharing.status.cancelled',
  denied: 'sharing.status.denied',
} satisfies Record<RemotePeerCallStatus, string>

/** 现在打不开共享的原因；能打开时为 null。 */
function blockedKey(device: RemotePeerDevice) {
  if (!device.connected) return 'sharing.offline'
  return device.supported ? null : 'sharing.unsupported'
}

function CallRow({ call, scope }: { call: RemotePeerCall, scope: MessageScope }) {
  const messages = useMessages(scope)
  const { t } = messages
  const since = sinceLabel(messages, call.startedAt)
  return (
    <RowFrame data-peer-call={call.status}>
      <div className="min-w-0">
        <div className="truncate text-sm">
          {t('sharing.call', { capability: textOf(call.label, messages.locale()), tool: textOf(call.title, messages.locale()) })}
        </div>
        {call.summary && <div className="mt-0.5 truncate text-xs text-muted-foreground" title={call.summary}>{call.summary}</div>}
      </div>
      <div className="flex shrink-0 flex-col items-end text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          {call.status === 'running' && <Spinner />}
          {t(CALL_STATUS[call.status])}
        </span>
        <span className="mt-0.5" title={since.full}>{since.text}</span>
      </div>
    </RowFrame>
  )
}

function SharingDialog({ sharing, tools, serverId, saving, failed, name, scope }: {
  sharing: PeerSharing
  tools: RemotePeerTools
  serverId: string
  name: string
  scope: MessageScope
} & Pick<PeerSharingSnapshot, 'saving' | 'failed'>) {
  const { t, locale } = useMessages(scope)
  const device = deviceOf(tools, serverId)
  const blocked = blockedKey(device)
  const calls = tools.calls.filter((call) => call.serverId === serverId)
  return (
    <Dialog open onOpenChange={(open) => { if (!open) sharing.close() }}>
      <DialogContent size="lg" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t('sharing.title', { device: name })}</DialogTitle>
          <DialogDescription>{t('sharing.description', { device: name })}</DialogDescription>
        </DialogHeader>
        {failed && <Notice tone="danger" title={t('sharing.failed')} />}
        {device.identityChanged && <Notice tone="warning" title={t('sharing.identityChanged')}>{t('sharing.identityChangedHint', { device: name })}</Notice>}
        {blocked && <Notice tone="info" title={t(blocked, { device: name })} />}
        <SurfaceCard as="div" variant="inset">
          {tools.capabilities.map((capability) => {
            const label = textOf(capability.label, locale())
            const shared = device.shared.includes(capability.id)
            return (
              <SettingsRow
                key={capability.id}
                title={label}
                {...(capability.available ? {} : { description: t(shared ? 'sharing.pausedHint' : 'sharing.unavailableHint', { capability: label }) })}
                action={
                  <Switch
                    aria-label={t('sharing.toggle', { capability: label })}
                    checked={shared}
                    // 关掉随时可以；打开要对方正连着，记下的才是它此刻的身份
                    disabled={saving !== null || (!shared && (blocked !== null || !capability.available))}
                    onCheckedChange={(enabled) => void sharing.setShare(capability.id, enabled)}
                  />
                }
              />
            )
          })}
        </SurfaceCard>
        <p className="text-xs leading-5 text-muted-foreground">{t('sharing.dataHint', { device: name })}</p>
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{t('sharing.calls')}</h3>
          {calls.length === 0
            ? <p className="text-xs text-muted-foreground">{t('sharing.noCalls')}</p>
            : (
                <SurfaceCard as="div" variant="inset" className="max-h-[min(36vh,18rem)]">
                  {calls.map((call) => <CallRow key={call.id} call={call} scope={scope} />)}
                </SurfaceCard>
              )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** 停留与离场的时长，同应用的纯提示。 */
const TOAST_MS = 2400
const TOAST_LEAVE_MS = 150

function CallToast({ text, onDone }: { text: string, onDone(): void }) {
  const [leaving, setLeaving] = useState(false)
  useEffect(() => {
    // 离场以定时器为准：系统关掉动画时也照样撤下
    const timer = window.setTimeout(leaving ? onDone : () => setLeaving(true), leaving ? TOAST_LEAVE_MS : TOAST_MS)
    return () => window.clearTimeout(timer)
  }, [leaving])
  return (
    <div
      data-peer-call-toast
      className={cn(
        'flex max-w-96 items-center gap-2 rounded-lg border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-popover motion-reduce:animate-none!',
        leaving ? 'animate-out fade-out-0 fill-mode-forwards duration-150 ease-in' : 'animate-in fade-in-0 slide-in-from-top-2 duration-150 ease-out',
      )}
    >
      <IconShare2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 break-words">{text}</span>
    </div>
  )
}

/**
 * 全局浮层：共享设置的弹窗，与有设备使用本机能力时的提示（用户在哪一页都要看得到）。
 *
 * 提示不走应用的 `showNotice`：那里同时只有一条，会顶掉带「撤销」等操作的提示。它画在窗口右上、工具栏下面，与应用居中的提示
 * 错开；不接收指针，下面照样能点。
 */
export function createPeerSharingOverlay(sharing: PeerSharing, scope: MessageScope) {
  return function PeerSharingOverlay() {
    const { t, locale } = useMessages(scope)
    const { tools, serverId, saving, failed } = usePeerSharing(sharing)
    const { devices } = useConnectedDevices()
    const [calls, setCalls] = useState<readonly RemotePeerCall[]>([])
    const nameOf = (id: string) => friendlyName(devices.find((device) => device.id === id)?.name ?? '', t('pairing.unnamedDevice'))
    useEffect(() => sharing.onCall((call) => setCalls((all) => [...all, call])), [])
    return (
      <>
        {calls.length > 0 && createPortal(
          // z-[120] 同应用的提示：开着弹窗时也看得到
          <div role="status" aria-live="polite" className="pointer-events-none fixed right-4 top-14 z-[120] flex flex-col items-end gap-2">
            {calls.map((call) => (
              <CallToast
                key={call.id}
                text={t('sharing.callNotice', { device: nameOf(call.serverId), capability: textOf(call.label, locale()) })}
                onDone={() => setCalls((all) => all.filter((other) => other.id !== call.id))}
              />
            ))}
          </div>,
          document.body,
        )}
        {serverId !== null && tools && (
          <SharingDialog key={serverId} sharing={sharing} tools={tools} serverId={serverId} saving={saving} failed={failed} name={nameOf(serverId)} scope={scope} />
        )}
      </>
    )
  }
}

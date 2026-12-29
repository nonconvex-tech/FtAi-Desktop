import { useMemo, useState } from 'react'
import {
  Badge,
  Button,
  SettingsGroup,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useMessages,
  useShellNotice,
} from '@ftai/plugin-sdk/app'
import { RowFrame, useAddableDevices, type AddableDevice } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { IconChevronDown, IconChevronUp, IconRefresh, IconTrash } from '@tabler/icons-react'
import { ConfirmDialog } from './ConfirmDialog.tsx'
import { DeviceDetailHoverCard, RetryNotice, StatusLabel, systemIcon, systemLabel, TimeDetail, type DetailRow } from './device-parts.tsx'
import { friendlyName } from './device-name.ts'
import { sinceLabel } from './time.ts'

/**
 * 「接入同账号设备」子页：同账号下还没接入的设备，在线的在前、离线的收成一组。主行只有设备名、在线状态与操作；
 * 系统、架构、版本与上次在线时间在悬停详情里。
 */
export function AccountDevices({ scope, onAdded }: { scope: MessageScope; onAdded(): void }) {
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
                onAdded()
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
        title={t('addPage.accountDevicesTitle')}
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

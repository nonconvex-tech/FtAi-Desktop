import { useState } from 'react'
import { IconPlus } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { deviceDisplayName } from '@/composables/react/useRemoteDevice'
import { useRemoteDevicesState } from '@/composables/react/useSessionStates'
import { useShell } from '@/composables/react/useShell'
import { deviceHealth } from '@/lib/remote-device-status'
import type { RemoteDeviceState } from '@/services/remote-devices.service'
import { resolveDevice } from '@/stores/react/device-chats'
import { DeviceIcon, DeviceStatusDot, deviceHealthKey } from '../remote/DeviceStatus'
import { Button } from '../ui/Button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../ui/DropdownMenu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/** 本机在单选组里的值；远程设备用 serverId，不会是空串。 */
const LOCAL = ''

/**
 * 新对话在哪台设备上运行。排在项目选择器左边，项目列表按这里选的设备列；只有接入过远程设备才出现，单机用户看不到。
 * 没连上的设备选了也发不出去，点它是去处理（配对、重连），不换过去。
 */
export function DevicePicker({ sessionId, device }: { sessionId: string; device: string | undefined }) {
  const app = useApplication(),
    shell = useShell(),
    { t } = useCoreMessages(),
    [menuOpen, setMenuOpen] = useState(false),
    [tipOpen, setTipOpen] = useState(false)
  const devices = useRemoteDevicesState(app, (state) => state.devices)
  if (!devices.length) return null
  const nameOf = (item: RemoteDeviceState) => deviceDisplayName(item, devices, t)
  const current = devices.find((item) => item.serverId === device),
    name = device === undefined ? t('sidebar.thisComputer') : current ? nameOf(current) : t('sidebar.remoteDevices.unnamed'),
    label = t('sidebar.devicePicker.current', { device: name })
  const choose = (value: string) => {
    const target = devices.find((item) => item.serverId === value)
    if (target && target.status.kind !== 'ready') resolveDevice(shell, target)
    else app.workspace.setPendingDevice(sessionId, target?.serverId)
  }
  return (
    <DropdownMenu open={menuOpen} onOpenChange={(open) => { setMenuOpen(open); if (open) setTipOpen(false) }}>
      <Tooltip open={tipOpen && !menuOpen} onOpenChange={setTipOpen}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="max-w-56 shrink-0"
              aria-label={current ? `${label} · ${t(deviceHealthKey(deviceHealth(current.status)))}` : label}
              data-device-picker
            >
              <DeviceIcon device={current} />
              <span className="min-w-0 truncate">{name}</span>
              {current && <DeviceStatusDot status={current.status} decorative />}
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{t('sidebar.devicePicker.tooltip')}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-72">
        <DropdownMenuLabel>{t('sidebar.devicePicker.label')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={device ?? LOCAL} onValueChange={choose}>
          <DropdownMenuRadioItem value={LOCAL}>
            <DeviceIcon />
            {t('sidebar.thisComputer')}
          </DropdownMenuRadioItem>
          {devices.map((item) => <DeviceItem key={item.serverId} device={item} name={nameOf(item)} />)}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={shell.sidebar.openAddDevice}>
          <IconPlus />
          {t('sidebar.devicePicker.add')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** 一台远程设备。没连上的灰显并写明状态，提示里说点了去哪处理；正在连接的没有要用户做的事，等它连上。 */
function DeviceItem({ device, name }: { device: RemoteDeviceState; name: string }) {
  const { t } = useCoreMessages()
  const health = deviceHealth(device.status),
    ready = health === 'ready'
  const item = (
    <DropdownMenuRadioItem value={device.serverId} disabled={health === 'connecting'}>
      <DeviceIcon device={device} />
      <span className={ready ? 'min-w-0 truncate' : 'min-w-0 truncate text-muted-foreground'}>{name}</span>
      <DeviceStatusDot status={device.status} decorative={!ready} />
      {!ready && <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">{t(deviceHealthKey(health))}</span>}
    </DropdownMenuRadioItem>
  )
  if (health !== 'offline' && health !== 'pairing') return item
  return (
    <Tooltip>
      <TooltipTrigger asChild>{item}</TooltipTrigger>
      <TooltipContent side="right">{t(health === 'pairing' ? 'sidebar.devicePicker.showCode' : 'sidebar.devicePicker.resolve')}</TooltipContent>
    </Tooltip>
  )
}

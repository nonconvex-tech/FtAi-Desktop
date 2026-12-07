import { useMemo, useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import {
  IconAdjustmentsHorizontal,
  IconAlertCircle,
  IconArchive,
  IconBell,
  IconCheck,
  IconDeviceDesktop,
  IconDevices,
  IconLoader2,
  IconPinned,
  IconTrash,
  IconX
} from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName } from '@/composables/react/useRemoteDevice'
import { useApplication } from '@/composables/react/useApplication'
import { NO_REMOTE_DEVICES, useSessionStates } from '@/composables/react/useSessionStates'
import { useShell } from '@/composables/react/useShell'
import { deviceHealth } from '@/lib/remote-device-status'
import { DeviceStatusDot, deviceHealthKey } from '../remote/DeviceStatus'
import type { ReactShell } from '@/stores/react/shell'
import type { Aggregate, SessionStatus, SidebarOrganization } from '@/lib/sidebar-sessions'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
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

/** 侧栏会话列表的小部件：头部「需要处理」开关、分区头组织菜单、行上的状态与设备标、组头聚合、批量栏。 */

const pillBase = 'inline-flex h-4.5 shrink-0 items-center rounded-full px-1.5 text-2xs font-medium leading-4.5'
const pillTone: Record<'question' | 'approval', string> = {
  question: `${pillBase} bg-primary/12 text-primary`,
  approval: `${pillBase} bg-success/12 text-success`
}

function Tip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  )
}

/** 一条会话此刻的状态标，规则同侧栏会话行（没连上的设备上的、空闲的不画）；给一方插件自己的会话列表用。 */
export function SessionStatusMark({ sessionId }: { sessionId: string }) {
  const app = useApplication(), shell = useShell()
  const ids = useMemo(() => [sessionId], [sessionId])
  const state = useSessionStates(app, shell, ids).get(sessionId)
  return state && !state.offline && state.status !== 'idle' ? <StatusMark status={state.status} /> : null
}

/** 会话行的状态标（对齐 Codex：待输入蓝药丸 > 待审批绿药丸 > 出错 > 运行中 > 未读；空闲不画）。 */
export function StatusMark({ status }: { status: SessionStatus }) {
  const { t } = useCoreMessages()
  if (status === 'question' || status === 'approval')
    return <span className={pillTone[status]}>{t(`sidebar.status.${status}`)}</span>
  if (status === 'error')
    return (
      <Tip label={t('sidebar.status.error')}>
        <span className="flex size-4 shrink-0 items-center justify-center">
          <IconAlertCircle className="size-4 text-destructive" aria-label={t('sidebar.status.error')} />
        </span>
      </Tip>
    )
  if (status === 'running')
    return (
      <span className="flex size-4 shrink-0 items-center justify-center">
        <IconLoader2 className="size-4 animate-spin text-muted-foreground" aria-label={t('sidebar.status.running')} />
      </span>
    )
  if (status === 'unread')
    return (
      <Tip label={t('sidebar.unreadReply')}>
        <span className="flex size-4 shrink-0 items-center justify-center">
          <span className="size-2 rounded-full bg-primary" aria-label={t('sidebar.unreadReply')} />
        </span>
      </Tip>
    )
  return null
}

/** 折叠后的组头与项目行聚合标（对齐 Codex）：直接展示组内最高优先级的单个状态（待输入 > 待审批 > 出错 > 运行中 > 未读）。 */
export function AggregateMark({ value }: { value: Aggregate }) {
  const { t } = useCoreMessages()
  if (!value) return null
  if (value === 'question' || value === 'approval')
    return <span className={pillTone[value]}>{t(`sidebar.status.${value}`)}</span>
  if (value === 'error')
    return (
      <span className="flex size-4 shrink-0 items-center justify-center" title={t('sidebar.status.error')}>
        <IconAlertCircle className="size-4 text-destructive" aria-label={t('sidebar.status.error')} />
      </span>
    )
  if (value === 'running')
    return (
      <span className="flex size-4 shrink-0 items-center justify-center">
        <IconLoader2 className="size-3.5 animate-spin text-muted-foreground" aria-label={t('sidebar.status.runningInside')} />
      </span>
    )
  return (
    <span className="flex size-4 shrink-0 items-center justify-center" title={t('sidebar.status.unreadInside')}>
      <span className="size-2 rounded-full bg-primary" aria-label={t('sidebar.status.unreadInside')} />
    </span>
  )
}

/**
 * 设备标：远程设备上的会话或项目离开了它的设备组时，写是哪台设备，并带上它的连接状态点。`device` 是设备的 serverId；
 * 设备撤掉后只剩「未命名设备」与灰点。
 */
export function DeviceTag({ device }: { device: string }) {
  const { t } = useCoreMessages(), app = useApplication()
  const state = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (s) => s.devices.find((d) => d.serverId === device))
  const name = useDeviceName(state)
  const health = deviceHealth(state?.status ?? { kind: 'failed' })
  const label = `${t('sidebar.deviceTag', { device: name })} · ${t(deviceHealthKey(health))}`
  return (
    <span
      className="inline-flex h-4.5 max-w-24 shrink-0 items-center gap-0.5 rounded-sm bg-sidebar-row-fill px-1 text-2xs text-muted-foreground"
      title={label}
      aria-label={label}
      data-device-tag
    >
      {state ? <DeviceStatusDot status={state.status} className="size-1.5" decorative /> : <IconDeviceDesktop className="size-3 shrink-0" aria-hidden />}
      <span className="min-w-0 truncate">{name}</span>
    </span>
  )
}

/**
 * 「打开着」：有控制端（手机或另一台电脑）正开着这个会话，放在状态前。不写是哪台设备，提示里写驱动它的功能名。
 * 图标与导航栏的远程控制按钮同形。
 */
export function DrivenMark({ feature }: { feature: string }) {
  const { t } = useCoreMessages()
  const label = t('sidebar.drivenBy', { feature })
  return (
    <Tip label={label}>
      <span className="flex size-4 shrink-0 items-center justify-center" data-driven-mark>
        <IconDevices className="size-3.5 text-muted-foreground" aria-label={label} />
      </span>
    </Tip>
  )
}

const headerButton = 'window-no-drag icon-button-tertiary rounded-md hover:bg-sidebar-row-fill-strong'

/** 头部的「需要处理」开关：数字是待处理与未读的会话数（运行中不计）。 */
export function AttentionToggle({
  shell,
  count,
  onActivate
}: {
  shell: ReactShell
  count: number
  /** 当侧栏中间被自定义上下文面板占用时，开启「需要处理」同时切回首页会话列表。 */
  onActivate?: () => void
}) {
  const { t, n } = useCoreMessages()
  const on = useStore(shell.sidebar.store, (state) => state.attention)
  const label = count ? t('sidebar.attention.toggleCount', { count: n(count) }) : t('sidebar.attention.toggle')
  return (
    <Tip label={label}>
      <Button
        variant="ghost"
        size="icon-xs"
        className={`${headerButton} ${count ? 'w-auto gap-1 px-1.5' : ''}`}
        aria-label={label}
        aria-pressed={on}
        onClick={() => {
          const turningOn = !shell.sidebar.store.getState().attention
          shell.sidebar.toggleAttention()
          if (turningOn) onActivate?.()
        }}
      >
        <IconBell className="size-4" />
        {count > 0 && <span className="text-xs font-medium tabular-nums">{n(count)}</span>}
      </Button>
    </Tip>
  )
}

/** 分区头的「组织侧边栏」选项菜单（对齐 Codex 分区头选项按钮）：三选一组织方式 + 已归档对话快捷入口；「按设备」只在加过远程设备时出现。 */
export function OrganizeMenu({
  shell,
  hasDevices,
  onViewArchived
}: {
  shell: ReactShell
  hasDevices: boolean
  onViewArchived?: () => void
}) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false)
  const organization = useStore(shell.sidebar.store, (state) => state.organization)
  const shown = organization === 'device' && !hasDevices ? 'project' : organization
  const options: [SidebarOrganization, string][] = [
    ['project', t('sidebar.organize.byProject')],
    ...(hasDevices ? ([['device', t('sidebar.organize.byDevice')]] as [SidebarOrganization, string][]) : []),
    ['list', t('sidebar.organize.oneList')]
  ]
  return (
    <Tip label={t('sidebar.organize.title')}>
      <span className="inline-flex shrink-0">
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-2xs"
              className={`text-muted-foreground hover:bg-sidebar-row-fill-strong hover:text-sidebar-accent-foreground ${open ? 'opacity-100' : 'pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'}`}
              aria-label={t('sidebar.organize.title')}
            >
              <IconAdjustmentsHorizontal className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-44">
            <DropdownMenuLabel>{t('sidebar.organize.title')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={shown}
              onValueChange={(value) => shell.sidebar.setOrganization(value as SidebarOrganization)}
            >
              {options.map(([value, label]) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  {label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {onViewArchived && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onViewArchived}>
                  <IconArchive className="size-4" />
                  {t('sidebar.viewArchived')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </Tip>
  )
}

/** 多选两条及以上时，滚动区下方的批量栏：拆成计数行与操作行，确保 238–288px 侧栏宽度下中英文操作均不溢出。 */
export function BatchBar({ shell, ids, allPinned }: { shell: ReactShell; ids: readonly string[]; allPinned: boolean }) {
  const { t, n } = useCoreMessages(),
    sidebar = shell.sidebar
  return (
    <div data-sidebar-batch className="window-no-drag flex flex-col gap-1 px-3 pt-1" role="toolbar" aria-label={t('sidebar.batch.selected', { count: n(ids.length) })}>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs text-muted-foreground">
          {t('sidebar.batch.selected', { count: n(ids.length) })}
        </span>
        <Tip label={t('sidebar.batch.cancel')}>
          <Button variant="ghost" size="icon-2xs" aria-label={t('sidebar.batch.cancel')} onClick={sidebar.clearSelection}>
            <IconX className="size-3.5" />
          </Button>
        </Tip>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Button variant="ghost" size="2xs" className="gap-1 px-1.5" onClick={() => void sidebar.batchPin(ids)}>
          <IconPinned className="size-3.5" />
          {t(allPinned ? 'sidebar.batch.unpin' : 'sidebar.batch.pin')}
        </Button>
        <Button variant="ghost" size="2xs" className="gap-1 px-1.5" onClick={() => sidebar.batchRead(ids)}>
          <IconCheck className="size-3.5" />
          {t('sidebar.batch.read')}
        </Button>
        <Button variant="ghost" size="2xs" className="gap-1 px-1.5" onClick={() => void sidebar.requestBatchArchive(ids)}>
          <IconArchive className="size-3.5" />
          {t('sidebar.batch.archive')}
        </Button>
        <Button
          variant="ghost"
          size="2xs"
          className="gap-1 px-1.5 text-destructive hover:text-destructive"
          onClick={() => void sidebar.requestBatchDelete(ids)}
        >
          <IconTrash className="size-3.5" />
          {t('sidebar.batch.delete')}
        </Button>
      </div>
    </div>
  )
}

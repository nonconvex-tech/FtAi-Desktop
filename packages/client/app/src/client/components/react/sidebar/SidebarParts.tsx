import { forwardRef, useMemo, type ComponentPropsWithoutRef, type ReactElement, type ReactNode } from 'react'
import { IconAlertCircle, IconDeviceDesktop, IconDevices } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName } from '@/composables/react/useRemoteDevice'
import { useApplication } from '@/composables/react/useApplication'
import { useRemoteDevicesState, useSessionStates } from '@/composables/react/useSessionStates'
import { useShell } from '@/composables/react/useShell'
import { deviceHealth } from '@/lib/remote-device-status'
import type { SessionStatus } from '@/lib/sidebar-sessions'
import { cn } from '@/lib/utils'
import { DeviceStatusDot, deviceHealthKey } from '../remote/DeviceStatus'
import { Badge, type BadgeTone } from '../ui/Badge'
import { Button, type ButtonProps } from '../ui/Button'
import { Spinner } from '../ui/Spinner'
import { StatusDot } from '../ui/StatusDot'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { useSidebarDragging } from './SidebarSortable'

/** 侧栏各处共用的小部件：提示、分区头与行尾的操作按钮、状态标、设备标。 */

export function Tip({ label, side = 'top', children }: { label: string; side?: 'top' | 'bottom'; children: ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * 分区头行尾的图标按钮：平时不显示，悬停分区头或获得键盘焦点时出现（鼠标点过不残留）。
 * 它的菜单开着时（`open`）一直显示，给弹层留住锚点。
 */
export const HeadingButton = forwardRef<HTMLButtonElement, Omit<ButtonProps, 'variant' | 'size'> & { open?: boolean }>(
  function HeadingButton({ open = false, className, ...props }, ref) {
    return (
      <Button
        ref={ref}
        variant="ghost"
        size="icon-xs"
        {...props}
        className={cn(
          'shrink-0',
          !open &&
            'pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100',
          className
        )}
      />
    )
  }
)

/**
 * 叠在行尾的操作：悬停整行或其中的按钮获得键盘焦点时淡入（对齐 Codex），拖拽中不出现。
 * 菜单开着时（`open`）一直显示；收起时也保留几何位置，菜单关闭动画结束前弹层才有参照。
 */
export function RowActions({ open = false, className, ...props }: ComponentPropsWithoutRef<'div'> & { open?: boolean }) {
  const dragging = useSidebarDragging()
  return (
    <div
      data-row-actions=""
      {...props}
      className={cn(
        'absolute right-1 flex items-center',
        dragging
          ? 'pointer-events-none opacity-0'
          : !open &&
              'pointer-events-none opacity-0 group-hover/menu-item:pointer-events-auto group-hover/menu-item:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
        className
      )}
    />
  )
}

/**
 * 侧栏行内次级按钮（项目行「更多」「新对话」，会话行置顶/归档）：按 UI-STYLE-GUIDE 用 rounded-md 圆角方块，
 * hover 底消费 sidebar-row-fill-strong；原生 disabled 不淡化。尺寸由调用方给出。
 */
export const RowButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'>>(
  function RowButton({ className = '', ...props }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        {...props}
        className={`focus-ring flex items-center justify-center rounded-md hover:bg-sidebar-row-fill-strong hover:text-sidebar-accent-foreground ${className}`}
      />
    )
  }
)

const pillTone: Record<'question' | 'approval', BadgeTone> = {
  question: 'info',
  approval: 'success'
}

/** 行上状态标的统一槽位；给了 tip 就带悬浮提示，纯转圈不带。 */
function MarkSlot({ tip, children }: { tip?: string; children: ReactNode }) {
  const slot = <span className="flex size-4 shrink-0 items-center justify-center">{children}</span>
  return tip ? <Tip label={tip}>{slot}</Tip> : slot
}

/** 一条会话此刻的状态标，规则同侧栏会话行（没连上的设备上的、空闲的不画）；给一方插件自己的会话列表用。 */
export function SessionStatusMark({ sessionId }: { sessionId: string }) {
  const app = useApplication(), shell = useShell()
  const ids = useMemo(() => [sessionId], [sessionId])
  const state = useSessionStates(app, shell, ids).get(sessionId)
  return state && !state.offline && state.status !== 'idle' ? <StatusMark status={state.status} /> : null
}

/**
 * 状态标（对齐 Codex：待输入蓝药丸 > 待审批绿药丸 > 出错 > 运行中 > 未读；空闲不画）。
 * `inside` 用在折叠后的分区头与项目行，画的是里面最高优先级的那个状态，说明相应改成「其中有」的说法。
 */
export function StatusMark({ status, inside = false }: { status: SessionStatus; inside?: boolean }) {
  const { t } = useCoreMessages()
  if (status === 'idle') return null
  if (status === 'question' || status === 'approval')
    return <Badge tone={pillTone[status]}>{t(`sidebar.status.${status}`)}</Badge>
  if (status === 'error')
    return (
      <MarkSlot tip={t('sidebar.status.error')}>
        <IconAlertCircle className="size-4 text-destructive" aria-label={t('sidebar.status.error')} />
      </MarkSlot>
    )
  if (status === 'running')
    return (
      <MarkSlot>
        <Spinner className="text-muted-foreground" label={t(inside ? 'sidebar.status.runningInside' : 'sidebar.status.running')} />
      </MarkSlot>
    )
  const unread = t(inside ? 'sidebar.status.unreadInside' : 'sidebar.unreadReply')
  return (
    <MarkSlot tip={unread}>
      <StatusDot tone="info" label={unread} />
    </MarkSlot>
  )
}

/**
 * 设备标：远程设备上的会话或项目离开了它的设备组时，用一行浅灰小字写是哪台设备，不做胶囊底色。
 * 连接正常时不画状态点，连接中、断开等异常才带点；设备撤掉后写「未命名设备」配电脑图标。`device` 是设备的 serverId。
 */
export function DeviceTag({ device }: { device: string }) {
  const { t } = useCoreMessages(), app = useApplication()
  const state = useRemoteDevicesState(app, (s) => s.devices.find((d) => d.serverId === device))
  const name = useDeviceName(state)
  const health = deviceHealth(state?.status ?? { kind: 'failed' })
  const label = `${t('sidebar.deviceTag', { device: name })} · ${t(deviceHealthKey(health))}`
  return (
    <span className="inline-flex max-w-24 shrink-0 items-center gap-1 text-xs text-tertiary" title={label} aria-label={label} data-device-tag>
      {!state ? <IconDeviceDesktop className="size-3 shrink-0" aria-hidden /> : health !== 'ready' && <DeviceStatusDot status={state.status} decorative />}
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
    <MarkSlot tip={label}>
      <IconDevices className="size-4 text-muted-foreground" aria-label={label} data-driven-mark />
    </MarkSlot>
  )
}

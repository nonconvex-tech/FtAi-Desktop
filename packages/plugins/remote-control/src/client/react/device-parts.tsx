import type { ReactNode } from 'react'
import {
  Button,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  Notice,
  Spinner,
  StatusDot,
  type StatusTone,
} from '@ftai/plugin-sdk/app'
import type { FeatureIcon, MessageScope } from '@ftai/plugin-sdk/features'
import { IconDeviceLaptop, IconInfoCircle, IconServer } from '@tabler/icons-react'

/** 「设备」页两个标签与接入子页共用的零件：设备名与悬停详情、行尾状态、说明图标、加载失败提示。 */

function osLabel(t: MessageScope['t'], os: string) {
  if (os === 'macos') return t('center.os.macos')
  if (os === 'windows') return t('center.os.windows')
  if (os === 'linux') return t('center.os.linux')
  return os
}

function archLabel(t: MessageScope['t'], arch: string) {
  if (arch === 'aarch64' || arch === 'arm64') return t('center.arch.aarch64')
  if (arch === 'x86_64' || arch === 'amd64') return t('center.arch.x86_64')
  return arch
}

/** 「系统 · 架构」，缺哪项就只写另一项。 */
export function systemLabel(t: MessageScope['t'], os: string, arch: string) {
  return [osLabel(t, os), archLabel(t, arch)].filter(Boolean).join(' · ')
}

export function systemIcon(os: string | undefined, unattended?: boolean): FeatureIcon {
  return os === 'linux' || unattended ? IconServer : IconDeviceLaptop
}

export interface DetailRow {
  label: string
  value: ReactNode
  mono?: boolean
}

/** 行尾的状态：状态点（加载中换成转圈）加一句话。 */
export function StatusLabel({ tone, busy = false, children }: { tone: StatusTone; busy?: boolean; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      {busy ? <Spinner /> : <StatusDot tone={tone} />}
      {children}
    </span>
  )
}

/**
 * 轻量说明图标悬停卡：将分组说明、设置项解释与配对指引收入 HoverCard，降低常驻文字噪音。
 */
export function InfoHoverHint({
  label,
  children,
  align = 'start',
}: {
  label: string
  children: ReactNode
  align?: 'start' | 'center' | 'end'
}) {
  return (
    <HoverCard openDelay={180} closeDelay={120}>
      <HoverCardTrigger asChild>
        <Button variant="ghost" size="icon-xs" aria-label={label}>
          <IconInfoCircle className="text-muted-foreground" aria-hidden="true" />
        </Button>
      </HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align={align}
        sideOffset={6}
        solid
        className="w-74 px-4 text-xs leading-5 text-muted-foreground text-selectable"
      >
        {children}
      </HoverCardContent>
    </HoverCard>
  )
}

/**
 * 设备详情悬停卡：页面主行仅保留设备名与核心状态，系统/架构/版本/IP/连接时间/工作区统计等必要信息
 * 统一在悬停或键盘聚焦设备区域时以结构化键值对呈现，不与右侧操作按钮和下拉菜单冲突。
 * 触发区是「图标 + 设备名 + 悬停才显的提示图标」，`sub` 是设备名下方常驻的补充行。
 */
export function DeviceDetailHoverCard({
  name,
  icon: Icon,
  sub,
  badge,
  rows,
}: {
  name: string
  icon: FeatureIcon
  sub?: ReactNode
  badge?: ReactNode
  rows: readonly DetailRow[]
}) {
  return (
    <HoverCard openDelay={220} closeDelay={120}>
      <HoverCardTrigger asChild>
        <div
          tabIndex={0}
          aria-label={name}
          className="group/device focus-ring -mx-2 -my-1 flex w-fit max-w-[calc(100%+1rem)] items-center gap-3 rounded-md px-2 py-1 hover:bg-(--settings-row-hover-surface)"
        >
          <span className="shrink-0 text-muted-foreground" aria-hidden="true">
            <Icon className="size-5" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{name}</span>
              <IconInfoCircle className="size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/device:opacity-100 group-focus-visible/device:opacity-100" aria-hidden="true" />
            </div>
            {sub}
          </div>
        </div>
      </HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align="start"
        sideOffset={8}
        solid
        className="w-74 px-4 text-selectable"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="min-w-0 break-all text-xs font-semibold leading-5 text-foreground">{name}</span>
          {badge}
        </div>
        {rows.length > 0 && (
          <dl className="mt-2.5 grid grid-cols-[auto_1fr] items-baseline gap-x-3.5 gap-y-1.5 border-t border-border/60 pt-2.5 text-xs">
            {rows.map((row) => (
              <div key={row.label} className="contents">
                <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
                <dd className={`min-w-0 break-all text-right text-foreground ${row.mono ? 'font-mono tabular-nums' : 'tabular-nums'}`}>
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </HoverCardContent>
    </HoverCard>
  )
}

/** 格式化相对时间与完整时间戳，供 HoverCard 展示完整时间上下文。 */
export function TimeDetail({ time }: { time: { text: string; full: string } }) {
  return (
    <span className="inline-flex flex-col items-end">
      <span>{time.text}</span>
      <span className="text-xs text-muted-foreground">{time.full}</span>
    </span>
  )
}

/** 列表加载失败：一条带重试的错误提示。 */
export function RetryNotice({ message, retryLabel, onRetry }: { message: string; retryLabel: string; onRetry(): void }) {
  return (
    <div className="p-3">
      <Notice
        tone="danger"
        title={message}
        action={<Button variant="outline" size="xs" onClick={onRetry}>{retryLabel}</Button>}
      />
    </div>
  )
}

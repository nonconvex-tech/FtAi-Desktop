import type { ReactNode } from 'react'
import { IconAlertCircle, IconAlertTriangle, IconCircleCheck, IconInfoCircle } from '@tabler/icons-react'
import { cn } from '@/lib/utils'

export type NoticeTone = 'info' | 'success' | 'warning' | 'danger'

const TONE: Record<NoticeTone, { box: string; icon: string; Icon: typeof IconInfoCircle }> = {
  info: { box: 'bg-muted', icon: 'text-muted-foreground', Icon: IconInfoCircle },
  success: { box: 'bg-success/8', icon: 'text-success', Icon: IconCircleCheck },
  warning: { box: 'bg-warning/8', icon: 'text-warning', Icon: IconAlertTriangle },
  danger: { box: 'bg-destructive/8', icon: 'text-destructive', Icon: IconAlertCircle },
}

/**
 * 行内提示条：表单、卡片、面板里的结果与错误提示。语气只体现在图标颜色和浅底上，正文保持正文色。
 * title 是一句话结论，children 是补充说明（灰色），action 放右侧操作（如「重试」按钮）。
 * 整页的空状态、加载状态不用它。className 只用于布局（外边距、宽度）。
 */
export function Notice({ tone = 'info', title, children, action, className }: {
  tone?: NoticeTone
  title: ReactNode
  children?: ReactNode
  action?: ReactNode
  className?: string
}) {
  const { box, icon, Icon } = TONE[tone]
  return <div role={tone === 'danger' ? 'alert' : 'status'} className={cn('flex items-start gap-2 rounded-lg px-3 py-2 text-sm', box, className)}>
    <Icon aria-hidden className={cn('mt-px size-4 shrink-0', icon)} />
    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <div>{title}</div>
      {children && <div className="mt-0.5 text-xs text-muted-foreground">{children}</div>}
    </div>
    {action && <div className="-my-0.5 shrink-0">{action}</div>}
  </div>
}

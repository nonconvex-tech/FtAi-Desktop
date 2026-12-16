import type { ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

const TONE: Record<BadgeTone, string> = {
  neutral: 'bg-muted text-muted-foreground',
  info: 'bg-primary/10 text-primary',
  success: 'bg-success/10 text-success',
  warning: 'bg-warning/10 text-warning',
  danger: 'bg-destructive/10 text-destructive',
}

/**
 * 状态与分类徽标：20px 高的胶囊，12px 文字。全应用的小标签、状态胶囊、计数都用它，不再手写。
 * 颜色只给需要用户留意的状态；版本号、来源这类信息用 neutral。className 只用于布局（外边距、伸缩）。
 */
export function Badge({ tone = 'neutral', className, ...props }: ComponentPropsWithoutRef<'span'> & { tone?: BadgeTone }) {
  return <span {...props} className={cn('inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-xs font-medium [&>svg]:size-3 [&>svg]:shrink-0', TONE[tone], className)} />
}

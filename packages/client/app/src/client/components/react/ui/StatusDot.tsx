import { cn } from '@/lib/utils'

export type StatusDotTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

const TONE: Record<StatusDotTone, string> = {
  neutral: 'bg-muted-foreground/50',
  info: 'bg-primary',
  success: 'bg-status-online',
  warning: 'bg-status-pending',
  danger: 'bg-destructive',
}

/**
 * 6px 状态圆点：未读、在线、待处理、出错。全应用只有这一种尺寸。
 * 有 label 时作为图片朗读，否则对读屏隐藏（旁边应已有文字说明状态）。
 */
export function StatusDot({ tone = 'neutral', label, className }: { tone?: StatusDotTone; label?: string; className?: string }) {
  return <span
    role={label ? 'img' : undefined}
    aria-label={label}
    aria-hidden={label ? undefined : true}
    className={cn('inline-block size-1.5 shrink-0 rounded-full', TONE[tone], className)}
  />
}

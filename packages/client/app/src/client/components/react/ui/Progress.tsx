import type { CSSProperties, HTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

const TONE = { primary: 'var(--primary)', warning: 'var(--warning)', danger: 'var(--destructive)' } as const
export type ProgressTone = keyof typeof TONE

/**
 * 进度条。value 取 0–1；不给 value 表示总量未知，一段填充循环滚动，只表示还在进行（不画固定比例，那看起来像卡住）。
 * 颜色按语义选，默认主色；不显示数字，读屏按百分比朗读。用量类指标可传 role="meter"。className 只用于布局。
 */
export function Progress({ value, tone = 'primary', label, className, style, ...props }: Omit<HTMLAttributes<HTMLDivElement>, 'children'> & {
  value?: number
  tone?: ProgressTone
  label: string
}) {
  const percent = value === undefined ? undefined : Math.round(Math.min(Math.max(value, 0), 1) * 100)
  return <div
    role="progressbar"
    aria-label={label}
    aria-valuemin={percent === undefined ? undefined : 0}
    aria-valuemax={percent === undefined ? undefined : 100}
    aria-valuenow={percent}
    {...props}
    className={cn('ui-progress', percent === undefined && 'is-indeterminate', className)}
    style={{ ...style, '--progress-value': percent === undefined ? undefined : `${percent}%`, '--progress-color': TONE[tone] } as CSSProperties}
  >
    <span className="ui-progress-fill" />
  </div>
}

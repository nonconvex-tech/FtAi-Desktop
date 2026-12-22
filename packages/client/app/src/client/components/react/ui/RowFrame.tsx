import type { HTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

export interface RowFrameProps extends HTMLAttributes<HTMLElement> {
  /** `button` 是整行可点的行，悬停时变色。 */
  as?: 'div' | 'li' | 'button'
  /** 只有一行标题，收紧高度。 */
  single?: boolean
  /** 整行宽的内容排在标题下面，不挤在左栏里。 */
  stacked?: boolean
  /** 要用户处理的行，警示底色铺满卡片宽度。 */
  attention?: boolean
}

/** 卡片里一行的外框：高度、内边距与状态底色。标题加控件的行用 SettingsRow，行首另有布局（如设备行）时直接用它。 */
export function RowFrame({ as = 'div', single, stacked, attention, className, ...props }: RowFrameProps) {
  const Component = as as 'div'
  return (
    <Component
      {...props}
      {...(as === 'button' && { type: 'button' })}
      className={cn(
        'flex min-h-14 items-center justify-between gap-6 px-4 py-3',
        single && 'min-h-10.5 py-2',
        stacked && 'flex-col items-stretch gap-3',
        attention && 'bg-warning/10',
        // 聚焦环画在行内并带上卡片的圆角：画在外面会被卡片裁掉，不带圆角时首尾行缺角。
        as === 'button' &&
          'focus-ring w-full text-start -outline-offset-2 hover:bg-(--settings-row-hover-surface) focus-visible:rounded-xl',
        className,
      )}
    />
  )
}

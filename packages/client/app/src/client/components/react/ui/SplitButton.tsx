import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'

export interface SplitButtonProps extends ComponentPropsWithoutRef<'div'> {
  /** 读屏分组标签（映射到 `aria-label`）。 */
  label?: string
  /** 里面是实底按钮：没有描边可以共用，两半之间改为一条淡缝。 */
  filled?: boolean
}

/**
 * 全胶囊一体化拆分按钮容器：自动拼合左右两个（或多个）`Button`（含被 Tooltip/Dropdown 外包的触发器），
 * 去内侧圆角、以 `-1px` 折叠共享描边缝，并在悬停/聚焦时抬升当前半段层级，避免手写 `rounded-r-none` / `-ml-px`。
 */
export const SplitButton = forwardRef<HTMLDivElement, SplitButtonProps>(function SplitButton(
  { label, filled = false, className, ...props },
  ref,
) {
  return (
    <div
      {...props}
      ref={ref}
      role={props.role ?? 'group'}
      aria-label={label ?? props['aria-label']}
      data-filled={filled || undefined}
      className={cn('ui-split-button', className)}
    />
  )
})

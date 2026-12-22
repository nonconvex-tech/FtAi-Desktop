import { forwardRef } from 'react'
import { IconChevronDown } from '@tabler/icons-react'
import { cn } from '@/lib/utils'
import { Button, type ButtonProps } from '../ui/Button'

/**
 * 对话里长内容末尾的「展开全部 / 收起」：用户长消息、内置提示词摘要与工具结果共用。
 * `className` 只放布局；按钮自带 8px 左内边距，要让文字与上方内容对齐时由调用处抵掉。
 */
export const MoreButton = forwardRef<HTMLButtonElement, Omit<ButtonProps, 'variant' | 'size'> & { expanded: boolean }>(function MoreButton(
  { expanded, onClick, className, children, ...props }, ref,
) {
  return <Button ref={ref} {...props} variant="ghost" size="xs" className={cn('text-muted-foreground', className)} aria-expanded={expanded} onClick={event => { event.stopPropagation(); onClick?.(event) }}>
    {children}<IconChevronDown className={cn('transition-transform', expanded && 'rotate-180')} aria-hidden="true" />
  </Button>
})

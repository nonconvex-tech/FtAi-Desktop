import { IconLoader2 } from '@tabler/icons-react'
import { cn } from '@/lib/utils'

/**
 * 加载转圈，颜色跟随文字。两档：sm 14px 用于行内与紧凑处，md 16px 用于区块。
 * 放进 Button 时尺寸由按钮档位决定。有 label 时作为图片朗读，否则对读屏隐藏。
 */
export function Spinner({ size = 'sm', label, className }: { size?: 'sm' | 'md'; label?: string; className?: string }) {
  return <IconLoader2
    role={label ? 'img' : undefined}
    aria-label={label}
    aria-hidden={label ? undefined : true}
    className={cn('shrink-0 animate-spin motion-reduce:animate-none', size === 'sm' ? 'size-3.5' : 'size-4', className)}
  />
}

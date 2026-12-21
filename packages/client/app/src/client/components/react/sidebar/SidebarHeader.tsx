import type { ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'

/**
 * 侧栏顶部的一行：左边放品牌或标题，右边放图标操作。
 * 主侧栏与设置侧栏是 44px 高；`compact` 给嵌在侧栏中部的上下文面板（定时任务、插件自己的列表）用，32px。
 * 左内边距 8px 让标题落在行首图标的 16px 基准线上，右内边距 4px 让行尾图标按钮贴齐行的右缘。
 */
export function SidebarHeader({ compact = false, className, ...props }: ComponentPropsWithoutRef<'div'> & { compact?: boolean }) {
  return <div {...props} className={cn('flex shrink-0 items-center gap-2 ps-2 pe-1', compact ? 'h-8' : 'h-11', className)} />
}

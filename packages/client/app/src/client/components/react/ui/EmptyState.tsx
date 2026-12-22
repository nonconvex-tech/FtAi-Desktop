import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

// 灰色用整体透明度而不是半透明颜色：线条交叉处不会叠深。
const ICON_TONE = { muted: 'text-foreground opacity-50', intro: 'text-primary', destructive: 'text-destructive' } as const

/**
 * 空状态：列表、页面或搜索没有内容时显示，也用于整块内容打不开。图标可选（传图标元素，尺寸和颜色由这里决定），
 * title 是一句话说明现状，description 是可选的灰色补充，action 放下方的操作按钮。
 * fill 撑满所在区域并居中；tone="destructive" 用于出错，图标变红并立即朗读；tone="intro" 用于还没开始用的功能的首屏介绍，
 * 图标用主色，标题大一档，行距也更松。className 只用于布局。
 */
export function EmptyState({ icon, title, description, action, fill, tone, className }: {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  fill?: boolean
  tone?: 'intro' | 'destructive'
  className?: string
}) {
  const intro = tone === 'intro'
  return <div role={tone === 'destructive' ? 'alert' : undefined} className={cn('flex flex-col items-center justify-center px-6 py-10 text-center', intro ? 'gap-1.5' : 'gap-1', fill && 'h-full min-h-0 flex-1', className)}>
    {icon && <span aria-hidden className={cn('[&>svg]:size-7', intro ? 'mb-2.5' : 'mb-2', ICON_TONE[tone ?? 'muted'])}>{icon}</span>}
    {intro
      ? <h2 className="text-base font-semibold tracking-tight text-foreground">{title}</h2>
      : <div className="text-sm font-medium text-foreground">{title}</div>}
    {description && <div className={cn('max-w-sm text-sm text-muted-foreground', intro && 'leading-6')}>{description}</div>}
    {action && <div className={intro ? 'mt-3.5' : 'mt-3'}>{action}</div>}
  </div>
}

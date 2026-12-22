import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/**
 * 空状态：列表、页面或搜索没有内容时显示。图标可选（传图标元素，尺寸和颜色由这里决定），
 * title 是一句话说明现状，description 是可选的灰色补充，action 放下方的操作按钮。className 只用于布局。
 */
export function EmptyState({ icon, title, description, action, className }: {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return <div className={cn('flex flex-col items-center justify-center gap-1 px-6 py-10 text-center', className)}>
    {/* 用整体透明度而不是半透明颜色：线条交叉处不会叠深。 */}
    {icon && <span aria-hidden className="mb-2 text-foreground opacity-50 [&>svg]:size-7">{icon}</span>}
    <div className="text-sm font-medium text-foreground">{title}</div>
    {description && <div className="max-w-sm text-sm text-muted-foreground">{description}</div>}
    {action && <div className="mt-3">{action}</div>}
  </div>
}

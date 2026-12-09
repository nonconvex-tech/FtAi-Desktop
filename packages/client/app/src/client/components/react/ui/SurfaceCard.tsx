import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'

export interface SurfaceCardProps extends ComponentPropsWithoutRef<'div'> {
  /**
   * 域 B 表面卡片形态（浅色纯白 `#ffffff`，深色深石墨 `#1f1f1f`，杜绝暗黑融底）：
   * - `section`（默认）：设置页/功能页/能力中心分组卡片（`16px` 圆角 + 直接子项间自动补 `6%` 发丝分隔线）
   * - `output`：对话产出卡/内嵌信息卡片（`14px` 圆角，无自动子项分隔线）
   */
  variant?: 'section' | 'output'
  /** 语义标签，默认 `section`。 */
  as?: 'section' | 'div'
}

/**
 * 域 B（配置与内容域）统一表面卡片原语；切勿用于域 A（壳层/侧栏导航）或域 C（密集行情表）。
 */
export const SurfaceCard = forwardRef<HTMLDivElement, SurfaceCardProps>(function SurfaceCard(
  { variant = 'section', as = 'section', className, ...props },
  ref,
) {
  const Component = as
  return (
    <Component
      {...props}
      ref={ref}
      className={cn(variant === 'output' ? 'chat-output-card' : 'settings-card', className)}
    />
  )
})
